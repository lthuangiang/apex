import {
  add,
  dec,
  Decimal,
  decimalStringSchema,
  ENTRY_DEPTH_SHARE,
  mul,
  ReasonCode,
  RoundMode,
  sub,
} from "@drift/shared";
import { z } from "zod";

import { REBAL_BUY_TAG } from "../common/depth-cap";
import { clOrdId, without } from "../core/ids";
import { meetsMinimum, roundPrice, roundQty } from "../core/rounding";
import type {
  BookTop,
  MarketRules,
  StepContext,
  StepResult,
  StrategyAction,
  StrategyEvent,
  StrategyModule,
} from "../core/types";
import { nextRun } from "../recurring-buy/schedule";

import { DIP_BOUNCE, DIP_MAX_WAIT_MS, NEXT_BUY_HORIZON_MS, REBALANCE_CHECK_MS } from "./constants";
import { REBAL_LOG, rebalBuyDoneDecision, rebalBuyDoneWhy } from "./log";
import { allocate, applyCost, driftAfter, type Holding, money, planTime } from "./plan";
import type { RebalancingConfig } from "./schema";
import {
  isDust,
  newSellStop,
  SELL_MAX_MS,
  SELL_MAX_REJECTS,
  SELL_REJECT_WAIT_MS,
  SELL_STOP_TAG,
  SELL_WAIT_UNKNOWN,
  type SellStop,
  sellingWhy,
  sellPrice,
  sellSize,
  sellStopActive,
  soldWhy,
  unsoldWhy,
  waitLine,
} from "./sell";

export {
  SELL_MAX_MS,
  SELL_STOP_TAG,
  SELL_WAIT_UNKNOWN,
  type SellStop,
  sellStopActive,
} from "./sell";

// S6 Rebalancing (STRATEGIES.md, DEC-36): lúc start mua từng tài sản tới tỷ trọng mục tiêu; `timer`
// mỗi 5 phút tính lại tỷ trọng theo giá quote. Lệnh limit IOC tại ask (mua) / bid (bán) ± 0,3%; tổng các lệnh của một
// lần rebalance không quá maxTradePct giá trị danh mục. Khi dừng, tài sản giữ nguyên.

export { REBALANCE_CHECK_MS };
/** Lô lệnh chờ quá lâu mà không có `orderDone` (tin mất) thì coi như xong với phần đã khớp (P0.1). */
export const REBAL_PENDING_TIMEOUT_MS = 60_000;
/**
 * Lệnh IOC đặt theo giá ask (mua) / bid (bán) ± biên trượt giá cố định (PM chốt sau bản rà soát strategy; không có field
 * trên form). Sổ lệnh cũ hơn `REBAL_BOOK_MAX_AGE_MS` hoặc thiếu market nào thì chờ, không quay về giá khớp gần nhất.
 */
export const REBAL_SLIPPAGE = "0.003";
export const REBAL_BOOK_MAX_AGE_MS = 180_000;

/** Có sổ lệnh còn mới cho mọi market giao dịch. */
function booksReady(c: RebalancingConfig, s: RebalancingState, at: number): boolean {
  if (s.booksAt == null || at - s.booksAt > REBAL_BOOK_MAX_AGE_MS) return false;
  return tradables(c).every((a) => s.books?.[a.market ?? ""] !== undefined);
}

/** Giá lệnh IOC: mua = ask × (1 + trượt giá) làm tròn xuống, bán = bid × (1 − trượt giá) làm tròn lên. */
function iocPrice(
  s: RebalancingState,
  market: string,
  side: "buy" | "sell",
  rules: MarketRules,
): string | null {
  const b = s.books?.[market];
  if (b === undefined) return null;
  const slip = dec(REBAL_SLIPPAGE);
  return side === "buy"
    ? roundPrice(dec(b.ask).mul(dec("1").add(slip)), rules, RoundMode.down)
    : roundPrice(dec(b.bid).mul(dec("1").sub(slip)), rules, RoundMode.up);
}
const KEEP_RECENT = 20;

export interface RebalOrder {
  asset: string;
  side: "buy" | "sell";
  qty?: string;
  filled?: string;
  /** Lệnh của lần mua thứ `buy` trong kế hoạch mua (#615); thiếu = lệnh rebalance / mua lần đầu. */
  buy?: number;
  /** Lệnh bán của "Sell and stop" (DEC-409). */
  close?: boolean;
}

/** Nhãn lệnh mua theo kế hoạch (#615): engine thêm "Rest moves to the next buy." khi cổng độ sâu cắt lệnh này. */
export { REBAL_BUY_TAG };

/** Lần mua đang chờ giá bật lên ("Wait for a dip", #615). */
export interface DipWait {
  /** Số thứ tự lần mua. */
  k: number;
  /** Lúc tới kỳ (ms) và hạn chờ (since + 72 h). */
  since: number;
  until: number;
  /** Giá giữa thấp nhất từ lúc tới kỳ, theo từng mã còn chờ. */
  low: Record<string, string>;
  /** Số tiền dành cho từng mã còn chờ (vUSDC). */
  alloc: Record<string, string>;
}

export interface RebalancingState {
  phase: "waiting_prices" | "running" | "halted";
  prices: Record<string, string>;
  holdings: Record<string, string>;
  cash: string;
  fees: string;
  /** Lệnh IOC đang chờ; `qty` / `filled` thiếu ở state cũ (trước P0.1). */
  pending: Record<string, RebalOrder>;
  /** Lệnh đã xong gần đây, để nhận fill tới trễ (P0.1). */
  recent?: Record<string, RebalOrder>;
  /** Lúc đặt lô lệnh đang chờ (ms). */
  pendingSince?: number | null;
  /** Đỉnh sổ lệnh gần nhất của từng market (engine gửi kèm `timer` mỗi 60 s) và lúc nhận. */
  books?: Record<string, BookTop>;
  booksAt?: number | null;
  rebalances: number;
  lastRebalanceAt: number | null;
  round: number;
  /**
   * Initial buy theo giờ (IMP-04): `part` là số phần đã mua, phần kế tiếp tới hạn ở startedAt + part × 1 h.
   * null hoặc thiếu (state cũ) = không mua dần.
   */
  building?: { startedAt: number; part: number } | null;
  /** Số lần resume: hậu tố tag của lệnh mua lần đầu đặt lại, để không dùng lại clOrdID cũ. */
  resumes?: number;
  // ── Kế hoạch mua theo lịch (#615); thiếu ở bot không có `buyPlan` ──
  /** Ngân sách chưa tới kỳ: KHÔNG tính vào `portfolioValue` / `currentWeights` (chỉ vào ngưỡng stop / take profit). */
  reserve?: string;
  /** Số lần mua đã tới kỳ (kể cả lần mọi mã bị bỏ vì dưới mức tối thiểu). Lần lỡ lúc pause không tính. */
  buysDone?: number;
  /** Lần mua kế tiếp (ms); null khi chưa tính (chờ giá bật lên, vừa áp version mới). */
  nextBuyAt?: number | null;
  dip?: DipWait | null;
  /** Lần mua đang chạy: tiền đã chi (gồm phí) và các mã đã khớp, để ghi "Buy {k} of {n} done". */
  buyRound?: { k: number; spent: string; stocks: string[] } | null;
  /** Market có lần đọc sổ gần nhất trả về null (một phía rỗng hoặc đọc lỗi). */
  emptyBooks?: string[];
  /**
   * Rebalance đầy đủ của bot có kế hoạch mua chia hai bước (#615): bán trước, mua sau khi lệnh bán xong, bằng tiền thật đã
   * về (không tính trước tiền bán chưa khớp). `scale` = tỷ lệ "Max trade per rebalance" của lần rebalance đó.
   */
  followBuys?: { round: number; scale: string } | null;
  // ── Giá vốn bình quân gia quyền từng mã (#615); thiếu ở bot cũ = "Not available" ──
  cost?: Record<string, string>;
  realized?: Record<string, string>;
  /** "Sell and stop" (#615 PR2, DEC-409); thiếu / null = không bán. */
  sell?: SellStop | null;
  /**
   * State gieo bởi Start again (DEC-412, DEC-415), chưa nhận `resumed`: engine nạp lại bot `starting` / `running` có cờ này
   * thì gửi `resumed` kèm giá mới nhất ở sự kiện thị trường đầu tiên. Bước `resumed` xoá cờ.
   */
  continued?: boolean;
}

const zeros = (c: RebalancingConfig): Record<string, string> =>
  Object.fromEntries(c.assets.filter((a) => a.asset !== c.quoteAsset).map((a) => [a.asset, "0"]));

const initial = (c: RebalancingConfig): RebalancingState => ({
  phase: "waiting_prices",
  prices: {},
  holdings: zeros(c),
  cash: c.buyPlan === undefined ? c.investment : "0",
  fees: "0",
  pending: {},
  rebalances: 0,
  lastRebalanceAt: null,
  round: 0,
  building: null,
  cost: zeros(c),
  realized: zeros(c),
  ...(c.buyPlan === undefined
    ? {}
    : {
        reserve: c.investment,
        buysDone: 0,
        nextBuyAt: null,
        dip: null,
        buyRound: null,
      }),
});

export const INITIAL_PART_MS = 3_600_000;

/** Số phần mua dần; null = All now. */
export const initialParts = (c: RebalancingConfig): number | null =>
  c.initialBuy === "over_hours" && c.initialBuyHours !== undefined ? c.initialBuyHours : null;

