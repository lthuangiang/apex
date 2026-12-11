import { hedgeConfigSchema, ReasonCode, type HedgeConfig } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { backtest, BacktestNotSupportedError } from "../backtest";
import type { OrderIntent, StepContext, StrategyAction, StrategyEvent } from "../core/types";
import {
  applyHedgeVersion,
  chooseHedgeSides,
  HEDGE_CANCEL_RETRY_MS,
  HEDGE_CANCEL_TRIES,
  HEDGE_EARLY_MIN_HOLD_MS,
  hedgeAmount,
  hedgeCloseFeeEstimate,
  hedgeEarlyClose,
  hedgeHoldMs,
  hedgeLegsMismatch,
  hedgeLiquidationPrice,
  hedgeLiquidationRoomPct,
  initialHedgeState,
  stepHedge,
  type HedgeEarlyLeg,
  type HedgeState,
} from "../hedge";
import { HEDGE_PRICE_FRESH_MS } from "../hedge/two-exchanges";
import { STRATEGIES } from "../registry";

const rules = { tickSize: "0.01", stepSize: "0.001", minQuantity: "0.001", minNotional: "5" };
const ctx: StepContext = {
  botId: "bot-hedge",
  version: 1,
  feeRate: "0",
  rules: { "BTC-USD": rules, "ETH-USD": rules },
};

const cfg = (over: Partial<Record<string, unknown>> = {}): HedgeConfig =>
  hedgeConfigSchema.parse({
    marketA: "BTC-USD",
    marketB: "ETH-USD",
    sides: "fixed",
    sizeUsdc: "400",
    sliceUsdc: "200",
    maxLossUsdc: "50",
    ...over,
  });

/** Chạy một chuỗi sự kiện, gom mọi hành động. */
class Run {
  state: HedgeState;
  actions: StrategyAction[] = [];
  constructor(
    readonly c: HedgeConfig,
    state: HedgeState = initialHedgeState(),
    readonly context: StepContext = ctx,
  ) {
    this.state = state;
  }
  step(e: StrategyEvent): StrategyAction[] {
    const r = stepHedge(this.c, this.state, e, this.context);
    this.state = r.state;
    this.actions.push(...r.actions);
    return r.actions;
  }
  prices(at: number, btc: string, eth: string): void {
    this.step({ type: "tick", at, market: "BTC-USD", price: btc });
    this.step({ type: "tick", at, market: "ETH-USD", price: eth });
  }
  timer(at: number): StrategyAction[] {
    return this.step({ type: "timer", at });
  }
  fill(o: OrderIntent, at: number, qty = o.quantity, price = o.price ?? "0"): StrategyAction[] {
    return this.step({ type: "fill", at, clOrdID: o.clOrdID, price, quantity: qty, fee: "0" });
  }
  done(id: string, at: number): StrategyAction[] {
    return this.step({ type: "orderDone", at, clOrdID: id });
  }
  /** Xác nhận kết thúc mọi lệnh đã gửi huỷ (như sàn báo huỷ xong). */
  settle(at: number): StrategyAction[] {
    const ids = Object.entries(this.state.orders)
      .filter(([, o]) => !o.ended && o.cancelAt !== null)
      .map(([id]) => id);
    const out: StrategyAction[] = [];
    for (const id of ids) out.push(...this.done(id, at));
    return out;
  }
}

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("missing value");
  return v;
}

const places = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "place" ? [x.order] : []));
const cancels = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "cancel" ? [x.clOrdID] : []));
const logs = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "log" ? [`${x.decision} | ${x.why}`] : []));
/** Tag không kèm bộ đếm lệnh `:n<seq>` (bộ đếm kiểm riêng). */
const bare = (t: string) => t.replace(/:n\d+$/, "");
const byTag = (a: readonly StrategyAction[], part: string) => {
  const o = places(a).find((p) => p.tag.includes(part));
  if (o === undefined) throw new Error(`no order with ${part}`);
  return o;
};

/** Vòng 1 vào đủ 2 phần (BTC 100, ETH 50; Long A / Short B). */
function entered(c = cfg(), at = 0): { run: Run; sl: OrderIntent[]; tp: OrderIntent[] } {
  const run = new Run(c);
  run.prices(at, "100", "50");
  const a1 = run.timer(at + 1);
  run.fill(byTag(a1, "in1:A"), at + 2);
  const s2 = run.fill(byTag(a1, "in1:B"), at + 3);
  run.fill(byTag(s2, "in2:A"), at + 4);
  run.fill(byTag(s2, "in2:B"), at + 5);
  // TP của phần 1 được huỷ trước; TP mới cho cả vị thế đặt khi huỷ đã được xác nhận.
  run.settle(at + 6);
  const all = run.actions;
  return {
    run,
    sl: places(all).filter((o) => o.tag.endsWith(":sl")),
    tp: places(all).filter((o) => o.tag.endsWith(":tp")),
  };
}

describe("hedge sides", () => {
  it("fixed is always long A", () => {
    for (const round of [1, 2, 3])
      expect(
        chooseHedgeSides({ sides: "fixed", botId: "b", round, fundingA: "1", fundingB: "0" }),
      ).toEqual({ long: "A", why: "fixed" });
  });

  it("random is seeded by bot and round, and takes both sides over rounds", () => {
    const pick = (round: number) =>
      chooseHedgeSides({
        sides: "random",
        botId: "b",
        round,
        fundingA: undefined,
        fundingB: undefined,
      });
    expect(pick(4)).toEqual(pick(4));
    const longs = new Set(Array.from({ length: 20 }, (_, i) => pick(i + 1).long));
    expect(longs).toEqual(new Set(["A", "B"]));
    expect(pick(1).why).toBe("random");
  });

  it("funding longs the lower funding market", () => {
    expect(
      chooseHedgeSides({
        sides: "funding",
        botId: "b",
        round: 1,
        fundingA: "-0.0009",
        fundingB: "0.0013",
      }),
    ).toEqual({ long: "A", why: "funding_lower" });
    expect(
      chooseHedgeSides({
        sides: "funding",
        botId: "b",
        round: 1,
        fundingA: "0.002",
        fundingB: "0.0005",
      }),
    ).toEqual({ long: "B", why: "funding_lower" });
  });

  it("funding within 0.001% or missing picks at random", () => {
    expect(
      chooseHedgeSides({
        sides: "funding",
        botId: "b",
        round: 1,
        fundingA: "0.0010",
        fundingB: "0.0005",
      }).why,
    ).toBe("funding_tie");
    expect(
      chooseHedgeSides({
        sides: "funding",
        botId: "b",
        round: 1,
        fundingA: "0.0020",
        fundingB: "0.0010",
      }).why,
    ).toBe("funding_lower");
    expect(
      chooseHedgeSides({
        sides: "funding",
        botId: "b",
        round: 1,
        fundingA: undefined,
        fundingB: "0",
      }).why,
    ).toBe("funding_missing");
  });

  it("holds a seeded random time inside the range", () => {
    const ms = Array.from({ length: 50 }, (_, i) =>
      hedgeHoldMs({ botId: "b", round: i, holdMinMin: 5, holdMaxMin: 30 }),
    );
    for (const m of ms) {
      expect(m).toBeGreaterThanOrEqual(5 * 60_000);
      expect(m).toBeLessThanOrEqual(30 * 60_000);
    }
    expect(new Set(ms).size).toBeGreaterThan(10);
    expect(hedgeHoldMs({ botId: "b", round: 3, holdMinMin: 7, holdMaxMin: 7 })).toBe(7 * 60_000);
  });
});

