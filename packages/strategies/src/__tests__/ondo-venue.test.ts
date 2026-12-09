import { ReasonCode } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { clOrdId } from "../core/ids";
import type { MarketRules, StepContext, StrategyAction, StrategyEvent } from "../core/types";
import {
  feedPaused,
  nextFeedWatch,
  ONDO_AMEND_MAX_BP,
  ONDO_FEED_WINDOW,
  ondoMarketRules,
  ondoNextWeekStart,
  ondoWeekStart,
} from "../core/venue";
import { farmWeekFees, VF_WEEKLY_CAP_DECISION, volumeFarm } from "../volume-farm";
import { volumeFarmSchema, type VolumeFarmConfig } from "../volume-farm/schema";
import {
  VM_QUOTES_PAUSED,
  VM_QUOTES_RESUMED,
  volumeMaker,
  vmQuotesPaused,
  type VolumeMakerState,
} from "../volume-maker";
import { volumeMakerSchema, type VolumeMakerConfig } from "../volume-maker/schema";

// DEC-423: phần Ondo Perps của Market Making và Volume Builder (P6 #677).

const M = "NVDA-USD.P";
const instr = {
  market: M,
  tickSize: "0.01",
  sizeStep: "0.001",
  minSize: null,
  maxLeverage: "15",
  disabled: false,
  at: 0,
};

describe("ondoMarketRules", () => {
  it("uses Ondo tick and size step; minSize null means one step; default fees without market fees", () => {
    expect(ondoMarketRules(instr)).toEqual({
      tickSize: "0.01",
      stepSize: "0.001",
      minQuantity: "0.001",
      minNotional: "0",
      makerFee: "0.00019",
      takerFee: "0.000475",
      maxLeverage: 15,
    });
    expect(ondoMarketRules({ ...instr, makerFee: null, takerFee: null })).toMatchObject({
      makerFee: "0.00019",
      takerFee: "0.000475",
    });
  });
  it("uses the market's own Base fees from Ondo minus the 5% referral (DEC-421 item 6, DEC-431)", () => {
    expect(ondoMarketRules({ ...instr, makerFee: "0.0002", takerFee: "0.0005" })).toMatchObject({
      makerFee: "0.00019",
      takerFee: "0.000475",
    });
    expect(ondoMarketRules({ ...instr, makerFee: "0.0001", takerFee: "0.0004" })).toMatchObject({
      makerFee: "0.000095",
      takerFee: "0.00038",
    });
  });
  it("keeps a real minSize", () => {
    expect(ondoMarketRules({ ...instr, minSize: "0.01" })?.minQuantity).toBe("0.01");
  });
  it("returns nothing for a disabled market or a broken tick", () => {
    expect(ondoMarketRules({ ...instr, disabled: true })).toBeUndefined();
    expect(ondoMarketRules({ ...instr, tickSize: "0" })).toBeUndefined();
  });
  it("leaves maxLeverage out when Ondo gives none", () => {
    expect(ondoMarketRules({ ...instr, maxLeverage: null })).not.toHaveProperty("maxLeverage");
  });
});

describe("feed window", () => {
  it("pauses while closed or unknown, and for 5 min after a seen reopen", () => {
    const closed = nextFeedWatch(null, "closed", 0);
    expect(feedPaused(closed, 0)).toBe(true);
    expect(feedPaused(nextFeedWatch(null, "unknown", 0), 0)).toBe(true);
    expect(feedPaused(null, 0)).toBe(true);
    const open = nextFeedWatch(closed, "open", 1_000);
    expect(open.openSince).toBe(1_000);
    expect(feedPaused(open, 1_000 + ONDO_FEED_WINDOW.afterMs - 1)).toBe(true);
    expect(feedPaused(open, 1_000 + ONDO_FEED_WINDOW.afterMs)).toBe(false);
  });
  it("treats a first read that is already open as open for a while", () => {
    const w = nextFeedWatch(undefined, "open", 5_000);
    expect(w.openSince).toBeNull();
    expect(feedPaused(w, 5_000)).toBe(false);
  });
  it("returns the same object when nothing changed", () => {
    const c = nextFeedWatch(null, "closed", 0);
    expect(nextFeedWatch(c, "closed", 9)).toBe(c);
    const o = nextFeedWatch(c, "open", 10);
    expect(nextFeedWatch(o, "open", 20)).toBe(o);
  });
});

