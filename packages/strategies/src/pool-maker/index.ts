import {
  bpsText,
  dec,
  Decimal,
  poolChildBps,
  poolChildPrice,
  poolInBand,
  poolLevelChildren,
  poolPriceBps,
  ReasonCode,
  type PoolChild,
  type PoolMakerConfig,
} from "@drift/shared";

import {
  fastMove,
  isFlatPosition,
  MAKER_FAST,
  makerCostUsed,
  makerUnrealized,
  remainingQty,
  sweepOrders,
} from "../common/maker";
import { clOrdId } from "../core/ids";
import { applyFill, emptyLedger, type Ledger } from "../core/ledger";
import { meetsMinimum, roundQty } from "../core/rounding";
import type {
  BookTop,
  MarketRules,
  OrderIntent,
  StepContext,
  StepResult,
  StrategyAction,
  StrategyEvent,
  StrategyModule,
} from "../core/types";

// Pool Bot (`pool_maker`, DEC-446, chỉ role team, Ondo Perps). Treo lệnh post-only (GTX) nhiều bậc gần giá giữa sổ Ondo để
// nhận Liquidity Pool hằng tuần; lệnh bị khớp là chi phí, không phải mục tiêu.
// - Mỗi bậc chia bid / ask thành `orders` lệnh con bằng nhau, rải đều từ bps − 1 tới bps + 1 (`poolLevelChildren`), giá làm
//   tròn ra xa giá giữa. Lệnh con nằm ngoài band của bậc sau khi làm tròn thì lùi một tick về phía giá giữa; vẫn ngoài thì
//   bỏ (form / API đã chặn cấu hình như vậy, đây là lưới an toàn khi tick lớn so với giá).
// - Giữ trong band có trễ: lệnh đang nằm chỉ được sửa khi rời band của bậc, hoặc lệch giá đích quá `repriceBps`. Sửa bằng
//   `amend` (Ondo, `venueOpts.amendMaxBp`); lệch quá mức amend, đã khớp một phần, hoặc sàn không có amend thì huỷ rồi đặt.
//   Ô (phía × bậc × thứ tự) còn lệnh đang huỷ thì không đặt lệnh mới tới khi sàn xác nhận (DEC-257 theo từng ô).
// - Refills / hour: bậc bị khớp (mỗi lệnh tính một lần) đủ số lần trong một giờ trượt thì huỷ lệnh của bậc đó và nghỉ tới
//   khi lần khớp cũ nhất ra khỏi cửa sổ.
// - Max inventory chung mọi bậc: lệnh mở mỗi phía chỉ được treo phần còn chỗ (vị thế xấu nhất nếu mọi lệnh phía đó khớp
//   ≤ trần), ưu tiên L1. Chạm trần thì phía làm tăng vị thế ngừng mở, bot đặt lệnh đóng post-only ở khoảng cách L1, gửi
//   reduce-only (OndoGateway bỏ reduce-only của lệnh GTX theo DEC-430; engine đọc vị thế thật trước khi gửi, DEC-443).
// - Pull quotes on fast moves: như "Pause on fast moves" của Market Making (`MAKER_FAST`): rút lệnh mở, giữ lệnh đóng.
// - Cost budget (80% cảnh báo, 100% dừng) và Position loss limit như Market Making.

export interface PoolOrder {
  side: "buy" | "sell";
  /** close = lệnh đóng vị thế lúc chạm Max inventory, hoặc lệnh đóng lúc dừng. */
  role: "open" | "close";
  /** Bậc (0 = L1) và thứ tự lệnh con trong bậc; null với lệnh đóng. */
  level: number | null;
  index: number | null;
  price: string;
  qty: string;
  filled: string;
  status: "live" | "cancelling" | "done";
  /** Thời điểm đổi `status` / giá gần nhất (ms). */
  since: number;
  /** Lần khớp đầu tiên đã được tính vào Refills / hour của bậc. */
  counted?: boolean;
}

export interface PoolMakerState {
  phase: "running" | "halted";
  /** Giá khớp gần nhất (`tick`): dùng cho "Pull quotes on fast moves" và lãi lỗ khi chưa có sổ. */
  last: string | null;
  /** Đỉnh sổ gần nhất và lúc có sổ đó (ms). Giá giữa = (bid + ask) / 2. */
  book: BookTop | null;
  bookAt: number | null;
  lastRefresh: number | null;
  cycle: number;
  /** Mọi lệnh đã gửi theo clOrdID; lệnh `done` được giữ 10 phút để nhận fill tới muộn. */
  orders: Record<string, PoolOrder>;
  requoteDue: boolean;
  ledger: Ledger;
  volume: string;
  makerVolume: string;
  /** Vị thế lớn nhất từng có (USD). */
  maxInventory: string;
  warned: boolean;
  /** Mốc khớp (ms) trong giờ qua của từng bậc. */
  refills: number[][];
  /** Bậc đang nghỉ vì Refills / hour tới lúc này (ms); null = đang treo. */
  pausedUntil: (number | null)[];
  fastRecent: { t: number; p: string }[];
  /** Đang rút lệnh mở vì giá chạy nhanh, tới lúc này (ms); null = bình thường. */
  fastPauseUntil: number | null;
  /** Phía vị thế đã chạm Max inventory (chỉ đóng phía đó); null = chưa chạm. */
  capped: "long" | "short" | null;
  /** Chữ ký các bậc đang treo (để chỉ ghi "Rest levels" khi đổi). */
  restSig: string | null;
  /** Lần ghi "Requote" gần nhất và giá giữa lúc đó. */
  requoteLog: { at: number; mid: string } | null;
  /** Đang chờ sổ mới (đã ghi "Waiting" của đợt này). */
  staleWait: boolean;
  // P2 (#758). Field tuỳ chọn: state ghi trước P2 không có.
  /** Lần khớp gần nhất (ms): đối soát vị thế chỉ đếm độ lệch thấy sau fill này `POOL_DRIFT.settleMs`. */
  lastFillAt?: number | null;
  /** Vị thế thật đọc gần nhất (engine, `positionSync`) và lúc đọc. */
  real?: { size: string; at: number } | null;
  /** Độ lệch vị thế thật ↔ sổ cái đang đếm: cùng số thật và cùng sổ cái từ `since`. */
  drift?: { size: string; ledger: string; since: number } | null;
  /** Engine báo không đủ margin cho lệnh mở (`POOL_MARGIN_SHORT`): không đặt lệnh mở mới tới lúc này. */
  marginWaitUntil?: number | null;
  /** Lần ghi Decisions "Margin too low" gần nhất. */
  marginLogAt?: number | null;
  /** Engine không gửi lệnh đóng (vị thế thật 0 / ngược chiều / đọc lỗi, DEC-443): không đặt lệnh đóng mới tới lúc này. */
  closeWaitUntil?: number | null;
}