/**
 * Tiến độ Initial buy cho Trading Agent ("Initial buy: {done} of {total} parts", DEC-222): chỉ khi
 * đang mua dần (`building` còn); All now hoặc đã mua xong thì null. Hàm thuần, chỉ đọc config và state đã lưu.
 */
export function initialBuyProgress(
  c: RebalancingConfig,
  s: Pick<RebalancingState, "building">,
): { done: number; total: number } | null {
  const total = initialParts(c);
  const b = s.building ?? null;
  return total === null || b === null ? null : { done: b.part, total };
}

/**
 * Tiến độ kế hoạch mua cho Trading Agent (#615): số lần mua đã tới kỳ / tổng, lần mua kế (null khi đang chờ giá bật lên
 * hoặc chưa tính) và còn chờ giá bật lên hay không. Bot không có `buyPlan` thì null. Hàm thuần, chỉ đọc config và state.
 */
export function buyPlanProgress(
  c: RebalancingConfig,
  s: Pick<RebalancingState, "buysDone" | "nextBuyAt" | "dip">,
): { done: number; total: number; nextBuyAt: number | null; waitingDip: boolean } | null {
  if (c.buyPlan === undefined) return null;
  return {
    done: s.buysDone ?? 0,
    total: c.buyPlan.buyCount,
    nextBuyAt: s.nextBuyAt ?? null,
    waitingDip: (s.dip ?? null) !== null,
  };
}

const tradables = (c: RebalancingConfig) =>
  c.assets.filter((a) => a.asset !== c.quoteAsset && a.market !== undefined);

export function portfolioValue(c: RebalancingConfig, s: RebalancingState): Decimal {
  let total = dec(s.cash);
  for (const a of tradables(c))
    total = total.add(mul(s.holdings[a.asset] ?? "0", s.prices[a.market ?? ""] ?? "0"));
  return total;
}

/** Tỷ trọng hiện tại (%) của từng tài sản, gồm quote. */
export function currentWeights(c: RebalancingConfig, s: RebalancingState): Record<string, Decimal> {
  const total = portfolioValue(c, s);
  const out: Record<string, Decimal> = {};
  for (const a of c.assets) {
    const value =
      a.asset === c.quoteAsset
        ? dec(s.cash)
        : mul(s.holdings[a.asset] ?? "0", s.prices[a.market ?? ""] ?? "0");
    out[a.asset] = total.isZero() ? new Decimal(0) : value.div(total).mul(100);
  }
  return out;
}

function rebalance(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
  why: string,
): StepResult<RebalancingState> {
  const total = portfolioValue(c, s);
  const diffs = tradables(c).map((a) => {
    const price = s.prices[a.market ?? ""] ?? "0";
    const target = total.mul(a.weightPct).div(100);
    const current = mul(s.holdings[a.asset] ?? "0", price);
    return { a, price, diff: target.sub(current) };
  });
  const gross = diffs.reduce((acc, d) => acc.add(d.diff.abs()), new Decimal(0));
  const cap = total.mul(c.maxTradePct).div(100);
  const scale = gross.isZero() ? new Decimal(0) : Decimal.min(1, cap.div(gross));
  const round = s.round + 1;
  const actions: StrategyAction[] = [];
  const pending: RebalancingState["pending"] = {};
  // Bán trước để có quote cho lệnh mua.
  for (const d of [...diffs].sort((x, y) => x.diff.comparedTo(y.diff))) {
    const rules = ctx.rules[d.a.market ?? ""];
    if (rules === undefined || d.diff.isZero()) continue;
    const side = d.diff.isNegative() ? "sell" : "buy";
    const price = iocPrice(s, d.a.market ?? "", side, rules);
    if (price === null) continue;
    const want = d.diff.abs().mul(scale).div(price);
    // Không bao giờ bán quá số đang giữ (#615, bất biến bán ≤ holdings).
    const qty = roundQty(
      side === "sell" ? Decimal.min(want, dec(s.holdings[d.a.asset] ?? "0")) : want,
      rules,
    );
    if (!meetsMinimum(price, qty, rules)) continue;
    const id = clOrdId(ctx.botId, ctx.version, `rebal:${String(round)}:${d.a.asset}`);
    pending[id] = { asset: d.a.asset, side, qty, filled: "0" };
    actions.push({
      type: "place",
      order: {
        clOrdID: id,
        market: d.a.market ?? "",
        engine: "spot",
        side,
        type: "limit",
        price,
        quantity: qty,
        timeInForce: "IOC",
        reduceOnly: false,
        tag: `rebal:${d.a.asset}`,
      },
    });
  }
  if (actions.length === 0) return { actions: [], state: s };
  // Lần mua đầu bị giới hạn bởi Max trade per rebalance: nói đúng đã mua bao nhiêu phần, phần còn lại ở các lần sau.
  const reason =
    round === 1 && scale.lt(1)
      ? `Bought ${scale.mul(100).toDecimalPlaces(0, Decimal.ROUND_DOWN).toString()}% of the target allocation; the rest follows in the next rebalances.`
      : why;
  actions.push({
    type: "log",
    decision: round === 1 ? REBAL_LOG.initial : REBAL_LOG.rebalanced,
    why: reason,
  });
  return {
    actions,
    state: {
      ...s,
      pending,
      pendingSince: at,
      round,
      rebalances: s.rebalances + (round === 1 ? 0 : 1),
      lastRebalanceAt: at,
    },
  };
}

/**
 * Phần thứ `k` (1..N) của Initial buy: chỉ mua, đưa mỗi tài sản tới k/N giá trị mục tiêu, vẫn chịu maxTradePct.
 * clOrdID riêng `rebal:init:<k>:<asset>`; All now giữ nguyên cách sinh clOrdID cũ. Xong phần N thì `round` = 1
 * như sau Initial allocation, nên các lần rebalance sau có clOrdID giống bot All now.
 */
function buildPart(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
  startedAt: number,
  k: number,
  n: number,
): StepResult<RebalancingState> {
  const total = portfolioValue(c, s);
  const fraction = dec(String(k)).div(n);
  const cap = total.mul(c.maxTradePct).div(100);
  const diffs = tradables(c).map((a) => {
    const price = s.prices[a.market ?? ""] ?? "0";
    const target = total.mul(a.weightPct).div(100).mul(fraction);
    const current = mul(s.holdings[a.asset] ?? "0", price);
    return { a, price, diff: Decimal.max(0, target.sub(current)) };
  });
  const gross = diffs.reduce((acc, d) => acc.add(d.diff), new Decimal(0));
  const scale = gross.isZero() ? new Decimal(0) : Decimal.min(1, cap.div(gross));
  const actions: StrategyAction[] = [];
  const pending: RebalancingState["pending"] = {};
  for (const d of diffs) {
    const rules = ctx.rules[d.a.market ?? ""];
    if (rules === undefined || d.diff.isZero()) continue;
    const price = iocPrice(s, d.a.market ?? "", "buy", rules);
    if (price === null) continue;
    const qty = roundQty(d.diff.mul(scale).div(price), rules);
    if (!meetsMinimum(price, qty, rules)) continue;
    const r = s.resumes ?? 0;
    const tag = `rebal:init:${String(k)}${r > 0 ? `:r${String(r)}` : ""}:${d.a.asset}`;
    const id = clOrdId(ctx.botId, ctx.version, tag);
    pending[id] = { asset: d.a.asset, side: "buy", qty, filled: "0" };
    actions.push({
      type: "place",
      order: {
        clOrdID: id,
        market: d.a.market ?? "",
        engine: "spot",
        side: "buy",
        type: "limit",
        price,
        quantity: qty,
        timeInForce: "IOC",
        reduceOnly: false,
        tag: `rebal:${d.a.asset}`,
      },
    });
  }
  const done = k >= n;
  actions.push({
    type: "log",
    decision: `Initial buy ${String(k)} of ${String(n)}`,
    why:
      actions.length === 0
        ? "Nothing to buy in this part (below SoDEX minimum order size)."
        : "Bought an equal part of each target weight.",
  });
  return {
    actions,
    state: {
      ...s,
      pending,
      pendingSince: Object.keys(pending).length === 0 ? null : at,
      building: done ? null : { startedAt, part: k },
      ...(done ? { round: 1, lastRebalanceAt: at } : {}),
    },
  };
}

function guards(c: RebalancingConfig, s: RebalancingState): StepResult<RebalancingState> | null {
  // Đang / đã "Sell and stop": người dùng đã chọn dừng, không có stop loss / take profit nào nữa.
  if (s.phase !== "running" || (s.sell ?? null) !== null) return null;
  // Ngân sách chưa tới kỳ (#615) vẫn là vốn của bot: so ngưỡng trên giá trị + reserve, như bot mua một lần.
  const total = portfolioValue(c, s).add(dec(s.reserve ?? "0"));
  if (c.stopBelow !== undefined && total.lt(c.stopBelow)) {
    return {
      actions: [{ type: "stop", reason: ReasonCode.stopLoss, close: false }],
      state: { ...s, phase: "halted" },
    };
  }
  if (
    c.takeProfitPct !== undefined &&
    total.gte(dec(c.investment).mul(dec("1").add(dec(c.takeProfitPct).div(100))))
  ) {
    return {
      actions: [{ type: "stop", reason: ReasonCode.takeProfit, close: false }],
      state: { ...s, phase: "halted" },
    };
  }
  return null;
}

/** Lần rebalance theo lịch kế tiếp sau `last` (DEC-67: 00:00 giờ người dùng; config cũ: mỗi N giờ, DEC-36). */
export function nextScheduled(c: RebalancingConfig, last: number): number {
  if (c.schedule === undefined) return last + c.scheduleHours * 3_600_000;
  return nextRun({ frequency: c.schedule, time: "00:00", timeZone: c.timeZone ?? "UTC" }, last);
}

