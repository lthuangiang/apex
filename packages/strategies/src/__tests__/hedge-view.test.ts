import { hedgeConfigSchema, hedgeViewSchema, type HedgeConfig } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { emptyLedger } from "../core/ledger";
import { hedgeLiquidationRoomPct, initialHedgeState, type HedgeState } from "../hedge";
import { hedgeView } from "../hedge/view";

// #714: view thuần của màn Trading Agent bot Hedge.

const rules = { tickSize: "0.01", stepSize: "0.001", minQuantity: "0.001", minNotional: "5" };
const RULES = { "BTC-USD": rules, "ETH-USD": rules };

const cfg = (over: Partial<Record<string, unknown>> = {}): HedgeConfig =>
  hedgeConfigSchema.parse({
    marketA: "BTC-USD",
    marketB: "ETH-USD",
    sides: "funding",
    sizeUsdc: "400",
    sliceUsdc: "200",
    maxLossUsdc: "50",
    leverage: 5,
    fillRetries: 4,
    targetVolumeUsdc: "100000",
    ...over,
  });

/** Vòng 3 đang giữ: Long ETH (B) 0.1 @ 2000, Short BTC (A) 0.004 @ 50000. */
function holding(): HedgeState {
  const s = initialHedgeState();
  return {
    ...s,
    phase: "holding",
    round: 3,
    longLeg: "B",
    sidesWhy: "funding_lower",
    slicesPlanned: 2,
    holdStartedAt: Date.UTC(2026, 11, 10, 8, 0, 0),
    holdUntil: Date.UTC(2026, 11, 10, 8, 20, 0),
    ledgers: {
      A: {
        ...emptyLedger(),
        position: "-0.004",
        avgCost: "50000",
        realized: "1.5",
        fees: "0.2",
        funding: "0.05",
      },
      B: { ...emptyLedger(), position: "0.1", avgCost: "2000", realized: "-1", fees: "0.3" },
    },
    prot: {
      A: { ...s.prot.A, slPrice: "51500", tpPrice: "48500" },
      B: { ...s.prot.B, slPrice: "1940", tpPrice: null },
    },
    prices: { "BTC-USD": "49900", "ETH-USD": "2010" },
    funding: { "BTC-USD": "0.0001" },
    volume: "2000",
    rounds: [
      {
        round: 2,
        long: "BTC-USD",
        short: "ETH-USD",
        why: "funding_tie",
        heldMs: 600_000,
        volume: "800",
        fees: "0.32",
        net: "-0.4",
        ended: "SL hit",
      },
      {
        round: 1,
        long: "ETH-USD",
        short: "BTC-USD",
        why: "funding_missing",
        heldMs: null,
        volume: "800",
        fees: "0.18",
        net: "0.1",
        ended: null,
      },
    ],
  };
}

