import {
  dec,
  Decimal,
  HedgeMode,
  NORMAL_REJECT_CODES,
  ONDO_FEE_PCT,
  oneWayTakerFeeFraction,
  ReasonCode,
  RoundMode,
  Venue,
  type DecimalInput,
  type HedgeConfig,
} from "@drift/shared";

import { clOrdId } from "../core/ids";
import {
  applyFill,
  applyFunding,
  carryLedger,
  emptyLedger,
  netPnl,
  type Ledger,
} from "../core/ledger";
import { meetsMinimum, roundPrice, roundQty } from "../core/rounding";
import type {
  MarketRules,
  OrderIntent,
  Side,
  StepContext,
  StepResult,
  StrategyAction,
  StrategyEvent,
  StrategyModule,
} from "../core/types";

import { hedgeEarlyClose } from "./early-close";
import {
  HEDGE_MISMATCH_STRIKES,
  HEDGE_SYNC_SKEW_MS,
  hedgeLegsMismatch,
  hedgeLiquidationRoomPct,
} from "./guards";
import {
  chooseHedgeSides,
  hedgeHoldMs,
  sideWhyText,
  type HedgeLeg,
  type HedgeSideWhy,
} from "./sides";
import {
  chooseVenueSides,
  gapWaitLog,
  hedgeEntryGate,
  hedgeVenueBack,
  hedgeVenueDown,
  HEDGE_VENUE_BACK_MS,
  HEDGE_VENUE_WAIT_MAX_MS,
  HEDGE_REST_PROBE_MS,
  HEDGE_VENUE_NAME,
  venueDownActions,
  venueWaitLog,
  venueSideWhyText,
  type HedgeVenueDownCause,
  type HedgeVenueLeg,
} from "./two-exchanges";

export * from "./early-close";
export * from "./guards";
export * from "./sides";

// S14 Hedge `one_exchange` (STRATEGIES.md, DEC-433). Một vòng:
//   idle → chọn chiều → entering (từng phần: cả 2 leg khớp đủ mới sang phần sau; hết `fillRetries` lần thì huỷ lệnh chờ
//   2 leg và đóng phần lệch để 2 leg bằng nhau) → đặt / cập nhật SL + TP trên sàn sau mỗi phần → holding (giữ ngẫu nhiên)
//   → exiting (đóng từng phần) → idle → vòng mới.
// SL / TP một leg khớp → đóng ngay leg kia (unwinding). Ký quỹ thấp (`marginGuardPct`) → đóng cả 2 leg rồi pause. Max loss →
// dừng, engine đóng theo vị thế thật. Hai leg lệch ngoài phần đang vào → pause `HEDGE_LEGS_MISMATCH`.
// Vòng mới chỉ bắt đầu khi mọi lệnh của bot đã kết thúc (kể cả SL / TP của vòng trước), để stop cũ không bao giờ nằm trên
// vị thế của vòng sau. Lệnh mỗi lần thử có clOrdID riêng (`hg:<vòng>:<in|out><phần>:<leg>:t<lần>`), lần thử sau chỉ gửi khi
// mọi lệnh của lần trước đã kết thúc (không bao giờ có hai lệnh cùng phần cùng leg trên sổ).

export type HedgePhase =
  "idle" | "entering" | "holding" | "exiting" | "unwinding" | "halted" | "stopped";

/** `fix` (DEC-443): lệnh market IOC reduce-only đóng phần vị thế ngược chiều do lệnh ra nằm sổ khớp muộn (Ondo). */
type Role = "in" | "out" | "trim" | "sl" | "tp" | "close" | "fix";

export interface HedgeOrder {
  leg: HedgeLeg;
  role: Role;
  side: Side;
  qty: string;
  filled: string;
  round: number;
  /** Phần của lệnh vào / ra (`in3`, `out1`). */
  slice?: string;
  ended: boolean;
  /** Lúc gửi huỷ gần nhất (ms) và số lần đã gửi; null = chưa huỷ. */
  cancelAt: number | null;
  cancels: number;
  /** TP gốc của sàn trên vị thế (Ondo, #715): như stop gốc, đóng cả leg lúc kích hoạt. Thiếu = không. */
  native?: boolean;
}

export interface HedgeSlice {
  dir: "in" | "out";
  index: number;
  /** Số lần thử đã bắt đầu (1 = lần đầu). */
  tries: number;
  usdc: string;
  target: Record<HedgeLeg, string>;
  filled: Record<HedgeLeg, string>;
  /** Giá trị đã khớp (giá × khối lượng) của phần này. */
  notional: Record<HedgeLeg, string>;
  /** Lệnh của lần thử hiện tại. */
  orders: string[];
  placedAt: number;
  /** Đã gửi huỷ lệnh của lần thử hiện tại (hết `retryWaitSec`). */
  cancelling: boolean;
  /** Hết lần thử: đang đóng phần lệch (lệnh `trim`). */
  trimming: boolean;
}

export interface HedgeProtection {
  slId: string | null;
  slPrice: string | null;
  tpId: string | null;
  tpPrice: string | null;
  tpQty: string | null;
  /** Sàn đã từ chối TP của leg trong vòng này: không đặt lại (tránh vòng lặp từ chối), đã bật Needs attention. */
  tpRefused: boolean;
}

export interface HedgeRound {
  round: number;
  long: string;
  short: string;
  why: HedgeSideWhy;
  heldMs: number | null;
  volume: string;
  fees: string;
  net: string;
  /** Vì sao vòng kết thúc sớm (SL / TP / ký quỹ thấp…); null = đóng theo phần như thường. */
  ended: string | null;
}

export interface HedgeState {
  phase: HedgePhase;
  round: number;
  longLeg: HedgeLeg | null;
  sidesWhy: HedgeSideWhy | null;
  /** USDC mỗi leg còn phải vào trong vòng này. */
  entryLeft: string;
  slicesPlanned: number;
  slice: HedgeSlice | null;
  roundStartedAt: number | null;
  holdStartedAt: number | null;
  holdUntil: number | null;
  ledgers: Record<HedgeLeg, Ledger>;
  prot: Record<HedgeLeg, HedgeProtection>;
  /** Tăng mỗi lần đặt lại SL / TP (clOrdID không trùng). */
  protSeq: number;
  prices: Record<string, string>;
  books: Record<string, { bid: string; ask: string }>;
  funding: Record<string, string>;
  orders: Record<string, HedgeOrder>;
  /** Tổng volume đã khớp (USDC, cả 2 leg, vào và ra). */
  volume: string;
  closeAttempt: number;
  /**
   * Bộ đếm lệnh không bao giờ reset (kể cả qua Resume và lần áp version): mọi tag của phần vào / ra, trim, lệnh đóng mang
   * `:n<seq>`, nên clOrdID không bao giờ trùng một lệnh cũ (engine bỏ lệnh trùng id mà không báo).
   */
  orderSeq: number;
  /** Sau khi unwinding xong: null = vòng mới, còn lại = pause. */
  after: StrategyAction | null;
  /** Lý do kết thúc vòng sớm (bảng Rounds). */
  endedWhy: string | null;
  /** Mốc volume / phí / PnL ròng lúc bắt đầu vòng. */
  roundBase: { volume: string; fees: string; net: string } | null;
  rounds: HedgeRound[];
  /** Vị thế thật đọc gần nhất theo market (`positionSync`). */
  real: Record<string, { size: string; entryPrice: string; at: number }>;
  mismatchStrikes: number;
  /** Lần đọc cũ hơn của cặp vị thế đã so gần nhất (ms): mỗi cặp lần đọc chỉ tính một lần. */
  syncCheckedAt: number;
  /**
   * Market của từng leg (chép từ config): engine đọc vị thế theo market từ `ledgers` mà không cần config (`positionOf`,
   * Stop đóng theo leg, fill khi không có runner).
   */
  legMarkets: Record<HedgeLeg, string>;
  /** Chỉ `two_exchanges`: lúc nhận giá gần nhất theo market (ms), cho cổng giá mới / lệch giá trước mỗi phần vào. */
  priceAt?: Record<string, number>;
  /** Chỉ `two_exchanges`: đang chờ vì lệch giá quá `maxGapPct` (dòng Decisions chỉ ghi một lần mỗi đợt chờ, review #732). */
  gapWaiting?: boolean;
  /** Chỉ `two_exchanges`: số thứ tự phần vào đang chờ cổng giá (timer thử lại); null / thiếu = không chờ. */
  pendingSlice?: number | null;
  /**
   * Chỉ `two_exchanges`: sàn và nguyên nhân của lần pause `HEDGE_VENUE_DOWN` gần nhất (màn E nêu tên sàn, H6e #730). Giữ
   * sau khi Resume; UI chỉ đọc khi bot đang pause vì lý do này.
   */
  venueDown?: { venue: HedgeVenueLeg; cause: HedgeVenueDownCause } | null;
  /**
   * Đang đóng sớm (DEC-441): lệnh đóng mỗi leg chặn trên theo vị thế thật đọc gần nhất (như Stop, DEC-436). Xoá khi vòng
   * kết thúc.
   */
  closeClamp?: boolean;
  /**
   * Chỉ `two_exchanges` (DEC-444): đang chờ một sàn không phản hồi. Bot vẫn `running`: không vào phần / vòng mới, giữ SL /
   * TP. `backSince`: lúc sàn bắt đầu ổn lại liên tục; `pairAt` / `strikes`: lần so vị thế thật với sổ cái trước khi chạy
   * tiếp; `closeRetryAt`: lần gửi lại lệnh đóng gần nhất khi đang đóng một leg trên sàn đang chờ.
   */
  venueWaiting?: {
    venue: HedgeVenueLeg;
    cause: HedgeVenueDownCause;
    since: number;
    backSince: number | null;
    pairAt: number;
    strikes: number;
    closeRetryAt: number | null;
  } | null;
}

/** Số vòng gần nhất giữ trong state cho bảng Rounds (lịch sử đầy đủ nằm ở Decisions). */
export const HEDGE_ROUNDS_KEPT = 20;
/** Lệnh đã kết thúc được giữ thêm (fill đến muộn vẫn vào đúng leg). */
const ENDED_KEPT = 40;
/** Gửi lại lệnh huỷ chưa được xác nhận sau ngần này (ms), tối đa `HEDGE_CANCEL_TRIES` lần. */
export const HEDGE_CANCEL_RETRY_MS = 30_000;
export const HEDGE_CANCEL_TRIES = 5;
/** Đóng không xong sau ngần này lần thì pause để người dùng xem (như Funding Arbitrage). */
export const HEDGE_MAX_CLOSE_ATTEMPTS = 3;

const LEGS: readonly HedgeLeg[] = ["A", "B"];

/**
 * Lệnh bảo vệ gốc của sàn đóng cả vị thế của leg lúc kích hoạt (stop loss gốc; TP gốc trên Ondo, #715): fill chỉ giới hạn bởi
 * sổ cái của leg, không bởi khối lượng ghi lúc đặt; sàn đã tự đóng leg nên không gửi lệnh đóng cho leg đó.
 */
const wholeLeg = (o: Pick<HedgeOrder, "role" | "native">): boolean =>
  o.role === "sl" || (o.role === "tp" && o.native === true);
const other = (l: HedgeLeg): HedgeLeg => (l === "A" ? "B" : "A");

const noProt = (): HedgeProtection => ({
  slId: null,
  slPrice: null,
  tpId: null,
  tpPrice: null,
  tpQty: null,
  tpRefused: false,
});

