import { stockIndexPortfolioResponseSchema } from "@drift/shared";
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

// Stock Index portfolio (#632, DEC-413): query cho GET /api/v1/portfolio/stock-indexes.

export const STOCK_INDEX_PORTFOLIO_KEY = ["portfolio", "stock-indexes"] as const;

/** Hook cho endpoint tổng hợp rổ cổ phiếu bot Rebalancing. */
export function useStockIndexPortfolio(enabled = true) {
  return useQuery({
    queryKey: STOCK_INDEX_PORTFOLIO_KEY,
    queryFn: () =>
      api("GET", "/api/v1/portfolio/stock-indexes", stockIndexPortfolioResponseSchema),
    staleTime: 30_000,
    refetchInterval: 60_000,
    enabled,
  });
}
