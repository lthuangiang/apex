import { describe, expect, it } from "vitest";

import { hedgeConfigSchema, hedgeMarkets, hedgeSliceCount } from "../hedge";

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

  it("refuses two_exchanges until phase 3, and takes one market there", () => {
    expect(issues({ ...base, mode: "two_exchanges", marketB: undefined })).toEqual([
      "mode: Two exchanges is not available yet.",
    ]);
    expect(issues({ ...base, mode: "two_exchanges" })).toEqual([
      "mode: Two exchanges is not available yet.",
      "marketB: Leave empty: both exchanges use the same market.",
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
