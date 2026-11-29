import {
  dec,
  Decimal,
  DECIMAL_STRING_PATTERN,
  ENTRY_DEPTH_SHARE,
  type MarketDepth,
} from "@drift/shared";

import { weightProblem, type IndexRow } from "./weights";

// Kế hoạch của một Stock Index (#613): số tiền mỗi mã, mức lệnh tối thiểu, sổ lệnh và config Rebalancing S6 gửi
// `POST /api/v1/bots`. Hàm thuần. Mọi con số tính từ dữ liệu api trả (độ sâu, min notional); thiếu thì null, web hiện
// "Not available" (quy tắc 8). Server kiểm lại khi tạo / start (`min_size`, `balance`, `order_book_depth`).

/** Một cổ phiếu token trên spot của SoDEX, đã chuẩn hoá cho web. */
export interface SpotStock {
  /** Symbol SoDEX (`vNVDA_vUSDC`). */
  symbol: string;
  /** Mã ngắn (`NVDA`): phần base của tên hiển thị SoDEX. Đây cũng là `asset` trong config Rebalancing. */
  ticker: string;
  /** Tên công ty nếu api trả; null thì không hiện. */
  name: string | null;
  lastPrice: string | null;
  bookStatus: "trading" | "empty" | "halted" | null;
  depth: MarketDepth | null;
  /** Giá trị lệnh tối thiểu của market (quote); null khi không biết. */
  minNotional: string | null;
  /** Bước khối lượng (base) của market; null khi không biết. */
  stepSize: string | null;
  /** api: thêm được vào index (chỉ khi sổ đang giao dịch, hai phía có lệnh). */
  addable: boolean;
}

/** Thêm được vào index: HALT, sổ rỗng một phía hoặc không đọc được thì không. */
export const canAdd = (s: SpotStock): boolean => s.addable && s.bookStatus === "trading";

/** Phía mỏng hơn của 10 mức (dùng cho Auto); null khi không có độ sâu. */
export function thinnerSide(s: SpotStock | undefined): string | null {
  if (s?.depth == null) return null;
  return Decimal.min(dec(s.depth.bidsNotional), dec(s.depth.asksNotional)).toFixed();
}

export const isAmount = (v: string): boolean =>
  DECIMAL_STRING_PATTERN.test(v.trim()) && dec(v.trim()).gt(0);

/** Số tiền mỗi mã = tổng × tỉ trọng / 100, làm tròn xuống 2 chữ số (không bao giờ hứa nhiều hơn số đã nhập). */
export function amountFor(total: string, weight: string): string | null {
  if (!isAmount(total) || !DECIMAL_STRING_PATTERN.test(weight.trim())) return null;
  return dec(total.trim())
    .mul(dec(weight.trim()))
    .div(100)
    .toDecimalPlaces(2, Decimal.ROUND_DOWN)
    .toFixed(2);
}

/**
 * Sổ có nhận hết lệnh mua này không: lệnh khớp ngay lấy tối đa 25% phía nó ăn (phía bán, DEC-402 mục 5). `partly` =
 * engine cắt bớt lệnh; null = không có độ sâu.
 */
export function bookCanTake(
  amount: string | null,
  s: SpotStock | undefined,
): "yes" | "partly" | null {
  if (amount === null || s?.depth == null) return null;
  return dec(amount).lte(dec(s.depth.asksNotional).mul(ENTRY_DEPTH_SHARE)) ? "yes" : "partly";
}

/**
 * Cỡ index lớn nhất với sổ lệnh hiện tại: với mỗi mã sổ mỏng (`maxPositionUsd` có giá trị), tổng vị thế không quá phía
 * mỏng hơn, nên index ≤ maxPositionUsd × 100 / tỉ trọng. null = không mã nào có giới hạn (hoặc thiếu dữ liệu).
 */
export function indexSizeLimit(
  rows: readonly IndexRow[],
  bySymbol: ReadonlyMap<string, SpotStock>,
): string | null {
  let limit: Decimal | null = null;
  for (const r of rows) {
    const cap = bySymbol.get(r.symbol)?.depth?.maxPositionUsd ?? null;
    if (cap === null || !DECIMAL_STRING_PATTERN.test(r.weight.trim())) continue;
    const w = dec(r.weight.trim());
    if (!w.gt(0)) continue;
    const at = dec(cap).mul(100).div(w);
    limit = limit === null ? at : Decimal.min(limit, at);
  }
  return limit === null ? null : limit.toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);
}

/** Biên giá của lệnh mua IOC của S6 (ask × (1 + 0,3%), STRATEGIES.md S6 bước 4). */
const BUY_SLIPPAGE = "1.003";

/**
 * Giá trị lệnh mua thật sau khi làm tròn khối lượng xuống theo `stepSize` ở giá ≈ giá gần nhất × 1,003 (DEC-407: lệnh
 * dưới min notional sau làm tròn bị engine bỏ qua). Thiếu giá hoặc bước khối lượng thì dùng chính số tiền.
 */
