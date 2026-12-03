import { dec, Decimal } from "@drift/shared";
import { describe, expect, it } from "vitest";

import type { StepContext, StrategyAction, StrategyEvent } from "../core/types";
import {
  checkRebalancingRun,
  continueRebalancingRun,
  rebalancing,
  type RebalancingState,
} from "../rebalancing";
import { rebalancingSchema } from "../rebalancing/schema";

import golden from "./fixtures/rebalancing-v2.24.1-saved-state.json";
import { scenarios } from "./rebalancing-saved-state-scenarios";

// DEC-412 (#615): Start again bot S6 đã dừng = chạy tiếp như Resume. State của lần chạy mới gieo từ state cuối của lần trước
// (`continueRebalancingRun`), engine gửi `resumed` kèm giá mới nhất. Không mua lại khoản đầu tư; holdings / cash / fees /
// giá vốn / tiến độ kế hoạch giữ nguyên. `checkRebalancingRun` là cổng của api: chỉ chạy tiếp khi biết chắc bot còn giữ gì.

const H = 3_600_000;
/** Lần chạy mới có version mới (DEC-86): clOrdID mới. */
const ctx2: StepContext = {
  botId: "bot-legacy-saved",
  version: 2,
  feeRate: "0.0005",
  rules: {
    vNVDA_vUSDC: { tickSize: "0.01", stepSize: "0.0001", minQuantity: "0.0001", minNotional: "5" },
    vAAPL_vUSDC: { tickSize: "0.01", stepSize: "0.0001", minQuantity: "0.0001", minNotional: "5" },
  },
};

interface GoldenScenario {
  name: string;
  saved: RebalancingState;
}
const saved = (name: string): RebalancingState => {
  const d = (golden as unknown as GoldenScenario[]).find((x) => x.name === name);
  if (d === undefined) throw new Error(`missing fixture ${name}`);
  return JSON.parse(JSON.stringify(d.saved)) as RebalancingState;
};
const configOf = (name: string) => {
  const sc = scenarios.find((x) => x.name === name);
  if (sc === undefined) throw new Error(`missing scenario ${name}`);
  return rebalancingSchema.parse(sc.config);
};
const places = (actions: readonly StrategyAction[]) =>
  actions.flatMap((a) => (a.type === "place" ? [a.order] : []));
const logs = (actions: readonly StrategyAction[]) =>
  actions.flatMap((a) => (a.type === "log" ? [a.decision] : []));
const book = (bid: string, ask: string) => ({
  bid,
  ask,
  bidNotional: "50000",
  askNotional: "50000",
});

describe("S6 Start again: checkRebalancingRun (api gate, DEC-412)", () => {
  it("continues a run that holds stocks and has no pending order (v2.24.1 states)", () => {
    expect(checkRebalancingRun(saved("threshold-resumed"))).toBe("continue");
    expect(checkRebalancingRun(saved("schedule-mid-week"))).toBe("continue");
  });

  it("refuses to guess while an IOC order of the last run is still pending", () => {
    expect(checkRebalancingRun(saved("threshold-pending-orders"))).toBe("unknown");
    expect(checkRebalancingRun(saved("threshold-paused"))).toBe("unknown");
  });

  it("refuses when the state is missing or unreadable", () => {
    expect(checkRebalancingRun(undefined)).toBe("unknown");
    expect(checkRebalancingRun(null)).toBe("unknown");
    expect(checkRebalancingRun({ phase: "running" })).toBe("unknown");
    expect(checkRebalancingRun({ ...saved("threshold-resumed"), holdings: { NVDA: 1 } })).toBe(
      "unknown",
    );
  });

  it("sold: Sell and stop marked the state, or nothing is held after buying", () => {
    expect(checkRebalancingRun({ ...saved("threshold-resumed"), sell: { status: "done" } })).toBe(
      "sold",
    );
    expect(
      checkRebalancingRun({
        ...saved("threshold-resumed"),
        holdings: { NVDA: "0", AAPL: "0" },
        cash: "990",
      }),
    ).toBe("sold");
  });

  it("fresh: a run that never bought anything starts like a new bot", () => {
    const c = configOf("threshold-resumed");
    expect(checkRebalancingRun(rebalancing.initialState(c))).toBe("fresh");
  });
});

