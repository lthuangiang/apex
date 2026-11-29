import { dec, Decimal, ReasonCode } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { depthReducedWhy } from "../common/depth-cap";
import { clOrdId } from "../core/ids";
import type { BookTop, StepContext, StrategyAction, StrategyEvent } from "../core/types";
import {
  applyRebalancingVersion,
  buyPlanProgress,
  currentWeights,
  portfolioValue,
  REBAL_BUY_TAG,
  rebalancing,
  type RebalancingState,
} from "../rebalancing";
import { allocate, applyCost, type CostBook } from "../rebalancing/plan";
import { rebalancingSchema, type RebalancingConfig } from "../rebalancing/schema";
import { nextRun } from "../recurring-buy/schedule";

// #615 PR1: Stock Index bản đầy đủ trên S6 (kế hoạch mua theo lịch, Wait for a dip, 4 chế độ cân bằng, giá vốn từng mã,
// applyVersion). Mọi test tất định: thời gian, giá và sổ lệnh cố định.

const rules = { tickSize: "0.01", stepSize: "0.0001", minQuantity: "0.0001", minNotional: "5" };
const ctx: StepContext = {
  botId: "bot-index",
  version: 1,
  feeRate: "0",
  rules: { vNVDA_vUSDC: rules, vAAPL_vUSDC: rules, vMSFT_vUSDC: rules },
};

const H = 3_600_000;
const DAY = 24 * H;
/** Chủ nhật 2026-11-29 19:00 Asia/Ho_Chi_Minh. */
const SUN = Date.UTC(2026, 10, 29, 12, 0);
/** Thứ Hai 2026-11-30 21:50 Asia/Ho_Chi_Minh. */
const MON = Date.UTC(2026, 10, 30, 14, 50);

/** Sổ lệnh giả: giá lệnh IOC (ask × 1,003 / bid × 0,997, làm tròn theo tick) đúng bằng `p`. */
function book(p: string, askNotional = "1000000"): BookTop {
  return {
    bid: (Math.floor((Number(p) / 0.997) * 1e8) / 1e8).toFixed(8),
    ask: (Math.ceil((Number(p) / 1.003) * 1e8) / 1e8).toFixed(8),
    bidNotional: "1000000",
    askNotional,
  };
}
/** Sổ có giá giữa đúng bằng `mid` (cho Wait for a dip). */
const midBook = (mid: string): BookTop => ({
  bid: mid,
  ask: mid,
  bidNotional: "1000000",
  askNotional: "1000000",
});

type Prices = Partial<Record<"vNVDA_vUSDC" | "vAAPL_vUSDC" | "vMSFT_vUSDC", string>>;
const timer = (at: number, p: Prices, books?: Record<string, BookTop | null>): StrategyEvent => ({
  type: "timer",
  at,
  books: books ?? Object.fromEntries(Object.entries(p).map(([m, v]) => [m, book(v)])),
});

const plan = {
  amountPerBuy: "200",
  frequency: "weekly" as const,
  dayOfWeek: 1,
  time: "21:50",
  timeZone: "Asia/Ho_Chi_Minh",
  buyCount: 5,
};

function cfg(over: Record<string, unknown> = {}): RebalancingConfig {
  return rebalancingSchema.parse({
    quoteAsset: "USDC",
    assets: [
      { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "50" },
      { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "30" },
      { asset: "MSFT", market: "vMSFT_vUSDC", weightPct: "20" },
    ],
    rebalanceWhen: "new_money",
    investment: "1000",
    maxTradePct: "100",
    buyPlan: plan,
    ...over,
  });
}

const P0: Prices = { vNVDA_vUSDC: "100", vAAPL_vUSDC: "50", vMSFT_vUSDC: "20" };

/** State đang chạy với giá / sổ lệnh `p` còn mới ở `at`. */
function running(
  c: RebalancingConfig,
  over: Partial<RebalancingState> = {},
  p: Prices = P0,
  at = MON,
): RebalancingState {
  return {
    ...rebalancing.initialState(c),
    phase: "running",
    round: 1,
    lastRebalanceAt: at - DAY,
    prices: { ...p },
    books: Object.fromEntries(Object.entries(p).map(([m, v]) => [m, book(v)])),
    booksAt: at,
    ...over,
  };
}

const places = (actions: readonly StrategyAction[]) =>
  actions.flatMap((a) => (a.type === "place" ? [a.order] : []));
const logs = (actions: readonly StrategyAction[]) =>
  actions.flatMap((a) => (a.type === "log" ? [{ decision: a.decision, why: a.why }] : []));

describe("S6 buy plan: schema (#615)", () => {
  it("keeps old configs valid and every new field optional", () => {
    const old = rebalancingSchema.parse({
      quoteAsset: "USDC",
      assets: [
        { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "60" },
        { asset: "USDC", weightPct: "40" },
      ],
      rebalanceWhen: "threshold",
      thresholdPct: "5",
      investment: "500",
      maxTradePct: "25",
    });
    expect(old.buyPlan).toBeUndefined();
    expect(old.dipWait).toBeUndefined();
  });

  it("requires investment = amount per buy × number of buys", () => {
    const r = rebalancingSchema.safeParse({ ...cfg(), investment: "900" });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe("Must equal amount per buy × number of buys.");
  });

  it("accepts never / new money only and Wait for a dip only with a buy plan", () => {
    const noPlan = { ...cfg() } as Record<string, unknown>;
    delete noPlan.buyPlan;
    for (const extra of [{ rebalanceWhen: "never" }, { rebalanceWhen: "new_money" }]) {
      const r = rebalancingSchema.safeParse({ ...noPlan, ...extra });
      expect(r.error?.issues.map((i) => i.message)).toContain("Needs a buy plan.");
    }
    const dip = rebalancingSchema.safeParse({
      ...noPlan,
      rebalanceWhen: "threshold",
      thresholdPct: "5",
      dipWait: true,
    });
    expect(dip.error?.issues.map((i) => i.message)).toContain("Needs a buy plan.");
    expect(cfg({ rebalanceWhen: "never", dipWait: true }).dipWait).toBe(true);
  });

  it("refuses Over N hours together with a buy plan, and a buy count below 1", () => {
    expect(
      rebalancingSchema.safeParse({ ...cfg(), initialBuy: "over_hours", initialBuyHours: 3 })
        .success,
    ).toBe(false);
    expect(
      rebalancingSchema.safeParse({ ...cfg(), buyPlan: { ...plan, buyCount: 0 }, investment: "0" })
        .success,
    ).toBe(false);
  });
});

