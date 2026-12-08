import { botEvents, bots, botRuntime, botVersions, sodexAccounts, type Db } from "@drift/db";
import {
  dec,
  Decimal,
  type IndexActivity,
  type IndexRules,
  isStockIndexConfig,
  STOCK_TOKENS,
  Strategy,
  Venue,
  type IndexEntry,
  type StockAggregate,
  type StockHolding,
  type StockIndexPortfolioResponse,
  type StoppedIndex,
  type StoppedStock,
} from "@drift/shared";
import type { SodexRestClient } from "@drift/sodex";
import {
  REBAL_BUY_DONE_RE,
  REBAL_BUY_SPENT_RE,
  REBAL_LOG,
  type RebalancingConfig,
  rebalancingSchema,
} from "@drift/strategies";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { getAddress } from "viem";
import { z } from "zod";

// GET /api/v1/portfolio/stock-indexes (#632, DEC-413): tổng hợp rổ cổ phiếu bot Rebalancing Stock Index đang giữ.
// Chỉ đọc; không ghi gì vào DB. Quy tắc 8: trường không tính được → null (không bao giờ 0).
// DEC-414: chỉ bot `live` (quy tắc 2: bot paper không phải tiền thật). Bot `stopped` không còn được DeskLabs theo dõi
// (người dùng có thể bán trên SoDEX) → nằm ở danh sách `stopped` riêng, không cộng vào tổng hay look-through.
// DEC-417: bot `stopped` có bảng từng mã (số lúc dừng theo sổ bot) + `spotNow` đọc số dư Spot thật (chỉ đọc, mỗi account
// một lần đọc balances + một lần symbols, chỉ khi có bot đã dừng); đọc lỗi → `spotNow` null.

export interface StockIndexPortfolioDeps {
  db: Db;
  /** Giá gần nhất của nhiều market một lần (MGET Redis `md:last:*`). */
  prices: (markets: readonly string[]) => Promise<Record<string, string>>;
  /** Đọc số dư Spot thật cho index đã dừng (DEC-417), chỉ đọc. */
  rest: Pick<SodexRestClient, "getSpotBalances" | "getSpotSymbols">;
  log: { warn(obj: Record<string, unknown>, msg: string): void };
}

/** Subset của RebalancingState mà endpoint này cần; parse bằng zod (C2). */
const runtimeStateSchema = z.object({
  holdings: z.record(z.string(), z.string()).default({}),
  fees: z.string().default("0"),
  cash: z.string().nullable().optional(),
  lastRebalanceAt: z.number().nullable().optional(),
  /** Số lần rebalance (không tính lần phân bổ đầu); `lastRebalanceAt` cũng được ghi ở lần phân bổ đầu. */
  rebalances: z.number().optional(),
  /** Sổ giá vốn từng mã (#615, DEC-410): tổng giá vốn (gồm phí mua) của số đang giữ. Thiếu ở bot cũ → "Not available". */
  cost: z.record(z.string(), z.string()).optional(),
  /** Ngân sách của kế hoạch mua chưa tới kỳ (#615): chưa "put in". */
  reserve: z.string().optional(),
  buysDone: z.number().optional(),
  nextBuyAt: z.number().nullable().optional(),
});

type ParsedRuntimeState = z.infer<typeof runtimeStateSchema>;

const STOCK_NAME_BY_TICKER = new Map(STOCK_TOKENS.map((t) => [t.ticker, t.name] as const));

