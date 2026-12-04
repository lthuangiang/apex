import { describe, expect, it } from "vitest";

import { toMarkdown } from "../src/vb-signal/report";
import {
  costPerM,
  DAY_MS,
  dayOf,
  deltaCost,
  marketVerdict,
  parseCandles,
  settingEliminated,
  signTestP,
  TIER1_DAYS,
  type CellResult,
  type DayCell,
} from "../src/vb-signal/study";

// #655: thống kê của tầng 1 nghiên cứu tín hiệu Volume Builder.

const days = (costs: readonly (number | null)[], volume = 1_000_000): DayCell[] =>
  costs.map((c) =>
    c === null ? { n: 0, net: 0, volume: 0 } : { n: 10, net: -c * (volume / 1e6), volume },
  );

const cell = (variant: string, d: DayCell[]): CellResult => ({
  market: "ETH-USD",
  setting: { sideways: false, fill: "through" },
  variant,
  runs: 1,
  hours: 168,
  n: d.reduce((s, x) => s + x.n, 0),
  net: String(d.reduce((s, x) => s + x.net, 0)),
  volume: String(d.reduce((s, x) => s + x.volume, 0)),
  days: d,
  entryOrders: 0,
  signalEntryOrders: 0,
  mtfFallback: 0,
  mtfFlip: 0,
});

describe("vb-signal study stats", () => {
  it("cost per $1M is −net ÷ two-sided volume × 1e6; no volume is null", () => {
    expect(costPerM(-150, 1_000_000)).toBe(150);
    expect(costPerM(20, 2_000_000)).toBe(-10);
    expect(costPerM(-1, 0)).toBeNull();
  });

  it("counts day blocks back from the end of the data", () => {
    const to = Date.parse("2026-12-04T04:36:00Z");
    expect(dayOf(to - 1, to)).toBe(TIER1_DAYS - 1);
    expect(dayOf(to - DAY_MS, to)).toBe(TIER1_DAYS - 1);
    expect(dayOf(to - DAY_MS - 1, to)).toBe(TIER1_DAYS - 2);
    expect(dayOf(to - 7 * DAY_MS, to)).toBe(0);
  });

  it("sign test p is two-sided binomial", () => {
    expect(signTestP(0, 7)).toBeCloseTo(2 / 128, 9);
    expect(signTestP(7, 7)).toBeCloseTo(2 / 128, 9);
    expect(signTestP(3, 7)).toBe(1);
    expect(signTestP(0, 0)).toBeNull();
  });

  it("delta cost is variant − A, with day counts and a bootstrap interval around it", () => {
    const a = days([200, 180, 220, 210, 190, 205, 195]);
    const b = days([150, 170, 160, 200, 150, 180, 140]);
    const d = deltaCost(a, b);
    expect(d.delta).toBeCloseTo((1150 - 1400) / 7, 6);
    expect(d.daysNeg).toBe(7);
    expect(d.daysPos).toBe(0);
    expect(d.daysBoth).toBe(7);
    expect(d.ciLow).not.toBeNull();
    expect(d.ciLow ?? 0).toBeLessThanOrEqual(d.delta ?? 0);
    expect(d.ciHigh ?? 0).toBeGreaterThanOrEqual(d.delta ?? 0);
    expect(d.ciHigh ?? 0).toBeLessThan(0);
    // Ngày một bên không có lượt không vào sign test.
    const e = deltaCost(days([200, null, 200]), days([100, 100, null]));
    expect(e.daysBoth).toBe(1);
  });

  it("eliminates on ≥ 5 worse days or a > 30% volume drop on a majority of markets", () => {
    const a = cell("A", days([100, 100, 100, 100, 100, 100, 100]));
    const worse = cell("X", days([120, 130, 110, 140, 105, 90, 80]));
    const better = cell("Y", days([90, 80, 70, 120, 110, 60, 95]));
    const thin = cell("Z", days([90, 80, 70, 80, 90, 60, 95], 600_000));
    expect(marketVerdict(worse, a).costFail).toBe(true);
    expect(marketVerdict(better, a).costFail).toBe(false);
    expect(marketVerdict(thin, a).volumeFail).toBe(true);
    expect(marketVerdict(thin, a).volumeDrop).toBeCloseTo(0.4, 6);
    const v = (c: CellResult) => marketVerdict(c, a);
    expect(settingEliminated([v(worse), v(worse), v(worse), v(better)]).eliminated).toBe(true);
    expect(settingEliminated([v(worse), v(worse), v(better), v(better)]).eliminated).toBe(false);
    expect(settingEliminated([v(thin), v(thin), v(thin), v(better)]).eliminated).toBe(true);
  });

  it("parses [t, o, h, l, c, v] candle files and renders a report", () => {
    const ks = parseCandles([
      [120_000, "2", "3", "1", "2.5", "10"],
      [60_000, 1, 2, 0.5, 1.5, 4],
    ]);
    expect(ks.map((k) => k.t)).toEqual([60_000, 120_000]);
    expect(ks[0]?.o).toBe("1");
    expect(() => parseCandles([[1, "a"]])).toThrow();
    const md = toMarkdown([
      cell("A", days([100, 100, 100, 100, 100, 100, 100])),
      cell("M1", days([90, 80, 70, 120, 110, 60, 95])),
    ]);
    expect(md).toContain("## Tiêu chí loại của tầng 1");
    expect(md).toMatch(/\| M1 \| còn/);
  });
});