describe("Ondo reward week", () => {
  it("starts on Tuesday 00:00 UTC", () => {
    // 2026-12-08 is a Tuesday.
    const tue = Date.UTC(2026, 11, 8);
    expect(ondoWeekStart(tue)).toBe(tue);
    expect(ondoWeekStart(tue - 1)).toBe(Date.UTC(2026, 11, 1));
    expect(ondoWeekStart(Date.UTC(2026, 11, 14, 23, 59))).toBe(tue);
    expect(ondoNextWeekStart(Date.UTC(2026, 11, 10))).toBe(Date.UTC(2026, 11, 15));
  });
});

// --- Market Making ---

const rules: MarketRules = ondoMarketRules(instr) ?? {
  tickSize: "0",
  stepSize: "0",
  minQuantity: "0",
  minNotional: "0",
};
const ondoCtx: StepContext = {
  botId: "ondo-vm",
  version: 1,
  rules: { [M]: rules },
  feeRate: "0.00019",
  takerFeeRate: "0.000475",
  venueOpts: { amendMaxBp: ONDO_AMEND_MAX_BP, feedGate: true },
};
/** Cùng ctx, không có phần riêng của Ondo (bot SoDEX). */
const sodexCtx: StepContext = { ...ondoCtx };
delete sodexCtx.venueOpts;
const vmCfg = (over: Partial<VolumeMakerConfig> = {}): VolumeMakerConfig =>
  volumeMakerSchema.parse({
    market: M,
    leverage: 2,
    orderSize: "20",
    quoteLevel: 0,
    refreshSeconds: 3,
    costBudget: "50",
    ...over,
  });
const vmId = (tag: string) => clOrdId(ondoCtx.botId, ondoCtx.version, tag);

function vmRun(
  c: VolumeMakerConfig,
  events: StrategyEvent[],
  ctx: StepContext = ondoCtx,
  start?: VolumeMakerState,
) {
  let s: VolumeMakerState = start ?? volumeMaker.initialState(c);
  const all: StrategyAction[][] = [];
  for (const e of events) {
    const r = volumeMaker.step(c, s, e, ctx);
    s = r.state;
    all.push(r.actions);
  }
  return { s, all };
}
const book = (at: number, bid: string, ask: string): StrategyEvent => ({
  type: "timer",
  at,
  market: {
    market: M,
    candles: [],
    book: { bid, ask, bidNotional: "10000", askNotional: "10000" },
    bookAt: at,
  },
  feed: "open",
});

