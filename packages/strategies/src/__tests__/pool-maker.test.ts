import { poolMakerConfigSchema, ReasonCode, type PoolMakerConfig } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { BACKTEST_UNSUPPORTED } from "../backtest";
import type { OrderIntent, StepContext, StrategyAction, StrategyEvent } from "../core/types";
import {
  POOL_BOT_STOPPED,
  POOL_DRIFT,
  POOL_MARGIN_SHORT,
  POOL_MARGIN_WAIT_MS,
  POOL_REFILL_WINDOW_MS,
  poolMaker,
  type PoolMakerState,
} from "../pool-maker";
import { poolBandSample, poolBookShare, poolLevelsView, poolMarginPlan } from "../pool-maker/view";
import { STRATEGIES } from "../registry";
import { meetsMinSize, requirementOf } from "../requirements";

// Pool Bot (DEC-446). Số market (giá, tick, size) là số tròn tự đặt, không phải số thật của sàn.

const M = "TEST-USD.P";
const RULES = { tickSize: "0.01", stepSize: "0.001", minQuantity: "0.001", minNotional: "0" };
const ONDO: StepContext["venueOpts"] = {
  amendMaxBp: 10,
  postOnlyReduceOnly: false,
  restingReduceOnly: false,
  venueName: "Ondo Perps",
};
const ctx: StepContext = {
  botId: "pool-bot",
  version: 1,
  rules: { [M]: RULES },
  feeRate: "0.00019",
  venueOpts: ONDO,
};
const noAmend: StepContext = { ...ctx, venueOpts: { venueName: "Ondo Perps" } };

const T0 = Date.UTC(2026, 11, 12, 10, 0, 0);

const cfg = (over: Record<string, unknown> = {}): PoolMakerConfig =>
  poolMakerConfigSchema.parse({
    market: M,
    levels: [
      { bps: "3", bidUsd: "300", askUsd: "300", orders: 3 },
      { bps: "8", bidUsd: "200", askUsd: "200", orders: 1 },
    ],
    maxInventoryUsd: "5000",
    costBudget: "100",
    ...over,
  });

/** Sổ quanh giá giữa `mid`, spread 2 tick. */
const book = (at: number, mid: string): StrategyEvent => {
  const m = Number(mid);
  return {
    type: "book",
    at,
    market: M,
    bid: (m - 0.01).toFixed(2),
    ask: (m + 0.01).toFixed(2),
  };
};
/** Nhịp đồng hồ kèm sổ REST mới ở giá giữa `mid`. */
const timer = (at: number, mid?: string): StrategyEvent => {
  if (mid === undefined) return { type: "timer", at };
  const m = Number(mid);
  return {
    type: "timer",
    at,
    market: {
      market: M,
      candles: [],
      book: {
        bid: (m - 0.01).toFixed(2),
        ask: (m + 0.01).toFixed(2),
        bidNotional: "0",
        askNotional: "0",
      },
      bookAt: at,
    },
  };
};

class Bot {
  s: PoolMakerState;
  constructor(
    readonly c: PoolMakerConfig,
    readonly cx: StepContext = ctx,
  ) {
    this.s = poolMaker.initialState(c);
  }
  step(e: StrategyEvent): StrategyAction[] {
    const r = poolMaker.step(this.c, this.s, e, this.cx);
    this.s = r.state;
    return r.actions;
  }
  /** Lệnh đang nằm sổ theo (phía, bậc, thứ tự). */
  liveOf(side: "buy" | "sell", level: number | null, index: number | null) {
    const hit = Object.entries(this.s.orders).find(
      ([, o]) => o.status === "live" && o.side === side && o.level === level && o.index === index,
    );
    if (hit === undefined) throw new Error(`no live ${side} ${String(level)}:${String(index)}`);
    return { id: hit[0], ...hit[1] };
  }
  liveIds(): string[] {
    return Object.entries(this.s.orders)
      .filter(([, o]) => o.status === "live")
      .map(([id]) => id);
  }
}

const places = (a: readonly StrategyAction[]): OrderIntent[] =>
  a.flatMap((x) => (x.type === "place" ? [x.order] : []));