export async function stockIndexPortfolio(
  deps: StockIndexPortfolioDeps,
  userId: string,
): Promise<StockIndexPortfolioResponse> {
  // 1. Lấy danh sách bot rebalancing, không archived, của userId hiện tại.
  const rows = await deps.db
    .select({
      bot: bots,
      state: botRuntime.state,
      config: sql<unknown>`coalesce(${botVersions.config}, (select bv.config from bot_versions bv where bv.bot_id = ${bots.id} order by bv.version desc limit 1))`,
    })
    .from(bots)
    .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
    .leftJoin(botRuntime, eq(botRuntime.botId, bots.id))
    .where(
      and(
        eq(bots.userId, userId),
        eq(bots.strategy, Strategy.rebalancing),
        eq(bots.mode, "live"),
        // Stock Index giao dịch Spot SoDEX (#675: bot Ondo không thuộc màn này).
        eq(bots.venue, Venue.sodex),
        ne(bots.state, "archived"),
        ne(bots.state, "draft"),
      ),
    )
    .orderBy(desc(bots.updatedAt));

  // 2. Lọc chỉ Stock Index config (toàn cổ phiếu); tách bot đã dừng ra danh sách riêng (DEC-414).
  const allStockBots = rows.filter((r) => isStockIndexConfig(r.bot.strategy, r.config));
  const stoppedBots = allStockBots.filter((r) => r.bot.state === "stopped");
  const stockBots = allStockBots.filter((r) => r.bot.state !== "stopped");

  // 3. Thu thập tất cả market cần giá (cả bot đã dừng: bảng từng mã dùng giá spot mới nhất, DEC-417).
  const allMarkets = new Set<string>();
  for (const r of allStockBots) {
    const parsed = rebalancingSchema.safeParse(r.config);
    if (!parsed.success) continue;
    for (const a of parsed.data.assets) {
      if (a.market !== undefined) allMarkets.add(a.market);
    }
  }

  // 4. Lấy giá spot.
  // Đọc giá lỗi: ghi log (không nuốt lỗi, quy định code 5) và để mọi giá null → "Not available".
  const priceMap =
    allMarkets.size === 0
      ? {}
      : await deps.prices([...allMarkets]).catch((error: unknown): Record<string, string> => {
          deps.log.warn(
            {
              markets: allMarkets.size,
              err: error instanceof Error ? error.message : "unknown",
            },
            "stock indexes: price read failed",
          );
          return {};
        });

  const [stopped, activity] = await Promise.all([
    stoppedIndexes(deps, stoppedBots, priceMap),
    indexActivity(deps.db, allStockBots),
  ]);
  if (stockBots.length === 0) {
    return {
      indexes: [],
      stopped,
      stocks: [],
      activity,
      total: { value: null, cost: "0", result: null, feesTotal: "0" },
    };
  }

  // 5. Xây IndexEntry cho từng bot.
  const indexes: IndexEntry[] = [];
  for (const r of stockBots) {
    const parsed = rebalancingSchema.safeParse(r.config);
    if (!parsed.success) continue;
    const cfg = parsed.data;

    // State runtime (holdings, fees, cash). Parse bằng zod (C2: dữ liệu ngoài đi qua zod).
    const runtimeState = parseState(r.state);
    const fees = runtimeState?.fees ?? "0";
    const investment = cfg.investment;
    // "Put in" = phần tiền đã đưa vào rổ: investment trừ ngân sách kế hoạch mua chưa tới kỳ (#615). Bot không có kế hoạch
    // mua thì reserve thiếu → bằng investment.
    const reserve = runtimeState?.reserve ?? "0";
    const putIn = Decimal.max(0, dec(investment).sub(dec(reserve))).toString();

    // Xây StockHolding cho từng tài sản (trừ quoteAsset).
    const { stocks: stockHoldings, valueSum: stocksValue } = holdingsOf(
      cfg,
      runtimeState,
      priceMap,
    );
    let valueSum: Decimal | null = stocksValue;

    // Cộng thêm cash vào valueSum (tiền chưa đầu tư nằm trong cash).
    const cashVal = runtimeState?.cash ?? null;
    if (cashVal !== null && valueSum !== null) {
      valueSum = valueSum.add(dec(cashVal));
    }
    // Nếu không có cash thì vẫn tính (nhưng thiếu phần cash → chấp nhận).

    const totalValue = valueSum !== null ? valueSum.toString() : null;
    const result = totalValue !== null ? dec(totalValue).sub(dec(putIn)).toString() : null;

    // nextAction: đọc từ config và state.
    // Lần mua kế tiếp chỉ lấy từ `nextBuyAt` của kế hoạch mua (#615); không suy ra từ lần rebalance trước.
    let nextAction: IndexEntry["nextAction"] = null;
    const plan = cfg.buyPlan;
    const nextBuyAt = runtimeState?.nextBuyAt ?? null;
    const buysDone = runtimeState?.buysDone ?? null;
    if (plan !== undefined && nextBuyAt !== null && buysDone !== null && buysDone < plan.buyCount) {
      nextAction = {
        type: "buy",
        at: nextBuyAt,
        amount: plan.amountPerBuy,
        buyNumber: buysDone + 1,
        buyCount: plan.buyCount,
        frequency: plan.frequency,
      };
    } else if (cfg.rebalanceWhen === "threshold" && cfg.thresholdPct !== undefined) {
      nextAction = { type: "rebalance", threshold: Number(cfg.thresholdPct) };
    }

    indexes.push({
      botId: r.bot.id,
      name: r.bot.name,
      state: r.bot.state,
      // "Sell and stop" đang chạy (DEC-409), cùng công thức với `selling` của bots API.
      selling: r.bot.state === "stopping" && r.bot.closeOnStop,
      stocks: stockHoldings,
      value: totalValue,
      cost: putIn,
      feesTotal: fees,
      result,
      nextAction,
      cash: cashVal,
      rules: rulesOf(cfg, runtimeState),
      lastRebalanceAt: lastRebalanceOf(runtimeState),
    });
  }

  // 6. Gộp stocks qua mọi bot.
  const stockMap = new Map<
    string,
    {
      name: string;
      inIndexes: string[];
      quantity: Decimal;
      price: string | null;
      totalValue: Decimal | null;
      /** Tổng giá vốn đang giữ; null khi một index chứa mã này không dựng được giá vốn. */
      costHeld: Decimal | null;
    }
  >();

  for (const idx of indexes) {
    for (const h of idx.stocks) {
      const existing = stockMap.get(h.ticker);
      const price = h.price;
      const qty = dec(h.holding);
      const val = h.value !== null ? dec(h.value) : null;
      // Index giữ 0 mã này không làm hỏng giá vốn gộp; index có giữ mà không có sổ giá vốn → null.
      const held = dec(h.holding).gt(0);
      const c = held ? (h.costHeld === null ? null : dec(h.costHeld)) : new Decimal(0);
      if (existing === undefined) {
        stockMap.set(h.ticker, {
          name: STOCK_NAME_BY_TICKER.get(h.ticker) ?? h.ticker,
          inIndexes: [idx.name],
          quantity: qty,
          price,
          totalValue: val,
          costHeld: c,
        });
      } else {
        existing.inIndexes.push(idx.name);
        existing.quantity = existing.quantity.add(qty);
        if (existing.totalValue !== null && val !== null) {
          existing.totalValue = existing.totalValue.add(val);
        } else {
          existing.totalValue = null;
        }
        existing.costHeld =
          existing.costHeld !== null && c !== null ? existing.costHeld.add(c) : null;
        // Giá dùng bản mới nhất (mọi bot dùng chung giá spot theo market).
        if (price !== null) existing.price = price;
      }
    }
  }

  // Share = phần của mã trong tổng giá trị cổ phiếu (không tính tiền mặt chưa đầu tư), như cột Share của bản phác.
  const stockValues = [...stockMap.values()];
  const stocksTotal = stockValues.every((s) => s.totalValue !== null)
    ? stockValues.reduce((acc, s) => acc.add(s.totalValue ?? 0), new Decimal(0))
    : null;
  // Tổng value của mọi index (gồm tiền mặt của bot).
  const grandTotal = indexes.every((i) => i.value !== null)
    ? indexes.reduce((s, i) => {
        const v = i.value;
        return v !== null ? s.add(dec(v)) : s;
      }, new Decimal(0))
    : null;

  const stocks: StockAggregate[] = [...stockMap.entries()].map(([ticker, s]) => {
    const totalVal = s.totalValue !== null ? s.totalValue.toString() : null;
    const sharePct =
      stocksTotal !== null && totalVal !== null && !stocksTotal.isZero()
        ? Number(dec(totalVal).div(stocksTotal).mul(100).toDecimalPlaces(2))
        : null;
    const qtyPositive = s.quantity.gt(0);
    const avgCost =
      s.costHeld !== null && qtyPositive ? s.costHeld.div(s.quantity).toString() : null;
    const result =
      s.costHeld !== null && qtyPositive && s.totalValue !== null
        ? s.totalValue.sub(s.costHeld).toString()
        : null;
    return {
      ticker,
      name: s.name,
      inIndexes: s.inIndexes,
      quantity: s.quantity.toString(),
      price: s.price,
      value: totalVal,
      avgCost,
      result,
      sharePct,
    };
  });

  // 7. Totals.
  const totalCost = indexes.reduce((s, i) => s.add(dec(i.cost)), new Decimal(0));
  const totalFees = indexes.reduce((s, i) => s.add(dec(i.feesTotal)), new Decimal(0));
  const totalValue = grandTotal !== null ? grandTotal.toString() : null;
  const totalResult = totalValue !== null ? dec(totalValue).sub(totalCost).toString() : null;

  return {
    indexes,
    stopped,
    stocks,
    activity,
    total: {
      value: totalValue,
      cost: totalCost.toString(),
      result: totalResult,
      feesTotal: totalFees.toString(),
    },
  };
}