export function initialHedgeState(
  c?: Pick<HedgeConfig, "marketA" | "marketB"> & Partial<Pick<HedgeConfig, "mode" | "marketOndo">>,
): HedgeState {
  return {
    phase: "idle",
    round: 0,
    longLeg: null,
    sidesWhy: null,
    entryLeft: "0",
    slicesPlanned: 0,
    slice: null,
    roundStartedAt: null,
    holdStartedAt: null,
    holdUntil: null,
    ledgers: { A: emptyLedger(), B: emptyLedger() },
    prot: { A: noProt(), B: noProt() },
    protSeq: 0,
    prices: {},
    books: {},
    funding: {},
    orders: {},
    volume: "0",
    closeAttempt: 0,
    orderSeq: 0,
    after: null,
    endedWhy: null,
    roundBase: null,
    rounds: [],
    real: {},
    mismatchStrikes: 0,
    syncCheckedAt: 0,
    legMarkets: {
      A: c?.marketA ?? "",
      B:
        c?.mode === HedgeMode.twoExchanges
          ? (c.marketOndo ?? c.marketA)
          : (c?.marketB ?? c?.marketA ?? ""),
    },
  };
}

type R = StepResult<HedgeState>;
const none = (s: HedgeState): R => ({ actions: [], state: s });

/** Tag duy nhất cho lệnh mới: `body` + `:n<orderSeq>`, rồi tăng bộ đếm. */
function uniqueTag(s: HedgeState, body: string): { tag: string; state: HedgeState } {
  const seq = s.orderSeq + 1;
  return { tag: `${body}:n${String(seq)}`, state: { ...s, orderSeq: seq } };
}

/** SL / TP đang theo dõi của hai leg (giữ trên sàn khi pause). */
function protIds(s: HedgeState): string[] {
  return LEGS.flatMap((leg) => [s.prot[leg].slId, s.prot[leg].tpId]).filter(
    (id): id is string => id !== null,
  );
}

/** Leg còn lệnh SL / TP (cũ hoặc hiện tại) chưa kết thúc: chưa đặt bản mới tới khi bản cũ kết thúc. */
function protLive(s: HedgeState, leg: HedgeLeg, role: "sl" | "tp"): boolean {
  return Object.values(s.orders).some((o) => o.leg === leg && o.role === role && !o.ended);
}

/* ------------------------------------------------------ Tiện ích ------------------------------------------------------ */

/**
 * Market của leg. `two_exchanges` (DEC-439): leg A là SoDEX (`marketA`), leg B là Ondo Perps (`marketOndo`); hai market
 * luôn khác nhau (Ondo có hậu tố `.P`), nên engine định tuyến lệnh theo market.
 */
export function hedgeMarketOf(c: HedgeConfig, leg: HedgeLeg): string {
  if (leg === "A") return c.marketA;
  if (c.mode === HedgeMode.twoExchanges) return c.marketOndo ?? c.marketA;
  return c.marketB ?? c.marketA;
}

function legOfMarket(c: HedgeConfig, market: string): HedgeLeg | null {
  if (market === c.marketA) return "A";
  if (market === hedgeMarketOf(c, "B")) return "B";
  return null;
}

const isTwo = (c: HedgeConfig) => c.mode === HedgeMode.twoExchanges;

const isLong = (s: HedgeState, leg: HedgeLeg) => s.longLeg === leg;
const sideWord = (s: HedgeState, leg: HedgeLeg) => (isLong(s, leg) ? "long" : "short");
const openSide = (s: HedgeState, leg: HedgeLeg): Side => (isLong(s, leg) ? "buy" : "sell");
const closeSide = (s: HedgeState, leg: HedgeLeg): Side => (isLong(s, leg) ? "sell" : "buy");

/** Số tiền cho Decisions: nhóm hàng nghìn, tối đa 2 chữ số lẻ, bỏ ".00". */
export function hedgeAmount(v: DecimalInput): string {
  const d = dec(v).toDecimalPlaces(2);
  const neg = d.isNegative();
  const [int = "0", frac] = d.abs().toFixed(2).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const body = frac === "00" || frac === undefined ? grouped : `${grouped}.${frac}`;
  return neg ? `−${body}` : body;
}

/** Vị thế (giá trị tuyệt đối) của leg sau khi làm tròn theo lot; thiếu rules thì giữ nguyên. */
function legQty(s: HedgeState, leg: HedgeLeg, rules: MarketRules | undefined): Decimal {
  const p = dec(s.ledgers[leg].position).abs();
  return rules === undefined ? p : dec(roundQty(p, rules));
}

function liveIds(s: HedgeState): string[] {
  return Object.entries(s.orders)
    .filter(([, o]) => !o.ended)
    .map(([id]) => id);
}

function totalNet(c: HedgeConfig, s: HedgeState): Decimal | null {
  let sum = new Decimal(0);
  for (const leg of LEGS) {
    const l = s.ledgers[leg];
    const price = s.prices[hedgeMarketOf(c, leg)];
    if (price === undefined && !dec(l.position).isZero()) return null;
    sum = sum.add(netPnl(l, price ?? "0"));
  }
  return sum;
}

const totalFees = (s: HedgeState) => dec(s.ledgers.A.fees).add(s.ledgers.B.fees);

function track(
  s: HedgeState,
  id: string,
  o: Omit<HedgeOrder, "filled" | "ended" | "cancelAt" | "cancels">,
) {
  return {
    ...s,
    orders: { ...s.orders, [id]: { ...o, filled: "0", ended: false, cancelAt: null, cancels: 0 } },
  };
}

/** Bỏ bớt lệnh đã kết thúc cũ nhất; lệnh chưa kết thúc luôn được giữ. */
function prune(s: HedgeState): HedgeState {
  const entries = Object.entries(s.orders);
  const ended = entries.filter(([, o]) => o.ended);
  if (ended.length <= ENDED_KEPT) return s;
  const drop = new Set(ended.slice(0, ended.length - ENDED_KEPT).map(([id]) => id));
  return { ...s, orders: Object.fromEntries(entries.filter(([id]) => !drop.has(id))) };
}

function cancelOrders(s: HedgeState, ids: readonly string[], at: number): R {
  const actions: StrategyAction[] = [];
  const orders = { ...s.orders };
  for (const id of ids) {
    const o = orders[id];
    if (o === undefined || o.ended || o.cancelAt !== null) continue;
    orders[id] = { ...o, cancelAt: at, cancels: o.cancels + 1 };
    actions.push({ type: "cancel", clOrdID: id });
  }
  return { actions, state: { ...s, orders } };
}

/**
 * DEC-445: lệnh post-only bị từ chối vì sẽ khớp ngay thành taker (SoDEX `PostOnly`, Ondo `post_only_has_match`, bot paper
 * `POST_ONLY_WOULD_TRADE`). Giá đã chạy, không phải lỗi: đặt lại theo sổ mới trong số lần thử còn lại.
 */
const POST_ONLY_REJECTS: readonly string[] = [
  NORMAL_REJECT_CODES.postOnly,
  NORMAL_REJECT_CODES.ondoPostOnly,
  "POST_ONLY_WOULD_TRADE",
];

/** Giá limit ở phía của mình (mua ở bid, bán ở ask; thiếu sổ thì giá gần nhất), làm tròn không vượt qua sổ. */
function passivePrice(
  s: HedgeState,
  market: string,
  side: Side,
  rules: MarketRules,
): string | null {
  const book = s.books[market];
  const raw = book === undefined ? s.prices[market] : side === "buy" ? book.bid : book.ask;
  if (raw === undefined || !dec(raw).gt(0)) return null;
  return roundPrice(raw, rules, side === "buy" ? RoundMode.down : RoundMode.up);
}

function markPrice(s: HedgeState, market: string): string | undefined {
  const book = s.books[market];
  if (book !== undefined) return dec(book.bid).add(book.ask).div(2).toString();
  return s.prices[market];
}

/* ------------------------------------------------------ Một vòng ------------------------------------------------------ */

/**
 * `two_exchanges`: cổng giá trước một phần vào (S14.1 mục 2). Chờ khi thiếu giá, giá cũ hơn 5 s hoặc lệch quá `maxGapPct`;
 * chờ bao lâu cũng không pause (Q6). Dòng "Waiting: prices too far apart." chỉ ghi lần đầu của mỗi đợt chờ.
 */
function entryGate(
  c: HedgeConfig,
  s: HedgeState,
  at: number,
): { ok: true; state: HedgeState } | { ok: false; r: R } {
  if (s.venueWaiting != null) return { ok: false, r: none(s) };
  const mA = hedgeMarketOf(c, "A");
  const mB = hedgeMarketOf(c, "B");
  const quote = (m: string) => {
    const mid = markPrice(s, m);
    return mid === undefined ? undefined : { mid, at: s.priceAt?.[m] ?? 0 };
  };
  const g = hedgeEntryGate({
    maxGapPct: c.maxGapPct,
    quotes: { sodex: quote(mA), ondo: quote(mB) },
    now: at,
  });
  if (g.ok) return { ok: true, state: s.gapWaiting === true ? { ...s, gapWaiting: false } : s };
  if (g.wait === "gap" && s.gapWaiting !== true)
    return {
      ok: false,
      r: { actions: [gapWaitLog(g.gapPct, c.maxGapPct)], state: { ...s, gapWaiting: true } },
    };
  return { ok: false, r: none(s) };
}

function startRound(c: HedgeConfig, prev: HedgeState, ctx: StepContext, at: number): R {
  let s = prev;
  if (ctx.versionPending !== undefined) return none(s);
  if (liveIds(s).length > 0) return none(s);
  if (!dec(s.ledgers.A.position).isZero() || !dec(s.ledgers.B.position).isZero()) return none(s);
  // Sổ cái giữ qua lần sửa: max loss đã chạm thì không vào vòng mới (như Funding Arbitrage).
  const net = totalNet(c, s);
  if (net?.lte(dec(c.maxLossUsdc).neg()) === true) return maxLossStop(c, s, net);
  if (c.targetVolumeUsdc !== undefined && dec(s.volume).gte(c.targetVolumeUsdc))
    return targetStop(c, s);
  const mA = hedgeMarketOf(c, "A");
  const mB = hedgeMarketOf(c, "B");
  if (markPrice(s, mA) === undefined || markPrice(s, mB) === undefined) return none(s);
  if (ctx.rules[mA] === undefined || ctx.rules[mB] === undefined) return none(s);
  const round = s.round + 1;
  let choice: { long: HedgeLeg; why: HedgeSideWhy };
  let because: string;
  if (isTwo(c)) {
    const gate = entryGate(c, s, at);
    if (!gate.ok) return gate.r;
    s = gate.state;
    // Short ở sàn giá cao hơn (DEC-433 / DEC-439); leg A = SoDEX, leg B = Ondo Perps.
    const sides = chooseVenueSides({
      sodexMid: markPrice(s, mA) ?? "0",
      ondoMid: markPrice(s, mB) ?? "0",
      botId: ctx.botId,
      round,
    });
    if (sides === null) return none(s);
    choice = { long: sides.long === "sodex" ? "A" : "B", why: sides.why };
    because = venueSideWhyText(sides);
  } else {
    choice = chooseHedgeSides({
      sides: c.sides,
      botId: ctx.botId,
      round,
      fundingA: s.funding[mA],
      fundingB: s.funding[mB],
    });
    because = sideWhyText(choice.why, hedgeMarketOf(c, choice.long));
  }
  const longM = hedgeMarketOf(c, choice.long);
  const shortM = hedgeMarketOf(c, other(choice.long));
  const state: HedgeState = {
    ...s,
    phase: "entering",
    round,
    longLeg: choice.long,
    sidesWhy: choice.why,
    entryLeft: c.sizeUsdc,
    slicesPlanned: dec(c.sizeUsdc).div(c.sliceUsdc).ceil().toNumber(),
    slice: null,
    roundStartedAt: at,
    holdStartedAt: null,
    holdUntil: null,
    closeAttempt: 0,
    after: null,
    endedWhy: null,
    roundBase: {
      volume: s.volume,
      fees: totalFees(s).toString(),
      net: (net ?? new Decimal(0)).toString(),
    },
    mismatchStrikes: 0,
    ...(isTwo(c) ? { pendingSlice: null } : {}),
  };
  const log: StrategyAction = {
    type: "log",
    decision: `Round ${String(round)} started`,
    why: `Long ${longM}, short ${shortM}, because ${because}.`,
  };
  const next = startSlice(c, state, ctx, "in", 1, at);
  return { actions: [log, ...next.actions], state: next.state };
}

