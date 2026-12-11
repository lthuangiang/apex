import { candles1m, type Db } from "@drift/db";
import {
  AppError,
  dec,
  ErrorCode,
  type HedgeMarket,
  hedgePairMarkets,
  type HedgePair,
  type HedgePairs,
  type HedgeTwoMarkets,
  type MdInstrumentValue,
} from "@drift/shared";
import type { SodexRestClient } from "@drift/sodex";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { parseOrThrow } from "../../lib/http";
import { requireAuth } from "../../plugins/session";
import { isTeamUser } from "../bots/service";

// Gợi ý cặp cho Hedge `one_exchange` (S14, DEC-433, #713): `GET /api/v1/team/hedge/pairs?venue=sodex`. Chỉ role team khi
// `HEDGE_ENABLED` bật; ngoài ra 404 (chiến lược phải trông như không tồn tại, không 403). `venue=ondo` (#734, DEC-438):
// chỉ danh sách market Ondo (`md:instr:ondo:*`, phí và đòn bẩy từ instrument), không có cặp gợi ý (chưa lưu nến Ondo 30
// ngày) và funding null (marketdata chưa ghi funding Ondo); `ONDO_ENABLED` tắt thì 404.
//
// Market = Perps SoDEX đang TRADING (phí / đòn bẩy từ danh sách symbol, funding hiện tại từ mark prices cache ~60 s dùng
// chung mọi request; mark prices lỗi thì funding null, không làm hỏng request). Cặp = đo từ `candles_1m` 30 ngày gộp thành nến 1h (close cuối mỗi giờ), lợi
// nhuận 1h chỉ giữa hai giờ liền nhau. Số quá khứ, không dự báo; thiếu dữ liệu thì bỏ cặp hoặc null, không bao giờ 0.

export interface HedgePairsDeps {
  db: Db;
  enabled: () => boolean;
  now: () => Date;
  rest: Pick<SodexRestClient, "getPerpsSymbols" | "getMarkPrices">;
  /** Giá gần nhất của market SoDEX (Redis `md:last:<market>`), cho `two-markets` (H6e #730). */
  lastPrice?: (market: string) => Promise<{ price: string; at: number } | null>;
  /** #734: market Ondo do marketdata ghi Redis. Thiếu hoặc `enabled()` sai = `venue=ondo` 404. */
  ondo?: {
    enabled: () => boolean;
    markets: () => Promise<string[]>;
    instrument: (market: string) => Promise<MdInstrumentValue | null>;
    lastPrice?: (market: string) => Promise<{ price: string; at: number } | null>;
  };
}

export const HEDGE_WINDOW_DAYS = 30;
/** Số giờ chung tối thiểu của một cặp (~15 ngày); ít hơn thì bỏ cặp. */
export const MIN_ALIGNED_HOURS = 360;
/**
 * Số giờ tối thiểu mà cả hai market cùng biến động (PM, review #723): ít hơn thì bỏ cặp, để cặp ít thanh khoản (đa số giờ
 * đứng yên) không lên đầu với "Moved together 100%".
 */
export const MIN_BOTH_MOVED_HOURS = 200;
/** Số cặp trả về. */
export const TOP_PAIRS = 10;
/** Truy vấn nến nặng: chạy tối đa mỗi giờ. */
const PAIRS_CACHE_MS = 3_600_000;
/** Funding hiện tại (mark prices): đọc SoDEX tối đa mỗi ngần này, dùng chung mọi request. */
const FUNDING_CACHE_MS = 60_000;
/** Truy vấn nến 30 ngày: quá thời gian thì huỷ (lỗi 500 thay vì giữ kết nối DB). */
const QUERY_TIMEOUT_MS = 15_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const querySchema = z.object({ venue: z.enum(["sodex", "ondo"]) });

/** Thống kê một cặp (số thực: thống kê, không phải tiền), chưa định hướng A/B. */
export interface PairStats {
  together: number;
  correlation: number;
  hours: number;
  /** Số giờ cả hai cùng biến động (mẫu số của `together`). */
  bothMoved: number;
}

/**
 * Lợi nhuận 1h từ close cuối mỗi giờ (`hourMs` → close). r_t = close_t / close_{t−1} − 1, chỉ khi giờ t−1 có close (liền
 * nhau); close ≤ 0 coi như thiếu.
 */
export function hourlyReturns(closes: ReadonlyMap<number, number>): Map<number, number> {
  const out = new Map<number, number>();
  for (const [h, close] of closes) {
    const prev = closes.get(h - HOUR_MS);
    if (prev === undefined || !(prev > 0) || !(close > 0)) continue;
    out.set(h, close / prev - 1);
  }
  return out;
}

