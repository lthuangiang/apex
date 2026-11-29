import { describe, expect, it } from "vitest";

import {
  belowMinimum,
  bookCanTake,
  indexSizeLimit,
  rebalancingConfig,
  roundedBuyNotional,
  type SpotStock,
} from "../plan";

const s = (over: Partial<SpotStock> = {}): SpotStock => ({
  symbol: "vNVDA_vUSDC",
  ticker: "NVDA",
  name: "NVIDIA",
  lastPrice: "100",
  bookStatus: "trading",
  depth: {
    bidsNotional: "4000",
    asksNotional: "8000",
    bidLevels: 10,
    askLevels: 10,
    label: "thin",
    maxPositionUsd: "4000",
  },
  minNotional: "5",
  stepSize: "0.01",
  addable: true,
  ...over,
});

describe("plan", () => {
  it("checks the $5 minimum after rounding the quantity down to the step size", () => {
    // 5.00 / (100 × 1.003) = 0.0498… → 0.04 → 4.01: dưới 5, engine sẽ bỏ lệnh.
    expect(Number(roundedBuyNotional("5", s()))).toBeLessThan(5);
    const map = new Map([["vNVDA_vUSDC", s()]]);
    const row = [{ symbol: "vNVDA_vUSDC", weight: "50", locked: false }];
    expect(belowMinimum(row, map, "10")).toHaveLength(1);
    expect(belowMinimum(row, map, "10.10")).toHaveLength(0);
    // Không có giá: so trực tiếp số tiền.
    const noPrice = new Map([["vNVDA_vUSDC", s({ lastPrice: null })]]);
    expect(belowMinimum(row, noPrice, "10")).toHaveLength(0);
  });

  it("book can take = at most 25% of the ask side; missing depth is null", () => {
    expect(bookCanTake("2000", s())).toBe("yes");
    expect(bookCanTake("2000.01", s())).toBe("partly");
    expect(bookCanTake("10", s({ depth: null }))).toBeNull();
  });

  it("index size limit comes from the thinnest book over its weight", () => {
    const map = new Map([
      ["vNVDA_vUSDC", s()],
      ["vANT_vUSDC", s({ symbol: "vANT_vUSDC", ticker: "ANT", depth: null })],
    ]);
    const rows = [
      { symbol: "vNVDA_vUSDC", weight: "40", locked: false },
      { symbol: "vANT_vUSDC", weight: "60", locked: false },
    ];
    expect(indexSizeLimit(rows, map)).toBe("10000.00");
    expect(indexSizeLimit(rows.slice(1), map)).toBeNull();
  });

  it("builds a schedule config with the time zone", () => {
    const map = new Map([["vNVDA_vUSDC", s()]]);
    const c = rebalancingConfig({
      rows: [{ symbol: "vNVDA_vUSDC", weight: "100", locked: false }],
      bySymbol: map,
      total: "1,000",
      balance: { mode: "schedule", schedule: "weekly", timeZone: "Asia/Ho_Chi_Minh" },
    });
    expect(c).toMatchObject({
      rebalanceWhen: "schedule",
      schedule: "weekly",
      timeZone: "Asia/Ho_Chi_Minh",
      investment: "1000",
      assets: [{ asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "100" }],
    });
    expect(c).not.toHaveProperty("thresholdPct");
  });
});