/** USDC của phần vào tiếp theo: `sliceUsdc`, phần cuối là phần dư; phần dư dưới min notional thì gộp vào phần này. */
function entryUsdc(c: HedgeConfig, s: HedgeState, ctx: StepContext): string {
  const left = dec(s.entryLeft);
  const slice = Decimal.min(left, c.sliceUsdc);
  const rest = left.sub(slice);
  if (rest.isZero()) return slice.toString();
  const tooSmall = LEGS.some((leg) => {
    const rules = ctx.rules[hedgeMarketOf(c, leg)];
    return rules !== undefined && rest.lt(rules.minNotional);
  });
  return tooSmall ? left.toString() : slice.toString();
}

function startSlice(
  c: HedgeConfig,
  prev: HedgeState,
  ctx: StepContext,
  dir: "in" | "out",
  index: number,
  at: number,
): R {
  let s = prev;
  if (dir === "in" && isTwo(c)) {
    const gate = entryGate(c, s, at);
    // Chờ: timer thử lại phần này (`pendingSlice`); SL / TP của phần đã vào vẫn nằm trên sàn.
    if (!gate.ok)
      return {
        actions: gate.r.actions,
        state: { ...gate.r.state, slice: null, pendingSlice: index },
      };
    s = gate.state;
  }
  const target: Record<HedgeLeg, string> = { A: "0", B: "0" };
  const usdc = dir === "in" ? entryUsdc(c, s, ctx) : c.sliceUsdc;
  for (const leg of LEGS) {
    const market = hedgeMarketOf(c, leg);
    const rules = ctx.rules[market];
    const price = markPrice(s, market);
    if (rules === undefined || price === undefined) return none(s);
    if (dir === "in") {
      const qty = roundQty(dec(usdc).div(price), rules);
      if (!meetsMinimum(price, qty, rules)) {
        // Giữ SL / TP trên sàn (vừa đặt ở `sliceDone`): bot pause, guards không chạy, leg mở vẫn cần stop.
        const cancelled = cancelAllLive(s, at, protIds(s));
        return halt(
          cancelled.state,
          ReasonCode.orderRejected,
          `Slice size is below the ${venueName(ctx, market)} minimum order for ${market}.`,
          "Paused",
          cancelled.actions,
        );
      }
      target[leg] = qty;
    } else {
      const pos = legQty(s, leg, rules);
      const want = dec(roundQty(dec(usdc).div(price), rules));
      const rest = pos.sub(want);
      // Phần còn lại dưới mức tối thiểu thì đóng hết trong phần này.
      target[leg] =
        rest.lte(0) || !meetsMinimum(price, rest, rules) ? pos.toString() : want.toString();
    }
  }
  const slice: HedgeSlice = {
    dir,
    index,
    tries: 0,
    usdc,
    target,
    filled: { A: "0", B: "0" },
    notional: { A: "0", B: "0" },
    orders: [],
    placedAt: at,
    cancelling: false,
    trimming: false,
  };
  return placeTry(c, { ...s, slice, ...(isTwo(c) ? { pendingSlice: null } : {}) }, ctx, at);
}

/** Khối lượng còn phải khớp của leg trong phần; dưới mức đặt được thì coi như đủ. */
function sliceRemaining(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  leg: HedgeLeg,
): string | null {
  const sl = s.slice;
  if (sl === null) return null;
  const market = hedgeMarketOf(c, leg);
  const rules = ctx.rules[market];
  let left = dec(sl.target[leg]).sub(sl.filled[leg]);
  // Lệnh ra không bao giờ quá vị thế còn lại (stop gốc có thể đã đóng một phần).
  if (sl.dir === "out") left = Decimal.min(left, dec(s.ledgers[leg].position).abs());
  if (!left.gt(0)) return null;
  if (rules === undefined) return left.toString();
  const qty = roundQty(left, rules);
  const price = markPrice(s, market) ?? "0";
  // Lệnh ra (reduce-only) không bị chặn bởi min notional khi đóng nốt vị thế, nhưng lệnh vào thì có.
  if (!dec(qty).gt(0)) return null;
  if (sl.dir === "in" && !meetsMinimum(price, qty, rules)) return null;
  return qty;
}

/**
 * Một lần thử của phần: lệnh limit post-only (GTX, DEC-445) ở phía của mình cho mỗi leg còn thiếu. `only`: chỉ đặt lại leg
 * đó (lệnh post-only vừa bị từ chối), lệnh còn sống của leg kia giữ nguyên trong lần thử.
 */
function placeTry(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number, only?: HedgeLeg): R {
  const sl = s.slice;
  if (sl === null) return none(s);
  const tries = sl.tries + 1;
  const actions: StrategyAction[] = [];
  let state = s;
  const ids: string[] =
    only === undefined ? [] : sl.orders.filter((id) => s.orders[id]?.ended === false);
  for (const leg of LEGS) {
    if (only !== undefined && leg !== only) continue;
    const qty = sliceRemaining(c, state, ctx, leg);
    if (qty === null) continue;
    const market = hedgeMarketOf(c, leg);
    const rules = ctx.rules[market];
    if (rules === undefined) continue;
    const side = sl.dir === "in" ? openSide(state, leg) : closeSide(state, leg);
    const price = passivePrice(state, market, side, rules);
    if (price === null) continue;
    const named = uniqueTag(
      state,
      `hg:${String(state.round)}:${sl.dir}${String(sl.index)}:${leg}:t${String(tries)}`,
    );
    state = named.state;
    const tag = named.tag;
    const order: OrderIntent = {
      clOrdID: clOrdId(ctx.botId, ctx.version, tag),
      market,
      engine: "perps",
      side,
      type: "limit",
      price,
      quantity: qty,
      // DEC-445: post-only. Sổ cũ vượt qua giá thì sàn từ chối thay vì khớp taker (`onReject` đặt lại theo sổ mới).
      timeInForce: "GTX",
      reduceOnly: sl.dir === "out",
      tag,
    };
    actions.push({ type: "place", order });
    ids.push(order.clOrdID);
    state = track(state, order.clOrdID, {
      leg,
      role: sl.dir,
      side,
      qty,
      round: state.round,
      slice: `${sl.dir}${String(sl.index)}`,
    });
  }
  state = { ...state, slice: { ...sl, tries, orders: ids, placedAt: at, cancelling: false } };
  if (ids.length === 0) return sliceSettled(c, state, ctx, at);
  return { actions, state };
}

/** Mọi lệnh của lần thử hiện tại đã kết thúc: sang phần sau, thử lại, hoặc xử lý hết lần thử. */
function sliceSettled(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  const sl = s.slice;
  if (sl === null) return none(s);
  if (sl.trimming) return afterEntry(c, { ...s, slice: null }, ctx, at, null);
  const done = LEGS.every((leg) => sliceRemaining(c, s, ctx, leg) === null);
  if (done) return sliceDone(c, s, ctx, at);
  if (sl.tries < c.fillRetries) {
    const log = partialLog(c, s, ctx, sl.tries + 1);
    const next = placeTry(c, s, ctx, at);
    return { actions: log === null ? next.actions : [log, ...next.actions], state: next.state };
  }
  return exhausted(c, s, ctx, at);
}

function partialLog(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  nextTry: number,
): StrategyAction | null {
  const sl = s.slice;
  if (sl === null) return null;
  const parts = LEGS.map((leg) => {
    const m = hedgeMarketOf(c, leg);
    const left = sliceRemaining(c, s, ctx, leg);
    const n = dec(sl.notional[leg]);
    if (left === null) return `${m} ${sideWord(s, leg)} ${hedgeAmount(n)} filled.`;
    return n.gt(0)
      ? `${m} ${sideWord(s, leg)} ${hedgeAmount(n)} filled, rest not filled yet.`
      : `${m} ${sideWord(s, leg)} not filled yet.`;
  });
  const label = sl.dir === "in" ? "Slice" : "Closing slice";
  return {
    type: "log",
    decision: `${label} ${String(sl.index)}: try ${String(nextTry)} of ${String(c.fillRetries)}`,
    why: parts.join(" "),
  };
}

function sliceDone(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  const sl = s.slice;
  if (sl === null) return none(s);
  if (sl.dir === "out") {
    const flat = LEGS.every((leg) => legQty(s, leg, ctx.rules[hedgeMarketOf(c, leg)]).isZero());
    const log: StrategyAction = {
      type: "log",
      decision: `Closing slice ${String(sl.index)}: both legs closed`,
      why: `${hedgeAmount(sl.notional.A)} on ${hedgeMarketOf(c, "A")}, ${hedgeAmount(sl.notional.B)} on ${hedgeMarketOf(c, "B")}.`,
    };
    if (flat) {
      const end = endRound(c, { ...s, slice: null }, ctx, at);
      return { actions: [log, ...end.actions], state: end.state };
    }
    const next = startSlice(c, s, ctx, "out", sl.index + 1, at);
    return { actions: [log, ...next.actions], state: next.state };
  }
  const entryLeft = Decimal.max(0, dec(s.entryLeft).sub(sl.usdc)).toString();
  const log: StrategyAction = {
    type: "log",
    decision: `Slice ${String(sl.index)}: both legs filled`,
    why: `${hedgeAmount(sl.notional.A)} on ${hedgeMarketOf(c, "A")}, ${hedgeAmount(sl.notional.B)} on ${hedgeMarketOf(c, "B")}.`,
  };
  const prot = protect(c, { ...s, entryLeft }, ctx, at);
  if (dec(entryLeft).isZero()) {
    const held = startHold(
      c,
      { ...prot.state, slice: null },
      ctx,
      at,
      `All ${String(sl.index)} slices filled.`,
    );
    return { actions: [log, ...prot.actions, ...held.actions], state: held.state };
  }
  const next = startSlice(c, prot.state, ctx, "in", sl.index + 1, at);
  return { actions: [log, ...prot.actions, ...next.actions], state: next.state };
}

/** Hết `fillRetries` lần mà phần chưa khớp đủ. */
function exhausted(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  const sl = s.slice;
  if (sl === null) return none(s);
  if (sl.dir === "out")
    return unwind(
      c,
      s,
      ctx,
      at,
      {
        type: "log",
        decision: `Closing slice ${String(sl.index)} not filled after ${String(c.fillRetries)} tries`,
        why: "Closing both legs at market.",
      },
      null,
      null,
    );
  // Vào: đóng phần lệch để 2 leg bằng nhau (theo giá trị đã khớp của phần này).
  const nA = dec(sl.notional.A);
  const nB = dec(sl.notional.B);
  const big: HedgeLeg = nA.gte(nB) ? "A" : "B";
  const excess = nA.sub(nB).abs();
  const market = hedgeMarketOf(c, big);
  const rules = ctx.rules[market];
  const price = markPrice(s, market);
  const head = `Slice ${String(sl.index)} not filled on both legs after ${String(c.fillRetries)} tries`;
  if (rules !== undefined && price !== undefined && excess.gt(0)) {
    const filledQty = dec(sl.filled[big]);
    const want = dec(roundQty(excess.div(price), rules));
    const qty = Decimal.min(filledQty, want);
    // Một leg không khớp gì: đóng toàn bộ phần đã khớp của leg kia.
    const all = dec(sl.filled[other(big)]).isZero();
    const closeQty = all ? roundQty(filledQty, rules) : roundQty(qty, rules);
    if (dec(closeQty).gt(0) && (all || meetsMinimum(price, closeQty, rules))) {
      const named = uniqueTag(s, `hg:${String(s.round)}:in${String(sl.index)}:trim:${big}`);
      const tag = named.tag;
      const order: OrderIntent = {
        clOrdID: clOrdId(ctx.botId, ctx.version, tag),
        market,
        engine: "perps",
        side: closeSide(s, big),
        type: "market",
        quantity: closeQty,
        timeInForce: "IOC",
        reduceOnly: true,
        tag,
      };
      const state = track(
        { ...named.state, slice: { ...sl, orders: [order.clOrdID], trimming: true } },
        order.clOrdID,
        { leg: big, role: "trim", side: order.side, qty: closeQty, round: s.round },
      );
      return {
        actions: [
          {
            type: "log",
            decision: head,
            why: `Cancelled open orders on both legs and closed the filled ${hedgeAmount(dec(closeQty).mul(price))} on ${market}.`,
          },
          { type: "place", order },
        ],
        state,
      };
    }
  }
  const gap = hedgeAmount(excess);
  return afterEntry(c, { ...s, slice: null }, ctx, at, {
    type: "log",
    decision: head,
    why: excess.isZero()
      ? "Cancelled open orders on both legs. Both legs are the same size."
      : `Cancelled open orders on both legs. The legs differ by ${gap}, below the minimum order, so the bot kept them.`,
  });
}