/**
 * Thống kê hai chuỗi lợi nhuận 1h trên các giờ cả hai cùng có. Null khi: ít hơn `minHours` giờ chung, không giờ nào cả hai
 * cùng động đủ `minBothMoved` giờ (mẫu số của `together`), hoặc phương sai một bên = 0 (Pearson không xác định).
 */
export function pairStats(
  a: ReadonlyMap<number, number>,
  b: ReadonlyMap<number, number>,
  minHours = MIN_ALIGNED_HOURS,
  minBothMoved = MIN_BOTH_MOVED_HOURS,
): PairStats | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [h, ra] of a) {
    const rb = b.get(h);
    if (rb === undefined) continue;
    xs.push(ra);
    ys.push(rb);
  }
  const n = xs.length;
  if (n < minHours || n === 0) return null;
  let moving = 0;
  let same = 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    const x = xs[i] ?? 0;
    const y = ys[i] ?? 0;
    sumX += x;
    sumY += y;
    if (x !== 0 && y !== 0) {
      moving++;
      if (Math.sign(x) === Math.sign(y)) same++;
    }
  }
  if (moving === 0 || moving < minBothMoved) return null;
  const mx = sumX / n;
  const my = sumY / n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - mx;
    const dy = (ys[i] ?? 0) - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  const r = Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy)));
  return { together: same / moving, correlation: r, hours: n, bothMoved: moving };
}

/**
 * Mọi cặp đủ dữ liệu, xếp theo tương quan lợi nhuận nến 1h giảm dần (S14), hoà thì `together`; tên trong cặp theo thứ tự
 * chữ cái. `together` chỉ là số hiển thị phụ.
 */
export function rankPairs(
  returns: ReadonlyMap<string, ReadonlyMap<number, number>>,
  minHours = MIN_ALIGNED_HOURS,
  minBothMoved = MIN_BOTH_MOVED_HOURS,
): ({ a: string; b: string } & PairStats)[] {
  const names = [...returns.keys()].sort();
  const out: ({ a: string; b: string } & PairStats)[] = [];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = names[i] ?? "";
      const b = names[j] ?? "";
      const s = pairStats(
        returns.get(a) ?? new Map(),
        returns.get(b) ?? new Map(),
        minHours,
        minBothMoved,
      );
      if (s !== null) out.push({ a, b, ...s });
    }
  }
  return out.sort((x, y) => y.correlation - x.correlation || y.together - x.together);
}

/** Chuỗi thập phân 4 chữ số (không mũ, không "-0"). */
function fixed4(x: number): string {
  const d = dec(x.toString()).toDecimalPlaces(4);
  return d.isZero() ? "0" : d.toFixed();
}