/** Lệnh đã xong (khớp đủ / `orderDone` / quá hạn chờ): bỏ khỏi danh sách chờ, nhớ lại để nhận fill trễ. */
function settle(s: RebalancingState, id: string): RebalancingState {
  const o = s.pending[id];
  if (o === undefined) return s;
  const pending = without(s.pending, id);
  return {
    ...s,
    pending,
    pendingSince: Object.keys(pending).length === 0 ? null : (s.pendingSince ?? null),
    recent: Object.fromEntries(
      [...Object.entries(s.recent ?? {}), [id, o] as const].slice(-KEEP_RECENT),
    ),
  };
}

// ── Kế hoạch mua theo lịch (#615, DEC-410) ─────────────────────────────────────────────────────────────────────────

/** Số lệnh đặt trong các hành động. */
const places = (actions: readonly StrategyAction[]): number =>
  actions.filter((a) => a.type === "place").length;

/** Giá trị hiện tại của từng tài sản giao dịch được (theo giá gần nhất) và tỷ trọng mục tiêu dạng phân số. */
function holdingsOf(c: RebalancingConfig, s: RebalancingState): Holding[] {
  return tradables(c).map((a) => ({
    asset: a.asset,
    weight: dec(a.weightPct).div(100),
    value: mul(s.holdings[a.asset] ?? "0", s.prices[a.market ?? ""] ?? "0"),
  }));
}

const quoteWeight = (c: RebalancingConfig): Decimal =>
  c.assets
    .filter((a) => a.asset === c.quoteAsset)
    .reduce((acc, a) => acc.add(dec(a.weightPct).div(100)), new Decimal(0));

/** Tiền mua được từ `cash` sau khi chừa phí taker (lệnh IOC), để số dư không âm khi khớp ở giá đặt. */
function spendable(cash: string, ctx: StepContext): Decimal {
  const fee = dec(ctx.takerFeeRate ?? ctx.feeRate);
  return Decimal.max(0, dec(cash)).div(dec("1").add(Decimal.max(0, fee)));
}

const midOf = (s: RebalancingState, market: string): Decimal | null => {
  const b = s.books?.[market];
  if (b === undefined || (s.emptyBooks ?? []).includes(market)) return null;
  return dec(b.bid).add(b.ask).div(2);
};

const planLeft = (c: RebalancingConfig, s: RebalancingState): boolean =>
  c.buyPlan !== undefined && (s.buysDone ?? 0) < c.buyPlan.buyCount;

/**
 * Đặt lệnh mua cho các mã của lần mua `k`. Mã nào sổ rỗng / đọc lỗi, 25% phía ask nhỏ hơn mức tối thiểu, hoặc dưới mức
 * tối thiểu sau khi làm tròn theo lot thì chiến lược tự bỏ TRƯỚC khi gửi (cổng độ sâu của engine không phải giữ cả bước),
 * tiền ở lại `cash` cho lần sau. Tổng giá trị lệnh ≤ `budget`.
 */
function placeBuys(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
  k: number,
  alloc: Readonly<Record<string, Decimal>>,
  budget: Decimal,
): { actions: StrategyAction[]; state: RebalancingState } {
  const actions: StrategyAction[] = [];
  const pending: RebalancingState["pending"] = { ...s.pending };
  let left = budget;
  for (const a of tradables(c)) {
    const want = Decimal.min(alloc[a.asset] ?? new Decimal(0), left);
    if (!want.gt(0)) continue;
    const market = a.market ?? "";
    const rules = ctx.rules[market];
    if (rules === undefined) continue;
    const b = s.books?.[market];
    if (b === undefined || (s.emptyBooks ?? []).includes(market)) {
      actions.push({
        type: "log",
        decision: "Skipped: order book empty",
        why: `${a.asset}: the order book has no orders on one side, or could not be read. ${money(want)} stays for the next buy.`,
      });
      continue;
    }
    const cap = dec(b.askNotional).mul(ENTRY_DEPTH_SHARE);
    if (cap.lt(rules.minNotional)) {
      actions.push({
        type: "log",
        decision: "Skipped: order book too thin",
        why: `${a.asset}: 25% of the top 10 ask levels is ${money(cap)} USD, below SoDEX's minimum of ${rules.minNotional}. ${money(want)} stays for the next buy.`,
      });
      continue;
    }
    const price = iocPrice(s, market, "buy", rules);
    if (price === null) continue;
    const qty = roundQty(want.div(price), rules);
    if (!meetsMinimum(price, qty, rules)) {
      actions.push({
        type: "log",
        decision: "Skipped: below minimum",
        why: `${a.asset}: ${money(want)} is below SoDEX's minimum of ${rules.minNotional}. It stays for the next buy.`,
      });
      continue;
    }
    left = left.sub(dec(price).mul(qty));
    const id = clOrdId(ctx.botId, ctx.version, `${REBAL_BUY_TAG}${String(k)}:${a.asset}`);
    pending[id] = { asset: a.asset, side: "buy", qty, filled: "0", buy: k };
    actions.push({
      type: "place",
      order: {
        clOrdID: id,
        market,
        engine: "spot",
        side: "buy",
        type: "limit",
        price,
        quantity: qty,
        timeInForce: "IOC",
        reduceOnly: false,
        tag: `${REBAL_BUY_TAG}${a.asset}`,
      },
    });
  }
  const placed = Object.keys(pending).length > Object.keys(s.pending).length;
  return {
    actions,
    state: { ...s, pending, pendingSince: placed ? at : (s.pendingSince ?? null) },
  };
}

/**
 * Lần mua đã xong (không còn mã chờ giá bật lên, không còn lệnh của lần đó): ghi "Buy {k} of {n} done" nếu có khớp.
 * `never` / `new_money` mà đã đủ số lần mua thì dừng `BUDGET_DONE` (không bán gì).
 */
function closeRound(c: RebalancingConfig, s: RebalancingState): StepResult<RebalancingState> {
  const plan = c.buyPlan;
  // "Sell and stop" đang chạy: không ghi "Buy … done", không dừng BUDGET_DONE (Stop của người dùng đang diễn ra).
  if (plan === undefined || (s.sell ?? null) !== null) return { actions: [], state: s };
  const r = s.buyRound ?? null;
  const open =
    r !== null &&
    ((s.dip ?? null)?.k === r.k || Object.values(s.pending).some((o) => o.buy === r.k));
  const actions: StrategyAction[] = [];
  let state = s;
  if (r !== null && !open) {
    if (dec(r.spent).gt(0))
      actions.push({
        type: "log",
        decision: rebalBuyDoneDecision(r.k, plan.buyCount),
        why: rebalBuyDoneWhy(money(r.spent), r.stocks.length),
      });
    state = { ...state, buyRound: null };
  }
  // Hết kế hoạch mua (#615, PM chốt như Recurring Buy): `never` và `new_money` không còn việc gì để làm nên dừng
  // `BUDGET_DONE`, giữ cổ phiếu trong Spot. threshold / schedule chạy tiếp để cân bằng.
  const finished =
    (c.rebalanceWhen === "never" || c.rebalanceWhen === "new_money") &&
    !planLeft(c, state) &&
    (state.buyRound ?? null) === null &&
    (state.dip ?? null) === null &&
    Object.keys(state.pending).length === 0 &&
    state.phase === "running";
  if (finished) {
    actions.push({
      type: "log",
      decision: REBAL_LOG.planFinished,
      why: `All ${String(plan.buyCount)} buys are done. The bot stops here; your stocks stay in your SoDEX Spot account.`,
    });
    actions.push({ type: "stop", reason: ReasonCode.budgetDone, close: false });
    state = { ...state, phase: "halted" };
  }
  return { actions, state };
}

/** Tới kỳ mua: chuyển `amountPerBuy` từ reserve sang cash rồi chia (hoặc bắt đầu chờ giá bật lên). */
function runBuy(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
): StepResult<RebalancingState> {
  const plan = c.buyPlan;
  if (plan === undefined) return { actions: [], state: s };
  const k = (s.buysDone ?? 0) + 1;
  const move = Decimal.min(dec(plan.amountPerBuy), Decimal.max(0, dec(s.reserve ?? "0")));
  const cash = dec(s.cash).add(move).toString();
  let state: RebalancingState = {
    ...s,
    reserve: dec(s.reserve ?? "0")
      .sub(move)
      .toString(),
    cash,
    buysDone: k,
    buyRound: { k, spent: "0", stocks: [] },
  };
  const budget = spendable(cash, ctx);
  const holdings = holdingsOf(c, state);
  const alloc = allocate(c.rebalanceWhen, holdings, budget, Decimal.max(0, dec(cash)));
  const actions: StrategyAction[] = [];
  if (c.rebalanceWhen !== "never") {
    const even = allocate("never", holdings, budget);
    const tilted = holdings.some((h) =>
      (alloc[h.asset] ?? new Decimal(0))
        .sub(even[h.asset] ?? 0)
        .abs()
        .gte("0.01"),
    );
    if (tilted)
      actions.push({
        type: "log",
        decision: "Rebalanced with new money",
        why: `Buy ${String(k)} of ${String(plan.buyCount)} went first to the stocks furthest below their weight.`,
      });
  }
  if (c.dipWait === true) {
    const waiting = holdings.filter((h) => (alloc[h.asset] ?? new Decimal(0)).gt(0));
    const low: Record<string, string> = {};
    const amounts: Record<string, string> = {};
    for (const h of waiting) {
      const market = tradables(c).find((a) => a.asset === h.asset)?.market ?? "";
      const mid = midOf(state, market);
      if (mid !== null) low[h.asset] = mid.toString();
      amounts[h.asset] = (alloc[h.asset] ?? new Decimal(0)).toString();
    }
    if (waiting.length > 0) {
      const until = at + DIP_MAX_WAIT_MS;
      actions.push({
        type: "log",
        decision: "Waiting for a dip",
        why: `${waiting.map((h) => h.asset).join(", ")}: buys after a 1.5% bounce off the low, or by ${planTime(until, plan.timeZone)}.`,
      });
      state = { ...state, nextBuyAt: null, dip: { k, since: at, until, low, alloc: amounts } };
      const closed = closeRound(c, state);
      return { actions: [...actions, ...closed.actions], state: closed.state };
    }
  }
  state = { ...state, nextBuyAt: nextRun(plan, at) };
  const placed = placeBuys(c, state, ctx, at, k, alloc, budget);
  const closed = closeRound(c, placed.state);
  return { actions: [...actions, ...placed.actions, ...closed.actions], state: closed.state };
}

