import { describe, expect, it } from "vitest";

import {
  emptyHedgeValues,
  fundingText,
  hedgeFromConfig,
  hedgeToConfig,
  nextLongLeg,
  oneRound,
  parseHedge,
  sliceCountOf,
  togetherText,
  twoSides,
  type HedgeFormValues,
} from "../form";

const filled = (patch: Partial<HedgeFormValues> = {}): HedgeFormValues => ({
  ...emptyHedgeValues(),
  marketA: "BTC-USD",
  marketB: "ETH-USD",
  sizeUsdc: "2,000",
  sliceUsdc: "200",
  maxLossUsdc: "50",
  ...patch,
});

const TEXT = {
  required: "Required.",
  invalid: "Enter a valid value.",
  leverageMax: (max: number, market: string) => `Max ${String(max)}× on ${market}.`,
};

describe("hedge form", () => {
  it("defaults follow S14 and need size, slice, max loss and markets", () => {
    const r = parseHedge(emptyHedgeValues(), TEXT);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(Object.keys(r.errors).sort()).toEqual(
      ["marketA", "marketB", "maxLossUsdc", "sizeUsdc", "sliceUsdc"].sort(),
    );
  });

  it("empty number fields say Required., not zod's own message (#744)", () => {
    const r = parseHedge(emptyHedgeValues(), TEXT);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    for (const k of ["sizeUsdc", "sliceUsdc", "maxLossUsdc", "marketA", "marketB"])
      expect(r.errors[k]).toBe("Required.");
    // Mọi ô số của Hedge, cả hai chế độ: trống → "Required.", có chữ không phải số → câu chung, không bao giờ là câu zod.
    const nums = [
      "sizeUsdc",
      "sliceUsdc",
      "leverage",
      "fillRetries",
      "retryWaitSec",
      "slPct",
      "tpPct",
      "holdMinMin",
      "holdMaxMin",
      "maxLossUsdc",
      "marginGuardPct",
    ] as const;
    for (const mode of ["one_exchange", "two_exchanges"] as const) {
      const keys = mode === "two_exchanges" ? [...nums, "maxGapPct" as const] : nums;
      const base =
        mode === "two_exchanges"
          ? filled({ mode, marketB: "", marketA: "ETH-USD", marketOndo: "ETH-USD.P" })
          : filled();
      for (const k of keys) {
        for (const [typed, want] of [
          ["", "Required."],
          ["  ", "Required."],
          ["abc", "Enter a valid value."],
          ["1.2.3", "Enter a valid value."],
        ] as const) {
          const out = parseHedge({ ...base, [k]: typed }, TEXT);
          expect(out.ok, `${mode} ${k}="${typed}"`).toBe(false);
          if (!out.ok) expect(out.errors[k], `${mode} ${k}="${typed}"`).toBe(want);
        }
      }
    }
    // Câu của spec giữ nguyên.
    const lev = parseHedge(filled({ leverage: "0" }), TEXT);
    expect(lev.ok ? null : lev.errors.leverage).toBe("Must be at least 1×.");
  });

  it('reads whole numbers written with a decimal point ("5.0")', () => {
    expect(hedgeToConfig(filled({ leverage: "5.0", holdMinMin: "10.00" }))).toMatchObject({
      leverage: 5,
      holdMinMin: 10,
    });
    expect(Number.isNaN(hedgeToConfig(filled({ leverage: "5.5" })).leverage)).toBe(true);
  });

  it("caps leverage at the lower max leverage of the two legs", () => {
    const markets = [
      { market: "BTC-USD", fundingRate: null, makerFee: null, takerFee: null, maxLeverage: 50 },
      { market: "ETH-USD", fundingRate: null, makerFee: null, takerFee: null, maxLeverage: 10 },
    ];
    const r = parseHedge(filled({ leverage: "12" }), TEXT, markets);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.leverage).toBe("Max 10× on ETH-USD.");
    expect(parseHedge(filled({ leverage: "10" }), TEXT, markets).ok).toBe(true);
    // Không có danh sách market: để api kiểm.
    expect(parseHedge(filled({ leverage: "12" }), TEXT).ok).toBe(true);
  });

  it("parses a filled one_exchange form; empty target is left out", () => {
    const r = parseHedge(filled(), TEXT);
    expect(r.ok).toBe(true);
    const c = hedgeToConfig(filled());
    expect(c.sizeUsdc).toBe("2000");
    expect(c.leverage).toBe(5);
    expect("targetVolumeUsdc" in c).toBe(false);
    expect(hedgeToConfig(filled({ targetVolumeUsdc: "200,000" })).targetVolumeUsdc).toBe("200000");
  });

  it("Close early at is optional: empty is off, a positive USDC amount is kept (DEC-441)", () => {
    expect("earlyCloseUsdc" in hedgeToConfig(filled())).toBe(false);
    const on = parseHedge(filled({ earlyCloseUsdc: "1,500" }), TEXT);
    expect(on.ok && on.config.earlyCloseUsdc).toBe("1500");
    const zero = parseHedge(filled({ earlyCloseUsdc: "0" }), TEXT);
    expect(zero.ok ? null : zero.errors.earlyCloseUsdc).toBe("Must be above 0.");
    const bad = parseHedge(filled({ earlyCloseUsdc: "abc" }), TEXT);
    expect(bad.ok ? null : bad.errors.earlyCloseUsdc).toBe(TEXT.invalid);
  });

  it("reports same market, slice above size and hold min above max", () => {
    const r = parseHedge(
      filled({ marketB: "BTC-USD", sliceUsdc: "3000", holdMinMin: "40", holdMaxMin: "30" }),
      TEXT,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.marketB).toBe("Pick two different markets.");
    expect(r.errors.sliceUsdc).toBe("Must be at most the size per leg.");
    expect(r.errors.holdMaxMin).toBe("Must be at least the minimum hold.");
  });

  it("round-trips a saved config", () => {
    const c = hedgeToConfig(
      filled({ sides: "fixed", targetVolumeUsdc: "1000", earlyCloseUsdc: "5" }),
    );
    expect(hedgeToConfig(hedgeFromConfig(c))).toEqual(c);
  });

  it("counts slices, the last one being the remainder", () => {
    expect(sliceCountOf({ sizeUsdc: "2,000", sliceUsdc: "200" })).toBe(10);
    expect(sliceCountOf({ sizeUsdc: "1000", sliceUsdc: "300" })).toBe(4);
    expect(sliceCountOf({ sizeUsdc: "", sliceUsdc: "300" })).toBeNull();
    expect(sliceCountOf({ sizeUsdc: "100", sliceUsdc: "300" })).toBeNull();
  });
});