describe("hedge guards", () => {
  it("estimates the isolated liquidation price with the fallback MMR", () => {
    // 5×, MMR 5%: (0.2 − 0.05) / 0.95 = 15.79% below a long entry.
    expect(
      hedgeLiquidationPrice({ side: "long", entry: "100", qty: "2", leverage: 5, rules })
        ?.toDecimalPlaces(2)
        .toString(),
    ).toBe("84.21");
    expect(
      hedgeLiquidationPrice({ side: "short", entry: "100", qty: "2", leverage: 5, rules })
        ?.toDecimalPlaces(2)
        .toString(),
    ).toBe("114.29");
    expect(
      hedgeLiquidationPrice({ side: "long", entry: "100", qty: "2", leverage: 50, rules }),
    ).toBeNull();
  });

  it("uses the market margin tiers when given", () => {
    const tiers = [
      {
        maxNotionalValue: "1000000",
        maintenanceMarginRate: "0.0125",
        maxLeverage: 50,
        maintenanceDeduction: "0",
      },
    ];
    const liq = hedgeLiquidationPrice({
      side: "long",
      entry: "100",
      qty: "2",
      leverage: 5,
      rules: { ...rules, marginTiers: tiers },
    });
    expect(liq?.toDecimalPlaces(2).toString()).toBe("81.01");
  });

  it("measures room to liquidation as a share of the room at entry", () => {
    const room = (price: string) =>
      hedgeLiquidationRoomPct({ side: "long", entry: "100", qty: "2", leverage: 5, rules, price })
        ?.toDecimalPlaces(1)
        .toString();
    expect(room("100")).toBe("100");
    expect(room("90")).toBe("36.7");
    expect(room("80")).toBe("0");
  });

  it("flags legs that don't match", () => {
    const base = { sliceUsdc: "200", allowanceUsdc: "0", minNotional: "5" };
    const legs = (a: string, b: string) => ({
      a: { size: a, entryPrice: "100" },
      b: { size: b, entryPrice: "50" },
    });
    expect(hedgeLegsMismatch({ ...legs("4", "-8"), expectALong: true, ...base })).toBe(false);
    // 10% of a slice is allowed for lot rounding.
    expect(hedgeLegsMismatch({ ...legs("4", "-8.3"), expectALong: true, ...base })).toBe(false);
    expect(hedgeLegsMismatch({ ...legs("4", "-6"), expectALong: true, ...base })).toBe(true);
    // A slice in flight is allowed.
    expect(
      hedgeLegsMismatch({ ...legs("4", "-6"), expectALong: true, ...base, allowanceUsdc: "200" }),
    ).toBe(false);
    expect(hedgeLegsMismatch({ ...legs("4", "8"), expectALong: true, ...base })).toBe(true);
    expect(hedgeLegsMismatch({ ...legs("-4", "8"), expectALong: true, ...base })).toBe(true);
    expect(hedgeLegsMismatch({ ...legs("0", "0"), expectALong: null, ...base })).toBe(false);
    expect(hedgeLegsMismatch({ ...legs("2", "-4"), expectALong: null, ...base })).toBe(true);
  });
});

describe("hedge round", () => {
  it("enters in slices with passive limits and deterministic ids", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(1);
    expect(logs(a)[0]).toBe("Round 1 started | Long BTC-USD, short ETH-USD, because fixed sides.");
    const p = places(a);
    expect(
      p.map(
        (o) =>
          `${bare(o.tag)} ${o.side} ${o.type} ${o.price ?? ""} ${o.quantity} ${String(o.reduceOnly)}`,
      ),
    ).toEqual(["hg:1:in1:A:t1 buy limit 100 2 false", "hg:1:in1:B:t1 sell limit 50 4 false"]);
    const again = new Run(cfg());
    again.prices(0, "100", "50");
    expect(places(again.timer(1)).map((o) => o.clOrdID)).toEqual(p.map((o) => o.clOrdID));
    expect(run.state.phase).toBe("entering");
    expect(run.state.slicesPlanned).toBe(2);
  });

  it("prices limits from the book when it has one", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    run.step({ type: "book", at: 0, market: "BTC-USD", bid: "99.5", ask: "100.5" });
    run.step({ type: "book", at: 0, market: "ETH-USD", bid: "49.9", ask: "50.1" });
    const p = places(run.timer(1));
    expect(p.map((o) => o.price)).toEqual(["99.5", "50.1"]);
  });

  it("does not start without prices, rules or while a version waits", () => {
    const run = new Run(cfg());
    run.step({ type: "tick", at: 0, market: "BTC-USD", price: "100" });
    expect(run.timer(1)).toEqual([]);
    const pending = new Run(cfg(), initialHedgeState(), { ...ctx, versionPending: 2 });
    pending.prices(0, "100", "50");
    expect(pending.timer(1)).toEqual([]);
    const noRules = new Run(cfg(), initialHedgeState(), { ...ctx, rules: { "BTC-USD": rules } });
    noRules.prices(0, "100", "50");
    expect(noRules.timer(1)).toEqual([]);
  });

  it("starts the next slice only when both legs of the last one filled, then sets SL and TP", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(1);
    expect(run.fill(byTag(a, "in1:A"), 2)).toEqual([]);
    const s2 = run.fill(byTag(a, "in1:B"), 3);
    expect(logs(s2)[0]).toBe("Slice 1: both legs filled | 200 on BTC-USD, 200 on ETH-USD.");
    const sl = places(s2).filter((o) => o.tag.endsWith(":sl"));
    const tp = places(s2).filter((o) => o.tag.endsWith(":tp"));
    expect(
      sl.map((o) => `${o.market} ${o.side} ${o.stop?.price ?? ""} ${String(o.reduceOnly)}`),
    ).toEqual(["BTC-USD sell 97 true", "ETH-USD buy 51.5 true"]);
    expect(tp.map((o) => `${o.market} ${o.side} ${o.type} ${o.price ?? ""} ${o.quantity}`)).toEqual(
      ["BTC-USD sell limit 103 2", "ETH-USD buy limit 48.5 4"],
    );
    expect(
      places(s2)
        .filter((o) => o.tag.includes("in2"))
        .map((o) => o.quantity),
    ).toEqual(["2", "4"]);
  });

  it("moves the stop and resizes the take profit to the whole position after each slice", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(1);
    run.fill(byTag(a, "in1:A"), 2);
    const s2 = run.fill(byTag(a, "in1:B"), 3);
    const oldTp = places(s2)
      .filter((o) => o.tag.endsWith(":tp"))
      .map((o) => o.clOrdID);
    run.fill(byTag(s2, "in2:A"), 4, "2", "102");
    const last = run.fill(byTag(s2, "in2:B"), 5, "4", "50");
    // BTC average 101 → stop 97.97 (moved), take profit 104.03 for 4.
    expect(last.filter((x) => x.type === "modifyStop")).toEqual([
      {
        type: "modifyStop",
        clOrdID: places(s2).find((o) => o.tag.endsWith("A:p1:sl"))?.clOrdID,
        stopPrice: "97.97",
      },
    ]);
    expect(cancels(last)).toEqual(oldTp);
    // Không đặt TP mới khi TP cũ chưa huỷ xong (không bao giờ hai TP cùng lúc).
    expect(places(last).filter((o) => o.tag.endsWith(":tp"))).toEqual([]);
    const fresh = run.settle(6);
    expect(
      places(fresh)
        .filter((o) => o.tag.endsWith(":tp"))
        .map((o) => `${o.price ?? ""} ${o.quantity}`),
    ).toEqual(["104.03 4", "48.5 8"]);
    expect(run.state.phase).toBe("holding");
    expect(logs(last).at(-1)).toMatch(
      /^Round 1: holding \| All 2 slices filled\. Holding for \d+ min\.$/,
    );
  });

  it("holds, then closes in reduce-only slices and starts the next round once every order ended", () => {
    const { run } = entered();
    const until = run.state.holdUntil ?? 0;
    expect(places(run.timer(until - 1))).toEqual([]);
    const tps = [run.state.prot.A.tpId, run.state.prot.B.tpId];
    const exit = run.timer(until);
    expect(logs(exit)[0]).toMatch(/^Round 1: closing in slices \| Held \d+ min\.$/);
    expect(cancels(exit)).toEqual(tps);
    const out1 = places(exit);
    expect(
      out1.map(
        (o) => `${bare(o.tag)} ${o.side} ${o.price ?? ""} ${o.quantity} ${String(o.reduceOnly)}`,
      ),
    ).toEqual(["hg:1:out1:A:t1 sell 100 2 true", "hg:1:out1:B:t1 buy 50 4 true"]);
    run.fill(must(out1[0]), until + 1);
    const out2 = run.fill(must(out1[1]), until + 2);
    run.fill(byTag(out2, "out2:A"), until + 3);
    const end = run.fill(byTag(out2, "out2:B"), until + 4);
    expect(logs(end).at(-1)).toMatch(
      /^Round 1 closed after \d+ min hold \| Volume 1,600, fees 0, net 0\.$/,
    );
    const sls = cancels(end);
    expect(sls).toHaveLength(2);
    expect(run.state.rounds[0]).toMatchObject({
      round: 1,
      long: "BTC-USD",
      short: "ETH-USD",
      why: "fixed",
      volume: "1600",
    });
    // Stop cũ chưa xác nhận huỷ: chưa vào vòng mới.
    expect(places(run.timer(until + 5))).toEqual([]);
    run.settle(until + 6);
    expect(logs(run.timer(until + 7))[0]).toMatch(/^Round 2 started/);
  });
});