/**
 * Đang chờ giá bật lên: mỗi sổ lệnh mới (60 s) cập nhật đáy giá giữa của từng mã; mua mã i khi giá giữa ≥ đáy × 1,015
 * hoặc đã tới hạn 72 h. Mã đã đặt lệnh (hoặc bị bỏ) ra khỏi danh sách chờ; hết mã thì tính lần mua kế theo lịch.
 */
function dipStep(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
  fresh: boolean,
): StepResult<RebalancingState> {
  const plan = c.buyPlan;
  const d = s.dip ?? null;
  if (plan === undefined || d === null) return { actions: [], state: s };
  const low: Record<string, string> = { ...d.low };
  const ready: Record<string, Decimal> = {};
  const expired = at >= d.until;
  for (const asset of Object.keys(d.alloc)) {
    const market = tradables(c).find((a) => a.asset === asset)?.market ?? "";
    const mid = fresh ? midOf(s, market) : null;
    if (mid !== null) low[asset] = Decimal.min(mid, dec(low[asset] ?? mid)).toString();
    const floor = low[asset];
    const bounced =
      mid !== null && floor !== undefined && mid.gte(dec(floor).mul(dec("1").add(DIP_BOUNCE)));
    if (expired || bounced) ready[asset] = dec(d.alloc[asset] ?? "0");
  }
  let state: RebalancingState = { ...s, dip: { ...d, low } };
  if (Object.keys(ready).length === 0) return { actions: [], state };
  // Đặt lệnh cần sổ lệnh còn mới cho mọi market; chưa có thì chờ (giữ đáy giá đã cập nhật).
  if (!booksReady(c, s, at)) return { actions: [], state };
  const placed = placeBuys(c, state, ctx, at, d.k, ready, spendable(s.cash, ctx));
  const alloc = Object.fromEntries(Object.entries(d.alloc).filter(([a]) => !(a in ready)));
  const rest = Object.fromEntries(Object.entries(low).filter(([a]) => !(a in ready)));
  const done = Object.keys(alloc).length === 0;
  state = {
    ...placed.state,
    dip: done ? null : { ...d, low: rest, alloc },
    ...(done ? { nextBuyAt: nextRun(plan, at) } : {}),
  };
  const closed = closeRound(c, state);
  return { actions: [...placed.actions, ...closed.actions], state: closed.state };
}

/**
 * Lệch quá ngưỡng khi còn kế hoạch mua (#615): bán phần vượt `max(0, value_i − w_i·(T + nextBuy))`, tôn trọng
 * "Max trade per rebalance"; không bao giờ bán quá số đang giữ. Lần mua kế sẽ nâng các mã thiếu.
 */
function sellExcess(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
  target: Decimal,
  drift: Decimal,
  /** Rebalance đầy đủ truyền sẵn tỷ lệ "Max trade per rebalance" và số lần rebalance, và tự ghi câu Decisions. */
  fixed?: Decimal,
  fixedRound?: number,
): StepResult<RebalancingState> {
  const total = portfolioValue(c, s);
  const cap = total.mul(c.maxTradePct).div(100);
  const excess = tradables(c).map((a) => {
    const value = mul(s.holdings[a.asset] ?? "0", s.prices[a.market ?? ""] ?? "0");
    return { a, x: Decimal.max(0, value.sub(target.mul(a.weightPct).div(100))) };
  });
  const gross = excess.reduce((acc, e) => acc.add(e.x), new Decimal(0));
  const scale = fixed ?? (gross.isZero() ? new Decimal(0) : Decimal.min(1, cap.div(gross)));
  const round = fixedRound ?? s.round + 1;
  const actions: StrategyAction[] = [];
  const pending: RebalancingState["pending"] = {};
  for (const e of excess) {
    const market = e.a.market ?? "";
    const rules = ctx.rules[market];
    if (rules === undefined || !e.x.gt(0)) continue;
    const price = iocPrice(s, market, "sell", rules);
    if (price === null) continue;
    const qty = roundQty(
      Decimal.min(e.x.mul(scale).div(price), dec(s.holdings[e.a.asset] ?? "0")),
      rules,
    );
    if (!meetsMinimum(price, qty, rules)) continue;
    const id = clOrdId(ctx.botId, ctx.version, `rebal:${String(round)}:${e.a.asset}`);
    pending[id] = { asset: e.a.asset, side: "sell", qty, filled: "0" };
    actions.push({
      type: "place",
      order: {
        clOrdID: id,
        market,
        engine: "spot",
        side: "sell",
        type: "limit",
        price,
        quantity: qty,
        timeInForce: "IOC",
        reduceOnly: false,
        tag: `rebal:${e.a.asset}`,
      },
    });
  }
  if (actions.length === 0) return { actions: [], state: s };
  if (fixed !== undefined)
    return { actions, state: { ...s, pending: { ...s.pending, ...pending }, pendingSince: at } };
  actions.push({
    type: "log",
    decision: REBAL_LOG.rebalanced,
    why: `Largest drift ${drift.toDecimalPlaces(2).toString()}%. Sold only what the next buy can't fix.`,
  });
  return {
    actions,
    state: {
      ...s,
      pending,
      pendingSince: at,
      round,
      rebalances: s.rebalances + 1,
      lastRebalanceAt: at,
    },
  };
}

/**
 * Phần mua của rebalance đầy đủ (bot có kế hoạch mua): mua tới `w_i · T` (T = giá trị + cash, không gồm reserve), nhân
 * `scale` của lần rebalance, tổng không quá tiền đang có (đã chừa phí). Lệnh dưới mức tối thiểu thì bỏ, tiền ở lại cash.
 */
function planBuys(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
  round: number,
  scale: Decimal,
): StepResult<RebalancingState> {
  const total = portfolioValue(c, s);
  const want = tradables(c).map((a) => {
    const value = mul(s.holdings[a.asset] ?? "0", s.prices[a.market ?? ""] ?? "0");
    return { a, d: Decimal.max(0, total.mul(a.weightPct).div(100).sub(value)).mul(scale) };
  });
  const need = want.reduce((acc, w) => acc.add(w.d), new Decimal(0));
  const budget = spendable(s.cash, ctx);
  const fit = need.isZero() ? new Decimal(0) : Decimal.min(1, budget.div(need));
  const actions: StrategyAction[] = [];
  const pending: RebalancingState["pending"] = {};
  let left = budget;
  for (const w of want) {
    const market = w.a.market ?? "";
    const rules = ctx.rules[market];
    if (rules === undefined || !w.d.gt(0)) continue;
    const price = iocPrice(s, market, "buy", rules);
    if (price === null) continue;
    const qty = roundQty(Decimal.min(w.d.mul(fit), left).div(price), rules);
    if (!meetsMinimum(price, qty, rules)) continue;
    left = left.sub(dec(price).mul(qty));
    const id = clOrdId(ctx.botId, ctx.version, `rebal:${String(round)}:${w.a.asset}`);
    pending[id] = { asset: w.a.asset, side: "buy", qty, filled: "0" };
    actions.push({
      type: "place",
      order: {
        clOrdID: id,
        market,
        engine: "spot",
        side: "buy",
        type: "limit",
        price,
        quantity: qty,
        timeInForce: "IOC",
        reduceOnly: false,
        tag: `rebal:${w.a.asset}`,
      },
    });
  }
  if (actions.length === 0) return { actions: [], state: s };
  return { actions, state: { ...s, pending: { ...s.pending, ...pending }, pendingSince: at } };
}

/**
 * Rebalance đầy đủ của bot có kế hoạch mua (#615): như `rebalance` (tổng lệnh ≤ "Max trade per rebalance") nhưng bán
 * trước rồi mới mua bằng tiền đã về, để tổng mua không bao giờ vượt tiền đã tới kỳ + tiền bán thật (lệnh bán có thể
 * khớp thiếu). Không có gì để bán thì mua ngay trong bước này.
 */
