"use client";

import { startChecksSchema } from "@drift/shared";
import { rebalancingSchema } from "@drift/strategies/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { api } from "@/lib/api";

// "Before it starts" của Stock Index: dry run `POST /api/v1/bots/checks` (không ghi DB) trên config Rebalancing chưa lưu,
// debounce 500 ms, chỉ khi config hợp lệ theo `rebalancingSchema`. Số dư Spot ("In your SoDEX Spot account") lấy từ check
// `balance` (`data.available`), không tự tính.

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => {
      setV(value);
    }, ms);
    return () => {
      clearTimeout(id);
    };
  }, [value, ms]);
  return v;
}

export function useIndexChecks(config: Record<string, unknown> | null) {
  const valid = config !== null && rebalancingSchema.safeParse(config).success;
  const json = valid ? JSON.stringify(config) : null;
  const key = useDebounced(json, 500);
  const q = useQuery({
    queryKey: ["checks-dry", "rebalancing", key],
    queryFn: () =>
      api("POST", "/api/v1/bots/checks", startChecksSchema, {
        body: {
          strategy: "rebalancing",
          config: JSON.parse(key ?? "{}") as Record<string, unknown>,
        },
      }),
    enabled: key !== null,
    refetchInterval: 10_000,
    placeholderData: (prev) => prev,
  });
  const available = q.data?.checks.find((c) => c.key === "balance")?.data?.available ?? null;
  return { valid, query: q, settled: key === json, available };
}