describe("hedge fill retries", () => {
  it("cancels after the wait, then retries only the unfilled leg with a new id", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    const A = byTag(a, "in1:A");
    const B = byTag(a, "in1:B");
    run.fill(A, 1);
    expect(run.timer(9_999)).toEqual([]);
    expect(cancels(run.timer(10_000))).toEqual([B.clOrdID]);
    const t2 = run.done(B.clOrdID, 10_500);
    expect(logs(t2)).toEqual([
      "Slice 1: try 2 of 3 | BTC-USD long 200 filled. ETH-USD short not filled yet.",
    ]);
    const p = places(t2);
    expect(p.map((o) => bare(o.tag))).toEqual(["hg:1:in1:B:t2"]);
    expect(p[0]?.clOrdID).not.toBe(B.clOrdID);
  });

  it("re-sends only the rest of a partly filled leg", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    run.fill(byTag(a, "in1:B"), 2, "1.5", "50");
    run.timer(10_000);
    const t2 = run.done(byTag(a, "in1:B").clOrdID, 10_001);
    expect(places(t2).map((o) => `${bare(o.tag)} ${o.quantity}`)).toEqual(["hg:1:in1:B:t2 2.5"]);
  });

  it("closes the filled leg when the other never fills, then ends the round", () => {
    const run = new Run(cfg({ fillRetries: 2 }));
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    run.timer(10_000);
    const t2 = run.done(byTag(a, "in1:B").clOrdID, 10_001);
    run.timer(20_001);
    const ex = run.done(byTag(t2, "in1:B:t2").clOrdID, 20_002);
    expect(logs(ex)).toEqual([
      "Slice 1 not filled on both legs after 2 tries | Cancelled open orders on both legs and closed the filled 200 on BTC-USD.",
    ]);
    const trim = byTag(ex, "trim:A");
    expect(
      `${trim.side} ${trim.type} ${trim.timeInForce} ${trim.quantity} ${String(trim.reduceOnly)}`,
    ).toBe("sell market IOC 2 true");
    const end = run.fill(trim, 20_003, "2", "100");
    expect(logs(end)[0]).toMatch(/^Round 1 closed/);
    expect(run.state.phase).toBe("idle");
  });

  it("trims the bigger leg so both legs match when both filled in part", () => {
    const run = new Run(cfg({ fillRetries: 1 }));
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    run.fill(byTag(a, "in1:B"), 2, "2", "50");
    run.timer(10_000);
    const ex = run.done(byTag(a, "in1:B").clOrdID, 10_001);
    expect(byTag(ex, "trim:A").quantity).toBe("1");
    const held = run.fill(byTag(ex, "trim:A"), 10_002, "1", "100");
    // Còn 100 mỗi leg: đặt SL / TP rồi giữ.
    expect(
      places(held)
        .filter((o) => o.tag.endsWith(":sl"))
        .map((o) => o.quantity),
    ).toEqual(["1", "2"]);
    expect(run.state.phase).toBe("holding");
  });

  it("holds what filled when both legs matched but the slice did not complete", () => {
    const run = new Run(cfg({ fillRetries: 1 }));
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1, "1", "100");
    run.fill(byTag(a, "in1:B"), 2, "2", "50");
    run.timer(10_000);
    run.done(byTag(a, "in1:A").clOrdID, 10_001);
    const ex = run.done(byTag(a, "in1:B").clOrdID, 10_002);
    expect(logs(ex)[0]).toBe(
      "Slice 1 not filled on both legs after 1 tries | Cancelled open orders on both legs. Both legs are the same size.",
    );
    expect(run.state.phase).toBe("holding");
  });

  it("closes both legs at market when a closing slice runs out of tries", () => {
    const { run } = entered(cfg({ fillRetries: 1 }));
    const until = run.state.holdUntil ?? 0;
    const exit = run.timer(until);
    run.timer(until + 10_000);
    const ids = places(exit).map((o) => o.clOrdID);
    run.done(must(ids[0]), until + 10_001);
    const u = run.done(must(ids[1]), until + 10_002);
    expect(logs(u)[0]).toBe(
      "Closing slice 1 not filled after 1 tries | Closing both legs at market.",
    );
    expect(places(u).map((o) => `${bare(o.tag)} ${o.type} ${o.quantity}`)).toEqual([
      "hg:1:close:A:0 market 4",
      "hg:1:close:B:0 market 8",
    ]);
    expect(run.state.phase).toBe("unwinding");
  });

  it("counts a rejected slice order as a try that did not fill", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    const r = run.step({
      type: "orderReject",
      at: 2,
      clOrdID: byTag(a, "in1:B").clOrdID,
      code: "X",
    });
    expect(logs(r)[0]).toBe("Order refused | SoDEX refused the order on ETH-USD (X).");
    expect(places(r).map((o) => bare(o.tag))).toEqual(["hg:1:in1:B:t2"]);
  });
});