function rebalancePlanned(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
  why: string,
): StepResult<RebalancingState> {
  const total = portfolioValue(c, s);
  const diffs = tradables(c).map((a) => {
    const value = mul(s.holdings[a.asset] ?? "0", s.prices[a.market ?? ""] ?? "0");
    return total.mul(a.weightPct).div(100).sub(value);
  });
  const gross = diffs.reduce((acc, d) => acc.add(d.abs()), new Decimal(0));
  const cap = total.mul(c.maxTradePct).div(100);
  const scale = gross.isZero() ? new Decimal(0) : Decimal.min(1, cap.div(gross));
  const round = s.round + 1;
  // Phần bán: đúng phần vượt `w_i · T`, nhân `scale`.
  const sells = sellExcess(c, s, ctx, at, total, new Decimal(0), scale, round);
  const log: StrategyAction = { type: "log", decision: REBAL_LOG.rebalanced, why };
  const marks = { round, rebalances: s.rebalances + 1, lastRebalanceAt: at };
  if (places(sells.actions) > 0) {
    return {
      actions: [...sells.actions, log],
      state: { ...sells.state, ...marks, followBuys: { round, scale: scale.toString() } },
    };
  }
  const buys = planBuys(c, s, ctx, at, round, scale);
  if (buys.actions.length === 0) return { actions: [], state: s };
  return { actions: [...buys.actions, log], state: { ...buys.state, ...marks } };
}

/** Nhịp `timer` của bot có kế hoạch mua, khi không còn lệnh chờ và không mua dần. */
function planTimer(
  c: RebalancingConfig,
  s0: RebalancingState,
  ctx: StepContext,
  at: number,
  fresh: boolean,
): StepResult<RebalancingState> {
  const plan = c.buyPlan;
  if (plan === undefined) return { actions: [], state: s0 };
  // Lần mua cũ còn mở (ví dụ lệnh vừa được coi là xong ở lượt trước): đóng lại trước.
  const closed = closeRound(c, s0);
  if (closed.actions.length > 0 || closed.state.phase !== "running") return closed;
  const s = closed.state;
  const follow = s.followBuys ?? null;
  if (follow !== null) {
    // Lệnh bán của lần rebalance đã xong: mua phần thiếu bằng tiền đã về.
    if (!booksReady(c, s, at)) return { actions: [], state: s };
    return planBuys(c, { ...s, followBuys: null }, ctx, at, follow.round, dec(follow.scale));
  }
  if ((s.dip ?? null) !== null) return dipStep(c, s, ctx, at, fresh);
  if (planLeft(c, s)) {
    const next = s.nextBuyAt ?? null;
    if (next === null) return { actions: [], state: { ...s, nextBuyAt: nextRun(plan, at) } };
    if (at >= next) {
      // Lần mua cần sổ lệnh còn mới cho mọi market; chưa có thì chờ (không đếm lần mua).
      if (!booksReady(c, s, at)) return { actions: [], state: s };
      return runBuy(c, s, ctx, at);
    }
  }
  if (c.rebalanceWhen === "never" || c.rebalanceWhen === "new_money")
    return { actions: [], state: s };
  const weights = currentWeights(c, s);
  const drift = c.assets.reduce(
    (m, a) => Decimal.max(m, (weights[a.asset] ?? new Decimal(0)).sub(a.weightPct).abs()),
    new Decimal(0),
  );
  if (c.rebalanceWhen === "schedule") {
    const due = s.lastRebalanceAt === null || at >= nextScheduled(c, s.lastRebalanceAt);
    if (!due || !booksReady(c, s, at)) return { actions: [], state: s };
    return rebalancePlanned(c, s, ctx, at, "Scheduled rebalance.");
  }
  if (c.thresholdPct === undefined || !drift.gt(c.thresholdPct)) return { actions: [], state: s };
  if (!booksReady(c, s, at)) return { actions: [], state: s };
  const next = s.nextBuyAt ?? null;
  if (planLeft(c, s) && next !== null && next - at <= NEXT_BUY_HORIZON_MS) {
    // Lần mua kế còn ≤ 7 ngày: thử phân bổ nó trên giấy. Hết lệch quá ngưỡng thì chờ; không thì chỉ bán phần vượt.
    const amount = Decimal.min(dec(plan.amountPerBuy), Decimal.max(0, dec(s.reserve ?? "0")));
    const cash = Decimal.max(0, dec(s.cash)).add(amount);
    const holdings = holdingsOf(c, s);
    const alloc = allocate(c.rebalanceWhen, holdings, cash);
    const used = Object.values(alloc).reduce((acc, v) => acc.add(v), new Decimal(0));
    const after = driftAfter(holdings, alloc, cash.sub(used), quoteWeight(c));
    if (after.lte(c.thresholdPct)) return { actions: [], state: s };
    const target = portfolioValue(c, s).add(amount);
    return sellExcess(c, s, ctx, at, target, drift);
  }
  return rebalancePlanned(c, s, ctx, at, `Largest drift ${drift.toDecimalPlaces(2).toString()}%.`);
}

/** Lịch mua theo kế hoạch còn chờ khi bot lỡ kỳ (pause, engine dừng): không mua bù, tính lại từ `at`. */
function skipMissed(c: RebalancingConfig, s: RebalancingState, at: number): RebalancingState {
  const plan = c.buyPlan;
  const next = s.nextBuyAt ?? null;
  if (plan === undefined || next === null || next > at) return s;
  return { ...s, nextBuyAt: nextRun(plan, at) };
}

/**
 * Áp version mới (Edit, DOMAIN 7.4) cho bot S6 đang chạy (#615): giữ số dư, phí, lệnh, mốc rebalance, giá vốn và tiến độ
 * kế hoạch mua; KHÔNG mua lại khoản đầu tư. Còn lệnh IOC chờ thì hoãn (engine thử lại vòng sau). Bot chưa mua được gì
 * (đang chờ giá lúc start) thì khởi tạo lại như bot mới.
 */
export function applyRebalancingVersion(
  c: RebalancingConfig,
  s: RebalancingState,
): RebalancingState | null {
  // Đang "Sell and stop" (bot `stopping`): không áp version; engine bỏ version chờ khi bot dừng.
  if (Object.keys(s.pending).length > 0 || (s.sell ?? null) !== null) return null;
  if (nothingBoughtYet(s))
    return {
      ...initial(c),
      prices: s.prices,
      ...(s.books === undefined ? {} : { books: s.books }),
      booksAt: s.booksAt ?? null,
      ...(s.resumes === undefined ? {} : { resumes: s.resumes }),
    };
  const holdings = { ...zeros(c), ...s.holdings };
  const book =
    s.cost === undefined
      ? {}
      : { cost: { ...zeros(c), ...s.cost }, realized: { ...zeros(c), ...(s.realized ?? {}) } };
  const base: RebalancingState = { ...s, holdings, ...book };
  const plan = c.buyPlan;
  if (plan === undefined) {
    // Bỏ kế hoạch mua: ngân sách chưa tới kỳ không được đầu tư (tiền vẫn nằm trong Spot của người dùng).
    const rest: RebalancingState = { ...base };
    delete rest.reserve;
    delete rest.buysDone;
    delete rest.nextBuyAt;
    delete rest.dip;
    delete rest.buyRound;
    return rest;
  }
  if (s.buysDone === undefined) {
    // Bot đã mua một lần lúc start, nay thêm kế hoạch mua: không có tiền mới, kế hoạch coi như đã xong.
    return {
      ...base,
      reserve: "0",
      buysDone: plan.buyCount,
      nextBuyAt: null,
      dip: null,
      buyRound: null,
    };
  }
  const done = s.buysDone;
  const dip = s.dip ?? null;
  return {
    ...base,
    reserve: dec(plan.amountPerBuy)
      .mul(Math.max(0, plan.buyCount - done))
      .toString(),
    // Lịch có thể đã đổi: tính lại ở nhịp kế tiếp từ lúc đó.
    nextBuyAt: null,
    // Tắt "Wait for a dip" khi đang chờ: mua phần còn chờ ngay ở nhịp kế.
    dip: dip === null ? null : c.dipWait === true ? dip : { ...dip, until: dip.since },
  };
}

/** Bot chưa mua được gì (đang chờ giá lúc start): version mới / lần chạy mới khởi tạo lại như bot mới. */
function nothingBoughtYet(s: {
  phase: string;
  holdings: Record<string, string>;
  building?: unknown;
  buysDone?: number | undefined;
}): boolean {
  return (
    s.phase === "waiting_prices" &&
    Object.values(s.holdings).every((h) => dec(h).isZero()) &&
    (s.building ?? null) === null &&
    (s.buysDone ?? 0) === 0
  );
}

const savedRunSchema = z.object({
  phase: z.enum(["waiting_prices", "running", "halted"]),
  holdings: z.record(z.string(), decimalStringSchema),
  cash: decimalStringSchema,
  pending: z.record(z.string(), z.unknown()),
  building: z.unknown().optional(),
  buysDone: z.number().int().nonnegative().optional(),
  /** "Sell and stop" (DEC-409, #615 PR2) ghi `sell` vào state khi bắt đầu bán. */
  sell: z.unknown().optional(),
});

/**
 * Start again bot S6 đã dừng (DEC-412): state cuối của lần chạy trước có cho chạy tiếp được không. Hàm thuần, api dùng để
 * từ chối trước khi tạo version mới, không đoán:
 * - `continue`: còn giữ cổ phiếu, không còn lệnh chờ → chạy tiếp như Resume (`continueRebalancingRun`);
 * - `fresh`: chưa mua được gì → lần chạy mới như bot mới (không có gì để mua lại);
 * - `sold`: đã "Sell and stop" (state có `sell`) hoặc không còn giữ mã nào sau khi đã mua;
 * - `unknown`: state thiếu / không đọc được, hoặc còn lệnh IOC chờ (chưa biết đã khớp bao nhiêu).
 */