/** Cửa sổ trượt của Refills / hour. */
export const POOL_REFILL_WINDOW_MS = 3_600_000;
/** Sổ cũ hơn ngần này thì không đặt lệnh mới (lệnh đang nằm giữ nguyên). */
export const POOL_BOOK_MAX_AGE_MS = 2_000;
/** Báo giá lại sớm (fill, sàn xác nhận huỷ, sổ mới) cách lần trước ít nhất ngần này. */
export const POOL_MIN_REQUOTE_MS = 1_500;
/** "Requote" ghi Decisions tối đa mỗi ngần này. */
export const POOL_REQUOTE_LOG_MS = 60_000;
export const POOL_STALE_CANCEL_MS = 60_000;
export const POOL_KEEP_DONE_MS = 600_000;
/** Quyết định ghi vào Decisions khi Pool Bot tự dừng. */
export const POOL_BOT_STOPPED = "Pool Bot stopped";
/**
 * Mã `orderReject` engine báo khi lệnh mở không vừa margin đang có (kiểm trước khi gửi, P2 #758). Không bao giờ rời
 * DeskLabs.
 */
export const POOL_MARGIN_SHORT = "POOL_MARGIN_SHORT";
/** Mã `orderReject` engine báo khi không gửi lệnh đóng nằm sổ trên Ondo (DEC-443). */
export const POOL_CLOSE_HELD = ["NO_OPEN_POSITION", "POSITION_READ_FAILED"] as const;
/** Sau `POOL_MARGIN_SHORT`: không đặt lệnh mở mới trong chừng này. */
export const POOL_MARGIN_WAIT_MS = 30_000;
/** "Margin too low" ghi Decisions tối đa mỗi chừng này. */
export const POOL_MARGIN_LOG_MS = 600_000;
/** Sau khi engine giữ lệnh đóng (DEC-443): không đặt lại lệnh đóng trong chừng này (lần kiểm vị thế kế tiếp sửa sổ cái). */
export const POOL_CLOSE_WAIT_MS = 15_000;
/**
 * Đối soát vị thế (`positionSync`, P2): lấy vị thế thật làm chuẩn khi lệch ≥ một bước size liên tục `adoptMs`, số thật đọc
 * trong `freshMs` trước lúc áp, độ lệch chỉ đếm từ `settleMs` sau lần khớp gần nhất (số của sàn có thể chậm hơn luồng
 * fill), và không còn lệnh đang huỷ chưa rõ kết quả. Cùng ngưỡng với Market Making (`VM_DRIFT`, DEC-380).
 */
export const POOL_DRIFT = { adoptMs: 30_000, freshMs: 5_000, settleMs: 60_000 } as const;

const initial = (c: PoolMakerConfig): PoolMakerState => ({
  phase: "running",
  last: null,
  book: null,
  bookAt: null,
  lastRefresh: null,
  cycle: 0,
  orders: {},
  requoteDue: false,
  ledger: emptyLedger(),
  volume: "0",
  makerVolume: "0",
  maxInventory: "0",
  warned: false,
  refills: c.levels.map(() => []),
  pausedUntil: c.levels.map(() => null),
  fastRecent: [],
  fastPauseUntil: null,
  capped: null,
  restSig: null,
  requoteLog: null,
  staleWait: false,
});

/** Số bậc trong config có thể đổi giữa các version: đưa mảng theo bậc về đúng độ dài. */
function normalize(c: PoolMakerConfig, s: PoolMakerState): PoolMakerState {
  const n = c.levels.length;
  if (s.refills.length === n && s.pausedUntil.length === n) return s;
  return {
    ...s,
    refills: c.levels.map((_, i) => s.refills[i] ?? []),
    pausedUntil: c.levels.map((_, i) => s.pausedUntil[i] ?? null),
  };
}

/** Giá giữa của sổ còn mới (không chéo), hoặc null. */
export function poolMid(s: PoolMakerState, at: number): Decimal | null {
  const b = s.book;
  if (b === null || s.bookAt === null || at - s.bookAt > POOL_BOOK_MAX_AGE_MS) return null;
  const bid = dec(b.bid);
  const ask = dec(b.ask);
  if (!bid.gt(0) || !bid.lt(ask)) return null;
  return bid.add(ask).div(2);
}

/** Giá để tính lãi lỗ chưa chốt: giá giữa sổ gần nhất, không có thì giá khớp gần nhất. */
function markOf(s: PoolMakerState): string | null {
  const b = s.book;
  if (b !== null && dec(b.bid).gt(0) && dec(b.bid).lt(b.ask))
    return dec(b.bid).add(b.ask).div(2).toString();
  return s.last;
}