interface StockBotRow {
  bot: typeof bots.$inferSelect;
  state: unknown;
  config: unknown;
}

const parseState = (raw: unknown): ParsedRuntimeState | null =>
  runtimeStateSchema.nullable().catch(null).parse(raw);

/** Bảng từng mã (trừ quote asset) theo sổ của bot + tổng giá trị cổ phiếu (null khi thiếu giá bất kỳ mã nào). */
function holdingsOf(
  cfg: RebalancingConfig,
  state: ParsedRuntimeState | null,
  priceMap: Record<string, string>,
): { stocks: StockHolding[]; valueSum: Decimal | null } {
  const holdings = state?.holdings ?? {};
  const costBook = state?.cost;
  const stocks: StockHolding[] = [];
  let valueSum: Decimal | null = new Decimal(0);
  for (const a of cfg.assets) {
    if (a.asset === cfg.quoteAsset || a.market === undefined) continue;
    const qty = holdings[a.asset] ?? "0";
    const price = priceMap[a.market] ?? null;
    const value = price !== null ? dec(qty).mul(dec(price)).toString() : null;
    valueSum = value !== null && valueSum !== null ? valueSum.add(dec(value)) : null;
    // avgCost = giá vốn đang giữ / số lượng (sổ giá vốn #615); bot cũ không có sổ hoặc không giữ gì → null.
    const assetCost = costBook?.[a.asset];
    const costHeld = assetCost !== undefined && dec(qty).gt(0) ? assetCost : null;
    stocks.push({
      ticker: a.asset,
      holding: qty,
      targetPct: Number(a.weightPct),
      avgCost: costHeld === null ? null : dec(costHeld).div(dec(qty)).toString(),
      costHeld,
      price,
      value,
    });
  }
  return { stocks, valueSum };
}

