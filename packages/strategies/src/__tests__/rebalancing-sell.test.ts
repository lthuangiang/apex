import { dec } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { clOrdId } from "../core/ids";
import type { BookTop, StepContext, StrategyAction, StrategyEvent } from "../core/types";
import {
  applyRebalancingVersion,
  rebalancing,
  SELL_MAX_MS,
  type RebalancingState,
} from "../rebalancing";
import { rebalancingSchema, type RebalancingConfig } from "../rebalancing/schema";
import { isDust, sellSize, SELL_REJECT_WAIT_MS, SELL_WAIT_UNKNOWN } from "../rebalancing/sell";

// #615 PR2 (DEC-409): "Sell and stop" của Stock Index. Hàm thuần, thời gian / giá / sổ lệnh cố định.

const rules = { tickSize: "0.01", stepSize: "0.01", minQuantity: "0.01", minNotional: "5" };
const ctx: StepContext = {
  botId: "bot-index",
  version: 3,
  feeRate: "0",
  rules: { vNVDA_vUSDC: rules, vAAPL_vUSDC: rules },
};
const T0 = Date.UTC(2026, 10, 30, 2, 0);
const MIN = 60_000;

/** Sổ: bid đúng bằng `bid`, `bidNotional` 10 mức phía mua. */
const book = (bid: string, bidNotional = "1000"): BookTop => ({
  bid,
  ask: dec(bid).mul("1.01").toString(),
  bidNotional,
  askNotional: "1000000",
});

const cfg = (): RebalancingConfig =>
  rebalancingSchema.parse({
    quoteAsset: "USDC",
    assets: [
      { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "60" },
      { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "40" },
    ],
    rebalanceWhen: "threshold",
    thresholdPct: "5",
    investment: "1000",
    maxTradePct: "100",
    stopBelow: "500",
  });

function held(holdings: Record<string, string>): RebalancingState {
  return {
    ...rebalancing.initialState(cfg()),
    phase: "running",
    round: 1,
    lastRebalanceAt: T0 - MIN,
    prices: { vNVDA_vUSDC: "100", vAAPL_vUSDC: "50" },
    holdings: { NVDA: "0", AAPL: "0", ...holdings },
    cash: "0",
  };
}

const timer = (at: number, books?: Record<string, BookTop | null>): StrategyEvent =>
  books === undefined ? { type: "timer", at } : { type: "timer", at, books };
const BOOKS = { vNVDA_vUSDC: book("100"), vAAPL_vUSDC: book("50") };

const places = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "place" ? [x.order] : []));
const logs = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "log" ? [{ decision: x.decision, why: x.why }] : []));

function step(s: RebalancingState, e: StrategyEvent) {
  return rebalancing.step(cfg(), s, e, ctx);
}

/** sellStop rồi một timer có sổ. */
function startAndTick(s: RebalancingState, books: Record<string, BookTop | null> = BOOKS) {
  const a = step(s, { type: "sellStop", at: T0 });
  return step(a.state, timer(T0 + MIN, books));
}

describe("sellSize (DEC-409)", () => {
  it("sells min(holding, 25% of the 10-level bid notional) at bid × (1 − 0.3%) rounded up", () => {
    // 25% × 1000 / 100 = 2.5 NVDA; giá 100 × 0.997 = 99.70.
    expect(sellSize("10", book("100"), rules, null)).toEqual({
      kind: "sell",
      price: "99.7",
      quantity: "2.5",
    });
    // Giữ ít hơn trần: bán hết.
    expect(sellSize("1.2", book("100"), rules, null)).toEqual({
      kind: "sell",
      price: "99.7",
      quantity: "1.2",
    });
    // Giá làm tròn LÊN theo tick: 33.33 × 0.997 = 33.23001 → 33.24.
    const r = sellSize("100", book("33.33"), rules, null);
    expect(r.kind === "sell" ? r.price : null).toBe("33.24");
  });

  it("rounds the size down to the step size", () => {
    // 25% × 1027 / 100 = 2.5675 → 2.56.
    const r = sellSize("10", book("100", "1027"), rules, null);
    expect(r.kind === "sell" ? r.quantity : null).toBe("2.56");
  });

  it("never leaves an unsellable remainder when one minimum size less avoids it", () => {
    // Trần 2.5; giữ 2.53 → còn 0.03 (≈ 3 vUSDC < 5) là phần lẻ. Bớt đúng một khối lượng tối thiểu (0.06) để lần sau
    // bán nốt: 2.47 bây giờ, 0.06 lần sau.
    const r = sellSize("2.53", book("100"), rules, null);
    expect(r).toEqual({ kind: "sell", price: "99.7", quantity: "2.47" });
  });

  it("is dust below SoDEX's minimum after rounding, and waits on an empty or thin book", () => {
    expect(sellSize("0.04", book("100"), rules, null)).toEqual({ kind: "dust" });
    expect(sellSize("0.009", book("100"), rules, null)).toEqual({ kind: "dust" });
    expect(sellSize("3", null, rules, "100")).toEqual({ kind: "wait", reason: "no_bids" });
    // Không có sổ, không có giá: không đoán là phần lẻ.
    expect(sellSize("0.04", null, rules, null)).toEqual({ kind: "wait", reason: "no_bids" });
    expect(sellSize("0.04", null, rules, "100")).toEqual({ kind: "dust" });
    // 25% × 16 = 4 vUSDC < 5.
    expect(sellSize("3", book("100", "16"), rules, null)).toEqual({ kind: "wait", reason: "thin" });
    expect(isDust("0", null, rules)).toBe(true);
  });
});

