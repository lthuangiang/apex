import { sodexAccounts, type Db } from "@drift/db";
import {
  AppError,
  bookStatusOf,
  ErrorCode,
  marketDepthOf,
  tickerVolumeOf,
  US_MARKET_ANTHROPIC,
  US_MARKET_CACHE_MS,
  WEALTH_ACTIVITY_LIMIT,
  WEALTH_BUSY_REASON,
  type UsMarketEngine,
  type UsMarketRow,
  type NewListingsResponse,
  type StocksResponse,
  type UsMarketsResponse,
  type WealthFund,
  type WealthFundRow,
  type WealthMarketQuote,
  type WealthQuote,
  type WealthMeInclude,
  type WealthMeResponse,
  type WealthTradingStatus,
  wealthQuoteView,
} from "@drift/shared";
import {
  SymbolStatus,
  TtlCache,
  type PerpsSymbol,
  type SodexRestClient,
  type SpotSymbol,
  type Ticker,
  type WealthReadClient,
  type WealthReadResult,
} from "@drift/sodex";
import { and, desc, eq } from "drizzle-orm";

import { createNewListingsService } from "./new-listings";
import { createStocksService } from "./stocks";

// US Market + SoDEX Wealth phía api (#589, DEC-402 mục 1–4). Chỉ đọc: sổ lệnh / ticker / symbol qua REST SoDEX, quỹ và
// vị thế Wealth qua `WealthReadClient` (allowlist GET). Không lưu gì vào DB. Cache trong bộ nhớ của tiến trình api:
// mỗi chu kỳ một lần đọc cho mỗi market (không theo số người xem), vị thế Wealth theo địa chỉ. Log không bao giờ có
// địa chỉ ví: chỉ phần và lý do lỗi.

export type UsMarketRest = Pick<
  SodexRestClient,
  "getOrderbook" | "getTickers" | "getSpotSymbols" | "getPerpsSymbols"
>;
export type WealthReader = Pick<
  WealthReadClient,
  | "getFunds"
  | "getMarkets"
  | "getTradingStatus"
  | "getPositions"
  | "getPnl"
  | "getInFlight"
  | "getFundDetails"
  | "getRecurringBuys"
  | "getPnlHistory"
>;

export interface UsMarketLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface UsMarketDeps {
  db: Db;
  now: () => Date;
  rest: UsMarketRest;
  wealth: WealthReader;
  log: UsMarketLog;
  /** Ghi đè TTL (test). */
  cacheMs?: number;
  wealthCacheMs?: number;
  /** Ghi đè cách tìm master wallet (test không cần DB). Mặc định đọc `sodex_accounts` connected mới nhất. */
  addressOf?: (userId: string) => Promise<string | null>;
}

/**
 * Cache vị thế Wealth theo địa chỉ (DEC-402: ngắn, không lưu). 90 s (#592: 60–120 s): mỗi lượt mặc định 4 lời gọi × 20,
 * nên cache ngắn hơn sẽ ăn hết ngân sách khi vài người cùng mở.
 */
export const WEALTH_ME_CACHE_MS = 90_000;
/**
 * #608: danh sách quỹ (`GET /funds`: tên, NAV, quy mô) cache riêng 5 phút, tách khỏi chu kỳ 30 s của sổ lệnh Anthropic.
 * NAV / quy mô không đổi theo giây. `/wealth/me` dùng chung bản này.
 */
export const WEALTH_FUNDS_CACHE_MS = 5 * 60_000;
/**
 * #614: bảng giá Wealth (`GET /markets`: lợi nhuận, cổ tức, APY, trạng thái thị trường) cache 5 phút, một lời gọi cho mọi
 * quỹ, dùng chung giữa `/markets/us` và `/wealth/me` (không theo địa chỉ, không theo số người xem). Giá phiên của chứng
 * khoán gốc đổi theo phút nhưng lợi nhuận 1 tháng / 1 năm, cổ tức, APY thì không; giá chính của dòng vẫn lấy nguồn cũ.
 */