describe("S6 buy plan: reserve is not part of the weights (#615)", () => {
  it("starts with everything in reserve and no first buy", () => {
    const c = cfg();
    const s = rebalancing.initialState(c);
    expect(s).toMatchObject({ cash: "0", reserve: "1000", buysDone: 0, nextBuyAt: null });
    // Có giá và sổ lệnh: chuyển sang chạy, không đặt lệnh nào, lịch mua kế là thứ Hai 21:50.
    const out = rebalancing.step(c, { ...s, prices: { ...P0 } }, timer(SUN, P0), ctx);
    expect(out.actions).toEqual([]);
    expect(out.state).toMatchObject({ phase: "running", round: 1, nextBuyAt: MON });
  });

  it("leaves reserve out of portfolio value and current weights", () => {
    const c = cfg();
    const s = running(c, {
      holdings: { NVDA: "1", AAPL: "1", MSFT: "2.5" },
      cash: "0",
      reserve: "800",
    });
    expect(portfolioValue(c, s).toString()).toBe("200");
    const w = currentWeights(c, s);
    expect(w.NVDA?.toString()).toBe("50");
    expect(w.AAPL?.toString()).toBe("25");
    expect(w.MSFT?.toString()).toBe("25");
  });

  it("never buys reserve money between buys, even in threshold mode with a big drift", () => {
    const c = cfg({ rebalanceWhen: "threshold", thresholdPct: "5" });
    const s = running(c, {
      holdings: { NVDA: "2", AAPL: "0", MSFT: "0" },
      cash: "0",
      reserve: "800",
      buysDone: 1,
      nextBuyAt: MON + 7 * DAY,
    });
    // NVDA 100% (mục tiêu 50%); lần mua kế còn 7 ngày nhưng không đủ sửa → chỉ bán phần vượt, không mua bằng reserve.
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    expect(places(out.actions).every((o) => o.side === "sell")).toBe(true);
    expect(out.state.reserve).toBe("800");
  });
});

describe("S6 buy plan: schedule in the user's time zone (#615)", () => {
  it("daily / weekly / monthly use nextRun with the plan's time zone", () => {
    const daily = {
      ...plan,
      frequency: "daily" as const,
      time: "09:00",
      timeZone: "America/New_York",
    };
    // 2026-11-29 12:00 UTC = 07:00 New York → 09:00 New York cùng ngày = 14:00 UTC.
    expect(nextRun(daily, SUN)).toBe(Date.UTC(2026, 10, 29, 14, 0));
    expect(nextRun(plan, SUN)).toBe(MON);
    const monthly = { ...plan, frequency: "monthly" as const, dayOfMonth: 15 };
    expect(nextRun(monthly, SUN)).toBe(Date.UTC(2026, 11, 15, 14, 50));
  });

  it("buys on time, then schedules the next buy a week later", () => {
    const c = cfg();
    const s = running(c, { buysDone: 0, nextBuyAt: MON });
    const early = rebalancing.step(c, s, timer(MON - 60_000, P0), ctx);
    expect(places(early.actions)).toEqual([]);
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    expect(places(out.actions)).toHaveLength(3);
    expect(out.state).toMatchObject({ buysDone: 1, reserve: "800", nextBuyAt: MON + 7 * DAY });
  });

  it("does not make up buys missed while paused: count kept, plan runs longer", () => {
    const c = cfg();
    const s = running(c, { buysDone: 2, reserve: "600", nextBuyAt: MON });
    const late = MON + 9 * DAY; // lỡ thứ Hai 30/11 và 7/12
    const r = rebalancing.step(c, s, { type: "resumed", at: late, prices: {} }, ctx);
    expect(r.state.nextBuyAt).toBe(MON + 14 * DAY);
    expect(r.state.buysDone).toBe(2);
    expect(r.state.reserve).toBe("600");
    // Bot tự pause (halted) rồi resume: như trên, không mua lại từ đầu dù chưa giữ mã nào.
    const halted = rebalancing.step(
      c,
      { ...s, phase: "halted", holdings: { NVDA: "0", AAPL: "0", MSFT: "0" } },
      { type: "resumed", at: late, prices: {} },
      ctx,
    );
    expect(halted.state).toMatchObject({
      phase: "running",
      nextBuyAt: MON + 14 * DAY,
      buysDone: 2,
    });
    // Engine dừng lâu (không pause): nhịp đầu tiên sau đó mua đúng một lần, lần kế tính từ lúc đó.
    const once = rebalancing.step(c, s, timer(late, P0), ctx);
    expect(once.state).toMatchObject({ buysDone: 3, nextBuyAt: MON + 14 * DAY });
  });
});

