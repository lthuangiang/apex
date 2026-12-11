import { hedgeConfigSchema, ReasonCode, type HedgeConfig } from "@drift/shared";
import { describe, expect, it } from "vitest";

import type { OrderIntent, StepContext, StrategyAction, StrategyEvent } from "../core/types";
import {
  HEDGE_PRICE_FRESH_MS,
  HEDGE_VENUE_DOWN_MS,
  initialHedgeState,
  stepHedge,
  type HedgeState,
  type HedgeVenueHealth,
} from "../index";

// H6c (#728): bước chiến lược của Hedge `two_exchanges` (DEC-439). Leg A = SoDEX `BTC-USD`, leg B = Ondo Perps `BTC-USD.P`.

const S = "BTC-USD";
const O = "BTC-USD.P";
const rules = { tickSize: "0.01", stepSize: "0.001", minQuantity: "0.001", minNotional: "5" };
const healthy = (at: number): Record<"sodex" | "ondo", HedgeVenueHealth> => ({
  sodex: { restFailingSince: null, priceAt: at },
  ondo: { restFailingSince: null, priceAt: at, wsDownSince: null },
});
const baseCtx: StepContext = {
  botId: "bot-hedge-2x",
  version: 1,
  feeRate: "0",
  rules: { [S]: rules, [O]: rules },
  venueOpts: { legs: { [O]: { venueName: "Ondo Perps", nativeTakeProfit: true } } },
};

// Schema vẫn chặn two_exchanges tới H6d (#729); chiến lược nhận config đã qua schema của một sàn rồi đổi mode.
const cfg = (over: Partial<HedgeConfig> = {}): HedgeConfig => ({
  ...hedgeConfigSchema.parse({
    marketA: S,
    marketB: "ETH-USD",
    sides: "fixed",
    sizeUsdc: "400",
    sliceUsdc: "200",
    maxLossUsdc: "50",
  }),
  mode: "two_exchanges",
  marketB: undefined,
  marketOndo: O,
  ...over,
});

class Run {
  state: HedgeState;
  ctx: StepContext = baseCtx;
  constructor(readonly c: HedgeConfig = cfg()) {
    this.state = initialHedgeState(c);
  }
  step(e: StrategyEvent): StrategyAction[] {
    const r = stepHedge(this.c, this.state, e, this.ctx);
    this.state = r.state;
    return r.actions;
  }
  prices(at: number, sodex: string, ondo: string): void {
    this.step({ type: "tick", at, market: S, price: sodex });
    this.step({ type: "tick", at, market: O, price: ondo });
  }
  timer(at: number): StrategyAction[] {
    return this.step({ type: "timer", at });
  }
  fill(o: OrderIntent, at: number): StrategyAction[] {
    return this.step({
      type: "fill",
      at,
      clOrdID: o.clOrdID,
      price: o.price ?? "0",
      quantity: o.quantity,
      fee: "0",
    });
  }
}

const places = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "place" ? [x.order] : []));
const cancels = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "cancel" ? [x.clOrdID] : []));
const logs = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "log" ? [`${x.decision} | ${x.why}`] : []));
const byTag = (a: readonly StrategyAction[], part: string) => {
  const o = places(a).find((p) => p.tag.includes(part));
  if (o === undefined) throw new Error(`no order with ${part}`);
  return o;
};

describe("hedge two_exchanges round start (DEC-439)", () => {
  it("keeps leg markets per exchange", () => {
    expect(initialHedgeState(cfg()).legMarkets).toEqual({ A: S, B: O });
  });

  it("shorts the exchange with the higher price and places one slice on each exchange", () => {
    const run = new Run();
    run.prices(0, "100", "100.1");
    const a = run.timer(1);
    expect(logs(a)[0]).toBe(
      `Round 1 started | Long ${S}, short ${O}, because Ondo Perps price higher by 10 bp.`,
    );
    expect(run.state.longLeg).toBe("A");
    expect(run.state.sidesWhy).toBe("price_higher");
    const inA = byTag(a, "in1:A");
    const inB = byTag(a, "in1:B");
    expect([inA.market, inA.side, inB.market, inB.side]).toEqual([S, "buy", O, "sell"]);
  });

  it("flips sides when SoDEX is higher", () => {
    const run = new Run();
    run.prices(0, "100.2", "100");
    run.timer(1);
    expect(run.state.longLeg).toBe("B");
  });

  it("does not enter on an Ondo book 10 s old, even with fresh ticks (review #738 B1)", () => {
    const run = new Run();
    const now = 100_000;
    const book = (at: number) => ({
      bid: "99.9",
      ask: "100.1",
      bidNotional: "1",
      askNotional: "1",
      at,
    });
    const first = run.step({
      type: "timer",
      at: now,
      books: { [S]: book(now), [O]: book(now - 10_000) },
    });
    expect(places(first)).toEqual([]);
    run.prices(now + 1, "100", "100");
    expect(places(run.timer(now + 2))).toEqual([]);
    expect(run.state.phase).toBe("idle");
    const fresh = run.step({
      type: "timer",
      at: now + 3,
      books: { [S]: book(now + 3), [O]: book(now + 3) },
    });
    expect(places(fresh).length).toBeGreaterThan(0);
  });

  it("does not start while a price is older than 5 s", () => {
    const run = new Run();
    run.step({ type: "tick", at: 0, market: S, price: "100" });
    run.step({ type: "tick", at: HEDGE_PRICE_FRESH_MS + 10, market: O, price: "100" });
    expect(run.timer(HEDGE_PRICE_FRESH_MS + 20)).toEqual([]);
    expect(run.state.phase).toBe("idle");
  });
});