describe("hedge exits and guards", () => {
  it("closes the other leg right away when a stop loss fills", () => {
    const { run, sl } = entered();
    const stopA = must(sl[0]);
    const u = run.fill(stopA, 100, "4", "97");
    expect(logs(u)[0]).toBe(
      "Round 1: stop loss filled on BTC-USD long | Closed the ETH-USD short right away.",
    );
    expect(places(u).map((o) => `${bare(o.tag)} ${o.side} ${o.type} ${o.quantity}`)).toEqual([
      "hg:1:close:B:0 buy market 8",
    ]);
    // Huỷ TP của cả 2 leg và SL của leg kia.
    expect(cancels(u)).toHaveLength(3);
    const closeB = byTag(u, "close:B");
    run.fill(closeB, 101, "8", "50");
    run.settle(102);
    expect(run.state.phase).toBe("idle");
    expect(run.state.rounds[0]?.ended).toBe("stop loss on BTC-USD");
  });

  it("closes the rest of a leg too when its take profit fills only in part", () => {
    const { run, tp } = entered();
    const tpB = must(tp.at(-1));
    const u = run.fill(tpB, 100, "3", "48.5");
    expect(logs(u)[0]).toBe(
      "Round 1: take profit filled on ETH-USD short | Closed the BTC-USD long right away.",
    );
    expect(places(u).map((o) => `${bare(o.tag)} ${o.quantity}`)).toEqual([
      "hg:1:close:A:0 4",
      "hg:1:close:B:0 5",
    ]);
  });

  it("closes both legs and pauses when a leg gets near liquidation", () => {
    const { run } = entered();
    const u = run.step({ type: "tick", at: 100, market: "BTC-USD", price: "90" });
    expect(logs(u)[0]).toBe(
      "Closed both legs: low margin. | The BTC-USD long got within 40% of its liquidation price. The bot closed both legs. Add funds on SoDEX yourself if you want to run again.",
    );
    expect(places(u).map((o) => bare(o.tag))).toEqual(["hg:1:close:A:0", "hg:1:close:B:0"]);
    run.fill(byTag(u, "close:A"), 101, "4", "90");
    const last = run.fill(byTag(u, "close:B"), 102, "8", "50");
    expect(last).toEqual([]);
    const tail = run.settle(103);
    expect(tail.at(-1)).toEqual({ type: "pause", reason: ReasonCode.insufficientBalance });
    expect(run.state.phase).toBe("halted");
  });

  it("re-closes what is left and pauses after three failed closes", () => {
    const { run } = entered();
    const u = run.step({ type: "tick", at: 100, market: "BTC-USD", price: "90" });
    run.settle(101);
    let a = u;
    for (let i = 0; i < 3; i += 1) {
      const ids = places(a).map((o) => o.clOrdID);
      let r: StrategyAction[] = [];
      for (const id of ids) r = run.done(id, 200 + i);
      a = r;
    }
    expect(logs(a)).toEqual(["Paused | Could not close both legs after 3 tries."]);
    expect(a.at(-1)).toEqual({ type: "pause", reason: ReasonCode.orderRejected });
  });

  it("stops at max loss and leaves the closing to the engine", () => {
    const { run } = entered(cfg({ maxLossUsdc: "10" }));
    const u = run.step({ type: "tick", at: 100, market: "BTC-USD", price: "97.4" });
    expect(logs(u)[0]).toBe(
      "Max loss reached | Net −10.40 USDC reached the max loss of 10 USDC. Closing both legs and stopping.",
    );
    expect(u.at(-1)).toEqual({ type: "stop", reason: ReasonCode.stopLoss, close: true });
    expect(cancels(u).length).toBeGreaterThan(0);
    expect(run.state.phase).toBe("stopped");
    expect(run.timer(200)).toEqual([]);
  });

  it("counts funding paid into the loss", () => {
    const { run } = entered(cfg({ maxLossUsdc: "10" }));
    const u = run.step({ type: "fundingPaid", at: 100, market: "ETH-USD", amount: "10" });
    expect(u.at(-1)).toEqual({ type: "stop", reason: ReasonCode.stopLoss, close: true });
  });

  it("stops after the round that reaches the target volume", () => {
    const { run } = entered(cfg({ targetVolumeUsdc: "1000" }));
    const until = run.state.holdUntil ?? 0;
    const exit = run.timer(until);
    const o = places(exit);
    run.fill(must(o[0]), until + 1);
    const o2 = run.fill(must(o[1]), until + 2);
    run.fill(byTag(o2, "out2:A"), until + 3);
    const end = run.fill(byTag(o2, "out2:B"), until + 4);
    expect(logs(end).at(-1)).toBe(
      "Target volume reached | Volume 1,600 reached the target of 1,000 USDC.",
    );
    expect(end.at(-1)).toEqual({ type: "stop", reason: ReasonCode.maxCycles, close: true });
  });
});

describe("hedge leg mismatch", () => {
  const sync = (run: Run, at: number, a: string, b: string) => {
    run.step({
      type: "positionSync",
      at,
      market: "BTC-USD",
      size: a,
      entryPrice: "100",
      readAt: at,
    });
    return run.step({
      type: "positionSync",
      at,
      market: "ETH-USD",
      size: b,
      entryPrice: "50",
      readAt: at,
    });
  };

  it("does nothing while the real legs match", () => {
    const { run } = entered();
    expect(sync(run, 100, "4", "-8")).toEqual([]);
    expect(sync(run, 200, "4", "-8")).toEqual([]);
  });

  it("pauses after two reads that don't match, keeping stop loss and take profit", () => {
    const { run } = entered();
    expect(sync(run, 100, "4", "-6")).toEqual([]);
    const p = sync(run, 200, "4", "-6");
    expect(logs(p)).toEqual([
      "Paused: legs don’t match. | SoDEX shows BTC-USD 400 long, ETH-USD 300 short. The bot stopped new slices and needs you to check. Withdraw or transfer: never.",
    ]);
    expect(p.at(-1)).toEqual({ type: "pause", reason: ReasonCode.hedgeLegsMismatch });
    expect(cancels(p)).toEqual([]);
  });

  it("allows one slice of difference while a slice is in flight", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    expect(sync(run, 2, "2", "0")).toEqual([]);
    expect(sync(run, 3, "2", "0")).toEqual([]);
  });

  it("resets the count after a matching read and skips reads far apart", () => {
    const { run } = entered();
    sync(run, 100, "4", "-6");
    sync(run, 200, "4", "-8");
    expect(sync(run, 300, "4", "-6")).toEqual([]);
    run.step({
      type: "positionSync",
      at: 400,
      market: "BTC-USD",
      size: "4",
      entryPrice: "100",
      readAt: 400,
    });
    expect(
      run.step({
        type: "positionSync",
        at: 500,
        market: "ETH-USD",
        size: "-6",
        entryPrice: "50",
        readAt: 40_500,
      }),
    ).toEqual([]);
  });

  it("closes the other leg if a stop fills while paused, and stays paused", () => {
    const { run, sl } = entered();
    sync(run, 100, "4", "-6");
    sync(run, 200, "4", "-6");
    const u = run.fill(must(sl[1]), 300, "8", "51.5");
    expect(places(u).map((o) => bare(o.tag))).toEqual(["hg:1:close:A:0"]);
    run.fill(byTag(u, "close:A"), 301, "4", "100");
    const tail = run.settle(302);
    expect(tail.at(-1)).toEqual({ type: "flag", needsAttention: true });
    expect(run.state.phase).toBe("halted");
  });
});