describe("hedgeView (#714)", () => {
  it("maps legs, totals and rounds from a holding state", () => {
    const v = hedgeViewSchema.parse(
      hedgeView(cfg(), holding(), RULES, Date.UTC(2026, 11, 10, 8, 5, 0)),
    );
    expect(v).toMatchObject({
      phase: "holding",
      round: 3,
      sides: "funding",
      sidesWhy: "funding_lower",
      longMarket: "ETH-USD",
      slice: null,
      slicesPlanned: 2,
      holdStartedAt: "2026-12-10T08:00:00.000Z",
      holdUntil: "2026-12-10T08:20:00.000Z",
      holdMinMin: 5,
      holdMaxMin: 30,
      stateAt: "2026-12-10T08:05:00.000Z",
    });
    const [a, b] = v.legs;
    expect(a).toMatchObject({
      market: "BTC-USD",
      side: "short",
      sizeUsdc: "200",
      entry: "50000",
      stopLoss: "51500",
      takeProfit: "48500",
      fundingRate: "0.0001",
      // −0.004 × (49900 − 50000) = 0.4
      unrealizedPnl: "0.4",
    });
    expect(b).toMatchObject({
      market: "ETH-USD",
      side: "long",
      sizeUsdc: "200",
      entry: "2000",
      stopLoss: "1940",
      takeProfit: null,
      fundingRate: null,
      // 0.1 × (2010 − 2000) = 1
      unrealizedPnl: "1",
    });
    // "To liquidation": % khoảng thanh lý lúc vào còn lại, đúng số chốt ký quỹ so với guard (PM, review #723).
    const roomA = hedgeLiquidationRoomPct({
      side: "short",
      entry: "50000",
      qty: "-0.004",
      leverage: 5,
      rules,
      price: "49900",
    });
    expect(a?.liquidationRoomPct).toBe(roomA?.toDecimalPlaces(2).toFixed());
    // Short, giá đi xuống 0.2%: còn hơn 100% khoảng lúc vào. Long ETH, giá lên 0.5%: cũng hơn 100%.
    expect(Number(a?.liquidationRoomPct)).toBeGreaterThan(100);
    expect(Number(b?.liquidationRoomPct)).toBeGreaterThan(100);
    // Chưa đọc vị thế thật lần nào.
    expect(a?.real).toBeNull();
    // net = (1.5 + 0.4 − 0.2 − 0.05) + (−1 + 1 − 0.3) = 1.65 − 0.3 = 1.35; fees = 0.5
    expect(v.totals).toEqual({
      volume: "2000",
      fees: "0.5",
      net: "1.35",
      // −1.35 / 2000 × 1e6 = −675
      costPerMillion: "-675",
      targetVolume: "100000",
      maxLoss: "50",
    });
    expect(v.rounds.map((r) => r.round)).toEqual([2, 1]);
    expect(v.rounds[0]).toEqual({
      round: 2,
      long: "BTC-USD",
      short: "ETH-USD",
      why: "funding_tie",
      heldMs: 600_000,
      volume: "800",
      fees: "0.32",
      net: "-0.4",
      ended: "SL hit",
    });
  });

  it("shows the real exchange positions, not the ledger, for the legs-mismatch alert", () => {
    const s: HedgeState = {
      ...holding(),
      phase: "halted",
      real: {
        "BTC-USD": { size: "-0.028", entryPrice: "50000", at: Date.UTC(2026, 11, 10, 8, 4, 0) },
        "ETH-USD": { size: "0", entryPrice: "0", at: Date.UTC(2026, 11, 10, 8, 4, 5) },
      },
    };
    const v = hedgeViewSchema.parse(hedgeView(cfg(), s, RULES));
    expect(v.legs[0]?.real).toEqual({
      side: "short",
      sizeUsdc: "1400",
      at: "2026-12-10T08:04:00.000Z",
    });
    expect(v.legs[1]?.real).toEqual({ side: null, sizeUsdc: "0", at: "2026-12-10T08:04:05.000Z" });
    // Sổ cái vẫn như cũ.
    expect(v.legs[0]?.sizeUsdc).toBe("200");
    expect(v.stateAt).toBeNull();
  });

  it("returns nulls, not zeros, when data is missing", () => {
    const s = { ...holding(), prices: { "ETH-USD": "2010" } };
    const v = hedgeView(cfg({ targetVolumeUsdc: undefined }), s, null);
    expect(v.legs[0]?.unrealizedPnl).toBeNull();
    expect(v.legs[0]?.liquidationRoomPct).toBeNull();
    // Không đọc được rules của sàn → không ước tính khoảng thanh lý.
    expect(v.legs[1]?.liquidationRoomPct).toBeNull();
    expect(v.totals.net).toBeNull();
    expect(v.totals.costPerMillion).toBeNull();
    expect(v.totals.targetVolume).toBeNull();
  });

  it("shows a fresh bot as idle with flat legs", () => {
    const v = hedgeViewSchema.parse(hedgeView(cfg(), initialHedgeState(), RULES));
    expect(v.round).toBe(0);
    expect(v.longMarket).toBeNull();
    expect(v.holdStartedAt).toBeNull();
    for (const leg of v.legs)
      expect(leg).toMatchObject({
        side: null,
        sizeUsdc: "0",
        entry: null,
        stopLoss: null,
        takeProfit: null,
        unrealizedPnl: null,
        liquidationRoomPct: null,
      });
    expect(v.totals).toMatchObject({ volume: "0", fees: "0", net: "0", costPerMillion: null });
    expect(v.rounds).toEqual([]);
  });

  it("maps the slice in progress with config retries", () => {
    const s: HedgeState = {
      ...holding(),
      phase: "entering",
      holdStartedAt: null,
      holdUntil: null,
      slice: {
        dir: "in",
        index: 2,
        tries: 3,
        usdc: "200",
        target: { A: "0.004", B: "0.1" },
        filled: { A: "0", B: "0" },
        notional: { A: "0", B: "0" },
        orders: [],
        placedAt: 0,
        cancelling: false,
        trimming: false,
      },
    };
    const v = hedgeView(cfg(), s, RULES);
    expect(v.slice).toEqual({ dir: "in", index: 2, of: 2, tries: 3, maxTries: 4 });
    expect(v.holdUntil).toBeNull();
  });
});

describe("hedgeView, two_exchanges (H6e #730)", () => {
  const two = () =>
    cfg({ mode: "two_exchanges", marketA: "ETH-USD", marketB: undefined, marketOndo: "ETH-USD.P" });

  it("names each leg's exchange, carries the size per leg and the price gap", () => {
    const s: HedgeState = {
      ...initialHedgeState(),
      prices: { "ETH-USD": "2004", "ETH-USD.P": "2000" },
      gapWaiting: true,
    };
    const v = hedgeViewSchema.parse(hedgeView(two(), s, RULES));
    expect(v.mode).toBe("two_exchanges");
    expect(v.legs.map((l) => [l.market, l.venue])).toEqual([
      ["ETH-USD", "sodex"],
      ["ETH-USD.P", "ondo"],
    ]);
    expect(v.sizeUsdc).toBe("400");
    // |2004 − 2000| / 2000 = 0.2%.
    expect(v.gap).toEqual({ pct: "0.2", limitPct: "0.30", waiting: true });
    expect(v.venueDown).toBeNull();
    expect(
      hedgeView(two(), { ...s, venueDown: { venue: "ondo", cause: "rest" } }, RULES).venueDown,
    ).toEqual({ venue: "ondo", cause: "rest" });
  });

  it("gap is not available without both prices; one_exchange has no gap", () => {
    const v = hedgeView(two(), initialHedgeState(), RULES);
    expect(v.gap).toEqual({ pct: null, limitPct: "0.30", waiting: false });
    const one = hedgeView(cfg(), initialHedgeState(), RULES);
    expect(one.gap).toBeNull();
    expect(one.legs.map((l) => l.venue)).toEqual(["sodex", "sodex"]);
  });
});
