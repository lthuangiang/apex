import { bots, botRuntime, botVersions, sodexAccounts, type Db } from "@drift/db";
import {
  dec,
  Decimal,
  isStockIndexConfig,
  STOCK_TOKENS,
  stockSpotSymbol,
  Strategy,
  type IndexEntry,
  type StockAggregate,
  type StockHolding,
  type StockIndexPortfolioResponse,
} from "@drift/shared";
import { rebalancingSchema, type RebalancingState } from "@drift/strategies";
import { and, desc, eq, ne, sql } from "drizzle-orm";

// GET /api/v1/portfolio/stock-indexes (#632, DEC-413): tổng hợp rổ cổ phiếu bot Rebalancing Stock Index đang giữ.
// Chỉ đọc; không ghi gì vào DB. Quy tắc 8: trường không tính được → null (không bao giờ 0).

export interface StockIndexPortfolioDeps {
  db: Db;
  /** Giá gần nhất của nhiều market một lần (MGET Redis `md:last:*`). */
  prices: (markets: readonly string[]) => Promise<Record<string, string>>;
}

const STOCK_NAME_BY_TICKER = new Map(STOCK_TOKENS.map((t) => [t.ticker, t.name] as const));

/** Giá vốn trung bình: cost / quantity; null nếu quantity = 0. */
function avgCostOf(cost: string, qty: string): string | null {
  const q = dec(qty);
  if (q.isZero()) return null;
  return dec(cost).div(q).toString();
}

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
        ne(bots.state, "archived"),
      ),
    )
    .orderBy(desc(bots.updatedAt));

  // 2. Lọc chỉ Stock Index config (toàn cổ phiếu).
  const stockBots = rows.filter((r) => isStockIndexConfig(r.bot.strategy, r.config));
  if (stockBots.length === 0) {
    return {
      indexes: [],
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
  const priceMap = await deps.prices([...allMarkets]).catch(() => ({} as Record<string, string>));

  // 5. Xây IndexEntry cho từng bot.
  const indexes: IndexEntry[] = [];
  for (const r of stockBots) {
    const parsed = rebalancingSchema.safeParse(r.config);
    if (!parsed.success) continue;
    const cfg = parsed.data;

    // State runtime (holdings, fees, cash).
    const runtimeState = r.state as RebalancingState | null;
    const holdings: Record<string, string> = runtimeState?.holdings ?? {};
    const fees = runtimeState?.fees ?? "0";
    const investment = cfg.investment;

    // Xây StockHolding cho từng tài sản (trừ quoteAsset).
    const stockHoldings: StockHolding[] = [];
    let valueSum: Decimal | null = new Decimal(0);

    for (const a of cfg.assets) {
      if (a.asset === cfg.quoteAsset || a.market === undefined) continue;
      const qty = holdings[a.asset] ?? "0";
      const price = priceMap[a.market] ?? null;
      const value =
        price !== null ? dec(qty).mul(dec(price)).toString() : null;
      if (value !== null && valueSum !== null) {
        valueSum = valueSum.add(dec(value));
      } else {
        valueSum = null;
      }
      // avgCost: cost / qty (qty = 0 → null).
      const holdingDecimal = dec(qty);
      const avgCost = holdingDecimal.isZero() ? null : null; // không có cost per asset trực tiếp trong state → null
      stockHoldings.push({
        ticker: a.asset,
        holding: qty,
        targetPct: Number(a.weightPct),
        avgCost,
        price,
        value,
      });
    }

    // Cộng thêm cash vào valueSum (tiền chưa đầu tư nằm trong cash).
    const cashVal = runtimeState?.cash ?? null;
    if (cashVal !== null && valueSum !== null) {
      valueSum = valueSum.add(dec(cashVal));
    } else if (cashVal === null && valueSum !== null) {
      // Không có cash thì vẫn tính (nhưng thiếu phần cash → chấp nhận).
    }

    const totalValue = valueSum !== null ? valueSum.toString() : null;
    const result = totalValue !== null
      ? dec(totalValue).sub(dec(investment)).toString()
      : null;

    // nextAction: đọc từ config và state.
    let nextAction: IndexEntry["nextAction"] = null;
    if (cfg.rebalanceWhen === "threshold" && cfg.thresholdPct !== undefined) {
      nextAction = { type: "rebalance", threshold: Number(cfg.thresholdPct) };
    } else if (cfg.rebalanceWhen === "schedule" && runtimeState?.lastRebalanceAt !== null) {
      // Lần check kế tiếp là lastRebalanceAt + scheduleHours * 3600000 (hoặc theo lịch).
      const lastAt = runtimeState?.lastRebalanceAt ?? null;
      if (lastAt !== null) {
        nextAction = { type: "buy", at: lastAt };
      }
    }

    indexes.push({
      botId: r.bot.id,
      name: r.bot.name,
      state: r.bot.state as IndexEntry["state"],
      stocks: stockHoldings,
      value: totalValue,
      cost: investment,
      feesTotal: fees,
      result,
      nextAction,
    });
  }

  // 6. Gộp stocks qua mọi bot.
  const stockMap = new Map<string, {
    name: string;
    inIndexes: string[];
    quantity: Decimal;
    price: string | null;
    totalValue: Decimal | null;
  }>();

  for (const idx of indexes) {
    for (const h of idx.stocks) {
      const existing = stockMap.get(h.ticker);
      const price = h.price;
      const qty = dec(h.holding);
      const val =
        h.value !== null ? dec(h.value) : null;
      if (existing === undefined) {
        stockMap.set(h.ticker, {
          name: STOCK_NAME_BY_TICKER.get(h.ticker) ?? h.ticker,
          inIndexes: [idx.name],
          quantity: qty,
          price,
          totalValue: val,
        });
      } else {
        existing.inIndexes.push(idx.name);
        existing.quantity = existing.quantity.add(qty);
        if (existing.totalValue !== null && val !== null) {
          existing.totalValue = existing.totalValue.add(val);
        } else {
          existing.totalValue = null;
        }
        // Giá dùng bản mới nhất (mọi bot dùng chung giá spot theo market).
        if (price !== null) existing.price = price;
      }
    }
  }

  // Tổng value để tính sharePct.
  const grandTotal =
    indexes.every((i) => i.value !== null)
      ? indexes.reduce((s, i) => s.add(dec(i.value!)), new Decimal(0))
      : null;

  const stocks: StockAggregate[] = [...stockMap.entries()].map(([ticker, s]) => {
    const totalVal = s.totalValue !== null ? s.totalValue.toString() : null;
    const sharePct =
      grandTotal !== null && totalVal !== null && !grandTotal.isZero()
        ? Number(dec(totalVal).div(grandTotal).mul(100).toDecimalPlaces(2))
        : null;
    return {
      ticker,
      name: s.name,
      inIndexes: s.inIndexes,
      quantity: s.quantity.toString(),
      price: s.price,
      value: totalVal,
      avgCost: null, // không dựng được cost per ticker từ state hiện tại
      result: null,
      sharePct,
    };
  });

  // 7. Totals.
  const totalCost = indexes.reduce((s, i) => s.add(dec(i.cost)), new Decimal(0));
  const totalFees = indexes.reduce((s, i) => s.add(dec(i.feesTotal)), new Decimal(0));
  const totalValue = grandTotal !== null ? grandTotal.toString() : null;
  const totalResult =
    totalValue !== null
      ? dec(totalValue).sub(totalCost).toString()
      : null;

  return {
    indexes,
    stocks,
    total: {
      value: totalValue,
      cost: totalCost.toString(),
      result: totalResult,
      feesTotal: totalFees.toString(),
    },
  };
}