const cancels = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "cancel" ? [x.clOrdID] : []));
const amends = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "amend" ? [{ id: x.clOrdID, price: x.price }] : []));
const logs = (a: readonly StrategyAction[]) =>
  a.flatMap((x) => (x.type === "log" ? [{ decision: x.decision, why: x.why }] : []));
const priced = (os: readonly OrderIntent[], side: "buy" | "sell") =>
  os.filter((o) => o.side === side).map((o) => [o.price, o.quantity]);

describe("pool_maker registry", () => {
  it("is a perps strategy without backtest", () => {
    expect(STRATEGIES.pool_maker.engines).toEqual(["perps"]);
    expect(BACKTEST_UNSUPPORTED).toContain("pool_maker");
  });

  it("needs margin for the max inventory and checks every child against the minimum", () => {
    const c = cfg({ leverage: 4, maxInventoryUsd: "1000" });
    expect(requirementOf("pool_maker", c)).toEqual({
      market: M,
      engine: "perps",
      capital: "250",
    });
    expect(meetsMinSize("pool_maker", c, RULES, "1000")).toBe(true);
    expect(meetsMinSize("pool_maker", c, { ...RULES, minNotional: "150" }, "1000")).toBe(false);
  });
});

describe("pool_maker quoting", () => {
  it("waits for a fresh book before placing anything", () => {
    const b = new Bot(cfg());
    expect(b.step(timer(T0))).toEqual([
      {
        type: "log",
        decision: "Waiting",
        why: "Waiting for a fresh Ondo Perps price before placing a post-only order.",
      },
    ]);
    // Một dòng cho mỗi đợt chờ.
    expect(b.step(timer(T0 + 3_000))).toEqual([]);
  });

  it("rests every child post-only, spread from bps − 1 to bps + 1, rounded away from mid", () => {
    const b = new Bot(cfg());
    const a = b.step(book(T0, "1000"));
    const os = places(a);
    expect(os.every((o) => o.timeInForce === "GTX" && o.type === "limit" && !o.reduceOnly)).toBe(
      true,
    );
    expect(priced(os, "buy")).toEqual([
      ["999.8", "0.1"],
      ["999.7", "0.1"],
      ["999.6", "0.1"],
      ["999.2", "0.2"],
    ]);
    expect(priced(os, "sell")).toEqual([
      ["1000.2", "0.099"],
      ["1000.3", "0.099"],
      ["1000.4", "0.099"],
      ["1000.8", "0.199"],
    ]);
    expect(logs(a)).toEqual([
      {
        decision: "Rest levels",
        why: "Mid 1000.00. L1: 3 orders at 2 / 3 / 4 bps, L2: 1 order at 8 bps, both sides.",
      },
    ]);
  });

  it("keeps resting orders while they stay in band and within repriceBps (hysteresis)", () => {
    const b = new Bot(cfg());
    b.step(book(T0, "1000"));
    // Giá giữa đi 0.5 bps: mọi lệnh còn trong band và cách giá đích < 1 bps.
    expect(b.step(timer(T0 + 3_000, "1000.05"))).toEqual([]);
    expect(b.step(book(T0 + 5_000, "1000.05"))).toEqual([]);
  });

  it("re-prices with amend once the mid drifts more than repriceBps", () => {
    const b = new Bot(cfg());
    b.step(book(T0, "1000"));
    const bid = b.liveOf("buy", 0, 0);
    const a = b.step(timer(T0 + 61_000, "1000.2"));
    expect(cancels(a)).toEqual([]);
    expect(places(a)).toEqual([]);
    expect(amends(a)).toHaveLength(8);
    expect(amends(a)).toContainEqual({ id: bid.id, price: "999.99" });
    expect(b.liveOf("buy", 0, 0).price).toBe("999.99");
    expect(logs(a)).toEqual([
      { decision: "Requote", why: "Mid moved 2 bps. Levels moved to stay at 3 / 8 bps." },
    ]);
  });

  it("re-prices a child that leaves its band even when the drift is within repriceBps", () => {
    const b = new Bot(cfg({ repriceBps: "5" }));
    b.step(book(T0, "1000"));
    const kept = [b.liveOf("buy", 0, 0).id, b.liveOf("sell", 0, 2).id];
    const moved = [
      b.liveOf("buy", 0, 1).id, // 999.7: 6 bps from 1000.3, outside 0–5
      b.liveOf("buy", 0, 2).id,
      b.liveOf("buy", 1, 0).id, // 999.2: 11 bps, outside 6–10
      b.liveOf("sell", 0, 0).id, // 1000.2: now below mid
      b.liveOf("sell", 0, 1).id, // 1000.3: at mid
    ];
    const a = b.step(timer(T0 + 3_000, "1000.3"));
    const ids = amends(a).map((x) => x.id);
    for (const id of moved) expect(ids).toContain(id);
    for (const id of kept) expect(ids).not.toContain(id);
  });

  it("falls back to cancel then place when the venue has no amend", () => {
    const b = new Bot(cfg(), noAmend);
    b.step(book(T0, "1000"));
    const old = b.liveOf("buy", 0, 0).id;
    const a = b.step(timer(T0 + 3_000, "1000.2"));
    expect(amends(a)).toEqual([]);
    expect(cancels(a)).toHaveLength(8);
    // Ô còn lệnh đang huỷ: chưa đặt lệnh mới (lệnh cũ vẫn có thể khớp).
    expect(places(a)).toEqual([]);
    expect(b.step(timer(T0 + 6_000, "1000.2"))).toEqual([]);
    for (const id of cancels(a)) b.step({ type: "orderDone", at: T0 + 6_500, clOrdID: id });
    const again = b.step(timer(T0 + 8_000, "1000.2"));
    expect(places(again)).toHaveLength(8);
    expect(b.liveOf("buy", 0, 0).price).toBe("999.99");
    expect(b.liveOf("buy", 0, 0).id).not.toBe(old);
  });

  it("cancels instead of amending when the jump is beyond the venue amend limit", () => {
    const b = new Bot(cfg());
    b.step(book(T0, "1000"));
    // 20 bps > amendMaxBp 10.
    const a = b.step(timer(T0 + 3_000, "1002"));
    expect(amends(a)).toEqual([]);
    expect(cancels(a)).toHaveLength(8);
  });

  it("cancels an order whose amend failed, and quotes again after the venue confirms", () => {
    const b = new Bot(cfg());
    b.step(book(T0, "1000"));
    const { id } = b.liveOf("buy", 0, 0);
    b.step(timer(T0 + 3_000, "1000.2"));
    const a = b.step({
      type: "orderReject",
      at: T0 + 3_100,
      clOrdID: id,
      code: "AMEND_FAILED",
      amendFailed: true,
    });
    expect(cancels(a)).toEqual([id]);
    expect(b.s.orders[id]?.status).toBe("cancelling");
  });
});