describe("S6 Start again: continueRebalancingRun (DEC-412)", () => {
  for (const name of ["threshold-resumed", "threshold-paused", "schedule-mid-week"]) {
    it(`${name} (state saved by v2.24.1): keeps holdings, cash and fees; resumed buys nothing back`, () => {
      const c = configOf(name);
      const last = saved(name);
      const seeded = continueRebalancingRun(c, last);
      expect(seeded).toMatchObject({
        phase: "halted",
        holdings: last.holdings,
        cash: last.cash,
        fees: last.fees,
        rebalances: last.rebalances,
        lastRebalanceAt: last.lastRebalanceAt,
        round: last.round,
        pending: {},
      });
      const at = (last.lastRebalanceAt ?? 0) + 2 * H;
      const out = rebalancing.step(
        c,
        seeded,
        { type: "resumed", at, prices: { ...last.prices } },
        ctx2,
      );
      expect(out.actions).toEqual([]);
      expect(out.state).toMatchObject({
        phase: "running",
        holdings: last.holdings,
        cash: last.cash,
        fees: last.fees,
      });
      // Không bao giờ chạy lại lần mua đầu ("Bought each asset up to its target weight.").
      const next = rebalancing.step(
        c,
        out.state,
        {
          type: "timer",
          at: at + 60_000,
          books: Object.fromEntries(
            Object.entries(last.prices).map(([m, p]) => [m, book(p, p)] as const),
          ),
        },
        ctx2,
      );
      expect(logs(next.actions)).not.toContain("Initial allocation");
      expect(next.state.phase).toBe("running");
    });
  }

  it("settles IOC orders still pending from the last run (late fills are still accepted)", () => {
    const c = configOf("threshold-pending-orders");
    const last = saved("threshold-pending-orders");
    const ids = Object.keys(last.pending);
    const seeded = continueRebalancingRun(c, last);
    expect(seeded.pending).toEqual({});
    expect(seeded.pendingSince).toBeNull();
    for (const id of ids) expect(seeded.recent?.[id]).toBeDefined();
    expect(seeded.holdings).toEqual(last.holdings);
  });

  it("buy plan: keeps progress and cost, reserve follows the plan, missed buys are not made up", () => {
    const c = rebalancingSchema.parse({
      quoteAsset: "USDC",
      assets: [
        { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "60" },
        { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "40" },
      ],
      rebalanceWhen: "new_money",
      investment: "1000",
      maxTradePct: "100",
      buyPlan: {
        amountPerBuy: "200",
        frequency: "weekly",
        dayOfWeek: 1,
        time: "21:50",
        timeZone: "Asia/Ho_Chi_Minh",
        buyCount: 5,
      },
    });
    const T = Date.UTC(2026, 10, 30, 14, 50);
    const last: RebalancingState = {
      ...rebalancing.initialState(c),
      phase: "running",
      round: 1,
      lastRebalanceAt: T - 14 * 24 * H,
      prices: { vNVDA_vUSDC: "100", vAAPL_vUSDC: "50" },
      holdings: { NVDA: "2.4", AAPL: "3.2" },
      cash: "1.5",
      fees: "0.4",
      reserve: "600",
      buysDone: 2,
      // Lần mua kế đã qua lúc bot dừng: không mua bù khi chạy tiếp.
      nextBuyAt: T - 7 * 24 * H,
      cost: { NVDA: "240", AAPL: "160" },
      realized: { NVDA: "0", AAPL: "0" },
    };
    const seeded = continueRebalancingRun(c, last);
    expect(seeded).toMatchObject({
      phase: "halted",
      holdings: last.holdings,
      cash: "1.5",
      fees: "0.4",
      reserve: "600",
      buysDone: 2,
      nextBuyAt: null,
      cost: last.cost,
    });
    const out = rebalancing.step(
      c,
      seeded,
      { type: "resumed", at: T, prices: { vNVDA_vUSDC: "101", vAAPL_vUSDC: "49" } },
      ctx2,
    );
    expect(out.actions).toEqual([]);
    expect(out.state).toMatchObject({ phase: "running", buysDone: 2, reserve: "600" });
    const t = rebalancing.step(
      c,
      out.state,
      {
        type: "timer",
        at: T + 60_000,
        books: { vNVDA_vUSDC: book("100.9", "101"), vAAPL_vUSDC: book("48.9", "49") },
      },
      ctx2,
    );
    expect(places(t.actions)).toEqual([]);
    expect(t.state.buysDone).toBe(2);
    expect(t.state.nextBuyAt).toBeGreaterThan(T);
  });

  it("holdings 0 (sold) does not break: it can only spend the cash the bot has", () => {
    const c = configOf("threshold-resumed");
    const last: RebalancingState = {
      ...saved("threshold-resumed"),
      holdings: { NVDA: "0", AAPL: "0" },
      cash: "400",
    };
    const seeded = continueRebalancingRun(c, last);
    expect(seeded.holdings).toEqual({ NVDA: "0", AAPL: "0" });
    const at = (last.lastRebalanceAt ?? 0) + 2 * H;
    const prices = { vNVDA_vUSDC: "200", vAAPL_vUSDC: "150" };
    let s = rebalancing.step(c, seeded, { type: "resumed", at, prices }, ctx2).state;
    const spent: Decimal[] = [];
    const events: StrategyEvent[] = [
      { type: "tick", at: at + 1, market: "vNVDA_vUSDC", price: "200" },
      { type: "tick", at: at + 2, market: "vAAPL_vUSDC", price: "150" },
      {
        type: "timer",
        at: at + 60_000,
        books: { vNVDA_vUSDC: book("199", "200"), vAAPL_vUSDC: book("149", "150") },
      },
    ];
    for (const e of events) {
      const out = rebalancing.step(c, s, e, ctx2);
      s = out.state;
      for (const o of places(out.actions))
        if (o.side === "buy") spent.push(dec(o.quantity).mul(o.price ?? "0"));
    }
    const total = spent.reduce((a, b) => a.add(b), new Decimal(0));
    // Không bao giờ mua lại khoản đầu tư (1000): tối đa số cash bot đang có.
    expect(total.lte("400")).toBe(true);
  });

  it("a run that never bought anything starts again like a new bot", () => {
    const c = configOf("threshold-resumed");
    const seeded = continueRebalancingRun(c, rebalancing.initialState(c));
    expect(seeded).toMatchObject({ phase: "waiting_prices", cash: c.investment });
  });

  it("marks the seeded state `continued` until the first resumed (DEC-415)", () => {
    const c = configOf("threshold-resumed");
    const last = saved("threshold-resumed");
    const seeded = continueRebalancingRun(c, last);
    expect(seeded.continued).toBe(true);
    // Pause (BUILDER_FEE_REVOKED…) trước bước đầu: state vẫn gieo, không mua gì.
    const paused = rebalancing.step(c, seeded, { type: "paused", at: 1 }, ctx2);
    expect(paused.actions).toEqual([]);
    expect(paused.state.holdings).toEqual(last.holdings);
    const out = rebalancing.step(
      c,
      paused.state,
      { type: "resumed", at: (last.lastRebalanceAt ?? 0) + 2 * H, prices: { ...last.prices } },
      ctx2,
    );
    expect(out.actions).toEqual([]);
    expect(out.state.continued).toBeUndefined();
    expect(out.state.phase).toBe("running");
    // Bot chưa mua gì: không gieo cờ (lần chạy mới như bot mới).
    expect(continueRebalancingRun(c, rebalancing.initialState(c)).continued).toBeUndefined();
  });

  it("is the module hook the engine calls on Start again", () => {
    const c = configOf("schedule-mid-week");
    const last = saved("schedule-mid-week");
    expect(rebalancing.continueRun?.(c, last)).toEqual(continueRebalancingRun(c, last));
  });
});