describe("one round", () => {
  const sodex = { makerFee: "0.00012", takerFee: "0.0004" };
  it("volume = size × 2 legs × open and close; fees include builder fee", () => {
    // 2,000 per leg: each leg fills 4,000; maker (0.012% + 0.01%) × 8,000 = 1.76; taker (0.04% + 0.01%) × 8,000 = 4.00.
    const r = oneRound({ sizeUsdc: "2000", targetVolumeUsdc: "200000" }, [sodex, sodex], 10);
    expect(r).toEqual({ volume: "8000", makerFees: "1.76", takerFees: "4", roundsToTarget: 25 });
  });
  it("no target hides rounds; missing fee is not available, never 0", () => {
    const r = oneRound({ sizeUsdc: "2000", targetVolumeUsdc: "" }, [sodex, null], 10);
    expect(r?.roundsToTarget).toBeNull();
    expect(r?.makerFees).toBeNull();
    expect(r?.takerFees).toBeNull();
    expect(oneRound({ sizeUsdc: "", targetVolumeUsdc: "" }, [sodex, sodex], 10)).toBeNull();
  });
});

describe("sides of the next round", () => {
  it("follow funding longs the lower funding", () => {
    expect(nextLongLeg("funding", "0.00002", "-0.00001")).toEqual({ long: "B", undecided: false });
    expect(nextLongLeg("funding", "-0.00001", "0.00002")).toEqual({ long: "A", undecided: false });
  });
  it("within 0.001% or missing funding is random", () => {
    expect(nextLongLeg("funding", "0.000010", "0.000005").undecided).toBe(true);
    expect(nextLongLeg("funding", null, "0.00002").undecided).toBe(true);
  });
  it("fixed always longs A; random is undecided", () => {
    expect(nextLongLeg("fixed", "0.001", "-0.001")).toEqual({ long: "A", undecided: false });
    expect(nextLongLeg("random", "0.001", "-0.001").undecided).toBe(true);
  });
});

describe("text", () => {
  it("formats funding and together like the mockup", () => {
    expect(fundingText("-0.000009")).toBe("−0.0009%");
    expect(fundingText("0.000013")).toBe("+0.0013%");
    expect(fundingText(null)).toBeNull();
    expect(togetherText("0.9134")).toBe("91%");
  });
});

describe("hedge form, Two exchanges (H6e #730)", () => {
  const two = (patch: Partial<HedgeFormValues> = {}) =>
    filled({
      mode: "two_exchanges",
      marketB: "",
      marketA: "ETH-USD",
      marketOndo: "ETH-USD.P",
      ...patch,
    });

  it("sends marketOndo and the price gap, never marketB", () => {
    const c = hedgeToConfig(two());
    expect(c).toMatchObject({
      mode: "two_exchanges",
      venue: "sodex",
      marketOndo: "ETH-USD.P",
      maxGapPct: "0.30",
    });
    expect(c).not.toHaveProperty("marketB");
    expect(parseHedge(two(), TEXT).ok).toBe(true);
    expect(hedgeFromConfig(hedgeToConfig(two()))).toMatchObject({ marketOndo: "ETH-USD.P" });
  });

  it("asks for the market in its one field", () => {
    const r = parseHedge(two({ marketA: "", marketOndo: "" }), TEXT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.marketA).toBe("Required.");
      expect(r.errors.marketOndo).toBeUndefined();
    }
  });

  it("caps leverage at the lower of the two exchanges", () => {
    const r = parseHedge(two({ leverage: "15" }), TEXT, [
      { market: "ETH-USD", fundingRate: null, makerFee: null, takerFee: null, maxLeverage: 50 },
      { market: "ETH-USD.P", fundingRate: null, makerFee: null, takerFee: null, maxLeverage: 10 },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.leverage).toBe("Max 10× on ETH-USD.P.");
  });

  it("builder fee only on the SoDEX leg", () => {
    const r = oneRound(
      { sizeUsdc: "2000", targetVolumeUsdc: "" },
      [
        { makerFee: "0.00012", takerFee: "0.0004" },
        { makerFee: "0.00019", takerFee: "0.000475" },
      ],
      [10, 0],
    );
    expect(r?.makerFees).toBe("1.64");
  });

  it("shorts the exchange with the higher price; equal or missing is decided at start", () => {
    expect(twoSides("1467.35", "1467.26")).toEqual({ short: "sodex", bp: "0.6" });
    expect(twoSides("100", "101")).toEqual({ short: "ondo", bp: "100.0" });
    expect(twoSides("100", "100")).toBeNull();
    expect(twoSides(null, "100")).toBeNull();
  });
});