export function roundedBuyNotional(amount: string, s: SpotStock): string {
  if (s.lastPrice === null || s.stepSize === null) return amount;
  const price = dec(s.lastPrice).mul(BUY_SLIPPAGE);
  const step = dec(s.stepSize);
  if (!price.gt(0) || !step.gt(0)) return amount;
  const qty = dec(amount).div(price).div(step).floor().mul(step);
  return qty.mul(price).toFixed();
}

/** Mã có lệnh mua đầu (sau làm tròn theo `stepSize`) dưới mức lệnh tối thiểu của SoDEX (min notional của market). */
export function belowMinimum(
  rows: readonly IndexRow[],
  bySymbol: ReadonlyMap<string, SpotStock>,
  total: string,
): { symbol: string; ticker: string; min: string }[] {
  if (!isAmount(total)) return [];
  return rows.flatMap((r) => {
    const s = bySymbol.get(r.symbol);
    const amount = amountFor(total, r.weight);
    if (s?.minNotional == null || amount === null) return [];
    return dec(roundedBuyNotional(amount, s)).lt(dec(s.minNotional))
      ? [{ symbol: r.symbol, ticker: s.ticker, min: s.minNotional }]
      : [];
  });
}

export type Balance =
  | { mode: "threshold"; thresholdPct: string }
  | { mode: "schedule"; schedule: "daily" | "weekly" | "monthly"; timeZone: string };

/** Ngưỡng lệch của S6: 1–50 điểm. */
export const THRESHOLD_MIN = 1;
export const THRESHOLD_MAX = 50;

export function thresholdOk(v: string): boolean {
  if (!DECIMAL_STRING_PATTERN.test(v.trim())) return false;
  const d = dec(v.trim());
  return d.gte(THRESHOLD_MIN) && d.lte(THRESHOLD_MAX);
}

/**
 * Config Rebalancing S6 (`rebalancingSchema` của `@drift/strategies`). Quote USDC (cặp spot `v…_vUSDC`), mỗi cổ phiếu
 * một dòng, không có dòng tiền mặt. "All at once" = Initial buy All now với Max trade per rebalance 100%: lần mua đầu mua
 * đủ tỉ trọng (25% mặc định của S6 sẽ chỉ mua một phần tư). Không có Stop if value below / Take profit ở bản đầu.
 */
export function rebalancingConfig(input: {
  rows: readonly IndexRow[];
  bySymbol: ReadonlyMap<string, SpotStock>;
  total: string;
  balance: Balance;
}): Record<string, unknown> {
  return {
    quoteAsset: "USDC",
    assets: input.rows.map((r) => ({
      asset: input.bySymbol.get(r.symbol)?.ticker ?? r.symbol,
      market: r.symbol,
      weightPct: r.weight.trim(),
    })),
    rebalanceWhen: input.balance.mode,
    ...(input.balance.mode === "threshold"
      ? { thresholdPct: input.balance.thresholdPct.trim() }
      : { schedule: input.balance.schedule, timeZone: input.balance.timeZone }),
    investment: input.total.trim().replace(/,/g, ""),
    maxTradePct: "100",
    initialBuy: "all_now",
  };
}

export type PlanProblem =
  | { kind: "weights" }
  | { kind: "amount" }
  | { kind: "threshold" }
  | { kind: "min"; tickers: string[]; min: string }
  | { kind: "halted"; tickers: string[] }
  | { kind: "size"; limit: string };

/** Lý do chặn bước Review ở client (server vẫn kiểm lại). Rỗng = được tạo. */
export function planProblems(input: {
  rows: readonly IndexRow[];
  bySymbol: ReadonlyMap<string, SpotStock>;
  total: string;
  balance: Balance;
}): PlanProblem[] {
  const out: PlanProblem[] = [];
  if (weightProblem(input.rows) !== null) out.push({ kind: "weights" });
  if (!isAmount(input.total)) out.push({ kind: "amount" });
  if (input.balance.mode === "threshold" && !thresholdOk(input.balance.thresholdPct))
    out.push({ kind: "threshold" });
  const halted = input.rows
    .map((r) => input.bySymbol.get(r.symbol))
    .filter((s): s is SpotStock => s !== undefined && !canAdd(s))
    .map((s) => s.ticker);
  if (halted.length > 0) out.push({ kind: "halted", tickers: halted });
  const below = belowMinimum(input.rows, input.bySymbol, input.total);
  if (below.length > 0)
    out.push({
      kind: "min",
      tickers: below.map((b) => b.ticker),
      min: below.reduce((m, b) => (dec(b.min).gt(dec(m)) ? b.min : m), below[0]?.min ?? "0"),
    });
  const limit = indexSizeLimit(input.rows, input.bySymbol);
  if (limit !== null && isAmount(input.total) && dec(input.total.trim()).gt(dec(limit)))
    out.push({ kind: "size", limit });
  return out;
}