describe("Market Making on Ondo", () => {
  it("quotes both sides post-only once the feed is open", () => {
    const c = vmCfg();
    const { all } = vmRun(c, [
      { type: "tick", at: 0, market: M, price: "180.00" },
      book(3_000, "179.98", "180.02"),
    ]);
    const placed = (all[1] ?? []).flatMap((a) => (a.type === "place" ? [a.order] : []));
    expect(placed.map((o) => [o.side, o.price, o.timeInForce])).toEqual([
      ["buy", "179.99", "GTX"],
      ["sell", "180.01", "GTX"],
    ]);
    // 20 USDC / 180 = 0.111 at a 0.001 step; a spread of 4 ticks quotes 1 tick inside.
    expect(placed[0]?.quantity).toBe("0.111");
  });

  it("does not quote before it knows the feed state", () => {
    const c = vmCfg();
    const { all, s } = vmRun(c, [{ type: "tick", at: 0, market: M, price: "180.00" }]);
    expect((all[0] ?? []).some((a) => a.type === "place")).toBe(false);
    expect(vmQuotesPaused(s)).toBeNull();
    // SoDEX (no feed gate) quotes on the first price as before (quoting by distance, no book needed).
    const byDistance = vmCfg({ quoteLevel: undefined, distanceBp: "1" });
    const gated = vmRun(byDistance, [{ type: "tick", at: 0, market: M, price: "180.00" }]);
    expect((gated.all[0] ?? []).some((a) => a.type === "place")).toBe(false);
    const sodex = vmRun(
      byDistance,
      [{ type: "tick", at: 0, market: M, price: "180.00" }],
      sodexCtx,
    );
    expect((sodex.all[0] ?? []).some((a) => a.type === "place")).toBe(true);
  });

  it("amends a quote when the price moves a little instead of cancel and place", () => {
    const c = vmCfg();
    const { all, s } = vmRun(c, [
      { type: "tick", at: 0, market: M, price: "180.00" },
      book(3_000, "179.98", "180.02"),
      book(6_100, "180.00", "180.04"),
    ]);
    const third = all[2] ?? [];
    expect(third.filter((a) => a.type === "cancel")).toEqual([]);
    expect(third.filter((a) => a.type === "place")).toEqual([]);
    expect(third.filter((a) => a.type === "amend")).toEqual([
      { type: "amend", clOrdID: vmId("vm:1:bid"), price: "180.01" },
      { type: "amend", clOrdID: vmId("vm:1:ask"), price: "180.03" },
    ]);
    expect(s.orders[vmId("vm:1:bid")]).toMatchObject({ status: "live", price: "180.01" });
  });

  it("keeps a quote whose price did not change (no request)", () => {
    const c = vmCfg();
    const { all, s } = vmRun(c, [
      { type: "tick", at: 0, market: M, price: "180.00" },
      book(3_000, "179.98", "180.02"),
      book(6_100, "179.98", "180.02"),
    ]);
    expect(all[2]?.filter((a) => a.type !== "log")).toEqual([]);
    expect(s.orders[vmId("vm:1:bid")]?.status).toBe("live");
  });

  it("cancels and replaces when the move is above the amend threshold", () => {
    const c = vmCfg();
    // 180 × 10 bp = 0.18: a 0.30 jump is too far to amend.
    const { all } = vmRun(c, [
      { type: "tick", at: 0, market: M, price: "180.00" },
      book(3_000, "179.98", "180.02"),
      book(6_100, "180.28", "180.32"),
    ]);
    const third = all[2] ?? [];
    expect(third.filter((a) => a.type === "amend")).toEqual([]);
    expect(third.filter((a) => a.type === "cancel").length).toBe(2);
  });

  it("sends close orders post-only without reduce-only when the venue refuses both (Ondo)", () => {
    const c = vmCfg();
    const events: StrategyEvent[] = [
      { type: "tick", at: 0, market: M, price: "180.00" },
      book(3_000, "179.98", "180.02"),
      {
        type: "fill",
        at: 3_500,
        clOrdID: vmId("vm:1:bid"),
        price: "179.99",
        quantity: "0.111",
        fee: "0.004",
      },
      book(6_100, "179.98", "180.02"),
      // Huỷ rồi mới đặt (DEC-257): lệnh đóng đi ra khi sàn xác nhận lệnh bán cũ đã huỷ.
      { type: "orderDone", at: 6_200, clOrdID: vmId("vm:1:ask") },
      { type: "orderDone", at: 6_300, clOrdID: vmId("vm:1:bid") },
      book(9_200, "179.98", "180.02"),
    ];
    const rcIds = new Set([1, 2, 3, 4, 5].map((n) => vmId(`vm:${String(n)}:rc`)));
    const closesOf = (all: StrategyAction[][]) =>
      all
        .flat()
        .flatMap((a) => (a.type === "place" && a.order.side === "sell" ? [a.order] : []))
        .filter((o) => rcIds.has(o.clOrdID));
    const noReduce: StepContext = {
      ...ondoCtx,
      venueOpts: { ...ondoCtx.venueOpts, postOnlyReduceOnly: false },
    };
    const ondo = vmRun(c, events, noReduce);
    const closes = closesOf(ondo.all);
    expect(closes.length).toBeGreaterThan(0);
    expect(closes.every((o) => o.timeInForce === "GTX" && !o.reduceOnly)).toBe(true);
    expect(ondo.s.closeReduceOnly).toBe(false);
    // Không có dòng "Close orders sent post-only": không chờ bị từ chối.
    expect(
      ondo.all.flat().some((a) => a.type === "log" && a.decision === "Close orders sent post-only"),
    ).toBe(false);
    // SoDEX giữ reduce-only trên lệnh đóng: xem "keeps the Max open position cap on the live-book path" (volume-maker.test).
  });

  it("names the venue in the Waiting line", () => {
    const c = vmCfg();
    const named: StepContext = {
      ...ondoCtx,
      venueOpts: { ...ondoCtx.venueOpts, venueName: "Ondo Perps" },
    };
    const { all } = vmRun(
      c,
      [
        { type: "tick", at: 0, market: M, price: "180.00" },
        book(3_000, "179.98", "180.02"),
        {
          type: "fill",
          at: 3_500,
          clOrdID: vmId("vm:1:bid"),
          price: "179.99",
          quantity: "0.111",
          fee: "0.004",
        },
        {
          ...book(9_000, "179.98", "180.02"),
          market: {
            ...(book(9_000, "179.98", "180.02") as { market: object }).market,
            bookAt: 1_000,
          },
        } as StrategyEvent,
      ],
      named,
    );
    const waits = all
      .flat()
      .flatMap((a) => (a.type === "log" && a.decision === "Waiting" ? [a.why] : []));
    for (const w of waits)
      expect(w).toBe("Waiting for a fresh Ondo Perps price before placing a post-only order.");
  });

  it("never amends on SoDEX (no venue options)", () => {
    const c = vmCfg();
    const { all } = vmRun(
      c,
      [
        { type: "tick", at: 0, market: M, price: "180.00" },
        book(3_000, "179.98", "180.02"),
        book(6_100, "180.00", "180.04"),
      ],
      sodexCtx,
    );
    expect(all.flat().some((a) => a.type === "amend")).toBe(false);
  });

  it("falls back to cancel when an amend fails", () => {
    const c = vmCfg();
    const { s, all } = vmRun(c, [
      { type: "tick", at: 0, market: M, price: "180.00" },
      book(3_000, "179.98", "180.02"),
      book(6_100, "180.00", "180.04"),
      {
        type: "orderReject",
        at: 6_200,
        clOrdID: vmId("vm:1:bid"),
        code: "amend_version_mismatch",
        amendFailed: true,
      },
    ]);
    expect(all[3]).toEqual([{ type: "cancel", clOrdID: vmId("vm:1:bid") }]);
    expect(s.orders[vmId("vm:1:bid")]?.status).toBe("cancelling");
    expect(s.requoteDue).toBe(true);
  });

  it("pulls every quote while the feed is closed, then quotes again 5 min after it reopens", () => {
    const c = vmCfg();
    const start = vmRun(c, [
      { type: "tick", at: 0, market: M, price: "180.00" },
      book(3_000, "179.98", "180.02"),
    ]).s;
    const closedAt = 10_000;
    const r = vmRun(
      c,
      [
        { type: "timer", at: closedAt, feed: "closed" },
        { type: "timer", at: closedAt + 3_000, feed: "closed" },
        { type: "timer", at: closedAt + 60_000, feed: "open" },
        { type: "timer", at: closedAt + 60_000 + ONDO_FEED_WINDOW.afterMs - 1_000, feed: "open" },
        book(closedAt + 60_000 + ONDO_FEED_WINDOW.afterMs, "181.00", "181.04"),
      ],
      ondoCtx,
      start,
    );
    const [pull, again, reopened, early, back] = r.all;
    expect(pull?.filter((a) => a.type === "cancel").length).toBe(2);
    expect(pull?.find((a) => a.type === "log")).toMatchObject({ decision: VM_QUOTES_PAUSED });
    expect(again).toEqual([]);
    expect(reopened?.some((a) => a.type === "place")).toBe(false);
    expect(early?.some((a) => a.type === "place")).toBe(false);
    expect(back?.filter((a) => a.type === "place").length).toBe(2);
    expect(back?.find((a) => a.type === "log")).toMatchObject({ decision: VM_QUOTES_RESUMED });
    expect(vmQuotesPaused(r.s)).toBeNull();
  });

  it("treats an unknown feed as closed", () => {
    const c = vmCfg();
    const { s, all } = vmRun(c, [
      { type: "tick", at: 0, market: M, price: "180.00" },
      { type: "timer", at: 1_000, feed: "unknown" },
    ]);
    expect(vmQuotesPaused(s)).toEqual({ since: 1_000 });
    expect((all[1] ?? []).some((a) => a.type === "place")).toBe(false);
  });
});