describe("S6 buy plan: putting the money in (#615)", () => {
  it("buys exactly the deficits when cash covers them, then splits the rest by weight", () => {
    const c = cfg();
    // NVDA 100, AAPL 50, MSFT 50 (= 200). Tiền mới 200 → T' = 400: thiếu NVDA 100, AAPL 70, MSFT 30.
    const s = running(c, {
      holdings: { NVDA: "1", AAPL: "1", MSFT: "2.5" },
      reserve: "800",
      buysDone: 1,
      nextBuyAt: MON,
    });
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    expect(places(out.actions).map((o) => [o.market, o.price, o.quantity])).toEqual([
      ["vNVDA_vUSDC", "100", "1"],
      ["vAAPL_vUSDC", "50", "1.4"],
      ["vMSFT_vUSDC", "20", "1.5"],
    ]);
    expect(logs(out.actions)).toEqual([
      {
        decision: "Rebalanced with new money",
        why: "Buy 2 of 5 went first to the stocks furthest below their weight.",
      },
    ]);
    const ids = places(out.actions).map((o) => o.clOrdID);
    expect(ids[0]).toBe(clOrdId("bot-index", 1, `${REBAL_BUY_TAG}2:NVDA`));
    expect(places(out.actions)[0]?.tag).toBe("rebal:buy:NVDA");
  });

  it("splits cash by deficit when the deficits are larger than the cash", () => {
    // MSFT vượt mục tiêu (300), NVDA / AAPL = 0. Tiền 200 → T' = 500: thiếu NVDA 250, AAPL 150 → chia 125 / 75.
    const alloc = allocate(
      "new_money",
      [
        { asset: "NVDA", weight: dec("0.5"), value: dec("0") },
        { asset: "AAPL", weight: dec("0.3"), value: dec("0") },
        { asset: "MSFT", weight: dec("0.2"), value: dec("300") },
      ],
      "200",
    );
    expect(Object.fromEntries(Object.entries(alloc).map(([k, v]) => [k, v.toString()]))).toEqual({
      NVDA: "125",
      AAPL: "75",
      MSFT: "0",
    });
  });

  it("never: splits each buy by target weight, whatever the current weights", () => {
    const c = cfg({ rebalanceWhen: "never" });
    const s = running(c, {
      holdings: { NVDA: "0", AAPL: "0", MSFT: "15" },
      reserve: "800",
      buysDone: 1,
      nextBuyAt: MON,
    });
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    expect(places(out.actions).map((o) => o.quantity)).toEqual(["1", "1.2", "2"]);
    expect(logs(out.actions)).toEqual([]);
  });

  it("keeps a fee reserve so a buy filled at the order price never takes cash below zero", () => {
    const c = cfg({ rebalanceWhen: "never" });
    const s = running(c, { buysDone: 0, nextBuyAt: MON });
    const out = rebalancing.step(c, s, timer(MON, P0), { ...ctx, takerFeeRate: "0.001" });
    const spend = places(out.actions).reduce(
      (acc, o) =>
        acc.add(
          dec(o.price ?? "0")
            .mul(o.quantity)
            .mul("1.001"),
        ),
      new Decimal(0),
    );
    expect(spend.lte(200)).toBe(true);
  });

  it("skips a stock below SoDEX's minimum before sending; the money waits for the next buy", () => {
    const c = cfg({
      rebalanceWhen: "never",
      buyPlan: { ...plan, amountPerBuy: "20", buyCount: 5 },
      investment: "100",
    });
    const s = running(c, { buysDone: 0, nextBuyAt: MON });
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    // NVDA 10 ≥ 5; AAPL 6 → 0.12 × 50 = 6 ≥ 5; MSFT 4 < 5 → bỏ.
    expect(places(out.actions).map((o) => o.market)).toEqual(["vNVDA_vUSDC", "vAAPL_vUSDC"]);
    expect(logs(out.actions)).toEqual([
      {
        decision: "Skipped: below minimum",
        why: "MSFT: 4.00 is below SoDEX's minimum of 5. It stays for the next buy.",
      },
    ]);
    expect(out.state.cash).toBe("20");
    expect(out.state.buysDone).toBe(1);
  });

  it("skips a stock whose book is empty or too thin; the money stays in cash", () => {
    const c = cfg({ rebalanceWhen: "never" });
    const s = running(c, { buysDone: 0, nextBuyAt: MON });
    const out = rebalancing.step(
      c,
      s,
      timer(MON, P0, {
        vNVDA_vUSDC: book("100"),
        vAAPL_vUSDC: null,
        vMSFT_vUSDC: book("20", "16"),
      }),
      ctx,
    );
    expect(places(out.actions).map((o) => o.market)).toEqual(["vNVDA_vUSDC"]);
    expect(logs(out.actions)).toEqual([
      {
        decision: "Skipped: order book empty",
        why: "AAPL: the order book has no orders on one side, or could not be read. 60.00 stays for the next buy.",
      },
      {
        decision: "Skipped: order book too thin",
        why: "MSFT: 25% of the top 10 ask levels is 4.00 USD, below SoDEX's minimum of 5. 40.00 stays for the next buy.",
      },
    ]);
    expect(out.state.emptyBooks).toEqual(["vAAPL_vUSDC"]);
  });

  it("keeps the unfilled part of a reduced order in cash and logs Buy k of n done", () => {
    const c = cfg({ rebalanceWhen: "never" });
    let s = running(c, { buysDone: 0, nextBuyAt: MON });
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    s = out.state;
    const [nvda, aapl, msft] = places(out.actions);
    if (nvda === undefined || aapl === undefined || msft === undefined) throw new Error("orders");
    const fill = (id: string, price: string, quantity: string): StrategyEvent => ({
      type: "fill",
      at: MON,
      clOrdID: id,
      price,
      quantity,
      fee: "0",
    });
    // NVDA bị cổng độ sâu cắt còn 0.5: khớp 0.5 rồi hết hạn.
    s = rebalancing.step(c, s, fill(nvda.clOrdID, "100", "0.5"), ctx).state;
    s = rebalancing.step(c, s, { type: "orderDone", at: MON, clOrdID: nvda.clOrdID }, ctx).state;
    s = rebalancing.step(c, s, fill(aapl.clOrdID, "50", aapl.quantity), ctx).state;
    const last = rebalancing.step(c, s, fill(msft.clOrdID, "20", msft.quantity), ctx);
    expect(logs(last.actions)).toEqual([
      { decision: "Buy 1 of 5 done", why: "150.00 vUSDC across 3 stocks." },
    ]);
    expect(last.state.cash).toBe("50");
    expect(last.state.buyRound).toBeNull();
  });

  it("Order reduced says the rest moves to the next buy only for buy-plan orders", () => {
    const r = {
      kind: "reduce" as const,
      quantity: "0.5",
      from: "1",
      sideNotional: "200",
      capNotional: "50",
    };
    expect(depthReducedWhy("vNVDA_vUSDC", "buy", r, "rebal:buy:NVDA")).toBe(
      "vNVDA_vUSDC: buy size cut from 1 to 0.5. An order that fills at once can take at most 25% of the top 10 ask levels (50 of 200 USD). Rest moves to the next buy.",
    );
    expect(depthReducedWhy("vNVDA_vUSDC", "buy", r, "rebal:NVDA")).not.toContain("next buy");
    expect(depthReducedWhy("vNVDA_vUSDC", "buy", r)).not.toContain("next buy");
  });

  it("pauses with INSUFFICIENT_BALANCE when SoDEX refuses a buy for balance, ORDER_REJECTED otherwise", () => {
    const c = cfg({ rebalanceWhen: "never" });
    const out = rebalancing.step(
      c,
      running(c, { buysDone: 0, nextBuyAt: MON }),
      timer(MON, P0),
      ctx,
    );
    const id = places(out.actions)[0]?.clOrdID ?? "";
    const reject = (insufficientMargin?: boolean) =>
      rebalancing.step(
        c,
        out.state,
        {
          type: "orderReject",
          at: MON,
          clOrdID: id,
          code: "-1",
          ...(insufficientMargin === undefined ? {} : { insufficientMargin }),
        },
        ctx,
      ).actions;
    expect(reject(true)).toEqual([{ type: "pause", reason: ReasonCode.insufficientBalance }]);
    expect(reject()).toEqual([{ type: "pause", reason: ReasonCode.orderRejected }]);
  });
});

