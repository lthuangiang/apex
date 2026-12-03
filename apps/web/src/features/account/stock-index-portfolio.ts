import { BotState, stockIndexPortfolioResponseSchema } from "@drift/shared";
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

// Stock Index portfolio (#632, DEC-413): query cho GET /api/v1/portfolio/stock-indexes.

export const STOCK_INDEX_PORTFOLIO_KEY = ["portfolio", "stock-indexes"] as const;

const TRANSITIONAL: readonly BotState[] = [
  BotState.starting,
  BotState.pausing,
  BotState.resuming,
  BotState.stopping,
];

/**
 * Hook cho endpoint tổng hợp rổ cổ phiếu bot Rebalancing. Có index đang ở trạng thái chuyển tiếp (Starting…, Pausing…)
 * thì đọc lại nhanh hơn để nhãn đổi theo backend (quy tắc 6), như Trading Agent.
 */
export function useStockIndexPortfolio(enabled = true) {
  return useQuery({
    queryKey: STOCK_INDEX_PORTFOLIO_KEY,
    queryFn: () => api("GET", "/api/v1/portfolio/stock-indexes", stockIndexPortfolioResponseSchema),
    staleTime: 30_000,
    refetchInterval: (q) =>
      q.state.data?.indexes.some((i) => TRANSITIONAL.includes(i.state)) === true ? 2_000 : 60_000,
    enabled,
  });
}