/** Quy tắc của index (DEC-417): chép từ config + tiến độ kế hoạch mua trong state; thiếu → null. */
function rulesOf(cfg: RebalancingConfig, state: ParsedRuntimeState | null): IndexRules {
  const plan = cfg.buyPlan;
  return {
    rebalanceWhen: cfg.rebalanceWhen,
    thresholdPct:
      cfg.rebalanceWhen === "threshold" && cfg.thresholdPct !== undefined
        ? Number(cfg.thresholdPct)
        : null,
    schedule: cfg.rebalanceWhen === "schedule" ? (cfg.schedule ?? null) : null,
    buyPlan:
      plan === undefined
        ? null
        : {
            amount: plan.amountPerBuy,
            frequency: plan.frequency,
            dayOfWeek: plan.dayOfWeek ?? null,
            dayOfMonth: plan.dayOfMonth ?? null,
            time: plan.time,
            timeZone: plan.timeZone,
            buyCount: plan.buyCount,
            buysDone: state?.buysDone ?? null,
          },
    reserve: plan === undefined ? null : (state?.reserve ?? null),
  };
}

/**
 * Lần rebalance gần nhất: state ghi `lastRebalanceAt` cả ở lần phân bổ đầu, nên chỉ trả khi đã có ít nhất một lần rebalance
 * (`rebalances > 0`); không thì null.
 */
function lastRebalanceOf(state: ParsedRuntimeState | null): string | null {
  const at = state?.lastRebalanceAt ?? null;
  if (at === null || (state?.rebalances ?? 0) <= 0) return null;
  return new Date(at).toISOString();
}