describe("S6 buy plan: the four ways to keep the weights (#615)", () => {
  const skewed = { NVDA: "8", AAPL: "0", MSFT: "0" }; // NVDA 800 = 100%

  it("never: no rebalance on drift, and BUDGET_DONE once every buy is done", () => {
    const c = cfg({ rebalanceWhen: "never" });
    const s = running(c, { holdings: skewed, reserve: "0", buysDone: 5, nextBuyAt: null });
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    expect(out.actions).toEqual([
      {
        type: "log",
        decision: "Buy plan finished",
        why: "All 5 buys are done. The bot stops here; your stocks stay in your SoDEX Spot account.",
      },
      { type: "stop", reason: ReasonCode.budgetDone, close: false },
    ]);
    expect(out.state.phase).toBe("halted");
    const mid = running(c, { holdings: skewed, reserve: "200", buysDone: 4, nextBuyAt: MON + DAY });
    expect(rebalancing.step(c, mid, timer(MON, P0), ctx).actions).toEqual([]);
  });

  it("new money only: never sells, the next buy goes to the stocks below weight", () => {
    const c = cfg({ rebalanceWhen: "new_money" });
    const idle = running(c, {
      holdings: skewed,
      reserve: "200",
      buysDone: 4,
      nextBuyAt: MON + DAY,
    });
    expect(rebalancing.step(c, idle, timer(MON, P0), ctx).actions).toEqual([]);
    const out = rebalancing.step(c, { ...idle, nextBuyAt: MON }, timer(MON, P0), ctx);
    expect(places(out.actions).map((o) => [o.market, o.side])).toEqual([
      ["vAAPL_vUSDC", "buy"],
      ["vMSFT_vUSDC", "buy"],
    ]);
    // Hết kế hoạch: dừng BUDGET_DONE như Recurring Buy, không bán gì (cổ phiếu ở lại Spot).
    const done = running(c, { holdings: skewed, reserve: "0", buysDone: 5, nextBuyAt: null });
    const end = rebalancing.step(c, done, timer(MON, P0), ctx);
    expect(end.actions).toEqual([
      {
        type: "log",
        decision: "Buy plan finished",
        why: "All 5 buys are done. The bot stops here; your stocks stay in your SoDEX Spot account.",
      },
      { type: "stop", reason: ReasonCode.budgetDone, close: false },
    ]);
    expect(end.state.phase).toBe("halted");
    expect(end.state.holdings).toEqual(skewed);
  });

  it("new money only: the last buy's final fill stops the bot with BUDGET_DONE", () => {
    const c = cfg({ rebalanceWhen: "new_money" });
    const s = running(c, { reserve: "200", buysDone: 4, nextBuyAt: MON });
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    let st = out.state;
    let last: StrategyAction[] = [];
    for (const o of places(out.actions)) {
      const r = rebalancing.step(
        c,
        st,
        {
          type: "fill",
          at: MON,
          clOrdID: o.clOrdID,
          price: o.price ?? "0",
          quantity: o.quantity,
          fee: "0",
        },
        ctx,
      );
      st = r.state;
      last = r.actions;
    }
    expect(logs(last).map((l) => l.decision)).toEqual(["Buy 5 of 5 done", "Buy plan finished"]);
    expect(last.at(-1)).toEqual({ type: "stop", reason: ReasonCode.budgetDone, close: false });
    expect(st.phase).toBe("halted");
  });

  it("threshold / schedule keep running after the plan to keep the weights", () => {
    for (const over of [
      { rebalanceWhen: "threshold", thresholdPct: "5" },
      { rebalanceWhen: "schedule", schedule: "daily", timeZone: "UTC" },
    ]) {
      const c = cfg(over);
      const balanced = running(c, {
        holdings: { NVDA: "5", AAPL: "6", MSFT: "10" },
        reserve: "0",
        buysDone: 5,
        nextBuyAt: null,
        lastRebalanceAt: MON,
      });
      const out = rebalancing.step(c, balanced, timer(MON + H, P0), ctx);
      expect(out.actions).toEqual([]);
      expect(out.state.phase).toBe("running");
    }
  });

  it("schedule: a full rebalance (sell and buy) at the scheduled time", () => {
    const c = cfg({ rebalanceWhen: "schedule", schedule: "daily", timeZone: "UTC" });
    const s = running(c, {
      holdings: skewed,
      reserve: "200",
      buysDone: 4,
      nextBuyAt: MON + 3 * DAY,
      lastRebalanceAt: Date.UTC(2026, 10, 29, 0, 0),
    });
    // Bán trước; mua phần thiếu ở nhịp sau khi lệnh bán đã xong, bằng tiền thật đã về.
    const out = rebalancing.step(c, s, timer(MON, P0), ctx);
    expect(places(out.actions).map((o) => [o.market, o.side, o.quantity])).toEqual([
      ["vNVDA_vUSDC", "sell", "4"],
    ]);
    expect(logs(out.actions)).toEqual([{ decision: "Rebalanced", why: "Scheduled rebalance." }]);
    const sell = places(out.actions)[0];
    if (sell === undefined) throw new Error("sell");
    let st = rebalancing.step(
      c,
      out.state,
      { type: "fill", at: MON, clOrdID: sell.clOrdID, price: "100", quantity: "2", fee: "0" },
      ctx,
    ).state;
    st = rebalancing.step(c, st, { type: "orderDone", at: MON, clOrdID: sell.clOrdID }, ctx).state;
    // Lệnh bán chỉ khớp một nửa (200 vUSDC về): mua AAPL / MSFT theo tỷ lệ thiếu, tổng ≤ 200.
    const buys = rebalancing.step(c, st, timer(MON + 60_000, P0), ctx);
    expect(places(buys.actions).map((o) => [o.market, o.side, o.quantity])).toEqual([
      ["vAAPL_vUSDC", "buy", "2.4"],
      ["vMSFT_vUSDC", "buy", "4"],
    ]);
    expect(buys.state.followBuys).toBeNull();
    expect(buys.state.rebalances).toBe(1);
  });

  describe("threshold with a buy plan", () => {
    const c = cfg({ rebalanceWhen: "threshold", thresholdPct: "5" });

    it("waits when the next buy (≤ 7 days) brings every stock back within the threshold", () => {
      // NVDA 110 / AAPL 50 / MSFT 40 (= 200): NVDA 55% (lệch 5,0001…) → lần mua 200 sửa được.
      const s = running(c, {
        holdings: { NVDA: "1.1", AAPL: "1", MSFT: "1.9" },
        reserve: "200",
        buysDone: 4,
        nextBuyAt: MON + 6 * DAY,
      });
      expect(currentWeights(c, s).NVDA?.gt(55)).toBe(true);
      expect(rebalancing.step(c, s, timer(MON, P0), ctx).actions).toEqual([]);
    });

    it("sells only the excess over w × (T + next buy) when the next buy can't fix it", () => {
      // NVDA 800 (100%), lần mua kế 200 trong 6 ngày: bán 800 − 0,5 × 1000 = 300 → 3 NVDA; không mua gì.
      const s = running(c, {
        holdings: skewed,
        reserve: "200",
        buysDone: 4,
        nextBuyAt: MON + 6 * DAY,
      });
      const out = rebalancing.step(c, s, timer(MON, P0), ctx);
      expect(places(out.actions).map((o) => [o.market, o.side, o.quantity])).toEqual([
        ["vNVDA_vUSDC", "sell", "3"],
      ]);
      expect(logs(out.actions)).toEqual([
        {
          decision: "Rebalanced",
          why: "Largest drift 50%. Sold only what the next buy can't fix.",
        },
      ]);
      expect(out.state.rebalances).toBe(1);
    });

    it("rebalances right away (sell and buy) when the next buy is more than 7 days off", () => {
      const s = running(c, {
        holdings: skewed,
        reserve: "200",
        buysDone: 4,
        nextBuyAt: MON + 8 * DAY,
      });
      const out = rebalancing.step(c, s, timer(MON, P0), ctx);
      expect(places(out.actions).map((o) => [o.market, o.side, o.quantity])).toEqual([
        ["vNVDA_vUSDC", "sell", "4"],
      ]);
      expect(logs(out.actions)).toEqual([{ decision: "Rebalanced", why: "Largest drift 50%." }]);
      expect(out.state.followBuys).toEqual({ round: 2, scale: "1" });
      const sell = places(out.actions)[0];
      if (sell === undefined) throw new Error("sell");
      const st = rebalancing.step(
        c,
        out.state,
        { type: "fill", at: MON, clOrdID: sell.clOrdID, price: "100", quantity: "4", fee: "0" },
        ctx,
      ).state;
      const buys = rebalancing.step(c, st, timer(MON + 60_000, P0), ctx);
      expect(places(buys.actions).map((o) => [o.market, o.side, o.quantity])).toEqual([
        ["vAAPL_vUSDC", "buy", "4.8"],
        ["vMSFT_vUSDC", "buy", "8"],
      ]);
      expect(logs(buys.actions)).toEqual([]);
    });

    it("rebalances right away once the plan is finished", () => {
      const s = running(c, { holdings: skewed, reserve: "0", buysDone: 5, nextBuyAt: null });
      const out = rebalancing.step(c, s, timer(MON, P0), ctx);
      expect(places(out.actions).map((o) => o.side)).toEqual(["sell"]);
      expect(out.state.followBuys).not.toBeNull();
      // Không có gì để bán (chỉ thiếu, có cash): mua ngay trong cùng bước.
      const cashOnly = running(c, {
        holdings: { NVDA: "1", AAPL: "0", MSFT: "0" },
        cash: "100",
        reserve: "0",
        buysDone: 5,
        nextBuyAt: null,
      });
      const now = rebalancing.step(c, cashOnly, timer(MON, P0), ctx);
      expect(places(now.actions).map((o) => [o.market, o.side, o.quantity])).toEqual([
        ["vAAPL_vUSDC", "buy", "1.2"],
        ["vMSFT_vUSDC", "buy", "2"],
      ]);
    });
  });
});

