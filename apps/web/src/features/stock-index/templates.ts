import { canAdd, type SpotStock } from "./plan";
import { MAX_STOCKS, MIN_STOCKS } from "./weights";

// Template của Stock Index (bản phác màn 01). Chỉ gồm mã đang có trên spot SoDEX và đang giao dịch: mã nào chưa niêm yết
// spot hoặc ngừng giao dịch thì bỏ khỏi template; còn dưới 2 mã thì không hiện template đó.

export interface IndexTemplate {
  id: "big_tech_7" | "ai_leaders";
  /** Mã ngắn theo bản phác (khớp `SpotStock.ticker`). */
  tickers: readonly string[];
}

export const TEMPLATES: readonly IndexTemplate[] = [
  { id: "big_tech_7", tickers: ["AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA"] },
  { id: "ai_leaders", tickers: ["NVDA", "ANT", "MSFT", "GOOGL"] },
];

/** Symbol spot của template, theo thứ tự template, chỉ mã thêm được. null khi còn dưới 2 mã. */
export function templateSymbols(t: IndexTemplate, stocks: readonly SpotStock[]): string[] | null {
  const out = t.tickers
    .map((tk) => stocks.find((s) => s.ticker === tk && canAdd(s)))
    .filter((s): s is SpotStock => s !== undefined)
    .map((s) => s.symbol)
    .slice(0, MAX_STOCKS);
  return out.length >= MIN_STOCKS ? out : null;
}