/** Lượt vào dừng trước khi đủ (hết lần thử): còn vị thế thì giữ như thường, không còn thì kết thúc vòng. */
function afterEntry(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  at: number,
  log: StrategyAction | null,
): R {
  const head = log === null ? [] : [log];
  const open = LEGS.some((leg) => !legQty(s, leg, ctx.rules[hedgeMarketOf(c, leg)]).isZero());
  if (!open) {
    const end = endRound(c, s, ctx, at);
    return { actions: [...head, ...end.actions], state: end.state };
  }
  const prot = protect(c, s, ctx, at);
  const held = startHold(c, prot.state, ctx, at, "Entry ended early.");
  return { actions: [...head, ...prot.actions, ...held.actions], state: held.state };
}

function startHold(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number, lead: string): R {
  const ms = hedgeHoldMs({
    botId: ctx.botId,
    round: s.round,
    holdMinMin: c.holdMinMin,
    holdMaxMin: c.holdMaxMin,
  });
  return {
    actions: [
      {
        type: "log",
        decision: `Round ${String(s.round)}: holding`,
        why: `${lead} Holding for ${String(Math.round(ms / 60_000))} min.`,
      },
    ],
    state: { ...s, phase: "holding", slice: null, holdStartedAt: at, holdUntil: at + ms },
  };
}

function startExit(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  // Huỷ TP trước khi đóng theo phần (lệnh ra và TP cùng reduce-only); SL gốc ở lại tới khi vị thế về 0.
  const tps = LEGS.map((leg) => s.prot[leg].tpId).filter((id): id is string => id !== null);
  const cancelled = cancelOrders(s, tps, at);
  const state: HedgeState = {
    ...cancelled.state,
    phase: "exiting",
    prot: {
      A: { ...cancelled.state.prot.A, tpId: null, tpPrice: null, tpQty: null },
      B: { ...cancelled.state.prot.B, tpId: null, tpPrice: null, tpQty: null },
    },
  };
  const held = s.holdStartedAt === null ? 0 : at - s.holdStartedAt;
  const log: StrategyAction = {
    type: "log",
    decision: `Round ${String(s.round)}: closing in slices`,
    why: `Held ${String(Math.round(held / 60_000))} min.`,
  };
  const next = startSlice(c, state, ctx, "out", 1, at);
  return { actions: [log, ...cancelled.actions, ...next.actions], state: next.state };
}

/** Vòng kết thúc (2 leg về 0): huỷ SL / TP còn lại, ghi bảng Rounds; vòng mới chờ mọi lệnh kết thúc. */
function endRound(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  const prots = LEGS.flatMap((leg) => [s.prot[leg].slId, s.prot[leg].tpId]).filter(
    (id): id is string => id !== null,
  );
  const cancelled = cancelOrders(s, prots, at);
  const net = totalNet(c, s) ?? new Decimal(0);
  const base = s.roundBase ?? {
    volume: s.volume,
    fees: totalFees(s).toString(),
    net: net.toString(),
  };
  const volume = dec(s.volume).sub(base.volume);
  const fees = totalFees(s).sub(base.fees);
  const roundNet = net.sub(base.net);
  const heldMs = s.holdStartedAt === null ? null : at - s.holdStartedAt;
  const longLeg = s.longLeg ?? "A";
  const row: HedgeRound = {
    round: s.round,
    long: hedgeMarketOf(c, longLeg),
    short: hedgeMarketOf(c, other(longLeg)),
    why: s.sidesWhy ?? "fixed",
    heldMs,
    volume: volume.toString(),
    fees: fees.toString(),
    net: roundNet.toString(),
    ended: s.endedWhy,
  };
  const heldText = heldMs === null ? "" : ` after ${String(Math.round(heldMs / 60_000))} min hold`;
  const log: StrategyAction = {
    type: "log",
    decision: `Round ${String(s.round)} closed${heldText}`,
    why: `Volume ${hedgeAmount(volume)}, fees ${hedgeAmount(fees)}, net ${hedgeAmount(roundNet)}.`,
  };
  const state: HedgeState = {
    ...cancelled.state,
    phase: "idle",
    slice: null,
    holdStartedAt: null,
    holdUntil: null,
    entryLeft: "0",
    prot: { A: noProt(), B: noProt() },
    roundBase: null,
    endedWhy: null,
    rounds: [row, ...s.rounds].slice(0, HEDGE_ROUNDS_KEPT),
    ...(s.closeClamp === true ? { closeClamp: false } : {}),
  };
  const actions = [...cancelled.actions, log];
  if (c.targetVolumeUsdc !== undefined && dec(state.volume).gte(c.targetVolumeUsdc)) {
    const stop = targetStop(c, state);
    return { actions: [...actions, ...stop.actions], state: stop.state };
  }
  return { actions, state };
}

/* --------------------------------------------------- SL / TP trên sàn --------------------------------------------------- */

/**
 * TP gốc của sàn trên vị thế của leg (Ondo, #715): đặt một lần (Set Stop Order `takeProfit`), sau đó chỉ dời giá bằng
 * `modifyStop` vì sàn đóng cả vị thế lúc kích hoạt (không huỷ / đặt lại theo khối lượng như TP limit). TP cũ chưa kết thúc
 * hoặc sàn đã từ chối TP trong vòng này: chờ.
 */
function nativeTakeProfit(
  s: HedgeState,
  ctx: StepContext,
  leg: HedgeLeg,
  market: string,
  qty: string,
  tp: string,
  p: HedgeProtection,
): { actions: StrategyAction[]; state: HedgeState; prot: HedgeProtection } {
  if (p.tpId !== null) {
    const actions: StrategyAction[] =
      p.tpPrice === tp ? [] : [{ type: "modifyStop", clOrdID: p.tpId, stopPrice: tp }];
    const rec = s.orders[p.tpId];
    const state =
      rec === undefined || rec.qty === qty
        ? s
        : { ...s, orders: { ...s.orders, [p.tpId]: { ...rec, qty } } };
    return { actions, state, prot: { ...p, tpPrice: tp, tpQty: qty } };
  }
  if (p.tpRefused || protLive(s, leg, "tp")) return { actions: [], state: s, prot: p };
  const seq = s.protSeq + 1;
  // Tag kết thúc bằng `:tps` để engine nhận ra lệnh bảo vệ gốc (như `:sl`, `isNativeStop`).
  const tag = `hg:${String(s.round)}:${leg}:p${String(seq)}:tps`;
  const order: OrderIntent = {
    clOrdID: clOrdId(ctx.botId, ctx.version, tag),
    market,
    engine: "perps",
    side: closeSide(s, leg),
    type: "market",
    quantity: qty,
    timeInForce: "IOC",
    reduceOnly: true,
    tag,
    stop: { price: tp, kind: "tp" },
  };
  const state = track({ ...s, protSeq: seq }, order.clOrdID, {
    leg,
    role: "tp",
    side: order.side,
    qty,
    round: s.round,
    native: true,
  });
  return {
    actions: [{ type: "place", order }],
    state,
    prot: { ...p, tpId: order.clOrdID, tpPrice: tp, tpQty: qty },
  };
}

/** Đặt / cập nhật SL (stop gốc) + TP (limit reduce-only; Ondo: TP gốc, #715) của từng leg theo tổng vị thế và giá vốn hiện tại. */
function protect(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  const actions: StrategyAction[] = [];
  let state = s;
  for (const leg of LEGS) {
    const market = hedgeMarketOf(c, leg);
    const rules = ctx.rules[market];
    if (rules === undefined) continue;
    const qty = legQty(state, leg, rules);
    if (qty.isZero()) continue;
    const avg = dec(state.ledgers[leg].avgCost);
    const long = isLong(state, leg);
    const sl = roundPrice(
      long ? avg.mul(dec("100").sub(c.slPct)).div(100) : avg.mul(dec("100").add(c.slPct)).div(100),
      rules,
      long ? RoundMode.up : RoundMode.down,
    );
    const tp = roundPrice(
      long ? avg.mul(dec("100").add(c.tpPct)).div(100) : avg.mul(dec("100").sub(c.tpPct)).div(100),
      rules,
      long ? RoundMode.down : RoundMode.up,
    );
    const p = state.prot[leg];
    let next = { ...p };
    if (p.slId === null && !protLive(state, leg, "sl")) {
      state = { ...state, protSeq: state.protSeq + 1 };
      // Tag kết thúc bằng `:sl` để engine nhận ra stop gốc (DEC-118).
      const tag = `hg:${String(state.round)}:${leg}:p${String(state.protSeq)}:sl`;
      const order: OrderIntent = {
        clOrdID: clOrdId(ctx.botId, ctx.version, tag),
        market,
        engine: "perps",
        side: closeSide(state, leg),
        type: "market",
        quantity: qty.toString(),
        timeInForce: "IOC",
        reduceOnly: true,
        tag,
        stop: { price: sl },
      };
      actions.push({ type: "place", order });
      state = track(state, order.clOrdID, {
        leg,
        role: "sl",
        side: order.side,
        qty: qty.toString(),
        round: state.round,
      });
      next = { ...next, slId: order.clOrdID, slPrice: sl };
    } else if (p.slId !== null && p.slPrice !== sl) {
      // Stop gốc đóng toàn bộ vị thế lúc kích hoạt: chỉ cần dời giá.
      actions.push({ type: "modifyStop", clOrdID: p.slId, stopPrice: sl });
      next = { ...next, slPrice: sl };
    }
    // Khối lượng ghi sổ của stop theo vị thế hiện tại (fill của stop gốc là cả vị thế).
    const slRec = next.slId === null ? undefined : state.orders[next.slId];
    if (next.slId !== null && slRec !== undefined && slRec.qty !== qty.toString())
      state = {
        ...state,
        orders: { ...state.orders, [next.slId]: { ...slRec, qty: qty.toString() } },
      };
    const nativeTp = nativeTakeProfitOn(ctx, market);
    if (nativeTp) {
      const n = nativeTakeProfit(state, ctx, leg, market, qty.toString(), tp, next);
      actions.push(...n.actions);
      state = n.state;
      next = n.prot;
    } else if (p.tpId !== null && (p.tpPrice !== tp || p.tpQty !== qty.toString())) {
      // Huỷ TP cũ trước; TP mới đặt khi huỷ đã được xác nhận (`orderEnded` / timer gọi lại `protect`), không bao giờ hai
      // TP cùng lúc.
      const cancelled = cancelOrders(state, [p.tpId], at);
      actions.push(...cancelled.actions);
      state = cancelled.state;
      next = { ...next, tpId: null, tpPrice: null, tpQty: null };
    } else if (p.tpId === null && !p.tpRefused && !protLive(state, leg, "tp")) {
      state = { ...state, protSeq: state.protSeq + 1 };
      const tag = `hg:${String(state.round)}:${leg}:p${String(state.protSeq)}:tp`;
      const order: OrderIntent = {
        clOrdID: clOrdId(ctx.botId, ctx.version, tag),
        market,
        engine: "perps",
        side: closeSide(state, leg),
        type: "limit",
        price: tp,
        quantity: qty.toString(),
        timeInForce: "GTC",
        reduceOnly: true,
        tag,
      };
      actions.push({ type: "place", order });
      state = track(state, order.clOrdID, {
        leg,
        role: "tp",
        side: order.side,
        qty: qty.toString(),
        round: state.round,
      });
      next = { ...next, tpId: order.clOrdID, tpPrice: tp, tpQty: qty.toString() };
    }
    state = { ...state, prot: { ...state.prot, [leg]: next } };
  }
  return { actions, state };
}