describe("S6 buy plan: Wait for a dip (#615)", () => {
  const c = cfg({ rebalanceWhen: "never", dipWait: true });
  const mids = (n: string, a: string, m: string) => ({
    vNVDA_vUSDC: midBook(n),
    vAAPL_vUSDC: midBook(a),
    vMSFT_vUSDC: midBook(m),
  });

  it("waits at the buy time, buys a stock after a 1.5% bounce off its low, the rest at 72 h", () => {
    let s = running(c, { buysDone: 0, nextBuyAt: MON });
    let out = rebalancing.step(c, s, timer(MON, {}, mids("100", "50", "20")), ctx);
    expect(places(out.actions)).toEqual([]);
    expect(logs(out.actions)).toEqual([
      {
        decision: "Waiting for a dip",
        why: "NVDA, AAPL, MSFT: buys after a 1.5% bounce off the low, or by Thu, Dec 3, 21:50.",
      },
    ]);
    expect(out.state).toMatchObject({ buysDone: 1, nextBuyAt: null, reserve: "800", cash: "200" });
    s = out.state;
    // NVDA xuống 90 (đáy mới), rồi 91.3 (< 90 × 1.015 = 91.35): chưa mua.
    s = rebalancing.step(c, s, timer(MON + 60_000, {}, mids("90", "49", "20")), ctx).state;
    expect(s.dip?.low).toEqual({ NVDA: "90", AAPL: "49", MSFT: "20" });
    out = rebalancing.step(c, s, timer(MON + 120_000, {}, mids("91.3", "49", "20")), ctx);
    expect(places(out.actions)).toEqual([]);
    // 91.35 = đáy × 1,015: mua NVDA (100 vUSDC), AAPL / MSFT tiếp tục chờ; lần mua kế chưa tính.
    out = rebalancing.step(
      c,
      { ...out.state, prices: { ...out.state.prices, vNVDA_vUSDC: "91.35" } },
      timer(MON + 180_000, {}, mids("91.35", "49", "20")),
      ctx,
    );
    expect(places(out.actions).map((o) => [o.market, o.price])).toEqual([["vNVDA_vUSDC", "91.62"]]);
    expect(Object.keys(out.state.dip?.alloc ?? {})).toEqual(["AAPL", "MSFT"]);
    expect(out.state.nextBuyAt).toBeNull();
    // Lệnh NVDA hết hạn không khớp; tới hạn 72 h: mua phần còn lại dù không bật lên, rồi mới tính lần mua kế.
    s = rebalancing.step(
      c,
      out.state,
      { type: "orderDone", at: MON + 180_000, clOrdID: places(out.actions)[0]?.clOrdID ?? "" },
      ctx,
    ).state;
    const end = MON + 72 * H;
    out = rebalancing.step(c, s, timer(end, {}, mids("95", "48", "19")), ctx);
    expect(places(out.actions).map((o) => o.market)).toEqual(["vAAPL_vUSDC", "vMSFT_vUSDC"]);
    expect(out.state.dip).toBeNull();
    expect(out.state.nextBuyAt).toBe(nextRun(plan, end));
  });

  it("turning Wait for a dip off in an edit buys what is still waiting at the next tick", () => {
    const s = rebalancing.step(
      c,
      running(c, { buysDone: 0, nextBuyAt: MON }),
      timer(MON, {}, mids("100", "50", "20")),
      ctx,
    ).state;
    const off = cfg({ rebalanceWhen: "never" });
    const applied = applyRebalancingVersion(off, s);
    if (applied === null) throw new Error("must apply");
    const out = rebalancing.step(
      off,
      applied,
      timer(MON + 60_000, {}, mids("100", "50", "20")),
      ctx,
    );
    expect(places(out.actions)).toHaveLength(3);
  });
});

