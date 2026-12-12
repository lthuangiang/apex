import {
  OndoEnvironment,
  ondoKeyStateSchema,
  ondoMarketListSchema,
  type BotSummary,
  type OndoMarket,
} from "@drift/shared";
import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

import type { FormValues } from "./fields";

// Bot Ondo Perps của role team (DEC-421, #678): query dùng chung cho form tạo bot, danh sách bot và Settings.

/** Cùng key với Settings › Ondo Perps (ondo-tab.tsx), để lưu / xoá key ở đó làm mới form tạo bot. */
export const ONDO_KEY_QUERY = ["team", "ondo", "key"] as const;
export const ONDO_MARKETS_QUERY = ["team", "ondo", "markets"] as const;

/** Chỉ Market Making / Volume Builder chạy trên Ondo (DEC-421 mục 4). */
export const ONDO_STRATEGIES: readonly string[] = ["volume_maker", "volume_farm", "pool_maker"];

/** Có hiện ô chọn Exchange không: team có `ondoTeam` và chiến lược chạy được trên Ondo. */
export function showsVenuePicker(
  features: { ondoTeam: boolean } | undefined,
  strategy: string,
): boolean {
  return features?.ondoTeam === true && ONDO_STRATEGIES.includes(strategy);
}

/** Nhãn sàn ở danh sách bot: bot Ondo luôn có; bot SoDEX chỉ khi team đã bật Ondo (người dùng thường không đổi gì). */
export function showsVenueChip(bot: Pick<BotSummary, "venue">, ondoTeam: boolean): boolean {
  return bot.venue === "ondo" || ondoTeam;
}

/** Key Ondo mainnet đang hoạt động (bot Ondo chỉ dùng mainnet, DEC-421 mục 7). */
export function useOndoMainnetKey(enabled: boolean) {
  const q = useQuery({
    queryKey: ONDO_KEY_QUERY,
    queryFn: () => api("GET", "/api/v1/team/venues/ondo/key", ondoKeyStateSchema),
    enabled,
  });
  return {
    query: q,
    key: q.data?.keys.find((k) => k.environment === OndoEnvironment.mainnet) ?? null,
  };
}

export function useOndoMarkets(enabled: boolean) {
  return useQuery({
    queryKey: ONDO_MARKETS_QUERY,
    queryFn: () => api("GET", "/api/v1/team/venues/ondo/markets", ondoMarketListSchema),
    enabled,
    refetchInterval: 15_000,
  });
}

/**
 * Chọn market Ondo (bảng market hoặc ô Contract): ghi market vào `key`, và đòn bẩy đang nhập lớn hơn max của market thì
 * hạ về max đó (api cũng kiểm, DEC-423 mục 6). Market không có max (hoặc không đọc được) thì giữ nguyên đòn bẩy.
 */
export function ondoMarketPatch(
  values: FormValues,
  market: string,
  markets: readonly OndoMarket[] | undefined,
  key = "market",
): FormValues {
  const max = Math.floor(Number(markets?.find((m) => m.market === market)?.maxLeverage ?? ""));
  const lev = Number(values.leverage);
  return {
    [key]: market,
    ...(Number.isFinite(max) && max > 0 && Number.isFinite(lev) && lev > max
      ? { leverage: String(max) }
      : {}),
  };
}