/**
 * Đặt nốt SL / TP còn thiếu khi bản cũ đã kết thúc (huỷ được xác nhận): chỉ lúc đang vào / đang giữ. Lúc đóng theo phần
 * TP đã được huỷ có chủ ý, nên không đặt lại.
 */
function reprotect(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  if (s.phase !== "entering" && s.phase !== "holding") return none(s);
  return protect(c, s, ctx, at);
}

/* ------------------------------------------------- Đóng cả hai leg / dừng ------------------------------------------------- */

function cancelAllLive(s: HedgeState, at: number, keep: readonly string[] = []): R {
  return cancelOrders(
    s,
    liveIds(s).filter((id) => !keep.includes(id)),
    at,
  );
}

/**
 * Đóng cả hai leg bằng lệnh market IOC reduce-only theo sổ cái: huỷ mọi lệnh đang chờ (phần đang vào / ra, SL, TP), chờ
 * tất cả kết thúc, đóng tiếp phần còn lại nếu có. `skip`: leg mà stop gốc vừa kích hoạt (sàn tự đóng toàn bộ).
 */
function unwind(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  at: number,
  log: StrategyAction,
  after: StrategyAction | null,
  endedWhy: string | null,
  skip: HedgeLeg | null = null,
): R {
  const cancelled = cancelAllLive(s, at);
  const state: HedgeState = {
    ...cancelled.state,
    phase: "unwinding",
    slice: null,
    after,
    endedWhy,
    closeAttempt: 0,
  };
  const closes = placeCloses(c, state, ctx, skip);
  return { actions: [log, ...cancelled.actions, ...closes.actions], state: closes.state };
}

function placeCloses(c: HedgeConfig, s: HedgeState, ctx: StepContext, skip: HedgeLeg | null): R {
  const actions: StrategyAction[] = [];
  let state = s;
  for (const leg of LEGS) {
    if (leg === skip) continue;
    const market = hedgeMarketOf(c, leg);
    const rules = ctx.rules[market];
    let qty = legQty(state, leg, rules);
    if (qty.isZero()) continue;
    const pos = dec(state.ledgers[leg].position);
    const side: Side = pos.isPositive() ? "sell" : "buy";
    // Đóng sớm (DEC-441): như Stop (DEC-436), vị thế thật chỉ chặn trên: ngược chiều hoặc 0 thì không đóng leg đó.
    const real = state.closeClamp === true ? state.real[market] : undefined;
    if (real !== undefined) {
      const r = dec(real.size);
      if (r.isZero() || r.isPositive() !== pos.isPositive()) continue;
      if (r.abs().lt(qty)) qty = r.abs();
    }
    const named = uniqueTag(
      state,
      `hg:${String(state.round)}:close:${leg}:${String(state.closeAttempt)}`,
    );
    state = named.state;
    const tag = named.tag;
    const order: OrderIntent = {
      clOrdID: clOrdId(ctx.botId, ctx.version, tag),
      market,
      engine: "perps",
      side,
      type: "market",
      quantity: qty.toString(),
      timeInForce: "IOC",
      reduceOnly: true,
      tag,
    };
    actions.push({ type: "place", order });
    state = track(state, order.clOrdID, {
      leg,
      role: "close",
      side,
      qty: qty.toString(),
      round: state.round,
    });
  }
  return { actions, state: { ...state, closeAttempt: state.closeAttempt + 1 } };
}

/** Unwinding: mọi lệnh đã kết thúc. Còn vị thế thì đóng tiếp (tối đa vài lần rồi pause), hết thì kết thúc vòng. */
function unwindSettled(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  // DEC-444 mục 4: leg còn mở nằm trên sàn đang chờ: thử đóng lại liên tục (mỗi 5 s), không pause, không chờ lệnh huỷ ở sàn
  // chết được xác nhận (lệnh đóng là reduce-only). Needs attention đã bật lúc SL / TP khớp.
  const w = s.venueWaiting ?? null;
  if (w !== null) {
    const stuck = LEGS.some(
      (leg) =>
        legVenue(leg) === w.venue && !legQty(s, leg, ctx.rules[hedgeMarketOf(c, leg)]).isZero(),
    );
    const closing = liveIds(s).some((id) => s.orders[id]?.role === "close");
    if (stuck && !closing) {
      if (w.closeRetryAt !== null && at - w.closeRetryAt < HEDGE_REST_PROBE_MS) return none(s);
      return placeCloses(c, { ...s, venueWaiting: { ...w, closeRetryAt: at } }, ctx, null);
    }
  }
  if (liveIds(s).length > 0) return none(s);
  const open = LEGS.some((leg) => !legQty(s, leg, ctx.rules[hedgeMarketOf(c, leg)]).isZero());
  if (open) {
    if (s.closeAttempt >= HEDGE_MAX_CLOSE_ATTEMPTS)
      return halt(
        s,
        ReasonCode.orderRejected,
        `Could not close both legs after ${String(HEDGE_MAX_CLOSE_ATTEMPTS)} tries.`,
        "Paused",
      );
    return placeCloses(c, s, ctx, null);
  }
  const after = s.after;
  const end = endRound(c, { ...s, after: null }, ctx, at);
  if (after === null || end.state.phase === "stopped") return end;
  return {
    actions: [...end.actions, after],
    state: { ...end.state, phase: "halted" },
  };
}

function halt(
  s: HedgeState,
  reason: ReasonCode,
  why: string,
  decision: string,
  extra: readonly StrategyAction[] = [],
): R {
  return {
    actions: [...extra, { type: "log", decision, why }, { type: "pause", reason }],
    state: {
      ...s,
      phase: "halted",
      slice: null,
      ...(s.pendingSlice != null ? { pendingSlice: null } : {}),
      // Bot pause thì không còn "đang chờ sàn" (DEC-444): màn E đọc lý do pause.
      ...(s.venueWaiting != null ? { venueWaiting: null } : {}),
    },
  };
}

function maxLossStop(c: HedgeConfig, s: HedgeState, net: Decimal): R {
  // Engine Stop huỷ mọi lệnh và đóng cả hai leg (H2: theo vị thế thật). `STOP_LOSS` như Funding Arbitrage: `BOT_MAX_LOSS`
  // là reason của pause (DOMAIN 7.2), còn S14 nói chạm max loss thì dừng.
  return {
    actions: [
      {
        type: "log",
        decision: "Max loss reached",
        why: `Net ${hedgeAmount(net)} USDC reached the max loss of ${hedgeAmount(c.maxLossUsdc)} USDC. Closing both legs and stopping.`,
      },
      { type: "stop", reason: ReasonCode.stopLoss, close: true },
    ],
    state: { ...s, phase: "stopped", slice: null },
  };
}

function targetStop(c: HedgeConfig, s: HedgeState): R {
  return {
    actions: [
      {
        type: "log",
        decision: "Target volume reached",
        why: `Volume ${hedgeAmount(s.volume)} reached the target of ${hedgeAmount(c.targetVolumeUsdc ?? "0")} USDC.`,
      },
      { type: "stop", reason: ReasonCode.maxCycles, close: true },
    ],
    state: { ...s, phase: "stopped", slice: null },
  };
}

/** Tên sàn của market trong câu chữ (bot `two_exchanges` mỗi leg một sàn: `venueOpts.legs`). */
const venueName = (ctx: StepContext, market?: string) =>
  (market === undefined ? undefined : ctx.venueOpts?.legs?.[market]?.venueName) ??
  ctx.venueOpts?.venueName ??
  "SoDEX";

const nativeTakeProfitOn = (ctx: StepContext, market: string) =>
  ctx.venueOpts?.legs?.[market]?.nativeTakeProfit ?? ctx.venueOpts?.nativeTakeProfit === true;

/**
 * `two_exchanges` (DEC-439 mục 5, Q4 / Q5): một sàn không phản hồi thì huỷ lệnh chờ của phần dở trên cả hai sàn (sàn còn
 * sống huỷ được ngay, review #732; sàn chết thử lại như mọi lệnh huỷ), giữ SL / TP, bật Needs attention, pause
 * `HEDGE_VENUE_DOWN`. Không bao giờ tự đóng leg ở sàn còn sống. Đang đóng (unwinding) thì không xen vào.
 */
function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("hedge: missing value");
  return v;
}

/** Sàn của leg trong `two_exchanges`: A trên SoDEX, B trên Ondo. */
function legVenue(leg: HedgeLeg): HedgeVenueLeg {
  return leg === "A" ? Venue.sodex : Venue.ondo;
}

/**
 * Theo dõi sàn (DEC-444, thay DEC-439 mục 5): sàn có vấn đề (điều kiện DEC-442) thì bot vẫn chạy nhưng vào trạng thái chờ:
 * huỷ lệnh chờ của phần dở (giữ SL / TP), không vào phần / vòng mới, Decisions ghi một lần. Sàn ổn lại liên tục 30 s và vị
 * thế thật khớp sổ cái thì tự chạy tiếp. Chờ quá 15 phút thì mới pause `HEDGE_VENUE_DOWN` (Needs attention, Resume tay).
 */