describe("S6 cost basis per stock (#615)", () => {
  it("weighted average: several buys then a sell", () => {
    let b: CostBook = { cost: { NVDA: "0" }, realized: { NVDA: "0" } };
    b = applyCost(b, "NVDA", "buy", "0", "1", "100", "0.1");
    b = applyCost(b, "NVDA", "buy", "1", "1", "200", "0.2");
    expect(b.cost.NVDA).toBe("300.3");
    // Bán 0.5 ở 250, phí 0.125: giá vốn phần bán = 300.3 × 0.5 / 2 = 75.075.
    b = applyCost(b, "NVDA", "sell", "2", "0.5", "250", "0.125");
    expect(b.cost.NVDA).toBe("225.225");
    expect(b.realized.NVDA).toBe("49.8");
  });

  it("is tracked from fills in new bots and stays absent in old states", () => {
    const c = cfg({ rebalanceWhen: "never" });
    const out = rebalancing.step(
      c,
      running(c, { buysDone: 0, nextBuyAt: MON }),
      timer(MON, P0),
      ctx,
    );
    const id = places(out.actions)[0]?.clOrdID ?? "";
    const fill: StrategyEvent = {
      type: "fill",
      at: MON,
      clOrdID: id,
      price: "100",
      quantity: "1",
      fee: "0.05",
    };
    expect(rebalancing.step(c, out.state, fill, ctx).state.cost?.NVDA).toBe("100.05");
    const old = { ...out.state };
    delete old.cost;
    delete old.realized;
    const next = rebalancing.step(c, old, fill, ctx).state;
    expect(next.cost).toBeUndefined();
    expect(next.holdings.NVDA).toBe("1");
  });
});