describe("hedge two_exchanges gap wait (Q6, review #732)", () => {
  it("logs the wait once per wait, then starts when prices are close again", () => {
    const run = new Run();
    run.prices(0, "100", "101");
    const first = run.timer(1);
    expect(logs(first)).toEqual([
      "Waiting: prices too far apart. | SoDEX and Ondo Perps are 1% apart (limit 0.30%). Usually a stale price on one exchange. The next slice waits until they are closer.",
    ]);
    run.prices(1000, "100", "101");
    expect(run.timer(1001)).toEqual([]);
    expect(run.timer(2001)).toEqual([]);
    expect(run.state.phase).toBe("idle");
    run.prices(3000, "100", "100.1");
    const go = run.timer(3001);
    expect(logs(go)[0]).toMatch(/^Round 1 started/);
    expect(run.state.gapWaiting).toBe(false);
  });

  it("holds the next slice while prices are apart and keeps the first slice's stops", () => {
    const run = new Run();
    run.prices(0, "100", "100.1");
    const a = run.timer(1);
    run.fill(byTag(a, "in1:A"), 2);
    run.prices(3, "100", "102");
    const done = run.fill(byTag(a, "in1:B"), 4);
    expect(places(done).some((o) => o.tag.includes("in2"))).toBe(false);
    expect(places(done).filter((o) => o.tag.endsWith(":sl"))).toHaveLength(2);
    expect(logs(done)).toContain(
      "Waiting: prices too far apart. | SoDEX and Ondo Perps are 2% apart (limit 0.30%). Usually a stale price on one exchange. The next slice waits until they are closer.",
    );
    expect(run.state.pendingSlice).toBe(2);
    expect(run.timer(5)).toEqual([]);
    run.prices(6, "100", "100.1");
    const next = run.timer(7);
    expect(byTag(next, "in2:A").market).toBe(S);
    expect(byTag(next, "in2:B").market).toBe(O);
    expect(run.state.pendingSlice).toBeNull();
  });
});

describe("hedge two_exchanges per exchange copy and take profit", () => {
  it("uses a native take profit on Ondo Perps and a limit take profit on SoDEX", () => {
    const run = new Run();
    run.prices(0, "100", "100.1");
    const a = run.timer(1);
    run.fill(byTag(a, "in1:A"), 2);
    const done = run.fill(byTag(a, "in1:B"), 3);
    const tps = places(done).filter((o) => /:tps?$/.test(o.tag));
    expect(tps.map((o) => [o.market, o.stop?.kind ?? "limit"])).toEqual([
      [S, "limit"],
      [O, "tp"],
    ]);
  });

  it("names the exchange of the market in a minimum order pause", () => {
    const run = new Run();
    run.ctx = { ...baseCtx, rules: { [S]: rules, [O]: { ...rules, minNotional: "1000" } } };
    run.prices(0, "100", "100.1");
    expect(logs(run.timer(1)).at(-1)).toBe(
      `Paused | Slice size is below the Ondo Perps minimum order for ${O}.`,
    );
  });
});