export function poolCostUsed(s: PoolMakerState): Decimal {
  return makerCostUsed(s.ledger, markOf(s));
}

const LEVEL = (i: number) => `L${String(i + 1)}`;
const base = (market: string) => market.split("-")[0] ?? market;
const hhmm = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

/**
 * Lệnh con trong band của bậc: giá làm tròn ra xa giá giữa vượt band thì lùi một tick về phía giá giữa (vẫn ở đúng phía giá
 * giữa); vẫn ngoài band thì null.
 */
function fitChild(child: PoolChild, mid: Decimal, rules: MarketRules): PoolChild | null {
  if (child.inBand) return child;
  const tick = dec(rules.tickSize);
  const closer = child.side === "buy" ? child.price.add(tick) : child.price.sub(tick);
  if (child.side === "buy" ? !closer.lt(mid) : !closer.gt(mid)) return null;
  const bps = poolPriceBps(closer, mid);
  if (!poolInBand(bps, child.band.band)) return null;
  return { ...child, price: closer, bps, inBand: true };
}

function intent(
  c: PoolMakerConfig,
  ctx: StepContext,
  side: "buy" | "sell",
  price: string,
  qty: string,
  tag: string,
  reduceOnly: boolean,
  market = false,
): OrderIntent {
  return {
    clOrdID: clOrdId(ctx.botId, ctx.version, tag),
    market: c.market,
    engine: "perps",
    side,
    type: market ? "market" : "limit",
    ...(market ? {} : { price }),
    quantity: qty,
    timeInForce: market ? "IOC" : "GTX",
    reduceOnly,
    tag,
  };
}

const slotOf = (o: { side: string; level: number | null; index: number | null }) =>
  `${o.side}:${String(o.level)}:${String(o.index)}`;

/** Bỏ mốc khớp đã ra khỏi cửa sổ một giờ. */
function pruneRefills(refills: number[][], at: number): number[][] {
  return refills.map((xs) => xs.filter((t) => at - t < POOL_REFILL_WINDOW_MS));
}

/**
 * Bậc hết nghỉ (lần khớp cũ nhất đã ra khỏi cửa sổ, số lần trong giờ qua dưới trần): gỡ nghỉ, ghi Decisions. Còn đủ trần
 * (khớp thêm trong lúc lệnh đang huỷ) thì dời mốc tới lần khớp cũ nhất mới.
 */
function resumeLevels(
  c: PoolMakerConfig,
  s: PoolMakerState,
  at: number,
): { state: PoolMakerState; logs: StrategyAction[] } {
  const refills = pruneRefills(s.refills, at);
  const logs: StrategyAction[] = [];
  const pausedUntil = s.pausedUntil.map((until, i) => {
    if (until === null || at < until) return until;
    const cap = c.levels[i]?.refillsPerHour;
    const hits = refills[i] ?? [];
    if (cap !== undefined && hits.length >= cap) return (hits[0] ?? at) + POOL_REFILL_WINDOW_MS;
    logs.push({
      type: "log",
      decision: `${LEVEL(i)} resumed`,
      why: `${LEVEL(i)} had fewer than ${String(cap ?? 0)} refills in the last hour.`,
    });
    return null;
  });
  return { state: { ...s, refills, pausedUntil }, logs };
}

interface Target {
  key: string;
  side: "buy" | "sell";
  level: number;
  index: number;
  price: Decimal;
  qty: Decimal;
  bps: Decimal;
  band: PoolChild["band"];
}

/**
 * Một lần báo giá: tính lệnh con đích từ giá giữa và config, giữ lệnh đang nằm còn trong band và không lệch quá
 * `repriceBps`, sửa / huỷ phần còn lại, đặt lệnh mới vào ô trống. Sổ cũ: không đặt gì, lệnh đang nằm giữ nguyên.
 */
