import { isHiddenStrategy, type PlanView } from "@drift/shared";

// Chiến lược ẩn khỏi giao diện tạo bot (DEC-TBD-hide-strategies, #708): AI Desk không đưa đề xuất của chiến lược ẩn
// (thẻ "Suggested for you", nút Try with fake money). Engine đề xuất không đổi; thiếu đề xuất thì hiện empty state có sẵn.

/** Kế hoạch đề xuất không còn `best` của chiến lược ẩn; giữ nguyên object khi không có gì để bỏ. */
export function visiblePlan(p: PlanView): PlanView;
export function visiblePlan(p: PlanView | undefined): PlanView | undefined;
export function visiblePlan(p: PlanView | undefined): PlanView | undefined {
  if (p === undefined) return undefined;
  const best = p.best !== null && isHiddenStrategy(p.best.strategy) ? null : p.best;
  const addOns = p.addOns.filter((s) => !isHiddenStrategy(s.strategy));
  return best === p.best && addOns.length === p.addOns.length ? p : { ...p, best, addOns };
}