export const WEALTH_MARKETS_CACHE_MS = 5 * 60_000;
/** #608: trạng thái nhận lệnh của từng quỹ (`trading-status`) cache 3 phút (trong khoảng 2–5 phút PM chốt). */
export const WEALTH_TRADING_STATUS_CACHE_MS = 3 * 60_000;
/**
 * #608: hết ngân sách đọc Wealth thì dùng bản đọc được gần nhất (kèm thời điểm đọc thật) nếu chưa cũ hơn mức này;
 * cũ hơn → `not_provided` / busy như trước.
 */
export const WEALTH_STALE_MAX_MS = 30 * 60_000;
/** Lỗi khác hết ngân sách (mạng, sai dạng…): giữ kết quả lỗi ngắn để không gọi lại liên tục. */
const WEALTH_FAIL_CACHE_MS = 30_000;
/** Số địa chỉ tối đa giữ trong mỗi cache (phần chính, mua định kỳ, PnL history); vượt thì bỏ mục cũ nhất. */
const WEALTH_ME_CACHE_MAX = 2000;
/** Không có `retryAfterMs` từ bucket thì báo chờ chừng này. */
const WEALTH_BUSY_DEFAULT_RETRY_MS = 30_000;

type Settled<T> = { ok: true; value: T } | { ok: false };

type WealthOk = Extract<WealthMeResponse, { status: "ok" }>;
type WealthBase = Omit<WealthOk, "status" | "recurringBuys" | "pnlHistory">;
type WealthRecurring = NonNullable<WealthOk["recurringBuys"]>;
type WealthHistory = NonNullable<WealthOk["pnlHistory"]>;

function isBusyError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.code === ErrorCode.rateLimited &&
    error.details.reason === WEALTH_BUSY_REASON
  );
}

/**
 * Cache theo địa chỉ, gộp lời gọi đang chạy (single-flight); lỗi không cache. #608: hết ngân sách (busy) mà còn bản đọc
 * được trong `staleMaxMs` thì trả bản đó (giá trị tự mang `readAt` thật). Vượt `max` mục thì bỏ mục cũ nhất.
 */
function addressCache<T>(ttlMs: number, max: number, now: () => number, staleMaxMs = 0) {
  const entries = new Map<string, { value: T; storedAt: number }>();
  const inflight = new Map<string, Promise<T>>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const hit = entries.get(key);
    if (hit !== undefined && hit.storedAt + ttlMs > now()) return Promise.resolve(hit.value);
    const pending = inflight.get(key);
    if (pending !== undefined) return pending;
    const promise = load()
      .then((value) => {
        entries.delete(key);
        entries.set(key, { value, storedAt: now() });
        if (entries.size > max) {
          const oldest = entries.keys().next();
          if (oldest.done !== true) entries.delete(oldest.value);
        }
        return value;
      })
      .catch((error: unknown) => {
        const last = entries.get(key);
        if (isBusyError(error) && last !== undefined && last.storedAt + staleMaxMs > now())
          return last.value;
        throw error;
      })
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, promise);
    return promise;
  };
}

/** Một lần đọc Wealth đã qua cache: `readAt` = lúc đọc thật (ms) khi `ok`; `stale` = bản cũ dùng vì hết ngân sách. */
interface CachedRead<T> {
  result: WealthReadResult<T>;
  readAt: number | null;
  stale: boolean;
}

/**
 * #608: cache cho dữ liệu Wealth dùng chung (không theo địa chỉ): danh sách quỹ, `trading-status`. Gộp lời gọi đồng thời
 * của cùng khoá (single-flight). `ok` giữ `ttlMs`; lỗi khác `budget` giữ ngắn; `budget` không cache, trả bản `ok` gần
 * nhất nếu chưa quá `WEALTH_STALE_MAX_MS`.
 */
