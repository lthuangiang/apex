import { stockTokenOf } from "@drift/shared";

// Bot Rebalancing mà mọi tài sản là cổ phiếu token spot (Stock Index bản đầu, #613): hộp Stop nói rõ cổ phiếu được giữ.
export function isStockIndexConfig(
  strategy: string,
  config: Record<string, unknown> | undefined,
): boolean {
  if (strategy !== "rebalancing" || config === undefined || !Array.isArray(config.assets))
    return false;
  const assets = config.assets as unknown[];
  return (
    assets.length > 0 &&
    assets.every((a) => {
      if (typeof a !== "object" || a === null) return false;
      const market = (a as { market?: unknown }).market;
      return typeof market === "string" && stockTokenOf(market) !== null;
    })
  );
}
