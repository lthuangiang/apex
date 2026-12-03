// Câu nhật ký của S6 Rebalancing / Stock Index mà nơi khác đọc lại (Activity của My Wealth, DEC-417: apps/api
// `portfolio/stock-indexes.ts`). Đổi câu ở đây thì API đổi theo, không âm thầm làm hỏng Activity.

/** `decision` của các dòng nhật ký S6 có tên cố định. */
export const REBAL_LOG = {
  initial: "Initial allocation",
  rebalanced: "Rebalanced",
  planFinished: "Buy plan finished",
} as const;

/** `decision` "Buy {k} of {n} done". */
export const rebalBuyDoneDecision = (k: number, n: number): string =>
  `Buy ${String(k)} of ${String(n)} done`;
/** Khớp `rebalBuyDoneDecision`. */
export const REBAL_BUY_DONE_RE = /^Buy [0-9]+ of [0-9]+ done$/;

/** `why` của dòng mua xong: "{spent} vUSDC across {n} stock(s).", `spent` đã làm tròn xuống 2 chữ số. */
export const rebalBuyDoneWhy = (spent: string, stocks: number): string =>
  `${spent} vUSDC across ${String(stocks)} ${stocks === 1 ? "stock" : "stocks"}.`;
/** Lấy `spent` từ `rebalBuyDoneWhy` (nhóm 1). */
export const REBAL_BUY_SPENT_RE = /^([0-9]+\.[0-9]{2}) vUSDC across /;