describe("S6 applyVersion: Edit never buys again (#615)", () => {
  const old = rebalancingSchema.parse({
    quoteAsset: "USDC",
    assets: [
      { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "50" },
      { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "50" },
    ],
    rebalanceWhen: "threshold",
    thresholdPct: "5",
    investment: "1000",
    maxTradePct: "100",
  });
  const prices: Prices = { vNVDA_vUSDC: "100", vAAPL_vUSDC: "50" };
  /** Bot cũ đã mua xong lần đầu (All now): 5 NVDA + 10 AAPL, hết tiền. */
  const bought = (): RebalancingState => {
    const s = running(old, {}, prices);
    const out = rebalancing.step(
      old,
      { ...s, phase: "waiting_prices", round: 0, lastRebalanceAt: null },
      timer(MON, prices),
      ctx,
    );
    let st = out.state;
    for (const o of places(out.actions))
      st = rebalancing.step(
        old,
        st,
        {
          type: "fill",
          at: MON,
          clOrdID: o.clOrdID,
          price: o.price ?? "0",
          quantity: o.quantity,
          fee: "0",
        },
        ctx,
      ).state;
    return st;
  };

  it("keeps holdings, cash, fees and marks; a new threshold places no buy", () => {
    const s = bought();
    expect(s.holdings).toEqual({ NVDA: "5", AAPL: "10" });
    const v2 = { ...old, thresholdPct: "10" };
    const applied = applyRebalancingVersion(v2, s);
    expect(applied).toMatchObject({
      holdings: s.holdings,
      cash: s.cash,
      fees: s.fees,
      round: s.round,
      lastRebalanceAt: s.lastRebalanceAt,
      phase: "running",
    });
    if (applied === null) throw new Error("must apply");
    const out = rebalancing.step(v2, applied, timer(MON + H, prices), { ...ctx, version: 2 });
    expect(out.actions).toEqual([]);
    // Ngược lại: khởi tạo lại (hành vi cũ khi thiếu applyVersion) sẽ mua lại toàn bộ khoản đầu tư.
    const reinit = rebalancing.step(
      v2,
      { ...rebalancing.initialState(v2), prices: { ...prices } },
      timer(MON + H, prices),
      ctx,
    );
    expect(places(reinit.actions).length).toBeGreaterThan(0);
  });

  it("new weights rebalance under the normal rule (sell the overweight, buy the underweight)", () => {
    const v2 = rebalancingSchema.parse({
      ...old,
      assets: [
        { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "70" },
        { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "30" },
      ],
    });
    const applied = applyRebalancingVersion(v2, bought());
    if (applied === null) throw new Error("must apply");
    const out = rebalancing.step(v2, applied, timer(MON + H, prices), { ...ctx, version: 2 });
    expect(places(out.actions).map((o) => [o.market, o.side, o.quantity])).toEqual([
      ["vAAPL_vUSDC", "sell", "4"],
      ["vNVDA_vUSDC", "buy", "2"],
    ]);
    expect(logs(out.actions)).toEqual([{ decision: "Rebalanced", why: "Largest drift 20%." }]);
  });

  it("waits (null) while an IOC order is still pending", () => {
    const s = {
      ...bought(),
      pending: { x: { asset: "NVDA", side: "buy" as const, qty: "1", filled: "0" } },
    };
    expect(applyRebalancingVersion(old, s)).toBeNull();
    expect(rebalancing.applyVersion?.(old, s, ctx)).toBeNull();
  });

  it("a bot that has bought nothing yet starts over with the new config", () => {
    const s = { ...rebalancing.initialState(old), prices: { ...prices } };
    const v2 = { ...old, investment: "2000" };
    expect(applyRebalancingVersion(v2, s)).toMatchObject({ cash: "2000", phase: "waiting_prices" });
  });

  it("buy plan: keeps progress, reserve follows the new plan, no buy before the next scheduled time", () => {
    const c = cfg({ rebalanceWhen: "threshold", thresholdPct: "5" });
    const s = running(c, {
      holdings: { NVDA: "3", AAPL: "3.6", MSFT: "6" },
      cash: "0",
      reserve: "400",
      buysDone: 3,
      nextBuyAt: MON + 2 * DAY,
      cost: { NVDA: "300", AAPL: "180", MSFT: "120" },
      realized: { NVDA: "0", AAPL: "0", MSFT: "0" },
    });
    const v2 = cfg({
      rebalanceWhen: "threshold",
      thresholdPct: "8",
      buyPlan: { ...plan, amountPerBuy: "250", buyCount: 4 },
      investment: "1000",
    });
    const applied = applyRebalancingVersion(v2, s);
    expect(applied).toMatchObject({
      holdings: s.holdings,
      cash: "0",
      reserve: "250",
      buysDone: 3,
      nextBuyAt: null,
      cost: s.cost,
    });
    if (applied === null) throw new Error("must apply");
    const out = rebalancing.step(v2, applied, timer(MON, P0), { ...ctx, version: 2 });
    expect(out.actions).toEqual([]);
    expect(out.state.nextBuyAt).toBe(MON + 7 * DAY);
  });

  it("adding a buy plan to a bot that already bought once brings no new money", () => {
    const s = bought();
    const v2 = rebalancingSchema.parse({
      ...old,
      buyPlan: { ...plan, amountPerBuy: "500", buyCount: 2 },
    });
    const applied = applyRebalancingVersion(v2, s);
    expect(applied).toMatchObject({ reserve: "0", buysDone: 2 });
    if (applied === null) throw new Error("must apply");
    // Threshold: không mua gì (đã cân bằng). new_money: kế hoạch coi như xong nên dừng BUDGET_DONE, không mua.
    expect(rebalancing.step(v2, applied, timer(MON + 7 * DAY, prices), ctx).actions).toEqual([]);
    const nm = { ...v2, rebalanceWhen: "new_money" as const };
    const stop = rebalancing.step(nm, applied, timer(MON + 7 * DAY, prices), ctx).actions;
    expect(stop.some((a) => a.type === "place")).toBe(false);
    expect(stop.at(-1)).toEqual({ type: "stop", reason: ReasonCode.budgetDone, close: false });
  });

  it("removing the buy plan drops the reserve instead of buying it", () => {
    const c = cfg({ rebalanceWhen: "threshold", thresholdPct: "5" });
    const s = running(c, {
      holdings: { NVDA: "1", AAPL: "1.2", MSFT: "2" },
      reserve: "800",
      buysDone: 1,
    });
    const v2 = rebalancingSchema.parse({ ...c, buyPlan: undefined });
    const applied = applyRebalancingVersion(v2, s);
    expect(applied?.reserve).toBeUndefined();
    expect(applied?.cash).toBe(s.cash);
  });

  it("reports buy plan progress for Trading Agent", () => {
    const c = cfg();
    expect(buyPlanProgress(c, { buysDone: 3, nextBuyAt: MON, dip: null })).toEqual({
      done: 3,
      total: 5,
      nextBuyAt: MON,
      waitingDip: false,
    });
    expect(buyPlanProgress(old, {})).toBeNull();
  });
});