export function checkRebalancingRun(saved: unknown): "continue" | "fresh" | "sold" | "unknown" {
  const r = savedRunSchema.safeParse(saved);
  if (!r.success) return "unknown";
  const s = r.data;
  if (s.sell !== undefined) return "sold";
  if (Object.keys(s.pending).length > 0) return "unknown";
  if (nothingBoughtYet(s)) return "fresh";
  if (Object.values(s.holdings).every((h) => dec(h).isZero())) return "sold";
  return "continue";
}

/**
 * Start again (DEC-86) của bot S6 = chạy tiếp như Resume (DEC-412, DEC-410 mục 10). Gieo state của lần chạy mới từ state
 * cuối của lần trước: lệnh IOC còn ghi chờ coi như đã xong (fill trễ vẫn nhận qua `recent`, như `resume()`), rồi áp config
 * của version mới bằng `applyRebalancingVersion` (giữ số dư, phí, giá vốn, mốc rebalance, tiến độ kế hoạch mua; KHÔNG mua
 * lại khoản đầu tư). State trả về ở `halted` để sự kiện `resumed` của engine (kèm giá mới nhất) chạy tiếp đúng đường
 * Resume (DEC-240); bot chưa mua gì thì khởi tạo lại như bot mới. Phần mua sau rebalance của lần trước (`followBuys`) bỏ:
 * quyết định cũ, giá cũ.
 */
export function continueRebalancingRun(
  c: RebalancingConfig,
  last: RebalancingState,
): RebalancingState {
  let st: RebalancingState = last;
  for (const id of Object.keys(last.pending)) st = settle(st, id);
  st = { ...st, pendingSince: null };
  const applied = applyRebalancingVersion(c, st) ?? st;
  if (applied.phase === "waiting_prices") return applied;
  return { ...applied, phase: "halted", followBuys: null, continued: true };
}

/** Đủ giá và sổ lệnh của mọi market: mua lần đầu (All now hoặc phần 1 của Over N hours). */
function readyToStart(c: RebalancingConfig, s: RebalancingState, at: number): boolean {
  return (
    s.phase === "waiting_prices" &&
    tradables(c).every((a) => s.prices[a.market ?? ""] !== undefined) &&
    booksReady(c, s, at)
  );
}

function startAllocation(
  c: RebalancingConfig,
  state: RebalancingState,
  ctx: StepContext,
  at: number,
): StepResult<RebalancingState> {
  const plan = c.buyPlan;
  if (plan !== undefined) {
    // Kế hoạch mua (#615): không mua lần đầu; lần mua thứ nhất theo lịch. `round` = 1 như sau Initial allocation để
    // rebalance sau đó có câu "Rebalanced" và clOrdID `rebal:<n>` như bot cũ.
    return {
      actions: [],
      state: {
        ...state,
        phase: "running",
        round: Math.max(1, state.round),
        lastRebalanceAt: state.lastRebalanceAt ?? at,
        nextBuyAt: state.nextBuyAt ?? nextRun(plan, at),
      },
    };
  }
  const parts = initialParts(c);
  if (parts !== null) {
    const first = buildPart(c, { ...state, phase: "running" }, ctx, at, at, 1, parts);
    return { actions: first.actions, state: { ...first.state, phase: "running" } };
  }
  const started = rebalance(
    c,
    { ...state, phase: "running" },
    ctx,
    at,
    "Bought each asset up to its target weight.",
  );
  return { actions: started.actions, state: { ...started.state, phase: "running" } };
}

/**
 * Resume sau khi bot tự pause (DEC-240): giữ số dư thật, coi các lệnh IOC còn chờ là đã xong (fill trễ vẫn được
 * nhận). Chưa mua được gì thì mua lần đầu lại từ đầu; đang mua dần thì mua tiếp phần kế; còn lại rebalance như thường.
 */
function resume(s: RebalancingState, planned: boolean): StepResult<RebalancingState> {
  let st: RebalancingState = { ...s, resumes: (s.resumes ?? 0) + 1 };
  for (const id of Object.keys(s.pending)) st = settle(st, id);
  const empty = Object.values(st.holdings).every((h) => dec(h).isZero());
  // Bot có kế hoạch mua không có lần mua đầu để làm lại: chạy tiếp theo lịch (#615).
  const restart = !planned && empty && (st.building ?? null) === null;
  return {
    actions: [],
    state: { ...st, phase: restart ? "waiting_prices" : "running", pendingSince: null },
  };
}

/** Đỉnh sổ lệnh engine gửi kèm timer: giữ bản mới nhất của từng market (đọc lỗi thì giữ bản cũ). */
function withBooks(s0: RebalancingState, e: StrategyEvent): RebalancingState {
  if (e.type !== "timer" || e.books === undefined) return s0;
  return {
    ...s0,
    books: {
      ...s0.books,
      ...Object.fromEntries(
        Object.entries(e.books).flatMap(([m, b]) => (b === null ? [] : [[m, b] as const])),
      ),
    },
    booksAt: e.at,
    // Sổ trả null (một phía rỗng hoặc đọc lỗi): nhớ để lần mua theo kế hoạch tự bỏ mã đó (#615).
    emptyBooks: Object.entries(e.books)
      .filter(([, b]) => b === null)
      .map(([m]) => m),
  };
}

/**
 * Ghi một fill vào số dư, phí, giá vốn và tiến độ lần mua. null khi fill không thuộc lệnh nào đã biết hoặc không còn gì để
 * tính (fill phát lại). `ended`: lệnh đang chờ đã khớp đủ (đã `settle`). `value` / `fee`: phần được tính của fill này.
 */
function bookFill(
  s: RebalancingState,
  e: Extract<StrategyEvent, { type: "fill" }>,
): {
  state: RebalancingState;
  ended: boolean;
  order: RebalOrder;
  value: Decimal;
  fee: string;
} | null {
  const live = s.pending[e.clOrdID];
  const p = live ?? s.recent?.[e.clOrdID];
  if (p === undefined) return null;
  // Lệnh có ghi khối lượng: chỉ tính tới đủ khối lượng (fill phát lại / khớp trễ không cộng trùng).
  const room = p.qty === undefined ? dec(e.quantity) : dec(p.qty).sub(p.filled ?? "0");
  const q = Decimal.min(room, e.quantity);
  if (!q.gt(0)) return null;
  const fee = q.lt(e.quantity) ? dec(e.fee).mul(q).div(e.quantity).toString() : e.fee;
  const value = mul(e.price, q);
  const next: RebalOrder = { ...p, filled: add(p.filled ?? "0", q).toString() };
  // Giá vốn từng mã (#615): chỉ khi state có sổ giá vốn (bot cũ thiếu → "Not available").
  const costs =
    s.cost === undefined
      ? {}
      : applyCost(
          { cost: s.cost, realized: s.realized ?? {} },
          p.asset,
          p.side,
          s.holdings[p.asset] ?? "0",
          q,
          e.price,
          fee,
        );
  const r = s.buyRound ?? null;
  const round =
    r !== null && p.buy === r.k
      ? {
          buyRound: {
            k: r.k,
            spent: add(r.spent, value).add(fee).toString(),
            stocks: r.stocks.includes(p.asset) ? r.stocks : [...r.stocks, p.asset],
          },
        }
      : {};
  let state: RebalancingState = {
    ...s,
    ...(live === undefined
      ? { recent: { ...s.recent, [e.clOrdID]: next } }
      : { pending: { ...s.pending, [e.clOrdID]: next } }),
    holdings: {
      ...s.holdings,
      [p.asset]: (p.side === "buy" ? add : sub)(s.holdings[p.asset] ?? "0", q).toString(),
    },
    cash: (p.side === "buy" ? dec(s.cash).sub(value) : dec(s.cash).add(value)).sub(fee).toString(),
    fees: add(s.fees, fee).toString(),
    ...costs,
    ...round,
  };
  // Khớp đủ (hoặc lệnh của state cũ không ghi khối lượng): lệnh xong.
  const ended =
    live !== undefined && (next.qty === undefined || dec(next.filled ?? "0").gte(next.qty));
  if (ended) state = settle(state, e.clOrdID);
  return { state, ended, order: next, value, fee };
}

// ── "Sell and stop" (#615 PR2, DEC-409) ─────────────────────────────────────────────────────────────────────────────

/** Sổ dùng được để bán một market: có trong lần đọc gần nhất và không nằm trong danh sách sổ rỗng / đọc lỗi. */
const sellBook = (s: RebalancingState, market: string): BookTop | null =>
  (s.emptyBooks ?? []).includes(market) ? null : (s.books?.[market] ?? null);

/** Giá dùng để xét phần lẻ: giá bán theo bid nếu có sổ, không thì giá gần nhất bot biết; không có thì null. */
function dustPrice(s: RebalancingState, market: string, rules: MarketRules): string | null {
  const b = sellBook(s, market);
  if (b !== null && dec(b.bid).gt(0)) return sellPrice(b.bid, rules);
  return s.prices[market] ?? null;
}

const pendingFor = (s: RebalancingState, asset: string): boolean =>
  Object.values(s.pending).some((o) => o.asset === asset);

/**
 * Kết thúc "Sell and stop": ghi "Sold and stopped" khi mọi mã chỉ còn phần lẻ dưới mức tối thiểu; còn mã chưa bán (quá 24
 * giờ, hoặc SoDEX từ chối quá `SELL_MAX_REJECTS` lần) thì ghi rõ số chưa bán từng mã và bật Needs attention. Engine thấy
 * `status = done` thì làm nốt Stop (huỷ lệnh còn lại, đối soát lệnh unknown, ghi `stopped` với STOPPED_BY_USER).
 */
