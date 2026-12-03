import { botEvents, bots, botRuntime, botVersions, type Db } from "@drift/db";
import {
  dec,
  Decimal,
  isStockIndexConfig,
  STOCK_TOKENS,
  Strategy,
  type IndexEntry,
  type StockAggregate,
  type StockHolding,
  type StockIndexPortfolioResponse,
  type StoppedIndex,
} from "@drift/shared";
import { rebalancingSchema } from "@drift/strategies";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";

// GET /api/v1/portfolio/stock-indexes (#632, DEC-413): tổng hợp rổ cổ phiếu bot Rebalancing Stock Index đang giữ.
// Chỉ đọc; không ghi gì vào DB. Quy tắc 8: trường không tính được → null (không bao giờ 0).
// DEC-414: chỉ bot `live` (quy tắc 2: bot paper không phải tiền thật). Bot `stopped` không còn được DeskLabs theo dõi
// (người dùng có thể bán trên SoDEX) → nằm ở danh sách `stopped` riêng, không cộng vào tổng hay look-through.

export interface StockIndexPortfolioDeps {
  db: Db;
  /** Giá gần nhất của nhiều market một lần (MGET Redis `md:last:*`). */
  prices: (markets: readonly string[]) => Promise<Record<string, string>>;
  log: { warn(obj: Record<string, unknown>, msg: string): void };
}

/** Subset của RebalancingState mà endpoint này cần; parse bằng zod (C2). */
const runtimeStateSchema = z.object({
  holdings: z.record(z.string(), z.string()).default({}),
  fees: z.string().default("0"),
  cash: z.string().nullable().optional(),
  lastRebalanceAt: z.number().nullable().optional(),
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
        ne(bots.state, "archived"),
        ne(bots.state, "draft"),
      ),
    )
    .orderBy(desc(bots.updatedAt));

  // 2. Lọc chỉ Stock Index config (toàn cổ phiếu); tách bot đã dừng ra danh sách riêng (DEC-414).
  const allStockBots = rows.filter((r) => isStockIndexConfig(r.bot.strategy, r.config));
  const stopped = await stoppedIndexes(
    deps.db,
    allStockBots.filter((r) => r.bot.state === "stopped"),
  );
  const stockBots = allStockBots.filter((r) => r.bot.state !== "stopped");
  if (stockBots.length === 0) {
    return {
      indexes: [],
      stopped,
      stocks: [],
      total: { value: null, cost: "0", result: null, feesTotal: "0" },
    };
  }

  // 3. Thu thập tất cả market cần giá.
  const allMarkets = new Set<string>();
  for (const r of stockBots) {
    const parsed = rebalancingSchema.safeParse(r.config);
    if (!parsed.success) continue;
    for (const a of parsed.data.assets) {
      if (a.market !== undefined) allMarkets.add(a.market);
    }
  }

  // 4. Lấy giá spot.
  // Đọc giá lỗi: ghi log (không nuốt lỗi, quy định code 5) và để mọi giá null → "Not available".
  const priceMap = await deps
    .prices([...allMarkets])
    .catch((error: unknown): Record<string, string> => {
      deps.log.warn(
        {
          markets: allMarkets.size,
          err: error instanceof Error ? error.message : "unknown",
        },
        "stock indexes: price read failed",
      );
      return {};
    });

  // 5. Xây IndexEntry cho từng bot.
  const indexes: IndexEntry[] = [];
  for (const r of stockBots) {
    const parsed = rebalancingSchema.safeParse(r.config);
    if (!parsed.success) continue;
    const cfg = parsed.data;

    // State runtime (holdings, fees, cash). Parse bằng zod (C2: dữ liệu ngoài đi qua zod).
    const runtimeState: ParsedRuntimeState | null = runtimeStateSchema
      .nullable()
      .catch(null)
      .parse(r.state);
    const holdings = runtimeState?.holdings ?? {};
    const fees = runtimeState?.fees ?? "0";
    const investment = cfg.investment;
    // "Put in" = phần tiền đã đưa vào rổ: investment trừ ngân sách kế hoạch mua chưa tới kỳ (#615). Bot không có kế hoạch
    // mua thì reserve thiếu → bằng investment.
    const reserve = runtimeState?.reserve ?? "0";
    const putIn = Decimal.max(0, dec(investment).sub(dec(reserve))).toString();
    const costBook = runtimeState?.cost;

    // Xây StockHolding cho từng tài sản (trừ quoteAsset).
    const stockHoldings: StockHolding[] = [];
    let valueSum: Decimal | null = new Decimal(0);

    for (const a of cfg.assets) {
      if (a.asset === cfg.quoteAsset || a.market === undefined) continue;
      const qty = holdings[a.asset] ?? "0";
      const price = priceMap[a.market] ?? null;
      const value = price !== null ? dec(qty).mul(dec(price)).toString() : null;
      if (value !== null && valueSum !== null) {
        valueSum = valueSum.add(dec(value));
      } else {
        valueSum = null;
      }
      // avgCost = giá vốn đang giữ / số lượng (sổ giá vốn #615); bot cũ không có sổ hoặc không giữ gì → null.
      const assetCost = costBook?.[a.asset];
      const costHeld = assetCost !== undefined && dec(qty).gt(0) ? assetCost : null;
      stockHoldings.push({
        ticker: a.asset,
        holding: qty,
        targetPct: Number(a.weightPct),
        avgCost: costHeld === null ? null : dec(costHeld).div(dec(qty)).toString(),
        costHeld,
        price,
        value,
      });
    }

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

/** Bot đã dừng: tên, mã trong rổ, lúc dừng (sự kiện "Stopped" gần nhất) và số mã còn giữ lúc dừng. */
async function stoppedIndexes(db: Db, list: readonly StockBotRow[]): Promise<StoppedIndex[]> {
  if (list.length === 0) return [];
  const events = await db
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
    .orderBy(botEvents.botId, desc(botEvents.occurredAt));
  const stoppedAt = new Map(events.map((e) => [e.botId, e.occurredAt] as const));
  const out: StoppedIndex[] = [];
  for (const r of list) {
    const parsed = rebalancingSchema.safeParse(r.config);
    if (!parsed.success) continue;
    const cfg = parsed.data;
    const holdings = runtimeStateSchema.nullable().catch(null).parse(r.state)?.holdings ?? {};
    const tickers = cfg.assets
      .filter((a) => a.asset !== cfg.quoteAsset && a.market !== undefined)
      .map((a) => a.asset);
    const at = stoppedAt.get(r.bot.id);
    out.push({
      botId: r.bot.id,
      name: r.bot.name,
      tickers,
      stoppedAt: at === undefined ? null : at.toISOString(),
      holdingsAtStop: tickers.filter((tk) => dec(holdings[tk] ?? "0").gt(0)).length,
    });
  }
  return out;
}
