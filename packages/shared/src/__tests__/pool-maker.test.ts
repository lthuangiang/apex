import { describe, expect, it } from "vitest";

import {
  POOL_MAX_ORDERS_PER_SIDE,
  poolBandOf,
  poolChildBps,
  poolChildPrice,
  poolLevelChildren,
  poolMakerConfigSchema,
  poolMarketIssues,
  poolPriceBps,
  type PoolMarketRules,
} from "../pool-maker";

// Pool Bot (DEC-446): schema và kiểm lệnh con. Số market là số tròn tự đặt, không phải số thật của sàn.

const RULES: PoolMarketRules = {
  tickSize: "0.01",
  stepSize: "0.001",
  minQuantity: "0.001",
  minNotional: "0",
};

const base = {
  market: "TEST-USD.P",
  levels: [{ bps: "3", bidUsd: "300", askUsd: "300", orders: 3 }],
  maxInventoryUsd: "1000",
  costBudget: "100",
};

const strs = (xs: readonly { toString(): string }[]) => xs.map((x) => x.toString());

describe("pool bands", () => {
  it("puts 0–5 in b1, above 5 to 10 in b2, above 10 to 25 in b3, the rest outside", () => {
    expect(poolBandOf("0")?.band).toBe("b1");
    expect(poolBandOf("5")?.band).toBe("b1");
    expect(poolBandOf("5.01")?.band).toBe("b2");
    expect(poolBandOf("10")?.band).toBe("b2");
    expect(poolBandOf("10.5")?.band).toBe("b3");
    expect(poolBandOf("25")?.band).toBe("b3");
    expect(poolBandOf("25.01")).toBeNull();
    expect(poolBandOf("-1")).toBeNull();
  });
});

describe("poolChildBps (orders spread evenly from bps − 1 to bps + 1)", () => {
  it("puts one order exactly at the level bps", () => {
    expect(strs(poolChildBps("3", 1))).toEqual(["3"]);
  });
  it("spreads 2, 3 and 5 orders evenly, inside to outside", () => {
    expect(strs(poolChildBps("3", 2))).toEqual(["2", "4"]);
    expect(strs(poolChildBps("3", 3))).toEqual(["2", "3", "4"]);
    expect(strs(poolChildBps("8", 5))).toEqual(["7", "7.5", "8", "8.5", "9"]);
  });
});

describe("poolChildPrice (rounded away from mid to the tick)", () => {
  it("rounds bids down and asks up", () => {
    // 1000 × 2.5 bps = 0.25 → 999.75 / 1000.25 on a 0.1 tick.
    expect(poolChildPrice("1000", "2.5", "buy", "0.1").toString()).toBe("999.7");
    expect(poolChildPrice("1000", "2.5", "sell", "0.1").toString()).toBe("1000.3");
  });
  it("never rests exactly at mid", () => {
    expect(poolChildPrice("1000", "0", "buy", "0.5").toString()).toBe("999.5");
    expect(poolChildPrice("1000", "0", "sell", "0.5").toString()).toBe("1000.5");
  });
  it("measures the distance from mid in bps", () => {
    expect(poolPriceBps("999.7", "1000").toString()).toBe("3");
  });
});