describe("pool_maker refills per hour", () => {
  it("pauses a level at its refill cap until the oldest fill ages out", () => {
    const c = cfg({
      levels: [
        { bps: "3", bidUsd: "300", askUsd: "300", orders: 3, refillsPerHour: 2 },
        { bps: "8", bidUsd: "200", askUsd: "200", orders: 1 },
      ],
    });
    const b = new Bot(c);
    b.step(book(T0, "1000"));
    const bid = b.liveOf("buy", 0, 0);
    const ask = b.liveOf("sell", 0, 0);
    const t1 = T0 + 10_000;
    // Khớp một phần hai lần trên cùng một lệnh: tính một lần.
    for (const at of [t1, t1 + 1_000])
      expect(
        logs(
          b.step({
            type: "fill",
            at,
            clOrdID: bid.id,
            price: bid.price,
            quantity: "0.05",
            fee: "0",
          }),
        ),
      ).toEqual([]);
    expect(b.s.refills[0]).toEqual([t1]);
    const a = b.step({
      type: "fill",
      at: t1 + 2_000,
      clOrdID: ask.id,
      price: ask.price,
      quantity: ask.qty,
      fee: "0",
    });
    // Lệnh còn nằm của L1 bị huỷ (bid 2, 3 và ask 2, 3), L2 giữ nguyên.
    expect(cancels(a)).toHaveLength(4);
    expect(logs(a)).toEqual([
      { decision: "L1 paused", why: "L1 paused: 2 refills in the last hour. Resumes 11:00 UTC." },
    ]);
    expect(b.s.pausedUntil[0]).toBe(t1 + POOL_REFILL_WINDOW_MS);
    for (const id of cancels(a)) b.step({ type: "orderDone", at: t1 + 2_500, clOrdID: id });

    const mid = b.step(timer(t1 + 30 * 60_000, "1000"));
    expect(places(mid).filter((o) => o.tag.includes(":0:"))).toEqual([]);
    expect(logs(mid)).toEqual([
      { decision: "Rest levels", why: "Mid 1000.00. L2: 1 order at 8 bps, both sides. L1 paused." },
    ]);

    const back = b.step(timer(t1 + POOL_REFILL_WINDOW_MS, "1000"));
    expect(b.s.pausedUntil[0]).toBeNull();
    expect(places(back).filter((o) => o.tag.includes(":0:"))).toHaveLength(6);
    expect(logs(back)[0]).toEqual({
      decision: "L1 resumed",
      why: "L1 had fewer than 2 refills in the last hour.",
    });
  });
});