describe("hedge rejects, resume, versions", () => {
  it("closes what entered and pauses when margin runs out", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    const r = run.step({
      type: "orderReject",
      at: 2,
      clOrdID: byTag(a, "in1:B").clOrdID,
      code: "INSUFFICIENT_MARGIN",
      insufficientMargin: true,
    });
    expect(logs(r)[0]).toBe(
      "Order refused: not enough margin | SoDEX refused the order on ETH-USD (INSUFFICIENT_MARGIN).",
    );
    expect(places(r).map((o) => bare(o.tag))).toEqual(["hg:1:close:A:0"]);
    const end = run.fill(byTag(r, "close:A"), 3, "2", "100");
    expect(end.at(-1)).toEqual({ type: "pause", reason: ReasonCode.insufficientBalance });
  });

  it("closes both legs and pauses when a stop loss is refused", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    const s2 = run.fill(byTag(a, "in1:B"), 2);
    const sl = must(places(s2).find((o) => o.tag.endsWith("A:p1:sl")));
    const r = run.step({
      type: "orderReject",
      at: 3,
      clOrdID: sl.clOrdID,
      code: "BAD_STOP",
      sodex: true,
    });
    expect(logs(r)[0]).toBe(
      "Stop loss on BTC-USD not set | SoDEX refused the stop loss on BTC-USD (BAD_STOP).",
    );
    expect(run.state.phase).toBe("unwinding");
    expect(run.state.after).toEqual({ type: "pause", reason: ReasonCode.orderRejected });
  });

  it("keeps going when only a take profit is refused", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    const s2 = run.fill(byTag(a, "in1:B"), 2);
    const tp = must(places(s2).find((o) => o.tag.endsWith("A:p2:tp")));
    const r = run.step({ type: "orderReject", at: 3, clOrdID: tp.clOrdID, code: "X" });
    expect(logs(r)).toEqual([
      "Take profit on BTC-USD not set | SoDEX refused the take profit on BTC-USD (X).",
    ]);
    expect(run.state.phase).toBe("entering");
    expect(run.state.prot.A.tpId).toBeNull();
  });

  it("resumes with open legs: new stop loss and take profit, then holds", () => {
    const { run } = entered();
    sync2(run);
    expect(run.state.phase).toBe("halted");
    const r = run.step({
      type: "resumed",
      at: 1_000,
      prices: { "BTC-USD": "100", "ETH-USD": "50" },
    });
    // Huỷ SL / TP cũ trước; chưa đặt bản mới khi huỷ chưa được xác nhận.
    expect(cancels(r).length).toBeGreaterThanOrEqual(4);
    expect(places(r).filter((o) => o.tag.endsWith(":sl") || o.tag.endsWith(":tp"))).toEqual([]);
    expect(run.state.phase).toBe("holding");
    const fresh = run.settle(1_001);
    expect(
      places(fresh)
        .filter((o) => o.tag.endsWith(":sl"))
        .map((o) => o.market),
    ).toEqual(["BTC-USD", "ETH-USD"]);
    expect(
      places(fresh)
        .filter((o) => o.tag.endsWith(":tp"))
        .map((o) => o.quantity),
    ).toEqual(["4", "8"]);
  });

  it("resumes flat into idle", () => {
    const big = { ...rules, minNotional: "1000" };
    const run = new Run(cfg(), initialHedgeState(), {
      ...ctx,
      rules: { "BTC-USD": big, "ETH-USD": big },
    });
    run.prices(0, "100", "50");
    const r = run.timer(1);
    expect(logs(r).at(-1)).toBe(
      "Paused | Slice size is below the SoDEX minimum order for BTC-USD.",
    );
    expect(run.state.phase).toBe("halted");
    run.step({ type: "resumed", at: 2, prices: {} });
    expect(run.state.phase).toBe("idle");
  });

  it("applies a new version only between rounds", () => {
    const { run } = entered();
    expect(applyHedgeVersion(run.state)).toBeNull();
    const idle = applyHedgeVersion({ ...initialHedgeState(), round: 3, volume: "1600" });
    expect(idle).toMatchObject({ phase: "idle", round: 3, volume: "1600" });
  });

  it("re-sends a cancel that is not confirmed and alerts the team after five", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    const B = byTag(a, "in1:B");
    run.fill(byTag(a, "in1:A"), 1);
    expect(cancels(run.timer(10_000))).toEqual([B.clOrdID]);
    let at = 10_000;
    for (let i = 1; i < HEDGE_CANCEL_TRIES; i += 1) {
      at += HEDGE_CANCEL_RETRY_MS;
      expect(cancels(run.timer(at))).toEqual([B.clOrdID]);
    }
    at += HEDGE_CANCEL_RETRY_MS;
    const alert = run.timer(at);
    expect(alert).toEqual([
      {
        type: "log",
        decision: "Waiting for SoDEX to confirm a cancel",
        why: "No answer after 5 cancel requests on ETH-USD.",
        teamAlert: "cancel_unconfirmed",
      },
    ]);
    expect(run.timer(at + HEDGE_CANCEL_RETRY_MS)).toEqual([]);
    // Không bao giờ thử lại phần khi huỷ chưa được xác nhận.
    expect(places(run.actions).filter((o) => o.tag.includes(":t2"))).toEqual([]);
  });

  it("pauses when a slice is below the minimum order", () => {
    const run = new Run(cfg({ sizeUsdc: "4", sliceUsdc: "4" }));
    run.prices(0, "100", "50");
    const r = run.timer(1);
    expect(logs(r)[1]).toBe("Paused | Slice size is below the SoDEX minimum order for BTC-USD.");
    expect(r.at(-1)).toEqual({ type: "pause", reason: ReasonCode.orderRejected });
  });

  it("folds a remainder below the minimum into the last slice", () => {
    const run = new Run(cfg({ sizeUsdc: "403", sliceUsdc: "200" }));
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    const s2 = run.fill(byTag(a, "in1:B"), 2);
    expect(
      places(s2)
        .filter((o) => o.tag.includes("in2"))
        .map((o) => o.quantity),
    ).toEqual(["2.03", "4.06"]);
  });

  it("has no backtest", () => {
    expect(STRATEGIES.hedge.engines).toEqual(["perps"]);
    expect(() => backtest("hedge", cfg(), { candles: {}, intervalMs: 60_000 } as never)).toThrow(
      BacktestNotSupportedError,
    );
  });

  it("formats amounts for Decisions", () => {
    expect(hedgeAmount("8000")).toBe("8,000");
    expect(hedgeAmount("-0.864")).toBe("−0.86");
    expect(hedgeAmount("1234567.5")).toBe("1,234,567.50");
  });
});

function sync2(run: Run): void {
  for (const at of [100, 200]) {
    run.step({
      type: "positionSync",
      at,
      market: "BTC-USD",
      size: "4",
      entryPrice: "100",
      readAt: at,
    });
    run.step({
      type: "positionSync",
      at,
      market: "ETH-USD",
      size: "-6",
      entryPrice: "50",
      readAt: at,
    });
  }
}

