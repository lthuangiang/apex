"use client";

import { stocksResponseSchema, type StockRow } from "@drift/shared";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { api } from "@/lib/api";

import type { SpotStock } from "./plan";

// Danh sách cổ phiếu token trên spot SoDEX cho Stock Index (#613, DEC-407): `GET /api/v1/markets/stocks` (api cache 30 s,
// sau công tắc `US_MARKET_ENABLED`). `not_provided` (không đọc được danh sách symbol spot) thì web hiện lỗi, không đoán.

export const SPOT_STOCKS_KEY = ["markets", "stocks"] as const;

export interface SpotStockList {
  readAt: string;
  /** null = api không đọc được danh sách spot (`not_provided`). */
  stocks: SpotStock[] | null;
  /** Số cổ phiếu chỉ có perps (chưa có spot); null khi api không trả. */
  perpsOnly: number | null;
}

export function toSpotStock(r: StockRow): SpotStock {
  return {
    symbol: r.symbol,
    ticker: r.ticker,
    name: r.name,
    lastPrice: r.lastPrice,
    bookStatus: r.bookStatus,
    depth: r.depth,
    minNotional: r.rules?.minNotional ?? null,
    stepSize: r.rules?.stepSize ?? null,
    addable: r.addable,
  };
}

export function useSpotStocks() {
  return useQuery({
    queryKey: SPOT_STOCKS_KEY,
    queryFn: async (): Promise<SpotStockList> => {
      const r = await api("GET", "/api/v1/markets/stocks", stocksResponseSchema);
      return {
        readAt: r.readAt,
        stocks: r.stocks.status === "ok" ? r.stocks.items.map(toSpotStock) : null,
        perpsOnly: r.perpsOnly === null ? null : r.perpsOnly.length,
      };
    },
    staleTime: 20_000,
    refetchInterval: 30_000,
  });
}

export function useStockMap(stocks: readonly SpotStock[] | null | undefined) {
  return useMemo(() => new Map((stocks ?? []).map((s) => [s.symbol, s])), [stocks]);
}