describe("S6 buy plan: invariants over a whole plan (#615)", () => {
  /**
   * Mô phỏng 5 tuần, mỗi 6 giờ một nhịp có sổ lệnh, giá đổi mỗi ngày; mọi lệnh khớp ở đúng giá đặt (xấu nhất), lệnh thứ ba
   * mỗi lô chỉ khớp một nửa. Sau mỗi bước: tổng tiền mua (gồm phí) ≤ ngân sách đã tới kỳ + tiền bán; mỗi lần bán ≤ số đang
   * giữ; cash không âm; reserve chỉ giảm đúng `amountPerBuy` mỗi lần mua.
   */
  for (const mode of ["never", "new_money", "threshold", "schedule"] as const) {
    it(`holds for ${mode}${mode === "never" ? "" : " with Wait for a dip"}`, () => {
      const c = cfg({
        rebalanceWhen: mode,
        ...(mode === "threshold" ? { thresholdPct: "3" } : {}),
        ...(mode === "schedule" ? { schedule: "daily", timeZone: "UTC" } : {}),
        ...(mode === "never" ? {} : { dipWait: true }),
        maxTradePct: "60",
      });
      const fx: StepContext = { ...ctx, feeRate: "0.0005", takerFeeRate: "0.001" };
      const path = (day: number): Prices => ({
        vNVDA_vUSDC: String([100, 130, 90, 150, 120, 80, 110][day % 7]),
        vAAPL_vUSDC: String([50, 45, 60, 40, 55, 52, 47][day % 7]),
        vMSFT_vUSDC: String([20, 21, 18, 25, 19, 23, 22][day % 7]),
      });
      let s: RebalancingState = { ...rebalancing.initialState(c), prices: { ...path(0) } };
      let bought = new Decimal(0);
      let sold = new Decimal(0);
      let placedCount = 0;
      const check = () => {
        const funded = dec(c.investment).sub(s.reserve ?? "0");
        expect(bought.lte(funded.add(sold).add("1e-12"))).toBe(true);
        expect(dec(s.cash).gte(0)).toBe(true);
        for (const h of Object.values(s.holdings)) expect(dec(h).gte(0)).toBe(true);
      };
      const feed = (e: StrategyEvent) => {
        const out = rebalancing.step(c, s, e, fx);
        s = out.state;
        check();
        const orders = places(out.actions);
        orders.forEach((o, i) => {
          placedCount += 1;
          const price = o.price ?? "0";
          const q =
            i === 2
              ? dec(o.quantity).div(2).toDecimalPlaces(4, Decimal.ROUND_DOWN)
              : dec(o.quantity);
          const value = dec(price).mul(q);
          const fee = value.mul("0.001");
          const asset = o.market.slice(1, o.market.indexOf("_"));
          if (o.side === "sell") {
            expect(q.lte(dec(s.holdings[asset] ?? "0"))).toBe(true);
            sold = sold.add(value).sub(fee);
          } else bought = bought.add(value).add(fee);
          if (q.gt(0)) {
            s = rebalancing.step(
              c,
              s,
              {
                type: "fill",
                at: e.at,
                clOrdID: o.clOrdID,
                price,
                quantity: q.toString(),
                fee: fee.toString(),
              },
              fx,
            ).state;
            check();
          }
          if (q.lt(o.quantity))
            s = rebalancing.step(
              c,
              s,
              { type: "orderDone", at: e.at, clOrdID: o.clOrdID },
              fx,
            ).state;
        });
      };
      for (let at = SUN; at <= SUN + 42 * DAY; at += 6 * H) {
        const day = Math.floor((at - SUN) / DAY);
        const p = path(day);
        for (const [m, v] of Object.entries(p)) feed({ type: "tick", at, market: m, price: v });
        feed(timer(at + 1, p));
      }
      expect(s.buysDone).toBe(5);
      expect(s.reserve).toBe("0");
      expect(placedCount).toBeGreaterThan(5);
      // Hết kế hoạch: never / new_money dừng BUDGET_DONE; threshold / schedule chạy tiếp.
      expect(s.phase).toBe(mode === "never" || mode === "new_money" ? "halted" : "running");
    });
  }
});
