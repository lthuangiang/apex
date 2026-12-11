"use client";

import { hedgePairsSchema, hedgeTwoMarketsSchema, type HedgeMarket } from "@drift/shared";
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

// Dữ liệu cho form Hedge (#713): market Perps của sàn (funding hiện tại, phí maker / taker) và cặp gợi ý theo số đo 30 ngày.
// Route chỉ cho role team khi `HEDGE_ENABLED` bật; người khác nhận 404.

export const HEDGE_PAIRS_KEY = (venue: string) => ["hedge-pairs", venue] as const;

export function useHedgePairs(venue: "sodex" | "ondo", enabled = true) {
  return useQuery({
    queryKey: HEDGE_PAIRS_KEY(venue),
    queryFn: () => api("GET", `/api/v1/team/hedge/pairs?venue=${venue}`, hedgePairsSchema),
    enabled,
    // Cặp tính lại mỗi giờ ở server; funding đổi chậm: đọc lại mỗi phút là đủ.
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
}

/** Market theo tên trong danh sách của sàn; không có thì null. */
export function marketOf(
  markets: readonly HedgeMarket[] | undefined,
  name: string,
): HedgeMarket | null {
  return markets?.find((m) => m.market === name) ?? null;
}

/**
 * Market Two exchanges (H6e #730): tài sản niêm yết trên cả SoDEX và Ondo Perps, phí / đòn bẩy và giá gần nhất của từng
 * sàn. Giá đổi nhanh nên đọc lại mỗi 10 s khi form đang mở.
 */
export function useHedgeTwoMarkets(enabled: boolean) {
  return useQuery({
    queryKey: ["hedge-two-markets"],
    queryFn: () => api("GET", "/api/v1/team/hedge/two-markets", hedgeTwoMarketsSchema),
    enabled,
    staleTime: 10_000,
    refetchInterval: enabled ? 10_000 : false,
  });
}