function venueWatch(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R | null {
  if (!isTwo(c) || ctx.venueHealth === undefined) return null;
  if (s.phase === "halted" || s.phase === "stopped") return null;
  const w = s.venueWaiting ?? null;
  if (w === null) {
    if (s.phase === "unwinding") return null;
    const down = hedgeVenueDown({
      health: ctx.venueHealth.health,
      watchSince: ctx.venueHealth.watchSince,
      now: at,
    });
    if (down === null) return null;
    const cancelled = cancelAllLive(s, at, protIds(s));
    return {
      actions: [...cancelled.actions, venueWaitLog(down.venue)],
      state: {
        ...cancelled.state,
        slice: null,
        pendingSlice: null,
        gapWaiting: false,
        venueWaiting: {
          venue: down.venue,
          cause: down.cause,
          since: at,
          backSince: null,
          pairAt: 0,
          strikes: 0,
          closeRetryAt: null,
        },
      },
    };
  }
  // Đang đóng leg (SL / TP khớp lúc chờ): để đóng xong; không leo thang giữa chừng.
  if (s.phase !== "unwinding" && at - w.since >= HEDGE_VENUE_WAIT_MAX_MS) {
    const cancelled = cancelAllLive(s, at, protIds(s));
    return {
      actions: [
        ...cancelled.actions,
        ...venueDownActions({
          venue: w.venue,
          cause: w.cause,
          forMs: at - w.since + HEDGE_VENUE_DOWN_GRACE_MS,
        }),
      ],
      state: {
        ...cancelled.state,
        phase: "halted",
        slice: null,
        pendingSlice: null,
        gapWaiting: false,
        venueWaiting: null,
        venueDown: { venue: w.venue, cause: w.cause },
      },
    };
  }
  const ok = hedgeVenueBack({
    health: ctx.venueHealth.health,
    venue: w.venue,
    cause: w.cause,
    since: w.since,
    now: at,
  });
  if (!ok)
    return w.backSince === null ? none(s) : none({ ...s, venueWaiting: { ...w, backSince: null } });
  const backSince = w.backSince ?? at;
  const waiting = { ...w, backSince };
  if (at - backSince < HEDGE_VENUE_BACK_MS || s.phase === "unwinding")
    return none({ ...s, venueWaiting: waiting });
  return venueBack(c, { ...s, venueWaiting: waiting }, ctx, at);
}

/** Thời gian lỗi trước khi vào chờ (DEC-442: 30 s), cộng vào lúc báo tổng thời gian sàn không phản hồi khi pause. */
const HEDGE_VENUE_DOWN_GRACE_MS = 30_000;

/**
 * DEC-444 mục 2: trước khi chạy tiếp, so vị thế thật của hai sàn (đọc sau lúc sàn ổn lại) với sổ cái. Lệch đủ
 * `HEDGE_MISMATCH_STRIKES` cặp lần đọc thì pause `HEDGE_LEGS_MISMATCH` như DEC-437; khớp thì chạy tiếp, hết giờ giữ thì
 * đóng vòng ngay.
 */
function venueBack(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  const w = must(s.venueWaiting);
  const mA = hedgeMarketOf(c, "A");
  const mB = hedgeMarketOf(c, "B");
  const a = s.real[mA];
  const b = s.real[mB];
  const from = must(w.backSince);
  if (a === undefined || b === undefined || a.at < from || b.at < from) return none(s);
  const pairAt = Math.min(a.at, b.at);
  if (pairAt <= w.pairAt) return none(s);
  const off = LEGS.filter((leg) => {
    const m = hedgeMarketOf(c, leg);
    const real = must(s.real[m]);
    const diff = dec(real.size).sub(s.ledgers[leg].position).abs();
    if (diff.isZero()) return false;
    const price = markPrice(s, m) ?? real.entryPrice;
    return diff.mul(price).gte(ctx.rules[m]?.minNotional ?? "0");
  });
  if (off.length > 0) {
    const strikes = w.strikes + 1;
    if (strikes < HEDGE_MISMATCH_STRIKES)
      return none({ ...s, venueWaiting: { ...w, pairAt, strikes } });
    const word = (size: string) =>
      dec(size).isNegative() ? "short" : dec(size).isZero() ? "flat" : "long";
    const val = (r: { size: string; entryPrice: string }) =>
      hedgeAmount(dec(r.size).abs().mul(r.entryPrice));
    const cancelled = cancelAllLive(s, at, protIds(s));
    return halt(
      { ...cancelled.state, venueWaiting: null, mismatchStrikes: 0 },
      ReasonCode.hedgeLegsMismatch,
      `${HEDGE_VENUE_NAME[w.venue]} is back, but ${venueName(ctx, mA)} shows ${mA} ${val(a)} ${word(a.size)}, ${venueName(ctx, mB)} shows ${mB} ${val(b)} ${word(b.size)}, which is not what the bot expects. The bot stopped new slices and needs you to check. Withdraw or transfer: never.`,
      "Paused: legs don’t match.",
      [...cancelled.actions, { type: "flag", needsAttention: true }],
    );
  }
  const state: HedgeState = { ...s, venueWaiting: null, mismatchStrikes: 0 };
  const back: StrategyAction = {
    type: "log",
    decision: `${HEDGE_VENUE_NAME[w.venue]} is back. Continuing.`,
    why: "Both exchanges answered for 30 s and the open legs match the bot's records.",
  };
  const withBack = (r: R): R => ({ actions: [back, ...r.actions], state: r.state });
  const open = LEGS.some((leg) => !dec(state.ledgers[leg].position).isZero());
  const holdEnded = (): R =>
    unwind(
      c,
      state,
      ctx,
      at,
      {
        type: "log",
        decision: `Round ${String(state.round)}: closing`,
        why: `The hold time ended while waiting for ${HEDGE_VENUE_NAME[w.venue]}. Closing both legs now.`,
      },
      null,
      "hold ended while waiting",
    );
  switch (state.phase) {
    case "holding":
      if (state.holdUntil !== null && at >= state.holdUntil) return withBack(holdEnded());
      return withBack(reprotect(c, state, ctx, at));
    case "exiting":
      return withBack(open ? holdEnded() : { actions: [], state: { ...state, phase: "idle" } });
    case "entering": {
      if (!open) return withBack({ actions: [], state: { ...state, phase: "idle" } });
      // Phần vào dở khi bắt đầu chờ: giữ phần đã vào như Resume (SL / TP theo sổ cái, thời gian giữ mới).
      const prot = protect(c, state, ctx, at);
      const held = startHold(c, prot.state, ctx, at, "Continuing with the slices already filled.");
      return withBack({ actions: [...prot.actions, ...held.actions], state: held.state });
    }
    case "idle":
    case "unwinding":
    case "halted":
    case "stopped":
      return withBack(none(state));
  }
}

/* -------------------------------------------------------- Chốt -------------------------------------------------------- */

function guards(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R | null {
  if (s.phase === "halted" || s.phase === "stopped") return null;
  const net = totalNet(c, s);
  if (net?.lte(dec(c.maxLossUsdc).neg()) === true) {
    const cancelled = cancelAllLive(s, at);
    const stop = maxLossStop(c, cancelled.state, net);
    return { actions: [...cancelled.actions, ...stop.actions], state: stop.state };
  }
  if (s.phase === "unwinding") return null;
  for (const leg of LEGS) {
    const market = hedgeMarketOf(c, leg);
    const l = s.ledgers[leg];
    const price = s.prices[market];
    if (price === undefined || dec(l.position).isZero()) continue;
    const room = hedgeLiquidationRoomPct({
      side: dec(l.position).isPositive() ? "long" : "short",
      entry: l.avgCost,
      qty: l.position,
      leverage: c.leverage,
      rules: ctx.rules[market],
      price,
    });
    if (!room?.lt(c.marginGuardPct)) continue;
    const word = dec(l.position).isPositive() ? "long" : "short";
    return unwind(
      c,
      s,
      ctx,
      at,
      {
        type: "log",
        decision: "Closed both legs: low margin.",
        why: `The ${market} ${word} got within ${c.marginGuardPct}% of its liquidation price. The bot closed both legs. Add funds on ${venueName(ctx, market)} yourself if you want to run again.`,
      },
      { type: "pause", reason: ReasonCode.insufficientBalance },
      "low margin",
    );
  }
  return null;
}

/** SL / TP của một leg khớp: đóng ngay leg kia (và phần còn lại của leg này nếu TP chỉ khớp một phần). */
function protectionHit(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  leg: HedgeLeg,
  role: "sl" | "tp",
  at: number,
  /** Lệnh bảo vệ gốc (stop loss; TP gốc trên Ondo): sàn đã đóng cả leg, không gửi lệnh đóng cho leg này. */
  whole: boolean = role === "sl",
): R {
  if (s.phase === "unwinding" || s.phase === "stopped") return none(s);
  const m = hedgeMarketOf(c, leg);
  const o = hedgeMarketOf(c, other(leg));
  const what = role === "sl" ? "stop loss" : "take profit";
  const w = s.venueWaiting ?? null;
  if (w !== null && isTwo(c) && legVenue(other(leg)) === w.venue) {
    // DEC-444 mục 4: leg kia nằm trên sàn đang không phản hồi: một leg đang trần. Báo ngay, đóng thử lại liên tục.
    const r = protectionHit(c, { ...s, venueWaiting: null }, ctx, leg, role, at, whole);
    return {
      actions: [
        ...r.actions,
        { type: "flag", needsAttention: true },
        {
          type: "log",
          decision: `Only one leg is open`,
          why: `${HEDGE_VENUE_NAME[w.venue]} is not responding, so the bot could not close ${o} yet. It keeps trying. Please check this leg.`,
        },
      ],
      state: { ...r.state, venueWaiting: w },
    };
  }
  return unwind(
    c,
    s,
    ctx,
    at,
    {
      type: "log",
      decision: `Round ${String(s.round)}: ${what} filled on ${m} ${sideWord(s, leg)}`,
      why: `Closed the ${o} ${sideWord(s, other(leg))} right away.`,
    },
    // Bot đang pause (ví dụ 2 leg lệch) vẫn đóng leg kia, rồi giữ pause để người dùng xem.
    s.phase === "halted" ? { type: "flag", needsAttention: true } : null,
    `${what} on ${m}`,
    whole ? leg : null,
  );
}

function checkMismatch(c: HedgeConfig, prev: HedgeState, ctx: StepContext, at: number): R | null {
  if (prev.phase === "unwinding" || prev.phase === "halted" || prev.phase === "stopped")
    return null;
  const mA = hedgeMarketOf(c, "A");
  const mB = hedgeMarketOf(c, "B");
  const a = prev.real[mA];
  const b = prev.real[mB];
  if (a === undefined || b === undefined || Math.abs(a.at - b.at) > HEDGE_SYNC_SKEW_MS) return null;
  const pairAt = Math.min(a.at, b.at);
  if (pairAt <= prev.syncCheckedAt) return null;
  const s: HedgeState = { ...prev, syncCheckedAt: pairAt };
  const open = LEGS.some((leg) => !dec(s.ledgers[leg].position).isZero());
  const inFlight =
    s.slice !== null ||
    liveIds(s).some((id) => {
      const r = s.orders[id]?.role;
      return r === "in" || r === "out" || r === "trim" || r === "close" || r === "fix";
    });
  const minNotional = Decimal.max(
    ctx.rules[mA]?.minNotional ?? "0",
    ctx.rules[mB]?.minNotional ?? "0",
  ).toString();
  const bad = hedgeLegsMismatch({
    a,
    b,
    expectALong: open || inFlight ? s.longLeg === "A" : null,
    sliceUsdc: c.sliceUsdc,
    allowanceUsdc: inFlight ? (s.slice?.usdc ?? c.sliceUsdc) : "0",
    minNotional,
  });
  if (!bad) return { actions: [], state: { ...s, mismatchStrikes: 0 } };
  const strikes = s.mismatchStrikes + 1;
  if (strikes < HEDGE_MISMATCH_STRIKES)
    return { actions: [], state: { ...s, mismatchStrikes: strikes } };
  // Thôi vào / ra phần mới, giữ SL / TP trên sàn.
  const keep = LEGS.flatMap((leg) => [s.prot[leg].slId, s.prot[leg].tpId]).filter(
    (id): id is string => id !== null,
  );
  const cancelled = cancelAllLive(s, at, keep);
  const word = (size: string) =>
    dec(size).isNegative() ? "short" : dec(size).isZero() ? "flat" : "long";
  const val = (r: { size: string; entryPrice: string }) =>
    hedgeAmount(dec(r.size).abs().mul(r.entryPrice));
  const vA = venueName(ctx, mA);
  const vB = venueName(ctx, mB);
  const shows =
    vA === vB
      ? `${vA} shows ${mA} ${val(a)} ${word(a.size)}, ${mB} ${val(b)} ${word(b.size)}.`
      : `${vA} shows ${mA} ${val(a)} ${word(a.size)}, ${vB} shows ${mB} ${val(b)} ${word(b.size)}.`;
  return halt(
    { ...cancelled.state, mismatchStrikes: 0 },
    ReasonCode.hedgeLegsMismatch,
    `${shows} The bot stopped new slices and needs you to check. Withdraw or transfer: never.`,
    "Paused: legs don’t match.",
    cancelled.actions,
  );
}

/* ------------------------------------------------------- Sự kiện ------------------------------------------------------- */

function onFill(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  e: Extract<StrategyEvent, { type: "fill" }>,
): R {
  const rec = s.orders[e.clOrdID];
  if (rec === undefined) return none(s);
  // Stop gốc đóng cả vị thế trên sàn: fill của SL chỉ giới hạn bởi vị thế trong sổ cái, không bởi khối lượng ghi lúc đặt.
  const room = wholeLeg(rec)
    ? dec(s.ledgers[rec.leg].position).abs()
    : dec(rec.qty).sub(rec.filled);
  const q = Decimal.min(room, e.quantity);
  if (!q.gt(0)) return none(s);
  const fee = q.lt(e.quantity) ? dec(e.fee).mul(q).div(e.quantity).toString() : e.fee;
  const filled = dec(rec.filled).add(q);
  const ended = wholeLeg(rec)
    ? dec(s.ledgers[rec.leg].position).abs().sub(q).isZero()
    : filled.gte(rec.qty);
  // Lệnh sửa (DEC-443): chỉ phần sổ cái đang ngược chiều được đóng trong sổ cái; phần còn lại là vị thế ngược chiều sổ cái
  // không biết (lệnh ra khớp sau khi stop gốc đã đóng cả leg), chỉ tính phí.
  const flipped = rec.role === "fix" ? flippedQty(s, rec.leg) : null;
  const toLedger = flipped === null ? q : Decimal.min(q, flipped);
  const ledger = toLedger.gt(0)
    ? applyFill(
        s.ledgers[rec.leg],
        rec.side,
        e.price,
        toLedger,
        toLedger.lt(q) ? dec(fee).mul(toLedger).div(q).toString() : fee,
      )
    : s.ledgers[rec.leg];
  const extraFee = toLedger.lt(q) ? dec(fee).mul(q.sub(toLedger)).div(q) : new Decimal(0);
  let state: HedgeState = {
    ...s,
    ledgers: {
      ...s.ledgers,
      [rec.leg]: extraFee.isZero()
        ? ledger
        : { ...ledger, fees: dec(ledger.fees).add(extraFee).toString() },
    },
    volume: dec(s.volume).add(q.mul(e.price)).toString(),
    orders: {
      ...s.orders,
      [e.clOrdID]: { ...rec, filled: filled.toString(), ended: rec.ended || ended },
    },
  };
  const sl = state.slice;
  if (sl !== null && sl.orders.includes(e.clOrdID) && (rec.role === "in" || rec.role === "out")) {
    state = {
      ...state,
      slice: {
        ...sl,
        filled: { ...sl.filled, [rec.leg]: dec(sl.filled[rec.leg]).add(q).toString() },
        notional: {
          ...sl.notional,
          [rec.leg]: dec(sl.notional[rec.leg]).add(q.mul(e.price)).toString(),
        },
      },
    };
  }
  if ((rec.role === "sl" || rec.role === "tp") && rec.round === s.round) {
    const hit = protectionHit(c, state, ctx, rec.leg, rec.role, e.at, wholeLeg(rec));
    if (hit.state.phase === "unwinding") return hit;
  }
  // DEC-443: lệnh ra nằm sổ (không reduce-only trên Ondo) khớp quá vị thế → sổ cái ngược chiều: đóng ngay phần đó.
  const flip =
    rec.role === "fix"
      ? null
      : fixFlip(c, state, ctx, rec.leg, dec(state.ledgers[rec.leg].position));
  if (flip !== null) state = flip.state;
  const withFlip = (r: R): R =>
    flip === null ? r : { actions: [...flip.actions, ...r.actions], state: r.state };
  const g = guards(c, state, ctx, e.at);
  if (g !== null) return withFlip(g);
  return withFlip(ended ? orderEnded(c, state, ctx, e.clOrdID, e.at) : none(state));
}

/** Sàn của market nhận reduce-only trên lệnh limit nằm sổ (SoDEX: có; Ondo: không, DEC-443). */
function restingReduceOnly(ctx: StepContext, market: string): boolean {
  return (
    (ctx.venueOpts?.legs?.[market]?.restingReduceOnly ?? ctx.venueOpts?.restingReduceOnly) !== false
  );
}

/** Phần sổ cái của leg đang NGƯỢC chiều của leg trong vòng (0 khi cùng chiều / phẳng / chưa có vòng). */
function flippedQty(s: HedgeState, leg: HedgeLeg): Decimal {
  const p = dec(s.ledgers[leg].position);
  if (s.longLeg === null || p.isZero() || p.isPositive() === isLong(s, leg)) return new Decimal(0);
  return p.abs();
}

/**
 * DEC-443: leg trên sàn không có reduce-only cho lệnh nằm sổ (Ondo) đang có vị thế NGƯỢC chiều của leg (`size` có dấu: sổ
 * cái sau một fill, hoặc vị thế thật đọc được), do lệnh ra khớp sau khi stop gốc / người dùng đã đóng leg. Đóng phần đó
 * bằng market IOC reduce-only, bật Needs attention, ghi Decisions. Không im lặng. Đã có lệnh sửa đang sống thì thôi.
 */
function fixFlip(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  leg: HedgeLeg,
  size: Decimal,
): R | null {
  const market = hedgeMarketOf(c, leg);
  if (restingReduceOnly(ctx, market) || s.longLeg === null || size.isZero()) return null;
  if (size.isPositive() === isLong(s, leg)) return null;
  if (Object.values(s.orders).some((o) => !o.ended && o.leg === leg && o.role === "fix"))
    return null;
  const rules = ctx.rules[market];
  const qty = rules === undefined ? size.abs() : dec(roundQty(size.abs(), rules));
  if (!qty.gt(0)) return null;
  const side: Side = size.isPositive() ? "sell" : "buy";
  const named = uniqueTag(s, `hg:${String(s.round)}:fix:${leg}`);
  const order: OrderIntent = {
    clOrdID: clOrdId(ctx.botId, ctx.version, named.tag),
    market,
    engine: "perps",
    side,
    type: "market",
    quantity: qty.toString(),
    timeInForce: "IOC",
    reduceOnly: true,
    tag: named.tag,
  };
  const state = track(named.state, order.clOrdID, {
    leg,
    role: "fix",
    side,
    qty: qty.toString(),
    round: s.round,
  });
  const word = size.isPositive() ? "long" : "short";
  return {
    actions: [
      { type: "place", order },
      { type: "flag", needsAttention: true },
      {
        type: "log",
        decision: `Closed an opposite position on ${market}`,
        why: `${venueName(ctx, market)} showed ${market} ${qty.toString()} ${word}, the other way from this leg: an exit order filled after the leg was already closed. The bot closed it with a reduce-only market order. Please check this leg.`,
      },
    ],
    state,
  };
}

/** Một lệnh của bot đã kết thúc (khớp đủ, huỷ xong, bị từ chối): đi bước kế tiếp của pha hiện tại. */
function orderEnded(c: HedgeConfig, s: HedgeState, ctx: StepContext, id: string, at: number): R {
  const rec = s.orders[id];
  let state = s;
  if (rec !== undefined && !rec.ended)
    state = { ...state, orders: { ...state.orders, [id]: { ...rec, ended: true } } };
  // SL / TP kết thúc (không phải do khớp) thì bỏ khỏi bảng bảo vệ, lần cập nhật sau đặt lại.
  if (rec !== undefined && (rec.role === "sl" || rec.role === "tp")) {
    const p = state.prot[rec.leg];
    if (p.slId === id)
      state = { ...state, prot: { ...state.prot, [rec.leg]: { ...p, slId: null, slPrice: null } } };
    if (p.tpId === id)
      state = {
        ...state,
        prot: {
          ...state.prot,
          [rec.leg]: { ...state.prot[rec.leg], tpId: null, tpPrice: null, tpQty: null },
        },
      };
  }
  state = prune(state);
  if (state.phase === "unwinding") return unwindSettled(c, state, ctx, at);
  if (rec !== undefined && (rec.role === "sl" || rec.role === "tp"))
    return reprotect(c, state, ctx, at);
  const sl = state.slice;
  if (
    (state.phase === "entering" || state.phase === "exiting") &&
    sl?.orders.includes(id) === true
  ) {
    const live = sl.orders.filter((o) => state.orders[o]?.ended === false);
    if (live.length > 0) {
      // Một leg xong trước: chưa hết giờ thì chờ leg kia.
      return none(state);
    }
    return sliceSettled(c, state, ctx, at);
  }
  return none(state);
}

/** Phí taker một chiều của sàn leg: leg Ondo của `two_exchanges` theo phí market Ondo (không builder fee), còn lại của bot. */
function legTakerRate(c: HedgeConfig, ctx: StepContext, leg: HedgeLeg): DecimalInput {
  if (isTwo(c) && leg === "B")
    return (
      ctx.rules[hedgeMarketOf(c, leg)]?.takerFee ??
      oneWayTakerFeeFraction({ engine: "perps", takerPct: ONDO_FEE_PCT.taker, builderRate: 0 })
    );
  return ctx.takerFeeRate ?? ctx.feeRate;
}

/**
 * Đóng sớm khi lãi gộp đủ trả phí (DEC-441): chỉ khi đang holding; đủ điều kiện thì đóng cả hai leg bằng lệnh taker như
 * khi một leg chạm SL (`unwind`), rồi vòng mới theo luật thường.
 */
function earlyClose(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R | null {
  // DEC-444: đang chờ một sàn: không đóng sớm (lệnh đóng tới sàn chết; giá sàn đó không tin được).
  if (s.venueWaiting != null) return null;
  const target = c.earlyCloseUsdc;
  if (target === undefined || target === null || s.phase !== "holding") return null;
  let pnl = new Decimal(0);
  const legs = LEGS.map((leg) => {
    const m = hedgeMarketOf(c, leg);
    const price = markPrice(s, m);
    const l = s.ledgers[leg];
    pnl = pnl.add(netPnl(l, price ?? l.avgCost));
    return {
      position: legQty(s, leg, ctx.rules[m]).isZero() ? "0" : l.position,
      price,
      priceAt: s.priceAt?.[m],
      takerRate: legTakerRate(c, ctx, leg),
    };
  });
  const check = hedgeEarlyClose({
    targetUsdc: target,
    holdStartedAt: s.holdStartedAt,
    now: at,
    busy: Object.values(s.orders).some((o) => !o.ended && o.role !== "sl" && o.role !== "tp"),
    roundNet: pnl.sub(s.roundBase?.net ?? "0"),
    legs,
  });
  if (!check.close) return null;
  return unwind(
    c,
    { ...s, closeClamp: true },
    ctx,
    at,
    {
      type: "log",
      decision: `Round ${String(s.round)}: closing early`,
      why: `Both legs together are up ${hedgeAmount(check.net)} USDC after fees (target ${hedgeAmount(target)}).`,
    },
    null,
    "closed early",
  );
}

function onTimer(c: HedgeConfig, s: HedgeState, ctx: StepContext, at: number): R {
  let state = s;
  const actions: StrategyAction[] = [];
  // Huỷ chưa được xác nhận: gửi lại, quá số lần thì báo team (không bao giờ coi là đã kết thúc khi chưa có xác nhận).
  for (const [id, o] of Object.entries(state.orders)) {
    if (o.ended || o.cancelAt === null || at - o.cancelAt < HEDGE_CANCEL_RETRY_MS) continue;
    if (o.cancels >= HEDGE_CANCEL_TRIES) {
      if (o.cancels === HEDGE_CANCEL_TRIES) {
        actions.push({
          type: "log",
          decision: `Waiting for ${venueName(ctx, hedgeMarketOf(c, o.leg))} to confirm a cancel`,
          why: `No answer after ${String(HEDGE_CANCEL_TRIES)} cancel requests on ${hedgeMarketOf(c, o.leg)}.`,
          teamAlert: "cancel_unconfirmed",
        });
        state = { ...state, orders: { ...state.orders, [id]: { ...o, cancels: o.cancels + 1 } } };
      }
      continue;
    }
    actions.push({ type: "cancel", clOrdID: id });
    state = {
      ...state,
      orders: { ...state.orders, [id]: { ...o, cancelAt: at, cancels: o.cancels + 1 } },
    };
  }
  const withActions = (r: R): R => ({ actions: [...actions, ...r.actions], state: r.state });
  const watched = venueWatch(c, state, ctx, at);
  if (watched !== null) {
    state = watched.state;
    actions.push(...watched.actions);
  }
  // DEC-444: đang chờ một sàn (hoặc vừa pause vì chờ quá lâu): không vào phần / vòng mới, không ra theo phần. Chỉ việc
  // đóng leg đang dở (SL / TP khớp lúc chờ) tiếp tục.
  if (state.phase === "halted" || (state.venueWaiting != null && state.phase !== "unwinding"))
    return withActions(none(state));
  switch (state.phase) {
    case "idle":
      return withActions(startRound(c, state, ctx, at));
    case "holding": {
      if (state.holdUntil !== null && at >= state.holdUntil)
        return withActions(startExit(c, state, ctx, at));
      return withActions(earlyClose(c, state, ctx, at) ?? reprotect(c, state, ctx, at));
    }
    case "entering":
    case "exiting": {
      const sl = state.slice;
      // `two_exchanges`: phần vào đang chờ cổng giá thì thử lại.
      if (sl === null && state.phase === "entering" && isTwo(c) && state.pendingSlice != null)
        return withActions(startSlice(c, state, ctx, "in", state.pendingSlice, at));
      if (sl === null || sl.cancelling || sl.trimming) return withActions(none(state));
      if (at - sl.placedAt < c.retryWaitSec * 1000) return withActions(none(state));
      const live = sl.orders.filter((id) => state.orders[id]?.ended === false);
      if (live.length === 0) return withActions(sliceSettled(c, state, ctx, at));
      const cancelled = cancelOrders(state, live, at);
      return withActions({
        actions: cancelled.actions,
        state: { ...cancelled.state, slice: { ...sl, cancelling: true } },
      });
    }
    case "unwinding":
      return withActions(unwindSettled(c, state, ctx, at));
    case "stopped":
      return withActions(none(state));
  }
}

/** `two_exchanges` hoặc bật đóng sớm (DEC-441): ghi lúc nhận giá của market (cổng giá mới). */
function stampPrice(c: HedgeConfig, s: HedgeState, market: string, at: number): HedgeState {
  if (!isTwo(c) && (c.earlyCloseUsdc === undefined || c.earlyCloseUsdc === null)) return s;
  return { ...s, priceAt: { ...s.priceAt, [market]: at } };
}

export function stepHedge(c: HedgeConfig, prev: HedgeState, e: StrategyEvent, ctx: StepContext): R {
  const s =
    prev.legMarkets.A === c.marketA && prev.legMarkets.B === hedgeMarketOf(c, "B")
      ? prev
      : { ...prev, legMarkets: { A: c.marketA, B: hedgeMarketOf(c, "B") } };
  if (e.type === "resumed") return onResumed(c, s, ctx, e);
  if (s.phase === "stopped") return none(s);
  switch (e.type) {
    case "tick": {
      if (legOfMarket(c, e.market) === null) return none(s);
      const ticked = { ...s, prices: { ...s.prices, [e.market]: e.price } };
      // Giá giữa lấy từ sổ khi có sổ (`markPrice`): tick chỉ làm mới mốc giá khi market chưa có sổ.
      const state =
        s.books[e.market] === undefined ? stampPrice(c, ticked, e.market, e.at) : ticked;
      return guards(c, state, ctx, e.at) ?? earlyClose(c, state, ctx, e.at) ?? none(state);
    }
    case "book": {
      if (legOfMarket(c, e.market) === null) return none(s);
      return none(
        stampPrice(
          c,
          { ...s, books: { ...s.books, [e.market]: { bid: e.bid, ask: e.ask } } },
          e.market,
          e.at,
        ),
      );
    }
    case "timer": {
      let state = s;
      if (e.books !== undefined)
        for (const [m, b] of Object.entries(e.books))
          if (b !== null && legOfMarket(c, m) !== null)
            state = stampPrice(
              c,
              { ...state, books: { ...state.books, [m]: { bid: b.bid, ask: b.ask } } },
              m,
              // Mốc thật của sổ (Ondo: `md:depth.at`, SoDEX: lúc đọc REST), không phải giờ timer (review #738 B1).
              b.at ?? e.at,
            );
      return onTimer(c, state, ctx, e.at);
    }
    case "fundingRate":
      if (legOfMarket(c, e.market) === null) return none(s);
      return none({ ...s, funding: { ...s.funding, [e.market]: e.current } });
    case "fundingPaid": {
      const leg = legOfMarket(c, e.market);
      if (leg === null) return none(s);
      const state = {
        ...s,
        ledgers: { ...s.ledgers, [leg]: applyFunding(s.ledgers[leg], e.amount) },
      };
      return guards(c, state, ctx, e.at) ?? none(state);
    }
    case "positionSync": {
      if (legOfMarket(c, e.market) === null) return none(s);
      const state = {
        ...s,
        real: {
          ...s.real,
          [e.market]: { size: e.size, entryPrice: e.entryPrice, at: e.readAt ?? e.at },
        },
      };
      // DEC-443: vị thế thật ngược chiều leg (Ondo, lệnh ra nằm sổ khớp muộn) → đóng ngay, trước khi so hai leg.
      const leg = legOfMarket(c, e.market);
      const flip = leg === null ? null : fixFlip(c, state, ctx, leg, dec(e.size));
      if (flip !== null) {
        const r = checkMismatch(c, flip.state, ctx, e.at) ?? none(flip.state);
        return { actions: [...flip.actions, ...r.actions], state: r.state };
      }
      return checkMismatch(c, state, ctx, e.at) ?? none(state);
    }
    case "fill":
      return onFill(c, s, ctx, e);
    case "orderDone":
      if (s.orders[e.clOrdID] === undefined) return none(s);
      return orderEnded(c, s, ctx, e.clOrdID, e.at);
    case "orderReject":
      return onReject(c, s, ctx, e);
    case "orderAck":
    case "marginRatio":
    case "fair":
    case "leaderFill":
    case "leaderPosition":
    case "newsSignal":
    case "newsCommand":
    case "newsStop":
    case "sellStop":
    case "paused":
      return none(s);
  }
}

function onReject(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  e: Extract<StrategyEvent, { type: "orderReject" }>,
): R {
  const rec = s.orders[e.clOrdID];
  if (rec === undefined || rec.ended) return none(s);
  const ended: HedgeState = { ...s, orders: { ...s.orders, [e.clOrdID]: { ...rec, ended: true } } };
  const m = hedgeMarketOf(c, rec.leg);
  const why = `${venueName(ctx, m)} refused the ${rec.role === "sl" ? "stop loss" : rec.role === "tp" ? "take profit" : "order"} on ${m} (${e.code})${e.message === undefined ? "" : `: ${e.message}`}.`;
  if (s.phase === "unwinding" || s.phase === "halted" || s.phase === "stopped")
    return orderEnded(c, ended, ctx, e.clOrdID, e.at);
  // Thiếu ký quỹ: đóng phần đã vào rồi pause, người dùng tự nạp.
  if (e.insufficientMargin === true)
    return unwind(
      c,
      ended,
      ctx,
      e.at,
      { type: "log", decision: "Order refused: not enough margin", why },
      { type: "pause", reason: ReasonCode.insufficientBalance },
      "not enough margin",
    );
  // SL bị từ chối: leg không được bảo vệ trên sàn, đóng cả hai leg rồi pause.
  if (rec.role === "sl")
    return unwind(
      c,
      ended,
      ctx,
      e.at,
      { type: "log", decision: `Stop loss on ${m} not set`, why },
      { type: "pause", reason: ReasonCode.orderRejected },
      "stop loss not set",
    );
  if (rec.role === "tp") {
    const p = ended.prot[rec.leg];
    const state: HedgeState = {
      ...ended,
      prot: {
        ...ended.prot,
        [rec.leg]:
          p.tpId === e.clOrdID
            ? { ...p, tpId: null, tpPrice: null, tpQty: null, tpRefused: true }
            : { ...p, tpRefused: true },
      },
    };
    // SL vẫn bảo vệ leg; TP không đặt lại trong vòng này (tránh vòng lặp từ chối), người dùng xem qua Needs attention.
    return {
      actions: [
        { type: "log", decision: `Take profit on ${m} not set`, why },
        { type: "flag", needsAttention: true },
      ],
      state,
    };
  }
  // DEC-445: post-only bị từ chối (giá đã chạy): không phải lỗi, không ghi "Order refused". Đặt lại leg đó theo sổ mới ngay
  // nếu còn lần thử; leg kia còn nằm sổ thì giữ. Hết lần thử thì như lần thử không khớp (luật cũ).
  if (POST_ONLY_REJECTS.includes(e.code) && (rec.role === "in" || rec.role === "out"))
    return postOnlyRejected(c, ended, ctx, rec.leg, e.clOrdID, e.at);
  // Lệnh vào / ra một phần bị từ chối: tính như lần thử đó không khớp.
  const r = orderEnded(c, ended, ctx, e.clOrdID, e.at);
  return {
    actions: [{ type: "log", decision: "Order refused", why }, ...r.actions],
    state: r.state,
  };
}

/**
 * DEC-445: lệnh post-only của phần bị từ chối. Leg kia còn lệnh sống và còn lần thử: đặt lại riêng leg này theo sổ mới
 * (tính một lần thử, mốc chờ tính lại từ lần đặt này). Còn lại đi đường thường (`orderEnded`: hết lệnh sống thì lần thử
 * sau đặt lại cả hai leg theo sổ mới, hết lần thử thì huỷ và đóng phần lệch).
 */
function postOnlyRejected(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  leg: HedgeLeg,
  id: string,
  at: number,
): R {
  const sl = s.slice;
  const current =
    sl !== null &&
    !sl.cancelling &&
    !sl.trimming &&
    sl.orders.includes(id) &&
    (s.phase === "entering" || s.phase === "exiting");
  if (!current || sl.tries >= c.fillRetries || sliceRemaining(c, s, ctx, leg) === null)
    return orderEnded(c, s, ctx, id, at);
  const live = sl.orders.filter((o) => o !== id && s.orders[o]?.ended === false);
  if (live.length === 0) return orderEnded(c, s, ctx, id, at);
  const log = partialLog(c, s, ctx, sl.tries + 1);
  const next = placeTry(c, prune(s), ctx, at, leg);
  return { actions: log === null ? next.actions : [log, ...next.actions], state: next.state };
}

function onResumed(
  c: HedgeConfig,
  s: HedgeState,
  ctx: StepContext,
  e: Extract<StrategyEvent, { type: "resumed" }>,
): R {
  if (s.phase !== "halted") return none(s);
  const prices = { ...s.prices, ...e.prices };
  // Lệnh còn theo dõi (có thể engine đã huỷ lúc pause): gửi huỷ, vòng mới chờ chúng kết thúc như thường.
  const cancelled = cancelAllLive({ ...s, prices }, e.at);
  const state: HedgeState = {
    ...cancelled.state,
    slice: null,
    after: null,
    mismatchStrikes: 0,
    real: {},
    prot: { A: noProt(), B: noProt() },
    ...(isTwo(c) ? { pendingSlice: null, gapWaiting: false, venueWaiting: null } : {}),
  };
  const open = LEGS.some((leg) => !dec(state.ledgers[leg].position).isZero());
  if (!open) return { actions: cancelled.actions, state: { ...state, phase: "idle" } };
  // Còn vị thế: giữ như thường với thời gian giữ mới, đặt lại SL / TP theo sổ cái.
  const prot = protect(c, state, ctx, e.at);
  const held = startHold(c, prot.state, ctx, e.at, "Resumed with both legs open.");
  return { actions: [...cancelled.actions, ...prot.actions, ...held.actions], state: held.state };
}

/**
 * Áp version mới (DEC-304): chỉ khi bot không có vị thế và không còn lệnh nào (giữa hai vòng). Giữ sổ cái (max loss giữ
 * mốc qua lần sửa), volume, bảng Rounds và số vòng. Còn vị thế thì null: engine thử lại sau; bot đang giữ thì đóng sớm.
 */
export function applyHedgeVersion(s: HedgeState): HedgeState | null {
  if (s.phase !== "idle" && s.phase !== "halted") return null;
  if (liveIds(s).length > 0) return null;
  if (!dec(s.ledgers.A.position).isZero() || !dec(s.ledgers.B.position).isZero()) return null;
  return {
    ...initialHedgeState(),
    round: s.round,
    ledgers: { A: carryLedger(s.ledgers.A), B: carryLedger(s.ledgers.B) },
    prices: s.prices,
    books: s.books,
    funding: s.funding,
    volume: s.volume,
    rounds: s.rounds,
    orders: s.orders,
    protSeq: s.protSeq,
    legMarkets: s.legMarkets,
    orderSeq: s.orderSeq,
  };
}

export const hedge: StrategyModule<HedgeConfig, HedgeState> = {
  initialState: (c) => initialHedgeState(c),
  step: stepHedge,
  applyVersion: (_c, s) => applyHedgeVersion(s),
};