describe("pool_maker inventory cap", () => {
  const capCfg = () =>
    cfg({
      levels: [{ bps: "3", bidUsd: "600", askUsd: "600", orders: 3 }],
      maxInventoryUsd: "400",
    });

  it("only rests what fits under the shared cap, L1 first", () => {
    const b = new Bot(capCfg());
    const os = places(b.step(book(T0, "1000")));
    // 0.4 of room per side: two 0.2 bids, two 0.199 asks.
    expect(priced(os, "buy")).toEqual([
      ["999.8", "0.2"],
      ["999.7", "0.2"],
    ]);
    expect(priced(os, "sell")).toEqual([
      ["1000.2", "0.199"],
      ["1000.3", "0.199"],
    ]);
  });

  it("at the cap stops opening that side and closes post-only at L1 distance", () => {
    const b = new Bot(capCfg());
    b.step(book(T0, "1000"));
    for (const k of [0, 1]) {
      const o = b.liveOf("buy", 0, k);
      b.step({
        type: "fill",
        at: T0 + 1_000,
        clOrdID: o.id,
        price: o.price,
        quantity: o.qty,
        fee: "0",
      });
    }
    expect(b.s.ledger.position).toBe("0.4");
    const a = b.step(timer(T0 + 3_000, "1000"));
    const os = places(a);
    expect(os).toEqual([
      expect.objectContaining({
        side: "sell",
        price: "1000.3",
        quantity: "0.4",
        timeInForce: "GTX",
        reduceOnly: true,
      }),
    ]);
    expect(b.s.capped).toBe("long");
    // Không có lệnh mua nào nằm sổ; hai lệnh bán của L1 vẫn nằm.
    expect(
      Object.values(b.s.orders).filter((o) => o.status === "live" && o.side === "buy"),
    ).toEqual([]);
    expect(logs(a)).toContainEqual({
      decision: "Reduce inventory",
      why: "Long 0.4 TEST reached the max inventory of 400 USD. Bids stopped; closing post-only at L1 (3 bps).",
    });

    const close = b.liveOf("sell", null, null);
    b.step({
      type: "fill",
      at: T0 + 4_000,
      clOrdID: close.id,
      price: close.price,
      quantity: "0.4",
      fee: "0",
    });
    const after = b.step(timer(T0 + 6_000, "1000"));
    expect(b.s.capped).toBeNull();
    expect(priced(places(after), "buy")).toEqual([
      ["999.8", "0.2"],
      ["999.7", "0.2"],
    ]);
    expect(logs(after)).toContainEqual({
      decision: "Inventory under the max",
      why: "Position is under 400 USD. Quoting both sides again.",
    });
  });
});