function quote(
  c: PoolMakerConfig,
  raw: PoolMakerState,
  ctx: StepContext,
  at: number,
): { actions: StrategyAction[]; state: PoolMakerState } {
  const rules = ctx.rules[c.market];
  if (rules === undefined) return { actions: [], state: raw };
  const resumed = resumeLevels(c, raw, at);
  let s = resumed.state;
  const logs: StrategyAction[] = [...resumed.logs];
  const venue = ctx.venueOpts?.venueName ?? "Ondo Perps";
  const mid = poolMid(s, at);
  if (mid === null) {
    if (!s.staleWait)
      logs.push({
        type: "log",
        decision: "Waiting",
        why: `Waiting for a fresh ${venue} price before placing a post-only order.`,
      });
    return { actions: logs, state: { ...s, staleWait: true, lastRefresh: at, requoteDue: false } };
  }
  s = { ...s, staleWait: false };
  const cycle = s.cycle + 1;
  const pos = dec(s.ledger.position);
  const flat = isFlatPosition(pos, mid.toString(), rules);
  const maxInv = dec(c.maxInventoryUsd);
  const capQty = maxInv.div(mid);
  const invUsd = pos.abs().mul(mid);
  const capped: PoolMakerState["capped"] =
    !flat && invUsd.gte(maxInv) ? (pos.gt(0) ? "long" : "short") : null;
  const pulled = c.pullOnFastMoves && s.fastPauseUntil !== null && at < s.fastPauseUntil;
  if (c.pullOnFastMoves && !pulled && s.fastPauseUntil !== null) {
    logs.push({
      type: "log",
      decision: "Quoting again after a fast move",
      why: `Price stayed calm for ${String(MAKER_FAST.waitMs / 1000)} s.`,
    });
    s = { ...s, fastPauseUntil: null };
  }

  const actions: StrategyAction[] = [];
  const places: OrderIntent[] = [];
  const orders: Record<string, PoolOrder> = { ...s.orders };
  const amendMaxBp = ctx.venueOpts?.amendMaxBp;
  const canAmend = amendMaxBp !== undefined && amendMaxBp > 0;
  let repriced = 0;
  const marginHeld = at < (s.marginWaitUntil ?? -Infinity);
  const cancel = (id: string, o: PoolOrder) => {
    actions.push({ type: "cancel", clOrdID: id });
    orders[id] = { ...o, status: "cancelling", since: at };
  };

  // Lệnh đóng: chạm trần thì đặt (và giữ) lệnh đóng post-only ở khoảng cách L1 cho phần vị thế chưa có lệnh đóng; dưới
  // trần thì lệnh đóng đang nằm được giữ tới khi vị thế phẳng (chỉ làm giảm vị thế). Lệnh đóng vượt vị thế thì huỷ.
  const closeSide: "buy" | "sell" | null = flat ? null : pos.gt(0) ? "sell" : "buy";
  const l1 = c.levels[0];
  const closePrice =
    closeSide === null || l1 === undefined
      ? null
      : poolChildPrice(mid, l1.bps, closeSide, rules.tickSize);
  let closing = new Decimal(0);
  const closeQty = { buy: new Decimal(0), sell: new Decimal(0) };
  for (const [id, o] of Object.entries(s.orders)) {
    if (o.role !== "close" || o.status === "done") continue;
    if (o.status === "cancelling") {
      closeQty[o.side] = closeQty[o.side].add(remainingQty(o));
      if (o.side === closeSide) closing = closing.add(remainingQty(o));
      continue;
    }
    if (o.side !== closeSide || closePrice === null || closing.add(remainingQty(o)).gt(pos.abs())) {
      cancel(id, o);
      continue;
    }
    closing = closing.add(remainingQty(o));
    closeQty[o.side] = closeQty[o.side].add(remainingQty(o));
    const dev = dec(o.price).sub(closePrice).abs().div(mid).mul(10_000);
    const onSide = o.side === "buy" ? dec(o.price).lt(mid) : dec(o.price).gt(mid);
    if (onSide && dev.lte(c.repriceBps)) continue;
    if (canAmend && dev.lte(amendMaxBp) && dec(o.filled).isZero()) {
      actions.push({ type: "amend", clOrdID: id, price: closePrice.toString() });
      orders[id] = { ...o, price: closePrice.toString(), since: at };
    } else cancel(id, o);
  }
  const closeHeld = at < (s.closeWaitUntil ?? -Infinity);
  if (capped !== null && closeSide !== null && closePrice !== null && !closeHeld) {
    const qty = roundQty(pos.abs().sub(closing), rules);
    if (meetsMinimum(closePrice, qty, rules)) {
      const o = intent(
        c,
        ctx,
        closeSide,
        closePrice.toString(),
        qty,
        `pm:${String(cycle)}:rc`,
        true,
      );
      places.push(o);
      orders[o.clOrdID] = {
        side: closeSide,
        role: "close",
        level: null,
        index: null,
        price: closePrice.toString(),
        qty,
        filled: "0",
        status: "live",
        since: at,
      };
      closeQty[closeSide] = closeQty[closeSide].add(qty);
    }
  }

  // Lệnh con đích, ưu tiên L1. Chỗ còn mỗi phía = trần − vị thế xấu nhất nếu mọi lệnh phía đó (kể cả lệnh đóng) khớp.
  const room = {
    buy: capQty.sub(pos).sub(closeQty.buy),
    sell: capQty.add(pos).sub(closeQty.sell),
  };
  const live = new Map<string, [string, PoolOrder]>();
  const busy = new Set<string>();
  for (const [id, o] of Object.entries(s.orders)) {
    if (o.role !== "open") continue;
    if (o.status === "live") live.set(slotOf(o), [id, o]);
    else if (o.status === "cancelling") busy.add(slotOf(o));
  }
  const targets: Target[] = [];
  const growing = capped === "long" ? "buy" : capped === "short" ? "sell" : null;
  for (const side of ["buy", "sell"] as const) {
    if (pulled || side === growing) continue;
    c.levels.forEach((level, i) => {
      if (s.pausedUntil[i] !== null) return;
      for (const raw of poolLevelChildren(level, i, side, mid, rules)) {
        const child = fitChild(raw, mid, rules);
        if (!child?.meetsMinimum) continue;
        const key = slotOf({ side, level: i, index: child.index });
        const kept = live.get(key);
        const need = kept === undefined ? child.qty : remainingQty(kept[1]);
        if (need.gt(room[side])) continue;
        room[side] = room[side].sub(need);
        targets.push({
          key,
          side,
          level: i,
          index: child.index,
          price: child.price,
          qty: child.qty,
          bps: child.bps,
          band: child.band,
        });
      }
    });
  }

  const targeted = new Set(targets.map((t) => t.key));
  for (const [key, [id, o]] of live) if (!targeted.has(key)) cancel(id, o);
  for (const t of targets) {
    const hit = live.get(t.key);
    if (hit !== undefined) {
      const [id, o] = hit;
      // Còn đúng phía giá giữa (mua dưới, bán trên) và trong band của bậc.
      const onSide = t.side === "buy" ? dec(o.price).lt(mid) : dec(o.price).gt(mid);
      const inBand = onSide && poolInBand(poolPriceBps(o.price, mid), t.band.band);
      const dev = dec(o.price).sub(t.price).abs().div(mid).mul(10_000);
      if (inBand && dev.lte(c.repriceBps)) continue;
      repriced += 1;
      if (canAmend && dev.lte(amendMaxBp) && dec(o.filled).isZero()) {
        actions.push({ type: "amend", clOrdID: id, price: t.price.toString() });
        orders[id] = { ...o, price: t.price.toString(), since: at };
      } else cancel(id, o);
      continue;
    }
    // Ô còn lệnh đang huỷ chưa xác nhận: chờ, lệnh cũ vẫn có thể khớp (DEC-257 theo từng ô).
    if (busy.has(t.key)) continue;
    // Engine vừa báo không đủ margin: giữ lệnh đang nằm, chưa đặt lệnh mở mới.
    if (marginHeld) continue;
    const tag = `pm:${String(cycle)}:${t.side}:${String(t.level)}:${String(t.index)}`;
    const o = intent(c, ctx, t.side, t.price.toString(), t.qty.toString(), tag, false);
    places.push(o);
    orders[o.clOrdID] = {
      side: t.side,
      role: "open",
      level: t.level,
      index: t.index,
      price: t.price.toString(),
      qty: t.qty.toString(),
      filled: "0",
      status: "live",
      since: at,
    };
  }

  let next: PoolMakerState = {
    ...s,
    orders,
    cycle,
    lastRefresh: at,
    requoteDue: false,
    capped,
  };
  // Decisions.
  if (capped !== s.capped) {
    if (capped !== null)
      logs.push({
        type: "log",
        decision: "Reduce inventory",
        why: `${capped === "long" ? "Long" : "Short"} ${pos.abs().toString()} ${base(c.market)} reached the max inventory of ${c.maxInventoryUsd} USD. ${capped === "long" ? "Bids" : "Asks"} stopped; closing post-only at L1 (${bpsText(l1?.bps ?? "0")} bps).`,
      });
    else if (s.capped !== null)
      logs.push({
        type: "log",
        decision: "Inventory under the max",
        why: `Position is under ${c.maxInventoryUsd} USD. Quoting both sides again.`,
      });
  }
  const sig = restSignature(c, next, targets, pulled);
  if (!pulled && sig !== s.restSig && (targets.length > 0 || s.restSig !== null)) {
    logs.push({ type: "log", decision: "Rest levels", why: restWhy(c, next, targets, mid, rules) });
  }
  next = { ...next, restSig: pulled ? s.restSig : sig };
  if (
    repriced > 0 &&
    (s.requoteLog === null || at - s.requoteLog.at >= POOL_REQUOTE_LOG_MS) &&
    sig === s.restSig
  ) {
    const from = s.requoteLog?.mid ?? null;
    const moved = from === null ? null : poolPriceBps(mid, from);
    const centers = [...new Set(targets.map((t) => t.level))]
      .map((i) => bpsText(c.levels[i]?.bps ?? "0"))
      .join(" / ");
    logs.push({
      type: "log",
      decision: "Requote",
      why: `${moved === null ? "Mid moved" : `Mid moved ${moved.toDecimalPlaces(1).toString()} bps`}. Levels moved to stay at ${centers} bps.`,
    });
    next = { ...next, requoteLog: { at, mid: mid.toString() } };
  } else if (s.requoteLog === null) next = { ...next, requoteLog: { at, mid: mid.toString() } };
  return {
    actions: [...actions, ...places.map((o) => ({ type: "place" as const, order: o })), ...logs],
    state: next,
  };
}

