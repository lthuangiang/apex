import { describe, expect, it } from "vitest";

import { isStockIndexConfig } from "../is-stock-index";

// Hộp Stop của Trading Agent nói "Stop keeps your stocks" chỉ với bot Rebalancing toàn cổ phiếu token spot.
describe("isStockIndexConfig", () => {
  it("is true only for Rebalancing bots whose assets are all spot stock pairs", () => {
    const stocks = {
      assets: [
        { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "60" },
        { asset: "ANT", market: "vANT_vUSDC", weightPct: "40" },
      ],
    };
    expect(isStockIndexConfig("rebalancing", stocks)).toBe(true);
    expect(isStockIndexConfig("spot_grid", stocks)).toBe(false);
    expect(
      isStockIndexConfig("rebalancing", {
        assets: [
          { asset: "BTC", market: "vBTC_vUSDC", weightPct: "50" },
          { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "50" },
        ],
      }),
    ).toBe(false);
    expect(
      isStockIndexConfig("rebalancing", {
        assets: [
          { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "80" },
          { asset: "USDC", weightPct: "20" },
        ],
      }),
    ).toBe(false);
    expect(isStockIndexConfig("rebalancing", undefined)).toBe(false);
  });
});