// --- Volume Builder ---

const vfCfg = (over: Partial<VolumeFarmConfig> = {}): VolumeFarmConfig =>
  volumeFarmSchema.parse({
    market: M,
    leverage: 2,
    marginMode: "cross",
    orderSizeMinUsd: "20",
    orderSizeMaxUsd: "20",
    minHoldSecs: 10,
    maxHoldSecs: 10,
    maxLoss: "30",
    weeklyCostCap: "1",
    ...over,
  });

describe("Volume Builder weekly cost cap on Ondo", () => {
  const vfCtx: StepContext = { ...sodexCtx, botId: "ondo-vf" };
  const tue = Date.UTC(2026, 11, 8, 1);

  it("adds fill fees to the current reward week and resets the next week", () => {
    const s = { week: { start: ondoWeekStart(tue), fees: "0.7" } };
    expect(farmWeekFees(s, tue)).toBe("0.7");
    expect(farmWeekFees(s, ondoNextWeekStart(tue))).toBe("0");
    expect(farmWeekFees({}, tue)).toBe("0");
  });

  it("pauses with WEEKLY_COST_CAP before a new trade once the week's fees reach the cap", () => {
    const c = vfCfg();
    const s0 = {
      ...volumeFarm.initialState(c),
      week: { start: ondoWeekStart(tue), fees: "1.0" },
    };
    const r = volumeFarm.step(c, s0, { type: "timer", at: tue }, vfCtx);
    expect(r.actions).toContainEqual({ type: "pause", reason: ReasonCode.weeklyCostCap });
    expect(r.actions.find((a) => a.type === "log")).toMatchObject({
      decision: VF_WEEKLY_CAP_DECISION,
    });
    expect(r.actions.some((a) => a.type === "place")).toBe(false);
    // Waiting for the engine to pause: no second pause or log.
    const again = volumeFarm.step(c, r.state, { type: "timer", at: tue + 1_000 }, vfCtx);
    expect(again.actions).toEqual([]);
    // Resume re-arms the check.
    const resumed = volumeFarm.step(
      c,
      again.state,
      { type: "resumed", at: tue + 2_000, prices: {} },
      vfCtx,
    );
    expect(resumed.state.weekCapPaused).toBe(false);
    const next = volumeFarm.step(c, resumed.state, { type: "timer", at: tue + 3_000 }, vfCtx);
    expect(next.actions).toContainEqual({ type: "pause", reason: ReasonCode.weeklyCostCap });
  });

  it("does not pause below the cap, nor in a new week", () => {
    const c = vfCfg();
    const below = {
      ...volumeFarm.initialState(c),
      week: { start: ondoWeekStart(tue), fees: "0.99" },
    };
    expect(
      volumeFarm
        .step(c, below, { type: "timer", at: tue }, vfCtx)
        .actions.some((a) => a.type === "pause"),
    ).toBe(false);
    const old = { ...volumeFarm.initialState(c), week: { start: ondoWeekStart(tue), fees: "5" } };
    expect(
      volumeFarm
        .step(c, old, { type: "timer", at: ondoNextWeekStart(tue) }, vfCtx)
        .actions.some((a) => a.type === "pause"),
    ).toBe(false);
  });

  it("books gross fees of each fill into the week only when a cap is set", () => {
    const c = vfCfg();
    const s0 = volumeFarm.initialState(c);
    const id = clOrdId(vfCtx.botId, vfCtx.version, "vf:1:entry");
    const withOrder = {
      ...s0,
      phase: "entering" as const,
      entry: { id, placedAt: tue, taker: false },
      orders: { [id]: { kind: "entry" as const, side: "buy" as const, qty: "0.111", filled: "0" } },
    };
    const fill: StrategyEvent = {
      type: "fill",
      at: tue + 500,
      clOrdID: id,
      price: "180",
      quantity: "0.111",
      fee: "0.0038",
    };
    const r = volumeFarm.step(c, withOrder, fill, vfCtx);
    expect(r.state.week).toEqual({ start: ondoWeekStart(tue), fees: "0.0038" });
    const noCap = { ...c };
    delete noCap.weeklyCostCap;
    const r2 = volumeFarm.step(noCap, withOrder, fill, vfCtx);
    expect(r2.state.week).toBeUndefined();
  });
});