/** Chữ ký các bậc đang treo: bậc, phía, bps danh nghĩa của lệnh con; bậc nghỉ. Không gồm giá giữa. */
function restSignature(
  c: PoolMakerConfig,
  s: PoolMakerState,
  targets: readonly Target[],
  pulled: boolean,
): string {
  if (pulled) return "pulled";
  const parts = c.levels.map((_, i) => {
    if (s.pausedUntil[i] !== null) return `${LEVEL(i)}:paused`;
    const sides = (["buy", "sell"] as const).map((side) =>
      targets
        .filter((t) => t.level === i && t.side === side)
        .map((t) => String(t.index))
        .join(","),
    );
    return `${LEVEL(i)}:${sides.join("|")}`;
  });
  return parts.join(";");
}

/** Câu "Rest levels" (chép mẫu prototype): "Mid 7,086.60. L1: 3 orders at 2 / 3 / 4 bps, … both sides. L3 paused." */
function restWhy(
  c: PoolMakerConfig,
  s: PoolMakerState,
  targets: readonly Target[],
  mid: Decimal,
  rules: MarketRules,
): string {
  const midText = mid.toFixed(dec(rules.tickSize).decimalPlaces());
  const listed: string[] = [];
  const paused: string[] = [];
  let allBoth = true;
  for (const [i, level] of c.levels.entries()) {
    if (s.pausedUntil[i] !== null) {
      paused.push(LEVEL(i));
      continue;
    }
    const mine = targets.filter((t) => t.level === i);
    const bids = mine.filter((t) => t.side === "buy");
    const asks = mine.filter((t) => t.side === "sell");
    if (mine.length === 0) continue;
    const shown = bids.length >= asks.length ? bids : asks;
    const bps = [...new Set(shown.map((t) => t.index))]
      .sort((a, b) => a - b)
      .map((k) => bpsText(poolChildBps(level.bps, level.orders)[k] ?? level.bps))
      .join(" / ");
    const n = shown.length;
    const sideNote =
      bids.length > 0 && asks.length > 0 ? "" : bids.length > 0 ? " (bids only)" : " (asks only)";
    if (sideNote !== "" || bids.length !== asks.length) allBoth = false;
    listed.push(
      `${LEVEL(i)}: ${n === 1 ? "1 order" : `${String(n)} orders`} at ${bps} bps${sideNote}`,
    );
  }
  const head = `Mid ${midText}.`;
  const body =
    listed.length === 0
      ? " No levels resting."
      : ` ${listed.join(", ")}${allBoth ? ", both sides" : ""}.`;
  const tail = paused.length === 0 ? "" : ` ${paused.join(", ")} paused.`;
  return `${head}${body}${tail}`;
}