interface RealSpot {
  /** Số dư Spot thật theo coin (`total`). */
  balances: Map<string, string>;
  /** market → baseCoin. */
  baseCoin: Map<string, string>;
  /** market → mức lệnh tối thiểu của SoDEX (#647). */
  minOrder: Map<string, MinOrder>;
}

interface MinOrder {
  minQuantity: string;
  minNotional: string;
}

/**
 * #647: số dư Spot thật dưới mức lệnh tối thiểu của market (không bán được). null khi số dư = 0 hoặc thiếu số dư, giá
 * hay quy tắc market (không đoán).
 */
export function belowMinOrderOf(
  spotNow: string | null,
  price: string | null,
  rules: MinOrder | undefined,
): boolean | null {
  if (spotNow === null || price === null || rules === undefined) return null;
  const qty = dec(spotNow);
  if (!qty.gt(0)) return null;
  return qty.lt(rules.minQuantity) || qty.mul(price).lt(rules.minNotional);
}

/**
 * Số dư Spot thật cho mọi account có bot đã dừng (DEC-417): mỗi account một lần `getSpotBalances`, chung một lần
 * `getSpotSymbols`. Đọc lỗi → account đó không có trong kết quả (UI "Not available"), có ghi log.
 */
async function realSpotByAccount(
  deps: StockIndexPortfolioDeps,
  accountIds: readonly string[],
): Promise<Map<string, RealSpot>> {
  const out = new Map<string, RealSpot>();
  if (accountIds.length === 0) return out;
  const accounts = await deps.db
    .select({
      id: sodexAccounts.id,
      address: sodexAccounts.address,
      sodexAccountId: sodexAccounts.sodexAccountId,
    })
    .from(sodexAccounts)
    .where(inArray(sodexAccounts.id, [...accountIds]));
  if (accounts.length === 0) return out;
  const warn = (err: unknown, msg: string) => {
    deps.log.warn({ err: err instanceof Error ? err.message : "unknown" }, msg);
  };
  let baseCoin: Map<string, string>;
  let minOrder: Map<string, MinOrder>;
  try {
    const symbols = await deps.rest.getSpotSymbols();
    baseCoin = new Map(symbols.map((x) => [x.name, x.baseCoin] as const));
    minOrder = new Map(
      symbols.map(
        (x) => [x.name, { minQuantity: x.minQuantity, minNotional: x.minNotional }] as const,
      ),
    );
  } catch (err) {
    warn(err, "stock indexes: spot symbols read failed");
    return out;
  }
  await Promise.all(
    accounts.map(async (a) => {
      try {
        const balances = await deps.rest.getSpotBalances(getAddress(a.address), a.sodexAccountId);
        out.set(a.id, {
          balances: new Map(balances.map((b) => [b.coin, b.total] as const)),
          baseCoin,
          minOrder,
        });
      } catch (err) {
        warn(err, "stock indexes: spot balances read failed");
      }
    }),
  );
  return out;
}

/**
 * Bot đã dừng: tên, mã trong rổ, lúc dừng (sự kiện "Stopped" gần nhất), số mã còn giữ lúc dừng, bảng từng mã theo sổ bot
 * + `spotNow` thật (DEC-417), tiền mặt, quy tắc.
 */