describe("poolMakerConfigSchema", () => {
  it("parses a minimal config and fills the defaults", () => {
    const c = poolMakerConfigSchema.parse(base);
    expect(c).toMatchObject({
      leverage: 5,
      pullOnFastMoves: true,
      repriceBps: "1",
      refreshSeconds: 3,
      onStop: "close_inventory",
    });
    expect(c.levels[0]?.refillsPerHour).toBeUndefined();
  });

  it("keeps Mid ± bps above 0 and at most 25", () => {
    for (const bps of ["0", "25.5"]) {
      const r = poolMakerConfigSchema.safeParse({
        ...base,
        levels: [{ bps, bidUsd: "1", askUsd: "1" }],
      });
      expect(r.success).toBe(false);
      expect(r.error?.issues[0]?.message).toBe(
        "Mid ± bps must be above 0 and at most 25 to be in the pool.",
      );
    }
  });

  it("allows 1–5 orders per level and 1–3 levels", () => {
    const six = poolMakerConfigSchema.safeParse({
      ...base,
      levels: [{ bps: "18", bidUsd: "1", askUsd: "1", orders: 6 }],
    });
    expect(six.error?.issues[0]?.message).toBe("Orders must be a whole number from 1 to 5.");
    const four = poolMakerConfigSchema.safeParse({
      ...base,
      levels: [1, 2, 3, 4].map(() => ({ bps: "18", bidUsd: "1", askUsd: "1" })),
    });
    expect(four.success).toBe(false);
  });

  it(`caps the orders per side at ${String(POOL_MAX_ORDERS_PER_SIDE)} across all levels`, () => {
    const ok = poolMakerConfigSchema.safeParse({
      ...base,
      levels: [
        { bps: "3", bidUsd: "1", askUsd: "1", orders: 5 },
        { bps: "18", bidUsd: "1", askUsd: "1", orders: 5 },
      ],
    });
    expect(ok.success).toBe(true);
    const r = poolMakerConfigSchema.safeParse({
      ...base,
      levels: [
        { bps: "3", bidUsd: "1", askUsd: "1", orders: 5 },
        { bps: "8", bidUsd: "1", askUsd: "1", orders: 1 },
        { bps: "18", bidUsd: "1", askUsd: "1", orders: 5 },
      ],
    });
    expect(r.error?.issues.map((i) => i.message)).toEqual([
      "11 orders per side. The most is 10: lower Orders on a level.",
    ]);
  });

  it("rejects a level whose spread would leave its band", () => {
    // 5 bps, 3 orders → 4 / 5 / 6: the last one is in 6–10 bps.
    const r = poolMakerConfigSchema.safeParse({
      ...base,
      levels: [{ bps: "5", bidUsd: "1", askUsd: "1", orders: 3 }],
    });
    expect(r.error?.issues[0]).toMatchObject({
      path: ["levels", 0, "orders"],
      message: "Order 3 would sit at 6 bps, outside 0–5 bps. Move Mid ± bps or use fewer orders.",
    });
  });

  it("keeps the position loss limit below the budget", () => {
    const r = poolMakerConfigSchema.safeParse({ ...base, inventoryLossStop: "100" });
    expect(r.error?.issues[0]).toMatchObject({
      path: ["inventoryLossStop"],
      message: "Must be below the budget.",
    });
  });
});

describe("poolLevelChildren", () => {
  it("splits each side evenly and rounds prices away from mid", () => {
    const kids = poolLevelChildren(
      { bps: "3", bidUsd: "300", askUsd: "600", orders: 3 },
      0,
      "buy",
      "1000",
      RULES,
    );
    expect(kids.map((k) => [k.price.toString(), k.qty.toString(), k.inBand])).toEqual([
      ["999.8", "0.1", true],
      ["999.7", "0.1", true],
      ["999.6", "0.1", true],
    ]);
    const asks = poolLevelChildren(
      { bps: "3", bidUsd: "300", askUsd: "600", orders: 3 },
      0,
      "sell",
      "1000",
      RULES,
    );
    expect(strs(asks.map((k) => k.price))).toEqual(["1000.2", "1000.3", "1000.4"]);
    expect(strs(asks.map((k) => k.qty))).toEqual(["0.199", "0.199", "0.199"]);
  });
});

describe("poolMarketIssues (band after tick rounding, minimum size)", () => {
  it("passes a config whose children all stay in band and meet the minimum", () => {
    expect(poolMarketIssues(poolMakerConfigSchema.parse(base), RULES, "1000")).toEqual([]);
  });

  it("flags a child pushed out of its band by rounding away from mid", () => {
    // Tick 0.3 at mid 1000: 5 bps = 999.5 rounds down to 999.3, 7 bps from mid.
    const c = poolMakerConfigSchema.parse({
      ...base,
      levels: [{ bps: "5", bidUsd: "300", askUsd: "300", orders: 1 }],
    });
    expect(poolMarketIssues(c, { ...RULES, tickSize: "0.3" }, "1000")).toEqual([
      {
        path: ["levels", 0, "orders"],
        message: "Order 1 would sit at 7 bps, outside 0–5 bps. Move Mid ± bps or use fewer orders.",
      },
    ]);
  });

  it("flags a side whose split orders are below the venue minimum", () => {
    const c = poolMakerConfigSchema.parse({
      ...base,
      levels: [{ bps: "3", bidUsd: "30", askUsd: "300", orders: 3 }],
    });
    expect(poolMarketIssues(c, { ...RULES, minNotional: "20" }, "1000")).toEqual([
      {
        path: ["levels", 0, "bidUsd"],
        message: "Each order is below the Ondo Perps minimum. Raise the size or use fewer orders.",
      },
    ]);
  });

  it("checks the step size too: a split that rounds to zero fails", () => {
    const c = poolMakerConfigSchema.parse({
      ...base,
      levels: [{ bps: "3", bidUsd: "300", askUsd: "300", orders: 3 }],
    });
    const issues = poolMarketIssues(c, { ...RULES, stepSize: "1", minQuantity: "1" }, "1000");
    expect(issues.map((i) => i.path)).toEqual([
      ["levels", 0, "bidUsd"],
      ["levels", 0, "askUsd"],
    ]);
  });
});
