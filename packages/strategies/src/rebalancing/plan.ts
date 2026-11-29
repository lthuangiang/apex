import { dec, Decimal, type DecimalInput } from "@drift/shared";

import type { RebalancingConfig } from "./schema";

// Phần thuần của Stock Index bản đầy đủ (#615, DEC-410): chia tiền một lần mua, giá vốn bình quân gia quyền từng mã.
// Không I/O, không đọc đồng hồ; `index.ts` gọi các hàm này trong bước chiến lược.

/** Một tài sản giao dịch được của giỏ (không phải quote), kèm giá trị hiện tại theo giá gần nhất. */
export interface Holding {
  asset: string;
  /** Tỷ trọng mục tiêu dạng phân số (50% → 0.5). */
  weight: Decimal;
  value: Decimal;
}

/**
 * Chia `cash` (tiền đã tới kỳ, đã trừ phần phí dự phòng) cho các mã.
 * - `never`: chia theo tỷ trọng mục tiêu, không nhìn tỷ trọng hiện tại.
 * - chế độ khác: `T' = Σvalue + total`; `deficit_i = max(0, w_i·T' − value_i)`. Σdeficit ≤ cash thì mua đúng deficit,
 *   phần dư chia theo tỷ trọng; không thì chia cash theo tỷ lệ deficit.
 * `total` là tiền dùng để tính mục tiêu (trước phí dự phòng). Phần của quote asset trong giỏ (nếu có) ở lại cash.
 * Tổng kết quả luôn ≤ `cash`.
 */
export function allocate(
  mode: RebalancingConfig["rebalanceWhen"],
  holdings: readonly Holding[],
  cash: DecimalInput,
  total: DecimalInput = cash,
): Record<string, Decimal> {
  const avail = Decimal.max(0, dec(cash));
  const out: Record<string, Decimal> = {};
  if (avail.isZero()) return out;
  if (mode === "never") {
    for (const h of holdings) out[h.asset] = avail.mul(h.weight);
    return out;
  }
  const after = holdings.reduce((acc, h) => acc.add(h.value), new Decimal(0)).add(dec(total));
  const deficits = holdings.map((h) => ({
    h,
    d: Decimal.max(0, after.mul(h.weight).sub(h.value)),
  }));
  const need = deficits.reduce((acc, x) => acc.add(x.d), new Decimal(0));
  if (need.lte(avail)) {
    const rest = avail.sub(need);
    for (const { h, d } of deficits) out[h.asset] = d.add(rest.mul(h.weight));
  } else {
    for (const { h, d } of deficits) out[h.asset] = avail.mul(d).div(need);
  }
  return out;
}

/** Lệch lớn nhất (điểm %) giữa tỷ trọng sau khi thêm `alloc` và mục tiêu; `cash` còn lại tính vào tổng. */
export function driftAfter(
  holdings: readonly Holding[],
  alloc: Readonly<Record<string, Decimal>>,
  cashLeft: DecimalInput,
  quoteWeight: Decimal,
): Decimal {
  const values = holdings.map((h) => ({ h, v: h.value.add(alloc[h.asset] ?? 0) }));
  const total = values.reduce((acc, x) => acc.add(x.v), new Decimal(0)).add(dec(cashLeft));
  if (total.isZero()) return new Decimal(0);
  let worst = Decimal.max(0, dec(cashLeft)).div(total).sub(quoteWeight).abs();
  for (const { h, v } of values) worst = Decimal.max(worst, v.div(total).sub(h.weight).abs());
  return worst.mul(100);
}

/** Giá vốn và lãi lỗ đã chốt từng mã (bình quân gia quyền, phí tính vào giá vốn lúc mua và trừ vào lãi lúc bán). */
export interface CostBook {
  cost: Record<string, string>;
  realized: Record<string, string>;
}

/**
 * Áp một lần khớp vào giá vốn. Mua: `cost += q·p + fee`. Bán: phần giá vốn của `q` là `cost·q/qty` (qty = số lượng TRƯỚC
 * lần khớp), `realized += q·p − fee − phần đó`, `cost −= phần đó`. Không có số lượng trước (bán khi sổ ghi 0) thì phần
 * giá vốn là 0.
 */
export function applyCost(
  book: CostBook,
  asset: string,
  side: "buy" | "sell",
  qtyBefore: DecimalInput,
  q: DecimalInput,
  price: DecimalInput,
  fee: DecimalInput,
): CostBook {
  const cost = dec(book.cost[asset] ?? "0");
  const realized = dec(book.realized[asset] ?? "0");
  const value = dec(price).mul(q);
  if (side === "buy") {
    return {
      cost: { ...book.cost, [asset]: cost.add(value).add(dec(fee)).toString() },
      realized: book.realized,
    };
  }
  const before = dec(qtyBefore);
  const share = before.gt(0) ? cost.mul(Decimal.min(dec(q), before)).div(before) : new Decimal(0);
  return {
    cost: { ...book.cost, [asset]: cost.sub(share).toString() },
    realized: {
      ...book.realized,
      [asset]: realized.add(value).sub(dec(fee)).sub(share).toString(),
    },
  };
}

/** Ngày giờ cho câu Decisions theo múi giờ của kế hoạch mua, ví dụ "Mon, Dec 7, 21:50". */
export function planTime(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(at));
}

/** Số tiền 2 chữ số thập phân (làm tròn xuống, không bao giờ in nhiều hơn số thật). */
export const money = (v: DecimalInput): string =>
  dec(v).toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);