describe("pool_maker pull quotes on fast moves", () => {
  it("pulls every opening order on a fast move and quotes again after calm", () => {
    const b = new Bot(cfg());
    b.step(book(T0, "1000"));
    b.step({ type: "tick", at: T0 + 500, market: M, price: "1000" });
    const live = b.liveIds();
    const a = b.step({ type: "tick", at: T0 + 1_000, market: M, price: "1000.5" });
    expect(cancels(a).sort()).toEqual([...live].sort());
    expect(places(a)).toEqual([]);
    expect(logs(a)).toContainEqual({
      decision: "Pull quotes",
      why: "Price moved 5 bps in 6 s. All levels cancelled; quoting again after 15 s of calm.",
    });
    for (const id of cancels(a)) b.step({ type: "orderDone", at: T0 + 1_500, clOrdID: id });
    expect(places(b.step(timer(T0 + 10_000, "1000.5")))).toEqual([]);
    const back = b.step(timer(T0 + 16_000, "1000.5"));
    expect(places(back)).toHaveLength(8);
    expect(logs(back)).toContainEqual({
      decision: "Quoting again after a fast move",
      why: "Price stayed calm for 15 s.",
    });
  });

  it("does nothing on fast moves when the setting is off", () => {
    const b = new Bot(cfg({ pullOnFastMoves: false }));
    b.step(book(T0, "1000"));
    b.step({ type: "tick", at: T0 + 500, market: M, price: "1000" });
    expect(b.step({ type: "tick", at: T0 + 1_000, market: M, price: "1000.5" })).toEqual([]);
  });

  it("keeps the close order while pulled", () => {
    const b = new Bot(
      cfg({
        levels: [{ bps: "3", bidUsd: "600", askUsd: "600", orders: 3 }],
        maxInventoryUsd: "400",
      }),
    );
    b.step(book(T0, "1000"));
    for (const k of [0, 1]) {
      const o = b.liveOf("buy", 0, k);
      b.step({
        type: "fill",
        at: T0 + 100,
        clOrdID: o.id,
        price: o.price,
        quantity: o.qty,
        fee: "0",
      });
    }
    b.step(timer(T0 + 3_000, "1000"));
    const close = b.liveOf("sell", null, null);
    b.step({ type: "tick", at: T0 + 3_500, market: M, price: "1000" });
    const a = b.step({ type: "tick", at: T0 + 4_000, market: M, price: "1000.5" });
    expect(cancels(a)).not.toContain(close.id);
    expect(cancels(a).length).toBeGreaterThan(0);
  });
});

describe("pool_maker stops", () => {
  const fillBid = (b: Bot, at: number, fee: string) => {
    const o = b.liveOf("buy", 0, 0);
    return b.step({ type: "fill", at, clOrdID: o.id, price: o.price, quantity: o.qty, fee });
  };

  it("warns at 80% of the cost budget", () => {
    const b = new Bot(cfg({ costBudget: "10" }));
    b.step(book(T0, "1000"));
    const a = fillBid(b, T0 + 1_000, "8");
    expect(a).toEqual([
      { type: "flag", needsAttention: true },
      { type: "log", decision: "Cost at 80% of budget", why: "8 of 10 used." },
    ]);
  });

  it("stops at the cost budget: cancels everything and closes at market reduce-only", () => {
    const b = new Bot(cfg({ costBudget: "10" }));
    b.step(book(T0, "1000"));
    const filled = b.liveOf("buy", 0, 0).id;
    const live = b.liveIds().filter((id) => id !== filled);
    const a = fillBid(b, T0 + 1_000, "10");
    expect(cancels(a).sort()).toEqual(live.sort());
    expect(places(a)).toEqual([
      expect.objectContaining({
        side: "sell",
        type: "market",
        timeInForce: "IOC",
        quantity: "0.1",
        reduceOnly: true,
      }),
    ]);
    expect(logs(a)).toEqual([
      { decision: POOL_BOT_STOPPED, why: "Cost 10 reached the budget of 10." },
    ]);
    expect(a.at(-1)).toEqual({ type: "stop", reason: ReasonCode.budgetDone, close: false });
    expect(b.s.phase).toBe("halted");
    expect(b.step(timer(T0 + 5_000, "1000"))).toEqual([]);
  });

  it("stops on the position loss limit and keeps the position when asked", () => {
    const b = new Bot(cfg({ inventoryLossStop: "5", onStop: "keep_position" }));
    b.step(book(T0, "1000"));
    fillBid(b, T0 + 1_000, "0");
    // Long 0.1 from 999.8; mid 940 → −5.98.
    const a = b.step(timer(T0 + 3_000, "940"));
    expect(logs(a)).toEqual([{ decision: POOL_BOT_STOPPED, why: "Inventory loss reached 5." }]);
    expect(places(a)).toEqual([]);
    expect(a.at(-1)).toEqual({ type: "stop", reason: ReasonCode.stopLoss, close: false });
  });
});