describe("hedge two_exchanges venue down (Q4 / Q5, review #732)", () => {
  const entering = (): { run: Run; a: StrategyAction[] } => {
    const run = new Run();
    run.ctx = { ...baseCtx, venueHealth: { health: healthy(0), watchSince: 0 } };
    run.prices(0, "100", "100.1");
    const a = run.timer(1);
    return { run, a };
  };

  it("cancels the open slice orders, keeps stops, flags and pauses; never closes a leg", () => {
    const { run, a } = entering();
    // Phần 1 khớp ở SoDEX, Ondo chưa: rồi Ondo không trả lời REST 30 s.
    const sFill = run.fill(byTag(a, "in1:A"), 2);
    expect(sFill).toEqual([]);
    const now = 40_000;
    run.ctx = {
      ...baseCtx,
      venueHealth: {
        health: {
          sodex: { restFailingSince: null, priceAt: now },
          ondo: { restFailingSince: now - HEDGE_VENUE_DOWN_MS, priceAt: now, wsDownSince: null },
        },
        watchSince: 0,
      },
    };
    const r = run.timer(now);
    expect(cancels(r)).toEqual([byTag(a, "in1:B").clOrdID]);
    expect(places(r)).toEqual([]);
    expect(r.filter((x) => x.type === "stop")).toEqual([]);
    expect(r.slice(-2)).toEqual([
      { type: "flag", needsAttention: true },
      { type: "pause", reason: ReasonCode.hedgeVenueDown },
    ]);
    expect(logs(r)).toEqual([
      "Paused: one exchange is not responding. | Ondo Perps didn't answer for 30 s. No new slices. Open legs keep their stop loss and take profit on each exchange. The bot resumes when you press Resume.",
    ]);
    expect(run.state.phase).toBe("halted");
    // Màn E nêu tên sàn (H6e #730).
    expect(run.state.venueDown).toEqual({ venue: "ondo", cause: "rest" });
    // Đã pause: timer sau không pause lại.
    expect(run.timer(now + 1000).filter((x) => x.type === "pause")).toEqual([]);
  });

  it("does not pause while the Ondo live order connection is back within 30 s", () => {
    const { run } = entering();
    run.ctx = {
      ...baseCtx,
      venueHealth: {
        health: {
          ...healthy(20_000),
          ondo: { restFailingSince: null, priceAt: 20_000, wsDownSince: 20_000 - 29_000 },
        },
        watchSince: 0,
      },
    };
    expect(run.timer(20_000).filter((x) => x.type === "pause")).toEqual([]);
    run.ctx = {
      ...baseCtx,
      venueHealth: {
        health: {
          ...healthy(21_000),
          ondo: { restFailingSince: null, priceAt: 21_000, wsDownSince: 21_000 - 30_000 },
        },
        watchSince: 0,
      },
    };
    const r = run.timer(21_000);
    expect(r.at(-1)).toEqual({ type: "pause", reason: ReasonCode.hedgeVenueDown });
  });

  it("resumes flat into idle after a venue down pause", () => {
    const run = new Run();
    run.prices(0, "100", "100.1");
    // SoDEX chưa có giá nào sau 30 s theo dõi.
    run.ctx = {
      ...baseCtx,
      venueHealth: {
        health: { ...healthy(0), sodex: { restFailingSince: null, priceAt: null } },
        watchSince: -HEDGE_VENUE_DOWN_MS,
      },
    };
    const r = run.timer(1);
    expect(r.at(-1)).toEqual({ type: "pause", reason: ReasonCode.hedgeVenueDown });
    run.step({ type: "resumed", at: 2, prices: {} });
    expect(run.state.phase).toBe("idle");
  });
});

describe("hedge two_exchanges early close (DEC-441)", () => {
  /** Vào đủ 2 phần (long SoDEX từ 100, short Ondo từ 100.1), trả về lúc bắt đầu giữ. */
  const holding = (target: string): { run: Run; h: number } => {
    const run = new Run(cfg({ earlyCloseUsdc: target }));
    run.ctx = {
      ...baseCtx,
      takerFeeRate: "0.0005",
      rules: { [S]: rules, [O]: { ...rules, takerFee: "0.0004" } },
    };
    run.prices(0, "100", "100.1");
    const a1 = run.timer(1);
    run.fill(byTag(a1, "in1:A"), 2);
    const s2 = run.fill(byTag(a1, "in1:B"), 3);
    run.prices(4, "100", "100.1");
    const a2 = [...s2, ...run.timer(4)];
    run.fill(byTag(a2, "in2:A"), 5);
    run.fill(byTag(a2, "in2:B"), 6);
    expect(run.state.phase).toBe("holding");
    return { run, h: run.state.holdStartedAt ?? 0 };
  };

  it("estimates the SoDEX close with taker + builder fee and the Ondo close with Ondo's taker fee only", () => {
    const probe = holding("1000").run.state.ledgers;
    const qA = Number(probe.A.position);
    const qB = Math.abs(Number(probe.B.position));
    // SoDEX 101 (long +1 mỗi đơn vị), Ondo đứng yên ở 100.1.
    const pnl = qA * (101 - Number(probe.A.avgCost)) - qB * (100.1 - Number(probe.B.avgCost));
    const fee = qA * 101 * 0.0005 + qB * 100.1 * 0.0004;
    const net = (pnl - fee).toFixed(6);
    // Nếu leg Ondo bị tính builder fee như leg SoDEX (0.0005) thì net thấp hơn mức này và không đóng.
    const at = (target: string) => {
      const { run, h } = holding(target);
      run.prices(h + 60_000, "101", "100.1");
      return run.state.phase;
    };
    expect(at(net)).toBe("unwinding");
    expect(at((Number(net) + 0.000001).toFixed(6))).toBe("holding");
  });
});