async function stoppedIndexes(
  deps: StockIndexPortfolioDeps,
  list: readonly StockBotRow[],
  priceMap: Record<string, string>,
): Promise<StoppedIndex[]> {
  if (list.length === 0) return [];
  const [events, real] = await Promise.all([
    deps.db
      .selectDistinctOn([botEvents.botId], {
        botId: botEvents.botId,
        occurredAt: botEvents.occurredAt,
      })
      .from(botEvents)
      .where(
        and(
          inArray(
            botEvents.botId,
            list.map((r) => r.bot.id),
          ),
          eq(botEvents.type, "state"),
          eq(botEvents.decision, "Stopped"),
        ),
      )
      .orderBy(botEvents.botId, desc(botEvents.occurredAt)),
    realSpotByAccount(deps, [...new Set(list.flatMap((r) => r.bot.sodexAccountId ?? []))]),
  ]);
  const stoppedAt = new Map(events.map((e) => [e.botId, e.occurredAt] as const));
  const out: StoppedIndex[] = [];
  for (const r of list) {
    const parsed = rebalancingSchema.safeParse(r.config);
    if (!parsed.success) continue;
    const cfg = parsed.data;
    const state = parseState(r.state);
    const { stocks: held } = holdingsOf(cfg, state, priceMap);
    const spot = r.bot.sodexAccountId === null ? undefined : real.get(r.bot.sodexAccountId);
    const stocks: StoppedStock[] = held.map((h) => {
      const market = cfg.assets.find((a) => a.asset === h.ticker)?.market;
      const coin = market === undefined ? undefined : spot?.baseCoin.get(market);
      // Đã đọc được số dư mà account không có dòng coin này = số dư thật là 0 (không phải đoán).
      const spotNow =
        spot === undefined || coin === undefined ? null : (spot.balances.get(coin) ?? "0");
      const rules = market === undefined ? undefined : spot?.minOrder.get(market);
      return { ...h, spotNow, belowMinOrder: belowMinOrderOf(spotNow, h.price, rules) };
    });
    const at = stoppedAt.get(r.bot.id);
    out.push({
      botId: r.bot.id,
      name: r.bot.name,
      tickers: held.map((h) => h.ticker),
      stoppedAt: at === undefined ? null : at.toISOString(),
      holdingsAtStop: held.filter((h) => dec(h.holding).gt(0)).length,
      stocks,
      cash: state?.cash ?? null,
      rules: rulesOf(cfg, state),
      lastRebalanceAt: lastRebalanceOf(state),
    });
  }
  return out;
}

const ACTIVITY_LIMIT = 50;
const STATE_KINDS: Readonly<Record<string, IndexActivity["kind"]>> = {
  Running: "running",
  Paused: "paused",
  Stopped: "stopped",
};
const LOG_KINDS: Readonly<Record<string, IndexActivity["kind"]>> = {
  [REBAL_LOG.initial]: "initial",
  [REBAL_LOG.rebalanced]: "rebalanced",
  [REBAL_LOG.planFinished]: "planFinished",
};
/** Câu nhật ký S6 lấy từ `@drift/strategies` (rebalancing/log.ts): đổi câu ở đó thì ở đây đổi theo. */
const BUY_DONE = REBAL_BUY_DONE_RE;
const BUY_SPENT = REBAL_BUY_SPENT_RE;

/**
 * Activity của các index (DEC-417): dòng nhật ký bot đã ghi (bật / tạm dừng / dừng, phân bổ đầu, rebalance, mua xong, hết
 * kế hoạch), mới nhất trước. Số tiền chỉ có ở dòng mua, lấy từ chính dòng nhật ký; không đọc được → null.
 */
async function indexActivity(db: Db, list: readonly StockBotRow[]): Promise<IndexActivity[]> {
  if (list.length === 0) return [];
  const names = new Map(list.map((r) => [r.bot.id, r.bot.name] as const));
  const rows = await db
    .select({
      botId: botEvents.botId,
      type: botEvents.type,
      decision: botEvents.decision,
      why: botEvents.why,
      occurredAt: botEvents.occurredAt,
    })
    .from(botEvents)
    .where(
      and(
        inArray(botEvents.botId, [...names.keys()]),
        or(
          and(eq(botEvents.type, "state"), inArray(botEvents.decision, Object.keys(STATE_KINDS))),
          and(
            eq(botEvents.type, "decision"),
            or(
              inArray(botEvents.decision, Object.keys(LOG_KINDS)),
              sql`${botEvents.decision} ~ '^Buy [0-9]+ of [0-9]+ done$'`,
            ),
          ),
        ),
      ),
    )
    .orderBy(desc(botEvents.occurredAt))
    .limit(ACTIVITY_LIMIT);
  const out: IndexActivity[] = [];
  for (const e of rows) {
    const decision = e.decision ?? "";
    const kind =
      e.type === "state"
        ? STATE_KINDS[decision]
        : BUY_DONE.test(decision)
          ? "buy"
          : LOG_KINDS[decision];
    if (kind === undefined) continue;
    const spent = kind === "buy" ? (BUY_SPENT.exec(e.why ?? "")?.[1] ?? null) : null;
    out.push({
      botId: e.botId,
      name: names.get(e.botId) ?? "",
      at: e.occurredAt.toISOString(),
      kind,
      amount: spent,
    });
  }
  return out;
}
