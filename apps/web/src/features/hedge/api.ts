"use client";

import { hedgePairsSchema, type HedgeMarket } from "@drift/shared";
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
