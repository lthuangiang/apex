// Màu từng mã trên thanh tỉ trọng (trang trí, theo thứ tự trong index). Chỉ dùng token (CODING_STANDARDS: không mã hex).
export const STOCK_COLORS = [
  "bg-accent",
  "bg-pos",
  "bg-warn",
  "bg-lvl-superrare",
  "bg-cat-grid-ink",
  "bg-neg",
  "bg-ink-2",
  "bg-cat-dca-ink",
  "bg-lvl-mystery",
  "bg-unknown",
] as const;

export const colorOf = (i: number): string => STOCK_COLORS[i % STOCK_COLORS.length] ?? "bg-accent";
