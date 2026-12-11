import { hedgeConfigSchema, ReasonCode, type HedgeConfig } from "@drift/shared";
import { describe, expect, it } from "vitest";

import type { OrderIntent, StepContext, StrategyAction, StrategyEvent } from "../core/types";
import {
  HEDGE_PRICE_FRESH_MS,
  HEDGE_VENUE_DOWN_MS,
  HEDGE_VENUE_WAIT_MAX_MS,
  initialHedgeState,
  stepHedge,
  type HedgeState,
  type HedgeVenueHealth,
} from "../index";

// H6c (#728): bước chiến lược của Hedge `two_exchanges` (DEC-439). Leg A = SoDEX `BTC-USD`, leg B = Ondo Perps `BTC-USD.P`.

const S = "BTC-USD";
const O = "BTC-USD.P";
const rules = { tickSize: "0.01", stepSize: "0.001", minQuantity: "0.001", minNotional: "5" };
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

describe("hedge two_exchanges venue waiting (DEC-444, replaces the hard pause of DEC-439 item 5)", () => {
  /** Sức khoẻ: SoDEX ổn; Ondo theo tham số. Giá hai sàn mới ở `at`. */
  const health = (
    at: number,
    ondo: Partial<HedgeVenueHealth> = {},
  ): Record<"sodex" | "ondo", HedgeVenueHealth> => ({
    sodex: { restFailingSince: null, priceAt: at, restOkAt: at },
    ondo: { restFailingSince: null, priceAt: at, wsDownSince: null, restOkAt: at, ...ondo },
  });
  const at = (run: Run, now: number, ondo: Partial<HedgeVenueHealth> = {}) => {
    run.ctx = { ...baseCtx, venueHealth: { health: health(now, ondo), watchSince: 0 } };
    return run.timer(now);
  };
  /** Một phần (200 = 200): vào đủ hai leg là giữ. */
  const holding = (holdMin = 10) => {
    const run = new Run(cfg({ sizeUsdc: "200", holdMinMin: holdMin, holdMaxMin: holdMin }));
    run.ctx = { ...baseCtx, venueHealth: { health: health(0), watchSince: 0 } };
    run.prices(0, "100", "100.1");
    const a = run.timer(1);
    const inA = byTag(a, "in1:A");
    const inB = byTag(a, "in1:B");
    run.fill(inA, 2);
    run.fill(inB, 3);
    expect(run.state.phase).toBe("holding");
    return { run, inA, inB };
  };
  /** Ondo trả lỗi REST từ `from` (DEC-442 đã tính đủ 3 lần thử). */
  const ondoDown = (from: number) => ({ restFailingSince: from, restFailing: true, restOkAt: 0 });
  const sync = (run: Run, now: number, a: string, b: string) => {
    run.step({ type: "positionSync", at: now, market: S, size: a, entryPrice: "100" });
    run.step({ type: "positionSync", at: now, market: O, size: b, entryPrice: "100" });
  };

  it("Ondo answering 521 for 47 s: no pause, no new orders while waiting, then continues by itself", () => {
    const { run, inA, inB } = holding();
    const all: StrategyAction[] = [];
    // 1 s → 31 s: lỗi chưa đủ 30 s (engine chưa báo `restFailingSince` đủ lâu): không có gì.
    for (let t = 1_000; t < 31_000; t += 1_000) all.push(...at(run, t, ondoDown(1_000)));
    expect(run.state.venueWaiting ?? null).toBeNull();
    const enter = at(run, 31_000, ondoDown(1_000));
    expect(logs(enter)).toEqual([
      "Waiting: Ondo Perps is not responding. | No new slices; stop loss and take profit stay on each exchange.",
    ]);
    expect(enter.filter((x) => x.type === "pause" || x.type === "flag")).toEqual([]);
    expect(run.state.venueWaiting).toMatchObject({ venue: "ondo", cause: "rest", since: 31_000 });
    // Còn lỗi tới 48 s: dòng chờ không lặp, không lệnh nào.
    const during: StrategyAction[] = [];
    for (let t = 32_000; t < 48_000; t += 1_000) during.push(...at(run, t, ondoDown(1_000)));
    expect(during.filter((x) => x.type !== "log")).toEqual([]);
    expect(logs(during)).toEqual([]);
    // 48 s: Ondo trả lời lại. Cần 30 s liên tục và một cặp vị thế thật đọc sau lúc đó.
    for (let t = 48_000; t < 78_000; t += 1_000) {
      if (t === 60_000) sync(run, t, inA.quantity, `-${inB.quantity}`);
      const r = at(run, t);
      expect(r.filter((x) => x.type !== "log")).toEqual([]);
      expect(logs(r)).toEqual([]);
    }
    const back = at(run, 78_000);
    expect(logs(back)[0]).toBe(
      "Ondo Perps is back. Continuing. | Both exchanges answered for 30 s and the open legs match the bot's records.",
    );
    expect(run.state.venueWaiting).toBeNull();
    expect(run.state.phase).toBe("holding");
    expect([...all, ...enter, ...during, ...back].filter((x) => x.type === "pause")).toEqual([]);
  });

  it("cancels the open slice orders, keeps stops and never closes a leg when a wait starts mid-entry", () => {
    const run = new Run();
    run.ctx = { ...baseCtx, venueHealth: { health: health(0), watchSince: 0 } };
    run.prices(0, "100", "100.1");
    const a = run.timer(1);
    expect(run.fill(byTag(a, "in1:A"), 2)).toEqual([]);
    const r = at(run, 40_000, ondoDown(40_000 - HEDGE_VENUE_DOWN_MS));
    expect(cancels(r)).toEqual([byTag(a, "in1:B").clOrdID]);
    expect(places(r)).toEqual([]);
    expect(r.filter((x) => x.type === "stop" || x.type === "pause")).toEqual([]);
    expect(run.state.phase).toBe("entering");
    expect(run.state.slice).toBeNull();
    // Sàn về, sổ cái leg A long, Ondo phẳng: khớp sổ cái → giữ phần đã vào như Resume.
    run.step({ type: "orderDone", at: 40_500, clOrdID: byTag(a, "in1:B").clOrdID });
    sync(run, 50_000, byTag(a, "in1:A").quantity, "0");
    for (let t = 41_000; t < 71_000; t += 1_000) at(run, t);
    const back = at(run, 71_000);
    expect(logs(back)[0]).toMatch(/^Ondo Perps is back\. Continuing\./);
    expect(run.state.phase).toBe("holding");
  });

  it("waits on a dropped Ondo live order connection and needs it logged in again before continuing", () => {
    const { run, inA, inB } = holding();
    const enter = at(run, 31_000, { wsDownSince: 1_000 });
    expect(logs(enter)[0]).toMatch(/^Waiting: Ondo Perps is not responding\./);
    expect(run.state.venueWaiting).toMatchObject({ cause: "ws" });
    sync(run, 40_000, inA.quantity, `-${inB.quantity}`);
    // REST và giá ổn nhưng WS chưa login lại: không chạy tiếp.
    for (let t = 32_000; t < 80_000; t += 1_000)
      expect(logs(at(run, t, { wsDownSince: 1_000 }))).toEqual([]);
    expect(run.state.venueWaiting).not.toBeNull();
  });

  it("waits up to 15 minutes, then pauses HEDGE_VENUE_DOWN with Needs attention", () => {
    const { run } = holding(60);
    at(run, 31_000, ondoDown(1_000));
    for (let t = 60_000; t < 31_000 + HEDGE_VENUE_WAIT_MAX_MS; t += 60_000)
      expect(at(run, t, ondoDown(1_000)).filter((x) => x.type === "pause")).toEqual([]);
    const r = at(run, 31_000 + HEDGE_VENUE_WAIT_MAX_MS, ondoDown(1_000));
    expect(r.slice(-2)).toEqual([
      { type: "flag", needsAttention: true },
      { type: "pause", reason: ReasonCode.hedgeVenueDown },
    ]);
    expect(logs(r)).toEqual([
      "Paused: one exchange is not responding. | Ondo Perps didn't answer for 15 min. No new slices. Open legs keep their stop loss and take profit on each exchange. The bot resumes when you press Resume.",
    ]);
    expect(run.state.phase).toBe("halted");
    expect(run.state.venueDown).toEqual({ venue: "ondo", cause: "rest" });
    expect(run.state.venueWaiting).toBeNull();
    expect(at(run, 32_000 + HEDGE_VENUE_WAIT_MAX_MS).filter((x) => x.type === "pause")).toEqual([]);
    // Resume tay như cũ.
    run.step({ type: "resumed", at: 33_000 + HEDGE_VENUE_WAIT_MAX_MS, prices: {} });
    expect(run.state.phase).toBe("holding");
  });

  it("closes the round right away when the hold time ended during the wait", () => {
    const { run, inA, inB } = holding(1);
    at(run, 31_000, ondoDown(1_000));
    // Hết giờ giữ (60 s) trong lúc chờ: không ra theo phần.
    for (let t = 32_000; t < 90_000; t += 1_000)
      expect(places(at(run, t, ondoDown(1_000)))).toEqual([]);
    expect(run.state.phase).toBe("holding");
    sync(run, 100_000, inA.quantity, `-${inB.quantity}`);
    for (let t = 90_000; t < 120_000; t += 1_000) at(run, t);
    const back = at(run, 120_000);
    expect(logs(back).slice(0, 2)).toEqual([
      "Ondo Perps is back. Continuing. | Both exchanges answered for 30 s and the open legs match the bot's records.",
      "Round 1: closing | The hold time ended while waiting for Ondo Perps. Closing both legs now.",
    ]);
    expect(places(back).map((o) => [o.market, o.type, o.reduceOnly])).toEqual([
      [S, "market", true],
      [O, "market", true],
    ]);
    expect(run.state.phase).toBe("unwinding");
  });

  it("pauses HEDGE_LEGS_MISMATCH when the real positions after the wait differ from the bot's records", () => {
    const { run, inA } = holding();
    at(run, 31_000, ondoDown(1_000));
    // Ondo về, nhưng leg Ondo phẳng trên sàn (đã bị đóng trong lúc chờ).
    for (let t = 48_000; t < 78_000; t += 1_000) at(run, t);
    // Mỗi cặp lần đọc: gom hành động của lần đọc và timer kế (DEC-437 hay DEC-444, bên nào thấy trước). Cặp đầu chưa pause.
    const pair = (t: number) => {
      const out: StrategyAction[] = [];
      for (const [m, size] of [
        [S, inA.quantity],
        [O, "0"],
      ] as const)
        out.push(...run.step({ type: "positionSync", at: t, market: m, size, entryPrice: "100" }));
      return [...out, ...at(run, t + 500)];
    };
    expect(pair(78_000).filter((x) => x.type === "pause")).toEqual([]);
    const r = pair(79_000);
    expect(r.filter((x) => x.type === "pause")).toEqual([
      { type: "pause", reason: ReasonCode.hedgeLegsMismatch },
    ]);
    expect(logs(r).at(-1)).toMatch(/^Paused: legs don’t match\. \| /);
    expect(run.state.venueWaiting ?? null).toBeNull();
  });

  it("stop loss fills during the wait: closes the other leg at once if its exchange is alive", () => {
    // SoDEX đang chờ; SL của leg Ondo (B) khớp → đóng leg SoDEX? Không: SoDEX chết. Ở đây Ondo chờ, SL của leg Ondo khớp
    // (stop gốc của Ondo đóng cả leg) → đóng leg SoDEX ngay vì SoDEX sống; không cờ "one leg".
    const { run } = holding();
    at(run, 31_000, ondoDown(1_000));
    const slB = Object.entries(run.state.orders).find(([, o]) => o.role === "sl" && o.leg === "B");
    if (slB === undefined) throw new Error("no sl B");
    const hit = run.step({
      type: "fill",
      at: 32_000,
      clOrdID: slB[0],
      price: "101",
      quantity: slB[1].qty,
      fee: "0",
    });
    expect(places(hit).map((o) => [o.market, o.type, o.reduceOnly])).toEqual([[S, "market", true]]);
    expect(logs(hit).some((l) => l.startsWith("Only one leg is open"))).toBe(false);
  });

  it("stop loss fills during the wait and the other leg is on the dead exchange: Needs attention at once, keeps retrying", () => {
    const { run } = holding();
    at(run, 31_000, ondoDown(1_000));
    const slA = Object.entries(run.state.orders).find(([, o]) => o.role === "sl" && o.leg === "A");
    if (slA === undefined) throw new Error("no sl A");
    const hit = run.step({
      type: "fill",
      at: 32_000,
      clOrdID: slA[0],
      price: "99",
      quantity: slA[1].qty,
      fee: "0",
    });
    const close = places(hit);
    expect(close.map((o) => [o.market, o.type, o.reduceOnly])).toEqual([[O, "market", true]]);
    expect(hit).toContainEqual({ type: "flag", needsAttention: true });
    expect(logs(hit)).toContain(
      `Only one leg is open | Ondo Perps is not responding, so the bot could not close ${O} yet. It keeps trying. Please check this leg.`,
    );
    // Ondo từ chối mãi: quá 3 lần vẫn không pause, thử lại mỗi 5 s.
    let last = close[0];
    let t = 33_000;
    const sent: number[] = [];
    for (let i = 0; i < 40; i += 1, t += 1_000) {
      if (last !== undefined) {
        const rej = run.step({
          type: "orderReject",
          at: t,
          clOrdID: last.clOrdID,
          code: "TIMEOUT",
        });
        expect(rej.filter((x) => x.type === "pause")).toEqual([]);
        last = places(rej)[0];
        if (last !== undefined) sent.push(t);
      }
      const r = at(run, t + 500, ondoDown(1_000));
      expect(r.filter((x) => x.type === "pause")).toEqual([]);
      const p = places(r)[0];
      if (p !== undefined) {
        last = p;
        sent.push(t + 500);
      }
    }
    expect(run.state.phase).toBe("unwinding");
    expect(sent.length).toBeGreaterThan(5);
  });

  it("resumes flat into idle after a venue down pause", () => {
    const run = new Run();
    run.prices(0, "100", "100.1");
    run.ctx = { ...baseCtx, venueHealth: { health: health(0, ondoDown(0)), watchSince: 0 } };
    run.timer(31_000);
    expect(run.state.venueWaiting).not.toBeNull();
    run.timer(31_000 + HEDGE_VENUE_WAIT_MAX_MS);
    expect(run.state.phase).toBe("halted");
    run.step({ type: "resumed", at: 32_000 + HEDGE_VENUE_WAIT_MAX_MS, prices: {} });
    expect(run.state.phase).toBe("idle");
    expect(run.state.venueWaiting).toBeNull();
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

describe("hedge two_exchanges: no early close while waiting for an exchange (DEC-441 × DEC-444)", () => {
  it("holds even when both legs are up the target, while Ondo is not responding", () => {
    const run = new Run(
      cfg({ sizeUsdc: "200", holdMinMin: 30, holdMaxMin: 30, earlyCloseUsdc: "0.01" }),
    );
    const health = (at: number, ondoFail: boolean): Record<"sodex" | "ondo", HedgeVenueHealth> => ({
      sodex: { restFailingSince: null, priceAt: at, restOkAt: at },
      ondo: ondoFail
        ? {
            restFailingSince: 1_000,
            restFailing: true,
            priceAt: at,
            wsDownSince: null,
            restOkAt: 0,
          }
        : { restFailingSince: null, priceAt: at, wsDownSince: null, restOkAt: at },
    });
    run.ctx = { ...baseCtx, venueHealth: { health: health(0, false), watchSince: 0 } };
    run.prices(0, "100", "100.1");
    const a = run.timer(1);
    run.fill(byTag(a, "in1:A"), 2);
    run.fill(byTag(a, "in1:B"), 3);
    run.ctx = { ...baseCtx, venueHealth: { health: health(31_000, true), watchSince: 0 } };
    run.timer(31_000);
    expect(run.state.venueWaiting).not.toBeNull();
    // Leg long SoDEX lên 5%: đủ target, nhưng đang chờ Ondo.
    for (let t = 70_000; t < 90_000; t += 1_000) {
      run.ctx = { ...baseCtx, venueHealth: { health: health(t, true), watchSince: 0 } };
      const ticks = [
        ...run.step({ type: "tick", at: t, market: S, price: "105" }),
        ...run.step({ type: "tick", at: t, market: O, price: "100.1" }),
      ];
      expect(places([...ticks, ...run.timer(t + 1)])).toEqual([]);
    }
    expect(run.state.phase).toBe("holding");
  });
});
