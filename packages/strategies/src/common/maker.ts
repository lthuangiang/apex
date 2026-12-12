import { dec, Decimal } from "@drift/shared";

import type { Ledger } from "../core/ledger";
import { meetsMinimum, roundQty } from "../core/rounding";
import type { MarketRules } from "../core/types";

// Helper thuần dùng chung cho các bot treo lệnh post-only hai phía: Market Making (`volume_maker`) và Pool Bot
// (`pool_maker`, DEC-446). Tách nguyên văn từ `volume-maker/index.ts`, không đổi hành vi.

/**
 * "Pause on fast moves" (Market Making) / "Pull quotes on fast moves" (Pool Bot): giá (cao nhất − thấp nhất) trong
 * `windowMs` ≥ max(`ticks` bước giá, `minBp` bp của giá) → rút lệnh mở `waitMs`. Ngưỡng tối thiểu theo bp để không bật
 * liên tục ở market có bước giá rất nhỏ (BTC 3 tick ≈ 0,45 bp), PM chốt sau bản rà soát strategy (thay ngưỡng 3 tick của C1).
 */
export const MAKER_FAST = { ticks: 3, minBp: 2, windowMs: 6_000, waitMs: 15_000 } as const;

/** Giá chạy trong cửa sổ (cao nhất − thấp nhất) và ngưỡng kích hoạt (giá); null khi chưa đủ điểm. */
export function fastMove(
  xs: readonly { p: string }[],
  rules: MarketRules,
): { range: Decimal; threshold: Decimal; bp: Decimal } | null {
  if (xs.length < 2) return null;
  let hi = dec(xs[0]?.p ?? "0");
  let lo = hi;
  for (const x of xs) {
    const p = dec(x.p);
    if (p.gt(hi)) hi = p;
    if (p.lt(lo)) lo = p;
  }
  const last = dec(xs.at(-1)?.p ?? "0");
  if (last.lte(0)) return null;
  const range = hi.sub(lo);
  const threshold = Decimal.max(
    dec(rules.tickSize).mul(MAKER_FAST.ticks),
    last.mul(MAKER_FAST.minBp).div(10_000),
  );
  return { range, threshold, bp: range.div(last).mul(10_000) };
}

/** Lãi / lỗ chưa chốt của vị thế trong sổ cái ở giá `mid`; chưa có giá thì 0. */
export function makerUnrealized(ledger: Ledger, mid: string | null): Decimal {
  return mid === null ? new Decimal(0) : dec(ledger.position).mul(dec(mid).sub(ledger.avgCost));
}

/** Chi phí đã dùng: phí + lỗ đã chốt + lỗ chưa chốt (lãi không bù vào). */
export function makerCostUsed(ledger: Ledger, mid: string | null): Decimal {
  return dec(ledger.fees)
    .add(Decimal.max(0, dec(ledger.realized).neg()))
    .add(Decimal.max(0, makerUnrealized(ledger, mid).neg()));
}

/** Vị thế phẳng (dưới mức tối thiểu của sàn): coi như 0 khi báo giá, để không đặt lệnh đóng bị sàn từ chối. */
export function isFlatPosition(pos: Decimal, mid: string, rules: MarketRules): boolean {
  const qty = roundQty(pos.abs(), rules);
  return dec(qty).isZero() || !meetsMinimum(mid, qty, rules);
}

/** Phần chưa khớp của một lệnh còn đang theo dõi. */
export function remainingQty(o: { qty: string; filled: string }): Decimal {
  return dec(o.qty).sub(o.filled);
}

/**
 * Dọn lệnh đang theo dõi: lệnh `cancelling` quá `staleCancelMs` → `done`; lệnh `done` quá `keepDoneMs` → xoá. Trả về null
 * khi không đổi gì (để người gọi giữ nguyên state, engine bỏ qua lần ghi đó).
 */
export function sweepOrders<T extends { status: "live" | "cancelling" | "done"; since: number }>(
  orders: Readonly<Record<string, T>>,
  at: number,
  staleCancelMs: number,
  keepDoneMs: number,
): Record<string, T> | null {
  let changed = false;
  const out: Record<string, T> = {};
  for (const [id, o] of Object.entries(orders)) {
    if (o.status === "cancelling" && at - o.since >= staleCancelMs) {
      out[id] = { ...o, status: "done" };
      changed = true;
    } else if (o.status === "done" && at - o.since >= keepDoneMs) {
      changed = true; // bỏ lệnh cũ
    } else {
      out[id] = o;
    }
  }
  return changed ? out : null;
}
