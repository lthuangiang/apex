import { describe, expect, it } from "vitest";

import {
  hedgeConfigSchema,
  hedgeMarketBase,
  hedgeMarkets,
  hedgePairMarkets,
  hedgeSliceCount,
} from "../hedge";
import { leverageSpecsOf } from "../leverage";

const base = {
  marketA: "BTC-USD",
  marketB: "ETH-USD",
  sizeUsdc: "2000",
  sliceUsdc: "200",
  maxLossUsdc: "50",
};

const issues = (input: Record<string, unknown>) => {
  const r = hedgeConfigSchema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("hedge config schema (S14)", () => {
  it("fills the S14 defaults", () => {
    const c = hedgeConfigSchema.parse(base);
    expect(c).toMatchObject({
      mode: "one_exchange",
      venue: "sodex",
      sides: "funding",
      leverage: 5,
      fillRetries: 3,
      retryWaitSec: 10,
      maxGapPct: "0.30",
      slPct: "3",
      tpPct: "3",
      holdMinMin: 5,
      holdMaxMin: 30,
      marginGuardPct: "40",
    });
    expect(c.targetVolumeUsdc).toBeUndefined();
  });

  it("needs two different markets in one_exchange", () => {
    expect(issues({ ...base, marketB: undefined })).toEqual(["marketB: Required."]);
    expect(issues({ ...base, marketB: "BTC-USD" })).toEqual([
      "marketB: Pick two different markets.",
    ]);
  });

  it("takes two_exchanges with one SoDEX market and its Ondo market (DEC-439)", () => {
    const two = { ...base, mode: "two_exchanges", marketB: undefined, marketOndo: "BTC-USD.P" };
    expect(issues(two)).toEqual([]);
    expect(issues({ ...two, marketB: "ETH-USD" })).toEqual([
      "marketB: Leave empty: both exchanges use the same market.",
    ]);
  });

  it("needs the Ondo market of the same asset for two_exchanges only (DEC-439)", () => {
    const two = { ...base, mode: "two_exchanges", marketB: undefined };
    expect(issues(two)).toEqual(["marketOndo: Required."]);
    expect(issues({ ...two, marketOndo: "ETH-USD.P" })).toEqual([
      "marketOndo: Pick the same asset on both exchanges.",
    ]);
    expect(issues({ ...two, marketOndo: "btc" })).toEqual([
      "marketOndo: Pick the same asset on both exchanges.",
    ]);
    expect(issues({ ...base, marketOndo: "BTC-USD.P" })).toEqual([
      "marketOndo: Only for Two exchanges.",
    ]);
  });

  it("keeps the slice within the size and hold min within max", () => {
    expect(issues({ ...base, sliceUsdc: "2001" })).toEqual([
      "sliceUsdc: Must be at most the size per leg.",
    ]);
    expect(issues({ ...base, holdMinMin: 31 })).toEqual([
      "holdMaxMin: Must be at least the minimum hold.",
    ]);
  });

  it("checks every range", () => {
    expect(issues({ ...base, sizeUsdc: "0" })).toContain("sizeUsdc: Must be above 0.");
    expect(issues({ ...base, fillRetries: 11 })).toEqual(["fillRetries: Allowed 1–10."]);
    expect(issues({ ...base, retryWaitSec: 1 })).toEqual(["retryWaitSec: Allowed 2–120."]);
    expect(issues({ ...base, maxGapPct: "0.01" })).toEqual(["maxGapPct: Allowed 0.05–5%."]);
    expect(issues({ ...base, marginGuardPct: "95" })).toEqual(["marginGuardPct: Allowed 5–90%."]);
    expect(issues({ ...base, holdMaxMin: 1441 })).toEqual(["holdMaxMin: Allowed 1–1440."]);
    expect(issues({ ...base, leverage: 0 })).toEqual(["leverage: Must be at least 1×."]);
    expect(issues({ ...base, slPct: "0" })).toEqual(["slPct: Must be above 0."]);
    expect(issues({ ...base, targetVolumeUsdc: "0" })).toEqual([
      "targetVolumeUsdc: Must be above 0.",
    ]);
    expect(issues({ ...base, maxLossUsdc: undefined })).toHaveLength(1);
  });

  it("lists markets and counts slices", () => {
    const c = hedgeConfigSchema.parse(base);
    expect(hedgeMarkets(c)).toEqual(["BTC-USD", "ETH-USD"]);
    expect(hedgeMarkets({ marketA: "ETH-USD", marketB: undefined })).toEqual(["ETH-USD"]);
    expect(hedgeSliceCount(c)).toBe(10);
    expect(hedgeSliceCount({ sizeUsdc: "2000", sliceUsdc: "300" })).toBe(7);
  });
});

describe("hedge market pairing across exchanges (DEC-439, Q1)", () => {
  it("reads base and quote, dropping the Ondo .P suffix", () => {
    expect(hedgeMarketBase("ETH-USD")).toBe("ETH-USD");
    expect(hedgeMarketBase("ETH-USD.P")).toBe("ETH-USD");
    expect(hedgeMarketBase("eth-usd")).toBeNull();
    expect(hedgeMarketBase("ETHUSD")).toBeNull();
  });

  it("pairs only assets listed on both exchanges, sorted", () => {
    expect(
      hedgePairMarkets(
        ["SOL-USD", "BTC-USD", "ETH-USD", "DOGE-USD"],
        ["NVDA-USD.P", "ETH-USD.P", "BTC-USD.P", "SOL-USDC.P"],
      ),
    ).toEqual([
      { asset: "BTC-USD", sodex: "BTC-USD", ondo: "BTC-USD.P" },
      { asset: "ETH-USD", sodex: "ETH-USD", ondo: "ETH-USD.P" },
    ]);
  });

  it("skips an asset that matches more than one market on a side", () => {
    expect(hedgePairMarkets(["ETH-USD"], ["ETH-USD.P", "ETH-USD"])).toEqual([]);
    expect(hedgePairMarkets([], ["ETH-USD.P"])).toEqual([]);
  });
});

describe("leverageSpecsOf for hedge", () => {
  it("sets both legs isolated on SoDEX and cross on Ondo", () => {
    expect(leverageSpecsOf("hedge", "BTC-USD", { ...base, leverage: 3 })).toEqual([
      { market: "BTC-USD", leverage: 3, marginMode: "isolated" },
      { market: "ETH-USD", leverage: 3, marginMode: "isolated" },
    ]);
    expect(
      leverageSpecsOf("hedge", "BTC-USD.P", {
        ...base,
        marketA: "BTC-USD.P",
        marketB: "ETH-USD.P",
        venue: "ondo",
        leverage: 3,
      }).map((s) => s.marginMode),
    ).toEqual(["cross", "cross"]);
  });

  it("sets the SoDEX leg isolated and the Ondo leg cross for two_exchanges (DEC-439)", () => {
    expect(
      leverageSpecsOf("hedge", "BTC-USD", {
        ...base,
        mode: "two_exchanges",
        marketB: undefined,
        marketOndo: "BTC-USD.P",
        leverage: 4,
      }),
    ).toEqual([
      { market: "BTC-USD", leverage: 4, marginMode: "isolated" },
      { market: "BTC-USD.P", leverage: 4, marginMode: "cross" },
    ]);
  });
});