function halt(
  c: PoolMakerConfig,
  s: PoolMakerState,
  ctx: StepContext,
  reason: ReasonCode,
  why: string,
  at: number,
): StepResult<PoolMakerState> {
  const pos = dec(s.ledger.position);
  const rules = ctx.rules[c.market];
  const actions: StrategyAction[] = [];
  const orders: Record<string, PoolOrder> = {};
  for (const [id, o] of Object.entries(s.orders)) {
    if (o.status === "live") {
      actions.push({ type: "cancel", clOrdID: id });
      orders[id] = { ...o, status: "cancelling", since: at };
    } else orders[id] = o;
  }
  actions.push({ type: "log", decision: POOL_BOT_STOPPED, why });
  if (c.onStop === "close_inventory" && !pos.isZero() && rules !== undefined) {
    const qty = roundQty(pos.abs(), rules);
    if (dec(qty).gt(0)) {
      // Lệnh market IOC reduce-only (Ondo giữ reduce-only cho lệnh IOC, DEC-430).
      const o = intent(
        c,
        ctx,
        pos.gt(0) ? "sell" : "buy",
        "0",
        qty,
        `pm:${String(s.cycle)}:stop`,
        true,
        true,
      );
      actions.push({ type: "place", order: o });
      orders[o.clOrdID] = {
        side: o.side,
        role: "close",
        level: null,
        index: null,
        price: "0",
        qty,
        filled: "0",
        status: "live",
        since: at,
      };
    }
  }
  actions.push({ type: "stop", reason, close: false });
  return { actions, state: { ...s, phase: "halted", orders, requoteDue: false } };
}

function guards(
  c: PoolMakerConfig,
  s: PoolMakerState,
  ctx: StepContext,
  at: number,
): StepResult<PoolMakerState> | null {
  const used = poolCostUsed(s);
  if (used.gte(c.costBudget))
    return halt(
      c,
      s,
      ctx,
      ReasonCode.budgetDone,
      `Cost ${used.toDecimalPlaces(2).toString()} reached the budget of ${c.costBudget}.`,
      at,
    );
  const unrealized = makerUnrealized(s.ledger, markOf(s));
  if (c.inventoryLossStop !== undefined && unrealized.neg().gte(c.inventoryLossStop))
    return halt(
      c,
      s,
      ctx,
      ReasonCode.stopLoss,
      `Inventory loss reached ${c.inventoryLossStop}.`,
      at,
    );
  if (!s.warned && used.gte(dec(c.costBudget).mul("0.8")))
    return {
      actions: [
        { type: "flag", needsAttention: true },
        {
          type: "log",
          decision: "Cost at 80% of budget",
          why: `${used.toDecimalPlaces(2).toString()} of ${c.costBudget} used.`,
        },
      ],
      state: { ...s, warned: true },
    };
  return null;
}

/** Báo giá rồi kiểm giới hạn (giới hạn chạm thì dừng thay cho báo giá). */
function quoteGuarded(
  c: PoolMakerConfig,
  s: PoolMakerState,
  ctx: StepContext,
  at: number,
): StepResult<PoolMakerState> {
  const g = guards(c, s, ctx, at);
  if (g !== null) return g;
  return quote(c, s, ctx, at);
}

function housekeep(s: PoolMakerState, at: number): PoolMakerState {
  const orders = sweepOrders(s.orders, at, POOL_STALE_CANCEL_MS, POOL_KEEP_DONE_MS);
  return orders === null ? s : { ...s, orders };
}

/** Một lần khớp của lệnh mở: tính vào Refills / hour của bậc; đủ trần thì huỷ lệnh của bậc và cho bậc nghỉ. */
function countRefill(
  c: PoolMakerConfig,
  s: PoolMakerState,
  level: number,
  at: number,
): { state: PoolMakerState; actions: StrategyAction[] } {
  const refills = pruneRefills(s.refills, at);
  const hits = [...(refills[level] ?? []), at];
  refills[level] = hits;
  const cap = c.levels[level]?.refillsPerHour;
  let state: PoolMakerState = { ...s, refills };
  if (cap === undefined || hits.length < cap || s.pausedUntil[level] !== null)
    return { state, actions: [] };
  const until = (hits[0] ?? at) + POOL_REFILL_WINDOW_MS;
  const actions: StrategyAction[] = [];
  const orders = { ...s.orders };
  for (const [id, o] of Object.entries(s.orders))
    if (o.role === "open" && o.level === level && o.status === "live") {
      actions.push({ type: "cancel", clOrdID: id });
      orders[id] = { ...o, status: "cancelling", since: at };
    }
  const pausedUntil = [...s.pausedUntil];
  pausedUntil[level] = until;
  state = { ...state, orders, pausedUntil };
  actions.push({
    type: "log",
    decision: `${LEVEL(level)} paused`,
    why: `${LEVEL(level)} paused: ${String(hits.length)} refills in the last hour. Resumes ${hhmm(until)}.`,
  });
  return { state, actions };
}