const must = <T>(x: T | undefined): T => {
  if (x === undefined) throw new Error("missing");
  return x;
};

describe("pool_maker P2 engine signals (#758)", () => {
  const one = () => cfg({ levels: [{ bps: "3", bidUsd: "300", askUsd: "300", orders: 1 }] });

  it("holds opening orders after a margin refusal, logs once, then quotes again", () => {
    const b = new Bot(one());
    const os = places(b.step(book(T0, "1000")));
    const bid = must(os.find((o) => o.side === "buy"));
    const a = b.step({
      type: "orderReject",
      at: T0 + 100,
      clOrdID: bid.clOrdID,
      code: POOL_MARGIN_SHORT,
      message: "1 orders were not placed.",
    });
    expect(logs(a)).toEqual([{ decision: "Margin too low", why: "1 orders were not placed." }]);
    expect(places(b.step(timer(T0 + 5_000, "1000")))).toEqual([]);
    const again = places(b.step(timer(T0 + POOL_MARGIN_WAIT_MS + 1_000, "1000")));
    expect(again.map((o) => o.side)).toEqual(["buy"]);
    // Lần từ chối thứ hai trong 10 phút: không ghi lại.
    const quiet = b.step({
      type: "orderReject",
      at: T0 + POOL_MARGIN_WAIT_MS + 1_100,
      clOrdID: must(again[0]).clOrdID,
      code: POOL_MARGIN_SHORT,
    });
    expect(logs(quiet)).toEqual([]);
  });

  it("holds the inventory close for a while when the engine finds no position to reduce", () => {
    const b = new Bot(
      cfg({
        levels: [{ bps: "3", bidUsd: "400", askUsd: "400", orders: 1 }],
        maxInventoryUsd: "400",
      }),
    );
    b.step(book(T0, "1000"));
    const bid = b.liveOf("buy", 0, 0);
    b.step({
      type: "fill",
      at: T0 + 1_000,
      clOrdID: bid.id,
      price: bid.price,
      quantity: bid.qty,
      fee: "0",
    });
    const close = must(places(b.step(timer(T0 + 3_000, "1000"))).find((o) => o.reduceOnly));
    b.step({
      type: "orderReject",
      at: T0 + 3_100,
      clOrdID: close.clOrdID,
      code: "NO_OPEN_POSITION",
    });
    expect(places(b.step(timer(T0 + 6_000, "1000"))).filter((o) => o.reduceOnly)).toEqual([]);
    expect(places(b.step(timer(T0 + 20_000, "1000"))).filter((o) => o.reduceOnly)).toHaveLength(1);
  });

  it("adopts the real position only after it differs for 30 s on fresh reads", () => {
    const b = new Bot(one());
    b.step(book(T0, "1000"));
    const sync = (at: number, readAt = at) =>
      b.step({ type: "positionSync", at, market: M, size: "0.5", entryPrice: "1000", readAt });
    expect(sync(T0 + 1_000)).toEqual([]);
    // Lần đọc cũ (quá 5 s) không đủ để nhận.
    expect(sync(T0 + 40_000, T0 + 40_000 - POOL_DRIFT.freshMs - 1)).toEqual([]);
    expect(b.s.ledger.position).toBe("0");
    const a = sync(T0 + 41_000);
    expect(logs(a)).toEqual([
      {
        decision: "Position re-synced from Ondo Perps",
        why: "Ondo Perps position 0.5 differed from the bot's 0 for 30 s.",
      },
    ]);
    expect(a).toContainEqual({ type: "flag", needsAttention: true });
    expect([b.s.ledger.position, b.s.ledger.avgCost]).toEqual(["0.5", "1000"]);
  });

  it("does not adopt a difference seen within 60 s of a fill", () => {
    const b = new Bot(one());
    b.step(book(T0, "1000"));
    const bid = b.liveOf("buy", 0, 0);
    b.step({
      type: "fill",
      at: T0 + 1_000,
      clOrdID: bid.id,
      price: bid.price,
      quantity: "0.1",
      fee: "0",
    });
    for (let t = T0 + 2_000; t < T0 + 50_000; t += 5_000)
      b.step({ type: "positionSync", at: t, market: M, size: "0", entryPrice: "0", readAt: t });
    expect(b.s.ledger.position).toBe("0.1");
  });
});

