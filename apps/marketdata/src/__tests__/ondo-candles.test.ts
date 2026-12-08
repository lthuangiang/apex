import { MD_CANDLES_KEEP } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { MinuteCandles } from "../ondo-candles";

const T0 = Date.UTC(2026, 11, 8, 14, 0);
const MIN = 60_000;

describe("MinuteCandles (DEC-423)", () => {
  it("builds OHLCV for a minute and closes it when the next minute starts", () => {
    const k = new MinuteCandles();
    expect(k.trade("a", T0 + 1_000, "100", "1")).toBe(false);
    k.trade("b", T0 + 20_000, "102", "0.5");
    k.trade("c", T0 + 40_000, "99", "2");
    k.trade("d", T0 + 59_000, "101", "1");
    expect(k.closed()).toEqual([]);
    expect(k.roll(T0 + MIN)).toBe(true);
    expect(k.closed()).toEqual([{ t: T0, o: "100", h: "102", l: "99", c: "101", v: "4.5" }]);
  });

  it("fills minutes without trades with a flat candle at the last close", () => {
    const k = new MinuteCandles();
    k.trade("a", T0, "100", "1");
    k.trade("b", T0 + 3 * MIN + 5, "105", "1");
    expect(k.closed()).toEqual([
      { t: T0, o: "100", h: "100", l: "100", c: "100", v: "1" },
      { t: T0 + MIN, o: "100", h: "100", l: "100", c: "100", v: "0" },
      { t: T0 + 2 * MIN, o: "100", h: "100", l: "100", c: "100", v: "0" },
    ]);
    k.roll(T0 + 5 * MIN);
    expect(k.closed().map((c) => [c.t, c.c, c.v])).toEqual([
      [T0, "100", "1"],
      [T0 + MIN, "100", "0"],
      [T0 + 2 * MIN, "100", "0"],
      [T0 + 3 * MIN, "105", "1"],
      [T0 + 4 * MIN, "105", "0"],
    ]);
  });

  it("has no candle before the first trade", () => {
    const k = new MinuteCandles();
    expect(k.roll(T0 + 10 * MIN)).toBe(false);
    expect(k.closed()).toEqual([]);
  });

  it("ignores a trade sent again and a trade of a closed minute", () => {
    const k = new MinuteCandles();
    k.trade("a", T0, "100", "1");
    k.trade("a", T0, "100", "1");
    k.trade("b", T0 + MIN, "101", "1");
    k.trade("late", T0 + 10, "90", "5");
    k.roll(T0 + 2 * MIN);
    expect(k.closed()).toEqual([
      { t: T0, o: "100", h: "100", l: "100", c: "100", v: "1" },
      { t: T0 + MIN, o: "101", h: "101", l: "101", c: "101", v: "1" },
    ]);
  });

  it("keeps at most MD_CANDLES_KEEP candles, even after a long gap", () => {
    const k = new MinuteCandles();
    k.trade("a", T0, "100", "1");
    k.roll(T0 + 10_000 * MIN);
    expect(k.closed().length).toBe(MD_CANDLES_KEEP);
    expect(k.closed().at(-1)?.t).toBe(T0 + 9_999 * MIN);
    expect(k.closed().every((c) => c.c === "100" && c.v === "0")).toBe(true);
  });
});