function onFill(
  c: PoolMakerConfig,
  s: PoolMakerState,
  e: Extract<StrategyEvent, { type: "fill" }>,
  ctx: StepContext,
): StepResult<PoolMakerState> {
  const o = s.orders[e.clOrdID];
  const tracked = o !== undefined;
  const side = o?.side ?? e.side;
  if (side === undefined) return { actions: [], state: s };
  const qty = tracked ? Decimal.min(remainingQty(o), e.quantity) : dec(e.quantity);
  if (!qty.gt(0)) return { actions: [], state: s };
  const fee = qty.lt(dec(e.quantity)) ? dec(e.fee).mul(qty).div(e.quantity).toString() : e.fee;
  const ledger = applyFill(s.ledger, side, e.price, qty, fee);
  const notional = dec(e.price).mul(qty);
  const inv = dec(ledger.position)
    .mul(markOf(s) ?? e.price)
    .abs();
  let state: PoolMakerState = {
    ...s,
    ledger,
    lastFillAt: e.at,
    drift: null,
    volume: dec(s.volume).add(notional).toString(),
    makerVolume: dec(s.makerVolume).add(notional).toString(),
    maxInventory: Decimal.max(s.maxInventory, inv).toString(),
    requoteDue: s.phase === "running",
  };
  const actions: StrategyAction[] = [];
  if (tracked) {
    const filled = dec(o.filled).add(qty);
    const done = filled.gte(o.qty);
    const first = o.role === "open" && o.level !== null && o.counted !== true;
    state = {
      ...state,
      orders: {
        ...s.orders,
        [e.clOrdID]: {
          ...o,
          filled: filled.toString(),
          status: done ? "done" : o.status,
          since: done ? e.at : o.since,
          ...(first ? { counted: true } : {}),
        },
      },
    };
    if (state.phase === "halted") return { actions: [], state };
    if (first && o.level !== null) {
      const r = countRefill(c, state, o.level, e.at);
      state = r.state;
      actions.push(...r.actions);
    }
  }
  if (state.phase === "halted") return { actions: [], state };
  return guards(c, state, ctx, e.at) ?? { actions, state };
}

/**
 * Vị thế thật (P2, như Market Making DEC-100 / DEC-380): ghi số đọc được; lệch sổ cái ≥ một bước size liên tục
 * `POOL_DRIFT.adoptMs` (không fill xen giữa, đếm từ `settleMs` sau fill gần nhất, số vừa đọc, không còn lệnh đang huỷ) thì
 * lấy vị thế thật làm chuẩn, ghi Decisions và bật Needs attention. Lệnh đóng sau đó theo số mới (engine vẫn kẹp theo vị
 * thế thật trước mỗi lần gửi, DEC-443).
 */
function onPositionSync(
  c: PoolMakerConfig,
  s: PoolMakerState,
  e: Extract<StrategyEvent, { type: "positionSync" }>,
  ctx: StepContext,
): StepResult<PoolMakerState> {
  if (e.market !== c.market) return { actions: [], state: s };
  const rules = ctx.rules[c.market];
  if (rules === undefined) return { actions: [], state: s };
  const readAt = e.readAt ?? e.at;
  const real = dec(e.size);
  const ours = dec(s.ledger.position);
  const seen: PoolMakerState = { ...s, real: { size: e.size, at: readAt } };
  if (real.sub(ours).abs().lt(rules.stepSize))
    return { actions: [], state: { ...seen, drift: null } };
  const prev = s.drift ?? null;
  const lastFill = s.lastFillAt ?? null;
  const same =
    prev !== null &&
    dec(prev.size).eq(real) &&
    dec(prev.ledger).eq(ours) &&
    (lastFill === null || prev.since >= lastFill + POOL_DRIFT.settleMs);
  const drift = same ? prev : { size: e.size, ledger: s.ledger.position, since: readAt };
  const waiting: StepResult<PoolMakerState> = { actions: [], state: { ...seen, drift } };
  if (lastFill !== null && (lastFill >= readAt || drift.since < lastFill + POOL_DRIFT.settleMs))
    return waiting;
  if (readAt - drift.since < POOL_DRIFT.adoptMs) return waiting;
  if (e.readAt === undefined || e.at - e.readAt > POOL_DRIFT.freshMs) return waiting;
  if (Object.values(s.orders).some((o) => o.status === "cancelling")) return waiting;
  const venue = ctx.venueOpts?.venueName ?? "Ondo Perps";
  return {
    actions: [
      {
        type: "log",
        // Câu của Market Making (đã duyệt), cùng nghĩa.
        decision: `Position re-synced from ${venue}`,
        why: `${venue} position ${e.size} differed from the bot's ${s.ledger.position} for ${String(Math.round(POOL_DRIFT.adoptMs / 1000))} s.`,
      },
      { type: "flag", needsAttention: true },
    ],
    state: {
      ...seen,
      ledger: {
        ...s.ledger,
        position: real.toString(),
        avgCost: real.isZero() ? "0" : e.entryPrice,
      },
      drift: null,
      closeWaitUntil: null,
      requoteDue: s.phase === "running",
    },
  };
}