function wealthCache<T>(ttlMs: number, now: () => number) {
  const fresh = new Map<string, { read: CachedRead<T>; expiresAt: number }>();
  const lastOk = new Map<string, { data: T; readAt: number }>();
  const inflight = new Map<string, Promise<CachedRead<T>>>();
  return (key: string, load: () => Promise<WealthReadResult<T>>): Promise<CachedRead<T>> => {
    const hit = fresh.get(key);
    if (hit !== undefined && hit.expiresAt > now()) return Promise.resolve(hit.read);
    const pending = inflight.get(key);
    if (pending !== undefined) return pending;
    const startedAt = now();
    const promise = load()
      .then((result): CachedRead<T> => {
        if (result.kind === "ok") {
          lastOk.set(key, { data: result.data, readAt: startedAt });
          const read = { result, readAt: startedAt, stale: false };
          fresh.set(key, { read, expiresAt: now() + ttlMs });
          return read;
        }
        if (result.reason === "budget") {
          const last = lastOk.get(key);
          if (last !== undefined && last.readAt + WEALTH_STALE_MAX_MS > now())
            return { result: { kind: "ok", data: last.data }, readAt: last.readAt, stale: true };
          return { result, readAt: null, stale: false };
        }
        const read = { result, readAt: null, stale: false };
        fresh.set(key, { read, expiresAt: now() + Math.min(ttlMs, WEALTH_FAIL_CACHE_MS) });
        return read;
      })
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, promise);
    return promise;
  };
}

function errorCodeOf(error: unknown): string {
  return error instanceof AppError ? error.code : "unknown";
}

export interface UsMarketService {
  markets(): Promise<UsMarketsResponse>;
  /** Cổ phiếu token trên spot cho Stock Index (#613). */
  stocks(): Promise<StocksResponse>;
  /** Bảng "New on SoDEX" (#618). */
  newListings(): Promise<NewListingsResponse>;
  /** `include`: phần đọc thêm (#592); mặc định không đọc `recurring-buys` / `pnl-history`. */
  wealthMe(userId: string, include?: readonly WealthMeInclude[]): Promise<WealthMeResponse>;
}

/** Hết ngân sách weight của chính DeskLabs (#592): 429 kèm `retryAfterMs`, không cache. */
function busyError(results: readonly WealthReadResult<unknown>[]): AppError | null {
  const waits = results.flatMap((r) =>
    r.kind !== "ok" && r.reason === "budget"
      ? [r.retryAfterMs ?? WEALTH_BUSY_DEFAULT_RETRY_MS]
      : [],
  );
  if (waits.length === 0) return null;
  return new AppError(ErrorCode.rateLimited, "SoDEX Wealth is busy. Try again shortly.", {
    reason: WEALTH_BUSY_REASON,
    retryAfterMs: Math.max(...waits),
  });
}