/** Close cuối mỗi giờ của các market trong 30 ngày (DISTINCT ON: chạy cả Postgres thường, không cần hàm Timescale). */
async function hourlyCloses(db: Db, markets: string[], now: number) {
  const since = new Date(now - HEDGE_WINDOW_DAYS * DAY_MS);
  // Transaction chỉ đọc có `SET LOCAL statement_timeout` (hợp lệ qua PgBouncer), như sodex-debugger.
  const res = await db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${String(QUERY_TIMEOUT_MS)}`));
      return tx.execute<{ market: string; h: Date | string; close: string }>(sql`
    select distinct on (${candles1m.market}, date_trunc('hour', ${candles1m.ts}))
      ${candles1m.market} as market, date_trunc('hour', ${candles1m.ts}) as h, ${candles1m.close}::text as close
    from ${candles1m}
    where ${candles1m.market} in (${sql.join(
      markets.map((m) => sql`${m}`),
      sql`, `,
    )})
      and ${candles1m.ts} > ${since}
      and ${candles1m.ts} <= ${new Date(now)}
    order by ${candles1m.market}, date_trunc('hour', ${candles1m.ts}), ${candles1m.ts} desc`);
    },
    { accessMode: "read only" },
  );
  const byMarket = new Map<string, Map<number, number>>();
  for (const row of res.rows) {
    const h = new Date(row.h).getTime();
    const close = Number(row.close);
    if (!Number.isFinite(h) || !Number.isFinite(close)) continue;
    const m = byMarket.get(row.market) ?? new Map<number, number>();
    m.set(h, close);
    byMarket.set(row.market, m);
  }
  return byMarket;
}

interface PairsCacheValue {
  at: number;
  markets: string;
  ranked: ({ a: string; b: string } & PairStats)[];
}
/** Cache theo client SoDEX (mỗi app một client), như `bots/funding.ts`. */
const pairsCache = new WeakMap<object, PairsCacheValue>();
/**
 * Lần tính đang chạy theo client: nhiều request cùng lúc khi cache hết hạn dùng chung một promise (một truy vấn nến), không
 * mỗi request một truy vấn.
 */
const pairsInFlight = new WeakMap<object, { markets: string; promise: Promise<PairsCacheValue> }>();

async function computePairs(deps: HedgePairsDeps, markets: string[], key: string, now: number) {
  const closes =
    markets.length < 2
      ? new Map<string, Map<number, number>>()
      : await hourlyCloses(deps.db, markets, now);
  const returns = new Map<string, Map<number, number>>();
  for (const [m, c] of closes) returns.set(m, hourlyReturns(c));
  const value: PairsCacheValue = { at: now, markets: key, ranked: rankPairs(returns) };
  pairsCache.set(deps.rest, value);
  return value;
}

async function rankedPairs(deps: HedgePairsDeps, markets: string[], now: number) {
  const key = [...markets].sort().join(",");
  const cached = pairsCache.get(deps.rest);
  if (cached?.markets === key && now - cached.at < PAIRS_CACHE_MS) return cached;
  const running = pairsInFlight.get(deps.rest);
  if (running?.markets === key) return running.promise;
  const promise = computePairs(deps, markets, key, now).finally(() => {
    if (pairsInFlight.get(deps.rest)?.promise === promise) pairsInFlight.delete(deps.rest);
  });
  pairsInFlight.set(deps.rest, { markets: key, promise });
  return promise;
}

/** Funding hiện tại theo market từ mark prices, cache `FUNDING_CACHE_MS` theo client và dùng chung lần đọc đang chạy. */
const fundingCache = new WeakMap<object, { at: number; value: Map<string, string> }>();
const fundingInFlight = new WeakMap<object, Promise<Map<string, string>>>();

async function currentFunding(deps: HedgePairsDeps, now: number): Promise<Map<string, string>> {
  const cached = fundingCache.get(deps.rest);
  if (cached !== undefined && now - cached.at < FUNDING_CACHE_MS) return cached.value;
  const running = fundingInFlight.get(deps.rest);
  if (running !== undefined) return running;
  const promise = (async () => {
    try {
      const value = new Map<string, string>();
      for (const p of await deps.rest.getMarkPrices()) value.set(p.symbol, p.fundingRate);
      fundingCache.set(deps.rest, { at: now, value });
      return value;
    } catch {
      // Mark prices lỗi: funding null cho mọi market (không cache lỗi), vẫn trả danh sách và cặp.
      return new Map<string, string>();
    } finally {
      fundingInFlight.delete(deps.rest);
    }
  })();
  fundingInFlight.set(deps.rest, promise);
  return promise;
}

export async function hedgePairs(deps: HedgePairsDeps): Promise<HedgePairs> {
  const now = deps.now().getTime();
  const symbols = (await deps.rest.getPerpsSymbols()).filter((s) => s.status === "TRADING");
  const funding = await currentFunding(deps, now);
  const markets: HedgeMarket[] = symbols
    .map((s) => ({
      market: s.name,
      fundingRate: funding.get(s.name) ?? null,
      makerFee: s.makerFee ?? null,
      takerFee: s.takerFee ?? null,
      maxLeverage: s.maxLeverage,
    }))
    .sort((x, y) => x.market.localeCompare(y.market));
  const { at, ranked } = await rankedPairs(
    deps,
    markets.map((m) => m.market),
    now,
  );
  const pairs: HedgePair[] = ranked.slice(0, TOP_PAIRS).map((p) => {
    const fa = funding.get(p.a);
    const fb = funding.get(p.b);
    // A = funding thấp hơn lúc đọc; thiếu funding một bên hoặc bằng nhau thì theo chữ cái (p.a < p.b sẵn).
    const swap = fa !== undefined && fb !== undefined && dec(fb).lt(fa);
    return {
      marketA: swap ? p.b : p.a,
      marketB: swap ? p.a : p.b,
      together: fixed4(p.together),
      correlation: fixed4(p.correlation),
      hours: p.hours,
    };
  });
  return {
    venue: "sodex",
    windowDays: HEDGE_WINDOW_DAYS,
    markets,
    pairs,
    asOf: new Date(at).toISOString(),
  };
}

/** Đòn bẩy tối đa nguyên (sàn xuống) từ instrument; null / < 1 = không có. */
function intLeverage(v: string | null): number | null {
  if (v === null) return null;
  const n = dec(v).floor();
  return n.gte(1) ? n.toNumber() : null;
}

/**
 * Hedge trên Ondo (#734): market Ondo đang mở (`disabled` false), phí maker / taker và đòn bẩy từ instrument, funding null.
 * Không có cặp gợi ý: chưa lưu nến Ondo đủ 30 ngày nên không đo được (rỗng, UI hiện "no pairs", không bịa số).
 */
export async function hedgeOndoMarkets(
  ondo: NonNullable<HedgePairsDeps["ondo"]>,
  now: Date,
): Promise<HedgePairs> {
  const symbols = await ondo.markets();
  const instruments = await Promise.all(symbols.map((m) => ondo.instrument(m)));
  const markets: HedgeMarket[] = instruments
    .filter((i): i is MdInstrumentValue => i !== null && !i.disabled)
    .map((i) => ({
      market: i.market,
      fundingRate: null,
      makerFee: i.makerFee ?? null,
      takerFee: i.takerFee ?? null,
      maxLeverage: intLeverage(i.maxLeverage),
    }))
    .sort((x, y) => x.market.localeCompare(y.market));
  return {
    venue: "ondo",
    windowDays: HEDGE_WINDOW_DAYS,
    markets,
    pairs: [],
    asOf: now.toISOString(),
  };
}

/**
 * Market cho Hedge `two_exchanges` (màn B, H6e #730): Perps SoDEX đang TRADING ghép với market Ondo đang mở theo base asset
 * (`hedgePairMarkets`, DEC-439 Q1), kèm phí / đòn bẩy / funding của từng sàn (như `venue=sodex` và `venue=ondo`) và giá
 * gần nhất của từng sàn. Giá lỗi / thiếu thì null; không làm hỏng request.
 */
export async function hedgeTwoMarkets(deps: HedgePairsDeps): Promise<HedgeTwoMarkets> {
  const ondo = deps.ondo;
  if (ondo === undefined) return { markets: [], asOf: deps.now().toISOString() };
  const now = deps.now().getTime();
  const [symbols, funding, onMarkets] = await Promise.all([
    deps.rest.getPerpsSymbols(),
    currentFunding(deps, now),
    hedgeOndoMarkets(ondo, deps.now()),
  ]);
  const sodex = new Map(
    symbols
      .filter((s) => s.status === "TRADING")
      .map((s) => [
        s.name,
        {
          market: s.name,
          fundingRate: funding.get(s.name) ?? null,
          makerFee: s.makerFee ?? null,
          takerFee: s.takerFee ?? null,
          maxLeverage: s.maxLeverage,
        } satisfies HedgeMarket,
      ]),
  );
  const ondoBy = new Map(onMarkets.markets.map((m) => [m.market, m]));
  const last = async (
    read: ((m: string) => Promise<{ price: string; at: number } | null>) | undefined,
    market: string,
  ) => {
    const v = read === undefined ? null : await read(market).catch(() => null);
    return v === null ? null : { price: v.price, at: new Date(v.at).toISOString() };
  };
  const pairs = hedgePairMarkets([...sodex.keys()], [...ondoBy.keys()]);
  const markets = await Promise.all(
    pairs.flatMap((p) => {
      const s = sodex.get(p.sodex);
      const o = ondoBy.get(p.ondo);
      if (s === undefined || o === undefined) return [];
      return [
        (async () => ({
          asset: p.asset,
          sodex: s,
          ondo: o,
          sodexLast: await last(deps.lastPrice, p.sodex),
          ondoLast: await last(ondo.lastPrice, p.ondo),
        }))(),
      ];
    }),
  );
  return { markets, asOf: new Date(now).toISOString() };
}

export function registerHedgePairRoutes(app: FastifyInstance, deps: HedgePairsDeps): void {
  app.get("/api/v1/team/hedge/pairs", async (request) => {
    if (!deps.enabled()) throw new AppError(ErrorCode.notFound, "Not found.");
    const auth = requireAuth(request);
    if (!(await isTeamUser(deps.db, auth.userId)))
      throw new AppError(ErrorCode.notFound, "Not found.");
    const q = parseOrThrow(querySchema, request.query);
    if (q.venue === "ondo") {
      if (deps.ondo?.enabled() !== true) throw new AppError(ErrorCode.notFound, "Not found.");
      return hedgeOndoMarkets(deps.ondo, deps.now());
    }
    return hedgePairs(deps);
  });
  // H6e (#730): market Two exchanges. Cần cả Hedge và Ondo bật (bot `multi`, DEC-439 mục 5).
  app.get("/api/v1/team/hedge/two-markets", async (request) => {
    if (!deps.enabled() || deps.ondo?.enabled() !== true)
      throw new AppError(ErrorCode.notFound, "Not found.");
    const auth = requireAuth(request);
    if (!(await isTeamUser(deps.db, auth.userId)))
      throw new AppError(ErrorCode.notFound, "Not found.");
    return hedgeTwoMarkets(deps);
  });
}