describe("S6 Sell and stop (DEC-409)", () => {
  it("places one IOC sell per stock each 60 s timer, tagged close:sell:<asset>:<n>", () => {
    const r = startAndTick(held({ NVDA: "10", AAPL: "4" }));
    const o = places(r.actions);
    expect(o).toHaveLength(2);
    expect(o[0]).toMatchObject({
      clOrdID: clOrdId("bot-index", 3, "close:sell:NVDA:1"),
      market: "vNVDA_vUSDC",
      engine: "spot",
      side: "sell",
      type: "limit",
      timeInForce: "IOC",
      reduceOnly: false,
      price: "99.7",
      quantity: "2.5",
      tag: "close:sell:NVDA:1",
    });
    // AAPL: 25% × 1000 / 50 = 5 > 4 đang giữ → bán hết 4.
    expect(o[1]).toMatchObject({ tag: "close:sell:AAPL:1", quantity: "4", price: "49.85" });
    expect(r.state.sell?.status).toBe("selling");
  });

  it("does nothing on timers without a fresh order book", () => {
    const a = step(held({ NVDA: "10" }), { type: "sellStop", at: T0 });
    const r = step(a.state, timer(T0 + 5_000));
    expect(r.actions).toEqual([]);
  });

  it("never sells more than the bot holds in total", () => {
    let s = startAndTick(held({ NVDA: "1.234" }), {
      vNVDA_vUSDC: book("100", "100000"),
      vAAPL_vUSDC: book("50"),
    }).state;
    const id = Object.keys(s.pending)[0] ?? "";
    expect(s.pending[id]?.qty).toBe("1.23");
    s = step(s, {
      type: "fill",
      at: T0 + MIN + 1,
      clOrdID: id,
      price: "99.7",
      quantity: "1.23",
      fee: "0",
    }).state;
    expect(s.holdings.NVDA).toBe("0.004");
    // Phần còn lại là phần lẻ: không đặt thêm, xong.
    expect(s.sell?.status).toBe("done");
  });

  it("an in-flight or unknown sell blocks the next part of that stock until the engine reports it", () => {
    const first = startAndTick(held({ NVDA: "10", AAPL: "4" }));
    const nvda = clOrdId("bot-index", 3, "close:sell:NVDA:1");
    // Không có orderDone (lệnh còn unknown chờ đối soát): kể cả sau 10 phút, NVDA không có lệnh thứ hai.
    const later = step(first.state, timer(T0 + 11 * MIN, BOOKS));
    expect(places(later.actions).map((o) => o.tag)).toEqual([]);
    expect(later.state.pending[nvda]).toBeDefined();
    // Engine báo xong (đã đối soát): phần kế đi ở nhịp sau.
    const done = step(later.state, { type: "orderDone", at: T0 + 11 * MIN, clOrdID: nvda });
    const next = step(done.state, timer(T0 + 12 * MIN, BOOKS));
    expect(places(next.actions).map((o) => o.tag)).toEqual(["close:sell:NVDA:2"]);
  });

  it("logs Selling with what is left after each filled part", () => {
    const first = startAndTick(held({ NVDA: "10" }));
    const nvda = clOrdId("bot-index", 3, "close:sell:NVDA:1");
    const r = step(first.state, {
      type: "fill",
      at: T0 + MIN + 1,
      clOrdID: nvda,
      price: "99.7",
      quantity: "2.5",
      fee: "0.1",
    });
    expect(logs(r.actions)).toEqual([{ decision: "Selling", why: "NVDA: sold 2.5; 7.5 left." }]);
    expect(r.state.sell?.proceeds).toBe("249.15");
    expect(r.state.cash).toBe("249.15");
  });

  it("a stock with no bids waits (logged once) while the others keep selling", () => {
    const books = { vNVDA_vUSDC: null, vAAPL_vUSDC: book("50") };
    const r = startAndTick(held({ NVDA: "10", AAPL: "4" }), books);
    expect(places(r.actions).map((o) => o.tag)).toEqual(["close:sell:AAPL:1"]);
    expect(logs(r.actions)).toEqual([
      {
        decision: "Waiting: no bids",
        why: "NVDA: the order book has no bids right now. Other stocks keep selling.",
      },
    ]);
    const again = step(r.state, timer(T0 + 2 * MIN, books));
    expect(logs(again.actions)).toEqual([]);
    // Sổ có lại: NVDA bán tiếp.
    const back = step(again.state, timer(T0 + 3 * MIN, BOOKS));
    expect(places(back.actions).map((o) => o.tag)).toEqual(["close:sell:NVDA:1"]);
  });

  it("ends with Sold and stopped when only dust below SoDEX's minimum is left", () => {
    const first = startAndTick(held({ NVDA: "2.53", AAPL: "0.05" }));
    const nvda = clOrdId("bot-index", 3, "close:sell:NVDA:1");
    expect(places(first.actions).map((o) => o.quantity)).toEqual(["2.47"]);
    let s = step(first.state, {
      type: "fill",
      at: T0 + MIN + 1,
      clOrdID: nvda,
      price: "99.7",
      quantity: "2.47",
      fee: "0",
    }).state;
    const second = step(s, timer(T0 + 2 * MIN, BOOKS));
    const id2 = clOrdId("bot-index", 3, "close:sell:NVDA:2");
    expect(places(second.actions)).toMatchObject([{ tag: "close:sell:NVDA:2", quantity: "0.06" }]);
    const last = step(second.state, {
      type: "fill",
      at: T0 + 2 * MIN + 1,
      clOrdID: id2,
      price: "99.7",
      quantity: "0.06",
      fee: "0",
    });
    s = last.state;
    expect(logs(last.actions)).toEqual([
      { decision: "Selling", why: "NVDA: sold 0.06; 0 left." },
      {
        decision: "Sold and stopped",
        why: "252.24 vUSDC back in Spot. 0.05 AAPL left below SoDEX's minimum.",
      },
    ]);
    expect(s.sell).toMatchObject({ status: "done", outcome: "sold" });
    expect(s.phase).toBe("halted");
    expect(last.actions.some((a) => a.type === "stop" || a.type === "pause")).toBe(false);
  });

  it("finishes at once when the bot holds nothing", () => {
    const r = step(held({}), { type: "sellStop", at: T0 });
    expect(logs(r.actions)).toEqual([
      { decision: "Sold and stopped", why: "0.00 vUSDC back in Spot." },
    ]);
    expect(r.state.sell?.status).toBe("done");
  });

  it("stops after 24 hours, keeps the rest in Spot, sets Needs attention and says what is unsold", () => {
    const books = { vNVDA_vUSDC: null, vAAPL_vUSDC: null };
    const s = startAndTick(held({ NVDA: "10", AAPL: "4" }), books).state;
    const r = step(s, timer(T0 + SELL_MAX_MS, books));
    expect(places(r.actions)).toEqual([]);
    expect(logs(r.actions)).toEqual([
      {
        decision: "Stopped before selling everything",
        why: "0.00 vUSDC back in Spot. Not sold, still in your SoDEX Spot: 10 NVDA, 4 AAPL. Selling stopped after 24 hours.",
      },
    ]);
    expect(r.actions).toContainEqual({ type: "flag", needsAttention: true });
    expect(r.state.sell).toMatchObject({ status: "done", outcome: "unsold" });
  });

  it("at 24 hours waits for sells still in flight before it ends (bounded)", () => {
    const s = startAndTick(held({ NVDA: "10" })).state;
    const wait = step(s, timer(T0 + SELL_MAX_MS, BOOKS));
    expect(wait.actions).toEqual([]);
    expect(wait.state.sell?.status).toBe("selling");
    const end = step(wait.state, timer(T0 + SELL_MAX_MS + 15 * MIN, BOOKS));
    expect(end.state.sell?.status).toBe("done");
  });

  it("a rejected sell never pauses; the stock waits, retries, then gives up after 3 rejects", () => {
    let s = startAndTick(held({ NVDA: "10" })).state;
    let at = T0 + MIN;
    for (let k = 1; k <= 3; k++) {
      const id = clOrdId("bot-index", 3, `close:sell:NVDA:${String(k)}`);
      const r = step(s, { type: "orderReject", at, clOrdID: id, code: "REJECTED", sodex: true });
      expect(r.actions.some((a) => a.type === "pause" || a.type === "stop")).toBe(false);
      s = r.state;
      if (k === 3) {
        expect(logs(r.actions)).toEqual([
          {
            decision: "Stopped before selling everything",
            why: "0.00 vUSDC back in Spot. Not sold, still in your SoDEX Spot: 10 NVDA. SoDEX rejected the sell orders for NVDA.",
          },
        ]);
        expect(s.sell?.outcome).toBe("unsold");
        break;
      }
      // Trong lúc chờ: không đặt lại.
      expect(places(step(s, timer(at + MIN, BOOKS)).actions)).toEqual([]);
      at += SELL_REJECT_WAIT_MS;
      const retry = step(s, timer(at, BOOKS));
      expect(places(retry.actions).map((o) => o.tag)).toEqual([`close:sell:NVDA:${String(k + 1)}`]);
      s = retry.state;
    }
  });

  it("ignores stop loss / take profit, resumed and repeated sellStop while selling", () => {
    const s = startAndTick(held({ NVDA: "10" })).state;
    const id = clOrdId("bot-index", 3, "close:sell:NVDA:1");
    // Giá trị danh mục dưới stopBelow (500) sau fill ở giá thấp: không có lệnh stop.
    const low = step(s, {
      type: "fill",
      at: T0 + MIN + 1,
      clOrdID: id,
      price: "1",
      quantity: "1",
      fee: "0",
    });
    expect(low.actions.some((a) => a.type === "stop")).toBe(false);
    expect(step(low.state, { type: "resumed", at: T0, prices: {} }).actions).toEqual([]);
    const twice = step(low.state, { type: "sellStop", at: T0 + 2 * MIN });
    expect(twice.state).toBe(low.state);
  });

  it("does not apply a new version while selling", () => {
    const s = startAndTick(held({ NVDA: "10" })).state;
    const settled = { ...s, pending: {} };
    expect(applyRebalancingVersion(cfg(), settled)).toBeNull();
  });

  it("books late fills after it is done, without new orders or lines", () => {
    const first = startAndTick(held({ NVDA: "10" }), {
      vNVDA_vUSDC: book("100"),
      vAAPL_vUSDC: book("50"),
    });
    const id = clOrdId("bot-index", 3, "close:sell:NVDA:1");
    const ended = step(first.state, timer(T0 + SELL_MAX_MS + 15 * MIN, BOOKS)).state;
    expect(ended.sell?.status).toBe("done");
    const late = step(ended, {
      type: "fill",
      at: T0 + SELL_MAX_MS + 16 * MIN,
      clOrdID: id,
      price: "99.7",
      quantity: "1",
      fee: "0",
    });
    expect(late.actions).toEqual([]);
    expect(late.state.holdings.NVDA).toBe("9");
    expect(step(late.state, timer(T0 + SELL_MAX_MS + 17 * MIN, BOOKS)).actions).toEqual([]);
  });

  // ── DEC-416 (#635 mục 4) ──────────────────────────────────────────────────────────────────────────────────────────

  it("sells from the bid side when the ask side is empty (engine sends bids only)", () => {
    const a = step(held({ NVDA: "10" }), { type: "sellStop", at: T0 });
    const r = step(a.state, {
      type: "timer",
      at: T0 + MIN,
      books: { vNVDA_vUSDC: null, vAAPL_vUSDC: book("50") },
      bids: { vNVDA_vUSDC: { bid: "100", bidNotional: "1000" } },
    });
    // 25% × 1000 / 100 = 2.5 ở 100 × 0.997 = 99.7.
    expect(places(r.actions).map((o) => [o.tag, o.quantity, o.price])).toEqual([
      ["close:sell:NVDA:1", "2.5", "99.7"],
    ]);
    expect(logs(r.actions)).toEqual([]);
  });

  it("a HALT market waits (logged once) without counting a reject, then sells when trading resumes", () => {
    const halted = {
      ...ctx,
      rules: { ...ctx.rules, vNVDA_vUSDC: { ...rules, status: "HALT" as const } },
    };
    const a = rebalancing.step(cfg(), held({ NVDA: "10" }), { type: "sellStop", at: T0 }, halted);
    const r = rebalancing.step(cfg(), a.state, timer(T0 + MIN, BOOKS), halted);
    expect(places(r.actions)).toEqual([]);
    expect(logs(r.actions)).toEqual([
      {
        decision: "Waiting: trading paused",
        why: "NVDA: SoDEX has paused trading in this stock. Selling goes on when it reopens. Other stocks keep selling.",
      },
    ]);
    expect(r.state.sell?.rejects).toEqual({});
    let s = r.state;
    for (let k = 2; k <= 10; k++) {
      const again = rebalancing.step(cfg(), s, timer(T0 + k * MIN, BOOKS), halted);
      expect(again.actions).toEqual([]);
      s = again.state;
    }
    expect(s.sell?.status).toBe("selling");
    const trading = {
      ...ctx,
      rules: { ...ctx.rules, vNVDA_vUSDC: { ...rules, status: "TRADING" as const } },
    };
    const back = rebalancing.step(cfg(), s, timer(T0 + 11 * MIN, BOOKS), trading);
    expect(places(back.actions).map((o) => o.tag)).toEqual(["close:sell:NVDA:1"]);
  });

  it("a DeskLabs-internal reject waits and retries but never counts toward the 3-reject give-up", () => {
    let s = startAndTick(held({ NVDA: "10" })).state;
    let at = T0 + MIN;
    for (let k = 1; k <= 5; k++) {
      const id = clOrdId("bot-index", 3, `close:sell:NVDA:${String(k)}`);
      const r = step(s, { type: "orderReject", at, clOrdID: id, code: "SELF_TRADE_BLOCKED" });
      expect(r.actions).toEqual([]);
      s = r.state;
      expect(s.sell?.rejects.NVDA ?? 0).toBe(0);
      expect(s.sell?.status).toBe("selling");
      at += SELL_REJECT_WAIT_MS;
      const retry = step(s, timer(at, BOOKS));
      expect(places(retry.actions).map((o) => o.tag)).toEqual([`close:sell:NVDA:${String(k + 1)}`]);
      s = retry.state;
    }
  });

  it("an engine hold for an earlier unknown order logs one line, counts no reject, and clears once a sell goes out", () => {
    let s = startAndTick(held({ NVDA: "10" })).state;
    const wait = {
      decision: "Waiting: earlier order",
      why: "NVDA: waiting for an earlier order on vNVDA_vUSDC to settle. Other stocks keep selling.",
    };
    let at = T0 + MIN;
    const lines: { decision: string; why: string }[] = [];
    for (let k = 1; k <= 4; k++) {
      const id = clOrdId("bot-index", 3, `close:sell:NVDA:${String(k)}`);
      const r = step(s, { type: "orderReject", at, clOrdID: id, code: SELL_WAIT_UNKNOWN });
      lines.push(...logs(r.actions));
      s = r.state;
      // Thử lại ngay nhịp sau, không chờ 5 phút; Decisions không lặp.
      at += MIN;
      const next = step(s, timer(at, BOOKS));
      expect(places(next.actions).map((o) => o.tag)).toEqual([`close:sell:NVDA:${String(k + 1)}`]);
      lines.push(...logs(next.actions));
      s = next.state;
    }
    expect(lines).toEqual([wait]);
    expect(s.sell?.rejects.NVDA ?? 0).toBe(0);
    // Lệnh bán thật đi (SoDEX nhận, IOC không khớp): hết đợt chờ, lần giữ sau ghi lại một dòng.
    const done = step(s, {
      type: "orderDone",
      at,
      clOrdID: clOrdId("bot-index", 3, "close:sell:NVDA:5"),
    });
    expect(done.state.sell?.waiting.NVDA).toBeUndefined();
    const t = step(done.state, timer(at + MIN, BOOKS));
    const held2 = step(t.state, {
      type: "orderReject",
      at: at + MIN,
      clOrdID: clOrdId("bot-index", 3, "close:sell:NVDA:6"),
      code: SELL_WAIT_UNKNOWN,
    });
    expect(logs(held2.actions)).toEqual([wait]);
  });
});