function finishSell(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  expired: boolean,
): StepResult<RebalancingState> {
  const sell = s.sell ?? newSellStop(0);
  const dust: { asset: string; qty: string }[] = [];
  const unsold: { asset: string; qty: string }[] = [];
  const rejected: string[] = [];
  for (const a of tradables(c)) {
    const h = s.holdings[a.asset] ?? "0";
    if (!dec(h).gt(0)) continue;
    const rules = ctx.rules[a.market ?? ""];
    if (rules !== undefined && isDust(h, dustPrice(s, a.market ?? "", rules), rules)) {
      dust.push({ asset: a.asset, qty: h });
      continue;
    }
    unsold.push({ asset: a.asset, qty: h });
    if ((sell.rejects[a.asset] ?? 0) >= SELL_MAX_REJECTS) rejected.push(a.asset);
  }
  const actions: StrategyAction[] =
    unsold.length === 0
      ? [{ type: "log", decision: "Sold and stopped", why: soldWhy(sell.proceeds, dust) }]
      : [
          {
            type: "log",
            decision: "Stopped before selling everything",
            why: unsoldWhy(sell.proceeds, unsold, expired || rejected.length === 0, rejected),
          },
          { type: "flag", needsAttention: true },
        ];
  return {
    actions,
    state: {
      ...s,
      phase: "halted",
      sell: { ...sell, status: "done", outcome: unsold.length === 0 ? "sold" : "unsold" },
    },
  };
}

/**
 * Xong chưa: không còn lệnh chờ nào, và mọi mã hoặc là phần lẻ (ở giá bán theo sổ, hoặc giá gần nhất) hoặc đã bị SoDEX từ
 * chối quá số lần. Mã chưa có giá nào mà còn số dư thì chưa xong (chờ sổ / hết 24 giờ).
 */
function sellFinished(c: RebalancingConfig, s: RebalancingState, ctx: StepContext): boolean {
  if (Object.keys(s.pending).length > 0) return false;
  const sell = s.sell ?? null;
  if (sell === null) return false;
  return tradables(c).every((a) => {
    const h = s.holdings[a.asset] ?? "0";
    if (!dec(h).gt(0)) return true;
    if ((sell.rejects[a.asset] ?? 0) >= SELL_MAX_REJECTS) return true;
    const rules = ctx.rules[a.market ?? ""];
    return rules !== undefined && isDust(h, dustPrice(s, a.market ?? "", rules), rules);
  });
}

/** Sau mỗi sự kiện: xong thì kết thúc. */
function maybeFinish(
  c: RebalancingConfig,
  r: StepResult<RebalancingState>,
  ctx: StepContext,
): StepResult<RebalancingState> {
  if (!sellStopActive(r.state) || !sellFinished(c, r.state, ctx)) return r;
  const done = finishSell(c, r.state, ctx, false);
  return { actions: [...r.actions, ...done.actions], state: done.state };
}

/** Người dùng chọn "Sell and stop": thôi mua (bỏ lần mua đang chờ giá bật lên / phần mua sau rebalance), bắt đầu bán. */
function startSellStop(
  c: RebalancingConfig,
  s: RebalancingState,
  ctx: StepContext,
  at: number,
): StepResult<RebalancingState> {
  if ((s.sell ?? null) !== null) return { actions: [], state: s };
  const state: RebalancingState = {
    ...s,
    sell: newSellStop(at),
    building: null,
    ...(s.dip === undefined ? {} : { dip: null }),
    ...(s.followBuys === undefined ? {} : { followBuys: null }),
    ...(s.buyRound === undefined ? {} : { buyRound: null }),
  };
  // Không giữ gì (chưa mua được gì): xong ngay.
  return maybeFinish(c, { actions: [], state }, ctx);
}

/**
 * Nhịp 60 s (timer có sổ lệnh) khi đang bán: mỗi mã một lệnh IOC bán `min(holding, 25% bidNotional)` ở `bid × (1 − 0,3%)`.
 * Mã còn lệnh chờ (kể cả lệnh `unknown` chưa đối soát, quy tắc 7) không đặt phần kế. Sổ rỗng / HALT hoặc quá mỏng: mã
 * đó chờ, ghi Decisions một lần mỗi đợt chờ, mã khác bán tiếp. Quá 24 giờ thì thôi đặt lệnh; kết thúc khi lệnh còn chờ đã
 * xong (hoặc quá thêm `REBAL_PENDING_TIMEOUT_MS` × 15 để không bao giờ treo).
 */
function sellTimer(
  c: RebalancingConfig,
  s0: RebalancingState,
  e: Extract<StrategyEvent, { type: "timer" }>,
  ctx: StepContext,
): StepResult<RebalancingState> {
  const sell = s0.sell ?? null;
  if (sell === null) return { actions: [], state: s0 };
  let s = withBooks(s0, e);
  // Lệnh rebalance / mua đặt TRƯỚC khi bán (không phải lệnh bán): quá hạn chờ thì coi như xong như thường lệ. Lệnh bán thì
  // chỉ xong khi engine báo (orderDone / khớp đủ / từ chối), để lệnh unknown chặn phần kế của mã đó.
  if (
    s.pendingSince != null &&
    e.at - s.pendingSince >= REBAL_PENDING_TIMEOUT_MS &&
    Object.values(s.pending).some((o) => o.close !== true)
  ) {
    for (const [id, o] of Object.entries(s.pending)) if (o.close !== true) s = settle(s, id);
  }
  if (e.at - sell.since >= SELL_MAX_MS) {
    const closing = Object.values(s.pending).some((o) => o.close === true);
    if (closing && e.at - sell.since < SELL_MAX_MS + 15 * REBAL_PENDING_TIMEOUT_MS)
      return { actions: [], state: s === s0 ? s0 : s };
    return finishSell(c, s, ctx, true);
  }
  if (e.books === undefined) return { actions: [], state: s === s0 ? s0 : s };
  const actions: StrategyAction[] = [];
  let waiting: SellStop["waiting"] = { ...sell.waiting };
  const n = { ...sell.n };
  const pending = { ...s.pending };
  let placed = false;
  for (const a of tradables(c)) {
    const market = a.market ?? "";
    const rules = ctx.rules[market];
    if (rules === undefined) continue;
    const h = s.holdings[a.asset] ?? "0";
    if (!dec(h).gt(0) || pendingFor(s, a.asset)) continue;
    if ((sell.rejects[a.asset] ?? 0) >= SELL_MAX_REJECTS) continue;
    if ((sell.retryAt[a.asset] ?? 0) > e.at) continue;
    // Sổ có bid mà không có ask: engine gửi riêng phía mua (`bids`, DEC-416); lệnh bán chỉ cần phía đó.
    const book = sellBook(s, market) ?? e.bids?.[market] ?? null;
    const size = sellSize(h, book, rules, s.prices[market] ?? null);
    if (size.kind === "dust") continue;
    if (size.kind === "wait") {
      if (waiting[a.asset] !== size.reason) {
        waiting[a.asset] = size.reason;
        actions.push({ type: "log", ...waitLine(size.reason, a.asset, market, rules) });
      }
      continue;
    }
    // Chờ lệnh trước chưa rõ kết quả (`unsettled`): chỉ hết chờ khi một lệnh bán của mã này thật sự đi (engine báo khớp /
    // xong / SoDEX từ chối), để engine giữ lại mỗi nhịp mà Decisions chỉ ghi một lần.
    if (waiting[a.asset] !== "unsettled") waiting = without(waiting, a.asset);
    const k = (n[a.asset] ?? 0) + 1;
    n[a.asset] = k;
    const tag = `${SELL_STOP_TAG}${a.asset}:${String(k)}`;
    const id = clOrdId(ctx.botId, ctx.version, tag);
    pending[id] = { asset: a.asset, side: "sell", qty: size.quantity, filled: "0", close: true };
    placed = true;
    actions.push({
      type: "place",
      order: {
        clOrdID: id,
        market,
        engine: "spot",
        side: "sell",
        type: "limit",
        price: size.price,
        quantity: size.quantity,
        timeInForce: "IOC",
        reduceOnly: false,
        tag,
      },
    });
  }
  const state: RebalancingState = {
    ...s,
    pending,
    pendingSince: placed ? e.at : (s.pendingSince ?? null),
    sell: { ...sell, waiting, n },
  };
  return maybeFinish(c, { actions, state }, ctx);
}

/** Một lệnh bán đã xong (khớp đủ / orderDone): "Selling" · "{T}: sold {q}; {left} left." nếu có khớp. */
function soldLine(s: RebalancingState, o: RebalOrder): StrategyAction[] {
  if (o.close !== true || !dec(o.filled ?? "0").gt(0)) return [];
  return [
    {
      type: "log",
      decision: "Selling",
      why: sellingWhy(o.asset, o.filled ?? "0", s.holdings[o.asset] ?? "0"),
    },
  ];
}

/**
 * Một lệnh bán của mã đã thật sự đi (khớp / xong / SoDEX từ chối): đợt chờ "lệnh trước chưa rõ kết quả" của mã đó hết
 * (DEC-416), lần chờ sau lại ghi Decisions.
 */
function settled(s: RebalancingState, o: RebalOrder): RebalancingState {
  const sell = s.sell ?? null;
  if (o.close !== true || sell?.waiting[o.asset] !== "unsettled") return s;
  return { ...s, sell: { ...sell, waiting: without(sell.waiting, o.asset) } };
}