export function stepPoolMaker(
  c: PoolMakerConfig,
  raw: PoolMakerState,
  e: StrategyEvent,
  ctx: StepContext,
): StepResult<PoolMakerState> {
  let s = normalize(c, raw);
  if (s.phase === "halted" && e.type !== "fill") return { actions: [], state: s };
  switch (e.type) {
    case "tick": {
      if (e.market !== c.market) return { actions: [], state: s };
      s = { ...s, last: e.price };
      const g = guards(c, s, ctx, e.at);
      if (g !== null) return g;
      const rules = ctx.rules[c.market];
      if (c.pullOnFastMoves && rules !== undefined) {
        const fastRecent = [...s.fastRecent, { t: e.at, p: e.price }].filter(
          (x) => e.at - x.t <= MAKER_FAST.windowMs,
        );
        const moved = fastMove(fastRecent, rules);
        const fast = moved?.range.gte(moved.threshold) === true;
        const wasPaused = s.fastPauseUntil !== null && e.at < s.fastPauseUntil;
        s = { ...s, fastRecent, ...(fast ? { fastPauseUntil: e.at + MAKER_FAST.waitMs } : {}) };
        if (fast && !wasPaused && s.lastRefresh !== null) {
          const q = quote(c, s, ctx, e.at);
          return {
            actions: [
              ...q.actions,
              {
                type: "log",
                decision: "Pull quotes",
                why: `Price moved ${moved.bp.toDecimalPlaces(1).toString()} bps in ${String(MAKER_FAST.windowMs / 1000)} s. All levels cancelled; quoting again after ${String(MAKER_FAST.waitMs / 1000)} s of calm.`,
              },
            ],
            state: q.state,
          };
        }
      }
      return { actions: [], state: s };
    }
    case "book": {
      if (e.market !== c.market || !dec(e.bid).lt(e.ask)) return { actions: [], state: s };
      const state: PoolMakerState = {
        ...s,
        book: {
          bid: e.bid,
          ask: e.ask,
          bidNotional: s.book?.bidNotional ?? "0",
          askNotional: s.book?.askNotional ?? "0",
        },
        bookAt: e.at,
      };
      if (state.lastRefresh !== null && e.at - state.lastRefresh < POOL_MIN_REQUOTE_MS)
        return { actions: [], state };
      // Giá giữa mới: chỉ trả kết quả khi có lệnh cần gửi (lệnh còn trong band và trong `repriceBps` thì không gửi gì).
      const r = quoteGuarded(c, housekeep(state, e.at), ctx, e.at);
      const sends = r.actions.some(
        (a) => a.type === "place" || a.type === "cancel" || a.type === "amend" || a.type === "stop",
      );
      return sends || state.lastRefresh === null ? r : { actions: [], state };
    }
    case "timer": {
      if (e.market?.market === c.market && e.market.book !== null) {
        const readAt = e.market.bookAt ?? e.at;
        if (s.bookAt === null || readAt > s.bookAt)
          s = { ...s, book: e.market.book, bookAt: readAt };
      }
      s = housekeep(s, e.at);
      const g = guards(c, s, ctx, e.at);
      if (g !== null) return g;
      const elapsed = s.lastRefresh === null ? Infinity : e.at - s.lastRefresh;
      const due = s.requoteDue && elapsed >= POOL_MIN_REQUOTE_MS;
      const interval = elapsed >= c.refreshSeconds * 1000;
      const resume = s.pausedUntil.some((u) => u !== null && e.at >= u);
      if (!due && !interval && !resume) return { actions: [], state: s };
      return quote(c, s, ctx, e.at);
    }
    case "fill":
      return onFill(c, s, e, ctx);
    case "orderReject": {
      const o = s.orders[e.clOrdID];
      if (o === undefined) return { actions: [], state: s };
      // DEC-423: sửa giá không thành, lệnh có thể còn nằm sổ ở giá cũ: huỷ, báo giá lại khi sàn xác nhận.
      if (e.amendFailed === true) {
        if (o.status !== "live") return { actions: [], state: s };
        return {
          actions: [{ type: "cancel", clOrdID: e.clOrdID }],
          state: {
            ...s,
            orders: { ...s.orders, [e.clOrdID]: { ...o, status: "cancelling", since: e.at } },
            requoteDue: true,
          },
        };
      }
      // Bị từ chối (post-only sẽ khớp ngay, engine không gửi lệnh đóng vì không có vị thế DEC-443, …): lệnh đã xong,
      // báo giá lại ở nhịp sau. Engine đã ghi lý do từ chối.
      const done: PoolMakerState = {
        ...s,
        orders: { ...s.orders, [e.clOrdID]: { ...o, status: "done", since: e.at } },
        requoteDue: true,
      };
      // P2: engine không gửi lệnh mở vì không vừa margin đang có. Chưa đặt lệnh mở mới trong POOL_MARGIN_WAIT_MS; ghi
      // Decisions tối đa mỗi POOL_MARGIN_LOG_MS (câu của engine kèm số đọc được).
      if (e.code === POOL_MARGIN_SHORT) {
        const log = e.at - (s.marginLogAt ?? -Infinity) >= POOL_MARGIN_LOG_MS;
        return {
          actions: log
            ? [
                {
                  type: "log",
                  decision: "Margin too low",
                  why:
                    e.message ??
                    `Some orders were not placed: not enough margin on ${ctx.venueOpts?.venueName ?? "Ondo Perps"}.`,
                },
              ]
            : [],
          state: {
            ...done,
            marginWaitUntil: e.at + POOL_MARGIN_WAIT_MS,
            ...(log ? { marginLogAt: e.at } : {}),
          },
        };
      }
      // DEC-443: engine không gửi lệnh đóng nằm sổ (vị thế thật 0 / ngược chiều / đọc lỗi). Không đặt lại lệnh đóng ngay;
      // lần kiểm vị thế kế tiếp (`positionSync`) sửa sổ cái nếu sổ cái sai.
      if ((POOL_CLOSE_HELD as readonly string[]).includes(e.code ?? ""))
        return { actions: [], state: { ...done, closeWaitUntil: e.at + POOL_CLOSE_WAIT_MS } };
      return { actions: [], state: done };
    }
    case "orderDone": {
      const o = s.orders[e.clOrdID];
      if (o === undefined || o.status === "done") return { actions: [], state: s };
      return {
        actions: [],
        state: {
          ...s,
          orders: { ...s.orders, [e.clOrdID]: { ...o, status: "done", since: e.at } },
          requoteDue: s.phase === "running",
        },
      };
    }
    case "positionSync":
      return onPositionSync(c, s, e, ctx);
    case "orderAck":
    case "fair":
    case "fundingPaid":
    case "fundingRate":
    case "marginRatio":
    case "leaderFill":
    case "leaderPosition":
    case "newsSignal":
    case "newsCommand":
    case "newsStop":
    case "sellStop":
    case "paused":
    case "resumed":
      return { actions: [], state: s };
  }
}

export const poolMaker: StrategyModule<PoolMakerConfig, PoolMakerState> = {
  initialState: initial,
  step: stepPoolMaker,
};