describe("hedge review fixes (#718)", () => {
  it("keeps stop loss and take profit when the next entry slice is below the minimum", () => {
    // ETH tối thiểu 1.5: phần 2 (50 USDC = 1 ETH) không đạt → pause, SL / TP vừa đặt sau phần 1 ở lại trên sàn.
    const context: StepContext = {
      ...ctx,
      rules: { "BTC-USD": rules, "ETH-USD": { ...rules, minQuantity: "1.5" } },
    };
    const run = new Run(cfg({ sizeUsdc: "250", sliceUsdc: "200" }), initialHedgeState(), context);
    run.prices(0, "100", "50");
    const a = run.timer(1);
    run.fill(byTag(a, "in1:A"), 2);
    const r = run.fill(byTag(a, "in1:B"), 3);
    expect(r).toContainEqual({ type: "pause", reason: ReasonCode.orderRejected });
    const prot = places(r).filter((o) => o.tag.endsWith(":sl") || o.tag.endsWith(":tp"));
    expect(prot).toHaveLength(4);
    for (const o of prot) expect(cancels(r)).not.toContain(o.clOrdID);
    expect(run.state.prot.A.slId).not.toBeNull();
  });

  it("never reuses an order id after a Resume in the same round", () => {
    const { run } = entered();
    sync2(run);
    expect(run.state.phase).toBe("halted");
    // SL leg A khớp lúc pause → đóng leg B; lệnh đóng không khớp 3 lần → pause.
    const slA = must(run.state.prot.A.slId);
    run.step({ type: "fill", at: 300, clOrdID: slA, price: "97", quantity: "4", fee: "0" });
    for (let i = 0; i < 4 && run.state.phase === "unwinding"; i += 1) {
      const live = Object.entries(run.state.orders)
        .filter(([, o]) => !o.ended)
        .map(([id]) => id);
      for (const id of live) run.done(id, 301 + i);
    }
    expect(run.state.phase).toBe("halted");
    run.step({ type: "resumed", at: 400, prices: { "BTC-USD": "100", "ETH-USD": "50" } });
    run.settle(401);
    // TP leg B khớp một phần → đóng phần còn lại của leg B bằng lệnh đóng mới.
    const tpB = must(run.state.prot.B.tpId);
    const hit = run.step({
      type: "fill",
      at: 402,
      clOrdID: tpB,
      price: "48.5",
      quantity: "3",
      fee: "0",
    });
    expect(places(hit).filter((o) => o.tag.includes(":close:B:"))).toHaveLength(1);
    const ids = places(run.actions).map((o) => o.clOrdID);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("caps a stop loss fill by the ledger position, not the qty it was placed with", () => {
    const { run } = entered();
    const sl = must(run.state.prot.A.slId);
    // SL đặt cho phần 1 (2 BTC) nhưng sàn đóng cả vị thế 4 BTC.
    run.step({ type: "fill", at: 50, clOrdID: sl, price: "97", quantity: "4", fee: "0" });
    expect(run.state.ledgers.A.position).toBe("0");
  });

  it("flags Needs attention when a take profit is refused, and does not re-place it in this round", () => {
    const { run } = entered();
    const tp = must(run.state.prot.A.tpId);
    const r = run.step({ type: "orderReject", at: 60, clOrdID: tp, code: "X" });
    expect(r).toContainEqual({ type: "flag", needsAttention: true });
    const t = run.timer(61);
    expect(places(t).filter((o) => o.tag.endsWith(":tp"))).toEqual([]);
  });
});

describe("hedge on Ondo: take profit as a native stop order (#715)", () => {
  const ondoCtx: StepContext = {
    ...ctx,
    venueOpts: { venueName: "Ondo Perps", nativeTakeProfit: true, postOnlyReduceOnly: false },
  };
  const ondoCfg = () => cfg({ venue: "ondo" });

  it("places TP as a takeProfit stop on the position, then only moves its trigger after the next slice", () => {
    const run = new Run(ondoCfg(), initialHedgeState(), ondoCtx);
    run.prices(0, "100", "50");
    const a = run.timer(1);
    run.fill(byTag(a, "in1:A"), 2);
    const s2 = run.fill(byTag(a, "in1:B"), 3);
    // Không còn TP limit: TP là lệnh stop gốc (market, IOC, reduce-only) có `kind: "tp"`.
    expect(places(s2).filter((o) => o.tag.endsWith(":tp"))).toEqual([]);
    const tps = places(s2).filter((o) => o.tag.endsWith(":tps"));
    expect(
      tps.map(
        (o) =>
          `${o.market} ${o.side} ${o.type} ${o.timeInForce} ${String(o.reduceOnly)} ${o.stop?.kind ?? ""} ${o.stop?.price ?? ""}`,
      ),
    ).toEqual(["BTC-USD sell market IOC true tp 103", "ETH-USD buy market IOC true tp 48.5"]);
    const sls = places(s2).filter((o) => o.tag.endsWith(":sl"));
    expect(sls.every((o) => o.stop !== undefined && o.stop.kind === undefined)).toBe(true);
    run.fill(byTag(s2, "in2:A"), 4, "2", "102");
    const last = run.fill(byTag(s2, "in2:B"), 5, "4", "50");
    // BTC average 101 → TP 104.03: dời giá kích hoạt, không huỷ, không đặt TP mới (TP gốc đóng cả vị thế).
    expect(cancels(last)).toEqual([]);
    expect(places(last).filter((o) => o.tag.endsWith(":tps"))).toEqual([]);
    expect(last.filter((x) => x.type === "modifyStop")).toContainEqual({
      type: "modifyStop",
      clOrdID: must(tps[0]).clOrdID,
      stopPrice: "104.03",
    });
    expect(run.state.prot.A.tpPrice).toBe("104.03");
    expect(run.state.prot.B.tpQty).toBe("8");
    expect(run.state.phase).toBe("holding");
  });

  it("treats a native TP fill as the whole leg: closes only the other leg", () => {
    const run = new Run(ondoCfg(), initialHedgeState(), ondoCtx);
    run.prices(0, "100", "50");
    const a = run.timer(1);
    run.fill(byTag(a, "in1:A"), 2);
    const s2 = run.fill(byTag(a, "in1:B"), 3);
    run.fill(byTag(s2, "in2:A"), 4);
    run.fill(byTag(s2, "in2:B"), 5);
    const tpB = must(
      places(run.actions).find((o) => o.tag.endsWith(":tps") && o.market === "ETH-USD"),
    );
    // Sàn đóng cả vị thế short ETH (8) dù TP được ghi với khối lượng lúc đặt (4).
    const u = run.fill(tpB, 100, "8", "48.5");
    expect(logs(u)[0]).toBe(
      "Round 1: take profit filled on ETH-USD short | Closed the BTC-USD long right away.",
    );
    expect(places(u).map((o) => `${bare(o.tag)} ${o.quantity}`)).toEqual(["hg:1:close:A:0 4"]);
    expect(run.state.ledgers.B.position).toBe("0");
  });
});

describe("hedge early close when both legs together cover the fees (DEC-441)", () => {
  const leg = (over: Partial<HedgeEarlyLeg> = {}): HedgeEarlyLeg => ({
    position: "4",
    price: "100",
    priceAt: 100_000,
    takerRate: "0",
    ...over,
  });
  const check = (over: Partial<Parameters<typeof hedgeEarlyClose>[0]> = {}) =>
    hedgeEarlyClose({
      targetUsdc: "2",
      holdStartedAt: 40_000,
      now: 100_000,
      busy: false,
      roundNet: "2",
      legs: [leg(), leg({ position: "-8", price: "50" })],
      ...over,
    });

  it("closes at exactly the target and not a cent below", () => {
    expect(check()).toMatchObject({ close: true });
    expect(check({ roundNet: "1.99" })).toMatchObject({ close: false, why: "below" });
  });

  it("subtracts the taker fee to close each leg at that leg's price and rate", () => {
    const legs = [
      leg({ takerRate: "0.0005" }),
      leg({ position: "-8", price: "50", takerRate: "0.001" }),
    ];
    // 4 × 100 × 0.0005 + 8 × 50 × 0.001 = 0.2 + 0.4
    expect(hedgeCloseFeeEstimate(legs).toString()).toBe("0.6");
    expect(check({ roundNet: "2.6", legs })).toMatchObject({ close: true });
    expect(check({ roundNet: "2.59", legs })).toMatchObject({ close: false, why: "below" });
  });

  it("waits a full minute after the last slice filled", () => {
    expect(check({ holdStartedAt: 100_000 - HEDGE_EARLY_MIN_HOLD_MS + 1 })).toMatchObject({
      close: false,
      why: "too_soon",
    });
    expect(check({ holdStartedAt: 100_000 - HEDGE_EARLY_MIN_HOLD_MS })).toMatchObject({
      close: true,
    });
    expect(check({ holdStartedAt: null })).toMatchObject({ why: "too_soon" });
  });

  it("never closes on a stale or missing price on either leg", () => {
    const old = 100_000 - HEDGE_PRICE_FRESH_MS - 1;
    expect(check({ legs: [leg(), leg({ position: "-8", priceAt: old })] })).toMatchObject({
      why: "stale",
    });
    expect(
      check({ legs: [leg(), leg({ position: "-8", priceAt: 100_000 - HEDGE_PRICE_FRESH_MS })] }),
    ).toMatchObject({ close: true });
    expect(check({ legs: [leg({ priceAt: undefined }), leg({ position: "-8" })] })).toMatchObject({
      why: "stale",
    });
    expect(check({ legs: [leg({ price: undefined }), leg({ position: "-8" })] })).toMatchObject({
      why: "stale",
    });
  });

  it("never closes while a leg is half open, an order is working, or the target is off", () => {
    expect(check({ legs: [leg(), leg({ position: "0" })] })).toMatchObject({ why: "legs" });
    expect(check({ busy: true })).toMatchObject({ why: "busy" });
    expect(check({ targetUsdc: null })).toMatchObject({ why: "off" });
    expect(check({ targetUsdc: undefined })).toMatchObject({ why: "off" });
  });

  const takerCtx: StepContext = { ...ctx, takerFeeRate: "0.0005" };
  const holding = (over: Partial<Record<string, unknown>> = {}) => {
    const run = new Run(cfg({ earlyCloseUsdc: "2", ...over }), initialHedgeState(), takerCtx);
    run.prices(0, "100", "50");
    const a1 = run.timer(1);
    run.fill(byTag(a1, "in1:A"), 2);
    const s2 = run.fill(byTag(a1, "in1:B"), 3);
    run.fill(byTag(s2, "in2:A"), 4);
    run.fill(byTag(s2, "in2:B"), 5);
    run.settle(6);
    expect(run.state.phase).toBe("holding");
    return { run, h: must(run.state.holdStartedAt) };
  };

  it("closes the round with taker reduce-only orders on both legs and starts the next round", () => {
    const { run, h } = holding();
    // Long 4 BTC từ 100, short 8 ETH từ 50: BTC 101 = +4; phí đóng 4 × 101 × 0.0005 + 8 × 50 × 0.0005 = 0.402.
    run.prices(h + 30_000, "101", "50");
    expect(run.state.phase).toBe("holding");
    const a = run.step({ type: "tick", at: h + 60_000, market: "BTC-USD", price: "101" });
    expect(a).toEqual([]);
    const out = run.step({ type: "tick", at: h + 60_000, market: "ETH-USD", price: "50" });
    expect(logs(out)[0]).toBe(
      "Round 1: closing early | Both legs together are up 3.60 USDC after fees (target 2).",
    );
    const closes = places(out);
    expect(
      closes.map((o) => [o.market, o.side, o.type, o.timeInForce, o.reduceOnly, o.quantity]),
    ).toEqual([
      ["BTC-USD", "sell", "market", "IOC", true, "4"],
      ["ETH-USD", "buy", "market", "IOC", true, "8"],
    ]);
    expect(run.state.phase).toBe("unwinding");
    for (const o of closes)
      run.fill(o, h + 60_100, o.quantity, o.market === "BTC-USD" ? "101" : "50");
    for (const o of closes) run.done(o.clOrdID, h + 60_100);
    run.settle(h + 60_200);
    expect(run.state.phase).toBe("idle");
    expect(run.state.rounds[0]).toMatchObject({ round: 1, ended: "closed early" });
    expect(run.state.closeClamp).toBe(false);
    run.prices(h + 61_000, "101", "50");
    run.timer(h + 61_001);
    expect(run.state.round).toBe(2);
    expect(run.state.phase).toBe("entering");
  });

  it("does not close below the target, before a minute, or on a stale price", () => {
    const { run, h } = holding();
    run.prices(h + 59_000, "101", "50");
    run.timer(h + 59_999);
    expect(run.state.phase).toBe("holding");
    // Đủ phút nhưng giá cũ hơn 5 s (không tick mới): timer không đóng.
    expect(logs(run.timer(h + 65_000))).toEqual([]);
    expect(run.state.phase).toBe("holding");
    // Giá mới nhưng lãi sau phí dưới mục tiêu: 4 × 0.5 − 0.401 = 1.599.
    run.prices(h + 70_000, "100.5", "50");
    expect(run.state.phase).toBe("holding");
    run.prices(h + 71_000, "101", "50");
    expect(run.state.phase).toBe("unwinding");
  });

  it("stays off without a target and caps each close at the real position like Stop (DEC-436)", () => {
    const off = holding({ earlyCloseUsdc: undefined });
    off.run.prices(off.h + 60_000, "110", "50");
    expect(off.run.state.phase).toBe("holding");
    expect(off.run.state.priceAt).toBeUndefined();

    const { run, h } = holding();
    run.step({
      type: "positionSync",
      at: h + 1_000,
      market: "BTC-USD",
      size: "3",
      entryPrice: "100",
    });
    run.step({
      type: "positionSync",
      at: h + 1_000,
      market: "ETH-USD",
      size: "-8",
      entryPrice: "50",
    });
    run.prices(h + 60_000, "101", "50");
    const closes = places(run.actions).filter((o) => o.tag.includes(":close:"));
    expect(closes.map((o) => [o.market, o.quantity])).toEqual([
      ["BTC-USD", "3"],
      ["ETH-USD", "8"],
    ]);
  });
});

describe("hedge on Ondo: exit limits carry no reduce-only, so a late fill never leaves an opposite position (DEC-443)", () => {
  const ondoCtx: StepContext = {
    ...ctx,
    venueOpts: { venueName: "Ondo Perps", nativeTakeProfit: true, restingReduceOnly: false },
  };
  /** Vòng 1 đã vào đủ, đang ra phần 1 (lệnh limit GTC chờ ở cả hai leg). Long A (BTC) 4, short B (ETH) 8. */
  const exiting = (context: StepContext = ondoCtx) => {
    const run = new Run(cfg(), initialHedgeState(), context);
    run.prices(0, "100", "50");
    const a1 = run.timer(1);
    run.fill(byTag(a1, "in1:A"), 2);
    const s2 = run.fill(byTag(a1, "in1:B"), 3);
    run.fill(byTag(s2, "in2:A"), 4);
    run.fill(byTag(s2, "in2:B"), 5);
    run.settle(6);
    expect(run.state.phase).toBe("holding");
    const out = run.timer(must(run.state.holdUntil));
    run.settle(must(run.state.holdUntil) + 1);
    expect(run.state.phase).toBe("exiting");
    const outA = byTag(out, "out1:A");
    const outB = byTag(out, "out1:B");
    expect([outA.timeInForce, outA.reduceOnly]).toEqual(["GTX", true]);
    const tpA = must(
      Object.entries(run.state.orders).find(([, o]) => o.role === "tp" && o.leg === "A"),
    )[0];
    return { run, outA, outB, tpA, at: must(run.state.holdUntil) + 10 };
  };

  it("take profit fills while the exit limit waits: the exit is cancelled before anything else, the other leg closes", () => {
    const { run, outA, outB, tpA, at } = exiting();
    // TP gốc của Ondo đóng cả leg A (lệnh huỷ TP lúc bắt đầu ra chưa kịp tới sàn).
    const hit = run.step({ type: "fill", at, clOrdID: tpA, price: "103", quantity: "4", fee: "0" });
    const kinds = hit.filter((a) => a.type === "cancel" || a.type === "place").map((a) => a.type);
    expect(cancels(hit)).toEqual(expect.arrayContaining([outA.clOrdID, outB.clOrdID]));
    // Huỷ lệnh ra đứng trước mọi lệnh đặt (engine gửi huỷ trước lệnh trong cùng bước).
    expect(kinds.indexOf("place")).toBeGreaterThan(kinds.lastIndexOf("cancel"));
    expect(places(hit).map((o) => [o.market, o.type, o.reduceOnly])).toEqual([
      ["ETH-USD", "market", true],
    ]);
    expect(run.state.ledgers.A.position).toBe("0");
  });

  it("an exit limit that fills after the leg was closed opens nothing silently: closed with reduce-only market + Needs attention", () => {
    const { run, outA, tpA, at } = exiting();
    run.step({ type: "fill", at, clOrdID: tpA, price: "103", quantity: "4", fee: "0" });
    // Sàn đã khớp lệnh ra A (bán 2) trước khi lệnh huỷ tới: sổ cái A thành short 2.
    const late = run.fill(outA, at + 1, outA.quantity, "103");
    const fix = places(late);
    expect(
      fix.map((o) => [o.market, o.side, o.type, o.timeInForce, o.reduceOnly, o.quantity]),
    ).toEqual([["BTC-USD", "buy", "market", "IOC", true, outA.quantity]]);
    expect(late).toContainEqual({ type: "flag", needsAttention: true });
    expect(logs(late)[0]).toMatch(
      /^Closed an opposite position on BTC-USD \| Ondo Perps showed BTC-USD/,
    );
    // Lệnh sửa khớp: sổ cái về 0, không gửi thêm.
    const done = run.fill(must(fix[0]), at + 2, outA.quantity, "103");
    expect(run.state.ledgers.A.position).toBe("0");
    expect(places(done).filter((o) => o.tag.includes(":fix:"))).toEqual([]);
  });

  it("a real position the other way (seen on position sync) is closed too; SoDEX legs keep reduce-only and are left alone", () => {
    const { run, at } = exiting();
    const out = run.step({
      type: "positionSync",
      at,
      market: "ETH-USD",
      size: "2",
      entryPrice: "50",
    });
    expect(places(out).map((o) => [o.market, o.side, o.quantity, o.reduceOnly])).toEqual([
      ["ETH-USD", "sell", "2", true],
    ]);
    expect(out).toContainEqual({ type: "flag", needsAttention: true });
    // Đang có lệnh sửa: lần đọc sau không gửi trùng.
    const again = run.step({
      type: "positionSync",
      at: at + 1,
      market: "ETH-USD",
      size: "2",
      entryPrice: "50",
    });
    expect(places(again).filter((o) => o.tag.includes(":fix:"))).toEqual([]);

    const sodex = exiting(ctx);
    const none = sodex.run.step({
      type: "positionSync",
      at,
      market: "ETH-USD",
      size: "2",
      entryPrice: "50",
    });
    expect(places(none).filter((o) => o.tag.includes(":fix:"))).toEqual([]);
  });
});

// DEC-445: lệnh vào / ra theo phần là post-only (GTX). Sổ cũ làm lệnh sẽ khớp ngay thì sàn từ chối (`PostOnly` SoDEX,
// `post_only_has_match` Ondo): bot đặt lại theo sổ mới trong số lần thử, không ghi "Order refused", không pause.
describe("hedge post-only slices (DEC-445)", () => {
  const reject = (run: Run, id: string, at: number, code = "PostOnly") =>
    run.step({ type: "orderReject", at, clOrdID: id, code });

  it("sends entry and exit slices as post-only limits", () => {
    const { run } = entered();
    const entries = places(run.actions).filter((o) => /:in\d/.test(o.tag));
    expect(entries.length).toBeGreaterThan(0);
    expect(new Set(entries.map((o) => `${o.type} ${o.timeInForce}`))).toEqual(
      new Set(["limit GTX"]),
    );
    const out = run.timer(Number(run.state.holdUntil));
    const exits = places(out).filter((o) => /:out\d/.test(o.tag));
    expect(exits.map((o) => `${o.type} ${o.timeInForce} ${String(o.reduceOnly)}`)).toEqual([
      "limit GTX true",
      "limit GTX true",
    ]);
  });

  it("re-places only the refused leg at the new book, keeps the other leg resting, no error, no pause", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    run.step({ type: "book", at: 0, market: "BTC-USD", bid: "99.5", ask: "100.5" });
    run.step({ type: "book", at: 0, market: "ETH-USD", bid: "49.9", ask: "50.1" });
    const a = run.timer(1);
    const A = byTag(a, "in1:A");
    const B = byTag(a, "in1:B");
    // Giá ETH chạy xuống: lệnh bán 50.1 không còn ở phía của mình.
    run.step({ type: "book", at: 2, market: "ETH-USD", bid: "49.7", ask: "49.8" });
    const r = reject(run, B.clOrdID, 3);
    expect(logs(r)).toEqual([
      "Slice 1: try 2 of 3 | BTC-USD long not filled yet. ETH-USD short not filled yet.",
    ]);
    expect(cancels(r)).toEqual([]);
    const p = places(r);
    expect(p.map((o) => `${bare(o.tag)} ${o.side} ${o.price ?? ""} ${o.timeInForce}`)).toEqual([
      "hg:1:in1:B:t2 sell 49.8 GTX",
    ]);
    expect(r.some((x) => x.type === "pause" || x.type === "flag")).toBe(false);
    expect(run.state.slice?.orders).toEqual([A.clOrdID, must(p[0]).clOrdID]);
    expect(run.state.slice?.tries).toBe(2);
    // Cả hai leg khớp: phần 2 bắt đầu như thường.
    run.fill(A, 4);
    const next = run.fill(must(p[0]), 5);
    expect(places(next).some((o) => o.tag.includes("in2:A"))).toBe(true);
  });

  it("treats Ondo's post_only_has_match the same way", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(1);
    const r = reject(run, byTag(a, "in1:A").clOrdID, 2, "post_only_has_match");
    expect(logs(r).some((l) => l.startsWith("Order refused"))).toBe(false);
    expect(places(r).map((o) => bare(o.tag))).toEqual(["hg:1:in1:A:t2"]);
  });

  it("with the other leg filled, the next try places the refused leg again", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    const r = reject(run, byTag(a, "in1:B").clOrdID, 2);
    expect(logs(r)).toEqual([
      "Slice 1: try 2 of 3 | BTC-USD long 200 filled. ETH-USD short not filled yet.",
    ]);
    expect(places(r).map((o) => bare(o.tag))).toEqual(["hg:1:in1:B:t2"]);
  });

  it("out of tries: the old rule, cancel and close the filled leg at market", () => {
    const run = new Run(cfg({ fillRetries: 2 }));
    run.prices(0, "100", "50");
    const a = run.timer(0);
    run.fill(byTag(a, "in1:A"), 1);
    const t2 = reject(run, byTag(a, "in1:B").clOrdID, 2);
    const ex = reject(run, byTag(t2, "in1:B:t2").clOrdID, 3);
    expect(logs(ex)).toEqual([
      "Slice 1 not filled on both legs after 2 tries | Cancelled open orders on both legs and closed the filled 200 on BTC-USD.",
    ]);
    const trim = byTag(ex, "trim:A");
    expect(`${trim.type} ${trim.timeInForce} ${String(trim.reduceOnly)}`).toBe("market IOC true");
    expect(ex.some((x) => x.type === "pause")).toBe(false);
  });

  it("out of tries while the other leg still rests: waits for it, then the old rule", () => {
    const run = new Run(cfg({ fillRetries: 2 }));
    run.prices(0, "100", "50");
    const a = run.timer(0);
    const A = byTag(a, "in1:A");
    const t2 = reject(run, byTag(a, "in1:B").clOrdID, 1);
    const r = reject(run, byTag(t2, "in1:B:t2").clOrdID, 2);
    // Hết lần thử: không đặt lại, leg A còn nằm sổ tới hết giờ chờ.
    expect(places(r)).toEqual([]);
    expect(cancels(run.timer(10_002))).toEqual([A.clOrdID]);
    const ex = run.done(A.clOrdID, 10_003);
    expect(logs(ex)[0]).toMatch(/^Slice 1 not filled on both legs after 2 tries/);
    expect(run.state.phase).toBe("idle");
  });

  it("re-places a refused closing slice too", () => {
    const { run } = entered();
    const out = run.timer(Number(run.state.holdUntil));
    const outB = byTag(out, "out1:B");
    const r = reject(run, outB.clOrdID, Number(run.state.holdUntil) + 1);
    expect(places(r).map((o) => `${bare(o.tag)} ${o.timeInForce} ${String(o.reduceOnly)}`)).toEqual(
      ["hg:1:out1:B:t2 GTX true"],
    );
    expect(logs(r).some((l) => l.startsWith("Order refused"))).toBe(false);
  });

  it("other refusals still log Order refused", () => {
    const run = new Run(cfg());
    run.prices(0, "100", "50");
    const a = run.timer(0);
    const r = reject(run, byTag(a, "in1:B").clOrdID, 1, "X");
    expect(logs(r)[0]).toBe("Order refused | SoDEX refused the order on ETH-USD (X).");
  });

  it("emergency closes stay market IOC reduce-only", () => {
    const { run, sl } = entered();
    const u = run.fill(must(sl[0]), 100, "4", "97");
    const closeB = byTag(u, "close:B");
    expect(`${closeB.type} ${closeB.timeInForce} ${String(closeB.reduceOnly)}`).toBe(
      "market IOC true",
    );
  });
});
