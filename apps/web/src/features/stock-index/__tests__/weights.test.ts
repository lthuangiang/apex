import { Decimal } from "@drift/shared";
import { describe, expect, it } from "vitest";

import {
  boundedSplit,
  distribute,
  evenSplit,
  totalOf,
  weightProblem,
  type IndexRow,
} from "../weights";

const D = (n: number) => new Decimal(n);

const row = (symbol: string, weight = "", locked = false): IndexRow => ({ symbol, weight, locked });
const weights = (rows: IndexRow[]) => rows.map((r) => Number(r.weight));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("boundedSplit (Auto)", () => {
  it("splits by depth, caps at 30 and keeps the floor at 3, total 100", () => {
    const out = boundedSplit([D(100_000), D(5000), D(4000), D(3000), D(100)], 100);
    expect(sum(out)).toBe(100);
    expect(Math.max(...out)).toBeLessThanOrEqual(30);
    expect(Math.min(...out)).toBeGreaterThanOrEqual(3);
    expect(out[0]).toBe(30);
    expect(out[4]).toBe(3);
  });

  it("is proportional when no bound is hit", () => {
    const out = boundedSplit([D(8000), D(5500), D(4500), D(4300), D(3100)], 100);
    expect(sum(out)).toBe(100);
    expect(out).toEqual([...out].sort((a, b) => b - a));
    expect(out.every((w) => w >= 3 && w <= 30)).toBe(true);
  });

  it("raises the cap when 30% cannot reach 100 (2 or 3 stocks)", () => {
    expect(boundedSplit([D(1), D(9)], 100)).toEqual([50, 50]);
    const three = boundedSplit([D(1), D(1), D(10)], 100);
    expect(sum(three)).toBe(100);
    expect(Math.max(...three)).toBe(34);
  });

  it("lowers the floor when 3% each is more than what is left", () => {
    const out = boundedSplit([D(1), D(1), D(1), D(1)], 8);
    expect(sum(out)).toBe(8);
    expect(out).toEqual([2, 2, 2, 2]);
  });
});

describe("distribute", () => {
  const depth = (m: Record<string, string | null>) => (s: string) => m[s] ?? null;

  it("Equal splits evenly with total 100", () => {
    const r = distribute([row("A"), row("B"), row("C")], "equal", () => null);
    expect(weights(r.rows)).toEqual([34, 33, 33]);
  });

  it("keeps a weight the user typed; the others share the rest", () => {
    const rows = [row("A"), row("B", "25", true), row("C"), row("D")];
    const eq = distribute(rows, "equal", () => null);
    expect(weights(eq.rows)).toEqual([25, 25, 25, 25]);
    const auto = distribute(
      [row("A"), row("B", "40", true), row("C"), row("D")],
      "auto",
      depth({ A: "9000", C: "3000", D: "3000" }),
    );
    expect(auto.rows[1]?.weight).toBe("40");
    expect(sum(weights(auto.rows))).toBe(100);
    expect(Number(auto.rows[0]?.weight)).toBeLessThanOrEqual(30);
  });

  it("Auto falls back to an even split when a book depth is missing", () => {
    const r = distribute([row("A"), row("B")], "auto", depth({ A: "100", B: null }));
    expect(r.autoFellBack).toBe(true);
    expect(weights(r.rows)).toEqual([50, 50]);
  });

  it("My own leaves every number as typed", () => {
    const rows = [row("A", "70", true), row("B", "10", true)];
    expect(distribute(rows, "own", () => null).rows).toEqual(rows);
  });

  it("locked weights above 100 leave the others empty", () => {
    const r = distribute([row("A", "120", true), row("B")], "equal", () => null);
    expect(r.rows[1]?.weight).toBe("");
    expect(weightProblem(r.rows)).toBe("invalid");
  });
});

describe("weightProblem", () => {
  it("needs 2–10 stocks, weights above 0 and a total of 100", () => {
    expect(weightProblem([row("A", "100")])).toBe("count");
    expect(weightProblem([row("A", "60"), row("B", "30")])).toBe("total");
    expect(weightProblem([row("A", "100"), row("B", "0")])).toBe("zero");
    expect(weightProblem([row("A", "60.5"), row("B", "39.5")])).toBeNull();
    expect(totalOf([row("A", "60.5"), row("B", "x")]).toString()).toBe("60.5");
  });

  it("evenSplit gives the extra points to the first stocks", () => {
    expect(evenSplit(3, 10)).toEqual([4, 3, 3]);
  });
});