describe("pool_maker read helpers (#758)", () => {
  const two = () =>
    cfg({
      leverage: 2,
      levels: [
        { bps: "3", bidUsd: "300", askUsd: "300", orders: 1 },
        { bps: "8", bidUsd: "200", askUsd: "200", orders: 1 },
      ],
    });

  it("margin plan drops new orders furthest first until both sides fit", () => {
    const b = new Bot(two());
    const ids = places(b.step(book(T0, "1000"))).map((o) => o.clOrdID);
    // ~500 USD mỗi phía / 2× ≈ 250 cần; có 200 → bỏ L2 hai phía (còn ~300 / 2 = 150).
    const plan = poolMarginPlan(b.c, b.s, ids, "200");
    expect(plan.drop.sort()).toEqual([b.liveOf("buy", 1, 0).id, b.liveOf("sell", 1, 0).id].sort());
    expect(plan.requiredUsd.gt(200)).toBe(true);
    expect(poolMarginPlan(b.c, b.s, ids, "1000").drop).toEqual([]);
  });

  it("band sample counts a side in band only with live orders inside the band", () => {
    const b = new Bot(two());
    expect(poolBandSample(b.c, b.s, T0)).toBeNull();
    b.step(book(T0, "1000"));
    expect(poolBandSample(b.c, b.s, T0 + 500)).toEqual([
      { level: 0, side: "buy", inBand: true },
      { level: 0, side: "sell", inBand: true },
      { level: 1, side: "buy", inBand: true },
      { level: 1, side: "sell", inBand: true },
    ]);
    // Giá giữa nhảy 2 USD (20 bps) chỉ trong state (chưa báo giá lại): lệnh L1 nằm ngoài band.
    const moved = poolBandSample(
      b.c,
      {
        ...b.s,
        book: { bid: "1001.99", ask: "1002.01", bidNotional: "0", askNotional: "0" },
        bookAt: T0 + 1_000,
      },
      T0 + 1_000,
    );
    expect(moved?.find((x) => x.level === 0 && x.side === "buy")?.inBand).toBe(false);
  });

  it("levels view reports each level and side with bps to the mid, and null bps without a mid", () => {
    const b = new Bot(two());
    b.step(book(T0, "1000"));
    const v = poolLevelsView(b.c, b.s, "1000", T0 + 500);
    const l1 = must(v.levels.find((l) => l.level === 1 && l.side === "buy"));
    expect([l1.status, l1.orders, l1.ordersSet, l1.priceNear, l1.bpsNear]).toEqual([
      "resting",
      1,
      1,
      "999.7",
      "3",
    ]);
    expect(poolLevelsView(b.c, b.s, null, T0 + 500).levels[0]?.bpsNear).toBeNull();
    expect(v.closing).toEqual([]);
  });

  it("book share needs depth past the band edge, and never shows a share above 100%", () => {
    const b = new Bot(cfg({ levels: [{ bps: "3", bidUsd: "300", askUsd: "300", orders: 1 }] }));
    b.step(book(T0, "1000"));
    const mine = b.liveOf("buy", 0, 0);
    const deep = {
      bids: [
        ["999.9", "1"],
        [mine.price, mine.qty],
        ["990", "5"],
      ] as const,
      asks: [
        ["1000.1", "1"],
        ["1010", "5"],
      ] as const,
    };
    const share = poolBookShare(b.s, deep, "1000");
    const b1 = must(share.find((x) => x.band === "b1" && x.side === "buy"));
    expect(b1.bookUsd).not.toBeNull();
    expect(b1.sharePct).not.toBeNull();
    expect(Number(b1.sharePct)).toBeGreaterThan(0);
    expect(Number(b1.sharePct)).toBeLessThan(100);
    const shallow = poolBookShare(b.s, { bids: [["999.9", "1"]], asks: [["1000.1", "1"]] }, "1000");
    expect(shallow.every((x) => x.bookUsd === null && x.sharePct === null)).toBe(true);
  });
});