export function createUsMarketService(deps: UsMarketDeps): UsMarketService {
  const ttl = deps.cacheMs ?? US_MARKET_CACHE_MS;
  const marketsCache = new TtlCache<UsMarketsResponse>(ttl, () => deps.now().getTime());
  const meTtl = deps.wealthCacheMs ?? WEALTH_ME_CACHE_MS;
  const clock = () => deps.now().getTime();
  const fundsCache = wealthCache<WealthFund[]>(WEALTH_FUNDS_CACHE_MS, clock);
  const statusCache = wealthCache<WealthTradingStatus>(WEALTH_TRADING_STATUS_CACHE_MS, clock);
  const quotesCache = wealthCache<WealthMarketQuote[]>(WEALTH_MARKETS_CACHE_MS, clock);
  const baseCache = addressCache<WealthBase>(
    meTtl,
    WEALTH_ME_CACHE_MAX,
    clock,
    WEALTH_STALE_MAX_MS,
  );
  const recurringCache = addressCache<WealthRecurring>(meTtl, WEALTH_ME_CACHE_MAX, clock);
  const historyCache = addressCache<WealthHistory>(meTtl, WEALTH_ME_CACHE_MAX, clock);

  const warnRead = (part: string, r: WealthReadResult<unknown>) => {
    if (r.kind !== "ok")
      deps.log.warn(
        { part, reason: r.reason, ...(r.limit === undefined ? {} : { limit: r.limit }) },
        "wealth: read failed",
      );
  };
  const funds = () =>
    fundsCache("all", async () => {
      const r = await deps.wealth.getFunds();
      warnRead("funds", r);
      return r;
    });
  const quotes = () =>
    quotesCache("all", async () => {
      const r = await deps.wealth.getMarkets();
      warnRead("markets", r);
      return r.kind === "ok" ? { kind: "ok" as const, data: r.data.quotes } : r;
    });
  /** fundId → số liệu hiển thị (APY chỉ khi `yieldStatus = ready`); không đọc được → map rỗng (mọi dòng `quote: null`). */
  const quoteMap = (read: CachedRead<WealthMarketQuote[]>): Map<string, WealthQuote> =>
    new Map(
      read.result.kind === "ok"
        ? read.result.data.map((q) => [q.fundId, wealthQuoteView(q)] as const)
        : [],
    );
  const tradingStatus = (fundId: string) =>
    statusCache(fundId, async () => {
      const r = await deps.wealth.getTradingStatus(fundId);
      warnRead("trading-status", r);
      return r;
    });

  async function readRest<T>(part: string, p: Promise<T>): Promise<Settled<T>> {
    try {
      return { ok: true, value: await p };
    } catch (error) {
      deps.log.warn({ part, code: errorCodeOf(error) }, "us market: read failed");
      return { ok: false };
    }
  }

  async function marketRow(
    target: {
      engine: UsMarketEngine;
      symbol: string;
      fundId: string | null;
      fundName: string | null;
    },
    symbols: Settled<(SpotSymbol | PerpsSymbol)[]>,
    tickers: Settled<Ticker[]>,
    nowMs: number,
  ): Promise<UsMarketRow> {
    const info = symbols.ok ? symbols.value.find((s) => s.name === target.symbol) : undefined;
    const ticker = tickers.ok ? tickers.value.find((t) => t.symbol === target.symbol) : undefined;
    const book = await readRest(
      `orderbook:${target.symbol}`,
      deps.rest.getOrderbook(target.engine, target.symbol, 10),
    );
    const { volume24h, lastTradeAt } = tickerVolumeOf(
      { quoteVolume: ticker?.quoteVolume ?? null, closeTime: ticker?.closeTime ?? null },
      nowMs,
    );
    // Trạng thái chỉ khi biết cả symbol (halt) và sổ lệnh; thiếu một trong hai → null ("Not provided").
    const bookStatus =
      info === undefined || !book.ok
        ? null
        : bookStatusOf({
            halted: info.status !== SymbolStatus.trading,
            bids: book.value.bids.length,
            asks: book.value.asks.length,
          });
    return {
      symbol: target.symbol,
      engine: target.engine,
      displayName: info?.displayName ?? null,
      fundId: target.fundId,
      fundName: target.fundName,
      maxLeverage: info !== undefined && "maxLeverage" in info ? info.maxLeverage : null,
      // Ticker trả "0" khi chưa từng khớp: không hiện như một giá.
      lastPrice:
        ticker?.lastPx === undefined || ticker.lastPx === null || /^0(\.0+)?$/.test(ticker.lastPx)
          ? null
          : ticker.lastPx,
      volume24h,
      lastTradeAt,
      bookStatus,
      depth: book.ok ? marketDepthOf(book.value) : null,
    };
  }

  async function fundRow(
    fund: WealthFund,
    quoteOf: ReadonlyMap<string, WealthQuote>,
  ): Promise<{ row: WealthFundRow; readAt: number | null; stale: boolean }> {
    const cached = await tradingStatus(fund.fundId);
    const ts = cached.result;
    const row: WealthFundRow = {
      fundId: fund.fundId,
      name: fund.name,
      fundType: fund.fundType,
      fundStatus: fund.fundStatus,
      nav: fund.nav,
      aum: fund.aum,
      asOf: fund.asOf,
      spotSymbol: fund.spot?.symbol ?? null,
      requests:
        ts.kind !== "ok"
          ? null
          : {
              channel: ts.data.channel,
              open: ts.data.channel !== "closed",
              closedReason: ts.data.closedReason,
              nextChannel: ts.data.nextChannel,
              nextChannelAt:
                ts.data.nextChannelAt === null
                  ? null
                  : new Date(ts.data.nextChannelAt * 1000).toISOString(),
            },
      quote: quoteOf.get(fund.fundId) ?? null,
    };
    return { row, readAt: cached.readAt, stale: cached.stale };
  }

  async function loadMarkets(): Promise<UsMarketsResponse> {
    const readAt = deps.now();
    const nowMs = readAt.getTime();
    const [fundRead, quoteRead, spotSymbols, perpsSymbols, spotTickers, perpsTickers] =
      await Promise.all([
        funds(),
        quotes(),
        readRest("symbols:spot", deps.rest.getSpotSymbols()),
        readRest("symbols:perps", deps.rest.getPerpsSymbols()),
        readRest("tickers:spot", deps.rest.getTickers("spot")),
        readRest("tickers:perps", deps.rest.getTickers("perps")),
      ]);
    const pick = (engine: UsMarketEngine) =>
      engine === "spot"
        ? { symbols: spotSymbols, tickers: spotTickers }
        : { symbols: perpsSymbols, tickers: perpsTickers };

    const anthropic = (
      await Promise.all(
        US_MARKET_ANTHROPIC.map((m) => {
          const src = pick(m.engine);
          return marketRow({ ...m, fundId: null, fundName: null }, src.symbols, src.tickers, nowMs);
        }),
      )
    ).map((r) => ({ ...r, quote: null }));
    const fundList = fundRead.result;
    if (fundList.kind !== "ok")
      return {
        readAt: readAt.toISOString(),
        anthropic,
        fundTokens: { status: "not_provided" },
        funds: { status: "not_provided" },
      };
    const quoteOf = quoteMap(quoteRead);
    const tokenFunds = fundList.data.filter((f) => f.spot != null);
    const vaultFunds = fundList.data.filter((f) => f.spot == null);
    const [tokens, vaults] = await Promise.all([
      Promise.all(
        tokenFunds.map(async (f) => ({
          ...(await marketRow(
            { engine: "spot", symbol: f.spot?.symbol ?? "", fundId: f.fundId, fundName: f.name },
            spotSymbols,
            spotTickers,
            nowMs,
          )),
          quote: quoteOf.get(f.fundId) ?? null,
        })),
      ),
      Promise.all(vaultFunds.map((f) => fundRow(f, quoteOf))),
    ]);
    // Thời điểm đọc thật của phần Wealth = lần cũ nhất trong danh sách quỹ, bảng giá (#614) và các `trading-status`.
    const readTimes = [fundRead.readAt, quoteRead.readAt, ...vaults.map((v) => v.readAt)].filter(
      (t): t is number => t !== null,
    );
    return {
      readAt: readAt.toISOString(),
      anthropic,
      fundTokens: { status: "ok", items: tokens },
      funds: { status: "ok", items: vaults.map((v) => v.row) },
      ...(readTimes.length === 0
        ? {}
        : { wealthReadAt: new Date(Math.min(...readTimes)).toISOString() }),
      wealthStale: fundRead.stale || quoteRead.stale || vaults.some((v) => v.stale),
    };
  }

  async function connectedAddress(userId: string): Promise<string | null> {
    if (deps.addressOf !== undefined) return deps.addressOf(userId);
    const [account] = await deps.db
      .select({ address: sodexAccounts.address })
      .from(sodexAccounts)
      .where(and(eq(sodexAccounts.userId, userId), eq(sodexAccounts.status, "connected")))
      .orderBy(desc(sodexAccounts.createdAt))
      .limit(1);
    return account?.address ?? null;
  }

  function warnFailed(parts: Record<string, WealthReadResult<unknown>>): void {
    const failed = Object.entries(parts)
      .filter(([, r]) => r.kind !== "ok")
      .map(([part, r]) => `${part}:${r.kind === "ok" ? "" : r.reason}`);
    if (failed.length > 0) deps.log.warn({ parts: failed }, "wealth: read failed");
  }

  /** Phần chính: 4 lời gọi Wealth theo địa chỉ (pnl, positions, in-flight, fund-details) + danh sách quỹ dùng chung. */
  async function loadBase(address: string): Promise<WealthBase> {
    const readAt = deps.now();
    const [pnl, positions, inFlight, details, fundRead] = await Promise.all([
      deps.wealth.getPnl(address),
      deps.wealth.getPositions(address),
      deps.wealth.getInFlight(address),
      deps.wealth.getFundDetails(address),
      funds(),
    ]);
    const fundList = fundRead.result;
    warnFailed({ pnl, positions, inFlight, details });
    // Hết ngân sách ở bất kỳ phần nào: trạng thái busy riêng (không hiện "Not provided" cho phần đó).
    const busy = busyError([pnl, positions, inFlight, details]);
    if (busy !== null) throw busy;
    if (pnl.kind !== "ok")
      throw new AppError(ErrorCode.sodexUnavailable, "SoDEX Wealth is not available right now.", {
        reason: pnl.reason,
      });

    const fundById = new Map(
      fundList.kind === "ok" ? fundList.data.map((f) => [f.fundId, f] as const) : [],
    );
    const posById = new Map(
      positions.kind === "ok" ? positions.data.positions.map((p) => [p.fundId, p] as const) : [],
    );
    const nameOf = (fundId: string) =>
      fundById.get(fundId)?.name ?? posById.get(fundId)?.name ?? null;
    const p = pnl.data;
    return {
      readAt: readAt.toISOString(),
      summary: {
        currency: p.currency,
        totalValue: p.totalValue,
        settledValue: p.settledValue,
        totalCost: p.totalCost,
        totalPnl: p.totalPnl,
        totalRealizedPnl: p.totalRealizedPnl,
        totalUnrealizedPnl: p.totalUnrealizedPnl,
        totalPnl24h: p.totalPnl24h,
        inFlightValue: p.inFlightValue,
        complete: p.complete,
      },
      holdings: p.positions.map((row) => {
        const pos = posById.get(row.fundId);
        return {
          fundId: row.fundId,
          name: nameOf(row.fundId),
          fundType: fundById.get(row.fundId)?.fundType ?? null,
          shares: row.shares,
          price: row.price,
          marketValue: row.marketValue,
          avgCost: row.avgCostWithAirdrop ?? pos?.avgCostWithAirdrop ?? pos?.avgCost ?? null,
          unrealizedPnl: row.unrealizedPnl,
          realizedPnl: row.realizedPnl,
          pnl24h: row.pnl24h,
          pendingRedeemShares: pos?.pendingRedeemShares ?? null,
          pendingDepositShares: pos?.pendingDepositShares ?? null,
          priced: row.priced,
        };
      }),
      inFlight:
        inFlight.kind !== "ok"
          ? { status: "not_provided" }
          : {
              status: "ok",
              items: inFlight.data.funds.flatMap((f) =>
                f.inFlight.map((cell) => ({
                  fundId: f.fundId,
                  name: nameOf(f.fundId),
                  kind: cell.kind,
                  stage: cell.stage,
                  direction: cell.direction,
                  unit: cell.unit,
                  amount: cell.amount,
                  count: cell.count,
                })),
              ),
            },
      activity:
        details.kind !== "ok"
          ? { status: "not_provided" }
          : {
              status: "ok",
              items: details.data.entries.slice(0, WEALTH_ACTIVITY_LIMIT).map((e) => ({
                fundId: e.fundId,
                name: nameOf(e.fundId),
                kind: e.kind,
                transactionType: e.transactionType,
                status: e.status,
                at: e.at,
                requestedAt: e.requestedAt,
                shares: e.shares ?? e.requestedShares,
                cost: e.cost,
                proceeds: e.proceeds,
              })),
            },
    };
  }

  /** Tên quỹ cho phần thêm: danh sách quỹ dùng chung (đã cache), không gọi thêm theo địa chỉ. */
  async function fundNames(): Promise<Map<string, string>> {
    const fundList = (await funds()).result;
    return new Map(
      fundList.kind === "ok" ? fundList.data.map((f) => [f.fundId, f.name] as const) : [],
    );
  }

  async function loadRecurringBuys(address: string): Promise<WealthRecurring> {
    const [recurring, names] = await Promise.all([
      deps.wealth.getRecurringBuys(address),
      fundNames(),
    ]);
    warnFailed({ recurring });
    const busy = busyError([recurring]);
    if (busy !== null) throw busy;
    if (recurring.kind !== "ok") return { status: "not_provided" };
    return {
      status: "ok",
      items: recurring.data.plans.map((plan) => ({
        planIndex: plan.planIndex,
        fundId: plan.fundId,
        name: plan.fundId === null ? null : (names.get(plan.fundId) ?? null),
        amount: plan.amount,
        planType: plan.planType,
        status: plan.status,
        nextScheduledAt: plan.nextScheduledAt,
        successfulExecutionCount: plan.successfulExecutionCount,
        totalBuyAmount: plan.totalBuyAmount,
        avgCost: plan.avgCost,
      })),
    };
  }

  async function loadPnlHistory(address: string): Promise<WealthHistory> {
    const history = await deps.wealth.getPnlHistory(address, { interval: "1d", range: "1M" });
    warnFailed({ history });
    const busy = busyError([history]);
    if (busy !== null) throw busy;
    if (history.kind !== "ok") return { status: "not_provided" };
    return {
      status: "ok",
      items: history.data.points.map((pt) => ({
        ts: pt.ts,
        pnl: pt.pnl,
        totalValue: pt.totalValue,
      })),
    };
  }

  async function wealthMe(
    userId: string,
    include: readonly WealthMeInclude[] = [],
  ): Promise<WealthMeResponse> {
    const address = await connectedAddress(userId);
    if (address === null) return { status: "not_connected" };
    const key = address.toLowerCase();
    const wantRecurring = include.includes("recurringBuys");
    const wantHistory = include.includes("pnlHistory");
    const [base, quoteRead, recurringBuys, pnlHistory] = await Promise.all([
      baseCache(key, () => loadBase(key)),
      // #614: bảng giá dùng chung (5 phút), gắn vào từng quỹ sau cache theo địa chỉ để không cũ theo nhịp 90 s.
      quotes(),
      wantRecurring ? recurringCache(key, () => loadRecurringBuys(key)) : undefined,
      wantHistory ? historyCache(key, () => loadPnlHistory(key)) : undefined,
    ]);
    const quoteOf = quoteMap(quoteRead);
    return {
      status: "ok",
      ...base,
      holdings: base.holdings.map((h) => ({ ...h, quote: quoteOf.get(h.fundId) ?? null })),
      ...(recurringBuys === undefined ? {} : { recurringBuys }),
      ...(pnlHistory === undefined ? {} : { pnlHistory }),
    };
  }

  const stocksService = createStocksService({
    rest: deps.rest,
    now: deps.now,
    log: deps.log,
    ...(deps.cacheMs === undefined ? {} : { cacheMs: deps.cacheMs }),
    // Token quỹ dùng chung bản danh sách quỹ đã cache (5 phút, #608): không thêm lời gọi Wealth.
    fundSpotSymbols: async () => {
      const r = (await funds()).result;
      if (r.kind !== "ok") return null;
      return new Set(r.data.flatMap((f) => (f.spot?.symbol == null ? [] : [f.spot.symbol])));
    },
  });

  const newListingsService = createNewListingsService({
    db: deps.db,
    now: deps.now,
    rest: deps.rest,
    log: deps.log,
    ...(deps.cacheMs === undefined ? {} : { cacheMs: deps.cacheMs }),
  });

  return {
    markets: () => marketsCache.get("us", loadMarkets),
    stocks: () => stocksService.stocks(),
    newListings: () => newListingsService.newListings(),
    wealthMe,
  };
}
