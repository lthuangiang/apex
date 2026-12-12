import { isHiddenStrategy, Strategy } from "@drift/shared";

// Danh mục chiến lược theo cờ tính năng của tài khoản: Strategy Lab và Landing đếm cùng một nguồn (báo cáo test E20).

export interface CatalogFeatures {
  volumeMaker: boolean;
  volumeFarm: boolean;
  adaptiveDca: boolean;
  aiDesk: boolean;
}

/** Cờ của một tài khoản mới (mặc định trong DB: `volume_bots`, `ai_desk`, `adaptive_dca` đều bật; DEC-218). */
export const DEFAULT_CATALOG_FEATURES: CatalogFeatures = {
  volumeMaker: true,
  volumeFarm: true,
  adaptiveDca: true,
  aiDesk: true,
};

/**
 * Chiến lược có thẻ ở Strategy Lab. `news_signal` (#419) tạo từ trang Signal research, không bao giờ có thẻ. `hedge`
 * (DEC-433) chưa có thẻ: thẻ chỉ cho role team, làm cùng form (#713). `pool_maker` (DEC-446) chưa có thẻ: làm ở P3 (#759).
 */
export type CatalogStrategy = Exclude<
  Strategy,
  typeof Strategy.newsSignal | typeof Strategy.hedge | typeof Strategy.poolMaker
>;

const VOLUME: readonly Strategy[] = [Strategy.volumeMaker, Strategy.volumeFarm];
const EXPERIMENTAL: readonly Strategy[] = [Strategy.adaptiveDca, Strategy.copyTrade];
const isCatalog = (k: Strategy): k is CatalogStrategy =>
  k !== Strategy.newsSignal && k !== Strategy.hedge && k !== Strategy.poolMaker;

/**
 * Thứ tự thẻ: Market Making, Volume Builder (DEC-133), các chiến lược chính, rồi chiến lược theo cờ. Chiến lược trong
 * `HIDDEN_STRATEGIES` (DEC-434, #708) không có thẻ.
 */
export function catalogFor(
  f: CatalogFeatures,
  base: readonly CatalogStrategy[] = Object.values(Strategy).filter(
    (k): k is CatalogStrategy => isCatalog(k) && !VOLUME.includes(k) && !EXPERIMENTAL.includes(k),
  ),
): CatalogStrategy[] {
  const all: CatalogStrategy[] = [
    ...(f.volumeMaker ? [Strategy.volumeMaker] : []),
    ...(f.volumeFarm ? [Strategy.volumeFarm] : []),
    ...base,
    ...(f.adaptiveDca ? [Strategy.adaptiveDca] : []),
    ...(f.aiDesk ? [Strategy.copyTrade] : []),
  ];
  return all.filter((k) => !isHiddenStrategy(k));
}