/** Bước của bot đang (hoặc đã) "Sell and stop". Đã xong (`done`): chỉ còn ghi fill tới trễ và orderDone. */
function stepSelling(
  c: RebalancingConfig,
  s: RebalancingState,
  e: StrategyEvent,
  ctx: StepContext,
): StepResult<RebalancingState> {
  const sell = s.sell ?? null;
  if (sell === null) return { actions: [], state: s };
  const active = sell.status === "selling";
  if (e.type === "timer") return active ? sellTimer(c, s, e, ctx) : { actions: [], state: s };
  if (e.type === "fill") {
    const booked = bookFill(s, e);
    if (booked === null) return { actions: [], state: s };
    const proceeds =
      booked.order.close === true
        ? booked.value
            .sub(booked.fee)
            .add(dec(booked.state.sell?.proceeds ?? "0"))
            .toString()
        : null;
    const state: RebalancingState =
      proceeds === null || booked.state.sell == null
        ? booked.state
        : { ...booked.state, sell: { ...booked.state.sell, proceeds } };
    if (!active) return { actions: [], state };
    const actions = booked.ended ? soldLine(state, booked.order) : [];
    return maybeFinish(c, { actions, state: settled(state, booked.order) }, ctx);
  }
  if (e.type === "orderDone") {
    const o = s.pending[e.clOrdID];
    if (o === undefined) return { actions: [], state: s };
    const state = settle(s, e.clOrdID);
    if (!active) return { actions: [], state };
    return maybeFinish(c, { actions: soldLine(state, o), state: settled(state, o) }, ctx);
  }
  if (e.type === "orderReject") {
    const o = s.pending[e.clOrdID];
    if (o === undefined) return { actions: [], state: s };
    let state = settle(s, e.clOrdID);
    const actions: StrategyAction[] = [];
    if (active && o.close === true && e.code === SELL_WAIT_UNKNOWN) {
      // DEC-416: engine giữ lệnh vì market còn lệnh `unknown` chưa báo kết thúc (quy tắc 7). Lệnh không rời DeskLabs:
      // không tính lần từ chối, thử lại nhịp sau; Decisions một lần mỗi đợt chờ.
      if (sell.waiting[o.asset] !== "unsettled") {
        const a = tradables(c).find((x) => x.asset === o.asset);
        const market = a?.market ?? "";
        actions.push({ type: "log", ...waitLine("unsettled", o.asset, market, ctx.rules[market]) });
        state = {
          ...state,
          sell: { ...sell, waiting: { ...sell.waiting, [o.asset]: "unsettled" } },
        };
      }
    } else if (active && o.close === true) {
      // Lệnh bán bị từ chối: không pause (người dùng đang Stop); mã đó chờ rồi thử lại. Chỉ SoDEX từ chối mới tính vào
      // ngưỡng bỏ cuộc (DEC-416); DeskLabs tự chặn (SELF_TRADE_BLOCKED, RISK_PER_TRADE…) chỉ chờ, không đếm.
      const fromSodex = e.sodex === true;
      const rejects = (sell.rejects[o.asset] ?? 0) + (fromSodex ? 1 : 0);
      state = {
        ...state,
        sell: {
          ...sell,
          rejects: { ...sell.rejects, [o.asset]: rejects },
          retryAt: { ...sell.retryAt, [o.asset]: e.at + SELL_REJECT_WAIT_MS },
        },
      };
      if (fromSodex) state = settled(state, o);
    }
    if (!active) return { actions: [], state };
    return maybeFinish(c, { actions: [...actions, ...soldLine(state, o)], state }, ctx);
  }
  // tick / resumed / sự kiện khác: không làm gì khi đang bán.
  return { actions: [], state: s };
}

export function stepRebalancing(
  c: RebalancingConfig,
  s0: RebalancingState,
  e: StrategyEvent,
  ctx: StepContext,
): StepResult<RebalancingState> {
  if (e.type === "sellStop") return startSellStop(c, s0, ctx, e.at);
  if ((s0.sell ?? null) !== null) return stepSelling(c, s0, e, ctx);
  if (e.type === "resumed") {
    // State gieo bởi Start again (DEC-415): `resumed` đầu tiên đã tới, bỏ cờ.
    let base = s0;
    if (s0.continued !== undefined) {
      base = { ...s0 };
      delete base.continued;
    }
    if (c.buyPlan === undefined)
      return base.phase === "halted"
        ? resume({ ...base, prices: { ...base.prices, ...e.prices } }, false)
        : { actions: [], state: base };
    // Kế hoạch mua (#615): lần mua lỡ trong lúc pause không mua bù (số lần mua giữ nguyên, kế hoạch dài thêm).
    const r =
      base.phase === "halted"
        ? resume({ ...base, prices: { ...base.prices, ...e.prices } }, true)
        : { actions: [], state: base };
    return { actions: r.actions, state: skipMissed(c, r.state, e.at) };
  }
  // Đã dừng: chỉ nhận fill (khớp trễ vào số dư) và orderDone.
  if (s0.phase === "halted" && e.type !== "fill" && e.type !== "orderDone")
    return { actions: [], state: s0 };
  const s = withBooks(s0, e);
  if (e.type === "tick") {
    const state = { ...s, prices: { ...s.prices, [e.market]: e.price } };
    if (readyToStart(c, state, e.at)) return startAllocation(c, state, ctx, e.at);
    return guards(c, state) ?? { actions: [], state };
  }
  if (e.type === "timer" && readyToStart(c, s, e.at)) return startAllocation(c, s, ctx, e.at);
  if (e.type === "timer" && s.phase === "running" && Object.keys(s.pending).length > 0) {
    // Lệnh chờ không bao giờ có `orderDone`: quá hạn thì coi như xong (state cũ thiếu giờ đặt thì bắt đầu đếm).
    if (s.pendingSince == null) return { actions: [], state: { ...s, pendingSince: e.at } };
    if (e.at - s.pendingSince < REBAL_PENDING_TIMEOUT_MS) return { actions: [], state: s };
    let st = s;
    for (const id of Object.keys(s.pending)) st = settle(st, id);
    return c.buyPlan === undefined ? { actions: [], state: st } : closeRound(c, st);
  }
  if (e.type === "timer" && s.phase === "running" && Object.keys(s.pending).length === 0) {
    const b = s.building ?? null;
    if (b !== null) {
      // Đang mua dần: chưa rebalance theo ngưỡng hay lịch cho tới khi mua xong phần cuối.
      const parts = initialParts(c) ?? b.part + 1;
      if (e.at < b.startedAt + b.part * INITIAL_PART_MS) return { actions: [], state: s };
      // Phần kế tiếp cần sổ lệnh còn mới; chưa có thì chờ (không đếm phần).
      if (!booksReady(c, s, e.at)) return { actions: [], state: s };
      return buildPart(c, s, ctx, e.at, b.startedAt, b.part + 1, parts);
    }
    if (c.buyPlan !== undefined) return planTimer(c, s, ctx, e.at, e.books !== undefined);
    const weights = currentWeights(c, s);
    const drift = c.assets.reduce(
      (m, a) => Decimal.max(m, (weights[a.asset] ?? new Decimal(0)).sub(a.weightPct).abs()),
      new Decimal(0),
    );
    const due =
      c.rebalanceWhen === "threshold"
        ? c.thresholdPct !== undefined && drift.gt(c.thresholdPct)
        : s.lastRebalanceAt === null || e.at >= nextScheduled(c, s.lastRebalanceAt);
    if (!due) return { actions: [], state: s };
    // Chưa có sổ lệnh còn mới cho mọi market: chờ lần sau, không đặt lệnh theo giá khớp gần nhất.
    if (!booksReady(c, s, e.at)) return { actions: [], state: s };
    return rebalance(
      c,
      s,
      ctx,
      e.at,
      c.rebalanceWhen === "threshold"
        ? `Largest drift ${drift.toDecimalPlaces(2).toString()}%.`
        : "Scheduled rebalance.",
    );
  }
  if (e.type === "orderReject" && s.pending[e.clOrdID] !== undefined) {
    // Lệnh mua theo kế hoạch bị SoDEX từ chối vì thiếu số dư (engine phân loại): như Recurring Buy (#615).
    const low = s.pending[e.clOrdID]?.buy !== undefined && e.insufficientMargin === true;
    return {
      actions: [
        { type: "pause", reason: low ? ReasonCode.insufficientBalance : ReasonCode.orderRejected },
      ],
      state: { ...s, phase: "halted" },
    };
  }
  if (e.type === "orderDone" && s.pending[e.clOrdID] !== undefined) {
    const st = settle(s, e.clOrdID);
    return c.buyPlan === undefined ? { actions: [], state: st } : closeRound(c, st);
  }
  if (e.type === "fill") {
    const booked = bookFill(s, e);
    if (booked === null) return { actions: [], state: s };
    const guarded = guards(c, booked.state);
    if (guarded !== null || !booked.ended || c.buyPlan === undefined)
      return guarded ?? { actions: [], state: booked.state };
    return closeRound(c, booked.state);
  }
  return { actions: [], state: s };
}

export const rebalancing: StrategyModule<RebalancingConfig, RebalancingState> = {
  initialState: initial,
  step: stepRebalancing,
  applyVersion: (c, s) => applyRebalancingVersion(c, s),
  continueRun: (c, s) => continueRebalancingRun(c, s),
};

export {
  REBAL_BUY_DONE_RE,
  REBAL_BUY_SPENT_RE,
  REBAL_LOG,
  rebalBuyDoneDecision,
  rebalBuyDoneWhy,
} from "./log";
