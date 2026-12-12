import {
  apiKeys,
  botEvents,
  botRuntime,
  bots,
  botVersions,
  candles1m,
  equitySnapshots,
  fills,
  fundingRates,
  orders,
  outbox,
  riskLimits,
  shardEpochs,
  sodexAccounts,
  ondoAccounts,
  ondoFills,
  poolBandHours,
  builderFeeOverridesOf,
  users,
  signalBotVersions,
  newsSignalCommands,
  newsSignalDeliveries,
  newsSignalTrades,
  insertNewsSignalDelivery,
  unexpiredNewsSignals,
  type NewsSignalRow,
  type Db,
} from "@drift/db";
import { Lease, LeaseSet, type LeaseLoss, type LeaseRedis } from "@drift/runtime";
import {
  AppError,
  applyEngineEvent,
  applyReason,
  assetOf,
  BotState,
  builderFeeRateFor,
  ErrorCode,
  builderFeeRateOf,
  type BuilderFeeOverrides,
  isBuilderAccount,
  isStockIndexConfig,
  oneWayFeeFraction,
  oneWayTakerFeeFraction,
  dec,
  Decimal,
  ENGINE_ACTIVE_STATES,
  EngineEvent,
  EXPERIMENTAL_STRATEGIES,
  type LeaderFillMessage,
  type LeaderPositionMessage,
  leverageSpecOf,
  type MmBookMessage,
  type MmFairMessage,
  leverageSpecsOf,
  type LeverageSpec,
  NORMAL_REJECT_CODES,
  type NotSentRejectCode,
  REASON_CODE_META,
  ReasonCode,
  type ReasonCode as Reason,
  Strategy,
  sub,
  VOLUME_STRATEGIES,
  exceedsPerTrade,
  PLANNED_STOP_REASONS,
  STOPPED_BY_USER,
  AssetKind,
  botVersionConfigSchema,
  narrowsVersion,
  type NewsSignalConfig,
  SignalReason,
  STOCK_MARKET_SET,
  UserRole,
  NewsEntryBlock,
  NEWS_SIGNAL_FALLBACK_MMR,
  type DepthCapScope,
  inDepthCapScope,
  parseDepthCapMarkets,
  ONDO_FEE_PCT,
  Venue,
  BotVenue,
  type PoolMakerConfig,
} from "@drift/shared";
import {
  mmOrderContextSchema,
  mmQuoteSnapshotSchema,
  type MmQuoteSnapshot,
} from "@drift/shared/mm-quote";
import { vbSignalSnapshotSchema, type VbSignalSnapshot } from "@drift/shared/vb-signal";
import { isInsufficientMarginReject, isPositionNotFoundReject } from "@drift/sodex";
import {
  applyFill,
  botCapitalOf,
  clOrdId,
  clOrdPrefix,
  copyMarkets,
  copyPositions,
  fnv1a64,
  isMultiMarketCopyState,
  normalizeCopyState,
  STRATEGIES,
  type CopyTradeConfig,
  type DecisionPayload,
  type Ledger,
  type BidTop,
  type BookTop,
  type MarketRules,
  type MarketSnapshot,
  type MinuteCandle,
  ONDO_AMEND_MAX_BP,
  type StepContext,
  type StrategyAction,
  type StrategyEvent,
  type StrategyModule,
  type OrderIntent,
  newsTrades,
  type NewsCommandInput,
  type NewsSignalState,
  type RebalancingState,
  SELL_STOP_TAG,
  SELL_WAIT_UNKNOWN,
  sellStopActive,
  HEDGE_REST_PROBE_MS,
  hedgeRestFailing,
  hedgeRestFailingSince,
  noteHedgeRest,
  type HedgeRestTrack,
  POOL_BOOK_MAX_AGE_MS,
  POOL_MARGIN_SHORT,
  poolBandSample,
  poolMarginPlan,
  type PoolMakerState,
} from "@drift/strategies";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Logger } from "pino";

import { withBotCallContext } from "./call-context";
import { openedAlerts, SkipGate, skipMarket, skippedAlert, skipReason } from "./copy-alerts";
import {
  depthKey,
  depthNeeds,
  depthWaitDecision,
  depthWaitKey,
  planDepth,
  type DepthRead,
  type DepthWait,
} from "./depth-gate";
import {
  MARKET_NOT_FOUND,
  type AccountRef,
  type OndoAccountRef,
  type OndoGatewayApi,
  type VenueAccountRef,
  type VenueId,
  type CancelResult,
  type Fence,
  type Gateway,
  type LeverageResult,
  type LookupResult,
  type NotSentCode,
  type OrderTrade,
} from "./gateway";
import { NotSentError } from "./http-gateway";
import { cancelNotSentOf, MultiVenueGateway, type MultiVenue } from "./multi-gateway";
import {
  isUniqueViolation,
  NEWS_ACCOUNT_MARKET_UNIQUE,
  NEWS_BOOK_MAX_AGE_MS,
  NEWS_MARGIN_MODE,
  newsCommandOf,
  newsHasOpen,
  newsOpenMarkets,
  newsLeverageKey,
  newsLeverageOf,
  newsVersionAppliedWhy,
  newsOpenBlocked,
  newsSignalInput,
  newsTradeRow,
  NewsWriteConflict,
} from "./news-signal";
import type { PaperGateway } from "./paper-gateway";
import { TEAM_PAUSE_REASONS, teamIncidentRow } from "./team-incidents";

// Engine (ARCHITECTURE.md mục 3.3–3.4, DEC-37). Mỗi account thuộc một shard ảo (64); mỗi shard có đúng
// một worker giữ lease Redis. Khi nhận shard, `epoch` của shard trong Postgres tăng 1; mọi lần ghi lệnh /
// state đều kiểm tra epoch trong cùng transaction (fencing), nên worker "zombie" không ghi được.
// Lệnh được ghi trước (status unknown) rồi mới gửi; clOrdID tất định + unique (account, clOrdID) nên chạy lại
// sau khi chuyển shard không tạo lệnh trùng.

export const ENGINE_SHARDS = 64;
/** Lệnh `unknown` lâu hơn mức này thì đối soát với SoDEX. */
export const RECONCILE_AFTER_MS = 5_000;
/** Không tìm thấy trên SoDEX sau mức này thì coi là chưa đặt (not_placed). */
export const NOT_FOUND_AFTER_MS = 30_000;
/** Mỗi lệnh `open` không còn ai theo dõi được đối chiếu với SoDEX tối đa một lần trong khoảng này. */
export const OPEN_CHECK_MS = 15_000;
/** Số lệnh đối chiếu tối đa mỗi vòng của một shard, để không tiêu hết hạn mức REST. */
const OPEN_CHECK_BATCH = 10;
/**
 * TP (limit reduce-only) đang mở của bot `news_signal` cũng được tra SoDEX, tối đa một lần mỗi ngần này (#449): tin khớp
 * TP rớt khỏi user stream thì đối soát bắt lại, chiến lược huỷ SL (OCO) và đóng lệnh news. Chậm hơn OPEN_CHECK_MS vì TP
 * thường đã có user stream; mỗi lệnh news đang mở thêm tối đa LOOKUP_WEIGHT mỗi phút, vẫn trong LOOKUP_BUDGET (DEC-310).
 */
export const NEWS_TP_CHECK_MS = 60_000;
/** Sau khi user stream đứt, đối soát lệnh Volume Farm trong khoảng này (đủ cho lệnh đang chờ khớp lúc đứt). */
export const STREAM_GAP_MS = 120_000;
/**
 * Lưới an toàn fill (DEC-303): lệnh kết thúc mà user stream chưa xác nhận (`unknown`, hoặc bot đã huỷ
 * mà chưa có tin CANCELED) và gửi trong khoảng này được so với lịch sử khớp của SoDEX, mỗi account + market tối đa
 * một lần mỗi `MAKER_BACKFILL_MS`.
 */
export const FILL_BACKFILL_WINDOW_MS = 120_000;
/**
 * Lệnh SoDEX đã nhận (có `sodexOrderId`) mà không tìm thấy, cũng không có trade: giữ `unknown` (quy tắc 1.7) và đối soát
 * lại mỗi `OPEN_CHECK_MS` trong khoảng này; quá thì ghi Needs attention + Decisions một lần và Stop không chờ nó nữa.
 */
export const UNKNOWN_CHECK_WINDOW_MS = 600_000;
/** Lệnh `unknown` SoDEX đã nhận: khoảng tra lại giãn dần từ OPEN_CHECK_MS, tối đa mức này. */
const UNKNOWN_RECHECK_MAX_MS = 60_000;
/**
 * Lưới an toàn fill chỉ coi trade là bị mất khi nó cũ hơn mức này: tin user stream của trade mới hơn có thể vẫn đang tới,
 * không được giành phần của stream (M5).
 */
export const BACKFILL_TRADE_GRACE_MS = 15_000;
/** Bot chờ user stream lâu hơn mức này thì log warn thay vì info. */
const STREAM_WAIT_WARN_MS = 120_000;
/**
 * Lệnh bảo vệ gốc trên sàn (stop loss DEC-118; take profit gốc của Hedge trên Ondo, #715). Bảng `orders` không có cột
 * riêng cho stop; lệnh loại này luôn là market + IOC + reduce-only với tag kết thúc bằng `:sl` (Volume Farm `vf:<lượt>:sl`,
 * Hedge `hg:…:sl`) hoặc `:tps` (TP gốc của Hedge).
 */
export function isNativeStop(o: { type: string; tag: string; reduceOnly: boolean }): boolean {
  return o.type === "market" && o.reduceOnly && (o.tag.endsWith(":sl") || o.tag.endsWith(":tps"));
}
/**
 * Tên sàn trong câu Decisions của engine (#679, DEC-424). Bot SoDEX: chữ "SoDEX" như câu đã duyệt, không đổi một ký tự. Bot
 * Ondo: nhãn sàn đã duyệt "Ondo Perps" (`bots.venue.ondo` trong apps/web/messages/en.json). Bản Ondo của từng câu: PM duyệt
 * 2026-12-08 (`ONDO_DECISIONS_PENDING_REVIEW`, PR #690).
 */
export const SODEX_NAME = "SoDEX";
export const ONDO_NAME = "Ondo Perps";
export function exchangeName(a: Pick<VenueAccountRef, "venue">): string {
  return a.venue === Venue.ondo ? ONDO_NAME : SODEX_NAME;
}
/** Mục Settings để thay key của sàn: "SoDEX access" (đã duyệt) hoặc tab "Ondo Perps" (#678). */
export function keySettingsOf(a: Pick<VenueAccountRef, "venue">): string {
  return a.venue === Venue.ondo ? "Settings › Ondo Perps" : "Settings › SoDEX access";
}
/**
 * Câu Decisions có bản Ondo (tên sàn thay cho "SoDEX"), PM duyệt 2026-12-08 (#679); giữ danh sách để rà khi thêm câu mới. Chỉ để rà: engine ghi câu thẳng vào
 * `bot_events`, web không dịch. Bản SoDEX của các câu này không đổi.
 */
export const ONDO_DECISIONS_PENDING_REVIEW = [
  "unknownGaveUpWhy",
  "leverageWhy",
  "marginPauseWhy",
  "rejectLogText",
  "Leverage not set",
  "Can't sign with your API key",
  "Paused: could not read market info",
  "Paused: reduce-only orders rejected",
  "insufficient margin detail",
  "market not listed",
  "reject code detail",
  "first orders acknowledged",
  "cancel confirmed after Binance move",
  "Couldn't close your position",
  "Close order not sent",
  "Order not placed",
  "Order found",
  "Order result unknown (not found)",
  "Fill found after the order ended",
  "Order <status> confirmed",
] as const;

/** Tiêu đề Decisions của lệnh `unknown` (chỉ để hiển thị; trạng thái bền nằm ở cột của `orders`). */
const UNKNOWN_DECISION = "Order result unknown";
/**
 * #260 (bổ sung từ #225): câu Decisions của `#unknownGaveUp`. Câu được ghi TRƯỚC khi đọc trade của lệnh (`#farmGaveUp` đọc
 * sau), nên không được khẳng định "has no trades": chỉ nói điều đã biết (SoDEX đã nhận, giờ không còn trong lịch sử lệnh) và
 * phần chưa biết (đã khớp bao nhiêu). Câu chữ mới, chờ PM duyệt.
 */
export const unknownGaveUpWhy = (clOrdID: string, ex = SODEX_NAME) =>
  `${clOrdID}: ${ex} accepted it, but it is no longer in the order history, so DeskLabs can't confirm how much of it filled. Check this bot's position on ${ex}.`;

/**
 * Lệnh làm tăng |vị thế| của bot (người dùng chốt, DEC-303): chỉ loại này phải chờ user stream.
 * - Perps reduce-only và Spot bán (Spot không mở được vị thế bán) không bao giờ là mở.
 * - Lệnh ngược chiều vị thế hiện tại là giảm, nếu cộng với các lệnh giảm đang chờ (`reducing`, lệnh đang mở trên sổ và
 *   lệnh trước nó trong cùng bước) vẫn không vượt |vị thế| (ví dụ lệnh bán của grid long, dù không reduce-only).
 * - Không biết vị thế (`null`): coi lệnh không reduce-only là mở.
 */
/** Lệnh bán của "Sell and stop" (DEC-409): Spot, chiều bán, tag `close:sell:<asset>:<n>`. */
export function isSellStopOrder(o: Pick<OrderIntent, "engine" | "side" | "tag">): boolean {
  return o.engine === "spot" && o.side === "sell" && o.tag.startsWith(SELL_STOP_TAG);
}

export function opensPosition(
  o: Pick<OrderIntent, "engine" | "side" | "reduceOnly" | "quantity">,
  position: string | null,
  reducing = "0",
): boolean {
  if (o.engine === "perps" && o.reduceOnly) return false;
  if (o.engine === "spot" && o.side === "sell") return false;
  if (position === null) return true;
  const pos = dec(position);
  const opposite = (o.side === "sell" && pos.gt(0)) || (o.side === "buy" && pos.lt(0));
  if (!opposite) return true;
  return dec(reducing).add(o.quantity).gt(pos.abs());
}

/**
 * Leg của bot Hedge (#712) giao dịch `market`, kèm sổ cái của leg; `undefined` khi state không phải của Hedge. Leg A
 * thắng khi hai leg cùng market (không xảy ra với one_exchange: API bắt hai market khác nhau).
 */
function hedgeLegOf(
  state: object,
  market: string,
): { leg: "A" | "B" | null; ledger: Ledger | undefined } | undefined {
  const s = state as {
    legMarkets?: Record<string, string> | null;
    ledgers?: Record<string, Ledger>;
  };
  if (typeof s.legMarkets !== "object" || s.legMarkets === null) return undefined;
  const leg = s.legMarkets.A === market ? "A" : s.legMarkets.B === market ? "B" : null;
  return { leg, ledger: leg === null ? undefined : s.ledgers?.[leg] };
}

/** Một leg của Stop Hedge (#712): sổ cái, vị thế thật lúc đóng, khối lượng đóng (có dấu theo sổ cái). */
interface HedgeCloseLeg {
  leg: "A" | "B";
  market: string;
  ledger: string;
  real: string;
  size: string;
  mismatch: boolean;
}

/**
 * Hai market Perps của bot Hedge (leg A rồi leg B), từ config; thiếu thì bỏ. `two_exchanges` (DEC-439): leg B là market Ondo
 * `marketOndo` (luôn khác `marketA`, hậu tố `.P`).
 */
function hedgeMarketsOf(config: unknown): string[] {
  const c = (config ?? {}) as {
    marketA?: unknown;
    marketB?: unknown;
    marketOndo?: unknown;
    mode?: unknown;
  };
  const out: string[] = [];
  if (typeof c.marketA === "string" && c.marketA !== "") out.push(c.marketA);
  const b = c.mode === "two_exchanges" ? c.marketOndo : c.marketB;
  if (typeof b === "string" && b !== "") out.push(b);
  return out;
}

/** Market Ondo (leg B) của bot Hedge `two_exchanges`; null với config khác. */
function hedgeOndoMarketOf(config: unknown): string | null {
  const c = (config ?? {}) as { marketOndo?: unknown; mode?: unknown };
  return c.mode === "two_exchanges" && typeof c.marketOndo === "string" && c.marketOndo !== ""
    ? c.marketOndo
    : null;
}

/** Vị thế (có dấu) của bot trên market / engine theo sổ cái trong state; null khi state không có sổ cái nhận ra được. */
function positionOf(state: unknown, market: string, engine: "spot" | "perps"): string | null {
  if (typeof state !== "object" || state === null) return null;
  if (isMultiMarketCopyState(state)) return state.markets[market]?.ledger.position ?? null;
  // Hedge (#712): sổ cái theo leg A / B, `legMarkets` cho biết market của từng leg.
  const hl = hedgeLegOf(state, market);
  if (hl !== undefined) return hl.ledger?.position ?? null;
  // Bot `news_signal` (#419 B2): sổ cái theo từng market.
  const ns = (state as { ledgers?: unknown }).ledgers;
  if (typeof ns === "object" && ns !== null && !Array.isArray(ns))
    return (ns as Record<string, Ledger | undefined>)[market]?.position ?? null;
  const s = state as { ledger?: Ledger; perp?: Ledger; spot?: Ledger };
  return (s.ledger ?? (engine === "perps" ? s.perp : s.spot))?.position ?? null;
}
/**
 * Chiến lược vẫn theo dõi lệnh sau khi lệnh kết thúc và nhận fill tới muộn (Volume Farm, DEC-87). Fill tìm thấy sau
 * khi đã báo `orderDone` chỉ được đưa cho các chiến lược này; chiến lược khác bị gắn Needs attention.
 */
// Hedge (#712): slice limit bị huỷ khi retry vẫn có thể khớp muộn; chiến lược giữ các lệnh đã kết thúc gần đây để cộng
// fill đó vào đúng leg (lệch leg còn lại do kiểm tra vị thế thật bắt).
// Pool Bot (P2 #758): giữ lệnh đã xong 10 phút và cộng fill tới muộn vào sổ cái (lệnh huỷ vẫn có thể đã khớp).
const LATE_FILL_STRATEGIES: ReadonlySet<string> = new Set([
  Strategy.volumeFarm,
  Strategy.hedge,
  Strategy.poolMaker,
]);

/**
 * Kết quả của một lệnh suy từ các trade SoDEX của nó (lệnh không còn trong lệnh mở / lịch sử). `done`: được kết luận lệnh
 * đã xong chỉ khi khớp đủ, hoặc lệnh là market / IOC (không bao giờ nằm trên sổ). Lệnh limit khớp một phần có thể vẫn
 * nằm trên sổ: chỉ ghi fill, không kết thúc (quy tắc 1.7). Không có trade → null.
 */
function foundFromTrades(
  o: { size: string; type: string; timeInForce: string },
  trades: readonly OrderTrade[],
  orderId: VenueId,
): { found: Extract<LookupResult, { filledQty: string }>; done: boolean } | null {
  const total = trades.reduce((a, t) => a.add(t.quantity), dec("0"));
  if (!total.gt(0)) return null;
  const value = trades.reduce((a, t) => a.add(dec(t.price).mul(t.quantity)), dec("0"));
  const full = total.gte(o.size);
  return {
    found: {
      status: full ? "filled" : "cancelled",
      filledQty: total.toString(),
      avgPrice: value.div(total).toString(),
      orderId,
    },
    done: full || o.type === "market" || o.timeInForce === "IOC",
  };
}

/**
 * Thứ tự khớp: SoDEX theo trade id (tăng dần, như trước). Ondo: id là chuỗi hex không theo thời gian, nên theo giờ khớp
 * rồi id (#675).
 */
function byTradeOrder(a: OrderTrade, b: OrderTrade): number {
  if (typeof a.tradeId === "bigint" && typeof b.tradeId === "bigint")
    return a.tradeId < b.tradeId ? -1 : 1;
  return a.at - b.at || (String(a.tradeId) < String(b.tradeId) ? -1 : 1);
}

/**
 * Phí của phần khớp chưa được tính (`counted` đầu tiên theo thứ tự trade id đã tính rồi): cộng phí các trade sau phần đó,
 * trade nằm giữa tính theo tỷ lệ khối lượng. Không cộng lại phí của phần đã ghi.
 */
function feeBeyond(trades: readonly OrderTrade[], counted: string): Decimal {
  let left = dec(counted);
  let fee = dec("0");
  for (const t of [...trades].sort(byTradeOrder)) {
    const q = dec(t.quantity);
    if (left.gte(q)) {
      left = left.sub(q);
      continue;
    }
    fee = fee.add(left.gt(0) ? dec(t.fee).mul(q.sub(left)).div(q) : dec(t.fee));
    left = dec("0");
  }
  return fee;
}

/** Lệnh đã huỷ trong khoảng này mới cần xác nhận: lệnh Volume Farm chỉ sống vài chục giây. */
const UNCONFIRMED_CANCEL_MS = 600_000;
/**
 * Market Making (DEC-100): mỗi account + market đọc lịch sử khớp của SoDEX một lần mỗi chừng này ms, để bắt fill
 * của lệnh đã huỷ / thay mà tin khớp chưa tới (một REST call).
 */
export const MAKER_BACKFILL_MS = 10_000;
/** Chỉ đối soát lệnh gửi trong khoảng này (khớp `VM_KEEP_DONE_MS` của chiến lược). */
const MAKER_BACKFILL_WINDOW_MS = 600_000;
/**
 * Kiểm tra vị thế thật với sổ cái (DEC-306): mỗi account có bot thật trên Perps đọc account state
 * SoDEX MỘT lần mỗi chừng này ms (dùng chung cho Market Making, DEC-100: vị thế thật đưa vào chiến lược bằng
 * `positionSync`).
 */
export const POSITION_CHECK_MS = 30_000;
/** Pool Bot (P2 #758, DEC-447): một mẫu "trong band" mỗi bậc × phía mỗi chừng này (bảng `pool_band_hours`). */
export const POOL_SAMPLE_MS = 60_000;
/** Dòng `pool_band_hours` cũ hơn chừng này thì xoá (api chỉ đọc 24 giờ). */
export const POOL_SAMPLE_KEEP_MS = 48 * 3_600_000;
/** Bậc 1: cùng một độ lệch (vị thế thật và sổ cái không đổi) qua các lần kiểm tra liên tiếp kéo dài chừng này ms. */
export const POSITION_CONFIRM_MS = 60_000;
/** Bỏ cảnh báo lệch vị thế sau chừng này lần kiểm tra khớp liên tiếp. */
export const POSITION_CLEAR_CHECKS = 2;
/** Bậc 1 đọc lịch sử khớp cho tối đa chừng này lệnh gần nhất của bot trên market (chưa khớp đủ). */
const POSITION_BACKFILL_ORDERS = 200;
/** Áp version mới trong chừng này ms gần đây (sổ cái bắt đầu lại): lệch vị thế được ghi với nguyên nhân "version". */
export const POSITION_VERSION_WINDOW_MS = 600_000;
export const POSITION_MISMATCH_DECISION = "Position doesn't match";
export const POSITION_UNTRACKED_DECISION = "Position not tracked";
export const POSITION_MATCH_DECISION = "Position matches again";
// `ex`: tên sàn (bot Ondo: "Ondo Perps", DEC-432); câu chữ khác giữ nguyên.
export const positionMismatchWhy = (
  market: string,
  real: string,
  ledger: string,
  ex = SODEX_NAME,
): string =>
  `Your ${market} position on ${ex} is ${dec(real).toString()}; the bot tracked ${dec(ledger).toString()}. The bot won't start new trades that add to it until this is fixed. Check Positions on ${ex}.`;
export const positionUntrackedWhy = (market: string, real: string, ex = SODEX_NAME): string =>
  `Settings changed while your ${market} position (${dec(real).toString()}) was open, so the bot no longer tracks it. The bot won't start new trades that add to it, and a grid may wait to start until it's closed. Close or manage the position on ${ex}.`;
export const positionMatchWhy = (market: string, real: string, ex = SODEX_NAME): string =>
  `Your ${market} position on ${ex} (${dec(real).toString()}) matches the bot again. The bot trades normally.`;

/**
 * Vị thế thật hiệu dụng cho phần chặn (M2): vị thế thật lúc đọc + phần sổ cái đã đổi từ lúc đọc (fill ghi sau lần đọc).
 * Không có sổ cái thì dùng số đọc được.
 */
export function effectiveReal(
  realAtRead: string,
  ledgerAtRead: string,
  ledgerNow: string | null,
): string {
  return ledgerNow === null
    ? dec(realAtRead).toString()
    : dec(realAtRead).add(dec(ledgerNow).sub(ledgerAtRead)).toString();
}

/** Nguyên nhân lệch: trade bị mất (sau khi đã đọc lịch sử khớp) hoặc sổ cái bắt đầu lại khi áp version mới. */
type MismatchCause = "trades" | "version";
interface MismatchEntry {
  /** Vị thế thật và sổ cái ở lần đọc gần nhất (bền: lúc cảnh báo). */
  real: string;
  ledger: string;
  since: string;
  cause?: MismatchCause;
}

/** Một độ lệch vị thế đang theo dõi (trong bộ nhớ), theo `bot:market`. */
interface PositionWatch {
  /** Hiệu số thật − sổ cái (M5). */
  delta: string;
  /** Lần đầu thấy hiệu số này. */
  firstSeen: number;
  /** Đã đọc lịch sử khớp cho hiệu số này (bậc 1). */
  backfilledAt: number | null;
  /** Số lần khớp liên tiếp khi đã cảnh báo (bậc 2). */
  matches: number;
}
/**
 * Huỷ chưa xong (request không rời DRIFT vì signer lỗi, hoặc SoDEX không trả kết quả rõ): thử lại sau mỗi chừng này
 * ms cho tới khi SoDEX xác nhận. Không thử lại thì lệnh còn sống trên sổ và còn "open" trong DRIFT, chặn mọi lệnh
 * ngược chiều bằng kiểm tra self-trade (sự cố 2026-11-04, DEC-111).
 */
export const CANCEL_RETRY_MS = 5_000;
/**
 * SoDEX trả `OrderNotFound` cho lệnh huỷ gửi ngay sau khi lệnh đặt được nhận (DEC-250): lệnh chưa vào sổ, lát sau mới
 * vào và nằm đó như lệnh mồ côi. Lệnh nhận chưa quá `windowMs` thì huỷ lại sau `retryMs` thay vì `CANCEL_RETRY_MS`.
 */
export const CANCEL_NOT_BOOKED = { windowMs: 5_000, retryMs: 1_000 } as const;
/**
 * Lệnh huỷ tới khi lệnh đặt còn đang gửi (DEC-254): dòng lệnh chưa có hoặc còn `unknown` chưa được nhận. Giữ trong danh
 * sách chờ huỷ và huỷ ngay khi lệnh đặt được nhận (thử lại sau `CANCEL_NOT_BOOKED.retryMs` nếu không); dòng mãi không
 * xuất hiện thì bỏ sau `maxMs`. Trước đây lệnh huỷ bị bỏ, lệnh vào sổ và nằm tới lúc quét lệnh mồ côi (~25 s).
 */
export const CANCEL_INFLIGHT = { maxMs: 10_000 } as const;
/** Market Making: lệnh còn "open" lâu hơn mức này mà chiến lược không còn theo dõi thì engine huỷ (DEC-111). */
export const MAKER_ORPHAN_MS = 15_000;
/** Bot paper: ghi số dư giả mỗi phút (biểu đồ theo ngày ở trang Fake-money test, DEC-105). */
export const PAPER_SNAPSHOT_MS = 60_000;

export class FencedError extends Error {
  constructor(readonly shard: number) {
    super(`Shard ${String(shard)} is owned by another worker`);
  }
}

type OrderRow = typeof orders.$inferSelect;
/** Phần state Volume Farm engine đọc (lệnh bot theo dõi, stop của lượt đang mở), DEC-317. */
interface FarmStateView {
  orders?: Record<string, { kind?: string; cancelAt?: number; done?: boolean }>;
  xstop?: { id: string } | null;
}
type BotRow = typeof bots.$inferSelect;
type VersionRow = typeof botVersions.$inferSelect;

/**
 * Dữ liệu đọc MỘT lần mỗi vòng `tick` rồi chia theo shard trong bộ nhớ (DEC-301). Trước đây mỗi shard
 * tự đọc lại (account 2 lần, lệnh `unknown`, lệnh đang mở, version chờ theo từng bot), nên số truy vấn mỗi vòng tăng theo
 * số shard (64) và vòng chậm tới mức mất lease.
 */
interface TickSnapshot {
  /** Account SoDEX đã kết nối + key active, theo shard (chỉ shard mình giữ). Các bước gọi HttpGateway chỉ đọc map này. */
  accounts: Map<number, AccountRef[]>;
  /**
   * Account Ondo Perps `active` theo shard (DEC-421, #675): chỉ nạp khi `ONDO_ENABLED` bật. Map riêng để không bước SoDEX
   * nào (kiểm tra builder fee, user stream SoDEX) thấy account Ondo.
   */
  ondoAccounts: Map<number, OndoAccountRef[]>;
  /** Bot `ondo` đang chạy mà account Ondo không còn `active` (key đã xoá): pause `API_KEY_DELETED` (DEC-422). */
  ondoOrphans: Map<number, BotRow[]>;
  /**
   * Bot `multi` (Hedge `two_exchanges`, DEC-439 Q3) mà account Ondo không ghim vào đúng account SoDEX của bot
   * (`ondo_accounts.shard_sodex_account_id`): không nạp, pause (hai account có thể ở hai shard khác nhau).
   */
  multiUnpinned: Map<number, BotRow[]>;
  /** Bot đang ở trạng thái engine chạy + version active, theo shard. */
  bots: Map<number, { bot: BotRow; version: VersionRow }[]>;
  /** Version `pending` mới nhất của mỗi bot trong `bots`. */
  pending: Map<string, VersionRow>;
  /** Builder fee riêng theo user của các bot trong `bots`. */
  fees: Map<string, BuilderFeeOverrides>;
  /** Lệnh `unknown` đủ tuổi để đối soát (mọi account). */
  unknown: OrderRow[];
  /**
   * Lệnh `unknown` đã bỏ cuộc mà chiến lược (không phải Volume Farm) chưa được báo kết thúc: lần đọc trade lúc bỏ cuộc lỗi
   * (#223 re-review minor 2). Thử ghi trade + báo `orderDone` lại mỗi `GAVE_UP_RETRY_MS`, để không gì chờ lệnh này mãi.
   */
  gaveUp: OrderRow[];
  /** Lệnh bot thật `open` / `partially_filled` đủ tuổi, theo shard của account, theo `submittedAt`. */
  open: Map<number, OrderRow[]>;
  /** Lệnh Volume Farm đã huỷ chưa đối soát, theo shard của account. */
  unconfirmed: Map<number, OrderRow[]>;
  /** Ứng viên của lưới an toàn fill (#backfillFills), theo shard của account (DEC-303). */
  backfill: Map<number, OrderRow[]>;
  /**
   * Lệnh được tra ở vòng này (id), chọn cho cả worker trong ngân sách LOOKUP_BUDGET: lệnh nghi ngờ trước, luân phiên giữa
   * các account (DEC-310). Lệnh không có ở đây chờ vòng sau. null = không giới hạn (tra mọi lệnh tới hạn).
   */
  lookups: Set<string> | null;
  /** Chủ bot `news_signal` trong `bots` → được mở lệnh mới (team hoặc `users.signal_research`, #419 engine B1). */
  newsAccess: Map<string, boolean>;
  /**
   * Phần của `lookups` là lệnh đã gửi huỷ chưa được xác nhận, tra bằng URGENT_LOOKUP_BUDGET và client đọc mức thường
   * (DEC-317).
   */
  urgent: Set<string>;
}

/** Dữ liệu một lần giao tín hiệu news (#419): đọc một lần cho mọi shard, cập nhật trong bộ nhớ khi bot nhận lệnh. */
interface NewsSnapshot {
  at: number;
  /** Account đã đọc lệnh news đang mở / market của bot khác; bot của account khác chờ lần giao sau. */
  accounts: Set<string>;
  /** Tín hiệu còn hạn (`expires_at` ≥ lúc đọc), cũ trước. Công tắc tắt: rỗng. */
  signals: NewsSignalRow[];
  /** Lệnh của người dùng `queued` (Edit TP/SL, Close now), cũ trước, kèm bot của lệnh news (#419 B2). */
  commands: { botId: string; command: NewsCommandInput }[];
  /** `signalId:botId` đã có delivery. */
  delivered: Set<string>;
  /** `accountId:market` → bot có lệnh news `open` / `closing`. */
  openTrades: Map<string, string>;
  /** Account → market Perps của các bot thật khác (live / paused, không phải news). */
  otherMarkets: Map<string, Set<string>>;
}

const pushTo = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
};

/**
 * Số shard chạy cùng lúc (DEC-308). Mỗi shard vẫn chạy các bước của mình tuần tự; một shard chờ
 * SoDEX chậm không làm các shard khác chờ theo. Giới hạn để không dồn quá nhiều kết nối DB / lời gọi SoDEX một lúc.
 */
export const SHARD_CONCURRENCY = 4;
/**
 * Số account cùng lúc trong một bước đọc SoDEX của một shard (đối soát, lịch sử khớp, vị thế). Trong một account các
 * lời gọi vẫn tuần tự, nên số lời gọi mỗi phút (bucket IP 1200 weight / phút) không đổi, chỉ không còn cộng dồn độ trễ.
 */
export const ACCOUNT_CONCURRENCY = 4;
/**
 * User stream của account còn mở chừng này sau khi runner cuối của account bị bỏ (Stop xong), để tin khớp của lệnh đóng
 * (market IOC) gửi ngay trước đó vẫn tới qua stream (DEC-308). Sau đó stream còn mở khi account còn
 * lệnh bot thật đang mở / `unknown` (snapshot của vòng).
 */
export const STREAM_HOLD_MS = 60_000;
/** Khoảng tối thiểu giữa hai lần đọc lệnh mở của bot Ondo đang Stop (lần quét cuối, DEC-432). */
export const ONDO_FINAL_SWEEP_MS = 5_000;
/**
 * Khoảng tối thiểu giữa hai lần đọc lệnh mở thật của bot SoDEX đang Stop (`#sodexStopClean`, DEC-435). Mỗi lần đọc tốn
 * ACCOUNT_READ_WEIGHT (5) cho mỗi cặp market × engine bot từng gửi lệnh, tính vào URGENT_LOOKUP_BUDGET; lần đọc vị thế
 * để kẹp lệnh đóng (thêm 5) chỉ chạy sau một lần đọc lệnh mở thấy sổ sạch.
 */
export const SODEX_FINAL_CHECK_MS = 5_000;
/**
 * Stop của bot SoDEX chờ sổ sạch / đọc vị thế tối đa chừng này, tính từ lần `#stopBot` đầu tiên của runner (DEC-435 B2,
 * như CLOSE_RETRY.giveUpMs). Hết hạn thì kết thúc Stop, bật Needs attention, ghi Decisions và báo team.
 */
export const STOP_GIVE_UP_MS = 600_000;
/**
 * Native stop không thấy trên SoDEX trong khi vị thế còn (DEC-435 S2): sau chừng này lần tra hoặc chừng này ms thì chuyển
 * `unknown` và bật Needs attention, không giữ `open` mãi.
 */
export const NATIVE_STOP_MISSING = { tries: 5, ms: 600_000 } as const;
/** Mã ký lỗi do key (không thử lại được). */
const KEY_BROKEN: ReadonlySet<string> = new Set(["key_unusable", "key_not_active"]);

/** Lệnh đóng do engine dựng khi Stop (tag `close`). */
export const isStopClose = (tag: string): boolean => tag === "close";

/**
 * Khối lượng (có dấu) lệnh đóng của Stop bot SoDEX (DEC-435 B1, PM chốt): sổ cái đã đối soát là nguồn, vị thế thật chỉ
 * để kẹp. Cùng chiều: min(|sổ cái|, |thật|) theo chiều sổ cái; ngược chiều hoặc một bên bằng 0: "0" (không gửi lệnh
 * đóng). `mismatch` = sổ cái khác vị thế thật.
 */
export function clampStopClose(ledger: string, real: string): { size: string; mismatch: boolean } {
  const l = dec(ledger);
  const r = dec(real);
  const mismatch = !l.eq(r);
  if (l.isZero() || r.isZero() || l.isPositive() !== r.isPositive()) return { size: "0", mismatch };
  const q = l.abs().lt(r.abs()) ? l.abs() : r.abs();
  return { size: (l.isPositive() ? q : q.neg()).toString(), mismatch };
}
/**
 * Ngân sách tra lệnh của cả worker (DEC-310): tối đa chừng này weight REST mỗi 60 s cho bước tra lệnh
 * (`#reconcile` + `#reconcileOpen`), = 50% bucket IP 1200 weight / phút của SoDEX. Một lần tra tính `LOOKUP_WEIGHT`
 * (lệnh đang mở 5 + lịch sử lệnh 20; lịch sử khớp dùng chung trong vòng nên không tính riêng).
 */
export const LOOKUP_BUDGET = { weight: 600, windowMs: 60_000 } as const;
export const LOOKUP_WEIGHT = 25;
/**
 * Một lần đọc lịch sử khớp (`getTrades`, weight 20). Mọi lần đọc thật (không trúng cache của vòng) đều được ghi vào cùng
 * cửa sổ ngân sách; kế hoạch tra tính mỗi lần tra tối đa LOOKUP_WEIGHT + TRADES_WEIGHT (lệnh không thấy thì đọc trade).
 */
export const TRADES_WEIGHT = 20;
/**
 * Ngân sách riêng cho tra lệnh bot đã gửi huỷ mà SoDEX chưa xác nhận (DEC-317): lệnh như vậy có thể còn
 * sống trên sổ trong khi chiến lược đã thôi theo dõi (#239), nên không chờ phần còn lại của LOOKUP_BUDGET và đọc ở mức
 * thường (không bị phần dự trữ 30% của DEC-310 bỏ). 180 weight / 60 s = 4 lần tra kèm đọc trade mỗi phút, 15% bucket IP.
 */
export const URGENT_LOOKUP_BUDGET = { weight: 180, windowMs: 60_000 } as const;
/**
 * Khi vị thế thật lệch sổ cái của Volume Farm, tìm fill của chính lệnh bot (đã ghi trong `fills`) mà chiến lược không còn
 * nhớ trong chừng này gần nhất (DEC-317).
 */
export const ADOPT_LOOKBACK_MS = 24 * 60 * 60_000;
/**
 * Fill được nhận để sửa sổ cái phải nằm trong chừng này ngay trước lúc độ lệch xuất hiện (`since` của cảnh báo / lần
 * đầu thấy lệch). Bậc 0 → 2 của DEC-306 mất khoảng 1,5–2 phút; 10 phút để dư (review #239 B1).
 */
export const ADOPT_WINDOW_MS = 10 * 60_000;
/**
 * Huỷ bị SoDEX từ chối cả request lặp lại (key bị thu hồi, 400 nonce / chữ ký, 429): huỷ lại của account đó chờ 5 s →
 * 15 s → 60 s (giữ 60 s), warn một lần mỗi nấc (DEC-310). Có kết quả theo từng lệnh thì về 0.
 */
export const CANCEL_REQUEST_BACKOFF_MS = [5_000, 15_000, 60_000] as const;
/** `stop()` chờ shard đang chạy dở tối đa chừng này trước khi trả lease (stop_grace_period 30 s). */
const STOP_WAIT_MS = 20_000;

/** Chạy `work` cho từng phần tử, tối đa `limit` cùng lúc. Lỗi đầu tiên được ném lại sau khi mọi phần tử đang chạy xong. */
async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const errors: unknown[] = [];
  const worker = async (): Promise<void> => {
    // Lỗi fencing: shard không còn của mình, mọi lần ghi sau đều bị từ chối, không lấy thêm việc.
    while (next < items.length && !errors.some((e) => e instanceof FencedError)) {
      const item = items[next] as T;
      next += 1;
      try {
        await work(item);
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  const fenced = errors.find((e) => e instanceof FencedError);
  if (fenced !== undefined) throw fenced;
  if (errors.length > 0) throw errors[0];
}

/** Giới hạn số việc chạy cùng lúc (hàng đợi FIFO). */
class Limiter {
  #free: number;
  readonly #queue: (() => void)[] = [];
  constructor(size: number) {
    this.#free = size;
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free -= 1;
    else
      await new Promise<void>((resolve) => {
        this.#queue.push(resolve);
      });
    try {
      return await work();
    } finally {
      const waiting = this.#queue.shift();
      if (waiting === undefined) this.#free += 1;
      else waiting();
    }
  }
}

/** Chờ mọi promise, tối đa `ms` (không hữu hạn = chờ hết). */
async function settleWithin(list: readonly Promise<unknown>[], ms: number): Promise<void> {
  if (list.length === 0) return;
  const all = Promise.allSettled(list);
  if (!Number.isFinite(ms)) {
    await all;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    all,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Lease của shard đã quá `validUntil` và gia hạn ngay không được (DEC-302): không gửi gì tới SoDEX.
 * Là một `FencedError` để mọi chỗ đang cho FencedError đi qua cũng cho lỗi này đi qua; vòng `tick` bỏ qua shard ở lượt
 * này chứ không bỏ shard (shard mất thật thì `LeaseSet` đã báo `onLost`).
 */
export class LeaseExpiredError extends FencedError {
  constructor(shard: number) {
    super(shard);
    this.message = `Shard ${String(shard)} lease is not confirmed`;
  }
}

/** Các bước của một shard trong một vòng `tick`, theo thứ tự (tên dùng trong log `tick slow`). */
const SHARD_PHASES = [
  "syncBots",
  // Tín hiệu bot `news_signal` (#419) ngay sau khi nạp bot: độ trễ thấp nhất (mục tiêu p95 ≤ 2 s).
  "newsSignals",
  "reconcile",
  "reconcileOpen",
  "retryCancels",
  "reconcileMaker",
  "backfillFills",
  "checkPositions",
  "checkFees",
  "clock",
] as const;
type ShardPhase = (typeof SHARD_PHASES)[number];

export interface EngineRedis extends LeaseRedis {
  set(key: string, value: string, px: "PX", ttl: number, nx?: "NX"): Promise<string | null>;
  keys(pattern: string): Promise<string[]>;
  del(key: string): Promise<number>;
}

export interface EngineDeps {
  db: Db;
  redis: EngineRedis;
  gateway: Gateway;
  workerId: string;
  log: Pick<Logger, "info" | "warn" | "error">;
  now?: () => number;
  leaseTtlMs?: number;
  shards?: number;
  rules: (market: string) => Promise<MarketRules | undefined>;
  /** Ghi đè phí một chiều cho mọi bot (chỉ dùng trong test); bình thường mỗi bot tự tính (DEC-112). */
  feeRate?: string;
  /** Account SoDEX của builder (DEC-47): bot của account này không chịu builder fee khi tính TP / hoà vốn. */
  builderId?: bigint;
  /** Account builder được miễn builder fee (DEC-47); false = tính builder fee như mọi account (DEC-124). */
  builderExempt?: boolean;
  /** Chu kỳ kiểm tra approval phí của mỗi account. */
  feeCheckMs?: number;
  /**
   * Đỉnh sổ lệnh (REST orderbook) cho Volume Farm / Market Making (Perps) và Rebalancing (Spot); null khi không đọc
   * được. Không truyền thì Volume Farm chỉ dùng nến (tín hiệu chạy chế độ chỉ-nến như apex).
   */
  orderbook?: (market: string, engine?: "spot" | "perps") => Promise<BookTop | null>;
  /**
   * DEC-416: phía mua của sổ Spot (10 mức) khi `orderbook` trả null vì một phía rỗng; null khi không có bid / đọc lỗi.
   * Chỉ dùng cho bot Stock Index đang "Sell and stop" (lệnh bán chỉ cần phía mua). Không truyền thì luôn null.
   */
  bids?: (market: string) => Promise<BidTop | null>;
  /**
   * DEC-416: trạng thái symbol Spot của SoDEX (`TRADING` / `HALT`) từ danh sách symbol (có cache); null khi không đọc được.
   * Chỉ đọc cho bot Stock Index đang "Sell and stop": market HALT thì mã đó chờ, không gửi lệnh bán.
   */
  symbolStatus?: (market: string) => Promise<"TRADING" | "HALT" | null>;
  /**
   * Market áp giới hạn theo sổ lệnh (`DEPTH_CAP_MARKETS`, DEC-402 bổ sung 2026-11-28). Thiếu = danh sách mặc định
   * (`DEFAULT_DEPTH_CAP_MARKETS`). Ngoài danh sách: không đọc sổ, không cắt.
   */
  depthCapMarkets?: DepthCapScope;
  /** Cổng mô phỏng cho bot paper (DEC-105). Không truyền thì engine không nạp bot paper nào. */
  paper?: PaperGateway;
  /** Đồng hồ đơn điệu cho hạn lease (mặc định `performance.now`); khác `now` (giờ nghiệp vụ, test cố định). */
  monotonic?: () => number;
  /** Độ trễ event loop hiện tại (perf_hooks), ghi kèm log `tick slow`. */
  loopDelay?: () => { p99Ms: number; maxMs: number };
  /**
   * `tick()` chờ các shard tối đa chừng này (DEC-308). Shard chậm hơn (SoDEX chậm) chạy tiếp ngoài
   * vòng; vòng sau bỏ qua shard đó tới khi nó xong, các shard khác vẫn chạy đủ bước. Mặc định: chờ hết (như trước).
   */
  tickWaitMs?: number;
  /**
   * Weight REST tối đa của bước tra lệnh cho cả worker trong LOOKUP_BUDGET.windowMs (DEC-310).
   * `main.ts` đặt 600 (50% bucket IP); mặc định không giới hạn, chỉ còn thứ tự tra (nghi ngờ trước, luân phiên account).
   */
  lookupBudget?: number;
  /**
   * Số bot tối đa cùng chạy bước `clock` trong cả worker, mọi shard cộng lại (#224). Account chạy song song, các bot của cùng
   * một account vẫn tuần tự (nonce ký theo địa chỉ ví tăng đều như trước). `main.ts` đặt `ENGINE_CLOCK_CONCURRENCY`
   * (mặc định 4, nhỏ hơn pool DB 10 kết nối); mặc định của class là 1 (tuần tự như trước).
   */
  clockConcurrency?: number;
  /**
   * `SIGNAL_NEWS_BOTS_ENABLED` (#419, DEC-367): công tắc chung của api và engine cho bot `news_signal` mainnet. Tắt (mặc
   * định) thì engine không nạp bot `news_signal` nào và không đọc tín hiệu.
   */
  newsSignalBots?: boolean;
  /**
   * User stream SoDEX của các account (main.ts). Engine mở stream cho account ngay khi nạp bot thật. Lệnh mở / tăng vị
   * thế chỉ được gửi khi stream của engine (Spot / Perps) của lệnh đã được SoDEX nhận subscribe: SoDEX không gửi lại tin
   * khớp đã qua. Lệnh giảm vị thế, stop loss, lệnh đóng và Stop của người dùng luôn đi. Không truyền (test) thì coi như
   * luôn sẵn sàng.
   */
  userStreams?: UserStreams;
  /** Bộ đếm sức khoẻ engine cho báo team (#241): không chờ, không ném. Không truyền (test) thì không đếm. */
  health?: (signal: "shard_lost" | "tick_slow") => void;
  /**
   * `ONDO_ENABLED` của engine (DEC-421, #675), mặc định tắt. Tắt (hoặc thiếu `ondo`) thì engine không nạp account / bot
   * Ondo nào và không gửi gì tới Ondo.
   */
  ondoEnabled?: boolean;
  /** Cổng và stream Ondo Perps (main.ts chỉ dựng khi `ONDO_ENABLED` bật). */
  ondo?: OndoEngineDeps;
}

/** Phần Ondo của engine (#675). */
export interface OndoEngineDeps {
  gateway: OndoGatewayApi;
  /**
   * WS private của từng account Ondo (`ordersPerps` + `fillsPerps`, dead man's switch). Lệnh mở / tăng vị thế chỉ gửi khi
   * stream của account đã login và Ondo đã ack cả hai kênh (DEC-422). Không truyền (test) thì coi như luôn sẵn sàng.
   */
  streams?: UserStreams<OndoAccountRef>;
  /**
   * Dữ liệu thị trường Ondo do marketdata ghi Redis (`md:*:ondo:<SYM>`, #676, DEC-423): quy tắc market, giá, sổ, nến, nguồn
   * giá ngoài. Không truyền (test) thì bot Ondo không có rules / giá nên không đặt lệnh.
   */
  market?: OndoMarketReader;
}

/** Đọc dữ liệu thị trường Ondo (Redis) cho engine (DEC-423). Mọi hàm trả null / `unknown` khi thiếu hoặc đọc lỗi. */
export interface OndoMarketReader {
  /** Quy tắc market từ `md:instr` (`ondoMarketRules`). */
  rules(market: string): Promise<MarketRules | undefined>;
  /** Giá khớp gần nhất (`md:last`). */
  last(market: string): Promise<{ price: string; at: number } | null>;
  /** Giá mua / bán tốt nhất (`md:book`), `at` = lúc marketdata nhận. */
  book(market: string): Promise<{ bid: string; ask: string; at: number } | null>;
  /** Đỉnh sổ 10 mức (`md:depth`) như `orderbook` của SoDEX. */
  depthTop(market: string): Promise<BookTop | null>;
  /** Nến 1 phút đã đóng (`md:candles`), cũ → mới. */
  candles(market: string): Promise<MinuteCandle[]>;
  /** Nguồn giá ngoài (`md:feed`); thiếu khoá = `unknown`. */
  feed(market: string): Promise<"open" | "closed" | "unknown">;
}

export interface UserStreams<A extends VenueAccountRef = AccountRef> {
  /** Mở user stream của account trên engine này nếu chưa mở; không chờ. */
  open(account: A, engine: "spot" | "perps"): void;
  /** Stream của account trên engine này đã được SoDEX nhận subscribe (cả hai kênh) trên kết nối hiện tại. */
  ready(accountId: string, engine: "spot" | "perps"): boolean;
}

/** Lý do "Leverage set". Bot paper không gửi gì tới SoDEX (PaperGateway, DEC-105) nên không ghi "SoDEX confirmed". */
function leverageWhy(paper: boolean, what: string, ex = SODEX_NAME): string {
  return paper ? `Simulated ${what}. Nothing was sent to SoDEX.` : `${ex} confirmed ${what}.`;
}

/** Engine (Spot / Perps) mà bot giao dịch, theo chiến lược và cấu hình. */
function engineOfBot(strategy: string, config: unknown): "spot" | "perps" {
  if (
    strategy.startsWith("futures") ||
    VOLUME.has(strategy) ||
    strategy === Strategy.adaptiveDca ||
    strategy === Strategy.copyTrade ||
    strategy === Strategy.newsSignal ||
    strategy === Strategy.hedge ||
    strategy === Strategy.poolMaker
  )
    return "perps";
  if (strategy === Strategy.twap)
    return (config as { engine?: string }).engine === "perps" ? "perps" : "spot";
  return "spot";
}

/**
 * `StepContext.feeRate` của một bot (DEC-112): nửa phí khứ hồi maker = SoDEX maker của market (`/symbols`, thiếu thì
 * mức cơ bản) + builder fee của chiến lược (Spot chỉ chiều bán). `builderAccount`: account của builder, không chịu
 * builder fee (DEC-47).
 */
export function botFeeRate(
  strategy: string,
  config: unknown,
  rules: MarketRules | undefined,
  builderAccount: boolean,
  builderRate = builderFeeRateOf(strategy),
): string {
  return oneWayFeeFraction({
    engine: engineOfBot(strategy, config),
    makerPct: rules?.makerFee === undefined ? null : dec(rules.makerFee).mul(100),
    builderRate: builderAccount ? 0 : builderRate,
  }).toString();
}

/** Như `botFeeRate` nhưng cho lệnh taker: SoDEX taker của market + builder fee (DEC-117). */
export function botTakerFeeRate(
  strategy: string,
  config: unknown,
  rules: MarketRules | undefined,
  builderAccount: boolean,
  builderRate = builderFeeRateOf(strategy),
): string {
  return oneWayTakerFeeFraction({
    engine: engineOfBot(strategy, config),
    takerPct: rules?.takerFee === undefined ? null : dec(rules.takerFee).mul(100),
    builderRate: builderAccount ? 0 : builderRate,
  }).toString();
}

/** Volume Farm nhận nến + sổ lệnh tối đa mỗi ngần này ms (một lần đọc REST mỗi market, weight 2). */
export const FARM_SNAPSHOT_MS = 3_000;
/** Số nến 1 phút gửi cho Volume Farm: đủ 5 phút × 15 cho regime (FarmMicro cần ≥ 15 nến 5 phút). */
export const FARM_CANDLES = 120;

interface Runner {
  botId: string;
  /** Account SoDEX, hoặc account Ondo với bot `ondo` (#675). Luôn đi cùng `gateway` đã chọn ở `#gatewayFor`. */
  account: VenueAccountRef;
  /** Bot paper: mọi lệnh qua `PaperGateway`, không bao giờ tới SoDEX (DEC-105). */
  paper: boolean;
  /** Cổng đặt lệnh của runner, chọn một lần ở `#gatewayFor` khi nạp bot. */
  gateway: Gateway<VenueAccountRef>;
  shard: number;
  epoch: number;
  versionId: string;
  version: number;
  strategy: string;
  /** Builder fee gắn vào lệnh (phần mười bp): mức riêng của user nếu team đặt (DEC-159), không thì mặc định. */
  builderRate: number;
  market: string;
  config: unknown;
  state: unknown;
  module: StrategyModule<unknown, unknown>;
  ctx: StepContext;
  /** Lệnh đầu tiên đã được ack (để xác nhận Running). */
  awaitingFirstAck: boolean;
  /** Chủ bot (`bots.user_id`). */
  userId: string;
  /**
   * Bot `news_signal` được mở lệnh mới (#419 engine B1): công tắc bật, chủ bot là team hoặc có `users.signal_research`, bot
   * vẫn thu hẹp version gốc. false = chế độ quản lý: không bao giờ mở lệnh mới, nhưng vẫn giữ OCO, max hold, đóng lệnh,
   * Stop cho lệnh đang mở. Quyền của chủ bot đọc lại mỗi vòng (`#syncBots`). Chiến lược khác: luôn false, không dùng.
   */
  newsEntries: boolean;
  /** Bot `news_signal` vẫn chỉ thu hẹp version gốc (kiểm lúc nạp; đổi version thì nạp lại). */
  newsNarrow: boolean;
  /** Đòn bẩy + margin mode của version đang chạy đã được SoDEX xác nhận (bot Perps). */
  leverageSet: boolean;
  /** Lần `updateLeverage` trước không rõ kết quả: phải đọc lại SoDEX trước khi gửi lại (quy tắc 1.7). */
  leverageUnknown: boolean;
  /** Market đã được SoDEX xác nhận đòn bẩy cho version này (CP-01): lần thử sau không đặt / ghi lại. */
  leverageDone: Set<string>;
  /**
   * Khoá đòn bẩy đã xác nhận cho version này TRƯỚC lần nạp lại runner (`bot_runtime.leverage_done`). Vẫn đọc lại SoDEX;
   * khớp thì không ghi lại "Leverage set". Khác (đổi từ bên ngoài, DEC-58) thì xử lý như thường.
   */
  leverageKnown: ReadonlySet<string>;
  /** Lần đặt đòn bẩy đang chạy: sự kiện tới cùng lúc chờ chung, không đặt song song (CP-01). */
  /** Lần đặt đòn bẩy đang chạy, gắn với version lúc bắt đầu (đổi version giữa chừng thì không dùng chung kết quả). */
  leverageRun: {
    versionId: string;
    p: Promise<"ok" | "rejected" | "unknown" | "not_sent">;
  } | null;
  /** Request chưa rời DRIFT (signer lỗi): chờ backoff tới `nextAt`; quá hạn thì pause (UI_REVIEW H1). */
  blocked: { since: number; attempts: number; nextAt: number; code: NotSentCode } | null;
  /** Số lệnh market reduce-only bị SoDEX từ chối liên tiếp (vị thế trong sổ bot có thể lệch SoDEX). */
  reduceRejects: number;
  /** Tương tự cho lệnh limit / post-only: bị từ chối thường chỉ vì giá chạy, nên có ngưỡng riêng cao hơn. */
  makerReduceRejects: number;
  /** Số lệnh bị SoDEX từ chối vì thiếu margin liên tiếp; một lần SoDEX nhận lệnh (ack) thì về 0. */
  marginRejects: number;
  /** Thời điểm các lần bị từ chối vì thiếu margin trong `MARGIN_REJECT_WINDOW_MS` gần nhất (ack không xoá). */
  marginRejectTimes: number[];
  /** Lần SoDEX từ chối lệnh vì lý do thật gần đây, theo lý do: để ghi Decisions tối đa một dòng mỗi phút mỗi lý do. */
  rejectLog: Map<string, { times: number[]; loggedAt: number | null }>;
  /** Giới hạn tin `copy_bot_skipped` của bot copy (DEC-212), trong bộ nhớ. */
  skipGate: SkipGate;
  /** Engine SoDEX bot giao dịch (`bots.engine`): Resume chờ user stream của đúng các engine này. */
  engines: readonly ("spot" | "perps")[];
  /** Lệnh đóng của Stop chưa gửi được: nấc thử lại và các lý do đã ghi Decisions (#sendCloses). */
  closeRetry: { since: number; attempts: number; nextAt: number; reasons: Set<string> } | null;
  /**
   * `#stopBot` đã bắt đầu cho runner này (DEC-435, #719): bước chiến lược đang chạy dở không gửi thêm lệnh nào (kể cả
   * reduce-only như stop loss gốc). Đặt đồng bộ trước mọi `await` của Stop, kiểm tra đồng bộ ngay trước khi gửi.
   */
  stopRun?: boolean;
  /** Lúc `#stopBot` chạy lần đầu cho runner này (mốc bỏ cuộc STOP_GIVE_UP_MS, DEC-435 B2). */
  stopSince?: number;
  /** Key không ký được lệnh huỷ khi Stop: bỏ cuộc chờ ngay (DEC-435 B2). */
  stopKeyBroken?: boolean;
  /** Đã ghi "Couldn't confirm the stop" cho lần Stop này. */
  stopGaveUp?: boolean;
  /** Đã ghi dòng sổ cái lệch vị thế thật cho lần Stop này (DEC-435 B1). */
  stopMismatch?: boolean;
  /**
   * Market Perps mà vị thế thật lệch sổ cái sau khi đã đối soát trade (`bots.position_mismatch`,
   * DEC-306): `real` cập nhật mỗi lần kiểm tra. Chỉ được gửi lệnh không làm tăng |real|.
   */
  positionMismatch: Map<string, MismatchEntry>;
  /** Đã log "giữ bước vì lệch vị thế" trong đợt lệch này (một lần mỗi đợt). */
  mismatchWaitLogged: boolean;
  /** Sự kiện `resumed` bị giữ vì lệch vị thế: gửi lại ở sự kiện thị trường kế tiếp không còn bị giữ. */
  resumeOwed: boolean;
  /** Lúc version đang chạy được áp (null = không rõ). */
  appliedAt: number | null;
  /**
   * Lần áp version gần nhất (bằng `initialState`) bỏ một sổ cái còn vị thế ở market Perps nào đó: chỉ khi đó lệch vị thế
   * mới được coi là do đổi version (N2). Chỉ nhớ trong bộ nhớ; nạp lại thì đi theo các bậc thường.
   */
  resetDroppedPosition: boolean;
  /**
   * Đang áp version mới (#223 M1): bước chiến lược theo thị trường của version cũ không được chạy xen vào lúc engine đang
   * huỷ lệnh và ghi version (lệnh nó đặt sẽ không bị huỷ). Nhịp giá / đồng hồ / sổ lệnh tới lúc này bị bỏ (nhịp sau chạy
   * lại); sự kiện khác chờ áp xong rồi chạy với version mới. Fill / ack / kết thúc lệnh không chờ (chúng chạy trong hàng
   * đợi của lệnh mà lần huỷ cũng dùng): lệnh chúng sinh ra được huỷ ở lần quét sau khi ghi và lệnh cũ chiến lược còn nhớ
   * được huỷ lại tới khi SoDEX xác nhận.
   */
  applying?: Promise<void> | null;
  /**
   * Volume Farm nạp lại khi còn cảnh báo lệch (DEC-317, sửa đổi v2.12.1): lần kiểm tra sửa sổ cái (#repairOnLoad) chưa
   * đọc được vị thế thật. Trong lúc này bot không sang Running (Resume chờ) và không có bước chiến lược theo thị trường;
   * fill / ack và bước chỉ huỷ vẫn đi. `since` = lúc bắt đầu chờ, `logged` = đã ghi Decisions + Needs attention sau
   * REPAIR_WAIT_MS, `nextAt` = lần đọc kế tiếp sớm nhất, `attempts` = số lần đã thử (nấc chờ REPAIR_BACKOFF_MS). null =
   * đã kiểm tra xong (hoặc không cần).
   */
  repairPending: { since: number; logged: boolean; nextAt: number; attempts: number } | null;
  /** Lần Resume hiện tại đã kiểm tra sổ cái xong (không đọc lại mỗi vòng khi Resume còn chờ stream / lease). */
  resumeRepaired: boolean;
  /** Đã log "bỏ bước có lệnh chỉ giảm khi vị thế thật bằng 0" trong đợt lệch này. */
  zeroRealSkipLogged: boolean;
  /**
   * Dòng "Waiting: order book …" đã ghi (DEC-402 mục 5, #590), theo `market:chiều:lý do`: một lần mỗi đợt, xoá khi market
   * qua cổng độ sâu. Chỉ nhớ trong bộ nhớ.
   */
  depthWaits: Set<string>;
  /** Số tầng `orderDone` giả đang lồng nhau (lệnh vào bị bỏ vì sổ mỏng, #590): chặn vòng lặp vô hạn. */
  depthNested: number;
  /**
   * Chỉ bot Hedge `two_exchanges` (`bots.venue = 'multi'`, DEC-439): account của từng market (leg SoDEX → account SoDEX,
   * leg Ondo → account Ondo đã ghim). `account` vẫn là account SoDEX (builder fee, tin báo, topic realtime, phí); lệnh,
   * đối soát, stream theo account của market (`accountFor`). Cùng một object với bảng account mà `MultiVenueGateway` đọc:
   * đổi key thì sửa tại chỗ, không thay object.
   */
  legAccounts?: Record<string, VenueAccountRef>;
  /** Bot `multi`: lúc bắt đầu theo dõi sức khoẻ sàn (nạp runner / Resume), cho `ctx.venueHealth.watchSince`. */
  watchSince?: number;
}

/** Account của market trong runner: leg của bot `multi`, không thì account duy nhất của runner. */
function accountFor(r: Pick<Runner, "account" | "legAccounts">, market: string): VenueAccountRef {
  return r.legAccounts?.[market] ?? r.account;
}

/** Mọi account của runner (bot `multi`: SoDEX rồi Ondo), không trùng. */
function runnerAccounts(r: Pick<Runner, "account" | "legAccounts">): VenueAccountRef[] {
  const out = new Map<string, VenueAccountRef>([[r.account.id, r.account]]);
  for (const a of Object.values(r.legAccounts ?? {})) out.set(a.id, a);
  return [...out.values()];
}

/**
 * Volume Farm chưa đọc được vị thế để sửa sổ cái lúc nạp lại quá chừng này: ghi Decisions + Needs attention một lần
 * (DEC-317, sửa đổi v2.12.1). Bot vẫn không giao dịch và tiếp tục thử ở mỗi vòng đồng bộ bot.
 */
export const REPAIR_WAIT_MS = 5 * 60_000;
/**
 * Nấc chờ giữa các lần đọc vị thế để sửa sổ cái (review #253): lần đầu ngay, rồi 10 s, 20 s, 30 s (giữ 30 s). SoDEX báo
 * `retryAfterMs` dài hơn thì chờ theo đó. Không bao giờ ngủ trong vòng đồng bộ: chỉ hẹn lần sau. Tối đa ~6 lần / phút / bot.
 */
export const REPAIR_BACKOFF_MS = [10_000, 20_000, 30_000] as const;
/** Weight REST của một lần đọc account state Perps (`RestWeight.accountRead`), tính vào URGENT_LOOKUP_BUDGET. */
export const ACCOUNT_READ_WEIGHT = 5;
/** Câu Decisions khi bot chờ đọc vị thế quá REPAIR_WAIT_MS (câu chữ PM duyệt 2026-11-18, #253). */
export const REPAIR_WAIT_DECISION = "Waiting to check the position on SoDEX";
export const REPAIR_WAIT_WHY =
  "DeskLabs could not read this bot's position on SoDEX to check its ledger, so the bot is not trading yet. It keeps trying and starts again once the check is done.";
/** Câu Decisions khi lần kiểm tra cuối cùng đọc được vị thế sau khi đã báo chờ (câu chữ PM duyệt 2026-11-18, #253). */
export const REPAIR_DONE_DECISION = "Position checked on SoDEX";
/**
 * Mã `orderReject` engine báo cho Volume Farm khi bỏ một lệnh reduce-only vì vị thế thật bằng 0 trong lúc lệch (không gửi
 * gì, như `not_sent`; review #253).
 */
export const NO_REAL_POSITION = "NO_REAL_POSITION" satisfies NotSentRejectCode;
/** Câu giải thích đi kèm (câu chữ PM duyệt 2026-11-18, #253). */
export const REPAIR_DONE_WHY = "DeskLabs read this bot's position on SoDEX and checked its ledger.";

/** `retryAfterMs` của lỗi rate limit (AppError RATE_LIMITED của @drift/sodex); null nếu không có. */
function retryAfterOf(error: unknown): number | null {
  if (!(error instanceof AppError) || error.code !== ErrorCode.rateLimited) return null;
  const ms = (error.details as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/**
 * Lệnh market reduce-only bị từ chối liên tiếp chừng này lần thì pause bot, không gửi lại mãi (quy tắc 1.7).
 * Chỉ đếm market: post-only bị từ chối là bình thường khi giá chạy nhanh, pause lúc đó bỏ mặc vị thế đang mở
 * đúng lúc cần thoát, trước cả khi chiến lược kịp chuyển sang market (DEC-89).
 */
export const MAX_REDUCE_ONLY_REJECTS = 3;
/** Ngưỡng cho bot không dùng market (tắt `allowTaker`): không có bước leo thang thì vẫn phải có điểm dừng. */
export const MAX_MAKER_REDUCE_REJECTS = 30;

/**
 * Lệnh bị SoDEX từ chối vì thiếu margin (`code -1` + "insufficient margin", `isInsufficientMarginReject`): gửi lại chỉ
 * bị từ chối tiếp và đốt hạn mức request của IP / ví dùng chung với bot khác. Pause `ORDER_REJECTED` khi bị từ chối
 * `MAX_MARGIN_REJECTS` lần liên tiếp (một lần ack đặt lại), hoặc `MARGIN_REJECTS_IN_WINDOW` lần trong
 * `MARGIN_REJECT_WINDOW_MS` dù xen giữa có lệnh được nhận (sự cố 2026-11-15: Market Making bị từ chối 21 438 lần
 * trong 15 giờ mà không pause). Áp cho mọi chiến lược đặt lệnh qua engine; post-only bị từ chối không tính.
 */
export const MAX_MARGIN_REJECTS = 3;
export const MARGIN_REJECTS_IN_WINDOW = 5;
export const MARGIN_REJECT_WINDOW_MS = 60_000;
/** Câu trong Decisions khi pause vì thiếu margin (câu chữ đã duyệt). */
export const marginPauseWhy = (ex = SODEX_NAME): string =>
  `Paused: not enough margin on ${ex}. Add funds or lower the order size or leverage, then resume.`;
export const MARGIN_PAUSE_WHY = marginPauseWhy();

/**
 * Lệnh bị SoDEX từ chối vì lý do thật (không phải post-only / chặn tự khớp, `NORMAL_REJECT_CODES`) được ghi Decisions,
 * tối đa một dòng mỗi lý do trong `REJECT_LOG_WINDOW_MS`, kèm số lần trong cửa sổ đó. Sự cố 2026-11-15: 21 438 lần
 * "insufficient margin" trong 15 giờ không có dòng nào trong Decisions (DEC-291).
 */
export const REJECT_LOG_WINDOW_MS = 60_000;
/** Câu Decisions cho lệnh bị SoDEX từ chối (câu chữ đã duyệt). */
export const rejectLogText = (reason: string, n: number, ex = SODEX_NAME): string =>
  `Order refused by ${ex}: ${reason} (${String(n)} in the last minute).`;

/**
 * Lệnh đóng của Stop chưa rời DeskLabs: thử lại sau 5 s → 15 s → 60 s (rồi giữ 60 s); vẫn chưa gửi được sau 10 phút thì
 * kết thúc Stop với vị thế còn mở và báo người dùng (DEC-302).
 */
export const CLOSE_RETRY = { backoffMs: [5_000, 15_000, 60_000], giveUpMs: 600_000 } as const;

/** Backoff khi request chưa rời DRIFT: 2 s → 4 s → … tối đa 60 s; quá 5 lần hoặc 5 phút thì pause bot. */
export const NOT_SENT_BACKOFF = {
  firstMs: 2_000,
  maxMs: 60_000,
  maxAttempts: 5,
  maxMs_total: 300_000,
};

/** Đòn bẩy + margin mode bot Perps cần trên SoDEX (dùng chung với check của api, DEC-58). */
export const leverageSpec = leverageSpecOf;

/** Chiến lược cần `timer` để hành động (các chiến lược còn lại chỉ phản ứng với giá / funding). */
const CLOCKED: ReadonlySet<string> = new Set([
  Strategy.recurringBuy,
  Strategy.twap,
  Strategy.rebalancing,
  Strategy.volumeMaker,
  Strategy.volumeFarm,
  Strategy.adaptiveDca,
  // Copy Trade: đặt lại lệnh giảm vị thế còn thiếu ở nhịp đồng hồ (DEC-161).
  Strategy.copyTrade,
  // Bot `news_signal`: max hold (#419 engine B1), chạy cả khi bot pause / dừng còn lệnh mở (chế độ quản lý).
  Strategy.newsSignal,
  // Hedge (#712): retry slice chưa khớp, thời gian giữ, huỷ lại lệnh chưa xác nhận.
  Strategy.hedge,
  // Pool Bot (DEC-446, P2 #758): báo giá lại theo `refreshSeconds`, bậc hết nghỉ, dọn lệnh. Sổ Ondo tới qua `onPoolBook`.
  Strategy.poolMaker,
]);

/**
 * Chiến lược nhận kèm nến 1 phút với `timer` và chu kỳ gửi: Volume Farm mỗi 3 s; AI Adaptive DCA dùng nến 5 phút nên
 * mỗi phút là đủ (DEC-107), đỡ một lần đọc sổ lệnh REST mỗi 3 s.
 */
const SNAPSHOT_EVERY_MS: Readonly<Record<string, number>> = {
  [Strategy.volumeFarm]: 3_000,
  // Market Making báo giá theo sổ lệnh (DEC-135); dùng chung bản đọc với Volume Farm cùng market.
  [Strategy.volumeMaker]: 3_000,
  [Strategy.adaptiveDca]: 60_000,
};

/** Chiến lược nhận kèm đỉnh sổ lệnh của mọi market nó dùng với `timer`, và chu kỳ gửi (Rebalancing: IOC theo ask / bid). */
const BOOKS_EVERY_MS: Readonly<Record<string, number>> = {
  [Strategy.rebalancing]: 60_000,
  // Hedge (#712): giá limit của slice đặt theo bid / ask của hai market Perps.
  [Strategy.hedge]: 3_000,
};
/** Engine của sổ lệnh đọc cho `BOOKS_EVERY_MS` (Rebalancing chỉ có market Spot). */
const BOOKS_ENGINE: Readonly<Record<string, "spot" | "perps">> = { [Strategy.hedge]: "perps" };
/** Đỉnh sổ lệnh đọc gần đây được dùng chung cho mọi bot cùng market trong chừng này. */
const BOOK_CACHE_MS = 3_000;
/**
 * Cổng độ sâu (#590): đọc sổ lỗi thì dùng lần đọc được gần nhất của market nếu không cũ hơn mức này; không có thì lệnh vào
 * khớp ngay chờ (không đoán độ sâu). Lệnh đóng không bao giờ chờ.
 */
export const DEPTH_FALLBACK_MS = 60_000;
/** Lệnh vào bị bỏ vì sổ mỏng ở bước đã lồng chừng này tầng `orderDone` giả: báo `orderReject` (chiến lược pause). */
const DEPTH_MAX_NESTED = 2;
/** Mã `orderReject` khi cổng độ sâu phải dừng vòng lặp (`DEPTH_MAX_NESTED`). Không bao giờ rời DeskLabs. */
export const ORDER_BOOK_THIN = "ORDER_BOOK_THIN";

const VOLUME: ReadonlySet<string> = new Set(VOLUME_STRATEGIES);
/** Trạng thái chuyển tiếp mà engine phải xác nhận: đọc lại dòng bot ngay trước khi xử lý (snapshot của vòng có thể cũ). */
const TRANSITIONAL: ReadonlySet<string> = new Set<string>([
  BotState.pausing,
  BotState.resuming,
  BotState.stopping,
]);
/** Trạng thái mà cờ theo tài khoản (volume bots, Adaptive DCA, AI Desk) chặn nạp: bot đang muốn chạy. */
const FLAG_GATED_STATES: ReadonlySet<string> = new Set<string>([
  BotState.starting,
  BotState.running,
  BotState.resuming,
]);

/** Giờ UTC tới mili giây (HH:MM:SS.mmm) cho Decisions khi rút lệnh theo giá Binance. */
export const clockTime = (ms: number): string => new Date(ms).toISOString().slice(11, 23);

/**
 * State sau khi ghi version mới (DEC-304). `after` = `applyVersion` đọc lại trên state hiện tại,
 * `written` = state đã ghi cùng transaction. Fill tới trong lúc ghi: `after` null (bot lại có vị thế) → giữ state hiện
 * tại; hoặc `after` khác bản đã ghi. Cả hai trường hợp phải ghi lại ngay với version mới, để engine nạp lại không rơi về
 * `initialState` và quên vị thế.
 */
/**
 * `why` của dòng Decisions khi engine không nạp bot S6 vì state đã lưu thuộc một version khác (chốt chặn DEC-415). PM đã duyệt
 * câu chữ (2026-12-03).
 */
export const STALE_RUN_WHY =
  "The saved holdings belong to an earlier run, so the bot did not trade. Nothing was bought or sold; your stocks stay in your SoDEX Spot account. Stop the bot, then use Start again.";

export function settleAppliedState(
  after: unknown,
  current: unknown,
  written: unknown,
): { state: unknown; save: boolean } {
  if (after === null) return { state: current, save: true };
  return { state: after, save: JSON.stringify(after) !== JSON.stringify(written) };
}

/**
 * Decisions "Applying v{n}" khi engine hoãn áp version (`applyVersion` trả null). Volume Farm giữ câu đã duyệt của
 * DEC-304; chiến lược khác hoãn khi còn lệnh đang chạy hoặc vị thế ngược hướng version mới (#223; câu chữ PM duyệt
 * 2026-11-18).
 */
export function versionWaitWhy(strategy: string, current: number): string {
  const v = String(current);
  return strategy === Strategy.volumeFarm
    ? `Waits until the open trade closes; v${v} keeps managing it. No orders were cancelled.`
    : `Waits for an order in flight to finish or the open position to close; v${v} keeps managing the bot until then. No orders were cancelled.`;
}

/**
 * Decisions "Applied v{n}": `kept` khi version mới giữ vị thế của version cũ trong sổ cái (#223; câu chữ PM duyệt
 * 2026-11-18).
 */
export function versionAppliedWhy(cancelled: number, kept: boolean): string {
  return kept
    ? `Cancelled ${String(cancelled)} orders and kept the open position; new orders for it follow on the next price.`
    : `Cancelled ${String(cancelled)} orders; new orders follow on the next price.`;
}

/**
 * Version bot `news_signal` cần áp: version `pending`, hoặc version active mới hơn version của runner (sửa lúc bot đã dừng
 * thành active ngay, DEC-131, trong khi runner còn quản lý lệnh mở; Start sau đó phải chạy với version đã sửa, #469).
 */
function newsVersionTarget(
  r: Pick<Runner, "botId" | "versionId" | "version">,
  snap: Pick<TickSnapshot, "pending">,
  active: VersionRow,
): VersionRow | undefined {
  const pending = snap.pending.get(r.botId);
  if (pending !== undefined) return pending;
  return active.id !== r.versionId && active.version > r.version ? active : undefined;
}

/**
 * Trạng thái đã dừng mà bot `news_signal` còn lệnh mở vẫn có runner ở chế độ quản lý (#419 B1): `stopped` (Stop-Keep) và
 * `archived` (phòng thủ, #471: bot lỡ archive khi còn lệnh). Không bao giờ mở lệnh mới, vẫn giữ OCO, max hold, Close now.
 */
const NEWS_ENDED_STATES: readonly BotState[] = [BotState.stopped, BotState.archived];

/** Version trong clOrdID tất định (`d{bot}-{version}-{hash}-{attempt}`, `clOrdId`); không đọc được → vô cực. */
export function versionOfClOrdId(id: string): number {
  const v = Number(id.split("-")[1]);
  return Number.isInteger(v) ? v : Number.POSITIVE_INFINITY;
}

/** Nhịp thử lại ghi trade + báo kết thúc cho lệnh đã bỏ cuộc (`TickSnapshot.gaveUp`). */
export const GAVE_UP_RETRY_MS = 60_000;

export function shardOf(accountId: string, shards = ENGINE_SHARDS): number {
  return Number(fnv1a64(accountId) % BigInt(shards));
}

/**
 * Khoá shard của account Ondo (S2, DEC-439): account SoDEX đã ghim (`ondo_accounts.shard_sodex_account_id`) nếu có, không
 * thì id của chính nó. Cùng shard với account SoDEX đã ghim, nên một worker là writer duy nhất của bot Hedge `multi` (lệnh
 * cả hai sàn, cùng fencing). Account SoDEX: chính id.
 */
export function ondoShardKey(a: { id: string; shardSodexAccountId: string | null }): string {
  return a.shardSodexAccountId ?? a.id;
}

/**
 * Account của dòng lệnh (DEC-422): `sodex_account_id` với lệnh SoDEX, `ondo_account_id` với lệnh Ondo; CHECK
 * `orders_venue_account_ck` bảo đảm đúng một cột có giá trị. id hai bảng là uuid khác nhau nên dùng chung làm khoá
 * (shard, hàng đợi, khoảng trống stream) được.
 */
export function accountOf(o: {
  sodexAccountId: string | null;
  ondoAccountId: string | null;
}): string {
  const id = o.sodexAccountId ?? o.ondoAccountId;
  if (id === null) throw new Error("order row has no account");
  return id;
}

/** Order ID sàn đã nhận lệnh (SoDEX: số, Ondo: chuỗi); null khi chưa có (lệnh `unknown` chưa tra được). */
export function venueOrderIdOf(o: {
  sodexOrderId: bigint | null;
  venueOrderId: string | null;
}): VenueId | null {
  return o.sodexOrderId ?? o.venueOrderId;
}

/**
 * Mọi account của shard (SoDEX + Ondo) cho các bước đối soát lệnh, dùng `#gatewayOf` để chọn cổng (#675). Bước chỉ của
 * SoDEX (kiểm tra builder fee, user stream SoDEX) đọc thẳng `snap.accounts`.
 */
function shardAccounts(snap: TickSnapshot, shard: number): VenueAccountRef[] {
  return [...(snap.accounts.get(shard) ?? []), ...(snap.ondoAccounts.get(shard) ?? [])];
}

/** Key đang dùng của account (đổi key thì runner bỏ nấc chờ huỷ của key cũ, DEC-310). */
function keyOf(a: VenueAccountRef): string {
  return a.venue === Venue.ondo ? a.keyId : a.apiKeyId;
}

/**
 * Người nhận của `jobs.notify` theo sàn (#679): bot SoDEX gửi `sodexAccountId` như cũ; bot Ondo gửi `ondoAccountId`, jobs
 * tìm chủ qua `ondo_accounts` (trước đây gửi id account Ondo trong `sodexAccountId` nên thông báo bị bỏ).
 */
export function notifyOwner(
  a: VenueAccountRef,
): { sodexAccountId: string } | { ondoAccountId: string } {
  return a.venue === Venue.ondo ? { ondoAccountId: a.id } : { sodexAccountId: a.id };
}

/** Cột order ID tương ứng khi ghi kết quả sàn trả về (DEC-422). */
function orderIdColumns(id: VenueId): { sodexOrderId: bigint } | { venueOrderId: string } {
  return typeof id === "bigint" ? { sodexOrderId: id } : { venueOrderId: id };
}

export class Engine {
  readonly #d: Required<
    Omit<
      EngineDeps,
      "feeRate" | "paper" | "builderId" | "monotonic" | "loopDelay" | "userStreams" | "ondo"
    >
  > & {
    feeRate: string | undefined;
    builderId: bigint | undefined;
    paper: PaperGateway | undefined;
    loopDelay: EngineDeps["loopDelay"];
    userStreams: UserStreams | undefined;
    /** Phần Ondo; null khi `ONDO_ENABLED` tắt hoặc main.ts không dựng (mọi đường Ondo dừng ở đây). */
    ondo: OndoEngineDeps | null;
  };
  /** Account Ondo đã thấy trong snapshot (id dòng `ondo_accounts`): chọn cột account của `orders` theo sàn (DEC-422). */
  readonly #ondoAccountIds = new Set<string>();
  /** Khoá shard của account Ondo đã ghim (S2, `ondoShardKey`): id Ondo → id SoDEX đã ghim. Thiếu = chính id. */
  readonly #shardKeys = new Map<string, string>();
  /**
   * Sức khoẻ REST cho bot `multi` (DEC-439 Q4, DEC-440), theo id account: lần thành công cuối, lần lỗi đầu / cuối kể từ đó
   * (`MultiVenueGateway` báo; signer / Vault `NotSentError` và `RATE_LIMITED` không bao giờ được ghi). Mốc "REST hỏng 30 s"
   * tính bằng `hedgeRestFailingSince`.
   */
  readonly #restTrack = new Map<string, HedgeRestTrack>();
  /** DEC-442: lúc thăm dò gần nhất và account đang có lần thăm dò chưa xong (theo id account). */
  readonly #probeAt = new Map<string, number>();
  readonly #probing = new Set<string>();
  /** Account Ondo vừa có bot `ondo` vừa có bot `multi` đã được cảnh báo (DMS tắt, DEC-440): cảnh báo một lần. */
  readonly #dmsMixedWarned = new Set<string>();
  /** Lúc nhận giá / sổ gần nhất theo market (giá khớp, sổ tốt nhất; SoDEX qua NATS, Ondo qua `pollOndoMarkets`). */
  readonly #priceSeenAt = new Map<string, number>();
  /** Account Ondo mà WS private đang không login, kể từ lúc engine thấy (bot `multi`, DEC-439 Q4). */
  readonly #wsDownSince = new Map<string, number>();
  /** Lệnh Ondo `unknown` đã có một lần tra không thấy sau NOT_FOUND_AFTER_MS (cần lần thứ hai mới ghi `not_placed`). */
  readonly #ondoMissSeen = new Set<string>();
  /** Bot Ondo đã được huỷ theo market trong lần Stop hiện tại (`#ondoStopSweep`); bỏ khi runner bị bỏ. */
  readonly #ondoSwept = new Set<string>();
  /** Lần quét cuối gần nhất (`#ondoFinalSweep`) của bot Ondo đang Stop; bỏ khi runner bị bỏ. */
  readonly #ondoFinalAt = new Map<string, number>();
  /** Lần kiểm tra cuối gần nhất (`#sodexStopClean`) của bot SoDEX đang Stop (DEC-435); bỏ khi runner bị bỏ. */
  readonly #sodexFinalAt = new Map<string, number>();
  /** Vị thế đọc cho nhánh native stop của #reconcileOpen, theo account, chỉ dùng trong cùng một vòng (`at` = now). */
  readonly #flatCache = new Map<
    string,
    { at: number; positions: Map<string, { size: string; entryPrice: string }> }
  >();
  /** Native stop không thấy trên SoDEX mà vị thế còn: lần đầu thấy và số lần (theo id dòng `orders`, DEC-435 S2). */
  readonly #stopMissing = new Map<string, { first: number; tries: number }>();
  /** clOrdID mà lần huỷ của DeskLabs được sàn trả `not_found` / `ended` (lệnh không còn trên sổ; DEC-435 S1). */
  readonly #cancelSaidGone = new Set<string>();
  readonly #leases = new Map<number, { lease: Lease; epoch: number }>();
  /** Gia hạn lease shard + heartbeat worker bằng timer riêng, không theo vòng `tick` (DEC-302). */
  readonly #leaseSet: LeaseSet<number>;
  readonly #clockMono: () => number;
  readonly #runners = new Map<string, Runner>();
  readonly #lastFeeCheck = new Map<string, number>();
  readonly #snapshots = new Map<string, { at: number; snap: MarketSnapshot }>();
  readonly #snapshotFed = new Map<string, number>();
  /** Lần gần nhất gửi đỉnh sổ lệnh cho bot (`BOOKS_EVERY_MS`). */
  readonly #booksFed = new Map<string, number>();
  readonly #books = new Map<string, { at: number; book: BookTop | null }>();
  /**
   * Lần đọc đang chạy của `#snapshot` / `#bookTop` theo market (#224): bước `clock` chạy song song nên nhiều bot cùng market
   * có thể cùng trượt cache; chúng chờ chung một lần đọc, số lời gọi SoDEX không tăng so với khi chạy tuần tự.
   */
  readonly #snapshotLoads = new Map<string, Promise<MarketSnapshot>>();
  readonly #bookLoads = new Map<string, Promise<BookTop | null>>();
  /** Cổng độ sâu (#590): lần đọc sổ 10 mức gần nhất theo `engine:market` (`"error"` = đọc lỗi), lần đọc được gần nhất. */
  readonly #depths = new Map<string, { at: number; read: DepthRead }>();
  readonly #depthGood = new Map<string, { at: number; book: BookTop | null }>();
  readonly #depthLoads = new Map<string, Promise<void>>();
  /** Có nguồn sổ lệnh thật (`deps.orderbook`); không có (test, công cụ) thì cổng độ sâu không chạy. */
  readonly #depthSource: boolean;
  readonly #depthScope: DepthCapScope;
  readonly #openChecks = new Map<string, number>();
  /** Lần thử lại gần nhất cho lệnh đã bỏ cuộc mà chiến lược chưa được báo kết thúc (`TickSnapshot.gaveUp`). */
  readonly #gaveUpRetryAt = new Map<string, number>();

  /** Số lệnh đã bỏ cuộc đang có nhịp thử lại trong bộ nhớ (để kiểm map không phình ra, #437). */
  get gaveUpRetryCount(): number {
    return this.#gaveUpRetryAt.size;
  }

  /**
   * Bỏ nhịp thử lại của lệnh không còn trong danh sách đã bỏ cuộc của vòng (`snap.gaveUp`): đã được báo kết thúc
   * (`done_fed_at`), đã có kết quả, bot đã dừng hẳn, hoặc shard không còn là của mình (#437).
   */
  #pruneGaveUpRetry(snap: TickSnapshot): void {
    if (this.#gaveUpRetryAt.size === 0) return;
    const live = new Set(snap.gaveUp.map((o) => o.id));
    for (const id of this.#gaveUpRetryAt.keys()) if (!live.has(id)) this.#gaveUpRetryAt.delete(id);
  }
  /** Lần cuối user stream của account có thể đã mất tin (đứt kết nối, engine vừa nạp bot). */
  readonly #streamGaps = new Map<string, number>();
  /** Account + engine vừa có khoảng trống user stream (STREAM_GAP_MS). */
  #inGap(accountId: string, engine: "spot" | "perps", now: number): boolean {
    return (
      now - (this.#streamGaps.get(`${accountId}:${engine}`) ?? Number.NEGATIVE_INFINITY) <
      STREAM_GAP_MS
    );
  }
  readonly #fillQueues = new Map<string, Promise<void>>();
  /** Lần cuối đọc trade / vị thế cho Market Making, theo `account:market` (DEC-100). */
  readonly #makerBackfill = new Map<string, number>();
  /**
   * #497: lúc bắt đầu lần đọc lịch sử khớp (#backfillMaker) gần nhất đã xong của account + market; fill SoDEX báo tới lúc
   * đó đã vào sổ cái. Market Making chỉ lấy vị thế SoDEX làm chuẩn khi mốc này sau fill gần nhất.
   */
  readonly #makerHistoryAt = new Map<string, number>();
  /** Lần cuối kiểm tra vị thế thật của account (POSITION_CHECK_MS). */
  readonly #positionCheckAt = new Map<string, number>();
  /** Độ lệch vị thế đang theo dõi, theo `bot:market`. */
  readonly #positionWatch = new Map<string, PositionWatch>();
  /** Lần cuối so lịch sử khớp cho lưới an toàn fill, theo `account:engine:market`. */
  readonly #fillBackfill = new Map<string, number>();
  /** Lệnh `unknown` SoDEX đã nhận: số lần tra, lần tra gần nhất, số lần tra thành công mà vẫn không thấy. */
  readonly #unknownChecks = new Map<string, { n: number; at: number }>();
  /** Lần đầu đối soát thấy lệnh `open` không còn trên SoDEX (thời gian chờ tính từ đây, không từ lúc gửi). */
  readonly #missingSince = new Map<string, number>();
  /** Lịch sử khớp của account trên market, đọc tối đa một lần mỗi vòng tick (`account:engine:market`). */
  #tradesCache = new Map<
    string,
    { seq: number; p: Promise<(OrderTrade & { clOrdID: string })[]> }
  >();
  /** Thứ tự đọc (lịch sử khớp, tra lệnh) trong tiến trình: biết bản lịch sử khớp đang giữ cũ hơn một lần tra hay không. */
  #readSeq = 0;
  /** Khoảng trống user stream đã được so lịch sử khớp (một lần mỗi khoảng trống), theo `account:engine:market`. */
  readonly #gapBackfilled = new Map<string, number>();
  /** Khoảng trống (theo `account:engine`, giá trị = lúc bắt đầu) đã được đọc ứng viên lưới an toàn. */
  readonly #gapCandidatesRead = new Map<string, number>();
  /** Lần cuối đọc ứng viên của lưới an toàn fill (#backfillCandidates). */
  #backfillReadAt = Number.NEGATIVE_INFINITY;
  /** Lần cuối ghi log "chờ user stream" và lúc bắt đầu chờ, theo `account:engine`. */
  readonly #streamWaitLog = new Map<string, number>();
  readonly #streamWaitSince = new Map<string, number>();
  /** Khoá theo bot: nạp runner và ghi fill khi chưa có runner không chạy chồng (sổ cái đã lưu không bị đọc cũ). */
  readonly #botLocks = new Map<string, Promise<void>>();
  /** Lệnh đang chờ huỷ lại theo bot (huỷ trước đó chưa được SoDEX xác nhận), và lần thử gần nhất. */
  readonly #pendingCancels = new Map<string, Set<string>>();
  readonly #cancelRetryAt = new Map<string, number>();
  /**
   * Lệnh SoDEX trả `OrderNotFound` khi huỷ mà không còn mới (DEC-308), theo bot: vẫn trong
   * `#pendingCancels` (để #reconcileOpen đối soát như lệnh đã gửi huỷ) nhưng không gửi huỷ lại.
   */
  readonly #cancelGone = new Map<string, Set<string>>();
  /** Lần huỷ gần nhất của lệnh trong `#cancelGone` (huỷ lại chậm mỗi OPEN_CHECK_MS tới khi có kết quả, review #216 M3). */
  readonly #goneCancelAt = new Map<string, number>();
  /** Lần quét lệnh Volume Farm mồ côi gần nhất, theo bot (DEC-317). */
  readonly #farmSweepAt = new Map<string, number>();
  /** Độ lệch vị thế đã thử nhận fill của chính bot để sửa sổ cái, theo `bot:market` (DEC-317). */
  readonly #adoptTried = new Map<string, string>();
  /** Lệnh huỷ đang chờ lệnh đặt được nhận (DEC-254): clOrdID → lúc bắt đầu chờ. */
  readonly #inflightCancels = new Map<string, number>();
  /** Lần cuối ghi số dư giả của bot paper. */
  readonly #paperSnapAt = new Map<string, number>();
  #stopped = false;
  /** Account vừa bỏ runner cuối (Stop): giữ user stream tới `until` (STREAM_HOLD_MS). */
  readonly #streamHolds = new Map<
    string,
    { account: VenueAccountRef; engines: Set<"spot" | "perps">; until: number }
  >();
  /** Account có lệnh bot thật còn mở / `unknown` theo snapshot gần nhất: giữ user stream (fill vẫn có thể tới). */
  #orderStreams = new Map<string, { account: VenueAccountRef; engines: Set<"spot" | "perps"> }>();
  /** Các lần tra lệnh trong LOOKUP_BUDGET.windowMs gần nhất (lúc tra, weight), của cả worker. */
  #lookupLog: { at: number; weight: number }[] = [];
  /** Các lần tra khẩn (lệnh đã gửi huỷ chưa được xác nhận) trong URGENT_LOOKUP_BUDGET.windowMs gần nhất. */
  #urgentLog: { at: number; weight: number }[] = [];
  /** Huỷ bị từ chối cả request liên tiếp, theo account: số lần, huỷ lại sớm nhất lúc, nấc đã warn. */
  readonly #cancelBackoff = new Map<string, { n: number; until: number; warned: number }>();
  /** Shard đang chạy các bước của một vòng (có thể kéo dài qua vòng sau khi SoDEX chậm). */
  readonly #lanes = new Map<number, Promise<void>>();
  readonly #shardLimit = new Limiter(SHARD_CONCURRENCY);
  /** Giới hạn bot cùng chạy bước `clock` của cả worker (#224); tạo trong constructor theo `clockConcurrency`. */
  readonly #clockLimit: Limiter;
  /** Lần giao tín hiệu news đang chạy theo shard (#419): vòng `tick` và chuông NATS không bao giờ giao chồng. */
  readonly #newsRuns = new Map<number, Promise<void>>();
  /** Lần đọc sổ lệnh cho tín hiệu news theo market (dùng chung lần đọc đang chạy, cũ tối đa NEWS_BOOK_MAX_AGE_MS). */
  readonly #newsBooks = new Map<string, { at: number; p: Promise<BookTop | null> }>();
  /** Market đã báo dùng MMR dự phòng cho chốt thanh lý của bot news (#458): log warn một lần mỗi market. */
  readonly #newsFallbackMmrWarned = new Set<string>();
  /** Lần chuông NATS đang chạy (một lần mỗi engine). */
  #newsBell: Promise<void> | null = null;
  /** Lần gia hạn lease do một làn shard gọi, dùng chung cho các làn khác cần cùng lúc. */
  #renewing: Promise<void> | null = null;

  constructor(deps: EngineDeps) {
    this.#depthSource = deps.orderbook !== undefined;
    this.#depthScope = deps.depthCapMarkets ?? parseDepthCapMarkets(undefined);

    this.#d = {
      now: () => Date.now(),
      leaseTtlMs: 15_000,
      shards: ENGINE_SHARDS,
      feeCheckMs: 60_000,
      orderbook: () => Promise.resolve(null),
      bids: () => Promise.resolve(null),
      symbolStatus: () => Promise.resolve(null),
      depthCapMarkets: parseDepthCapMarkets(undefined),
      tickWaitMs: Number.POSITIVE_INFINITY,
      lookupBudget: Number.POSITIVE_INFINITY,
      clockConcurrency: 1,
      newsSignalBots: false,
      health: () => undefined,
      ondoEnabled: false,
      ...deps,
      builderExempt: deps.builderExempt ?? true,
      feeRate: deps.feeRate,
      builderId: deps.builderId,
      paper: deps.paper,
      loopDelay: deps.loopDelay,
      userStreams: deps.userStreams,
      // Công tắc tắt thì bỏ luôn cổng Ondo, kể cả khi main.ts / test có truyền (DEC-421).
      ondo: deps.ondoEnabled === true && deps.ondo !== undefined ? deps.ondo : null,
    };
    this.#clockMono = deps.monotonic ?? (() => performance.now());
    this.#clockLimit = new Limiter(Math.max(1, Math.floor(this.#d.clockConcurrency)));
    this.#leaseSet = new LeaseSet<number>({
      redis: this.#d.redis,
      ttlMs: this.#d.leaseTtlMs,
      clock: this.#clockMono,
      heartbeat: { key: `engine:worker:${this.#d.workerId}`, value: () => String(this.#d.now()) },
      verify: (shard) => this.#stillOurs(shard),
      onLost: (shard, reason) => {
        this.#shardLost(shard, reason);
      },
      onReacquired: (shard) => {
        this.#d.log.warn(
          { shard, epoch: this.#leases.get(shard)?.epoch, worker: this.#d.workerId },
          "shard lease re-acquired; epoch and bots kept",
        );
      },
      onError: (error) => {
        this.#d.log.warn({ err: error }, "shard lease renew failed");
      },
    });
  }

  get ownedShards(): number[] {
    return [...this.#leases.keys()].sort((a, b) => a - b);
  }

  /** Lệnh ra limit nằm sổ (GTC / GTX, reduce-only theo ý chiến lược) tới Ondo: OndoGateway bỏ reduce-only (DEC-443). */
  #ondoRestingExit(r: Runner, o: OrderIntent): boolean {
    return (
      o.reduceOnly &&
      o.type === "limit" &&
      o.timeInForce !== "IOC" &&
      o.stop === undefined &&
      accountFor(r, o.market).venue === Venue.ondo
    );
  }

  /**
   * DEC-443: một lần đọc vị thế Ondo (account Ondo của bot, hoặc leg Ondo của bot `multi`), rồi kẹp từng lệnh ra limit nằm
   * sổ: lệnh bán cần vị thế long, lệnh mua cần vị thế short; khối lượng = min(lệnh, |vị thế thật|). Không có vị thế đúng
   * chiều, hoặc đọc lỗi → bỏ lệnh, trả mã cho `orderReject`.
   */
  async #clampOndoExits(
    r: Runner,
    places: OrderIntent[],
  ): Promise<{ places: OrderIntent[]; refused: Map<string, string> }> {
    const refused = new Map<string, string>();
    let real: Map<string, { size: string }> | null = null;
    try {
      real =
        r.gateway instanceof MultiVenueGateway
          ? await r.gateway.readVenuePositions(Venue.ondo)
          : await r.gateway.readPositions(r.account);
    } catch (error) {
      this.#d.log.warn(
        { err: error, botId: r.botId },
        "Ondo position read failed; resting exit order not sent",
      );
    }
    const out: OrderIntent[] = [];
    for (const o of places) {
      if (!this.#ondoRestingExit(r, o)) {
        out.push(o);
        continue;
      }
      if (real === null) {
        refused.set(o.clOrdID, "POSITION_READ_FAILED");
        continue;
      }
      const size = dec(real.get(o.market)?.size ?? "0");
      const room = (o.side === "sell" ? size.isPositive() : size.isNegative()) ? size.abs() : null;
      if (room === null || room.isZero()) {
        refused.set(o.clOrdID, "NO_OPEN_POSITION");
        continue;
      }
      out.push(room.lt(o.quantity) ? { ...o, quantity: room.toString() } : o);
    }
    if (refused.size > 0)
      this.#d.log.info(
        { botId: r.botId, refused: Object.fromEntries(refused) },
        "resting exit order on Ondo not sent: no open position to reduce",
      );
    return { places: out, refused };
  }

  /**
   * Pool Bot (P2 #758, DEC-447): kiểm margin trước khi gửi lệnh mở. Đọc margin khả dụng của account Ondo một lần, rồi
   * `poolMarginPlan` trên state sau bước (gồm lệnh sắp gửi). Đọc lỗi / cổng không đọc được: không gửi lệnh mở nào của
   * bước (lệnh đóng vẫn đi). Trả các lệnh bị giữ và câu Decisions (null khi không đọc được số).
   */
  async #poolMarginCheck(
    r: Runner,
    places: readonly OrderIntent[],
  ): Promise<{ refused: Set<string>; message: string | null }> {
    const opening = places.filter((o) => !o.reduceOnly).map((o) => o.clOrdID);
    const reader = this.#d.ondo?.gateway.readAvailableMargin;
    let available: string | null = null;
    if (r.account.venue === Venue.ondo && reader !== undefined) {
      try {
        available = await reader.call(this.#d.ondo?.gateway, r.account);
      } catch (error) {
        this.#d.log.warn(
          { err: error, botId: r.botId },
          "Ondo balance read failed; Pool Bot opening orders not sent",
        );
      }
    }
    if (available === null) return { refused: new Set(opening), message: null };
    const config = r.config as PoolMakerConfig;
    const plan = poolMarginPlan(config, r.state as PoolMakerState, opening, available);
    if (plan.drop.length === 0) return { refused: new Set(), message: null };
    this.#d.log.info(
      {
        botId: r.botId,
        available,
        required: plan.requiredUsd.toString(),
        dropped: plan.drop.length,
      },
      "Pool Bot orders not sent: not enough margin",
    );
    const usd = (x: Decimal) => x.toDecimalPlaces(2).toString();
    const side = Decimal.max(plan.restingUsd.buy, plan.restingUsd.sell);
    return {
      refused: new Set(plan.drop),
      message: `${String(plan.drop.length)} ${plan.drop.length === 1 ? "order was" : "orders were"} not placed: resting ${usd(side)} USD at ${String(config.leverage)}× needs ${usd(plan.requiredUsd)} USD margin, ${ONDO_NAME} shows ${usd(dec(available))} USD available.`,
    };
  }

  /** Tín hiệu REST của một leg bot `multi`: thành công xoá mốc lỗi, thất bại đặt mốc nếu chưa có. */
  #noteRest(accountId: string, outcome: "ok" | "fail"): void {
    this.#restTrack.set(
      accountId,
      noteHedgeRest(this.#restTrack.get(accountId), outcome, this.#d.now()),
    );
  }

  /**
   * DEC-442: leg của bot `multi` đang có lỗi REST thì thăm dò sàn đó mỗi `HEDGE_REST_PROBE_MS` bằng một lần đọc vị thế của
   * chính account (không chờ: một request treo không làm chậm vòng). Mỗi account tối đa một lần thăm dò đang chạy.
   */
  #probeFailingVenues(): void {
    const now = this.#d.now();
    for (const r of this.#runners.values()) {
      if (r.legAccounts === undefined || r.paper || !(r.gateway instanceof MultiVenueGateway))
        continue;
      const gateway = r.gateway;
      for (const a of Object.values(r.legAccounts)) {
        if (!hedgeRestFailing(this.#restTrack.get(a.id)) || this.#probing.has(a.id)) continue;
        if (now - (this.#probeAt.get(a.id) ?? -Infinity) < HEDGE_REST_PROBE_MS) continue;
        this.#probing.add(a.id);
        this.#probeAt.set(a.id, now);
        void gateway
          .probe(a.venue)
          .catch(() => undefined)
          .finally(() => this.#probing.delete(a.id));
      }
    }
  }

  /** DEC-444: lần REST thành công cuối và còn lỗi chưa xoá của account (điều kiện chạy tiếp sau khi chờ sàn). */
  #restOk(accountId: string): { restOkAt: number | null; restFailing: boolean } {
    const t = this.#restTrack.get(accountId);
    return { restOkAt: t?.okAt ?? null, restFailing: hedgeRestFailing(t) };
  }

  #restFailingSince(accountId: string): number | null {
    const t = this.#restTrack.get(accountId);
    return t === undefined ? null : hedgeRestFailingSince(t);
  }

  /** Ghi lúc nhận giá / sổ của market (chỉ tiến, không lùi). */
  #notePrice(market: string, at: number): void {
    if (at > (this.#priceSeenAt.get(market) ?? -Infinity)) this.#priceSeenAt.set(market, at);
  }

  /**
   * WS private Ondo của account mất login từ lúc nào (null = đang login). Không có stream Ondo (test) thì coi như luôn login,
   * như `#streamReady`.
   */
  #wsDown(accountId: string, now: number): number | null {
    const streams = this.#d.ondo?.streams;
    if (streams === undefined || streams.ready(accountId, "perps")) {
      this.#wsDownSince.delete(accountId);
      return null;
    }
    const since = this.#wsDownSince.get(accountId);
    if (since !== undefined) return since;
    this.#wsDownSince.set(accountId, now);
    return now;
  }

  /** `ctx.venueHealth` của bot `multi` (H6c): REST, giá và (Ondo) WS private của từng leg. */
  #venueHealthOf(r: Runner, now: number): NonNullable<StepContext["venueHealth"]> | undefined {
    const legs = Object.entries(r.legAccounts ?? {});
    const sodex = legs.find(([, a]) => a.venue === Venue.sodex);
    const ondo = legs.find(([, a]) => a.venue === Venue.ondo);
    if (sodex === undefined || ondo === undefined) return undefined;
    const [sodexMarket, sodexAccount] = sodex;
    const [ondoMarket, ondoAccount] = ondo;
    return {
      health: {
        sodex: {
          restFailingSince: this.#restFailingSince(sodexAccount.id),
          priceAt: this.#priceSeenAt.get(sodexMarket) ?? null,
          ...this.#restOk(sodexAccount.id),
        },
        ondo: {
          restFailingSince: this.#restFailingSince(ondoAccount.id),
          priceAt: this.#priceSeenAt.get(ondoMarket) ?? null,
          wsDownSince: this.#wsDown(ondoAccount.id, now),
          ...this.#restOk(ondoAccount.id),
        },
      },
      watchSince: r.watchSince ?? now,
    };
  }

  /** Shard của account (SoDEX hoặc Ondo), theo khoá shard S2 của account Ondo đã ghim (`ondoShardKey`). */
  #shardOf(accountId: string): number {
    return shardOf(this.#shardKeys.get(accountId) ?? accountId, this.#d.shards);
  }

  epochOf(shard: number): number | undefined {
    return this.#leases.get(shard)?.epoch;
  }

  /** Fencing hiện tại của shard giữ account (signer Ondo ký kèm, #675); không giữ shard đó thì `undefined`. */
  fenceOfAccount(accountId: string): Fence | undefined {
    const shard = this.#shardOf(accountId);
    const epoch = this.#leases.get(shard)?.epoch;
    return epoch === undefined ? undefined : { shard, epoch };
  }

  /**
   * Một vòng: nhận / trả shard, xử lý lệnh bot, đối soát, kiểm tra phí. Lease được gia hạn bằng timer riêng
   * (`LeaseSet`), nên một vòng chậm không làm mất shard; trước mỗi bước của shard kiểm tra lease còn hiệu lực.
   */
  async tick(): Promise<void> {
    if (this.#stopped) return;
    // Lịch sử khớp đọc trong vòng trước đã cũ.
    this.#tradesCache.clear();
    for (const [id, h] of this.#streamHolds)
      if (h.until <= this.#d.now()) this.#streamHolds.delete(id);
    const started = this.#clockMono();
    await this.#manageShards();
    const managed = this.#clockMono();
    let snap: TickSnapshot;
    try {
      snap = await this.#tickSnapshot();
    } catch (error) {
      // Đọc DB đầu vòng lỗi: bỏ phần việc của shard ở vòng này nhưng vẫn trả về bình thường, để vòng ngoài (main.ts)
      // vẫn đồng bộ user stream; vòng sau đọc lại.
      this.#d.log.error({ err: error }, "tick snapshot failed; skipping shard work this tick");
      this.#logSlowTick(started, {
        manageShards: managed - started,
        snapshot: this.#clockMono() - managed,
      });
      return;
    }
    const phases: Record<string, number> = {
      manageShards: managed - started,
      snapshot: this.#clockMono() - managed,
    };
    this.#pruneGaveUpRetry(snap);
    this.#probeFailingVenues();
    // Dữ liệu tín hiệu news đọc một lần mỗi vòng, lúc shard đầu tiên cần (sau `syncBots`, nên có cả bot vừa nạp).
    let news: Promise<NewsSnapshot | null> | null = null;
    const steps: Record<ShardPhase, (shard: number) => Promise<void>> = {
      newsSignals: async (n) => {
        if (!this.#hasNewsRunners(n)) return;
        // Mọi account của các shard đang giữ (không chỉ account có runner lúc này: runner của shard khác có thể vừa nạp).
        news ??= this.#newsSnapshot([...snap.accounts.values()].flat().map((a) => a.id));
        const ns = await news;
        if (ns !== null) await this.#newsShard(n, ns);
      },
      // Mở user stream ngay sau khi nạp bot, trong cùng bước (DEC-303).
      syncBots: async (n) => {
        await this.#syncBots(n, snap);
        this.#openStreams(n);
      },
      reconcile: (n) => this.#reconcile(n, snap),
      reconcileOpen: (n) => this.#reconcileOpen(n, snap),
      retryCancels: (n) => this.#retryCancels(n),
      reconcileMaker: (n) => this.#reconcileMaker(n),
      backfillFills: (n) => this.#backfillFills(n, snap),
      checkPositions: (n) => this.#checkPositions(n),
      checkFees: (n) => this.#checkFees(n, snap.accounts.get(n) ?? []),
      clock: (n) => this.#clock(n),
    };
    // Mỗi shard một làn: các shard chạy song song (tối đa SHARD_CONCURRENCY), trong một shard các bước vẫn tuần tự. Vòng
    // chờ tối đa `tickWaitMs`; shard còn chạy (SoDEX chậm) chạy tiếp ngoài vòng và vòng sau bỏ qua nó tới khi xong, nên một
    // account chờ SoDEX không làm chậm bước / đồng hồ của account ở shard khác (DEC-308).
    const counts = { skipped: 0, busy: 0 };
    const lanes: Promise<void>[] = [];
    let waiting = true;
    snap.lookups = this.#planLookups(
      snap,
      this.ownedShards.filter((x) => !this.#lanes.has(x)),
      this.#d.now(),
    );
    for (const shard of this.ownedShards) {
      // Shard không có account nào, không có runner nào và không có bot Ondo mồ côi cần pause: không có việc gì (không truy
      // vấn, không gọi SoDEX). Bot Ondo mà account đã xoá key không nằm trong `shardAccounts` (chỉ account `active`), nên
      // phải tính riêng, nếu không bot đứng mãi ở `running` / `starting` khi shard đó không còn account nào khác.
      const accounts = shardAccounts(snap, shard);
      const orphans =
        (snap.ondoOrphans.get(shard)?.length ?? 0) + (snap.multiUnpinned.get(shard)?.length ?? 0);
      if (accounts.length === 0 && orphans === 0 && !this.#hasRunners(shard)) continue;
      if (this.#lanes.has(shard)) {
        counts.busy += 1;
        continue;
      }
      const lane = this.#shardLimit
        .run(() => this.#runShard(shard, steps))
        .then((done) => {
          if (waiting) {
            counts.skipped += done.skipped;
            for (const [k, v] of Object.entries(done.phases)) phases[k] = (phases[k] ?? 0) + v;
          }
        })
        .catch((error: unknown) => {
          this.#d.log.error({ err: error, shard }, "shard loop failed");
        })
        .finally(() => {
          this.#lanes.delete(shard);
        });
      this.#lanes.set(shard, lane);
      lanes.push(lane);
    }
    await settleWithin(lanes, this.#d.tickWaitMs);
    waiting = false;
    const running = lanes.length === 0 ? [] : this.ownedShards.filter((x) => this.#lanes.has(x));
    if (running.length > 0)
      this.#d.log.warn(
        { shards: running, waitMs: this.#d.tickWaitMs },
        "shards still waiting on SoDEX after the tick; other shards go on",
      );
    this.#logSlowTick(started, phases, counts.skipped, counts.busy);
  }

  /** Các bước của một shard trong một vòng, tuần tự. Shard chậm (> TTL/2) ghi `shard slow` kèm thời gian từng bước. */
  async #runShard(
    shard: number,
    steps: Record<ShardPhase, (shard: number) => Promise<void>>,
  ): Promise<{ skipped: number; phases: Record<string, number> }> {
    const phases: Record<string, number> = {};
    const started = this.#clockMono();
    let skipped = 0;
    // Epoch lúc làn bắt đầu: lease mất rồi nhận lại (epoch mới) trong lúc làn chạy dở thì làn cũ dừng, không chạy tiếp bằng
    // lease mới trên snapshot cũ (review #216 M1).
    const laneEpoch = this.#leases.get(shard)?.epoch;
    const current = () => laneEpoch !== undefined && this.#leases.get(shard)?.epoch === laneEpoch;
    try {
      for (const phase of SHARD_PHASES) {
        // Engine đang dừng (review #216 M2) hoặc lease đã đổi: không bước nào nữa, kể cả làn đang xếp hàng.
        if (this.#stopped || !current()) break;
        if (!(await this.#leaseConfirmed(shard))) {
          skipped += 1;
          break;
        }
        const at = this.#clockMono();
        await steps[phase](shard);
        phases[phase] = (phases[phase] ?? 0) + this.#clockMono() - at;
      }
    } catch (error) {
      if (error instanceof LeaseExpiredError)
        this.#d.log.warn({ shard }, "shard skipped this tick: lease not confirmed");
      else if (error instanceof FencedError) {
        // Chỉ bỏ shard khi lease đang giữ vẫn là lease của làn này: lease mới (epoch khác) nhận trong lúc làn chạy không bị
        // bỏ vì lỗi fencing của lease cũ.
        if (current()) {
          this.#d.log.warn({ shard, reason: "fenced", worker: this.#d.workerId }, "shard lost");
          this.#d.health("shard_lost");
          this.#dropShard(shard);
        } else
          this.#d.log.warn({ shard, epoch: laneEpoch }, "old shard lane fenced; lease changed");
      } else this.#d.log.error({ err: error, shard }, "shard loop failed");
    }
    const ms = this.#clockMono() - started;
    if (ms > this.#d.leaseTtlMs / 2)
      this.#d.log.warn(
        {
          shard,
          ms: Math.round(ms),
          phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, Math.round(v)])),
        },
        "shard slow",
      );
    return { skipped, phases };
  }

  /**
   * Log `tick slow` khi một vòng lâu hơn TTL/2, kèm thời gian từng bước (tổng các shard xong trong vòng). `busy` = shard
   * bỏ qua vì lượt trước của nó còn chạy.
   */
  #logSlowTick(started: number, phases: Record<string, number>, skipped = 0, busy = 0): void {
    const ms = this.#clockMono() - started;
    if (ms > this.#d.leaseTtlMs / 2)
      this.#d.log.warn(
        {
          ms: Math.round(ms),
          shards: this.#leases.size,
          skipped,
          busy,
          phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, Math.round(v)])),
          loopDelay: this.#d.loopDelay?.(),
        },
        "tick slow",
      );
    if (ms > this.#d.leaseTtlMs / 2) this.#d.health("tick_slow");
  }

  /** Lease của shard còn hiệu lực; hết thì gia hạn ngay một lần rồi xem lại. */
  async #leaseConfirmed(shard: number): Promise<boolean> {
    // Engine đang dừng: không bước nào gửi gì nữa (review #216 M2).
    if (this.#stopped) return false;
    if (this.#leaseSet.valid(shard)) return true;
    if (!this.#leaseSet.has(shard)) return false;
    // Không chờ khi đã có lần gia hạn đang chạy hoặc vừa lỗi (Redis đang sự cố): mỗi bước của shard không treo tới hạn chờ.
    // Các shard chạy song song (DEC-308): mọi làn đang cần gia hạn chờ chung MỘT lần gọi, không phải
    // làn thứ hai thấy "đang gia hạn" rồi bỏ lượt.
    this.#renewing ??= this.#leaseSet.renewIfIdle().finally(() => {
      this.#renewing = null;
    });
    await this.#renewing;
    return this.#leaseSet.valid(shard);
  }

  /**
   * Hoàn tác một bước chiến lược chưa có tác dụng phụ nào (đầu `#execute`): chỉ đưa state về như trước (bộ nhớ + DB).
   * Không đụng dòng lệnh hay danh sách chờ huỷ: dòng `unknown` cùng clOrdID (nếu có) thuộc một lần gửi trước, có thể
   * đang sống trên SoDEX (quy tắc 1.7).
   */
  async #restoreState(r: Runner, rollback: unknown): Promise<void> {
    r.state = rollback;
    await this.#fenced(r, (tx) =>
      tx
        .update(botRuntime)
        .set({ state: r.state, updatedAt: new Date() })
        .where(eq(botRuntime.botId, r.botId)),
    );
  }

  /**
   * Gia hạn lease thất bại nhưng `SET NX` lại được: chỉ giữ epoch và runner khi DB cho thấy shard vẫn của mình với đúng
   * epoch đang giữ (không ai nhận shard trong lúc lease hết hạn).
   */
  async #stillOurs(shard: number): Promise<boolean> {
    const held = this.#leases.get(shard);
    if (held === undefined) return false;
    const rows = await this.#d.db
      .update(shardEpochs)
      .set({ acquiredAt: new Date(this.#d.now()) })
      .where(
        and(
          eq(shardEpochs.shard, shard),
          eq(shardEpochs.owner, this.#d.workerId),
          eq(shardEpochs.epoch, held.epoch),
        ),
      )
      .returning({ epoch: shardEpochs.epoch });
    return rows.length === 1;
  }

  #shardLost(shard: number, reason: LeaseLoss): void {
    this.#d.log.warn(
      { shard, reason, epoch: this.#leases.get(shard)?.epoch, worker: this.#d.workerId },
      "shard lost",
    );
    this.#d.health("shard_lost");
    this.#dropShard(shard);
  }

  // ---------- news_signal: đường tín hiệu (#419 engine A, DEC-360) ----------

  /**
   * Shard có runner bot `news_signal` thật. Không xét công tắc: lệnh của người dùng (Close now, Edit TP/SL) vẫn chạy ở chế
   * độ quản lý khi công tắc tắt (#419 B2); tín hiệu thì chỉ đọc khi công tắc bật (`#newsSnapshot`).
   */
  #hasNewsRunners(shard: number): boolean {
    for (const r of this.#runners.values())
      if (r.shard === shard && r.strategy === Strategy.newsSignal && !r.paper) return true;
    return false;
  }

  /**
   * Một lần đọc cho mọi shard: tín hiệu còn hạn, delivery đã có của các tín hiệu đó, lệnh news đang mở (account × market →
   * bot) và market của các bot thật khác (live / paused) theo account, để tính `accountMarketBusy` (PM chốt engine A điểm 1).
   * Không có tín hiệu thì không đọc gì thêm.
   */
  async #newsSnapshot(accounts: readonly string[]): Promise<NewsSnapshot | null> {
    const db = this.#d.db;
    const at = this.#d.now();
    const accountIds = [...new Set(accounts)];
    if (accountIds.length === 0) return null;
    // Tín hiệu chỉ đọc khi công tắc bật (tắt = không mở lệnh mới); lệnh của người dùng thì luôn đọc (#419 B2).
    const signals = this.#d.newsSignalBots ? await unexpiredNewsSignals(db, new Date(at)) : [];
    const commands = (
      await db
        .select({ command: newsSignalCommands, trade: newsSignalTrades })
        .from(newsSignalCommands)
        .innerJoin(newsSignalTrades, eq(newsSignalTrades.id, newsSignalCommands.tradeId))
        .where(
          and(
            eq(newsSignalCommands.status, "queued"),
            inArray(newsSignalTrades.sodexAccountId, accountIds),
          ),
        )
        .orderBy(asc(newsSignalCommands.createdAt), asc(newsSignalCommands.seq))
    ).map(({ command: c, trade: t }) => ({
      botId: t.botId,
      command: {
        id: c.id,
        signalId: t.signalId,
        kind: c.kind === "close" ? ("close" as const) : ("edit_tpsl" as const),
        seq: c.seq,
        tp: c.tp === null ? null : dec(c.tp).toString(),
        sl: c.sl === null ? null : dec(c.sl).toString(),
      },
    }));
    if (signals.length === 0 && commands.length === 0) return null;
    if (signals.length === 0)
      return {
        at,
        accounts: new Set(accountIds),
        signals,
        commands,
        delivered: new Set(),
        openTrades: new Map(),
        otherMarkets: new Map(),
      };
    const [delivered, open, others] = await Promise.all([
      db
        .select({ signalId: newsSignalDeliveries.signalId, botId: newsSignalDeliveries.botId })
        .from(newsSignalDeliveries)
        .where(
          inArray(
            newsSignalDeliveries.signalId,
            signals.map((x) => x.id),
          ),
        ),
      db
        .select({
          botId: newsSignalTrades.botId,
          accountId: newsSignalTrades.sodexAccountId,
          market: newsSignalTrades.market,
        })
        .from(newsSignalTrades)
        .where(
          and(
            inArray(newsSignalTrades.sodexAccountId, accountIds),
            inArray(newsSignalTrades.status, ["open", "closing"]),
          ),
        ),
      db
        .select({
          accountId: bots.sodexAccountId,
          strategy: bots.strategy,
          market: bots.market,
          engine: bots.engine,
          config: botVersions.config,
        })
        .from(bots)
        .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
        .where(
          and(
            inArray(bots.sodexAccountId, accountIds),
            eq(bots.mode, "live"),
            ne(bots.strategy, Strategy.newsSignal),
            inArray(bots.state, [...ENGINE_ACTIVE_STATES, BotState.paused]),
          ),
        ),
    ]);
    const otherMarkets = new Map<string, Set<string>>();
    for (const b of others) {
      // `inArray(bots.sodexAccountId, …)` chỉ khớp bot SoDEX; bot `ondo` (cột null) không bao giờ có ở đây (DEC-422).
      if (b.accountId === null) continue;
      for (const m of this.#perpMarketsOf(b.strategy, b.market, b.engine, b.config)) {
        const set = otherMarkets.get(b.accountId) ?? new Set<string>();
        set.add(m);
        otherMarkets.set(b.accountId, set);
      }
    }
    return {
      at,
      accounts: new Set(accountIds),
      signals,
      commands,
      delivered: new Set(delivered.map((x) => `${x.signalId}:${x.botId}`)),
      openTrades: new Map(open.map((x) => [`${x.accountId}:${x.market}`, x.botId])),
      otherMarkets,
    };
  }

  /** Chuông NATS `sr.signal.new` (scheduler vừa ghi tín hiệu): giao ngay, không chờ vòng `tick` sau. */
  async onNewsSignalBell(): Promise<void> {
    if (!this.#d.newsSignalBots || this.#stopped) return;
    if (this.#newsBell !== null) return this.#newsBell;
    const run = (async () => {
      const shards = this.ownedShards.filter((n) => this.#hasNewsRunners(n));
      if (shards.length === 0) return;
      const ns = await this.#newsSnapshot(
        [...this.#runners.values()]
          .filter((r) => r.strategy === Strategy.newsSignal && shards.includes(r.shard))
          .map((r) => r.account.id),
      );
      if (ns === null) return;
      await Promise.all(
        shards.map(async (n) => {
          if (!(await this.#leaseConfirmed(n))) return;
          try {
            await this.#newsShard(n, ns);
          } catch (error) {
            if (error instanceof FencedError) {
              this.#d.log.warn(
                { shard: n, reason: "fenced", worker: this.#d.workerId },
                "shard lost",
              );
              this.#d.health("shard_lost");
              this.#dropShard(n);
            } else
              this.#d.log.warn({ err: error, shard: n }, "news signal bell failed for a shard");
          }
        }),
      );
    })();
    this.#newsBell = run;
    try {
      await run;
    } finally {
      this.#newsBell = null;
    }
  }

  /** Giao tín hiệu cho các bot news của shard, theo account (tuần tự trong account); không chạy chồng lần giao khác. */
  async #newsShard(shard: number, ns: NewsSnapshot): Promise<void> {
    const prev = this.#newsRuns.get(shard) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.#newsShardRun(shard, ns));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#newsRuns.set(shard, tail);
    try {
      await run;
    } finally {
      if (this.#newsRuns.get(shard) === tail) this.#newsRuns.delete(shard);
    }
  }

  async #newsShardRun(shard: number, ns: NewsSnapshot): Promise<void> {
    const runners = [...this.#runners.values()].filter(
      (r) => r.shard === shard && r.strategy === Strategy.newsSignal && !r.paper,
    );
    const groups = new Map<string, Runner[]>();
    for (const r of runners) pushTo(groups, r.account.id, r);
    let fenced = false;
    await eachLimited([...groups.values()], Number.POSITIVE_INFINITY, async (list) => {
      for (const r of list) {
        // Lệnh của người dùng trước tín hiệu (Close now không chờ tín hiệu). Không giữ khoá trong lúc chờ SoDEX ack: chỉ
        // ghi `applying` cùng state rồi đi tiếp; kết quả tới qua ack / fill / kết thúc lệnh.
        for (const c of ns.commands) {
          if (c.botId !== r.botId) continue;
          if (fenced || this.#runners.get(r.botId) !== r) return;
          await this.#clockLimit.run(async () => {
            if (fenced) return;
            try {
              await this.#feed(r, { type: "newsCommand", at: this.#d.now(), command: c.command });
            } catch (error) {
              if (error instanceof FencedError) {
                fenced = true;
                throw error;
              }
              this.#d.log.warn(
                { err: error, botId: r.botId, commandId: c.command.id },
                "news command failed for one bot; retrying next tick",
              );
            }
          });
        }
        for (const sig of ns.signals) {
          if (fenced || this.#runners.get(r.botId) !== r) return;
          await this.#clockLimit.run(async () => {
            if (fenced) return;
            // Lỗi của một bot chỉ bỏ tín hiệu đó của bot đó (vòng sau thử lại nếu còn hạn); fencing bỏ shard.
            try {
              await this.#deliverNews(r, sig, ns);
            } catch (error) {
              if (error instanceof FencedError) {
                fenced = true;
                throw error;
              }
              this.#d.log.warn(
                { err: error, botId: r.botId, signalId: sig.id },
                "news signal delivery failed for one bot; retrying next tick",
              );
            }
          });
        }
      }
    });
  }

  /**
   * Một tín hiệu cho một bot. Đã giao (delivery trong DB, hoặc state của chiến lược đã thấy) thì thôi. Bot không `running`
   * → `BOT_PAUSED`, chiến lược không được hỏi. Còn lại: nạp rules của market, đọc sổ lệnh mới nhất, tính
   * `accountMarketBusy`; bước chiến lược sẽ đặt lệnh vào thì SoDEX phải xác nhận 1× isolated cho market đó trước
   * (`LEVERAGE_NOT_SET` nếu không), rồi mới đưa tín hiệu cho chiến lược qua `#feed`.
   */
  async #deliverNews(r: Runner, sig: NewsSignalRow, ns: NewsSnapshot): Promise<void> {
    // Account chưa có trong lần đọc (lệnh mở / bot khác chưa biết): không đoán là rảnh, chờ lần giao sau.
    if (!ns.accounts.has(r.account.id)) return;
    if (ns.delivered.has(`${sig.id}:${r.botId}`)) return;
    const st = r.state as Partial<NewsSignalState>;
    if (st.seen?.[sig.id] !== undefined || st.trades?.[sig.id] !== undefined) return;
    const at = this.#d.now();
    // Chủ bot mất quyền Signal Research (hoặc bot không còn thu hẹp version): chỉ quản lý lệnh đang mở (PM chốt engine B
    // điểm 3).
    if (!r.newsEntries) {
      await this.#newsDrop(r, sig.id, SignalReason.accessOff);
      return;
    }
    if ((await this.#currentState(r.botId)) !== BotState.running) {
      await this.#newsDrop(r, sig.id, SignalReason.botPaused);
      return;
    }
    if (r.ctx.rules[sig.market] === undefined) {
      const rules = await this.#d.rules(sig.market);
      if (rules !== undefined) r.ctx.rules[sig.market] = rules;
    }
    // SoDEX không trả bậc ký quỹ của market: chốt thanh lý (#458) dùng MMR dự phòng; báo một lần cho mỗi market.
    if (
      newsLeverageOf(r.config) > 1 &&
      (r.ctx.rules[sig.market]?.marginTiers ?? []).length === 0 &&
      !this.#newsFallbackMmrWarned.has(sig.market)
    ) {
      this.#newsFallbackMmrWarned.add(sig.market);
      this.#d.log.warn(
        { market: sig.market, mmr: NEWS_SIGNAL_FALLBACK_MMR },
        "news_signal liquidation check uses the fallback maintenance margin rate",
      );
    }
    // Phí taker theo market của tín hiệu (kiểm tra chi phí của chiến lược), như lúc nạp bot theo `bots.market`.
    if (this.#d.feeRate === undefined)
      r.ctx.takerFeeRate = botTakerFeeRate(
        r.strategy,
        r.config,
        r.ctx.rules[sig.market],
        r.account.venue === Venue.sodex &&
          this.#d.builderId !== undefined &&
          isBuilderAccount(r.account.sodexAccountId, this.#d.builderId, this.#d.builderExempt),
        r.builderRate,
      );
    const busy = ns.openTrades.get(`${r.account.id}:${sig.market}`);
    const event: StrategyEvent = {
      type: "newsSignal",
      at,
      signal: newsSignalInput(sig),
      book: await this.#newsBook(sig.market, at),
      accountMarketBusy:
        (busy !== undefined && busy !== r.botId) ||
        (ns.otherMarkets.get(r.account.id)?.has(sig.market) ?? false),
    };
    // Bước thử (thuần) để biết chiến lược có mở lệnh không: chỉ đặt đòn bẩy cho market sẽ thật sự giao dịch.
    const entry = r.module
      .step(r.config, r.state, event, r.ctx)
      .actions.find((a) => a.type === "place" && !a.order.reduceOnly);
    if (entry?.type === "place") {
      // Market có đòn bẩy tối đa thấp hơn mức của bot (#458): không gọi SoDEX, bỏ tín hiệu như khi SoDEX từ chối.
      const maxLeverage = r.ctx.rules[entry.order.market]?.maxLeverage;
      if (maxLeverage !== undefined && newsLeverageOf(r.config) > maxLeverage) {
        await this.#newsDrop(r, sig.id, SignalReason.leverageNotSet, {
          maxLeverage: String(maxLeverage),
        });
        return;
      }
      const lev = await this.#ensureNewsLeverage(r, entry.order.market, at);
      if (lev !== "ok") {
        await this.#newsDrop(r, sig.id, SignalReason.leverageNotSet, { leverage: lev });
        return;
      }
    }
    await this.#feed(r, event);
    // Bot cùng account giao sau trong lần này thấy market đã bận.
    const t = (r.state as Partial<NewsSignalState>).trades?.[sig.id];
    if (t !== undefined && t.status !== "closed")
      ns.openTrades.set(`${r.account.id}:${t.market}`, r.botId);
    ns.delivered.add(`${sig.id}:${r.botId}`);
  }

  /** Ghi delivery `dropped` khi chiến lược không được hỏi (bot không running, đòn bẩy chưa xác nhận…). */
  async #newsDrop(
    r: Runner,
    signalId: string,
    reason: string,
    detail?: Record<string, string>,
  ): Promise<void> {
    await this.#fenced(r, (tx) =>
      insertNewsSignalDelivery(tx, {
        signalId,
        botId: r.botId,
        outcome: "dropped",
        reason,
        detail: detail ?? null,
        epoch: r.epoch,
      }),
    );
  }

  /**
   * Ghi phần news của một bước, trong transaction ghi state: mỗi `signalOutcome` → delivery (PK tín hiệu × bot, ON CONFLICT
   * DO NOTHING); mọi lệnh news đổi so với state trước → upsert `news_signal_trades` theo (bot, tín hiệu). Delivery của chính
   * tín hiệu đang giao đã có → `NewsWriteConflict("delivered")`; account × market đã có lệnh news đang mở (partial unique) →
   * `NewsWriteConflict("market")`. Cả hai làm transaction hoàn tác, nên không có lệnh nào được gửi.
   */
  async #persistNews(
    tx: Db,
    r: Runner,
    prev: unknown,
    next: unknown,
    actions: readonly StrategyAction[],
    event: StrategyEvent,
  ): Promise<void> {
    for (const a of actions) {
      if (a.type !== "signalOutcome") continue;
      const fresh = await insertNewsSignalDelivery(tx, {
        signalId: a.signalId,
        botId: r.botId,
        outcome: a.outcome,
        reason: a.outcome === "dropped" ? (a.reason ?? "DROPPED") : null,
        detail: a.detail ?? null,
        epoch: r.epoch,
      });
      if (!fresh && event.type === "newsSignal" && a.signalId === event.signal.id)
        throw new NewsWriteConflict("delivered");
    }
    // Lệnh của người dùng (#419 B2): `queued → applying` nguyên tử với state của bước này; lệnh không còn `queued` (đã
    // chạy ở lần giao khác) thì hoàn tác, không hành động nào. Kết quả `applied` / `rejected` lấy từ `commandResult`, ở
    // bước này hoặc bước sau (ack / fill / kết thúc lệnh của chân Edit / lệnh đóng).
    if (event.type === "newsCommand") {
      const taken = await tx
        .update(newsSignalCommands)
        .set({ status: "applying", updatedAt: new Date() })
        .where(
          and(eq(newsSignalCommands.id, event.command.id), eq(newsSignalCommands.status, "queued")),
        )
        .returning({ id: newsSignalCommands.id });
      if (taken.length === 0) throw new NewsWriteConflict("command");
    }
    for (const a of actions) {
      if (a.type !== "commandResult") continue;
      await tx
        .update(newsSignalCommands)
        .set({
          status: a.status,
          result: a.code === undefined ? null : { code: a.code },
          updatedAt: new Date(),
        })
        // `unknown` (đối soát đã bỏ cuộc) giữ nguyên: Needs attention, người kiểm tra trên SoDEX quyết định.
        .where(
          and(eq(newsSignalCommands.id, a.commandId), eq(newsSignalCommands.status, "applying")),
        );
    }
    if (prev === next) return;
    const before = new Map(newsTrades(prev as NewsSignalState).map((t) => [t.signalId, t]));
    const after = newsTrades(next as NewsSignalState);
    // Phòng thủ: lệnh chưa đóng mà biến khỏi state (chiến lược chỉ bỏ lệnh đã đóng quá `closedKeepMs`) thì dòng DB không
    // được giữ chỗ account × market mãi: đóng dòng, lý do để trống (không đoán).
    const gone = [...before.values()].filter(
      (t) => t.status !== "closed" && !after.some((x) => x.signalId === t.signalId),
    );
    for (const t of gone)
      await tx
        .update(newsSignalTrades)
        .set({ status: "closed", closedAt: new Date(event.at), updatedAt: new Date() })
        .where(
          and(
            eq(newsSignalTrades.botId, r.botId),
            eq(newsSignalTrades.signalId, t.signalId),
            ne(newsSignalTrades.status, "closed"),
          ),
        );
    for (const t of after) {
      if (before.get(t.signalId) === t) continue;
      // Đòn bẩy đã được SoDEX xác nhận cho market này (khoá `market:L:isolated`, đặt trước lệnh vào): lưu theo lệnh lúc tạo
      // dòng (#458), lần cập nhật sau không đổi. Mức của chính lệnh (lưu lúc vào, #469); state cũ không có thì mức của version.
      const leverage = t.leverage ?? newsLeverageOf(r.config);
      const row = newsTradeRow(
        r.botId,
        r.account.id,
        t,
        event.at,
        r.leverageDone.has(newsLeverageKey(t.market, leverage)) ? leverage : null,
      );
      try {
        await tx
          .insert(newsSignalTrades)
          .values(row)
          .onConflictDoUpdate({
            target: [newsSignalTrades.botId, newsSignalTrades.signalId],
            set: {
              status: row.status,
              qty: row.qty,
              entryAvgPrice: row.entryAvgPrice,
              tpPrice: row.tpPrice,
              slPrice: row.slPrice,
              tpslSeq: row.tpslSeq,
              // Lần đầu Stop-Keep tắt max hold thì ghi giờ; đã có thì giữ.
              maxHoldOffAt: sql`coalesce(${newsSignalTrades.maxHoldOffAt}, excluded.max_hold_off_at)`,
              closedAt: row.closedAt,
              closeReason: row.closeReason,
              updatedAt: new Date(),
            },
          });
      } catch (error) {
        if (isUniqueViolation(error, NEWS_ACCOUNT_MARKET_UNIQUE))
          throw new NewsWriteConflict("market");
        throw error;
      }
    }
  }

  /**
   * Đỉnh sổ lệnh Perps mới nhất của market cho tín hiệu news: giá WS (`md.<market>.book`) nếu cũ không quá
   * NEWS_BOOK_MAX_AGE_MS, không thì đọc REST (dùng chung lần đọc đang chạy). Đọc lỗi → null (`NO_BOOK_DATA`).
   */
  async #newsBook(market: string, at: number): Promise<{ bid: string; ask: string } | null> {
    const live = this.#farmBooks.get(market);
    if (live !== undefined && at - live.at <= NEWS_BOOK_MAX_AGE_MS)
      return { bid: live.bid, ask: live.ask };
    const hit = this.#newsBooks.get(market);
    if (hit !== undefined && at - hit.at <= NEWS_BOOK_MAX_AGE_MS) {
      const b = await hit.p;
      return b === null ? null : { bid: b.bid, ask: b.ask };
    }
    const p = this.#d.orderbook(market, "perps").catch(() => null);
    this.#newsBooks.set(market, { at, p });
    const b = await p;
    if (b === null && this.#newsBooks.get(market)?.p === p) this.#newsBooks.delete(market);
    return b === null ? null : { bid: b.bid, ask: b.ask };
  }

  /**
   * 1× isolated cho `market` trên account của bot news (DEC-360 mục 6). Đã xác nhận cho runner này thì không gửi gì. Cùng
   * cách đọc trước / không retry mù như mọi bot (`#ensureLeverageOne`, DEC-58: vị thế sẵn có với thiết lập khác → không đổi).
   */
  async #ensureNewsLeverage(
    r: Runner,
    market: string,
    at: number,
  ): Promise<"ok" | "rejected" | "unknown" | "not_sent"> {
    const leverage = newsLeverageOf(r.config);
    const key = newsLeverageKey(market, leverage);
    if (r.leverageDone.has(key)) return "ok";
    const read = { matched: false };
    const res = await this.#ensureLeverageOne(
      r,
      { market, leverage, marginMode: NEWS_MARGIN_MODE },
      at,
      read,
    );
    if (res !== "ok") return res;
    r.leverageDone.add(key);
    if (!(read.matched && r.leverageKnown.has(key)))
      await this.#event(
        r,
        "decision",
        "Leverage set",
        leverageWhy(
          r.paper,
          `${String(leverage)}× ${NEWS_MARGIN_MODE} on ${market}`,
          exchangeName(r.account),
        ),
        at,
      );
    await this.#saveLeverageDone(r, r.versionId, r.leverageDone);
    return "ok";
  }

  /**
   * Nhịp đồng hồ cho chiến lược chạy theo thời gian (DEC-61): mỗi vòng engine gửi `timer`; chiến lược tự kiểm
   * tra đã tới hạn chưa (lịch Recurring Buy, lát TWAP, lịch / ngưỡng Rebalancing, refresh Volume Maker).
   */
  async #clock(shard: number): Promise<void> {
    const at = this.#d.now();
    const paper = this.#d.paper;
    const runners = [...this.#runners.values()].filter(
      (x) => x.shard === shard && ((paper !== undefined && x.paper) || CLOCKED.has(x.strategy)),
    );
    // Song song theo account, tuần tự trong account (#224): việc của một bot thật có thể gửi lệnh, nonce ký theo địa chỉ ví
    // của account nên các bot cùng account giữ đúng thứ tự cũ. Bot paper không ký gì (PaperGateway): mỗi bot một nhóm.
    const groups = new Map<string, Runner[]>();
    for (const r of runners) pushTo(groups, r.paper ? `paper:${r.botId}` : r.account.id, r);
    let fenced = false;
    await eachLimited([...groups.values()], Number.POSITIVE_INFINITY, async (list) => {
      for (const r of list)
        await this.#clockLimit.run(async () => {
          // Shard đã bị fencing ở nhóm khác: không bước nào nữa (mọi lần ghi sau đều bị từ chối).
          if (fenced) return;
          // Lỗi của một bot (DB, SoDEX, mạng) chỉ bỏ nhịp của bot đó; bot sau, kể cả cùng account, vẫn chạy. Lỗi fencing:
          // shard không còn của mình, ném lên để bỏ shard như cũ.
          try {
            await this.#clockOne(r, at);
          } catch (error) {
            if (error instanceof FencedError) {
              fenced = true;
              throw error;
            }
            this.#d.log.warn(
              { err: error, botId: r.botId, accountId: r.account.id, phase: "clock" },
              "clock step failed for one bot; retrying next tick",
            );
          }
        });
    });
  }

  /** Lần lấy mẫu "trong band" gần nhất và giờ đã dọn dòng cũ, theo bot Pool. */
  readonly #poolSampleAt = new Map<string, number>();
  readonly #poolPrunedHour = new Map<string, number>();

  /**
   * Pool Bot (P2 #758, DEC-447): mỗi POOL_SAMPLE_MS, khi bot `running` và có giá giữa mới, cộng một mẫu "trong band" cho
   * từng bậc × phía vào giờ hiện tại của `pool_band_hours`. Không có sổ mới thì bỏ mẫu (không đo được, không tính là ngoài
   * band). Mỗi giờ một lần dọn dòng cũ hơn POOL_SAMPLE_KEEP_MS. Lỗi ghi chỉ bỏ mẫu này.
   */
  async #samplePool(r: Runner, at: number): Promise<void> {
    if (r.paper || at - (this.#poolSampleAt.get(r.botId) ?? -Infinity) < POOL_SAMPLE_MS) return;
    const sample = poolBandSample(r.config as PoolMakerConfig, r.state as PoolMakerState, at);
    if (sample === null || sample.length === 0) return;
    if ((await this.#currentState(r.botId)) !== BotState.running) return;
    this.#poolSampleAt.set(r.botId, at);
    const hourMs = Math.floor(at / 3_600_000) * 3_600_000;
    const hour = new Date(hourMs);
    const prune = this.#poolPrunedHour.get(r.botId) !== hourMs;
    await this.#fenced(r, async (tx) => {
      await tx
        .insert(poolBandHours)
        .values(
          sample.map((x) => ({
            botId: r.botId,
            hour,
            level: x.level,
            side: x.side,
            samples: 1,
            inBand: x.inBand ? 1 : 0,
          })),
        )
        .onConflictDoUpdate({
          target: [
            poolBandHours.botId,
            poolBandHours.hour,
            poolBandHours.level,
            poolBandHours.side,
          ],
          set: {
            samples: sql`${poolBandHours.samples} + 1`,
            inBand: sql`${poolBandHours.inBand} + excluded.in_band`,
          },
        });
      if (prune)
        await tx
          .delete(poolBandHours)
          .where(
            and(
              eq(poolBandHours.botId, r.botId),
              lt(poolBandHours.hour, new Date(at - POOL_SAMPLE_KEEP_MS)),
            ),
          );
    });
    if (prune) this.#poolPrunedHour.set(r.botId, hourMs);
  }

  /** Nhịp đồng hồ của một bot: chụp số dư paper (bot paper) rồi `timer` (chiến lược chạy theo thời gian). */
  async #clockOne(r: Runner, at: number): Promise<void> {
    const paper = this.#d.paper;
    if (
      paper !== undefined &&
      r.paper &&
      at - (this.#paperSnapAt.get(r.botId) ?? 0) >= PAPER_SNAPSHOT_MS
    ) {
      this.#paperSnapAt.set(r.botId, at);
      await paper.snapshot(r.botId, at);
    }
    if (!CLOCKED.has(r.strategy)) return;
    if (r.strategy === Strategy.poolMaker) {
      await this.#feed(r, { type: "timer", at });
      await this.#samplePool(r, at);
      return;
    }
    const every = SNAPSHOT_EVERY_MS[r.strategy];
    if (every !== undefined) {
      // Nhịp dữ liệu tính theo từng bot: nhiều bot (kể cả của khách khác) cùng market đều nhận được.
      const due = at - (this.#snapshotFed.get(r.botId) ?? 0) >= every;
      const market = due ? await this.#snapshot(r.market, at, r.account.venue) : null;
      if (due) this.#snapshotFed.set(r.botId, at);
      await this.#feed(
        r,
        this.#withFeed(r, market === null ? { type: "timer", at } : { type: "timer", at, market }),
      );
      return;
    }
    const booksEvery = BOOKS_EVERY_MS[r.strategy];
    const due = booksEvery !== undefined && at - (this.#booksFed.get(r.botId) ?? 0) >= booksEvery;
    if (!due) {
      await this.#feed(r, { type: "timer", at });
      return;
    }
    this.#booksFed.set(r.botId, at);
    const books: Record<string, BookTop | null> = {};
    const markets = this.#marketsOf(r.market, r.config);
    const booksEngine = BOOKS_ENGINE[r.strategy] ?? "spot";
    // Bot `multi`: sổ của mỗi market từ sàn của leg đó.
    for (const m of markets)
      books[m] = await this.#bookTop(m, at, booksEngine, accountFor(r, m).venue);
    if (!this.#sellingStop(r)) {
      await this.#feed(r, { type: "timer", at, books });
      return;
    }
    // "Sell and stop" (DEC-416): làm mới trạng thái symbol (HALT thì mã đó chờ) và đọc riêng phía mua của sổ chỉ có bid.
    const bids: Record<string, BidTop> = {};
    for (const m of markets) {
      const status = await this.#symbolStatus(m);
      this.#setRuleStatus(r, m, status);
      if (books[m] !== null || status === "HALT") continue;
      const bid = await this.#d.bids(m).catch(() => null);
      if (bid !== null) bids[m] = bid;
    }
    await this.#feed(
      r,
      Object.keys(bids).length === 0
        ? { type: "timer", at, books }
        : { type: "timer", at, books, bids },
    );
  }

  /** Trạng thái symbol Spot (DEC-416); không có nguồn / đọc lỗi → null (không biết, coi như không HALT). */
  async #symbolStatus(market: string): Promise<"TRADING" | "HALT" | null> {
    try {
      return await this.#d.symbolStatus(market);
    } catch (error) {
      this.#d.log.warn({ err: error, market }, "symbol status read failed; treating it as unknown");
      return null;
    }
  }

  /** Ghi trạng thái symbol vào rules của bot (chiến lược đọc `rules.status`); null thì bỏ field, không giữ HALT cũ. */
  #setRuleStatus(r: Runner, market: string, status: "TRADING" | "HALT" | null): void {
    const cur = r.ctx.rules[market];
    if (cur === undefined || cur.status === (status ?? undefined)) return;
    const next: MarketRules = { ...cur };
    if (status === null) delete next.status;
    else next.status = status;
    r.ctx = { ...r.ctx, rules: { ...r.ctx.rules, [market]: next } };
  }

  /** Đỉnh sổ lệnh của một market, dùng chung giữa các bot trong `BOOK_CACHE_MS`; đọc lỗi → null. */
  async #bookTop(
    market: string,
    at: number,
    engine: "spot" | "perps",
    venue: Venue = Venue.sodex,
  ): Promise<BookTop | null> {
    // Bot Ondo (Hedge #715): đỉnh sổ từ `md:depth:ondo:<SYM>` (marketdata), không bao giờ đọc SoDEX.
    const ondo = venue === Venue.ondo;
    const key = `${ondo ? "ondo:" : ""}${engine}:${market}`;
    const hit = this.#books.get(key);
    if (hit !== undefined && at - hit.at < BOOK_CACHE_MS) return hit.book;
    const loading = this.#bookLoads.get(key);
    if (loading !== undefined) return loading;
    const read = (): Promise<BookTop | null> =>
      ondo
        ? (this.#d.ondo?.market?.depthTop(market) ?? Promise.resolve(null))
        : this.#d.orderbook(market, engine);
    const load = read()
      .catch(() => null)
      // Sổ SoDEX đọc REST: mốc là lúc đọc. Sổ Ondo mang `at` của marketdata (Hedge `two_exchanges` kiểm giá cũ theo mốc này).
      .then((raw) => (raw === null || raw.at !== undefined ? raw : { ...raw, at }))
      .then((book) => {
        this.#books.set(key, { at, book });
        return book;
      })
      .finally(() => {
        this.#bookLoads.delete(key);
      });
    this.#bookLoads.set(key, load);
    return load;
  }

  /**
   * Nến 1 phút đã đóng (`candles_1m`, marketdata ghi) + đỉnh sổ lệnh cho Volume Farm. Mỗi market đọc SoDEX tối đa
   * mỗi `FARM_SNAPSHOT_MS`; các bot khác cùng market dùng chung bản đã đọc.
   */
  async #snapshot(market: string, at: number, venue: Venue = Venue.sodex): Promise<MarketSnapshot> {
    const hit = this.#snapshots.get(market);
    if (hit !== undefined && at - hit.at < FARM_SNAPSHOT_MS) return hit.snap;
    const loading = this.#snapshotLoads.get(market);
    if (loading !== undefined) return loading;
    const load = (
      venue === Venue.ondo ? this.#loadOndoSnapshot(market, at) : this.#loadSnapshot(market, at)
    ).finally(() => {
      this.#snapshotLoads.delete(market);
    });
    this.#snapshotLoads.set(market, load);
    return load;
  }

  /**
   * Bản Ondo của `#loadSnapshot` (DEC-423): nến 1 phút và đỉnh sổ 10 mức từ Redis (`md:candles` / `md:depth`), không đọc
   * `candles_1m` hay REST SoDEX. Market Ondo có tên riêng (`NVDA-USD.P`) nên dùng chung cache với SoDEX không lẫn.
   */
  async #loadOndoSnapshot(market: string, at: number): Promise<MarketSnapshot> {
    const reader = this.#d.ondo?.market;
    const [candles, book] =
      reader === undefined
        ? [[], null]
        : await Promise.all([
            reader.candles(market).catch((): MinuteCandle[] => []),
            reader.depthTop(market).catch(() => null),
          ]);
    const snap: MarketSnapshot = { market, candles, book, bookAt: at };
    this.#snapshots.set(market, { at, snap });
    return snap;
  }

  /** Nguồn giá ngoài Ondo mới nhất theo market (`pollOndoMarkets`, DEC-423). */
  readonly #ondoFeed = new Map<string, "open" | "closed" | "unknown">();
  /** `at` của giá / sổ Ondo đã đưa vào engine theo market, để chỉ đưa bản mới. */
  readonly #ondoLastAt = new Map<string, number>();
  readonly #ondoBookAt = new Map<string, number>();

  /**
   * Nhịp đồng hồ của bot Ondo mang kèm nguồn giá ngoài lần đọc gần nhất. Market chưa đọc lần nào (bot vừa nạp trong vòng
   * này) thì không gắn. Từ DEC-425 engine không bật `feedGate`, nên trạng thái nguồn giá chỉ để ghi nhận. Bot SoDEX: giữ nguyên.
   */
  #withFeed(r: Runner, e: Extract<StrategyEvent, { type: "timer" }>): StrategyEvent {
    if (r.account.venue !== Venue.ondo) return e;
    const feed = this.#ondoFeed.get(r.market);
    return feed === undefined ? e : { ...e, feed };
  }

  /**
   * Dữ liệu thị trường của bot Ondo (DEC-423): marketdata chỉ ghi Redis (không NATS), nên main.ts gọi hàm này mỗi giây.
   * Giá khớp mới → `onPrice` (sự kiện `tick` như NATS `md.<market>.price`); sổ mới → `onFarmBook` / `onMmBook` như tin
   * `md.<market>.book`; nguồn giá ngoài → gắn vào `timer`. Chỉ đọc market của bot Ondo đang nạp; công tắc tắt thì không làm
   * gì.
   */
  async pollOndoMarkets(): Promise<void> {
    const reader = this.#d.ondo?.market;
    if (reader === undefined) return;
    // Mọi market của bot (Hedge #715: cả leg B), không chỉ `bots.market`.
    // Bot `multi` (DEC-439): chỉ market của leg Ondo.
    const markets = new Set(
      [...this.#runners.values()].flatMap((r) =>
        r.account.venue === Venue.ondo
          ? this.#marketsOf(r.market, r.config)
          : Object.entries(r.legAccounts ?? {}).flatMap(([m, a]) =>
              a.venue === Venue.ondo ? [m] : [],
            ),
      ),
    );
    for (const m of [...this.#ondoFeed.keys()]) if (!markets.has(m)) this.#ondoFeed.delete(m);
    for (const market of markets) {
      try {
        const [feed, last, book] = await Promise.all([
          reader.feed(market).catch(() => "unknown" as const),
          reader.last(market).catch(() => null),
          reader.book(market).catch(() => null),
        ]);
        this.#ondoFeed.set(market, feed);
        if (book !== null && book.at > (this.#ondoBookAt.get(market) ?? -Infinity)) {
          this.#ondoBookAt.set(market, book.at);
          const msg: MmBookMessage = {
            s: market,
            b: book.bid,
            a: book.ask,
            E: book.at,
            at: book.at,
          };
          this.onFarmBook(msg, book.at);
          await this.onMmBook(msg, book.at);
          await this.#onPoolBook(market, book);
        }
        if (last !== null && last.at > (this.#ondoLastAt.get(market) ?? -Infinity)) {
          this.#ondoLastAt.set(market, last.at);
          await this.onPrice(market, last.price, last.at);
        }
      } catch (error) {
        this.#d.log.warn({ err: error, market }, "ondo market data step failed");
      }
    }
  }

  /**
   * Pool Bot (P2 #758): đỉnh sổ WS Ondo (`md:book`) mới cho mọi bot Pool trên market, mang giờ marketdata nhận sổ (`at`)
   * để luật "sổ cũ hơn 2 s thì không đặt lệnh mới" (DEC-446 mục 4) tính theo tuổi thật. Sổ đã cũ hơn ngưỡng lúc tới tay
   * engine thì không đưa (bước `book` coi giờ của sổ là lúc hiện tại).
   */
  async #onPoolBook(market: string, book: { bid: string; ask: string; at: number }): Promise<void> {
    if (this.#d.now() - book.at > POOL_BOOK_MAX_AGE_MS) return;
    for (const r of [...this.#runners.values()].filter(
      (x) => x.strategy === Strategy.poolMaker && x.market === market,
    ))
      await this.#feed(r, { type: "book", at: book.at, market, bid: book.bid, ask: book.ask });
  }

  async #loadSnapshot(market: string, at: number): Promise<MarketSnapshot> {
    const rows = await this.#d.db
      .select()
      .from(candles1m)
      .where(eq(candles1m.market, market))
      .orderBy(desc(candles1m.ts))
      .limit(FARM_CANDLES);
    const book = await this.#d.orderbook(market).catch(() => null);
    const snap: MarketSnapshot = {
      market,
      candles: rows.reverse().map((k) => ({
        t: k.ts.getTime(),
        o: k.open,
        h: k.high,
        l: k.low,
        c: k.close,
        v: k.volume,
      })),
      book,
      bookAt: at,
    };
    this.#snapshots.set(market, { at, snap });
    return snap;
  }

  /**
   * Giá tốt nhất SoDEX mới nhất của mỗi market cho Volume Farm (DEC-298), chỉ trong bộ nhớ: `at` = lúc NATS
   * giao tin. Không bước chiến lược hay ghi DB cho từng tin; `#feed` đưa giá này vào bot ngay trước mỗi bước.
   */
  readonly #farmBooks = new Map<string, { bid: string; ask: string; at: number }>();
  /** `at` của giá sổ lệnh đã đưa vào state của từng runner (runner nạp lại từ DB thì nhận lại giá mới nhất). */
  readonly #farmBookFed = new WeakMap<Runner, number>();

  /** `at` của sổ WS đã đưa vào state Hedge của từng runner, theo market (DEC-445). */
  readonly #hedgeBookFed = new WeakMap<Runner, Map<string, number>>();

  /**
   * Hedge (DEC-445): giá limit post-only của phần đặt theo sổ của state. Đỉnh sổ WS mới nhất của mỗi leg (SoDEX
   * `md.<market>.book`, Ondo `md:book` qua `pollOndoMarkets`) vào state trước bước như Volume Farm (chỉ bộ nhớ, ghi DB cùng
   * bước). Sổ REST đi kèm `timer` không mới hơn sổ WS đã đưa vào thì bỏ khỏi event, để không ghi đè giá mới bằng giá cũ (cache REST
   * tới `BOOK_CACHE_MS`). Market không có sổ WS thì giữ nguyên sổ REST như trước.
   */
  #hedgeLiveBooks(r: Runner, event: StrategyEvent): StrategyEvent {
    let fed = this.#hedgeBookFed.get(r);
    if (fed === undefined) {
      fed = new Map();
      this.#hedgeBookFed.set(r, fed);
    }
    let out = event;
    for (const m of this.#marketsOf(r.market, r.config)) {
      const live = this.#farmBooks.get(m);
      if (live === undefined) continue;
      if (live.at > (fed.get(m) ?? -Infinity)) {
        fed.set(m, live.at);
        r.state = r.module.step(
          r.config,
          r.state,
          { type: "book", at: live.at, market: m, bid: live.bid, ask: live.ask },
          r.ctx,
        ).state;
      }
      if (out.type !== "timer" || out.books === undefined || !(m in out.books)) continue;
      const rest = out.books[m];
      if (rest !== null && rest !== undefined && (rest.at ?? -Infinity) > live.at) continue;
      const books = Object.fromEntries(Object.entries(out.books).filter(([k]) => k !== m));
      out = { ...out, books };
    }
    return out;
  }

  /** Giá tốt nhất SoDEX (WS) cho Volume Farm, cả tin `refresh`: chỉ lưu bản mới nhất của market (đồng bộ, không I/O). */
  onFarmBook(msg: MmBookMessage, recvAt: number): void {
    this.#notePrice(msg.s, recvAt);
    const prev = this.#farmBooks.get(msg.s);
    if (prev !== undefined && prev.at > recvAt) return;
    this.#farmBooks.set(msg.s, { bid: msg.b, ask: msg.a, at: recvAt });
  }

  /** Giá mới từ marketdata (NATS `md.<market>.price`). */
  readonly #lastPrice = new Map<string, string>();

  /**
   * Giá Binance quy đổi (`md.<market>.fair`): đưa cho bot Market Making bật Smart quoting trên market đó. Bot không đặt
   * lệnh mở thêm vị thế vượt giá này và rút lệnh mở mà giá đã chạy qua.
   */
  async onMmFair(msg: MmFairMessage, recvAt: number): Promise<void> {
    for (const r of [...this.#runners.values()].filter(
      (x) =>
        x.strategy === Strategy.volumeMaker &&
        x.market === msg.s &&
        (x.config as { smartQuoting?: boolean }).smartQuoting === true,
    ))
      await this.#feed(r, {
        type: "fair",
        at: recvAt,
        market: msg.s,
        fair: msg.fair,
        binanceAt: msg.T,
      });
  }

  /** Giá tốt nhất SoDEX (WS, DEC-248) cho bot Market Making bật Smart quoting; tin `refresh` không tới bot MM. */
  async onMmBook(msg: MmBookMessage, recvAt: number): Promise<void> {
    if (msg.refresh === true) return;
    for (const r of [...this.#runners.values()].filter(
      (x) =>
        x.strategy === Strategy.volumeMaker &&
        x.market === msg.s &&
        (x.config as { smartQuoting?: boolean }).smartQuoting === true,
    ))
      await this.#feed(r, { type: "book", at: recvAt, market: msg.s, bid: msg.b, ask: msg.a });
  }

  async onPrice(market: string, price: string, at: number): Promise<void> {
    this.#lastPrice.set(market, price);
    this.#notePrice(market, at);
    // Bot paper: giá thật đi xuyên qua lệnh giả → fill mô phỏng, đưa vào sổ cái như fill thật (DEC-105).
    const paper = this.#d.paper;
    if (paper !== undefined) {
      paper.setPrice(market, price);
      const ids = [...this.#runners.values()]
        .filter((x) => x.paper && (x.market === market || this.#watches(x, market)))
        .map((x) => x.botId);
      if (ids.length > 0)
        for (const f of await paper.onPrice(market, price, at, ids))
          await this.onFill(f.accountId, f.clOrdID, f.totalFilled, f.avgPrice, f.fee, at);
    }
    // Bot `news_signal` không dùng giá từng tick (giá vào lấy từ sổ lệnh lúc giao tín hiệu): không đưa tick, khỏi ghi state
    // mỗi tick cho mọi market bot từng nạp rules.
    for (const r of [...this.#runners.values()].filter(
      (x) =>
        x.strategy !== Strategy.newsSignal && (x.market === market || this.#watches(x, market)),
    )) {
      await this.#feed(r, { type: "tick", at, market, price });
    }
  }

  /**
   * Một kỳ funding vừa chốt (NATS `md.<market>.funding`, tỷ lệ thô của SoDEX). Chiến lược nhận `fundingRate`
   * tính bằng % mỗi kỳ, kèm trung bình 7 ngày từ `funding_rates` (null khi chưa có dữ liệu).
   */
  async onFunding(market: string, rate: string, at: number): Promise<void> {
    const targets = [...this.#runners.values()].filter(
      (x) => x.market === market || this.#watches(x, market),
    );
    if (targets.length === 0) return;
    const [row] = await this.#d.db
      .select({ avg: sql<string | null>`avg(${fundingRates.rate})::text` })
      .from(fundingRates)
      .where(
        and(
          eq(fundingRates.market, market),
          gt(fundingRates.fundingTime, new Date(at - 7 * 86_400_000)),
          lte(fundingRates.fundingTime, new Date(at)),
        ),
      );
    const avg7d = row?.avg == null ? null : dec(row.avg).mul(100).toString();
    const current = dec(rate).mul(100).toString();
    for (const r of targets) {
      await this.#feed(r, { type: "fundingRate", at, market, current, avg7d });
      // Bot paper: trả / nhận funding trên vị thế giả; bot thật nhận `fundingPaid` từ SoDEX.
      if (r.paper && this.#d.paper !== undefined) {
        const amount = await this.#d.paper.applyFunding(r.botId, market, rate, at);
        if (!dec(amount).isZero()) await this.#feed(r, { type: "fundingPaid", at, market, amount });
      }
    }
  }

  /** Bot copy đang theo ví leader này (Copy Trade, DEC-161). */
  #copiers(source: string, address: string): Runner[] {
    const addr = address.toLowerCase();
    return [...this.#runners.values()].filter((r) => {
      if (r.strategy !== Strategy.copyTrade) return false;
      const c = r.config as { leaderSource?: string; leaderAddress?: string };
      return c.leaderSource === source && c.leaderAddress === addr;
    });
  }

  /** Fill của ví leader (NATS `leader.<source>.<address>.fill`). `receivedAt` = lúc engine nhận. */
  async onLeaderFill(m: LeaderFillMessage, receivedAt: number): Promise<void> {
    // Mọi bot theo ví này, kể cả bot không có market của fill: chiến lược ghi "Skipped · market_off" và không bao giờ mở
    // lệnh ở market đó (DEC-226).
    for (const r of this.#copiers(m.source, m.address)) {
      // Hạn mức do marketdata phân bổ (DEC-163 mục 9); có map mà thiếu bot này thì 0.
      const allowance = m.allowances === undefined ? undefined : (m.allowances[r.botId] ?? "0");
      await this.#feed(r, {
        type: "leaderFill",
        at: receivedAt,
        leaderAt: m.at,
        market: m.market,
        side: m.side,
        price: m.price,
        quantity: m.quantity,
        positionAfter: m.positionAfter,
        ...(allowance === undefined ? {} : { allowance }),
        ...(m.allowanceReason === undefined ? {} : { allowanceReason: m.allowanceReason }),
      });
    }
  }

  /** Vị thế ví leader đọc lại định kỳ (NATS `leader.<source>.<address>.position`). */
  async onLeaderPosition(m: LeaderPositionMessage, receivedAt: number): Promise<void> {
    for (const r of this.#copiers(m.source, m.address))
      for (const market of copyMarkets(r.config as Record<string, unknown>))
        await this.#feed(r, {
          type: "leaderPosition",
          at: receivedAt,
          market,
          size: m.positions[market] ?? "0",
        });
  }

  /**
   * Trade của SoDEX (user stream `accountTrade`): ghi `fills` cho lệnh của DRIFT, kèm builder fee (`bf`, đã nằm
   * trong `f`). Idempotent theo trade id. Dùng cho Orders, phí của bot và đối soát builder revenue.
   */
  async onTrade(
    accountId: string,
    t: {
      tradeId: VenueId;
      clOrdID: string;
      price: string;
      quantity: string;
      fee: string;
      builderFee: string | null;
      isMaker: boolean;
      at: number;
    },
  ): Promise<void> {
    const [o] = await this.#d.db
      .select({ id: orders.id, mode: bots.mode })
      .from(orders)
      .innerJoin(bots, eq(bots.id, orders.botId))
      .where(and(this.#orderAccount(accountId), eq(orders.clOrdId, t.clOrdID)))
      .limit(1);
    // Lệnh paper không bao giờ có trade thật; không ghi vào `fills` dù dữ liệu tới từ đâu (DEC-105).
    if (o?.mode !== "live") return;
    // Trade Ondo (id chuỗi): bảng riêng `ondo_fills`, không bao giờ vào `fills` (builder revenue SoDEX, DEC-422).
    if (typeof t.tradeId === "string") {
      await this.#d.db
        .insert(ondoFills)
        .values({
          orderId: o.id,
          venueTradeId: t.tradeId,
          price: t.price,
          size: t.quantity,
          fee: t.fee,
          builderFee: null,
          isMaker: t.isMaker,
          filledAt: new Date(t.at),
        })
        .onConflictDoNothing();
      return;
    }
    await this.#d.db
      .insert(fills)
      .values({
        orderId: o.id,
        sodexTradeId: t.tradeId,
        price: t.price,
        size: t.quantity,
        fee: t.fee,
        builderFee: t.builderFee,
        isMaker: t.isMaker,
        filledAt: new Date(t.at),
      })
      .onConflictDoNothing();
  }

  /**
   * Fill từ user stream hoặc từ đối soát; chỉ phần khối lượng mới được báo cho chiến lược. Các update của cùng một
   * lệnh chạy lần lượt: chạy song song thì cùng đọc `filledSize` cũ và cộng trùng khối lượng (DEC-87).
   */
  async onFill(
    accountId: string,
    clOrdID: string,
    totalFilled: string,
    avgPrice: string,
    fee: string,
    at: number,
  ): Promise<void> {
    await this.#inOrderQueue(accountId, clOrdID, () =>
      this.#applyOrderFill(accountId, clOrdID, totalFilled, avgPrice, fee, at),
    );
  }

  /**
   * Lệnh đã kết thúc trên SoDEX (FILLED / CANCELED / EXPIRED / REJECTED), từ user stream hoặc đối soát. Báo chiến lược
   * đúng một lần mỗi lệnh (`orders.done_fed_at`): `orderReject` khi bị từ chối mà chưa khớp gì, còn lại `orderDone`,
   * kể cả khi đã khớp một phần rồi hết hạn / bị huỷ (trước đây chỉ báo khi chưa khớp gì nên chiến lược đợi mãi phần
   * còn lại). Chạy chung hàng đợi với fill của lệnh đó nên fill luôn tới chiến lược trước. Lệnh chưa khớp gì thì cập
   * nhật trạng thái luôn, không để kẹt "open" (DEC-122).
   */
  async onOrderClosed(
    accountId: string,
    clOrdID: string,
    state: "rejected" | "cancelled" | "filled",
    at: number,
    reason: string | null = null,
  ): Promise<void> {
    await this.#inOrderQueue(accountId, clOrdID, () =>
      this.#finishOrder(accountId, clOrdID, state, at, reason),
    );
  }

  async #finishOrder(
    accountId: string,
    clOrdID: string,
    state: "rejected" | "cancelled" | "filled",
    at: number,
    reason: string | null,
  ): Promise<void> {
    const [o] = await this.#d.db
      .select()
      .from(orders)
      .where(and(this.#orderAccount(accountId), eq(orders.clOrdId, clOrdID)))
      .limit(1);
    if (o?.doneFedAt !== null) return;
    const r = this.#runners.get(o.botId);
    if (r === undefined || r.paper) return;
    const nothing = !dec(o.filledSize).gt(0);
    const open = ["open", "partially_filled", "unknown"].includes(o.status);
    const rejected = state === "rejected" && nothing;
    const status = rejected
      ? "rejected"
      : dec(o.filledSize).gte(o.size)
        ? "filled"
        : open
          ? "cancelled"
          : o.status;
    const fed = await this.#markDone(r, o.id, {
      ...(open ? { status, reconciledAt: new Date(at) } : {}),
      ...(rejected && open ? { rejectCode: reason ?? "REJECTED" } : {}),
    });
    if (!fed) return;
    this.#pendingCancels.get(o.botId)?.delete(clOrdID);
    this.#inflightCancels.delete(clOrdID);
    this.#openChecks.delete(o.id);
    // Bị từ chối sau khi đã được nhận (user stream / đối soát). Lệnh bị từ chối ngay lúc gửi đã ghi ở #execute.
    if (rejected && open)
      await this.#logReject(r, o.rejectCode ?? reason ?? "REJECTED", null, o, at);
    await this.#feed(
      r,
      rejected
        ? {
            type: "orderReject",
            at,
            clOrdID,
            code: o.rejectCode ?? reason ?? "REJECTED",
            // Dòng còn mở / `unknown` mà SoDEX báo REJECTED (user stream / đối soát): từ chối của SoDEX (DEC-416). Dòng
            // đã `rejected` từ trước có thể là lệnh DeskLabs tự chặn (SELF_TRADE_BLOCKED…): không đánh dấu.
            ...(open ? { sodex: true } : {}),
          }
        : { type: "orderDone", at, clOrdID },
    );
  }

  /** Đánh dấu đã báo kết thúc (chỉ lần đầu thắng); `true` khi lần gọi này là lần đánh dấu. */
  async #markDone(
    fence: { shard: number; epoch: number },
    orderId: string,
    set: Partial<typeof orders.$inferInsert> = {},
  ): Promise<boolean> {
    const rows = await this.#fenced(fence, (tx) =>
      tx
        .update(orders)
        .set({ ...set, doneFedAt: new Date(this.#d.now()) })
        .where(and(eq(orders.id, orderId), isNull(orders.doneFedAt)))
        .returning({ id: orders.id }),
    );
    return rows.length > 0;
  }

  /**
   * Việc của cùng một bot cần loại trừ nhau (nạp runner / ghi fill khi chưa có runner) chạy lần lượt. KHÔNG re-entrant:
   * việc đang giữ khoá của một bot không được gọi lại vào khoá của chính bot đó (kể cả gián tiếp qua `onFill` khi bot chưa
   * có runner), nếu không sẽ tự chờ mình mãi. Thứ tự khoá: hàng đợi lệnh (#inOrderQueue) rồi mới tới khoá bot, không bao
   * giờ ngược lại.
   */
  async #withBotLock<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const prev = this.#botLocks.get(botId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(run);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.#botLocks.set(botId, tail);
    try {
      return await next;
    } finally {
      if (this.#botLocks.get(botId) === tail) this.#botLocks.delete(botId);
    }
  }

  /** Các việc của cùng một lệnh (fill, kết thúc) chạy lần lượt theo thứ tự tới. */
  async #inOrderQueue(accountId: string, clOrdID: string, run: () => Promise<void>): Promise<void> {
    const key = `${accountId}:${clOrdID}`;
    const next = (this.#fillQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
    this.#fillQueues.set(key, next);
    try {
      await next;
    } finally {
      if (this.#fillQueues.get(key) === next) this.#fillQueues.delete(key);
    }
  }

  /** User stream có thể đã mất tin: đối soát lệnh Volume Farm của account trong ít phút tới (DEC-87). */
  onStreamGap(accountId: string, engine?: "spot" | "perps"): void {
    const at = this.#d.now();
    for (const e of engine === undefined ? (["spot", "perps"] as const) : [engine])
      this.#streamGaps.set(`${accountId}:${e}`, at);
  }

  async #applyOrderFill(
    accountId: string,
    clOrdID: string,
    totalFilled: string,
    avgPrice: string,
    fee: string,
    at: number,
  ): Promise<void> {
    const [o] = await this.#d.db
      .select()
      .from(orders)
      .where(and(this.#orderAccount(accountId), eq(orders.clOrdId, clOrdID)))
      .limit(1);
    if (o === undefined) return;
    const r = this.#runners.get(o.botId);
    if (r === undefined) {
      // Chờ nếu bot đang được nạp: có runner rồi thì fill đi qua chiến lược như thường, không thì ghi sổ cái đã lưu.
      await this.#withBotLock(o.botId, async () => {
        const loaded = this.#runners.get(o.botId);
        const [cur] = await this.#d.db.select().from(orders).where(eq(orders.id, o.id)).limit(1);
        if (cur === undefined) return;
        if (loaded === undefined)
          await this.#fillWithoutRunner(cur, totalFilled, avgPrice, fee, at);
        else await this.#feedOrderFill(loaded, cur, totalFilled, avgPrice, fee, at);
      });
      return;
    }
    await this.#feedOrderFill(r, o, totalFilled, avgPrice, fee, at);
  }

  async #feedOrderFill(
    r: Runner,
    o: typeof orders.$inferSelect,
    totalFilled: string,
    avgPrice: string,
    fee: string,
    at: number,
  ): Promise<void> {
    const clOrdID = o.clOrdId;
    const delta = sub(totalFilled, o.filledSize);
    if (!delta.gt(0)) return;
    // Lệnh đã huỷ mà khớp một phần trước lúc huỷ vẫn là `cancelled`, không quay về trạng thái đang mở.
    const status = dec(totalFilled).gte(o.size)
      ? "filled"
      : o.status === "cancelled"
        ? "cancelled"
        : "partially_filled";
    await this.#fenced(r, async (tx) => {
      await tx
        .update(orders)
        .set({ filledSize: totalFilled, avgPrice, status })
        .where(eq(orders.id, o.id));
    });
    // SoDEX báo giá trung bình luỹ kế; phần mới khớp có giá riêng.
    const before = dec(o.avgPrice ?? "0").mul(o.filledSize);
    const price = dec(avgPrice).mul(totalFilled).sub(before).div(delta);
    await this.#feed(r, {
      type: "fill",
      at,
      clOrdID,
      price: (price.gt(0) ? price : dec(avgPrice)).toString(),
      quantity: delta.toString(),
      fee,
      // Theo dòng lệnh của chính bot: chiến lược đã thôi theo dõi lệnh vẫn ghi đúng fill (chiều, chỉ giảm, khối lượng
      // đặt, lệnh đóng của Stop) (DEC-317).
      side: o.side,
      reduceOnly: o.reduceOnly,
      size: o.size,
      tag: o.tag,
    });
  }

  /**
   * Fill của lệnh mà bot không có runner (đang pause / đã dừng / chưa nạp): ghi vào lệnh và sổ cái đã lưu của bot, như
   * đối soát làm (DEC-85), thay vì bỏ. Runner nạp sau đọc sổ cái này; đối soát sau thấy `filledSize` đã đủ nên không
   * cộng lại. Chỉ shard mình giữ, chỉ bot thật.
   */
  async #fillWithoutRunner(
    o: typeof orders.$inferSelect,
    totalFilled: string,
    avgPrice: string,
    fee: string,
    at: number,
  ): Promise<void> {
    const held = this.#leases.get(this.#shardOf(accountOf(o)));
    if (held === undefined) return;
    const [b] = await this.#d.db
      .select({ mode: bots.mode, strategy: bots.strategy })
      .from(bots)
      .where(eq(bots.id, o.botId))
      .limit(1);
    if (b?.mode !== "live") return;
    // Bot `news_signal` (#419 B2): không ghi thẳng vào lệnh / sổ cái đã lưu (chiến lược không thấy fill thì OCO, đóng lệnh
    // news hỏng). Để runner (bot news còn lệnh luôn có runner ở chế độ quản lý) đối soát lại lệnh và đưa fill qua chiến lược.
    if (b.strategy === Strategy.newsSignal) {
      this.#d.log.warn(
        { botId: o.botId, clOrdID: o.clOrdId },
        "news_signal fill without a runner left for reconciliation",
      );
      return;
    }
    const shard = this.#shardOf(accountOf(o));
    const recorded = await this.#fenced({ shard, epoch: held.epoch }, async (tx) => {
      const [cur] = await tx.select().from(orders).where(eq(orders.id, o.id)).for("update");
      if (cur === undefined) return null;
      const delta = sub(totalFilled, cur.filledSize);
      if (!delta.gt(0)) return null;
      const status = dec(totalFilled).gte(cur.size)
        ? "filled"
        : ["open", "partially_filled", "unknown"].includes(cur.status)
          ? "partially_filled"
          : cur.status;
      await tx
        .update(orders)
        .set({ filledSize: totalFilled, avgPrice, status })
        .where(eq(orders.id, o.id));
      const before = dec(cur.avgPrice ?? "0").mul(cur.filledSize);
      const price = dec(avgPrice).mul(totalFilled).sub(before).div(delta);
      await this.#applyToSavedLedger(
        tx,
        cur,
        price.gt(0) ? price.toString() : avgPrice,
        delta,
        dec(fee),
        at,
      );
      return delta;
    });
    if (recorded !== null)
      this.#d.log.info(
        { botId: o.botId, clOrdID: o.clOrdId, quantity: recorded.toString() },
        "fill recorded for a bot without a runner",
      );
  }

  /** Bot không có runner: cộng fill thẳng vào sổ cái đã lưu (`bot_runtime`) để PnL đúng (DEC-85). */
  async #applyToSavedLedger(
    tx: Db,
    o: typeof orders.$inferSelect,
    price: string,
    delta: Decimal,
    fee: Decimal,
    now: number,
  ): Promise<void> {
    const [rt] = await tx
      .select({ state: botRuntime.state })
      .from(botRuntime)
      .where(eq(botRuntime.botId, o.botId))
      .limit(1);
    const state = rt?.state as
      (Record<string, unknown> & { ledger?: Ledger; perp?: Ledger; spot?: Ledger }) | undefined;
    if (state === undefined) return;
    if (isMultiMarketCopyState(state)) {
      // Copy Trade nhiều market (DEC-163): sổ cái nằm trong `markets[market]`.
      const slot = state.markets[o.market];
      if (slot === undefined) return;
      await tx
        .update(botRuntime)
        .set({
          state: {
            ...state,
            markets: {
              ...state.markets,
              [o.market]: { ...slot, ledger: applyFill(slot.ledger, o.side, price, delta, fee) },
            },
          },
          updatedAt: new Date(now),
        })
        .where(eq(botRuntime.botId, o.botId));
      return;
    }
    const hl = hedgeLegOf(state, o.market);
    if (hl !== undefined) {
      // Hedge (#712): sổ cái của leg giao dịch market của lệnh, cộng cả khối lượng của phiên.
      if (hl.leg === null || hl.ledger === undefined) {
        this.#d.log.warn(
          { botId: o.botId, market: o.market, clOrdId: o.clOrdId },
          "hedge fill on a market that is not one of the bot's legs; not added to the saved ledger",
        );
        return;
      }
      const ledgers = (state as { ledgers: Record<string, Ledger> }).ledgers;
      await tx
        .update(botRuntime)
        .set({
          state: {
            ...state,
            ledgers: {
              ...ledgers,
              [hl.leg]: applyFill(hl.ledger, o.side, price, delta, fee),
            },
            ...(typeof state.volume === "string"
              ? { volume: dec(state.volume).add(delta.mul(price)).toString() }
              : {}),
          },
          updatedAt: new Date(now),
        })
        .where(eq(botRuntime.botId, o.botId));
      return;
    }
    const key = state.ledger !== undefined ? "ledger" : o.engine === "perps" ? "perp" : "spot";
    const ledger = state[key];
    if (ledger === undefined) return;
    await tx
      .update(botRuntime)
      .set({
        state: {
          ...state,
          [key]: applyFill(ledger, o.side, price, delta, fee),
          // Khối lượng tính cả lệnh mở và lệnh đóng: lệnh đóng khi Stop cũng vào volume của phiên.
          ...(typeof state.volume === "string"
            ? { volume: dec(state.volume).add(delta.mul(price)).toString() }
            : {}),
        },
        updatedAt: new Date(now),
      })
      .where(eq(botRuntime.botId, o.botId));
  }

  /**
   * Account + các engine cần user stream (main.ts chỉ mở stream cho đúng các engine này, đóng phần còn lại): engine mà bot
   * thật của account giao dịch khi bot còn runner (starting / running / pausing / resuming / stopping, kể cả paused), cộng
   * account vừa Stop xong (STREAM_HOLD_MS) và account còn lệnh bot thật đang mở / `unknown` (DEC-308).
   */
  activeStreams(): Promise<{ account: AccountRef; engines: Set<"spot" | "perps"> }[]> {
    const seen = new Map<string, { account: AccountRef; engines: Set<"spot" | "perps"> }>();
    // Chỉ account SoDEX: stream Ondo đi qua `activeOndoAccounts` (DEC-421, #675).
    const add = (account: VenueAccountRef, engines: Iterable<"spot" | "perps">) => {
      if (account.venue !== Venue.sodex) return;
      const cur = seen.get(account.id);
      seen.set(account.id, {
        // Runner giữ key mới nhất của account (Renew key, DEC-59): ưu tiên bản của runner.
        account: cur?.account ?? account,
        engines: new Set([...(cur?.engines ?? []), ...engines]),
      });
    };
    // Bot `multi`: leg SoDEX (account Ondo bị `add` bỏ qua).
    for (const r of this.#runners.values())
      if (!r.paper) for (const a of runnerAccounts(r)) add(a, r.engines);
    const now = this.#d.now();
    for (const [id, h] of this.#streamHolds)
      if (h.until <= now) this.#streamHolds.delete(id);
      else add(h.account, h.engines);
    for (const o of this.#orderStreams.values()) add(o.account, o.engines);
    return Promise.resolve([...seen.values()]);
  }

  activeAccounts(): Promise<AccountRef[]> {
    const seen = new Map<string, AccountRef>();
    // Bot paper không cần user stream của SoDEX. Account Ondo không bao giờ ở đây (#675).
    for (const r of this.#runners.values())
      if (!r.paper && r.account.venue === Venue.sodex) seen.set(r.account.id, r.account);
    return Promise.resolve([...seen.values()]);
  }

  /**
   * Account Ondo cần WS private (#675): `deadMan` = account có runner (bot Ondo đang chạy / chuyển trạng thái): giữ dead
   * man's switch của Ondo (~10 s, DEC-421) để engine chết thì Ondo huỷ lệnh đang nằm sổ. Account chỉ còn lệnh mở /
   * `unknown` hoặc vừa Stop (STREAM_HOLD_MS) giữ WS để nhận fill, không bật dead man's switch. Rỗng khi công tắc tắt.
   */
  activeOndoAccounts(): { account: OndoAccountRef; deadMan: boolean }[] {
    if (this.#d.ondo === null) return [];
    const seen = new Map<string, { account: OndoAccountRef; deadMan: boolean }>();
    const add = (account: VenueAccountRef, deadMan: boolean) => {
      if (account.venue !== Venue.ondo) return;
      const cur = seen.get(account.id);
      seen.set(account.id, {
        account: cur?.account ?? account,
        deadMan: deadMan || (cur?.deadMan ?? false),
      });
    };
    // Bot `multi` (DEC-440): account Ondo của leg Ondo giữ WS private nhưng KHÔNG bật dead man's switch: DMS huỷ mọi lệnh
    // Perps khi WS rớt, kể cả SL / TP của leg, trước khi bot kịp pause `HEDGE_VENUE_DOWN` (trái DEC-439 mục 5). Giữ SL / TP
    // quan trọng hơn huỷ lệnh chờ khi engine chết; lệnh vào của Hedge không nằm sổ lâu.
    const multi = new Set<string>();
    for (const r of this.#runners.values()) {
      if (r.paper) continue;
      const isMulti = r.legAccounts !== undefined;
      for (const a of runnerAccounts(r)) {
        if (isMulti && a.venue === Venue.ondo) multi.add(a.id);
        add(a, !isMulti);
      }
    }
    for (const id of multi) {
      const cur = seen.get(id);
      if (cur?.deadMan !== true) continue;
      // Account vừa có bot `ondo` vừa có bot `multi`: không bật DMS (bảo vệ SL / TP của leg), cảnh báo một lần.
      seen.set(id, { ...cur, deadMan: false });
      if (!this.#dmsMixedWarned.has(id)) {
        this.#dmsMixedWarned.add(id);
        this.#d.log.warn(
          { ondoAccountId: id },
          "Ondo account runs both an ondo bot and a multi bot; dead man's switch stays off (DEC-440)",
        );
      }
    }
    const now = this.#d.now();
    for (const h of this.#streamHolds.values()) if (h.until > now) add(h.account, false);
    for (const o of this.#orderStreams.values()) add(o.account, false);
    return [...seen.values()];
  }

  /** Mở user stream cho account của mọi bot thật trong shard, ngay trong vòng nạp bot (không đợi hết vòng). */
  #openStreams(shard: number): void {
    const streams = this.#d.userStreams;
    const ondo = this.#d.ondo?.streams;
    for (const r of this.#runners.values()) {
      if (r.shard !== shard || r.paper) continue;
      // Bot `multi`: stream của cả hai leg.
      for (const account of runnerAccounts(r))
        if (account.venue === Venue.ondo) {
          for (const e of r.engines) ondo?.open(account, e);
        } else if (streams !== undefined) for (const e of r.engines) streams.open(account, e);
    }
  }

  /**
   * User stream của account trên `engine` đã subscribe xong (bot paper / không có userStreams: luôn sẵn sàng). Fill của lệnh
   * gửi trước lúc đó không bao giờ tới (SoDEX không gửi lại), và lệnh IOC khớp ngay.
   */
  #streamReady(r: Runner, engine: "spot" | "perps"): boolean {
    // Bot `multi` (DEC-439): stream của CẢ HAI leg phải sẵn sàng.
    return runnerAccounts(r).every((a) => this.#accountStreamReady(r, a, engine));
  }

  #accountStreamReady(r: Runner, account: VenueAccountRef, engine: "spot" | "perps"): boolean {
    // Bot Ondo: WS private của account đã login và Ondo đã ack `ordersPerps` + `fillsPerps` (DEC-422).
    const streams = account.venue === Venue.ondo ? this.#d.ondo?.streams : this.#d.userStreams;
    if (r.paper || streams === undefined || streams.ready(account.id, engine)) {
      this.#streamWaitSince.delete(`${account.id}:${engine}`);
      return true;
    }
    const key = `${account.id}:${engine}`;
    const now = this.#d.now();
    const since = this.#streamWaitSince.get(key) ?? now;
    this.#streamWaitSince.set(key, since);
    if (now - (this.#streamWaitLog.get(key) ?? Number.NEGATIVE_INFINITY) >= 30_000) {
      this.#streamWaitLog.set(key, now);
      const fields = { accountId: account.id, botId: r.botId, engine, waitedMs: now - since };
      // Chờ lâu (subscribe bị từ chối lặp lại, SoDEX WS lỗi): cảnh báo thật, không chỉ info.
      if (now - since >= STREAM_WAIT_WARN_MS)
        this.#d.log.warn(
          fields,
          "bot still waits for its account's user stream before opening positions",
        );
      else
        this.#d.log.info(
          fields,
          "bot waits for its account's user stream before opening positions",
        );
    }
    return false;
  }

  /**
   * Bước chiến lược có lệnh làm tăng |vị thế| (`opensPosition`, theo sổ cái trong state trước bước và lệnh giảm đang chờ)
   * trên engine mà user stream chưa sẵn sàng (người dùng chốt, DEC-303). Không bao giờ giữ: `resumed`
   * (chỉ gửi một lần sau khi trạng thái đã commit, DEC-240) và bước có pause / stop.
   */
  #opensBeforeStream(
    r: Runner,
    event: StrategyEvent,
    actions: readonly StrategyAction[],
    pending: ReadonlyMap<string, Decimal>,
  ): boolean {
    if (event.type === "resumed") return false;
    if (actions.some((a) => a.type === "pause" || a.type === "stop")) return false;
    const reducing = new Map(pending);
    for (const a of actions) {
      if (a.type !== "place") continue;
      const o = a.order;
      const key = `${o.market}:${o.side}`;
      const before = (reducing.get(key) ?? dec("0")).toString();
      if (
        !this.#streamReady(r, o.engine) &&
        opensPosition(o, positionOf(r.state, o.market, o.engine), before)
      )
        return true;
      reducing.set(key, dec(before).add(o.quantity));
    }
    return false;
  }

  /** Khối lượng còn chờ (chưa khớp) của lệnh bot đang mở trên sổ, theo `market:chiều`. */
  async #pendingReducing(r: Runner): Promise<Map<string, Decimal>> {
    const out = new Map<string, Decimal>();
    const open = await this.#d.db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          inArray(orders.status, ["open", "partially_filled", "unknown"]),
        ),
      );
    for (const o of open) {
      const key = `${o.market}:${o.side}`;
      out.set(key, (out.get(key) ?? dec("0")).add(dec(o.size).sub(o.filledSize)));
    }
    return out;
  }

  /** Dừng có trật tự: trả lease (C10). */
  async stop(): Promise<void> {
    this.#stopped = true;
    // Shard đang chạy dở: chờ xong (bước sau trong shard tự dừng vì `#stopped`), có giới hạn, rồi mới trả lease.
    await settleWithin([...this.#lanes.values()], STOP_WAIT_MS);
    this.#leaseSet.stop();
    for (const [shard, l] of this.#leases) {
      await l.lease.release();
      this.#dropShard(shard);
    }
    // Dừng êm: xoá key worker để worker kế tiếp nhận đủ phần shard ngay, không chia đôi với worker đã dừng tới khi key
    // hết hạn (`leaseTtlMs`).
    await this.#d.redis.del(`engine:worker:${this.#d.workerId}`);
  }

  /** Test: mô phỏng worker chết (không trả lease, không làm gì nữa). */
  kill(): void {
    this.#stopped = true;
    this.#leaseSet.stop();
  }

  // ---------- shards ----------

  async #manageShards(): Promise<void> {
    const { redis, workerId, leaseTtlMs, shards } = this.#d;
    await redis.set(`engine:worker:${workerId}`, String(this.#d.now()), "PX", leaseTtlMs);
    // Gia hạn lease đã giữ do timer của `LeaseSet` lo (mỗi ttl / 3, một round trip), không làm ở đây.
    this.#leaseSet.start();
    const workers = Math.max(1, (await redis.keys("engine:worker:*")).length);
    const target = Math.ceil(shards / workers);
    // Giữ quá phần của mình (sau khi có worker mới) thì trả bớt.
    while (this.#leases.size > target) {
      // Shard đang chạy dở (chờ SoDEX) không trả ở vòng này: trả khi nó xong.
      const shard = this.ownedShards.filter((x) => !this.#lanes.has(x)).at(-1);
      if (shard === undefined) break;
      await this.#leases.get(shard)?.lease.release();
      this.#dropShard(shard);
    }
    for (let shard = 0; shard < shards && this.#leases.size < target; shard += 1) {
      // Làn cũ của shard còn chạy (lease vừa mất): nhận lại khi làn đó xong (review #216 M1).
      if (this.#leases.has(shard) || this.#lanes.has(shard)) continue;
      const lease = new Lease(redis, `lease:shard:${String(shard)}`, leaseTtlMs);
      const sentAt = this.#clockMono();
      if (!(await lease.tick())) continue;
      const [row] = await this.#d.db
        .insert(shardEpochs)
        .values({ shard, epoch: 1, owner: workerId, acquiredAt: new Date(this.#d.now()) })
        .onConflictDoUpdate({
          target: shardEpochs.shard,
          set: {
            epoch: sql`${shardEpochs.epoch} + 1`,
            owner: workerId,
            acquiredAt: new Date(this.#d.now()),
          },
        })
        .returning({ epoch: shardEpochs.epoch });
      this.#leases.set(shard, { lease, epoch: row?.epoch ?? 0 });
      this.#leaseSet.add(shard, lease, sentAt);
      this.#d.log.info({ shard, epoch: row?.epoch, worker: workerId }, "shard acquired");
    }
  }

  #dropShard(shard: number): void {
    this.#leases.delete(shard);
    this.#leaseSet.delete(shard);
    for (const [id, r] of this.#runners) if (r.shard === shard) this.#runners.delete(id);
  }

  /**
   * Điều kiện "lệnh của account này" trên `orders` (DEC-422): account Ondo → `ondo_account_id` (index duy nhất
   * `orders_ondo_account_cl_ord_key`), còn lại → `sodex_account_id` như trước. Account Ondo được ghi vào `#ondoAccountIds`
   * lúc đọc snapshot, trước khi có runner, stream hay đối soát nào cho nó.
   */
  #orderAccount(accountId: string): SQL {
    return this.#ondoAccountIds.has(accountId)
      ? eq(orders.ondoAccountId, accountId)
      : eq(orders.sodexAccountId, accountId);
  }

  /**
   * Điều kiện "lệnh của runner này" trên `orders`: account duy nhất của runner, hoặc (bot `multi`, DEC-439) account của
   * một trong hai leg. clOrdID mang tiền tố của bot nên một clOrdID chỉ có ở account của đúng leg đã gửi nó.
   */
  #runnerOrders(r: Pick<Runner, "account" | "legAccounts">): SQL {
    const list = runnerAccounts(r);
    const [one] = list;
    if (list.length === 1 && one !== undefined) return this.#orderAccount(one.id);
    return or(...list.map((a) => this.#orderAccount(a.id))) ?? this.#orderAccount(r.account.id);
  }

  /** Account (ref của runner) của một dòng lệnh của runner: bot `multi` theo leg của dòng đó. */
  #rowAccount(
    r: Pick<Runner, "account" | "legAccounts">,
    o: { sodexAccountId: string | null; ondoAccountId: string | null },
  ): VenueAccountRef {
    const id = accountOf(o);
    return runnerAccounts(r).find((a) => a.id === id) ?? r.account;
  }

  /** Cột account khi ghi dòng lệnh mới của runner (DEC-422). */
  #orderAccountColumns(account: VenueAccountRef): {
    sodexAccountId: string | null;
    ondoAccountId: string | null;
  } {
    return account.venue === Venue.ondo
      ? { sodexAccountId: null, ondoAccountId: account.id }
      : { sodexAccountId: account.id, ondoAccountId: null };
  }

  /** Transaction có fencing: epoch trong DB phải đúng epoch mình giữ. */
  async #fenced<T>(f: Pick<Runner, "shard" | "epoch">, work: (tx: Db) => Promise<T>): Promise<T> {
    return this.#d.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ epoch: shardEpochs.epoch })
        .from(shardEpochs)
        .where(eq(shardEpochs.shard, f.shard))
        .for("share");
      if (row?.epoch !== f.epoch) throw new FencedError(f.shard);
      return work(tx);
    });
  }

  // ---------- bots ----------

  #hasRunners(shard: number): boolean {
    for (const r of this.#runners.values()) if (r.shard === shard) return true;
    return false;
  }

  /**
   * Đọc một lần cho cả vòng (DEC-301): account, bot + version, version chờ, builder fee, lệnh `unknown`,
   * lệnh đang mở và lệnh Volume Farm huỷ chưa xác nhận; rồi chia theo shard. Số truy vấn không phụ thuộc số shard.
   */
  async #tickSnapshot(): Promise<TickSnapshot> {
    const { db, shards } = this.#d;
    const now = this.#d.now();
    const owned = new Set(this.#leases.keys());
    const snap: TickSnapshot = {
      accounts: new Map(),
      ondoAccounts: new Map(),
      ondoOrphans: new Map(),
      multiUnpinned: new Map(),
      bots: new Map(),
      pending: new Map(),
      fees: new Map(),
      unknown: [],
      gaveUp: [],
      open: new Map(),
      unconfirmed: new Map(),
      backfill: new Map(),
      lookups: null,
      urgent: new Set(),
      newsAccess: new Map(),
    };
    if (owned.size === 0) return snap;
    const accountRows = await db
      .select({ account: sodexAccounts, key: apiKeys })
      .from(sodexAccounts)
      .innerJoin(
        apiKeys,
        and(eq(apiKeys.sodexAccountId, sodexAccounts.id), eq(apiKeys.status, "active")),
      )
      // Chỉ account SoDEX (DEC-421): account Ondo nằm ở `ondo_accounts`, nạp riêng bên dưới vào `snap.ondoAccounts`, nên
      // không bước SoDEX nào (kiểm tra builder fee, user stream SoDEX) gọi HttpGateway hay signer SoDEX cho nó.
      .where(and(eq(sodexAccounts.status, "connected"), eq(sodexAccounts.venue, Venue.sodex)));
    const shardOfAccount = new Map<string, number>();
    for (const r of accountRows) {
      const shard = shardOf(r.account.id, shards);
      if (!owned.has(shard)) continue;
      shardOfAccount.set(r.account.id, shard);
      pushTo(snap.accounts, shard, {
        venue: Venue.sodex,
        id: r.account.id,
        address: r.account.address as `0x${string}`,
        sodexAccountId: r.account.sodexAccountId,
        apiKeyId: r.key.id,
        apiKeyName: r.key.name,
      });
    }
    const sodexIds = [...shardOfAccount.keys()];
    // Account Ondo `active` (DEC-421, #675): chỉ khi `ONDO_ENABLED` bật. Shard theo `ondoShardKey` (S2, DEC-439): id account
    // SoDEX đã ghim, không thì id dòng `ondo_accounts` (cùng hàm băm, id uuid khác hẳn id SoDEX); signer kiểm fencing theo
    // đúng shard engine gửi. Khoá shard nạp cho mọi dòng (cả account không còn `active`), để lệnh / bot cũ của nó vẫn về
    // đúng shard đã ghim.
    const ondoIds: string[] = [];
    if (this.#d.ondo !== null) {
      for (const a of await db
        .select({
          id: ondoAccounts.id,
          keyId: ondoAccounts.keyId,
          last4: ondoAccounts.last4,
          environment: ondoAccounts.environment,
          status: ondoAccounts.status,
          shardSodexAccountId: ondoAccounts.shardSodexAccountId,
        })
        .from(ondoAccounts)) {
        if (a.shardSodexAccountId === null) this.#shardKeys.delete(a.id);
        else this.#shardKeys.set(a.id, a.shardSodexAccountId);
        if (a.status !== "active") continue;
        const shard = this.#shardOf(a.id);
        this.#ondoAccountIds.add(a.id);
        if (!owned.has(shard)) continue;
        shardOfAccount.set(a.id, shard);
        ondoIds.push(a.id);
        pushTo(snap.ondoAccounts, shard, {
          venue: Venue.ondo,
          id: a.id,
          keyId: a.keyId,
          last4: a.last4,
          environment: a.environment,
        });
      }
      // Bot `ondo` muốn chạy / đang chuyển trạng thái mà account không còn `active` (key đã xoá, dòng thiếu): không nạp
      // runner (không có key để ký), pause `API_KEY_DELETED` (DEC-422), không đứng mãi ở `starting`.
      for (const b of await db
        .select()
        .from(bots)
        .leftJoin(ondoAccounts, eq(ondoAccounts.id, bots.ondoAccountId))
        .where(
          and(
            eq(bots.venue, Venue.ondo),
            inArray(bots.state, [...ENGINE_ACTIVE_STATES]),
            or(isNull(ondoAccounts.id), ne(ondoAccounts.status, "active")),
          ),
        )) {
        const shard =
          b.bots.ondoAccountId === null
            ? shardOf(b.bots.id, shards)
            : this.#shardOf(b.bots.ondoAccountId);
        if (owned.has(shard)) pushTo(snap.ondoOrphans, shard, b.bots);
      }
    }
    // Bot `multi` (Hedge `two_exchanges`, DEC-439) muốn chạy / đang chuyển trạng thái, theo shard của account SoDEX: account
    // Ondo không còn `active` / dòng thiếu / công tắc Ondo tắt → nhánh mồ côi như bot `ondo` (pause `API_KEY_DELETED`, S14.1
    // mục 2 và 5); account Ondo không ghim vào đúng account SoDEX của bot → pause riêng (Q3). Không bao giờ nạp nửa bot.
    for (const b of await db
      .select({
        bot: bots,
        ondoStatus: ondoAccounts.status,
        pin: ondoAccounts.shardSodexAccountId,
      })
      .from(bots)
      .leftJoin(ondoAccounts, eq(ondoAccounts.id, bots.ondoAccountId))
      .where(and(eq(bots.venue, BotVenue.multi), inArray(bots.state, [...ENGINE_ACTIVE_STATES])))) {
      if (b.bot.sodexAccountId === null) continue;
      const shard = shardOf(b.bot.sodexAccountId, shards);
      if (!owned.has(shard)) continue;
      if (this.#d.ondo === null || b.ondoStatus !== "active")
        pushTo(snap.ondoOrphans, shard, b.bot);
      else if (b.pin !== b.bot.sodexAccountId) pushTo(snap.multiUnpinned, shard, b.bot);
    }
    // Bot của account SoDEX đã nạp, cộng bot `ondo` của account Ondo đã nạp (chỉ khi công tắc bật). Bot `ondo` không bao
    // giờ khớp account SoDEX (CHECK `bots_venue_account_ck`: `sodex_account_id` null).
    const botAccountIn = (ids: { sodex: string[]; ondo: string[] }) =>
      ids.ondo.length === 0
        ? inArray(bots.sodexAccountId, ids.sodex)
        : ids.sodex.length === 0
          ? inArray(bots.ondoAccountId, ids.ondo)
          : or(inArray(bots.sodexAccountId, ids.sodex), inArray(bots.ondoAccountId, ids.ondo));
    if (shardOfAccount.size > 0) {
      const list = await db
        .select({ bot: bots, version: botVersions })
        .from(bots)
        .innerJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
        .where(
          and(
            botAccountIn({ sodex: sodexIds, ondo: ondoIds }),
            inArray(bots.state, [...ENGINE_ACTIVE_STATES]),
          ),
        );
      // Bot `news_signal` đã pause / dừng (Stop-Keep) mà còn lệnh news đang mở hoặc lệnh SoDEX chưa xong: vẫn có runner ở
      // chế độ quản lý (#419 engine B1), để OCO / max hold / đóng lệnh không bị bỏ rơi, kể cả sau khi engine khởi động lại.
      // Cả bot đã archive (phòng thủ, #471): API chặn archive khi còn lệnh, nhưng bot lỡ archive trước bản sửa vẫn được
      // quản lý tới khi hết lệnh.
      const managed = await db
        .select({ bot: bots, version: botVersions })
        .from(bots)
        .innerJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
        .where(
          and(
            inArray(bots.sodexAccountId, sodexIds),
            eq(bots.strategy, Strategy.newsSignal),
            eq(bots.mode, "live"),
            inArray(bots.state, [BotState.paused, ...NEWS_ENDED_STATES]),
            or(
              sql`exists (select 1 from ${newsSignalTrades} t where t.bot_id = ${bots.id} and t.status in ('open', 'closing'))`,
              sql`exists (select 1 from ${orders} o where o.bot_id = ${bots.id} and o.status in ('open', 'partially_filled', 'unknown'))`,
            ),
          ),
        );
      list.push(...managed);
      const newsOwners = [
        ...new Set(
          list.filter((x) => x.bot.strategy === Strategy.newsSignal).map((x) => x.bot.userId),
        ),
      ];
      if (newsOwners.length > 0)
        for (const u of await db
          .select({ id: users.id, role: users.role, on: users.signalResearch })
          .from(users)
          .where(inArray(users.id, newsOwners)))
          snap.newsAccess.set(u.id, u.role === UserRole.team || u.on);
      for (const x of list) {
        const shard = shardOfAccount.get(x.bot.sodexAccountId ?? x.bot.ondoAccountId ?? "");
        if (shard !== undefined) pushTo(snap.bots, shard, x);
      }
      if (list.length > 0) {
        snap.fees = await this.#builderFeesOf(list.map((x) => x.bot.userId));
        // Version `pending` mới nhất của mỗi bot (DOMAIN.md mục 7.4): một truy vấn cho mọi bot, thay vì một truy vấn mỗi bot.
        const pending = await db
          .select()
          .from(botVersions)
          .where(
            and(
              inArray(
                botVersions.botId,
                list.map((x) => x.bot.id),
              ),
              eq(botVersions.status, "pending"),
            ),
          )
          .orderBy(desc(botVersions.version));
        for (const v of pending) if (!snap.pending.has(v.botId)) snap.pending.set(v.botId, v);
      }
    }
    // Lệnh SoDEX đã nhận mà đã được ghi cho người dùng (#unknownGaveUp, Decisions bền) thì không đọc lại mỗi vòng (danh
    // sách không lớn dần mãi). Không bỏ theo tuổi: lệnh chưa được ghi thì vẫn được tra tiếp, kể cả sau khởi động lại.
    snap.unknown = (
      await db
        .select()
        .from(orders)
        .where(
          and(
            eq(orders.status, "unknown"),
            lt(orders.submittedAt, new Date(now - RECONCILE_AFTER_MS)),
            or(
              and(isNull(orders.sodexOrderId), isNull(orders.venueOrderId)),
              isNull(orders.unknownGaveUpAt),
            ),
          ),
        )
    ).filter((o) => owned.has(this.#shardOf(accountOf(o))));
    snap.gaveUp = (
      await db
        .select({ order: orders })
        .from(orders)
        .innerJoin(bots, eq(bots.id, orders.botId))
        .where(
          and(
            eq(orders.status, "unknown"),
            isNotNull(orders.unknownGaveUpAt),
            isNull(orders.doneFedAt),
            // Chỉ lệnh đã được xác nhận không còn trên SoDEX (`#farmGaveUp` cần mốc này, thiếu thì không làm gì; #437).
            isNotNull(orders.missingConfirmedAt),
            ne(bots.strategy, Strategy.volumeFarm),
            // Chỉ bot còn runner: đang chạy / chuyển trạng thái / pause, và bot `news_signal` đã dừng còn lệnh (chế độ quản
            // lý, #419 B1). Bot đã dừng hẳn không còn ai chờ `orderDone` (#437).
            or(
              inArray(bots.state, [...ENGINE_ACTIVE_STATES, BotState.paused]),
              and(
                eq(bots.strategy, Strategy.newsSignal),
                inArray(bots.state, [...NEWS_ENDED_STATES]),
              ),
            ),
          ),
        )
    )
      .map((x) => x.order)
      .filter((o) => owned.has(this.#shardOf(accountOf(o))));
    // Chỉ lệnh của bot thật: lệnh paper không bao giờ được đối soát với SoDEX (DEC-105).
    const open = await db
      .select({ order: orders })
      .from(orders)
      .innerJoin(bots, eq(bots.id, orders.botId))
      .where(
        and(
          eq(bots.mode, "live"),
          inArray(orders.status, ["open", "partially_filled"]),
          lt(orders.submittedAt, new Date(now - RECONCILE_AFTER_MS)),
        ),
      )
      .orderBy(orders.submittedAt);
    for (const { order } of open) {
      const shard = this.#shardOf(accountOf(order));
      if (owned.has(shard)) pushTo(snap.open, shard, order);
    }
    // Lệnh Volume Farm DRIFT tự huỷ nhưng chưa xác nhận: có thể đã khớp ngay trước lúc huỷ.
    const unconfirmed = await db
      .select({ order: orders })
      .from(orders)
      .innerJoin(bots, eq(bots.id, orders.botId))
      .where(
        and(
          eq(orders.status, "cancelled"),
          eq(bots.mode, "live"),
          eq(bots.strategy, Strategy.volumeFarm),
          isNull(orders.reconciledAt),
          gt(orders.submittedAt, new Date(now - UNCONFIRMED_CANCEL_MS)),
        ),
      );
    for (const { order } of unconfirmed) {
      const shard = this.#shardOf(accountOf(order));
      if (owned.has(shard)) pushTo(snap.unconfirmed, shard, order);
    }
    // Đọc ứng viên lưới an toàn tối đa mỗi MAKER_BACKFILL_MS (nhịp đọc lịch sử khớp của lệnh nghi ngờ), trừ khi có khoảng
    // trống stream đã qua thời gian chờ (đọc một lần mỗi khoảng trống).
    // Khoảng trống đã đọc ứng viên một lần thì thôi (không đọc lại mỗi vòng trong suốt khoảng trống).
    const gapsDue = [...this.#streamGaps].filter(
      ([key, at]) =>
        now - at >= BACKFILL_TRADE_GRACE_MS &&
        now - at < STREAM_GAP_MS &&
        this.#gapCandidatesRead.get(key) !== at,
    );
    if (gapsDue.length > 0 || now - this.#backfillReadAt >= MAKER_BACKFILL_MS) {
      this.#backfillReadAt = now;
      for (const [key, at] of gapsDue) this.#gapCandidatesRead.set(key, at);
      for (const order of await this.#backfillCandidates(now))
        pushTo(snap.backfill, this.#shardOf(accountOf(order)), order);
    }
    // Account còn lệnh bot thật mở / `unknown`: user stream giữ mở dù bot không còn runner (đã Stop).
    const refs = new Map<string, VenueAccountRef>(
      [...snap.accounts.values(), ...snap.ondoAccounts.values()].flat().map((a) => [a.id, a]),
    );
    const streams = new Map<string, { account: VenueAccountRef; engines: Set<"spot" | "perps"> }>();
    for (const o of [...[...snap.open.values()].flat(), ...snap.unknown]) {
      const account = refs.get(accountOf(o));
      if (account === undefined) continue;
      const cur = streams.get(account.id) ?? { account, engines: new Set() };
      cur.engines.add(o.engine);
      streams.set(account.id, cur);
    }
    this.#orderStreams = streams;
    return snap;
  }

  /**
   * Đọc lại các dòng lệnh của snapshot ngay trước khi xử lý (một truy vấn): giữ dòng mới nhất, bỏ dòng đã đổi trạng thái
   * từ lúc chụp (user stream / bước khác đã cập nhật) để không xử lý theo số cũ.
   */
  async #fresh(list: readonly OrderRow[]): Promise<OrderRow[]> {
    if (list.length === 0) return [];
    const rows = await this.#d.db
      .select()
      .from(orders)
      .where(
        inArray(
          orders.id,
          list.map((o) => o.id),
        ),
      );
    const byId = new Map(rows.map((o) => [o.id, o]));
    return list.flatMap((o) => {
      const f = byId.get(o.id);
      return f?.status === o.status ? [f] : [];
    });
  }

  async #syncBots(shard: number, snap: TickSnapshot): Promise<void> {
    const held = this.#leases.get(shard);
    if (held === undefined) return;
    await this.#pauseOndoOrphans(shard, held.epoch, snap.ondoOrphans.get(shard) ?? []);
    await this.#pauseOndoOrphans(shard, held.epoch, snap.multiUnpinned.get(shard) ?? [], true);
    const accounts: VenueAccountRef[] = [
      ...(snap.accounts.get(shard) ?? []),
      ...(snap.ondoAccounts.get(shard) ?? []),
    ];
    if (accounts.length === 0) return;
    const list = snap.bots.get(shard) ?? [];
    const fees = snap.fees;
    for (const { bot: snapped, version } of list) {
      // Trạng thái chuyển tiếp (pausing / resuming / stopping) có thể đã đổi từ lúc chụp: đọc lại dòng bot đó.
      const bot = TRANSITIONAL.has(snapped.state) ? await this.#botRow(snapped.id) : snapped;
      if (bot === undefined) continue;
      // Bot `news_signal` ở chế độ quản lý (paused / stopped còn lệnh mở, #419 engine B1) cũng có runner.
      const newsManaged =
        bot.strategy === Strategy.newsSignal &&
        (bot.state === BotState.paused || NEWS_ENDED_STATES.includes(bot.state));
      if (!ENGINE_ACTIVE_STATES.includes(bot.state) && !newsManaged) continue;
      // Bot `ondo` chỉ khớp account Ondo, bot `sodex` chỉ khớp account SoDEX (DEC-422). Bot `multi` (DEC-439): account
      // SoDEX của bot, và chỉ khi account Ondo của bot cũng đã nạp ở CÙNG shard (đã ghim vào đúng account SoDEX này, S2 /
      // Q3); thiếu thì không nạp (snapshot đã đưa bot vào nhánh pause).
      const account = accounts.find((a) =>
        a.venue === Venue.ondo
          ? bot.venue === Venue.ondo && a.id === bot.ondoAccountId
          : (bot.venue === Venue.sodex || bot.venue === BotVenue.multi) &&
            a.id === bot.sodexAccountId,
      );
      if (account === undefined) continue;
      const ondoLeg =
        bot.venue === BotVenue.multi
          ? accounts.find(
              (a): a is OndoAccountRef =>
                a.venue === Venue.ondo &&
                a.id === bot.ondoAccountId &&
                this.#shardKeys.get(a.id) === account.id,
            )
          : undefined;
      if (bot.venue === BotVenue.multi && ondoLeg === undefined) continue;
      let r = this.#runners.get(bot.id);
      if (r === undefined) {
        // Cùng khoá với fill tới khi chưa có runner: fill đó không ghi sổ cái đã lưu trong lúc #load đang đọc nó, mà chờ
        // runner rồi đi qua chiến lược (DEC-303).
        r = await this.#withBotLock(bot.id, async () => {
          const loaded = await this.#load(bot, version, account, shard, held.epoch, ondoLeg);
          // Lease mất / đổi epoch trong lúc nạp: không thêm runner mang epoch cũ (review #216 M1).
          if (this.#leases.get(shard)?.epoch !== held.epoch) return undefined;
          if (loaded !== undefined) this.#runners.set(bot.id, loaded);
          return loaded;
        });
        if (r === undefined) continue;
      }
      // Volume Farm nạp lại (khởi động lại, Resume sau pause) mà còn cảnh báo lệch: sửa sổ cái từ fill của chính lệnh bot
      // TRƯỚC bước chiến lược đầu tiên, để Resume không gửi lệnh theo sổ cái sai (#239: 30 lệnh bán reduce-only). Chưa đọc
      // được vị thế thì thử lại ở mỗi vòng (`repairPending`, v2.12.1: prod 01a1ebcb đọc lỗi RATE_LIMITED rồi vẫn chạy).
      // Chỉ khi bot sẽ chạy (đang chạy / đang Resume): nhận fill có thể đặt stop trên SoDEX, không bao giờ làm việc đó
      // khi bot đang pause / dừng (review #248 minor 2).
      // Resume một runner còn giữ khi pause cũng kiểm tra lại trước khi chạy (một lần cho mỗi lần Resume).
      if (bot.state !== BotState.resuming) r.resumeRepaired = false;
      else if (
        r.strategy === Strategy.volumeFarm &&
        !r.paper &&
        r.positionMismatch.size > 0 &&
        !r.resumeRepaired &&
        r.repairPending === null
      ) {
        const now = this.#d.now();
        r.repairPending = { since: now, logged: false, nextAt: now, attempts: 0 };
      }
      // Theo nhịp (REPAIR_BACKOFF_MS / `retryAfterMs`), không bao giờ ngủ trong vòng đồng bộ (review #253).
      if (
        r.repairPending !== null &&
        this.#d.now() >= r.repairPending.nextAt &&
        (bot.state === BotState.running || bot.state === BotState.resuming)
      )
        await this.#repairOnLoad(r);
      // Team đổi builder fee của user (DEC-159): lệnh mới dùng mức mới ngay, chiến lược tính phí theo mức mới.
      const rate = builderFeeRateFor(bot.strategy, fees.get(bot.userId));
      if (rate !== r.builderRate) {
        r.builderRate = rate;
        if (this.#d.feeRate === undefined) {
          const route = { account: r.account, paper: r.paper };
          r.ctx = {
            ...r.ctx,
            feeRate: this.#feeRateOf(bot, r.config, r.ctx.rules, route, rate),
            takerFeeRate: this.#feeRateOf(bot, r.config, r.ctx.rules, route, rate, true),
          };
        }
      }
      // Key `active` mới nhất của account (Renew key, DEC-59): runner dùng key mới ngay, không cần nạp lại bot. Key mới thì
      // bỏ nấc chờ huỷ của key cũ (DEC-310).
      if (keyOf(r.account) !== keyOf(account)) {
        this.#cancelBackoff.delete(account.id);
        this.#cancelRetryAt.delete(r.botId);
      }
      r.account = r.paper && account.venue === Venue.sodex ? { ...account, paper: true } : account;
      // Bot `multi`: key mới của cả hai leg, sửa tại chỗ bảng account mà `MultiVenueGateway` đọc.
      if (r.legAccounts !== undefined)
        for (const [m, a] of Object.entries(r.legAccounts)) {
          const next = a.venue === Venue.ondo ? ondoLeg : account;
          if (next?.venue !== a.venue) continue;
          if (keyOf(a) !== keyOf(next)) this.#cancelBackoff.delete(next.id);
          r.legAccounts[m] = next;
        }
      if (r.strategy === Strategy.newsSignal) {
        // Quyền của chủ bot đọc lại mỗi vòng: mất quyền / công tắc tắt thì chỉ còn quản lý lệnh đang mở (#419 engine B1).
        r.newsEntries =
          this.#d.newsSignalBots && (snap.newsAccess.get(bot.userId) ?? false) && r.newsNarrow;
        // Chế độ quản lý của bot đã dừng: hết lệnh news đang mở và lệnh SoDEX chờ thì bỏ runner.
        if (NEWS_ENDED_STATES.includes(bot.state)) {
          if (!newsHasOpen(r.state)) this.#runners.delete(r.botId);
          continue;
        }
        // Bot news đang pause áp version ngay (#469, lệch có chủ ý so với "áp khi Resume"): áp không huỷ lệnh nào, không có
        // tín hiệu nào lúc pause, nên kết quả với người dùng như nhau, và "Applying v{n}…" không treo suốt lúc pause.
        if (bot.state === BotState.paused) {
          if (r.repairPending === null)
            await this.#applyPendingVersion(r, newsVersionTarget(r, snap, version), bot.state);
          continue;
        }
      }
      // Chưa kiểm tra xong sổ cái: không áp version mới (review #253 minor 2), vòng sau áp.
      if (r.repairPending === null)
        await this.#applyPendingVersion(
          r,
          r.strategy === Strategy.newsSignal
            ? newsVersionTarget(r, snap, version)
            : snap.pending.get(r.botId),
          bot.state,
        );
      if (bot.state === BotState.pausing) {
        await this.#transition(r, EngineEvent.confirmedPaused, null);
        // Bot `news_signal`: runner chạy tiếp ở chế độ quản lý (`MANAGED_WHILE_PAUSED`); chiến lược thôi mở lệnh mới.
        if (r.strategy === Strategy.newsSignal)
          await this.#feed(r, { type: "paused", at: this.#d.now() });
      } else if (
        bot.state === BotState.starting &&
        r.strategy === Strategy.newsSignal &&
        r.newsEntries &&
        r.engines.every((x) => this.#streamReady(r, x))
      ) {
        // Bot `news_signal` không có lệnh đầu tiên để SoDEX ack: Running ngay khi stream Perps sẵn sàng (PM chốt engine B
        // điểm 4: event "Running", why null). Đòn bẩy đặt theo từng tín hiệu.
        if (!(await this.#leaseConfirmed(shard))) continue;
        r.awaitingFirstAck = false;
        await this.#transition(r, EngineEvent.confirmedRunning, null);
        // Start lại bot đã dừng (DEC-86, runner hoặc state đã lưu còn dấu Stop / Pause của lần trước): chiến lược nhận
        // tín hiệu từ lúc này (#469).
        await this.#feed(r, { type: "resumed", at: this.#d.now(), prices: {} });
      } else if (
        bot.state === BotState.resuming &&
        r.engines.every((x) => this.#streamReady(r, x))
      ) {
        // Resume chờ user stream của các engine bot giao dịch (bot có thể là bot duy nhất của account, stream vừa mở): bot
        // dựng lại lệnh ngay khi chạy lại.
        // Lease chưa xác nhận: chưa xác nhận Running (bot giữ `resuming`, vòng sau thử lại), để `resumed` không bị bỏ sau
        // khi trạng thái đã commit.
        if (!(await this.#leaseConfirmed(shard))) continue;
        // Chưa kiểm tra xong sổ cái (đọc vị thế lỗi): giữ `resuming`, vòng sau thử lại; không Running, không `resumed`.
        if (r.repairPending !== null) continue;
        await this.#transition(r, EngineEvent.confirmedRunning, null);
        // Bot `multi`: theo dõi sàn lại từ lúc Resume (giá chưa tới ngay sau Resume không bị coi là sàn chết).
        if (r.legAccounts !== undefined) r.watchSince = this.#d.now();
        // Chiến lược tự pause (halted) chạy tiếp từ sổ cái và vị thế thật, dựng lại lệnh (DEC-240).
        const prices = Object.fromEntries(
          this.#marketsOf(r.market, r.config).flatMap((m) => {
            const p = this.#lastPrice.get(m);
            return p === undefined ? [] : [[m, p] as const];
          }),
        );
        await this.#feed(r, { type: "resumed", at: this.#d.now(), prices });
      }
      // Stop của người dùng: đóng vị thế của bot nếu họ chọn ở hộp thoại Stop (DEC-81).
      else if (bot.state === BotState.stopping) await this.#stopBot(r, null, bot.closeOnStop);
    }
  }

  /**
   * Chỗ DUY NHẤT chọn cổng đặt lệnh theo `mode` và `venue` của bot (DEC-105, DEC-421). Bot paper nhận PaperGateway và
   * account có cờ `paper`, nên kể cả khi bị gọi nhầm, HttpGateway cũng từ chối. Thiếu PaperGateway thì không chạy bot
   * paper. Bot `ondo` (#675): chỉ `live`, chỉ khi `ONDO_ENABLED` bật, nhận OndoGateway với account Ondo; không có bot
   * paper trên Ondo. Công tắc tắt thì không nạp, không gửi gì. Bot `sodex` không bao giờ nhận OndoGateway và ngược lại.
   */
  #gatewayFor(
    mode: string,
    venue: string,
    account: VenueAccountRef,
    /**
     * Bot `multi` (Hedge `two_exchanges`, DEC-439): account Ondo đã ghim, bảng market → sàn, bot (ngữ cảnh SoDEX Debugger)
     * và bảng account theo market mà runner giữ (đổi key sửa tại chỗ).
     */
    multi?: {
      botId: string;
      venues: ReadonlyMap<string, MultiVenue>;
      legAccounts: Record<string, VenueAccountRef>;
    },
  ): { gateway: Gateway<VenueAccountRef>; account: VenueAccountRef; paper: boolean } | null {
    // Bot `multi`: chỉ `live`, chỉ khi `ONDO_ENABLED` bật; leg SoDEX qua HttpGateway, leg Ondo qua OndoGateway, mỗi leg với
    // account của chính nó (`MultiVenueGateway`). Không có bot paper hai sàn.
    if (venue === BotVenue.multi) {
      if (mode !== "live" || this.#d.ondo === null || multi === undefined) return null;
      if (account.venue !== Venue.sodex) return null;
      const marketOf = (v: MultiVenue) =>
        [...multi.venues].find(([m, x]) => x === v && multi.legAccounts[m]?.venue === v)?.[0];
      const sodexMarket = marketOf(Venue.sodex);
      const ondoMarket = marketOf(Venue.ondo);
      if (sodexMarket === undefined || ondoMarket === undefined) return null;
      const ondoAccount = multi.legAccounts[ondoMarket];
      if (ondoAccount?.venue !== Venue.ondo) return null;
      // Mỗi cổng bọc riêng: lời gọi Ondo mang id account Ondo cho SoDEX Debugger / log, lời gọi SoDEX mang id account SoDEX.
      const sodexGateway = withBotCallContext(this.#sodexGateway(), multi.botId, account.id);
      const ondoGateway = withBotCallContext(this.#d.ondo.gateway, multi.botId, ondoAccount.id);
      const legAccounts = multi.legAccounts;
      const gateway = new MultiVenueGateway(
        () => {
          const s = legAccounts[sodexMarket];
          const o = legAccounts[ondoMarket];
          if (s?.venue !== Venue.sodex || o?.venue !== Venue.ondo)
            throw new Error("multi-venue bot lost a leg account");
          return {
            sodex: { gateway: sodexGateway, account: s },
            ondo: { gateway: ondoGateway, account: o },
          };
        },
        multi.venues,
        (v, outcome) => {
          const a = legAccounts[v === Venue.ondo ? ondoMarket : sodexMarket];
          if (a !== undefined) this.#noteRest(a.id, outcome);
        },
      );
      return { gateway, account, paper: false };
    }
    if (venue === Venue.ondo && account.venue === Venue.ondo) {
      if (mode !== "live" || this.#d.ondo === null) return null;
      return { gateway: this.#ondoGateway(), account, paper: false };
    }
    if (venue !== Venue.sodex || account.venue !== Venue.sodex) return null;
    if (mode === "live") return { gateway: this.#sodexGateway(), account, paper: false };
    if (mode === "paper" && this.#d.paper !== undefined)
      return {
        gateway: this.#d.paper,
        account: { ...account, paper: true },
        paper: true,
      };
    return null;
  }

  /**
   * Cổng SoDEX dưới kiểu chung của runner. HttpGateway chỉ khai báo account SoDEX; runner chỉ đưa nó account SoDEX (chọn ở
   * `#gatewayFor` / `#gatewayOf`) và HttpGateway còn tự từ chối account khác sàn lúc chạy (`VenueRefusedError`).
   */
  #sodexGateway(): Gateway<VenueAccountRef> {
    return this.#d.gateway;
  }

  /** Cổng Ondo dưới kiểu chung của runner; OndoGateway tự từ chối account SoDEX lúc chạy. Chỉ gọi khi `#d.ondo` có. */
  #ondoGateway(): Gateway<VenueAccountRef> {
    if (this.#d.ondo === null) throw new Error("Ondo is not enabled");
    return this.#d.ondo.gateway;
  }

  /**
   * Cổng thật của một account cho các bước đối soát không đi qua runner (lệnh đang mở, `unknown`, lưới an toàn fill): Ondo
   * → OndoGateway, SoDEX → HttpGateway (#675). Account Ondo chỉ có trong snapshot khi công tắc bật.
   */
  #gatewayOf(account: VenueAccountRef): Gateway<VenueAccountRef> {
    return account.venue === Venue.ondo ? this.#ondoGateway() : this.#sodexGateway();
  }

  /**
   * Bot `ondo` mà account Ondo không còn `active` (key đã xoá / dòng thiếu, DEC-422): pause `API_KEY_DELETED` như bot SoDEX
   * mất key, không để đứng mãi ở `starting`. Bỏ runner nếu còn (không còn key để ký). Bot đang `stopping` không pause được
   * (`applyReason` trả null): giữ nguyên, log; dead man's switch của Ondo huỷ lệnh đang nằm sổ khi WS không login được nữa.
   */
  /**
   * Stop của bot Ondo (#675): sau khi huỷ từng lệnh bot biết, huỷ thêm mọi lệnh của các market của bot bằng
   * `cancelAllOrders({market})`, để lệnh `unknown` đã vào sổ (chưa đối soát xong) cũng bị gỡ. Mỗi market Ondo chỉ một bot
   * team đang chạy (DEC-421), nên huỷ theo market chỉ chạm lệnh của chính bot này. Một lần mỗi lần Stop (bot giữ `stopping`
   * qua nhiều vòng khi chờ đối soát). Kết quả không rõ / lỗi chỉ ghi log: lệnh bot biết vẫn đi qua huỷ từng lệnh và đối soát.
   */
  async #ondoStopSweep(r: Runner): Promise<void> {
    const leg = this.#ondoLeg(r);
    if (leg === null || this.#d.ondo === null) return;
    if (this.#ondoSwept.has(r.botId)) return;
    this.#ondoSwept.add(r.botId);
    const { account, markets } = leg;
    try {
      const res = await this.#d.ondo.gateway.cancelMarkets(account, markets, {
        shard: r.shard,
        epoch: r.epoch,
      });
      const failed = res.filter((x) => x.outcome !== "ok");
      if (failed.length > 0)
        this.#d.log.warn(
          {
            botId: r.botId,
            markets: failed.map((x) => x.market),
            outcomes: failed.map((x) => x.outcome),
          },
          "ondo cancel-all on stop not confirmed for some markets",
        );
    } catch (error) {
      if (error instanceof FencedError) throw error;
      this.#d.log.warn({ err: error, botId: r.botId }, "ondo cancel-all on stop failed");
    }
  }

  /**
   * Vị thế thật của account trên market đã về 0 chưa (DEC-435, nhánh native stop của #reconcileOpen): `true` = không còn
   * vị thế, `false` = còn, null = đọc lỗi / hết ngân sách tra lệnh thường (LOOKUP_BUDGET, DEC-310). Một lần đọc account
   * state mỗi account mỗi vòng (cache theo `now` của vòng).
   */
  async #stopPositionFlat(
    account: VenueAccountRef,
    market: string,
    now: number,
  ): Promise<boolean | null> {
    let cached = this.#flatCache.get(account.id);
    if (cached?.at !== now) {
      if (this.#lookupUsed(now) + ACCOUNT_READ_WEIGHT > this.#d.lookupBudget) return null;
      this.#lookupLog.push({ at: now, weight: ACCOUNT_READ_WEIGHT });
      try {
        cached = { at: now, positions: await this.#gatewayOf(account).readPositions(account) };
      } catch (error) {
        if (error instanceof FencedError) throw error;
        this.#d.log.warn(
          { err: error, accountId: account.id, market },
          "could not read the position to confirm a native stop ended",
        );
        return null;
      }
      this.#flatCache.set(account.id, cached);
    }
    const size = cached.positions.get(market)?.size;
    return size === undefined || dec(size).isZero();
  }

  /**
   * Native stop không thấy trên SoDEX mà vị thế còn (DEC-435 S2): đếm lần; quá NATIVE_STOP_MISSING.tries lần hoặc
   * NATIVE_STOP_MISSING.ms thì chuyển `unknown` (#reconcile đối soát tiếp, quy tắc 1.7) và bật Needs attention cho bot.
   */
  async #nativeStopMissing(
    shard: number,
    epoch: number,
    account: VenueAccountRef,
    o: typeof orders.$inferSelect,
    now: number,
  ): Promise<void> {
    const seen = this.#stopMissing.get(o.id) ?? { first: now, tries: 0 };
    seen.tries += 1;
    this.#stopMissing.set(o.id, seen);
    if (seen.tries < NATIVE_STOP_MISSING.tries && now - seen.first < NATIVE_STOP_MISSING.ms) return;
    this.#stopMissing.delete(o.id);
    await this.#fenced({ shard, epoch }, async (tx) => {
      await tx.update(orders).set({ status: "unknown" }).where(eq(orders.id, o.id));
      await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, o.botId));
      await tx.insert(botEvents).values({
        botId: o.botId,
        type: "error",
        decision: "Stop loss not found",
        why: `DeskLabs can't find this bot's stop loss on ${exchangeName(account)} while the ${o.market} position is still open. Check your position and open orders on ${exchangeName(account)}.`,
        occurredAt: new Date(now),
      });
    });
    this.#d.log.warn(
      { botId: o.botId, clOrdID: o.clOrdId, tries: seen.tries },
      "native stop missing while the position is open; marked unknown and flagged",
    );
  }

  /**
   * Sổ cái của bot khác vị thế thật lúc Stop đóng vị thế (DEC-435 B1): log, bật Needs attention, một dòng Decisions mỗi
   * lần Stop.
   */
  async #closeMismatch(r: Runner, ledger: string, real: string, size: string): Promise<void> {
    this.#d.log.warn(
      { botId: r.botId, market: r.market, ledger, real, close: size },
      "stop close: the bot ledger differs from the real SoDEX position; clamped",
    );
    if (r.stopMismatch === true) return;
    r.stopMismatch = true;
    const ex = exchangeName(r.account);
    const done = dec(size).isZero()
      ? "DeskLabs did not send a close order"
      : `DeskLabs closed ${dec(size).abs().toString()} at market`;
    await this.#fenced(r, async (tx) => {
      await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, r.botId));
      await tx.insert(botEvents).values({
        botId: r.botId,
        type: "error",
        decision: `Position differs from ${ex}`,
        why: `This bot's ledger shows ${ledger} ${r.market}, but ${ex} shows ${real}. ${done}. Check your ${r.market} position on ${ex}.`,
        occurredAt: new Date(this.#d.now()),
      });
    });
  }

  /** Bot tiền thật trên SoDEX (không paper, không Ondo), trừ `news_signal` (Stop đi qua chiến lược). */
  #sodexLive(r: Runner): boolean {
    return r.account.venue === Venue.sodex && !r.paper && r.strategy !== Strategy.newsSignal;
  }

  /**
   * Stop của bot SoDEX đã quá hạn chờ (DEC-435 B2): STOP_GIVE_UP_MS tính từ lần `#stopBot` đầu tiên của runner, hoặc key
   * không ký được (bỏ cuộc ngay).
   */
  #stopExpired(r: Runner): boolean {
    return (
      r.stopKeyBroken === true || this.#d.now() - (r.stopSince ?? this.#d.now()) >= STOP_GIVE_UP_MS
    );
  }

  /**
   * Bỏ cuộc chờ sổ sạch / đọc vị thế khi Stop (DEC-435 B2), một lần mỗi lần Stop: bật Needs attention, ghi một dòng
   * Decisions và báo team (`close_failed`), như `#closeFailed`. Caller kết thúc Stop sau đó.
   */
  async #stopGaveUp(r: Runner, detail: string): Promise<void> {
    if (r.stopGaveUp === true) return;
    r.stopGaveUp = true;
    // Bot `multi` (H6f #731): nêu cả hai sàn và market của từng leg, vì một trong hai sàn có thể là nơi chưa xác nhận được.
    const legs =
      r.legAccounts === undefined
        ? [{ market: r.market, account: r.account }]
        : Object.entries(r.legAccounts).map(([market, account]) => ({ market, account }));
    const ex = [...new Set(legs.map((l) => exchangeName(l.account)))].join(" and ");
    const where = legs
      .map((l) => `${l.market} position on ${exchangeName(l.account)}`)
      .join(" and ");
    await this.#fenced(r, async (tx) => {
      await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, r.botId));
      await tx.insert(botEvents).values({
        botId: r.botId,
        type: "error",
        decision: "Couldn't confirm the stop",
        why: `DeskLabs couldn't confirm that this bot's orders and position on ${ex} are settled (${detail}). Check your open orders and ${where}.`,
        occurredAt: new Date(this.#d.now()),
      });
      await tx.insert(outbox).values(
        teamIncidentRow({
          kind: "close_failed",
          botId: r.botId,
          market: r.market,
          detail: `stop gave up waiting: ${detail}`,
        }),
      );
    });
    this.#d.log.warn({ botId: r.botId, detail }, "stop gave up waiting for a clean book");
  }

  /**
   * Cặp (market, engine) mà bot từng gửi lệnh (dòng `orders` của bot), cho lần đọc lệnh mở khi Stop (DEC-435 S3): Funding
   * Arb có market Spot và Perps khác nhau, Copy Trade chỉ đọc market đã thật sự giao dịch.
   */
  async #orderPairs(r: Runner): Promise<{ market: string; engine: "spot" | "perps" }[]> {
    const rows = await this.#d.db
      .selectDistinct({ market: orders.market, engine: orders.engine })
      .from(orders)
      .where(eq(orders.botId, r.botId));
    return rows;
  }

  /**
   * Kiểm tra cuối khi Stop bot SoDEX (DEC-435, #719). `true` khi: (1) DeskLabs không còn dòng `orders` open /
   * partially_filled của bot (lệnh huỷ gặp OrderNotFound đã được #reconcileOpen ghi trạng thái cuối, fill đã vào sổ cái);
   * (2) một lần đọc lệnh mở thật trên SoDEX (mỗi cặp market × engine bot từng gửi lệnh) không còn lệnh mang tiền tố
   * clOrdID của bot. Lệnh còn nằm sổ mà DeskLabs không còn coi là mở (ví dụ stop loss bị ghi nhầm `cancelled`) thì huỷ
   * thẳng theo clOrdID, bật Needs attention và báo team (S5: fill của nó, nếu có, không vào sổ cái tự động). Còn lệnh /
   * đọc lỗi / chưa tới nhịp (SODEX_FINAL_CHECK_MS) / hết ngân sách khẩn (DEC-310): `false`, bot giữ `stopping`. Cổng
   * không có `openOrdersOf` thì chỉ kiểm tra (1). Dùng được cho mọi runner SoDEX (nhiều market / engine).
   */
  async #sodexStopClean(r: Runner): Promise<boolean> {
    const left = await this.#d.db
      .select({ clOrdId: orders.clOrdId, status: orders.status })
      .from(orders)
      .where(and(eq(orders.botId, r.botId), inArray(orders.status, ["open", "partially_filled"])));
    if (left.length > 0) {
      this.#d.log.info(
        { botId: r.botId, clOrdIDs: left.map((o) => o.clOrdId) },
        "stop waits: orders of the bot are not reconciled yet",
      );
      return false;
    }
    const now = this.#d.now();
    const last = this.#sodexFinalAt.get(r.botId);
    if (last !== undefined && now - last < SODEX_FINAL_CHECK_MS) return false;
    this.#sodexFinalAt.set(r.botId, now);
    const read = r.gateway.openOrdersOf?.bind(r.gateway);
    if (read === undefined) return true;
    // Bot `multi`: chỉ market của leg SoDEX; leg Ondo quét ở `#ondoFinalSweep` (account Ondo, market Ondo).
    const pairs = (await this.#orderPairs(r)).filter(
      (q) => accountFor(r, q.market).venue === Venue.sodex,
    );
    if (pairs.length === 0) return true;
    const weight = pairs.length * ACCOUNT_READ_WEIGHT;
    if (this.#urgentUsed(now) + weight > URGENT_LOOKUP_BUDGET.weight) {
      this.#d.log.info({ botId: r.botId }, "stop waits: urgent read budget used up");
      return false;
    }
    this.#urgentLog.push({ at: now, weight });
    const prefix = clOrdPrefix(r.botId);
    const found: { clOrdID: string; market: string; engine: "spot" | "perps" }[] = [];
    try {
      for (const q of pairs)
        for (const o of await read(r.account, q, { urgent: true }))
          if (o.clOrdID.startsWith(prefix)) found.push(o);
    } catch (error) {
      if (error instanceof FencedError) throw error;
      this.#d.log.warn(
        { err: error, botId: r.botId },
        "could not read open SoDEX orders on stop; the bot stays stopping and reads again",
      );
      return false;
    }
    if (found.length === 0) return true;
    this.#d.log.warn(
      { botId: r.botId, clOrdIDs: found.map((x) => x.clOrdID) },
      "sodex final check on stop: the bot still has open orders; cancelling them",
    );
    const split = this.#cancelSplit(r, found, now);
    if (split.send.length === 0) return false;
    let results: CancelResult[] = [];
    try {
      results = await r.gateway.cancel(r.account, split.send, { shard: r.shard, epoch: r.epoch });
      this.#noteRunnerCancelResults(r, split.send, results);
      const notSent = cancelNotSentOf(results);
      if (notSent !== null && KEY_BROKEN.has(notSent.code)) r.stopKeyBroken = true;
      this.#d.log.info(
        { botId: r.botId, results: results.map((x) => [x.clOrdID, x.outcome] as const) },
        "sodex final check cancel results",
      );
    } catch (error) {
      if (error instanceof FencedError) throw error;
      if (error instanceof NotSentError && KEY_BROKEN.has(error.code)) r.stopKeyBroken = true;
      this.#d.log.warn({ err: error, botId: r.botId }, "sodex final check cancel failed");
    }
    // S5: lệnh DeskLabs đã thôi theo dõi mà còn nằm sổ. Fill trước đó (nếu có) không tự vào sổ cái: báo người dùng / team.
    const ex = exchangeName(r.account);
    await this.#fenced(r, async (tx) => {
      await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, r.botId));
      await tx.insert(botEvents).values({
        botId: r.botId,
        type: "error",
        decision: "Cancelled an order DeskLabs had lost track of",
        why: `${String(found.length)} order(s) of this bot were still open on ${ex} while stopping; DeskLabs cancelled them. Check your ${r.market} position on ${ex}.`,
        occurredAt: new Date(now),
      });
      await tx.insert(outbox).values(
        teamIncidentRow({
          kind: "orphan_cancelled",
          botId: r.botId,
          market: r.market,
          detail: `stop sweep: ${found.map((x) => `${x.clOrdID}=${results.find((y) => y.clOrdID === x.clOrdID)?.outcome ?? "not_sent"}`).join(", ")}`,
        }),
      );
    });
    // Đọc lại ở lần sau (sau SODEX_FINAL_CHECK_MS), kể cả khi huỷ báo `ok`: chỉ kết thúc khi một lần đọc thấy sổ sạch.
    return false;
  }

  /**
   * Vị thế thật (có dấu) của account SoDEX trên market, dùng để KẸP lệnh đóng của Stop (DEC-435 B1). Null khi đọc lỗi /
   * hết ngân sách khẩn (caller giữ `stopping`, quy tắc 1.7 và 1.8).
   */
  async #sodexPosition(r: Runner, market: string): Promise<string | null> {
    const now = this.#d.now();
    if (this.#urgentUsed(now) + ACCOUNT_READ_WEIGHT > URGENT_LOOKUP_BUDGET.weight) {
      this.#d.log.info({ botId: r.botId }, "stop waits: urgent read budget used up");
      return null;
    }
    this.#urgentLog.push({ at: now, weight: ACCOUNT_READ_WEIGHT });
    try {
      const positions = await r.gateway.readPositions(r.account, { urgent: true });
      return positions.get(market)?.size ?? "0";
    } catch (error) {
      if (error instanceof FencedError) throw error;
      this.#d.log.warn(
        { err: error, botId: r.botId, market },
        "could not read the SoDEX position on stop; the bot stays stopping and reads again",
      );
      return null;
    }
  }

  /**
   * Phần Ondo của runner tiền thật khi cổng Ondo bật: bot `ondo` → account của bot và mọi market của bot; bot `multi`
   * (DEC-439) → account Ondo của leg Ondo và CHỈ market của leg đó (Stop từng leg trên sàn của leg, DEC-435 / DEC-436).
   * Không có phần Ondo → null.
   */
  #ondoLeg(r: Runner): { account: OndoAccountRef; markets: string[] } | null {
    if (r.paper || this.#d.ondo === null) return null;
    if (r.account.venue === Venue.ondo)
      return { account: r.account, markets: this.#marketsOf(r.market, r.config) };
    let account: OndoAccountRef | null = null;
    const markets: string[] = [];
    for (const [m, a] of Object.entries(r.legAccounts ?? {}))
      if (a.venue === Venue.ondo) {
        account = a;
        markets.push(m);
      }
    return account === null ? null : { account, markets };
  }

  /** Bot tiền thật trên Ondo và cổng Ondo đang bật. */
  #ondoLive(r: Runner): r is Runner & { account: OndoAccountRef } {
    return r.account.venue === Venue.ondo && !r.paper && this.#d.ondo !== null;
  }

  /**
   * Vị thế thật (có dấu, âm = short) của account Ondo trên market, "0" khi không có. Null khi đọc lỗi (caller giữ nguyên,
   * thử lại sau; quy tắc 1.7 và 1.8). Mỗi market Ondo chỉ một bot team (DEC-421) nên vị thế của market là của bot đó.
   */
  async #ondoPosition(r: Runner, market: string): Promise<string | null> {
    if (!this.#ondoLive(r) || this.#d.ondo === null) return null;
    try {
      const positions = await this.#d.ondo.gateway.readPositions(r.account);
      return positions.get(market)?.size ?? "0";
    } catch (error) {
      if (error instanceof FencedError) throw error;
      this.#d.log.warn(
        { err: error, botId: r.botId, market },
        "could not read the Ondo position on stop; the bot stays stopping and reads again",
      );
      return null;
    }
  }

  /**
   * Lần quét cuối khi Stop bot Ondo (DEC-432): đọc lệnh đang mở của từng market của bot, lệnh mang tiền tố clOrdID của bot
   * thì huỷ theo `client:<id>` (không phụ thuộc `#ondoSwept`: cancel-all đầu Stop chỉ chạy một lần, lệnh đặt đang bay lúc
   * đó vẫn có thể vào sổ sau). Trả `true` khi đọc được và không còn lệnh nào của bot; `false` (còn lệnh / đã gửi huỷ / đọc
   * lỗi / chưa tới nhịp đọc) thì bot giữ `stopping`. Bot không phải Ondo: luôn `true`.
   */
  async #ondoFinalSweep(r: Runner): Promise<boolean> {
    const leg = this.#ondoLeg(r);
    if (leg === null || this.#d.ondo === null) return true;
    const now = this.#d.now();
    const last = this.#ondoFinalAt.get(r.botId);
    if (last !== undefined && now - last < ONDO_FINAL_SWEEP_MS) return false;
    this.#ondoFinalAt.set(r.botId, now);
    const prefix = clOrdPrefix(r.botId);
    const found: { clOrdID: string; market: string }[] = [];
    try {
      for (const market of leg.markets)
        for (const o of await this.#d.ondo.gateway.openOrders(leg.account, market))
          if (o.clOrdID?.startsWith(prefix) === true)
            found.push({ clOrdID: o.clOrdID, market: o.market });
    } catch (error) {
      if (error instanceof FencedError) throw error;
      this.#d.log.warn(
        { err: error, botId: r.botId },
        "could not read open Ondo orders on stop; the bot stays stopping and reads again",
      );
      return false;
    }
    if (found.length === 0) {
      this.#d.log.info({ botId: r.botId }, "ondo final sweep on stop: no open orders of the bot");
      return true;
    }
    this.#d.log.warn(
      { botId: r.botId, clOrdIDs: found.map((x) => x.clOrdID) },
      "ondo final sweep on stop: the bot still has open orders; cancelling them",
    );
    try {
      const res = await this.#d.ondo.gateway.cancel(
        leg.account,
        found.map((x) => ({ ...x, engine: "perps" as const })),
        { shard: r.shard, epoch: r.epoch },
      );
      this.#d.log.info(
        {
          botId: r.botId,
          results: res.map((x) => [x.clOrdID, x.outcome] as const),
        },
        "ondo final sweep cancel results",
      );
    } catch (error) {
      if (error instanceof FencedError) throw error;
      this.#d.log.warn({ err: error, botId: r.botId }, "ondo final sweep cancel failed");
    }
    // Đọc lại ở lần sau (sau ONDO_FINAL_SWEEP_MS), kể cả khi huỷ báo `ok`: chỉ kết thúc Stop khi một lần đọc thấy sổ sạch.
    return false;
  }

  async #pauseOndoOrphans(
    shard: number,
    epoch: number,
    list: readonly BotRow[],
    /**
     * Bot `multi` mà account Ondo chưa ghim vào account SoDEX của bot (Q3). Cùng reason code `API_KEY_DELETED`: cách sửa
     * cũng là dán lại key Ondo (dòng key mới được ghim, DEC-426); kèm một dòng Decisions nói rõ lý do.
     */
    unpinned = false,
  ): Promise<void> {
    for (const bot of list) {
      this.#runners.delete(bot.id);
      const reason = ReasonCode.apiKeyDeleted;
      const changed = await this.#fenced({ shard, epoch }, async (tx) => {
        const [b] = await tx
          .select({ state: bots.state })
          .from(bots)
          .where(eq(bots.id, bot.id))
          .for("update");
        const next = b === undefined ? null : applyReason(b.state, reason);
        if (next === null) return false;
        await tx
          .update(bots)
          .set({ state: next, reasonCode: reason, ...(unpinned ? { needsAttention: true } : {}) })
          .where(eq(bots.id, bot.id));
        // Bot `multi`: topic theo account SoDEX (như mọi tin của runner `multi`).
        const topicAccount = bot.venue === BotVenue.multi ? bot.sodexAccountId : bot.ondoAccountId;
        await tx.insert(outbox).values({
          topic: `user.${topicAccount ?? bot.userId}.bot`,
          payload: { botId: bot.id, state: next, reasonCode: reason },
        });
        if (unpinned)
          await tx.insert(botEvents).values({
            botId: bot.id,
            type: "error",
            decision: "Ondo Perps key not linked to this SoDEX account",
            why: "This bot trades on SoDEX and Ondo Perps with the Ondo Perps key linked to its SoDEX account. Paste the Ondo Perps key again, then start the bot.",
            occurredAt: new Date(this.#d.now()),
          });
        await tx.insert(botEvents).values({
          botId: bot.id,
          type: "state",
          decision: "Paused",
          why: reason,
          occurredAt: new Date(this.#d.now()),
        });
        return true;
      });
      this.#d.log.warn(
        { botId: bot.id, state: bot.state, paused: changed, unpinned },
        unpinned
          ? changed
            ? "multi-venue bot's ondo account is not pinned to its sodex account; bot paused"
            : "multi-venue bot's ondo account is not pinned to its sodex account; bot state cannot be paused"
          : changed
            ? "ondo account key is gone; bot paused"
            : "ondo account key is gone; bot state cannot be paused",
      );
    }
  }

  /**
   * Chốt chặn DEC-415: bot S6 có runtime row của một version khác mà không phải lần Start (state chưa được gieo cho lần chạy
   * này). Không nạp runner (không bao giờ dựng lại `initialState` và mua lại rổ): bot đang chạy / Resume / Pause → paused,
   * đang Stop → stopped (không bán gì), bật Needs attention và ghi một dòng Decisions. Cổ phiếu vẫn nằm trong Spot.
   */
  async #refuseStaleRun(
    bot: typeof bots.$inferSelect,
    account: VenueAccountRef,
    shard: number,
    epoch: number,
    savedVersionId: string,
    versionId: string,
  ): Promise<void> {
    this.#d.log.error(
      { botId: bot.id, state: bot.state, savedVersionId, versionId },
      "saved run state belongs to another version; runner not loaded",
    );
    const at = this.#d.now();
    await this.#fenced({ shard, epoch }, async (tx) => {
      const [b] = await tx
        .select({ state: bots.state })
        .from(bots)
        .where(eq(bots.id, bot.id))
        .for("update");
      if (b === undefined) return;
      const next = applyEngineEvent(
        b.state,
        b.state === BotState.stopping ? EngineEvent.confirmedStopped : EngineEvent.confirmedPaused,
      );
      if (next === null) return;
      await tx
        .update(bots)
        .set({
          state: next,
          needsAttention: true,
          ...(next === BotState.stopped ? { positionMismatch: null } : {}),
        })
        .where(eq(bots.id, bot.id));
      await tx.insert(outbox).values({
        topic: `user.${account.id}.bot`,
        payload: { botId: bot.id, state: next, reasonCode: null },
      });
      await tx.insert(botEvents).values({
        botId: bot.id,
        type: "state",
        decision: next === BotState.stopped ? "Stopped" : "Paused",
        why: STALE_RUN_WHY,
        occurredAt: new Date(at),
      });
    });
  }

  async #load(
    bot: typeof bots.$inferSelect,
    version: typeof botVersions.$inferSelect,
    account: VenueAccountRef,
    shard: number,
    epoch: number,
    /** Bot `multi` (DEC-439): account Ondo đã ghim của leg Ondo; `account` là account SoDEX. */
    ondoAccount?: OndoAccountRef,
  ): Promise<Runner | undefined> {
    const entry = (
      STRATEGIES as Record<
        string,
        | { schema: { parse: (v: unknown) => unknown }; module: StrategyModule<unknown, unknown> }
        | undefined
      >
    )[bot.strategy];
    if (entry === undefined) {
      this.#d.log.warn({ botId: bot.id, strategy: bot.strategy }, "unknown strategy");
      return undefined;
    }
    // Bot `multi` (Hedge `two_exchanges`, DEC-439): market → sàn theo config (leg A SoDEX, leg B Ondo), không đoán theo tên.
    const multi =
      bot.venue === BotVenue.multi && ondoAccount !== undefined
        ? this.#multiLegs(bot.id, version.config, account, ondoAccount)
        : undefined;
    const route = this.#gatewayFor(bot.mode, bot.venue, account, multi);
    if (route === null) {
      this.#d.log.warn(
        { botId: bot.id, mode: bot.mode, venue: bot.venue },
        bot.venue === Venue.sodex
          ? "no gateway for bot mode"
          : "venue not supported; bot not loaded",
      );
      return undefined;
    }
    // Cờ theo tài khoản chỉ chặn bot đang muốn CHẠY (starting / running / resuming). Bot đang pausing / stopping vẫn
    // nạp để runner hoàn tất Pause / Stop như thường (Pause giữ lệnh đang mở, DOMAIN.md mục 7.2); không thì bot kẹt
    // Pausing mãi (review #71, DEC-218). Paused / stopped không có trong ENGINE_ACTIVE_STATES.
    const wantsToRun = FLAG_GATED_STATES.has(bot.state);
    // Bot khối lượng chỉ chạy khi admin bật cho chủ tài khoản (DEC-80).
    if (wantsToRun && VOLUME.has(bot.strategy) && !(await this.#volumeBotsOn(bot.userId))) {
      this.#d.log.warn({ botId: bot.id }, "volume bots are not enabled for this user");
      return undefined;
    }
    // Chiến lược thử nghiệm: AI Adaptive DCA (DEC-107) theo cờ riêng; Copy Trade (DEC-161) theo cờ AI Desk
    // (DEC-192).
    if (
      wantsToRun &&
      (EXPERIMENTAL_STRATEGIES as readonly string[]).includes(bot.strategy) &&
      !(await (bot.strategy === Strategy.adaptiveDca
        ? this.#flagOn(bot.userId, "adaptiveDca")
        : this.#flagOn(bot.userId, "aiDesk")))
    ) {
      this.#d.log.warn({ botId: bot.id }, "experimental strategies are not enabled for this user");
      return undefined;
    }
    const config = entry.schema.parse(version.config);
    const news =
      bot.strategy === Strategy.newsSignal
        ? await this.#newsLoadable(bot, config, wantsToRun)
        : { entries: false, narrow: false };
    if (news === null) return undefined;
    // Engine vừa nạp bot (khởi động lại, chuyển shard): tin khớp lúc không có stream đã mất.
    if (bot.strategy === Strategy.volumeFarm) this.onStreamGap(account.id, "perps");
    const [saved] = await this.#d.db
      .select()
      .from(botRuntime)
      .where(eq(botRuntime.botId, bot.id))
      .limit(1);
    const builderRate = builderFeeRateFor(bot.strategy, await this.#builderFees(bot.userId));
    const markets = this.#marketsOf(bot.market, config);
    // Bot `news_signal` nạp lại (restart, đổi shard): rules của market các lệnh còn mở, để TP / SL / lệnh đóng làm tròn
    // đúng; market khác nạp lúc giao tín hiệu.
    // Bot `news_signal`: state không phụ thuộc version (#469, DEC-377: áp version mang nguyên state), nên
    // state đã lưu luôn được dùng lại, kể cả khi version active đổi lúc bot dừng (sửa bot đã dừng còn lệnh mở, DEC-131):
    // không bao giờ quên lệnh đang mở.
    // DEC-412 / DEC-415: Start again bot Rebalancing = chạy tiếp như Resume. API ghi state đã gieo
    // (`continueRebalancingRun`) vào `bot_runtime` với version mới ngay trong transaction Start, nên engine nạp nó như state
    // đã lưu thường. Chốt chặn: chiến lược có `continueRun` (S6) mà có runtime row thì KHÔNG BAO GIỜ dựng lại
    // `initialState` (holdings 0, cash = khoản đầu tư → mua lại cả rổ bằng tiền thật). Version lệch:
    // - bot `starting` (Start again trước bản sửa này, row chưa được API gieo): gieo ở đây bằng `continueRun` như DEC-412;
    // - trạng thái khác (pause rồi Resume, engine khởi động lại…): không nạp runner, pause / dừng bot kèm Needs attention.
    const continuable = entry.module.continueRun !== undefined && saved !== undefined;
    if (
      continuable &&
      saved.versionId !== version.id &&
      bot.strategy !== Strategy.newsSignal &&
      bot.state !== BotState.starting
    ) {
      await this.#refuseStaleRun(bot, account, shard, epoch, saved.versionId, version.id);
      return undefined;
    }
    const savedState: unknown =
      saved?.versionId === version.id || bot.strategy === Strategy.newsSignal
        ? saved?.state
        : continuable && entry.module.continueRun !== undefined
          ? entry.module.continueRun(config, saved.state)
          : undefined;
    if (bot.strategy === Strategy.newsSignal && savedState !== undefined)
      for (const t of newsTrades(savedState as NewsSignalState))
        if (t.status !== "closed" && !markets.includes(t.market)) markets.push(t.market);
    const rules: Record<string, MarketRules> = {};
    // Bot Ondo (DEC-423): tick / bước size / min size từ `md:instr:ondo:<SYM>`, không bao giờ từ SoDEX.
    // Bot `multi`: rules theo sàn của từng market (leg Ondo từ `md:instr:ondo`, leg SoDEX từ SoDEX).
    const ondoMarket =
      bot.venue === Venue.ondo || multi !== undefined ? this.#d.ondo?.market : undefined;
    for (const m of markets) {
      const onOndo = bot.venue === Venue.ondo || multi?.legAccounts[m]?.venue === Venue.ondo;
      const rr = onOndo
        ? await ondoMarket?.rules(m).catch(() => undefined)
        : await this.#d.rules(m);
      if (rr !== undefined) rules[m] = rr;
    }
    // Đòn bẩy đã được SoDEX xác nhận cho đúng version này trước lần nạp lại: đọc lại SoDEX, khớp thì không ghi lại.
    const leverageKnown =
      saved?.leverageDone?.versionId === version.id
        ? new Set(saved.leverageDone.keys)
        : new Set<string>();
    return {
      botId: bot.id,
      account: route.account,
      paper: route.paper,
      // Bot thật: lời gọi SoDEX mang botId / accountId / traceId cho SoDEX Debugger (DEC-309).
      // Bot `multi`: `#gatewayFor` đã bọc riêng từng leg.
      gateway:
        route.paper || multi !== undefined
          ? route.gateway
          : withBotCallContext(route.gateway, bot.id, account.id),
      shard,
      epoch,
      versionId: version.id,
      version: version.version,
      strategy: bot.strategy,
      builderRate,
      market: bot.market,
      config,
      state: savedState ?? entry.module.initialState(config),
      module: entry.module,
      ctx: {
        botId: bot.id,
        version: version.version,
        rules,
        feeRate: this.#d.feeRate ?? this.#feeRateOf(bot, config, rules, route, builderRate),
        // Engine ghi quyết định vào bot_events: chiến lược gắn dữ liệu kèm (snapshot tín hiệu Volume Farm, #221).
        decisionPayload: true,
        ...(this.#d.feeRate === undefined
          ? { takerFeeRate: this.#feeRateOf(bot, config, rules, route, builderRate, true) }
          : {}),
        // Ondo (DEC-423): sửa giá lệnh đang nằm sổ khi giá chỉ đổi nhỏ. DEC-425: không bật `feedGate`, bot báo giá cả lúc
        // nguồn giá ngoài đóng; rủi ro gap do trần chi phí của bot (`costBudget`, BUDGET_DONE) chặn.
        ...(route.account.venue === Venue.ondo
          ? {
              venueOpts: {
                amendMaxBp: ONDO_AMEND_MAX_BP,
                postOnlyReduceOnly: false,
                venueName: ONDO_NAME,
                // Hedge (#715): TP là lệnh stop `takeProfit` của Ondo trên vị thế, như stop loss.
                nativeTakeProfit: true,
                // DEC-443: lệnh limit nằm sổ đi không reduce-only.
                restingReduceOnly: false,
              },
            }
          : {}),
        // Bot `multi` (DEC-439): chỉ leg Ondo mang tên sàn Ondo và TP gốc của Ondo; leg SoDEX giữ mặc định SoDEX. Không
        // bật `amendMaxBp` / `postOnlyReduceOnly` ở mức bot (sẽ đổi hành vi leg SoDEX).
        ...(multi !== undefined
          ? {
              venueOpts: {
                legs: Object.fromEntries(
                  Object.entries(multi.legAccounts)
                    .filter(([, a]) => a.venue === Venue.ondo)
                    .map(([m]) => [
                      m,
                      { venueName: ONDO_NAME, nativeTakeProfit: true, restingReduceOnly: false },
                    ]),
                ),
              },
            }
          : {}),
      },
      awaitingFirstAck: bot.state === BotState.starting,
      userId: bot.userId,
      newsEntries: news.entries,
      newsNarrow: news.narrow,
      leverageSet: false,
      leverageUnknown: false,
      leverageDone: new Set(),
      leverageKnown,
      leverageRun: null,
      blocked: null,
      reduceRejects: 0,
      makerReduceRejects: 0,
      marginRejects: 0,
      marginRejectTimes: [],
      rejectLog: new Map(),
      skipGate: new SkipGate(),
      engines: bot.engine === "spot+perps" ? ["spot", "perps"] : [bot.engine],
      closeRetry: null,
      // Cảnh báo đã ghi trước lần nạp lại (khởi động lại, chuyển shard): giữ chặn, không ghi lại Decisions.
      positionMismatch: new Map(Object.entries(bot.positionMismatch ?? {})),
      mismatchWaitLogged: false,
      // `resumed` bị giữ vì lệch vị thế chỉ nhớ trong bộ nhớ: nạp lại một bot đang chạy, đang lệch mà chiến lược còn tự
      // dừng (halted) thì coi như còn nợ `resumed` (N1). Không áp cho bot không lệch: chiến lược vừa halted mà bot chưa
      // kịp sang pausing không được chạy lại.
      // DEC-412 / DEC-415: Start again bot Rebalancing = chạy tiếp; state gieo ở `halted` (như Resume). Bot ở `starting`,
      // hoặc `running` mà state vẫn mang cờ `continued` (engine khởi động lại trước bước `resumed` đầu tiên) → gửi `resumed`
      // kèm giá mới nhất ở sự kiện thị trường đầu tiên.
      resumeOwed:
        (bot.state === BotState.running &&
          Object.keys(bot.positionMismatch ?? {}).length > 0 &&
          saved?.versionId === version.id &&
          (saved.state as { phase?: unknown } | null)?.phase === "halted") ||
        (entry.module.continueRun !== undefined &&
          (savedState as { phase?: unknown } | null)?.phase === "halted" &&
          (bot.state === BotState.starting ||
            (bot.state === BotState.running &&
              (savedState as { continued?: unknown }).continued === true))),
      appliedAt: version.appliedAt?.getTime() ?? null,
      resetDroppedPosition: false,
      // Volume Farm thật còn cảnh báo lệch: chưa giao dịch tới khi lần kiểm tra sửa sổ cái đọc được vị thế (v2.12.1).
      // Chỉ bot đang chạy / đang Resume (lần kiểm tra chỉ chạy ở hai trạng thái đó; review #253 minor 4).
      repairPending:
        bot.strategy === Strategy.volumeFarm &&
        !route.paper &&
        (bot.state === BotState.running || bot.state === BotState.resuming) &&
        Object.keys(bot.positionMismatch ?? {}).length > 0
          ? { since: this.#d.now(), logged: false, nextAt: this.#d.now(), attempts: 0 }
          : null,
      resumeRepaired: false,
      zeroRealSkipLogged: false,
      depthWaits: new Set(),
      depthNested: 0,
      ...(multi !== undefined ? { legAccounts: multi.legAccounts, watchSince: this.#d.now() } : {}),
    };
  }

  /**
   * Leg của bot `multi` (Hedge `two_exchanges`, DEC-439) từ config: leg A `marketA` trên SoDEX với account SoDEX, leg B
   * `marketOndo` trên Ondo với account Ondo đã ghim. Config thiếu market thì undefined (không nạp).
   */
  #multiLegs(
    botId: string,
    config: unknown,
    sodex: VenueAccountRef,
    ondo: OndoAccountRef,
  ):
    | {
        botId: string;
        venues: ReadonlyMap<string, MultiVenue>;
        legAccounts: Record<string, VenueAccountRef>;
      }
    | undefined {
    const c = (config ?? {}) as { marketA?: unknown; marketOndo?: unknown };
    if (typeof c.marketA !== "string" || typeof c.marketOndo !== "string") return undefined;
    if (c.marketA === "" || c.marketOndo === "" || c.marketA === c.marketOndo) return undefined;
    return {
      botId,
      venues: new Map<string, MultiVenue>([
        [c.marketA, Venue.sodex],
        [c.marketOndo, Venue.ondo],
      ]),
      legAccounts: { [c.marketA]: sodex, [c.marketOndo]: ondo },
    };
  }

  /**
   * Version mới (`pending`, do api tạo khi sửa bot): huỷ lệnh đang mở, khởi tạo lại chiến lược với cấu hình
   * mới, đánh dấu version cũ superseded (DOMAIN.md mục 7.4, DEC-38). Lệnh mới đặt ở tick kế tiếp.
   * Chiến lược có `applyVersion` (Volume Farm) có thể hoãn: còn vị thế / lệnh vào / thoát đang chạy thì không huỷ
   * lệnh nào (stop trên SoDEX còn nguyên), version cũ chạy tiếp, ghi "Applying vN" một lần và thử lại mỗi vòng
   * (DEC-304).
   */
  async #applyPendingVersion(
    r: Runner,
    pending: VersionRow | undefined,
    botState: BotState,
  ): Promise<void> {
    if (pending === undefined || pending.version <= r.version) {
      await this.#applyVersionNow(r, pending, botState);
      return;
    }
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    r.applying = gate;
    try {
      await this.#applyVersionNow(r, pending, botState);
    } finally {
      if (r.applying === gate) r.applying = null;
      release();
    }
  }

  async #applyVersionNow(
    r: Runner,
    pending: VersionRow | undefined,
    botState: BotState,
  ): Promise<void> {
    // Không còn version chờ (đã áp / bị thay): bỏ cờ chặn lượt mới.
    if (pending === undefined || pending.version <= r.version) {
      if (r.ctx.versionPending !== undefined) delete r.ctx.versionPending;
      return;
    }
    const entry = (
      STRATEGIES as Record<
        string,
        | { schema: { parse: (v: unknown) => unknown }; module: StrategyModule<unknown, unknown> }
        | undefined
      >
    )[r.strategy];
    if (entry === undefined) return;
    const config = entry.schema.parse(pending.config);
    // Đọc lại mỗi lần: fill có thể tới trong lúc chờ DB / SoDEX bên dưới.
    const apply = (): unknown =>
      entry.module.applyVersion === undefined
        ? entry.module.initialState(config)
        : entry.module.applyVersion(config, r.state, r.ctx);
    if (apply() === null) {
      if (r.ctx.versionPending !== pending.version) {
        r.ctx = { ...r.ctx, versionPending: pending.version };
        const decision = `Applying v${String(pending.version)}`;
        // Một dòng cho mỗi version chờ, kể cả khi runner được nạp lại (khởi động lại, đổi shard); bot đang dừng thì
        // không ghi (nó không chờ lượt nào đóng nữa).
        const [last] = await this.#d.db
          .select({ decision: botEvents.decision })
          .from(botEvents)
          .where(and(eq(botEvents.botId, r.botId), eq(botEvents.type, "version")))
          .orderBy(desc(botEvents.occurredAt))
          .limit(1);
        if (botState !== BotState.stopping && last?.decision !== decision)
          await this.#event(
            r,
            "version",
            decision,
            versionWaitWhy(r.strategy, r.version),
            this.#d.now(),
          );
      }
      return;
    }
    // Bot `news_signal` (#469, DEC-377): không huỷ lệnh nào khi áp version. TP / SL / lệnh đóng của
    // lệnh đang mở thuộc từng trade, giữ nguyên; config mới chỉ áp cho tín hiệu sau.
    const news = r.strategy === Strategy.newsSignal;
    const open = news
      ? []
      : await this.#d.db
          .select({ clOrdId: orders.clOrdId })
          .from(orders)
          .where(
            and(eq(orders.botId, r.botId), inArray(orders.status, ["open", "partially_filled"])),
          );
    if (!news)
      await this.#cancel(
        r,
        open.map((o) => o.clOrdId),
        undefined,
        true,
      );
    // Fill tới trong lúc huỷ mở lại vị thế: chưa áp, vòng sau thử lại (lệnh vừa huỷ là lệnh của lúc bot còn phẳng).
    const fresh = apply();
    if (fresh === null) return;
    await this.#fenced(r, async (tx) => {
      // State mới ghi cùng lần đổi version: engine nạp lại ngay sau đó vẫn có danh sách lệnh v1 (fill đến muộn vẫn vào
      // sổ cái), không rơi về `initialState`.
      await tx
        .insert(botRuntime)
        .values({ botId: r.botId, versionId: pending.id, state: fresh, epoch: r.epoch })
        .onConflictDoUpdate({
          target: botRuntime.botId,
          set: { state: fresh, versionId: pending.id, epoch: r.epoch, updatedAt: new Date() },
        });
      await tx
        .update(botVersions)
        .set({ status: "superseded" })
        .where(and(eq(botVersions.botId, r.botId), eq(botVersions.status, "active")));
      // Version chờ cũ hơn (sửa lần nữa trong lúc chờ): không bao giờ được áp.
      await tx
        .update(botVersions)
        .set({ status: "superseded" })
        .where(
          and(
            eq(botVersions.botId, r.botId),
            eq(botVersions.status, "pending"),
            lt(botVersions.version, pending.version),
          ),
        );
      await tx
        .update(botVersions)
        .set({ status: "active", appliedAt: new Date(this.#d.now()) })
        .where(eq(botVersions.id, pending.id));
      await tx.update(bots).set({ activeVersionId: pending.id }).where(eq(bots.id, r.botId));
      await tx.insert(outbox).values({
        topic: `user.${r.account.id}.bot`,
        payload: { botId: r.botId, version: pending.version },
      });
    });
    // Sổ cái cũ còn vị thế Perps mà version mới bắt đầu lại từ `initialState` (N2).
    r.resetDroppedPosition =
      entry.module.applyVersion === undefined &&
      this.#perpMarketsOf(
        r.strategy,
        r.market,
        r.engines.includes("perps") ? "perps" : "spot",
        r.config,
      ).some((m) => {
        const p = positionOf(r.state, m, "perps");
        return p !== null && !dec(p).isZero();
      });
    r.versionId = pending.id;
    r.version = pending.version;
    r.appliedAt = this.#d.now();
    r.config = config;
    // Version đã ghi: fill tới ngay lúc ghi thì giữ state hiện tại (còn vị thế) và ghi lại ngay với version mới, không
    // bao giờ quên vị thế kể cả khi engine nạp lại.
    const settled = settleAppliedState(apply(), r.state, fresh);
    r.state = settled.state;
    if (settled.save)
      await this.#fenced(r, async (tx) => {
        await tx
          .update(botRuntime)
          .set({ state: r.state, versionId: pending.id, epoch: r.epoch, updatedAt: new Date() })
          .where(eq(botRuntime.botId, r.botId));
      });
    r.ctx = { ...r.ctx, version: pending.version };
    delete r.ctx.versionPending;
    r.leverageSet = false;
    r.leverageDone = new Set();
    r.leverageKnown = new Set();
    // Lệnh version cũ mà fill tới trong lúc áp sinh ra (bước của version cũ chạy giữa lần đọc lệnh mở và lúc ghi, #223 M1):
    // huỷ ngay. Chiến lược đã nhớ chúng là lệnh cũ chờ kết thúc và huỷ lại tới khi SoDEX xác nhận.
    // Bot news: clOrdID mang số thứ tự trade ở chỗ của version (`t.seq`), nên "version cũ hơn" ở đây là TP / SL của lệnh
    // đang mở. Không bao giờ huỷ chúng khi áp version (#469).
    if (entry.module.applyVersion !== undefined && r.strategy !== Strategy.volumeFarm && !news) {
      const cancelled = new Set(open.map((o) => o.clOrdId));
      const late = (
        await this.#d.db
          .select({ clOrdId: orders.clOrdId })
          .from(orders)
          .where(
            and(
              eq(orders.botId, r.botId),
              inArray(orders.status, ["open", "partially_filled", "unknown"]),
            ),
          )
      )
        .map((o) => o.clOrdId)
        .filter((id) => !cancelled.has(id) && versionOfClOrdId(id) < pending.version);
      if (late.length > 0) await this.#cancel(r, late, undefined, true);
      // Lệnh vừa huỷ mà SoDEX đã xác nhận kết thúc (hoặc tin kết thúc đã tới version cũ trong lúc áp): báo ngay cho
      // version mới, để nó không phải chờ lần huỷ lại 10 s sau.
      const awaits = entry.module.awaitsEnd;
      const ids = [...cancelled, ...late].filter((id) => awaits?.(r.state, id) === true);
      if (ids.length > 0) {
        const rows = await this.#d.db
          .select()
          .from(orders)
          .where(and(this.#runnerOrders(r), inArray(orders.clOrdId, ids)));
        await this.#reportFarmEnded(r, ids, rows, [], this.#d.now());
      }
    }
    if (news) {
      // Version mới có thể mở rộng version gốc chỉ khi dòng bị sửa ngoài API: khi đó chỉ quản lý lệnh đang mở, như lúc nạp.
      const bot = await this.#botRow(r.botId);
      if (bot !== undefined) r.newsNarrow = (await this.#newsNarrowBlock(bot, config)) === null;
      await this.#event(
        r,
        "version",
        `Applied v${String(pending.version)}`,
        newsVersionAppliedWhy(
          pending.version,
          newsTrades(r.state as NewsSignalState).filter((t) => t.status !== "closed").length,
        ),
        this.#d.now(),
      );
      return;
    }
    await this.#event(
      r,
      "version",
      `Applied v${String(pending.version)}`,
      versionAppliedWhy(
        open.length,
        r.strategy !== Strategy.volumeFarm &&
          entry.module.applyVersion !== undefined &&
          this.#marketsOf(r.market, r.config).some((m) =>
            (["spot", "perps"] as const).some((e) => {
              const p = positionOf(r.state, m, e);
              return p !== null && !dec(p).isZero();
            }),
          ),
      ),
      this.#d.now(),
    );
  }

  /** Market mà bot cần giá (Funding Arb / Rebalancing dùng nhiều market). */
  #marketsOf(market: string, config: unknown): string[] {
    const c = config as {
      spotMarket?: string;
      perpMarket?: string;
      /** Hedge (#712): hai market Perps (one_exchange). */
      marketA?: string;
      marketB?: string;
      /** Hedge `two_exchanges` (DEC-439): market Ondo của leg B. */
      marketOndo?: string;
      mode?: string;
      /** Rebalancing: mảng `{ market }`; `news_signal`: phạm vi Markets (object, bỏ qua). */
      assets?: unknown;
    };
    // Bot `news_signal` (#419) không có market cố định (`bots.market = ""`, `assets` là phạm vi Markets dạng object): rules
    // của market nạp lúc giao tín hiệu.
    const out = new Set<string>(market === "" ? [] : [market]);
    // Copy Trade nhiều market (DEC-163).
    for (const m of copyMarkets(config as Record<string, unknown>)) out.add(m);
    if (c.spotMarket !== undefined) out.add(c.spotMarket);
    if (c.perpMarket !== undefined) out.add(c.perpMarket);
    if (typeof c.marketA === "string" && c.marketA !== "") out.add(c.marketA);
    if (typeof c.marketB === "string" && c.marketB !== "") out.add(c.marketB);
    if (c.mode === "two_exchanges" && typeof c.marketOndo === "string" && c.marketOndo !== "")
      out.add(c.marketOndo);
    for (const a of Array.isArray(c.assets) ? (c.assets as { market?: string }[]) : [])
      if (a.market !== undefined) out.add(a.market);
    return [...out];
  }

  #watches(r: Runner, market: string): boolean {
    return Object.prototype.hasOwnProperty.call(r.ctx.rules, market);
  }

  /**
   * Bot `news_signal` mainnet (#419 engine A, DEC-367) chỉ được nạp khi: công tắc `SIGNAL_NEWS_BOTS_ENABLED` bật (tắt thì
   * không nạp ở bất kỳ trạng thái nào); bot là mainnet (bot paper cá nhân là My versions, không chạy ở engine); bot muốn
   * chạy thì chủ bot là team hoặc có `users.signal_research`; bot vẫn chỉ thu hẹp version gốc (`narrowsVersion`, kiểm lại
   * như API, phòng dòng bot bị sửa ngoài API).
   */
  async #newsLoadable(
    bot: typeof bots.$inferSelect,
    config: unknown,
    wantsToRun: boolean,
  ): Promise<{ entries: boolean; narrow: boolean } | null> {
    const skip = (reason: string) => {
      this.#d.log.warn({ botId: bot.id, reason }, "news_signal bot not loaded");
      return null;
    };
    if (bot.mode !== "live") return skip("not a mainnet bot");
    const narrow = (await this.#newsNarrowBlock(bot, config)) === null;
    const blocked = await this.#newsEntryBlock(bot, config);
    if (blocked === null) return { entries: true, narrow };
    // Không được mở lệnh mới (PM chốt engine B điểm 1–2): vẫn nạp ở chế độ quản lý khi bot còn lệnh / vị thế news đang mở,
    // hoặc đang hoàn tất Pause / Stop; không thì không nạp.
    if (!wantsToRun || (await this.#newsHasOpen(bot.id))) {
      this.#d.log.warn(
        { botId: bot.id, reason: blocked },
        "news_signal bot managed only: no new trades",
      );
      return { entries: false, narrow };
    }
    return skip(blocked);
  }

  /**
   * Vì sao bot `news_signal` không được mở lệnh mới; null = được. Công tắc `SIGNAL_NEWS_BOTS_ENABLED`, quyền của chủ bot
   * (team hoặc `users.signal_research`), và bot vẫn chỉ thu hẹp version gốc (`narrowsVersion`, kiểm lại như API).
   */
  async #newsEntryBlock(bot: typeof bots.$inferSelect, config: unknown): Promise<string | null> {
    if (!this.#d.newsSignalBots) return "SIGNAL_NEWS_BOTS_ENABLED is off";
    if (!(await this.#newsAccess(bot.userId))) return "owner has no Signal Research access";
    return this.#newsNarrowBlock(bot, config);
  }

  /** Bot vẫn chỉ thu hẹp version gốc (null), hoặc lý do không. */
  async #newsNarrowBlock(bot: typeof bots.$inferSelect, config: unknown): Promise<string | null> {
    if (bot.signalVersionId === null) return "no source version";
    const [v] = await this.#d.db
      .select({ config: signalBotVersions.config })
      .from(signalBotVersions)
      .where(eq(signalBotVersions.id, bot.signalVersionId))
      .limit(1);
    const source = botVersionConfigSchema.safeParse(v?.config);
    if (!source.success) return "source version unreadable";
    const kindOf = (market: string) =>
      STOCK_MARKET_SET.has(market) ? AssetKind.stock : AssetKind.crypto;
    if (!narrowsVersion(source.data, config as NewsSignalConfig, kindOf))
      return "bot widens its source version";
    return null;
  }

  /** Chủ bot là team hoặc có `users.signal_research` (như `researchViewer` của API). */
  async #newsAccess(userId: string): Promise<boolean> {
    const [u] = await this.#d.db
      .select({ role: users.role, on: users.signalResearch })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return u !== undefined && (u.role === UserRole.team || u.on);
  }

  /** Bot `news_signal` còn lệnh news `open` / `closing`, hoặc lệnh SoDEX đang mở / chưa rõ kết quả. */
  async #newsHasOpen(botId: string): Promise<boolean> {
    const [t] = await this.#d.db
      .select({ id: newsSignalTrades.id })
      .from(newsSignalTrades)
      .where(
        and(
          eq(newsSignalTrades.botId, botId),
          inArray(newsSignalTrades.status, ["open", "closing"]),
        ),
      )
      .limit(1);
    if (t !== undefined) return true;
    const [o] = await this.#d.db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.botId, botId),
          inArray(orders.status, ["open", "partially_filled", "unknown"]),
        ),
      )
      .limit(1);
    return o !== undefined;
  }

  async #flagOn(userId: string, flag: "aiDesk" | "adaptiveDca"): Promise<boolean> {
    const [u] = await this.#d.db
      .select({ on: flag === "aiDesk" ? users.aiDesk : users.adaptiveDca })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return u?.on === true;
  }

  async #volumeBotsOn(userId: string): Promise<boolean> {
    const [u] = await this.#d.db
      .select({ on: users.volumeBots })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return u?.on === true;
  }

  async #botRow(botId: string): Promise<BotRow | undefined> {
    const [b] = await this.#d.db.select().from(bots).where(eq(bots.id, botId)).limit(1);
    return b;
  }

  async #currentState(botId: string): Promise<BotState | undefined> {
    const [b] = await this.#d.db
      .select({ state: bots.state })
      .from(bots)
      .where(eq(bots.id, botId))
      .limit(1);
    return b?.state;
  }

  /** Đưa event cho chiến lược (chỉ khi bot đang chạy), lưu state, thực hiện hành động. */
  async #feed(r: Runner, incoming: StrategyEvent, depthWarm = false): Promise<void> {
    let event = incoming;
    // Đang áp version mới (#223 M1): xem `Runner.applying`.
    const applying = r.applying ?? null;
    if (
      applying !== null &&
      event.type !== "fill" &&
      event.type !== "orderAck" &&
      event.type !== "orderReject" &&
      event.type !== "orderDone" &&
      event.type !== "positionSync"
    ) {
      if (
        event.type === "tick" ||
        event.type === "timer" ||
        event.type === "fair" ||
        event.type === "book"
      )
        return;
      await applying.catch(() => undefined);
    }
    const state = await this.#currentState(r.botId);
    const live =
      state === BotState.starting || state === BotState.running || state === BotState.resuming;
    // "Sell and stop" của Stock Index (DEC-409): bot `stopping` vẫn nhận nhịp đồng hồ để bán dần mỗi 60 s.
    const selling = state === BotState.stopping && this.#sellingStop(r);
    // Fill / ack vẫn được ghi khi đang pause để sổ cái đúng; giá mới và nhịp đồng hồ thì không xử lý.
    // Tín hiệu leader cũng vậy: bot copy chạy lại thì `leaderPosition` kế tiếp bù phần đã đóng / giảm (DEC-161).
    if (
      !live &&
      (event.type === "tick" ||
        // Bot `news_signal` ở chế độ quản lý (pause / dừng còn lệnh mở): nhịp đồng hồ vẫn chạy để áp max hold (#419 B1).
        (event.type === "timer" && r.strategy !== Strategy.newsSignal && !selling) ||
        event.type === "leaderFill" ||
        event.type === "leaderPosition" ||
        // Giá Binance cũng vậy: bot đang pause giữ nguyên lệnh đang mở (DOMAIN 7.2).
        event.type === "fair" ||
        event.type === "book")
    )
      return;
    // Bot Perps: đặt đòn bẩy + margin mode trên SoDEX trước khi chiến lược phản ứng với thị trường. Fill / ack /
    // reject vẫn đi qua để sổ cái đúng; nếu chúng sinh lệnh mới thì #execute chặn lần nữa.
    const accounting =
      event.type === "fill" ||
      event.type === "orderAck" ||
      event.type === "orderReject" ||
      event.type === "orderDone" ||
      event.type === "positionSync";
    // Lease của shard chưa xác nhận lại được, hoặc shard không còn là của mình (runner zombie, engine đã dừng)
    // (DEC-302): chưa phản ứng với thị trường, sự kiện sau thử lại. Fill / ack vẫn ghi (fencing epoch
    // ở DB chặn nếu shard đã sang worker khác). `resumed` đi sau một chuyển trạng thái đã commit nên không bỏ ở đây
    // (#syncBots kiểm tra lease trước khi chuyển).
    if (!accounting && event.type !== "resumed" && !(await this.#leaseConfirmed(r.shard))) return;
    // Đang backoff vì request trước chưa rời DRIFT: chưa phản ứng với thị trường (fill / ack vẫn ghi).
    if (!accounting && r.blocked !== null && event.at < r.blocked.nextAt) return;
    // Volume Farm nạp lại khi còn cảnh báo lệch mà chưa kiểm tra xong sổ cái (đọc vị thế lỗi, v2.12.1): chưa có bước nào
    // theo thị trường (kể cả `resumed`), để không gửi lệnh theo sổ cái sai. Fill / ack vẫn ghi.
    if (!accounting && r.repairPending !== null) return;
    if (live && !accounting && !r.leverageSet) {
      const lev = await this.#ensureLeverage(r, event.at);
      if (lev === "rejected") await this.#pauseBot(r, ReasonCode.orderRejected);
      if (lev !== "ok") return;
    }
    // User stream của một engine bot giao dịch chưa sẵn sàng: đọc lệnh giảm đang chờ TRƯỚC bước chiến lược, để giữa bước
    // và lúc gán `r.state` không có await nào (fill tới cùng lúc không bị ghi đè, review #208 R1).
    const reducing =
      !accounting && event.type !== "resumed" && r.engines.some((e) => !this.#streamReady(r, e))
        ? await this.#pendingReducing(r)
        : null;
    // `resumed` bị giữ vì lệch vị thế (DEC-306): sự kiện thị trường kế tiếp chạy lại `resumed` (giá
    // mới nhất) thay cho chính nó, để chiến lược tự pause dựng lại lệnh khi bước không còn bị giữ.
    if (r.resumeOwed && live && !accounting && event.type !== "resumed") {
      const prices = Object.fromEntries(
        this.#marketsOf(r.market, r.config).flatMap((m) => {
          const p = this.#lastPrice.get(m);
          return p === undefined ? [] : [[m, p] as const];
        }),
      );
      event = { type: "resumed", at: event.at, prices };
    }
    // Vị thế thật lệch sổ cái (DEC-306): lệnh giảm đang chờ đọc TRƯỚC bước (như cổng stream).
    const mismatchReducing =
      !accounting && r.positionMismatch.size > 0
        ? (reducing ?? (await this.#pendingReducing(r)))
        : null;
    // Volume Farm: giá tốt nhất SoDEX mới nhất (bộ nhớ) vào state trước bước này, giữ đúng giờ nhận để tuổi sổ là tuổi
    // thật. Chỉ đổi state trong bộ nhớ; được ghi DB cùng bước này nếu bước có gì để ghi (DEC-298).
    // Market Making không Smart quoting cũng vậy (DEC-389): bước `book` của nó chỉ cập nhật sổ, không sinh lệnh. Bot bật
    // Smart quoting đã nhận từng tin qua `onMmBook` (bước đó có thể đặt lại lệnh), nên không đi đường này.
    if (
      !accounting &&
      (r.strategy === Strategy.volumeFarm ||
        (r.strategy === Strategy.volumeMaker &&
          (r.config as { smartQuoting?: boolean }).smartQuoting !== true))
    ) {
      const live = this.#farmBooks.get(r.market);
      if (live !== undefined && live.at > (this.#farmBookFed.get(r) ?? -Infinity)) {
        this.#farmBookFed.set(r, live.at);
        r.state = r.module.step(
          r.config,
          r.state,
          { type: "book", at: live.at, market: r.market, bid: live.bid, ask: live.ask },
          r.ctx,
        ).state;
      }
    }
    // Hedge (DEC-445): đỉnh sổ WS mới nhất của mỗi leg vào state trước bước, để giá post-only theo sổ mới nhất.
    if (!accounting && r.strategy === Strategy.hedge) event = this.#hedgeLiveBooks(r, event);
    // Bot `multi` tiền thật (H6c): sức khoẻ hai sàn mới nhất trước mỗi bước; chiến lược tự pause `HEDGE_VENUE_DOWN`.
    if (r.legAccounts !== undefined && !r.paper) {
      const venueHealth = this.#venueHealthOf(r, event.at);
      if (venueHealth !== undefined) r.ctx = { ...r.ctx, venueHealth };
    }
    const prev = r.state;
    const result = r.module.step(r.config, r.state, event, r.ctx);
    // Nhịp đồng hồ chưa tới hạn: chiến lược trả lại đúng state cũ, không có gì để ghi.
    if (event.type === "timer" && result.state === prev && result.actions.length === 0) return;
    // Sự kiện thị trường muốn mở / tăng vị thế khi user stream của engine đó chưa subscribe xong: bỏ cả bước (state không
    // đổi), nhịp sau chiến lược quyết lại. Bước chỉ giảm vị thế / đóng / stop vẫn đi (DEC-303).
    if (reducing !== null && this.#opensBeforeStream(r, event, result.actions, reducing)) return;
    // Lệch vị thế (DEC-306): bước theo thị trường (hoặc `resumed`) có lệnh làm tăng |vị thế thật| bị
    // bỏ CẢ bước, state không đổi (không bao giờ gửi một phần bước, ví dụ một chân của Funding Arb), nhịp sau chiến lược
    // quyết lại. Không báo gì cho chiến lược (không `orderReject` → không pause, không `orderDone` → không lặp vòng / không
    // lệnh "ma"). Fill / ack và bước chỉ giảm / đóng / stop luôn đi.
    if (mismatchReducing !== null && this.#opensBeyondReal(r, result.actions, mismatchReducing)) {
      if (event.type === "resumed") r.resumeOwed = true;
      if (!r.mismatchWaitLogged) {
        r.mismatchWaitLogged = true;
        this.#d.log.info(
          { botId: r.botId, markets: [...r.positionMismatch.keys()], event: event.type },
          "strategy step held: it would add to a position that does not match the ledger; waiting",
        );
      }
      return;
    }
    // Phòng thủ thêm (v2.12.1): Volume Farm đang lệch ở market mà lần đọc vị thế thật gần nhất là 0 thì không có gì để giảm:
    // bỏ riêng các lệnh reduce-only ở market đó, phần còn lại của bước (huỷ, log…) vẫn đi (review #253 must fix 2). Trước
    // đây sổ cái sai (+0.0957) làm bot gửi 30 lệnh bán reduce-only bị từ chối rồi pause (#239). Fill / ack đi trọn. Chiến
    // lược coi lệnh bị bỏ như đã gửi; lần huỷ sau của nó được engine báo `orderReject` NOT_PLACED (không có dòng lệnh).
    let actions = result.actions;
    let stripped: string[] = [];
    if (r.strategy === Strategy.volumeFarm && !accounting) {
      const kept = actions.filter((a) => !this.#reduceOnZeroReal(r, a));
      if (kept.length !== actions.length) {
        stripped = actions.flatMap((a) =>
          a.type === "place" && this.#reduceOnZeroReal(r, a) ? [a.order.clOrdID] : [],
        );
        actions = kept;
        if (!r.zeroRealSkipLogged) {
          r.zeroRealSkipLogged = true;
          this.#d.log.info(
            { botId: r.botId, event: event.type },
            "reduce-only order not sent: the real position is 0 and the ledger differs",
          );
        }
      }
    }
    // Giới hạn theo sổ lệnh (DEC-402 mục 5, #590), chỉ bot tiền thật: lệnh khớp ngay để VÀO / TĂNG vị thế trên market
    // `Thin` / `Very thin` lấy tối đa 25% notional 10 mức phía nó ăn (cắt về trần, ghi "Order reduced"); sổ phía đó rỗng
    // hoặc trần dưới min size thì chờ. Lệnh đóng / reduce-only / stop / Stop và lệnh maker không bao giờ bị cắt hay chờ.
    // Sổ chưa có trong cache: đọc rồi chạy lại cả bước (không có await nào giữa bước và lúc gán `r.state`).
    let depthStripped: DepthWait[] = [];
    const depthScope = this.#depthScope;
    if (!r.paper && this.#depthSource && (depthScope.all || depthScope.markets.length > 0)) {
      const posOf = (m: string, e: "spot" | "perps") => positionOf(prev, m, e);
      const inScope = (m: string) => inDepthCapScope(depthScope, m);
      const needs = depthNeeds(actions, posOf, opensPosition, inScope);
      if (needs.length > 0) {
        const missing = needs.filter((n) => !this.#depthFresh(depthKey(n), event.at));
        if (missing.length > 0 && !depthWarm) {
          await Promise.all(missing.map((n) => this.#loadDepth(n.market, n.engine, event.at)));
          await this.#feed(r, incoming, true);
          return;
        }
        const books = new Map(
          needs.map((n) => [depthKey(n), this.#depthRead(depthKey(n), event.at)] as const),
        );
        const plan = planDepth({
          actions,
          positionOf: posOf,
          opens: opensPosition,
          books,
          rules: r.ctx.rules,
          inScope,
          accounting,
        });
        for (const m of plan.clear)
          for (const k of r.depthWaits) if (k.startsWith(`${m}:`)) r.depthWaits.delete(k);
        if (plan.kind === "hold") {
          // Không gửi gì, state không đổi: sự kiện thị trường kế tiếp chiến lược quyết lại (như lệch vị thế, DEC-306).
          if (event.type === "resumed") r.resumeOwed = true;
          for (const w of plan.waits) {
            const line = this.#depthWaitLine(r, w);
            if (line !== null) await this.#event(r, "decision", line.decision, line.why, event.at);
          }
          return;
        }
        if (plan.kind === "apply") {
          actions = plan.actions;
          depthStripped = plan.stripped;
          for (const w of plan.stripped) {
            const line = this.#depthWaitLine(r, w);
            if (line !== null) actions.push({ type: "log", ...line });
          }
        }
      }
    }
    if (event.type === "resumed") r.resumeOwed = false;
    r.state = result.state;
    // Bot copy tiền thật: lệnh mở vừa khớp → thêm outbox trong CÙNG transaction (DEC-212).
    const opened = this.#copyAlerts(r, () =>
      openedAlerts(r.botId, r.config, prev, result.state, event),
    );
    const persist = this.#fenced(r, async (tx) => {
      for (const data of opened)
        await tx.insert(outbox).values({
          topic: "jobs.notify",
          payload: {
            ...notifyOwner(r.account),
            type: "copy_bot_opened",
            data,
            dedupeKey: `copy_bot_opened:${data.botId}:${data.clOrdID}`,
          },
        });
      await tx
        .insert(botRuntime)
        .values({
          botId: r.botId,
          versionId: r.versionId,
          state: r.state,
          epoch: r.epoch,
        })
        .onConflictDoUpdate({
          target: botRuntime.botId,
          set: {
            state: r.state,
            versionId: r.versionId,
            epoch: r.epoch,
            updatedAt: new Date(),
          },
        });
      // Bot `news_signal` (#419): delivery và `news_signal_trades` cùng transaction với state, TRƯỚC khi gửi lệnh.
      if (r.strategy === Strategy.newsSignal)
        await this.#persistNews(tx, r, prev, result.state, actions, event);
    });
    try {
      await persist;
    } catch (error) {
      if (
        !(error instanceof NewsWriteConflict) ||
        (event.type !== "newsSignal" && event.type !== "newsCommand")
      )
        throw error;
      // Transaction đã hoàn tác: DB còn state cũ. Không có lệnh nào được gửi.
      if (r.state === result.state) r.state = prev;
      this.#d.log.info(
        {
          botId: r.botId,
          ...(event.type === "newsSignal"
            ? { signalId: event.signal.id }
            : { commandId: event.command.id }),
          conflict: error.kind,
        },
        "news signal not applied: write conflict",
      );
      if (error.kind === "market" && event.type === "newsSignal")
        await this.#newsDrop(r, event.signal.id, SignalReason.accountMarketBusy);
      return;
    }
    // Bot đang start mà tick đầu không đặt lệnh nào (ví dụ chờ trigger): không có gì để SoDEX ack.
    if (r.awaitingFirstAck && event.type === "tick" && !actions.some((x) => x.type === "place")) {
      await this.#ack(r, event.at);
    }
    // Sự kiện thị trường: nếu lệnh chưa rời DRIFT thì hoàn tác bước này (state cũ, xoá dòng lệnh tạm) để thử lại.
    await this.#execute(r, actions, event.at, accounting ? null : prev, {
      event,
      prev,
      produced: result.state,
    });
    // Lệnh reduce-only bị bỏ ở trên không bao giờ rời DeskLabs: báo chiến lược ngay như `not_sent`, để nó không tin là
    // stop / lệnh thoát đang có (review #253, lệnh "ma").
    for (const clOrdID of stripped)
      await this.#feed(r, { type: "orderReject", at: event.at, clOrdID, code: NO_REAL_POSITION });
    // Lệnh vào bị bỏ vì sổ mỏng (#590) không bao giờ rời DeskLabs: báo chiến lược như lệnh IOC không khớp gì (`orderDone`),
    // để nó không chờ một lệnh "ma". Bước sinh ra từ đó lại bị bỏ quá DEPTH_MAX_NESTED tầng thì báo `orderReject` (pause).
    for (const w of depthStripped) {
      const clOrdID = w.order.clOrdID;
      r.depthNested += 1;
      try {
        await this.#feed(
          r,
          r.depthNested > DEPTH_MAX_NESTED
            ? { type: "orderReject", at: event.at, clOrdID, code: ORDER_BOOK_THIN }
            : { type: "orderDone", at: event.at, clOrdID },
        );
      } finally {
        r.depthNested -= 1;
      }
    }
  }

  /** Dòng Decisions "Waiting: order book …" cho một lệnh vào phải chờ, một lần mỗi đợt; null = không ghi (#590). */
  #depthWaitLine(r: Runner, w: DepthWait): { decision: string; why: string } | null {
    const key = depthWaitKey(w);
    if (r.depthWaits.has(key)) return null;
    r.depthWaits.add(key);
    const line = depthWaitDecision(w);
    if (line === null)
      this.#d.log.warn(
        { botId: r.botId, market: w.order.market, engine: w.order.engine },
        "entry held: order book depth unknown (read failed)",
      );
    return line;
  }

  /** Sổ của khoá này đã đọc trong BOOK_CACHE_MS (tính theo giờ của sự kiện). */
  #depthFresh(key: string, at: number): boolean {
    const hit = this.#depths.get(key);
    return hit !== undefined && at - hit.at < BOOK_CACHE_MS;
  }

  /** Độ sâu dùng cho cổng: lần đọc trong cache; đọc lỗi thì lần đọc được gần nhất trong DEPTH_FALLBACK_MS, không thì lỗi. */
  #depthRead(key: string, at: number): DepthRead {
    const hit = this.#depths.get(key);
    if (hit === undefined) return "error";
    if (hit.read !== "error") return hit.read;
    const good = this.#depthGood.get(key);
    return good !== undefined && at - good.at <= DEPTH_FALLBACK_MS ? good.book : "error";
  }

  /**
   * Đọc sổ 10 mức cho cổng độ sâu (#590). Dùng lại lần đọc còn mới của `#bookTop` / tín hiệu news nếu có (không tốn thêm
   * request SoDEX); các bot cùng market chờ chung một lần đọc. Đọc lỗi khác sổ rỗng (`null`): lỗi không bao giờ bị coi là rỗng.
   */
  async #loadDepth(market: string, engine: "spot" | "perps", at: number): Promise<void> {
    const key = `${engine}:${market}`;
    const loading = this.#depthLoads.get(key);
    if (loading !== undefined) return loading;
    const store = (read: DepthRead) => {
      this.#depths.set(key, { at, read });
      if (read !== "error") this.#depthGood.set(key, { at, book: read });
    };
    const shared = this.#books.get(key);
    if (shared !== undefined && shared.book !== null && at - shared.at < BOOK_CACHE_MS) {
      store(shared.book);
      return;
    }
    // Nến + sổ của Volume Farm / Market Making / Adaptive DCA (`#snapshot`, Perps).
    const snap = engine === "perps" ? this.#snapshots.get(market) : undefined;
    if (snap !== undefined && snap.snap.book !== null && at - snap.at < BOOK_CACHE_MS) {
      store(snap.snap.book);
      return;
    }
    const news = engine === "perps" ? this.#newsBooks.get(market) : undefined;
    if (news !== undefined && at - news.at <= NEWS_BOOK_MAX_AGE_MS) {
      const b = await news.p;
      if (b !== null) {
        store(b);
        return;
      }
    }
    const load = this.#d
      .orderbook(market, engine)
      .then(
        (book): DepthRead => book,
        (): DepthRead => "error",
      )
      .then(store)
      .finally(() => {
        this.#depthLoads.delete(key);
      });
    this.#depthLoads.set(key, load);
    return load;
  }

  /**
   * Bot Spot hoặc SoDEX đã xác nhận → "ok". Đọc thiết lập hiện tại trước (account state `S`): đã đúng thì
   * không ghi. Bị từ chối → "rejected" (caller pause `ORDER_REJECTED`). Lần ghi trước không rõ kết quả →
   * chỉ gửi lại khi đọc được SoDEX và thấy chưa áp dụng (quy tắc 1.7). Chưa rời DRIFT → "not_sent" + backoff.
   */
  async #ensureLeverage(
    r: Runner,
    at: number,
  ): Promise<"ok" | "rejected" | "unknown" | "not_sent"> {
    // Sự kiện tới cùng lúc (giá, Binance, nhịp) chờ chung một lần đặt (CP-01: trước đây BTC-USD ghi 7 lần trong 2 s).
    const prev = r.leverageRun;
    if (prev?.versionId === r.versionId) return prev.p;
    // Lượt của version cũ còn đang gửi: chờ nó xong (bỏ qua kết quả) rồi mới đặt cho version mới. Nếu chạy chồng, SoDEX có
    // thể áp lệnh mới trước, lệnh cũ sau: account ở đòn bẩy cũ mà engine tưởng là mới. Không tốn thêm request.
    const p =
      prev === null
        ? this.#ensureLeverageAll(r, at)
        : prev.p.catch(() => undefined).then(() => this.#ensureLeverageAll(r, at));
    const run = { versionId: r.versionId, p };
    r.leverageRun = run;
    try {
      return await run.p;
    } finally {
      if (r.leverageRun === run) r.leverageRun = null;
    }
  }

  async #ensureLeverageAll(
    r: Runner,
    at: number,
  ): Promise<"ok" | "rejected" | "unknown" | "not_sent"> {
    // Copy Trade đặt cùng đòn bẩy cho mọi market (DEC-163); chiến lược khác có tối đa một symbol. Market đã xác nhận thì
    // bỏ qua; Decisions ghi một dòng gộp cho các market vừa xác nhận (CP-01).
    // Version đổi giữa chừng (áp version mới reset leverageSet / leverageDone): kết quả của lần này thuộc version cũ,
    // không được đánh dấu xong cho version mới; nhịp sau đặt lại theo cấu hình mới.
    const versionId = r.versionId;
    const done = r.leverageDone;
    // Bot `news_signal` đặt 1× isolated theo từng market lúc giao tín hiệu (#ensureNewsLeverage), không theo `bots.market`.
    const specs =
      r.strategy === Strategy.newsSignal ? [] : leverageSpecsOf(r.strategy, r.market, r.config);
    const confirmed: LeverageSpec[] = [];
    const log = async () => {
      if (confirmed.length === 0) return;
      // Bot `multi`: một dòng cho mỗi sàn (leg SoDEX isolated, leg Ondo cross).
      const groups = new Map<string, LeverageSpec[]>();
      for (const x of confirmed) {
        const ex = exchangeName(accountFor(r, x.market));
        groups.set(ex, [...(groups.get(ex) ?? []), x]);
      }
      for (const [ex, list] of groups) {
        const first = list[0];
        if (first === undefined) continue;
        const what = `${String(first.leverage)}× ${first.marginMode} on ${list.map((x) => x.market).join(", ")}`;
        await this.#event(r, "decision", "Leverage set", leverageWhy(r.paper, what, ex), at);
      }
      // Lưu lại để lần nạp lại runner (chuyển shard, khởi động lại) cùng version không đặt / ghi lại. Chỉ khi version
      // chưa đổi giữa chừng (version mới bắt đầu lại từ tập rỗng).
      if (r.versionId === versionId) await this.#saveLeverageDone(r, versionId, done);
    };
    for (const spec of specs) {
      const key = `${spec.market}:${String(spec.leverage)}:${spec.marginMode}`;
      if (done.has(key)) continue;
      const read = { matched: false };
      const res = await this.#ensureLeverageOne(r, spec, at, read);
      if (r.versionId !== versionId) {
        await log();
        return "not_sent";
      }
      if (res !== "ok") {
        await log();
        r.leverageSet = false;
        return res;
      }
      done.add(key);
      // Đã xác nhận trước lần nạp lại và SoDEX vẫn đúng như vậy: không ghi thêm dòng "Leverage set".
      if (!(read.matched && r.leverageKnown.has(key))) confirmed.push(spec);
    }
    await log();
    if (r.versionId !== versionId) return "not_sent";
    r.leverageSet = true;
    return "ok";
  }

  /** Ghi tập đòn bẩy đã xác nhận của version vào `bot_runtime` (tạo dòng với state hiện tại nếu chưa có). */
  async #saveLeverageDone(r: Runner, versionId: string, done: ReadonlySet<string>): Promise<void> {
    const leverageDone = { versionId, keys: [...done] };
    await this.#fenced(r, (tx) =>
      tx
        .insert(botRuntime)
        .values({ botId: r.botId, versionId, state: r.state, epoch: r.epoch, leverageDone })
        .onConflictDoUpdate({ target: botRuntime.botId, set: { leverageDone } }),
    );
  }

  async #ensureLeverageOne(
    r: Runner,
    spec: LeverageSpec,
    at: number,
    /** `matched` = SoDEX đã đúng thiết lập này, không gửi gì. */
    read: { matched: boolean } = { matched: false },
  ): Promise<"ok" | "rejected" | "unknown" | "not_sent"> {
    const what = `${String(spec.leverage)}× ${spec.marginMode} on ${spec.market}`;
    let current: { leverage: number; marginMode: string } | null | undefined;
    let position: { leverage: number; marginMode: string } | null = null;
    try {
      const read = await r.gateway.readLeverage(r.account, spec.market);
      current = read.setting;
      position = read.position;
    } catch {
      current = undefined;
    }
    if (current?.leverage === spec.leverage && current.marginMode === spec.marginMode) {
      r.leverageUnknown = false;
      read.matched = true;
      return "ok";
    }
    // Vị thế đang mở trên symbol với thiết lập khác: không đổi đòn bẩy của cả account (DEC-58), không retry.
    if (
      position !== null &&
      (position.leverage !== spec.leverage || position.marginMode !== spec.marginMode)
    ) {
      await this.#event(
        r,
        "error",
        "Leverage not changed",
        `Open ${spec.market} position at ${String(position.leverage)}× ${position.marginMode}.`,
        at,
      );
      return "rejected";
    }
    if (r.leverageUnknown && current === undefined) {
      this.#d.log.warn({ botId: r.botId }, "leverage result unknown and SoDEX unreadable; waiting");
      return "unknown";
    }
    let res: LeverageResult = await r.gateway.setLeverage(r.account, spec, {
      shard: r.shard,
      epoch: r.epoch,
    });
    // Kết quả không rõ (#495): đọc lại thiết lập trên SoDEX ngay, không gửi lại lệnh đặt (quy tắc 1.7). Đã đúng mức và chế
    // độ thì coi như đã đặt; bot news chỉ được giao mỗi tín hiệu một lần nên không thể chờ đối soát ở nhịp sau.
    if (res.outcome === "unknown") {
      try {
        const again = await r.gateway.readLeverage(r.account, spec.market);
        if (
          again.setting?.leverage === spec.leverage &&
          again.setting.marginMode === spec.marginMode
        )
          res = { outcome: "ok" };
      } catch {
        // Không đọc được: giữ `unknown`, đối soát lần sau như cũ.
      }
    }
    r.leverageUnknown = res.outcome === "unknown";
    if (res.outcome === "ok") {
      r.blocked = null;
    } else if (res.outcome === "rejected") {
      await this.#event(
        r,
        "error",
        "Leverage not set",
        `${exchangeName(accountFor(r, spec.market))} rejected ${what} (code ${res.code}). No orders were sent.`,
        at,
      );
    } else if (res.outcome === "not_sent") {
      await this.#notSent(r, res.code, at, accountFor(r, spec.market));
    } else {
      this.#d.log.warn({ botId: r.botId }, "leverage update result unknown; reconciling next");
    }
    return res.outcome;
  }

  /**
   * Request chưa rời DRIFT. Key không dùng được → pause mọi bot của account (`API_KEY_UNUSABLE`). Lỗi tạm
   * (signer / Vault) → backoff; quá 5 lần hoặc 5 phút thì pause bot với event lỗi kèm mã.
   */
  async #notSent(
    r: Runner,
    code: NotSentCode,
    at: number,
    /** Account của lệnh chưa gửi được (bot `multi`: account của leg đó); thiếu = account của runner. */
    account: VenueAccountRef = r.account,
  ): Promise<void> {
    if (code === "key_unusable" || code === "key_not_active") {
      r.blocked = null;
      await this.#event(
        r,
        "error",
        "Can't sign with your API key",
        `DeskLabs can't sign with your API key (${code}). Nothing was sent to ${exchangeName(account)}. Renew it in ${keySettingsOf(account)}.`,
        at,
      );
      await this.pauseAccount(account.id, ReasonCode.apiKeyUnusable);
      return;
    }
    const b = r.blocked ?? { since: at, attempts: 0, nextAt: at, code };
    const attempts = b.attempts + 1;
    if (attempts > NOT_SENT_BACKOFF.maxAttempts || at - b.since >= NOT_SENT_BACKOFF.maxMs_total) {
      r.blocked = null;
      await this.#event(
        r,
        "error",
        code === "market_info_unavailable"
          ? `Paused: could not read ${exchangeName(account)} market info`
          : "Paused: could not reach the signer",
        `Nothing was sent to ${exchangeName(account)} after ${String(attempts)} attempts (${code}).`,
        at,
      );
      await this.#pauseBot(r, ReasonCode.orderRejected, `not sent (${code})`);
      return;
    }
    const wait = Math.min(NOT_SENT_BACKOFF.firstMs * 2 ** (attempts - 1), NOT_SENT_BACKOFF.maxMs);
    r.blocked = { since: b.since, attempts, nextAt: at + wait, code };
    this.#d.log.warn(
      { botId: r.botId, code, attempts, waitMs: wait },
      "request not sent; backing off",
    );
  }

  async #execute(
    r: Runner,
    actions: readonly StrategyAction[],
    at: number,
    /** State trước bước chiến lược, để hoàn tác khi lệnh chưa rời DRIFT (sự kiện thị trường); null = không hoàn tác. */
    rollback: unknown = null,
    /**
     * Sự kiện và state trước bước chiến lược (để biết market của tin `copy_bot_skipped`), và state bước này sinh ra
     * (`produced`): chỉ hoàn tác khi `r.state` vẫn đúng là state đó.
     */
    source: { event: StrategyEvent; prev: unknown; produced: unknown } | null = null,
  ): Promise<void> {
    let places = actions.flatMap((a) => (a.type === "place" ? [a.order] : []));
    // Một lần kiểm tra lease, TRƯỚC mọi tác dụng phụ (DEC-302). Bước chiến lược theo thị trường (có
    // `rollback`) mà lease không xác nhận được: hoàn tác bước (state cũ trong bộ nhớ và DB), không ghi / gửi / huỷ gì; sự
    // kiện sau sinh lại đúng các lệnh này (clOrdID tất định). Fill / ack (rollback null) và lệnh engine tự dựng (Stop,
    // #stopBot tự kiểm tra trước) không chặn ở đây: fencing epoch ở DB và signer bảo vệ.
    // Trong lúc chờ gia hạn (tối đa vài giây), fill / ack có thể đã được xử lý và đổi state: khi đó không hoàn tác (sẽ ghi
    // đè sổ cái), đi tiếp và dựa vào fencing epoch như với fill / ack.
    if (
      rollback !== null &&
      actions.length > 0 &&
      source?.event.type !== "resumed" &&
      !(await this.#leaseConfirmed(r.shard))
    ) {
      if (r.state === source?.produced) {
        await this.#restoreState(r, rollback);
        throw new LeaseExpiredError(r.shard);
      }
      this.#d.log.warn(
        { botId: r.botId, shard: r.shard },
        "lease not confirmed but state moved on; sending under epoch fencing",
      );
    }
    const cancels = actions.flatMap((a) => (a.type === "cancel" ? [a.clOrdID] : []));
    // BD-02: quyết định ghi cùng bước với lệnh đặt mang clOrdID của các lệnh đó, để Decisions hiện kết quả (Filled /
    // Cancelled / Rejected / Open) theo trạng thái lệnh thật.
    const placed = places.length === 0 ? undefined : { orders: places.map((o) => o.clOrdID) };
    for (const a of actions) {
      if (a.type === "log") {
        // Bot copy tiền thật bỏ qua tín hiệu: thêm outbox trong CÙNG transaction ghi bot_events
        // (DEC-212). Tối đa 1 tin / bot / market / 10 phút.
        // market_off (trader giao dịch ở market không có trong bot): chỉ ghi nhật ký, không gửi tin (PM chốt 4b).
        const skipped =
          a.decision === "Skipped" && source !== null && skipReason(a.why) !== "market_off"
            ? this.#copyAlerts(r, () => {
                const market = skipMarket(r.config, source.prev, source.event);
                return r.skipGate.allow(market, at)
                  ? [skippedAlert(r.botId, market, a.why, at)]
                  : [];
              })
            : [];
        await this.#event(
          r,
          "decision",
          a.decision,
          a.why,
          at,
          async (tx) => {
            for (const data of skipped)
              await tx.insert(outbox).values({
                topic: "jobs.notify",
                payload: {
                  ...notifyOwner(r.account),
                  type: "copy_bot_skipped",
                  data,
                  dedupeKey: `copy_bot_skipped:${data.botId}:${data.market ?? "*"}:${String(data.at)}`,
                },
              });
            // Sự cố tiền thật chiến lược tự phát hiện (DEC-313, DEC-317): báo team cùng transaction.
            if (a.teamAlert !== undefined && !r.paper)
              await tx.insert(outbox).values(
                teamIncidentRow({
                  kind: a.teamAlert,
                  botId: r.botId,
                  market: r.market,
                  detail: a.why,
                }),
              );
          },
          this.#decisionPayload(r, placed, a.payload),
        );
      }
      if (a.type === "flag")
        await this.#fenced(r, (tx) =>
          tx.update(bots).set({ needsAttention: a.needsAttention }).where(eq(bots.id, r.botId)),
        );
    }
    // Rút lệnh vì giá Binance đã chạy qua: ghi Decisions lúc SoDEX xác nhận, kèm giờ Binance của chính lần cập nhật này.
    const binanceAt = source?.event.type === "fair" ? source.event.binanceAt : undefined;
    if (cancels.length > 0) await this.#cancel(r, cancels, binanceAt);
    for (const a of actions) if (a.type === "modifyStop") await this.#modifyStop(r, a, at);
    for (const a of actions) if (a.type === "amend") await this.#amend(r, a, at);
    // Chốt cứng: lệnh Perps mở vị thế không bao giờ được gửi khi SoDEX chưa xác nhận đòn bẩy của bot.
    if (!r.leverageSet && places.some((o) => o.engine === "perps" && !o.reduceOnly)) {
      const lev = await this.#ensureLeverage(r, at);
      if (lev !== "ok") {
        if (lev !== "not_sent") await this.#pauseBot(r, ReasonCode.orderRejected);
        return;
      }
    }
    // Bot `news_signal` mainnet (#419 engine A, lớp engine của DEC-360 mục 6): lệnh mở chỉ đi khi là limit IOC Perps có giá
    // và giá × khối lượng ≤ 200 USDC, bot đang `running` (không chỉ "chưa dừng"), và SoDEX đã xác nhận 1× isolated cho đúng
    // market đó. Sai một điều thì lệnh không được ghi, không được gửi; chiến lược nhận `orderReject`.
    if (r.strategy === Strategy.newsSignal && places.some((o) => !o.reduceOnly)) {
      const st = await this.#currentState(r.botId);
      const refused = new Map<string, string>();
      for (const o of places) {
        if (o.reduceOnly) continue;
        const code =
          newsOpenBlocked(o) ??
          (!r.newsEntries
            ? NewsEntryBlock.accessOff
            : st !== BotState.running
              ? NewsEntryBlock.botNotRunning
              : !r.leverageDone.has(newsLeverageKey(o.market, newsLeverageOf(r.config)))
                ? NewsEntryBlock.leverageNotSet
                : null);
        if (code !== null) refused.set(o.clOrdID, code);
      }
      if (refused.size > 0) {
        places = places.filter((o) => !refused.has(o.clOrdID));
        this.#d.log.warn(
          { botId: r.botId, state: st, refused: Object.fromEntries(refused) },
          "news signal opening order not sent",
        );
        const echo = source?.event.type === "orderReject" && refused.has(source.event.clOrdID);
        if (!echo)
          for (const [clOrdID, code] of refused)
            await this.#feed(r, { type: "orderReject", at, clOrdID, code });
      }
    }
    // Bot vừa được yêu cầu dừng trong lúc bước chiến lược này chạy (DEC-255): đọc lại trạng thái ngay trước khi gửi, không
    // gửi lệnh mở vị thế của chiến lược. Trước đây chỉ kiểm tra ở đầu sự kiện: một sự kiện giá bắt đầu trước lúc Stop vẫn
    // đặt được lệnh mua sau lúc Stop, khớp khi bot đã dừng và vị thế nằm lại không ai đóng. Chỉ áp cho bước chiến lược
    // (`source`): lệnh đóng do engine dựng khi Stop (`#stopBot`, Spot không reduce-only) luôn đi. Chỉ khi đang dừng / đã
    // dừng; bot pause giữ hành vi cũ.
    // DEC-435 (#719): chặn cả lệnh reduce-only (stop loss gốc, TP…) của bước chiến lược, vì Stop tự huỷ và tự đóng: stop
    // loss đặt song song với Stop từng nằm lại trên SoDEX sau khi bot đã `stopped`. Trừ `news_signal` (Stop đi qua chiến
    // lược, Keep giữ runner quản lý lệnh sau khi dừng).
    const blockable = (o: OrderIntent) => r.strategy !== Strategy.newsSignal || !o.reduceOnly;
    if (source !== null && places.some(blockable)) {
      // Stop đã bắt đầu (cờ trong bộ nhớ): bot đang `stopping`, không cần đọc DB.
      // "Sell and stop" (DEC-409) cần trạng thái thật (`stopping` hay đã `stopped`) nên vẫn đọc DB.
      const st =
        r.stopRun === true && !this.#sellingStop(r)
          ? BotState.stopping
          : await this.#currentState(r.botId);
      if (st === BotState.stopping || st === BotState.stopped || st === BotState.archived) {
        // Miễn duy nhất (DEC-409): lệnh bán Spot tag `close:sell:` của chính bot Stock Index đang "Sell and stop", và chỉ
        // khi bot còn `stopping` (đã `stopped` / `archived` thì bỏ như mọi lệnh khác).
        const exempt = (o: OrderIntent) =>
          st === BotState.stopping && this.#sellingStop(r) && isSellStopOrder(o);
        const dropped = places.filter((o) => blockable(o) && !exempt(o));
        places = places.filter((o) => !blockable(o) || exempt(o));
        if (dropped.length > 0)
          this.#d.log.info(
            { botId: r.botId, state: st, dropped: dropped.length },
            "opening orders not sent: bot is stopping",
          );
        // Báo chiến lược để nó không coi các lệnh này là đang sống. Không báo tiếp nếu chính bước này là phản hồi của một
        // lần báo như vậy (không lặp); bot đang dừng nên lệnh pause của chiến lược (nếu có) không đổi trạng thái.
        const echo = source.event.type === "orderReject" && source.event.code === "BOT_NOT_RUNNING";
        if (!echo)
          for (const o of dropped)
            await this.#feed(r, {
              type: "orderReject",
              at,
              clOrdID: o.clOrdID,
              code: "BOT_NOT_RUNNING",
            });
      }
    }
    // DEC-443: lệnh ra limit nằm sổ của Hedge trên Ondo đi không kèm reduce-only (#750), nên đọc vị thế Ondo ngay trước mỗi
    // lần gửi (kể cả lần thử lại) và kẹp khối lượng theo vị thế thật (như DEC-436). Vị thế về 0 / ngược chiều, hoặc đọc lỗi:
    // không gửi, chiến lược nhận `orderReject` (tính như lần thử không khớp).
    // Pool Bot (P2 #758): lệnh đóng post-only của trần tồn kho cũng là lệnh ra limit nằm sổ trên Ondo, cùng chặn.
    if (
      source !== null &&
      (r.strategy === Strategy.hedge || r.strategy === Strategy.poolMaker) &&
      places.some((o) => this.#ondoRestingExit(r, o))
    ) {
      const held = await this.#clampOndoExits(r, places);
      places = held.places;
      // Pool Bot: sổ cái có thể lệch vị thế thật; kiểm vị thế (và `positionSync`) ở lượt kế tiếp, không chờ hết nhịp.
      if (r.strategy === Strategy.poolMaker && held.refused.size > 0)
        this.#positionCheckAt.delete(r.account.id);
      for (const [clOrdID, code] of held.refused)
        await this.#feed(r, { type: "orderReject", at, clOrdID, code });
    }
    // Pool Bot (P2 #758, DEC-447): lệnh mở chỉ đi khi tổng lệnh mở đang nằm (phía lớn hơn) / đòn bẩy vừa margin khả dụng
    // Ondo đọc ngay trước khi gửi. Không vừa: bỏ lệnh mới xa giá giữa nhất trước; đọc lỗi: không gửi lệnh mở nào.
    if (
      source !== null &&
      r.strategy === Strategy.poolMaker &&
      !r.paper &&
      places.some((o) => !o.reduceOnly)
    ) {
      const held = await this.#poolMarginCheck(r, places);
      places = places.filter((o) => !held.refused.has(o.clOrdID));
      const message = held.message;
      for (const clOrdID of held.refused)
        await this.#feed(r, {
          type: "orderReject",
          at,
          clOrdID,
          code: POOL_MARGIN_SHORT,
          ...(message === null ? {} : { message }),
        });
    }
    // Quy tắc 7 (DEC-409), lớp engine: lệnh bán "Sell and stop" của một market không đi khi bot còn lệnh `unknown` ở market
    // đó (chiến lược đã tự chờ; đây là lưới an toàn). DEC-416: chỉ tính lệnh `unknown` chiến lược CHƯA được báo kết thúc
    // (`done_fed_at` null); lệnh đã bỏ cuộc và đã báo (`#farmGaveUp`) giữ status `unknown` mãi nhưng không chặn nữa. Lệnh bị
    // giữ không rời DeskLabs: báo `orderReject` mã SELL_WAIT_UNKNOWN (chiến lược ghi Decisions một lần, không tính là
    // SoDEX từ chối, thử lại nhịp sau).
    if (source !== null && places.some(isSellStopOrder)) {
      const markets = [...new Set(places.filter(isSellStopOrder).map((o) => o.market))];
      const busy = new Set(
        (
          await this.#d.db
            .select({ market: orders.market })
            .from(orders)
            .where(
              and(
                eq(orders.botId, r.botId),
                eq(orders.status, "unknown"),
                isNull(orders.doneFedAt),
                inArray(orders.market, markets),
              ),
            )
        ).map((o) => o.market),
      );
      const held = places.filter((o) => isSellStopOrder(o) && busy.has(o.market));
      if (held.length > 0) {
        places = places.filter((o) => !held.includes(o));
        this.#d.log.info(
          { botId: r.botId, held: held.map((o) => o.market) },
          "sell-and-stop order not sent: an earlier order on that market is still unknown",
        );
        for (const o of held)
          await this.#feed(r, {
            type: "orderReject",
            at,
            clOrdID: o.clOrdID,
            code: SELL_WAIT_UNKNOWN,
          });
      }
    }
    if (places.length > 0) {
      // Bối cảnh lúc đặt (#233) dựng trước, ghi cùng dòng `unknown` (không thêm lần ghi, không đổi lệnh gửi đi).
      const contexts = this.#orderContexts(r, actions);
      // Ghi trước (unknown) rồi mới gửi; đã có (chạy lại sau chuyển shard) thì không gửi lại.
      const fresh = await this.#fenced(r, async (tx) => {
        const inserted = await tx
          .insert(orders)
          .values(
            places.map((o) => ({
              botId: r.botId,
              ...this.#orderAccountColumns(accountFor(r, o.market)),
              clOrdId: o.clOrdID,
              market: o.market,
              engine: o.engine,
              side: o.side,
              type: o.type,
              timeInForce: o.timeInForce,
              price: o.price ?? null,
              size: o.quantity,
              status: "unknown" as const,
              reduceOnly: o.reduceOnly,
              tag: o.tag,
              epoch: r.epoch,
              submittedAt: new Date(at),
              context: contexts.get(o.clOrdID) ?? null,
            })),
          )
          .onConflictDoNothing()
          .returning({ clOrdId: orders.clOrdId });
        return new Set(inserted.map((x) => x.clOrdId));
      });
      // Giới hạn per-trade (Risk Center, server chặn) và chống self-trade: bị chặn thì không tới SoDEX.
      const candidates = places.filter((o) => fresh.has(o.clOrdID));
      const perTrade = await this.#perTradeBlocked(r, candidates);
      const selfTrade = await this.#selfTradeBlocked(
        r,
        candidates.filter((o) => !perTrade.includes(o)),
      );
      const blocked = [...perTrade, ...selfTrade];
      for (const o of blocked) {
        const self = selfTrade.includes(o);
        const code = self ? "SELF_TRADE_BLOCKED" : "RISK_PER_TRADE";
        await this.#fenced(r, (tx) =>
          tx
            .update(orders)
            .set({ status: "rejected", rejectCode: code })
            .where(and(this.#runnerOrders(r), eq(orders.clOrdId, o.clOrdID))),
        );
        await this.#event(
          r,
          "risk",
          `Blocked ${o.side} ${o.quantity} ${o.market}`,
          self
            ? "It would have traded with your own open order (SELF_TRADE_BLOCKED)."
            : "Order is larger than the per-trade risk limit.",
          at,
        );
        await this.#feed(r, { type: "orderReject", at, clOrdID: o.clOrdID, code });
      }
      const ready = places.filter((o) => fresh.has(o.clOrdID) && !blocked.includes(o));
      // DEC-435 (#719): Stop bắt đầu trong lúc bước chiến lược này đang ghi lệnh (sau lần đọc trạng thái ở trên). Kiểm tra
      // đồng bộ, không `await` nào giữa đây và lúc gửi: Stop bắt đầu trước thì lệnh không đi; Stop bắt đầu sau thì dòng
      // `orders` đã có và Stop thấy nó (huỷ, chờ đối soát). Lệnh chưa rời DeskLabs: ghi `rejected` như lệnh bị chặn khác.
      const late =
        source !== null && r.stopRun === true
          ? ready.filter((o) => blockable(o) && !(this.#sellingStop(r) && isSellStopOrder(o)))
          : [];
      for (const o of late) {
        await this.#fenced(r, (tx) =>
          tx
            .update(orders)
            .set({ status: "rejected", rejectCode: "BOT_NOT_RUNNING" })
            .where(and(this.#runnerOrders(r), eq(orders.clOrdId, o.clOrdID))),
        );
        this.#d.log.info(
          { botId: r.botId, clOrdID: o.clOrdID, tag: o.tag },
          "order not sent: the bot started stopping while it was being placed",
        );
        if (!(source?.event.type === "orderReject" && source.event.code === "BOT_NOT_RUNNING"))
          await this.#feed(r, {
            type: "orderReject",
            at,
            clOrdID: o.clOrdID,
            code: "BOT_NOT_RUNNING",
          });
      }
      const toSend = ready.filter((o) => !late.includes(o));
      if (toSend.length > 0) {
        const results = await r.gateway.submit(
          r.account,
          toSend,
          { shard: r.shard, epoch: r.epoch },
          r.builderRate,
        );
        // Account của lệnh (bot `multi`: leg của market lệnh).
        const accountOfIntent = (id: string) =>
          accountFor(r, toSend.find((o) => o.clOrdID === id)?.market ?? r.market);
        const notSent = results.filter(
          (x): x is Extract<typeof x, { outcome: "not_sent" }> => x.outcome === "not_sent",
        );
        const firstNotSent = notSent[0];
        if (
          firstNotSent !== undefined &&
          rollback !== null &&
          notSent.length === results.length &&
          // Fill / ack đã đổi state trong lúc gửi: không hoàn tác (sẽ ghi đè sổ cái); xử lý như từng lệnh not_sent.
          r.state === source?.produced
        ) {
          // Không lệnh nào rời DRIFT (signer lỗi): hoàn tác bước chiến lược và xoá dòng lệnh tạm. clOrdID tất
          // định nên lần thử sau (sau backoff) sinh lại đúng các lệnh này.
          const ids = toSend.map((o) => o.clOrdID);
          r.state = rollback;
          // clOrdID tất định: lần đặt lại sau backoff không được bị một lệnh huỷ cũ đang chờ huỷ mất (DEC-254).
          for (const id of ids) {
            this.#pendingCancels.get(r.botId)?.delete(id);
            this.#inflightCancels.delete(id);
          }
          await this.#fenced(r, async (tx) => {
            await tx
              .delete(orders)
              .where(
                and(
                  this.#runnerOrders(r),
                  inArray(orders.clOrdId, ids),
                  eq(orders.status, "unknown"),
                ),
              );
            // Bot `news_signal` (PM chốt engine A điểm 5): bước được hoàn tác thì delivery và lệnh news của tín hiệu đó cũng
            // bỏ, để vòng sau giao lại được trong hạn của tín hiệu (không có delivery "accepted" mà không có lệnh).
            if (r.strategy === Strategy.newsSignal && source?.event.type === "newsSignal") {
              const signalId = source.event.signal.id;
              await tx
                .delete(newsSignalTrades)
                .where(
                  and(eq(newsSignalTrades.botId, r.botId), eq(newsSignalTrades.signalId, signalId)),
                );
              await tx
                .delete(newsSignalDeliveries)
                .where(
                  and(
                    eq(newsSignalDeliveries.botId, r.botId),
                    eq(newsSignalDeliveries.signalId, signalId),
                  ),
                );
            }
            await tx
              .update(botRuntime)
              .set({ state: r.state, updatedAt: new Date() })
              .where(eq(botRuntime.botId, r.botId));
          });
          await this.#notSent(r, firstNotSent.code, at, accountOfIntent(firstNotSent.clOrdID));
          return;
        }
        if (notSent.length < results.length) r.blocked = null;
        // Báo lý do trước (vd `API_KEY_UNUSABLE` cho cả account), rồi mới đưa orderReject cho chiến lược.
        // Lệnh đóng của Stop (`source` null) có đường thử lại riêng (#sendCloses): không backoff / pause / ghi lỗi ở đây.
        if (firstNotSent !== undefined && source !== null)
          await this.#notSent(r, firstNotSent.code, at, accountOfIntent(firstNotSent.clOrdID));
        let reduceRejected: {
          o: OrderIntent;
          res: { code: string; message: string | null };
        } | null = null;
        let marginRejected: { o: OrderIntent | undefined; message: string | null } | null = null;
        for (const res of results) {
          if (res.outcome === "ok") {
            r.marginRejects = 0;
            const sentOk = toSend.find((o) => o.clOrdID === res.clOrdID);
            if (sentOk?.reduceOnly === true && sentOk.stop === undefined) {
              r.reduceRejects = 0;
              r.makerReduceRejects = 0;
            }
            await this.#fenced(r, async (tx) => {
              const where = and(this.#runnerOrders(r), eq(orders.clOrdId, res.clOrdID));
              await tx
                .update(orders)
                .set({ ...orderIdColumns(res.orderId), ackedAt: new Date(at) })
                .where(where);
              // User stream có thể đã báo khớp / bị từ chối trước response này: không ghi đè về "open" (DEC-122).
              await tx
                .update(orders)
                .set({ status: "open" })
                .where(and(where, eq(orders.status, "unknown")));
            });
            await this.#ack(r, at);
            await this.#feed(r, { type: "orderAck", at, clOrdID: res.clOrdID });
            // Chiến lược đã rút lệnh này lúc nó còn đang gửi (DEC-254): huỷ ngay khi SoDEX nhận.
            if (this.#pendingCancels.get(r.botId)?.has(res.clOrdID) === true)
              try {
                await this.#cancel(r, [res.clOrdID]);
              } catch (error) {
                // Lệnh vẫn trong danh sách chờ huỷ, vòng sau thử lại; các kết quả còn lại của lô vẫn phải được ghi.
                if (error instanceof FencedError && !(error instanceof LeaseExpiredError))
                  throw error;
                this.#d.log.warn({ err: error, botId: r.botId }, "cancel after ack failed");
              }
          } else if (res.outcome === "not_sent") {
            // Chưa rời DRIFT: không phải `unknown`, không cần đối soát. Ghi not_placed để sổ lệnh đúng.
            await this.#fenced(r, (tx) =>
              tx
                .update(orders)
                .set({ status: "not_placed", rejectCode: res.code })
                .where(and(this.#runnerOrders(r), eq(orders.clOrdId, res.clOrdID))),
            );
            await this.#feed(r, { type: "orderReject", at, clOrdID: res.clOrdID, code: res.code });
          } else if (res.outcome === "rejected") {
            await this.#fenced(r, (tx) =>
              tx
                .update(orders)
                .set({ status: "rejected", rejectCode: res.code, rejectMessage: res.message })
                .where(and(this.#runnerOrders(r), eq(orders.clOrdId, res.clOrdID))),
            );
            const sent = toSend.find((o) => o.clOrdID === res.clOrdID);
            this.#d.log.warn(
              { botId: r.botId, clOrdID: res.clOrdID, code: res.code, message: res.message },
              r.paper
                ? "paper order rejected (simulated)"
                : `order rejected by ${exchangeName(accountOfIntent(res.clOrdID))}`,
            );
            if (!r.paper) await this.#logReject(r, res.code, res.message, sent, at);
            // Đếm trước khi báo chiến lược: bước chiến lược có thể gửi tiếp lệnh mới trong cùng lượt.
            const margin = isInsufficientMarginReject(res.code, res.message);
            if (margin) {
              r.marginRejects += 1;
              r.marginRejectTimes.push(this.#d.now());
              marginRejected = { o: sent, message: res.message };
            }
            // #497: lệnh reduce-only bị từ chối vì SoDEX không có vị thế: sổ cái Market Making có thể sai, đọc lại vị thế
            // của account ở lượt kiểm tra kế tiếp (không chờ hết POSITION_CHECK_MS).
            const noPosition = sent?.reduceOnly === true && isPositionNotFoundReject(res.message);
            if (noPosition && r.strategy === Strategy.volumeMaker)
              this.#positionCheckAt.delete(r.account.id);
            await this.#feed(r, {
              type: "orderReject",
              at,
              clOrdID: res.clOrdID,
              code: res.code,
              sodex: true,
              ...(margin ? { insufficientMargin: true } : {}),
              ...(noPosition ? { positionNotFound: true } : {}),
              ...(res.message == null || res.message.trim() === ""
                ? {}
                : { message: res.message.trim() }),
            });
            // Stop loss gốc bị từ chối (DEC-118) không phải lệnh đóng thật: chiến lược tự giữ SL, không pause.
            if (sent?.reduceOnly === true && sent.stop === undefined)
              reduceRejected = { o: sent, res };
          } else
            await this.#fenced(r, (tx) =>
              tx.insert(outbox).values({
                topic: "jobs.notify",
                payload: {
                  ...notifyOwner(r.account),
                  type: "unknown_order",
                  data: { botId: r.botId, clOrdID: res.clOrdID },
                },
              }),
            );
          // unknown: giữ nguyên, #reconcile sẽ đối soát; không gửi lại (quy tắc 1.7).
        }
        if (marginRejected !== null && (await this.#marginRejected(r, marginRejected, at))) return;
        if (
          reduceRejected !== null &&
          (await this.#reduceOnlyRejected(r, reduceRejected.o, reduceRejected.res, at))
        )
          return;
      }
    }
    const halt = actions.find(
      (a): a is Extract<StrategyAction, { type: "pause" | "stop" }> =>
        a.type === "pause" || a.type === "stop",
    );
    if (halt?.type === "pause") await this.#pauseBot(r, halt.reason);
    if (halt?.type === "stop") await this.#stopBot(r, halt.reason, halt.close);
  }

  readonly #riskCache = new Map<
    string,
    { at: number; equity: string | null; perTradePct: string | null }
  >();

  /**
   * Chống self-trade (VOLUME_MAKER.md mục 17.3.1; SoDEX không có STP): lệnh limit mua phải thấp hơn ask thấp nhất,
   * lệnh bán phải cao hơn bid cao nhất trong các lệnh đang mở của **cả account** trên market đó (mọi bot) và của
   * chính batch này. Mỗi account chỉ có một writer (shard lease) nên không có race.
   */
  async #selfTradeBlocked(r: Runner, list: readonly OrderIntent[]): Promise<OrderIntent[]> {
    const limits = list.filter((o) => o.type === "limit" && o.price !== undefined);
    if (limits.length === 0) return [];
    const batch = new Set(list.map((o) => o.clOrdID));
    const markets = [...new Set(limits.map((o) => o.market))];
    const open = (
      await this.#d.db
        .select({
          clOrdId: orders.clOrdId,
          market: orders.market,
          side: orders.side,
          price: orders.price,
        })
        .from(orders)
        .innerJoin(bots, eq(bots.id, orders.botId))
        .where(
          and(
            this.#runnerOrders(r),
            // Lệnh paper không nằm trên sổ SoDEX: bot thật chỉ so với lệnh thật, bot paper chỉ so với lệnh của chính nó.
            r.paper ? eq(orders.botId, r.botId) : eq(bots.mode, "live"),
            inArray(orders.market, markets),
            inArray(orders.status, ["open", "partially_filled", "unknown"]),
          ),
        )
    ).filter((x) => !batch.has(x.clOrdId) && x.price !== null);
    const blocked: OrderIntent[] = [];
    for (const o of limits) {
      const price = dec(o.price ?? "0");
      const others = [
        ...open
          .filter((x) => x.market === o.market)
          .map((x) => ({ side: x.side, price: x.price ?? "0" })),
        ...limits
          .filter((x) => x !== o && x.market === o.market && !blocked.includes(x))
          .map((x) => ({ side: x.side, price: x.price ?? "0" })),
      ];
      const crosses = others.some((x) =>
        o.side === "buy"
          ? x.side === "sell" && price.gte(x.price)
          : x.side === "buy" && price.lte(x.price),
      );
      if (crosses) blocked.push(o);
    }
    return blocked;
  }

  async #perTradeBlocked(r: Runner, list: readonly OrderIntent[]): Promise<OrderIntent[]> {
    if (list.length === 0) return [];
    // Account Ondo không có giới hạn rủi ro theo account ở P4 (DEC-422): chỉ giới hạn của bot; không đọc bảng SoDEX. Bot
    // `multi` bỏ qua như bot Ondo (S14.1 mục 7: chỉ giới hạn mức bot).
    if (r.account.venue === Venue.ondo || r.legAccounts !== undefined) return [];
    const now = this.#d.now();
    let c = this.#riskCache.get(r.account.id);
    if (c === undefined || now - c.at > 30_000) {
      const [limits] = await this.#d.db
        .select({ perTradePct: riskLimits.perTradePct })
        .from(riskLimits)
        .where(eq(riskLimits.sodexAccountId, r.account.id))
        .limit(1);
      const [snap] = await this.#d.db
        .select({ equity: equitySnapshots.equity })
        .from(equitySnapshots)
        .where(eq(equitySnapshots.sodexAccountId, r.account.id))
        .orderBy(desc(equitySnapshots.at))
        .limit(1);
      c = { at: now, equity: snap?.equity ?? null, perTradePct: limits?.perTradePct ?? null };
      this.#riskCache.set(r.account.id, c);
    }
    if (c.equity === null || c.perTradePct === null) return [];
    const { equity, perTradePct } = c;
    return list.filter((o) => {
      const price = o.price ?? this.#lastPrice.get(o.market);
      return (
        price !== undefined &&
        exceedsPerTrade(dec(price).mul(o.quantity).toString(), equity, perTradePct)
      );
    });
  }

  /**
   * Lệnh reduce-only bị từ chối: thường do vị thế trên SoDEX đã đóng hoặc nhỏ hơn sổ của bot. Quá
   * `MAX_REDUCE_ONLY_REJECTS` lần liên tiếp thì pause `ORDER_REJECTED` kèm câu lỗi SoDEX. Trả true khi đã pause.
   */
  async #reduceOnlyRejected(
    r: Runner,
    o: OrderIntent,
    res: { code: string; message: string | null },
    at: number,
  ): Promise<boolean> {
    // Lệnh đóng khi Stop chỉ gửi một lần và bot đang dừng: không pause, câu lỗi đã lưu trên dòng lệnh.
    if (o.tag === "close") return false;
    const market = o.type === "market";
    if (market) r.reduceRejects += 1;
    else r.makerReduceRejects += 1;
    const limit = market ? MAX_REDUCE_ONLY_REJECTS : MAX_MAKER_REDUCE_REJECTS;
    if ((market ? r.reduceRejects : r.makerReduceRejects) < limit) return false;
    r.reduceRejects = 0;
    r.makerReduceRejects = 0;
    const ex = exchangeName(accountFor(r, o.market));
    const sodex =
      res.message === null ? `${ex} code ${res.code}` : `${ex} code ${res.code}: ${res.message}`;
    await this.#event(
      r,
      "error",
      `Paused: ${ex} rejected ${String(limit)} reduce-only orders in a row`,
      `Last: ${o.side} ${o.quantity} ${o.market} (${sodex}). Your ${o.market} position on ${ex} may already be closed or smaller than the bot expects. Check Positions on ${ex} before you resume.`,
      at,
    );
    await this.#pauseBot(r, ReasonCode.orderRejected, `${String(limit)} reduce-only rejects`);
    return true;
  }

  /**
   * Lệnh bị SoDEX từ chối vì thiếu margin: đủ `MAX_MARGIN_REJECTS` lần liên tiếp hoặc `MARGIN_REJECTS_IN_WINDOW` lần
   * trong `MARGIN_REJECT_WINDOW_MS` thì pause `ORDER_REJECTED` (thông báo + Needs you như mọi pause), không gửi lại mãi
   * (quy tắc 1.7). Lệnh đang mở được giữ (DOMAIN.md 7.2); Resume chạy tiếp như các pause khác. Trả true khi đã pause.
   */
  async #marginRejected(
    r: Runner,
    last: { o: OrderIntent | undefined; message: string | null },
    at: number,
  ): Promise<boolean> {
    const since = this.#d.now() - MARGIN_REJECT_WINDOW_MS;
    r.marginRejectTimes = r.marginRejectTimes.filter((t) => t > since);
    if (
      r.marginRejects < MAX_MARGIN_REJECTS &&
      r.marginRejectTimes.length < MARGIN_REJECTS_IN_WINDOW
    )
      return false;
    const n = Math.max(r.marginRejects, r.marginRejectTimes.length);
    r.marginRejects = 0;
    r.marginRejectTimes = [];
    // Bot đã pause / đang dừng (vd một bước lồng nhau đã pause): không ghi trùng, để phần còn lại của #execute chạy như cũ.
    const st = await this.#currentState(r.botId);
    if (st === undefined || applyReason(st, ReasonCode.orderRejected) === null) return false;
    this.#d.log.warn(
      { botId: r.botId, rejects: n, message: last.message },
      "pausing bot: SoDEX rejected orders for insufficient margin",
    );
    // Bot `multi`: sàn của lệnh cuối bị từ chối.
    const account = last.o === undefined ? r.account : accountFor(r, last.o.market);
    const what =
      last.o === undefined ? "" : ` Last: ${last.o.side} ${last.o.quantity} ${last.o.market}.`;
    await this.#event(
      r,
      "error",
      marginPauseWhy(exchangeName(account)),
      account.venue === Venue.ondo
        ? `${ONDO_NAME} rejected ${String(n)} orders for insufficient margin (${last.message ?? "insufficient margin"}).${what}`
        : `SoDEX rejected ${String(n)} orders for insufficient margin (SoDEX code -1: ${last.message ?? "insufficient margin"}).${what}`,
      at,
    );
    await this.#pauseBot(r, ReasonCode.orderRejected, `insufficient margin (${String(n)} rejects)`);
    return true;
  }

  /**
   * Ghi Decisions khi SoDEX từ chối lệnh vì lý do thật (mọi mã trừ `NORMAL_REJECT_CODES`), tối đa một dòng mỗi lý do
   * trong `REJECT_LOG_WINDOW_MS`, kèm số lần trong cửa sổ đó: một cơn từ chối liên tục không làm ngập Decisions.
   * Loại `error` nên cũng hiện trong "Recent errors"; số đếm "Refused by SoDEX" (BD-05) vẫn đọc từ bảng `orders`.
   */
  async #logReject(
    r: Runner,
    code: string,
    message: string | null,
    o: { side: string; quantity?: string; size?: string; market: string } | undefined,
    at: number,
  ): Promise<void> {
    const normal: readonly string[] = Object.values(NORMAL_REJECT_CODES);
    if (normal.includes(code)) return;
    const text = message?.trim() ?? "";
    const reason = text === "" ? code : text;
    const key = `${code}|${reason}`;
    const now = this.#d.now();
    const entry = r.rejectLog.get(key) ?? { times: [], loggedAt: null };
    entry.times = entry.times.filter((t) => t > now - REJECT_LOG_WINDOW_MS);
    entry.times.push(now);
    r.rejectLog.set(key, entry);
    if (entry.loggedAt !== null && now - entry.loggedAt < REJECT_LOG_WINDOW_MS) return;
    entry.loggedAt = now;
    const qty = o?.quantity ?? o?.size;
    // Bot `multi`: sàn của lệnh bị từ chối.
    const ex = exchangeName(o === undefined ? r.account : accountFor(r, o.market));
    const last = o === undefined || qty === undefined ? "" : ` Last: ${o.side} ${qty} ${o.market}.`;
    // DeskLabs tự từ chối (market không có trên SoDEX): không nói là SoDEX từ chối, không có mã SoDEX.
    if (code === MARKET_NOT_FOUND) {
      await this.#event(
        r,
        "error",
        `DeskLabs didn't send the order: ${o?.market ?? r.market} is not listed on ${ex}.`,
        last.trim(),
        at,
      );
      return;
    }
    await this.#event(
      r,
      "error",
      rejectLogText(reason, entry.times.length, ex),
      `${ex} code ${code}.${last}`,
      at,
    );
  }

  async #ack(r: Runner, at: number): Promise<void> {
    if (!r.awaitingFirstAck) return;
    r.awaitingFirstAck = false;
    await this.#transition(
      r,
      EngineEvent.confirmedRunning,
      null,
      // Bot paper không gửi gì lên SoDEX: không được ghi là SoDEX đã xác nhận (DEC-105).
      r.paper
        ? "Simulated orders placed. Nothing was sent to SoDEX."
        : `${exchangeName(r.account)} acknowledged the first orders.`,
      at,
    );
  }

  /**
   * Dời giá kích hoạt của stop loss gốc trên SoDEX (DEC-118). Chỉ gửi khi lệnh còn mở trong sổ của DRIFT. SoDEX từ
   * chối thì báo `orderReject` để chiến lược bỏ stop đó và tự giữ SL; không rõ kết quả thì để lần dời sau gửi lại.
   */
  async #modifyStop(
    r: Runner,
    a: Extract<StrategyAction, { type: "modifyStop" }>,
    at: number,
  ): Promise<void> {
    const [row] = await this.#d.db
      .select()
      .from(orders)
      .where(and(this.#runnerOrders(r), eq(orders.clOrdId, a.clOrdID)))
      .limit(1);
    if (row?.status !== "open") return;
    const res = await r.gateway.modifyStop(
      r.account,
      { clOrdID: a.clOrdID, market: row.market, stopPrice: a.stopPrice },
      { shard: r.shard, epoch: r.epoch },
    );
    if (res.outcome === "rejected") {
      this.#d.log.warn(
        { botId: r.botId, clOrdID: a.clOrdID, code: res.code },
        "stop modify rejected by SoDEX",
      );
      await this.#feed(r, { type: "orderReject", at, clOrdID: a.clOrdID, code: res.code });
    }
  }

  /** `version` hiện tại của lệnh Ondo đã sửa giá (id dòng `orders` → số lần đã sửa, DEC-423); thiếu = 0 (chưa sửa). */
  readonly #amendVersions = new Map<string, number>();

  /**
   * Sửa giá một lệnh đang nằm sổ (DEC-423, chỉ cổng có `amend`, tức Ondo). Không bao giờ gửi lại (quy tắc 1.7): mọi kết quả
   * khác `ok` (cổng không hỗ trợ, lệnh không còn mở trong sổ của DeskLabs, sàn từ chối, sai version, chưa gửi được, không
   * rõ) báo `orderReject` kèm `amendFailed` để chiến lược huỷ rồi đặt lại. Sai version thì nhớ version sàn vừa trả cho lần
   * sau.
   */
  async #amend(
    r: Runner,
    a: Extract<StrategyAction, { type: "amend" }>,
    at: number,
  ): Promise<void> {
    const fail = (code: string) =>
      this.#feed(r, { type: "orderReject", at, clOrdID: a.clOrdID, code, amendFailed: true });
    if (r.gateway.amend === undefined) {
      await fail("AMEND_UNSUPPORTED");
      return;
    }
    const [row] = await this.#d.db
      .select()
      .from(orders)
      .where(and(this.#runnerOrders(r), eq(orders.clOrdId, a.clOrdID)))
      .limit(1);
    if (row?.status !== "open" || row.price === null) {
      await fail("AMEND_ORDER_NOT_OPEN");
      return;
    }
    const res = await r.gateway.amend(
      r.account,
      {
        clOrdID: a.clOrdID,
        market: row.market,
        price: a.price,
        version: this.#amendVersions.get(row.id) ?? 0,
        postOnly: row.timeInForce === "GTX",
      },
      { shard: r.shard, epoch: r.epoch },
    );
    if (res.outcome === "ok") {
      this.#amendVersions.set(row.id, res.version);
      await this.#fenced(r, (tx) =>
        tx.update(orders).set({ price: a.price }).where(eq(orders.id, row.id)),
      );
      return;
    }
    if (res.outcome === "version_mismatch" && res.order !== null)
      this.#amendVersions.set(row.id, res.order.version);
    this.#d.log.warn(
      { botId: r.botId, clOrdID: a.clOrdID, outcome: res.outcome },
      "amend not done; cancelling instead",
    );
    await fail(
      res.outcome === "rejected" || res.outcome === "not_sent"
        ? res.code
        : res.outcome === "version_mismatch"
          ? "AMEND_VERSION_MISMATCH"
          : "UNKNOWN",
    );
  }

  /** Lúc sớm nhất được huỷ lại của account đang trong nấc chờ (huỷ bị từ chối cả request); null = huỷ được ngay. */
  #cancelBlockedUntil(accountId: string, now: number): number | null {
    const b = this.#cancelBackoff.get(accountId);
    return b !== undefined && now < b.until ? b.until : null;
  }

  /**
   * Ghi kết quả huỷ của account (DEC-310): mọi kết quả là "SoDEX từ chối cả request" (envelope lỗi) →
   * tăng nấc chờ 5 s → 15 s → 60 s, warn một lần mỗi nấc; có kết quả theo từng lệnh → về 0.
   */
  /**
   * Tách lệnh huỷ theo nấc chờ của account từng leg (bot `multi`, review #738 S2): `send` = leg không bị chặn, gửi ngay;
   * `held` = leg đang chờ, giữ lại tới `until` (sớm nhất trong các leg đang chờ). Một sàn chết không chặn huỷ ở sàn kia.
   * Bot một sàn: một account, như trước.
   */
  #cancelSplit<T extends { market: string }>(
    r: Runner,
    items: readonly T[],
    now: number,
  ): { send: T[]; held: T[]; until: number | null } {
    const send: T[] = [];
    const held: T[] = [];
    let until: number | null = null;
    for (const x of items) {
      const u = this.#cancelBlockedUntil(accountFor(r, x.market).id, now);
      if (u === null) send.push(x);
      else {
        held.push(x);
        if (until === null || u < until) until = u;
      }
    }
    return { send, held, until };
  }

  /** `#noteCancelResults` theo account của leg (bot `multi`); market của lệnh lấy từ `list`. */
  #noteRunnerCancelResults(
    r: Runner,
    list: readonly { clOrdID: string; market: string }[],
    results: readonly CancelResult[],
  ): void {
    if (r.legAccounts === undefined) {
      this.#noteCancelResults(r.account.id, results);
      return;
    }
    const byAccount = new Map<string, CancelResult[]>();
    for (const x of results) {
      const market = list.find((o) => o.clOrdID === x.clOrdID)?.market ?? r.market;
      const id = accountFor(r, market).id;
      byAccount.set(id, [...(byAccount.get(id) ?? []), x]);
    }
    for (const [id, rs] of byAccount) this.#noteCancelResults(id, rs);
  }

  #noteCancelResults(accountId: string, results: readonly CancelResult[]): void {
    if (results.length === 0) return;
    const refused = results.filter(
      (x): x is Extract<CancelResult, { outcome: "rejected" }> =>
        x.outcome === "rejected" && x.scope === "request",
    );
    if (refused.length < results.length) {
      if (results.some((x) => x.outcome !== "unknown")) this.#cancelBackoff.delete(accountId);
      return;
    }
    const prev = this.#cancelBackoff.get(accountId) ?? { n: 0, until: 0, warned: 0 };
    const n = prev.n + 1;
    const step = Math.min(n, CANCEL_REQUEST_BACKOFF_MS.length);
    const delay = CANCEL_REQUEST_BACKOFF_MS[step - 1] ?? 60_000;
    const now = this.#d.now();
    this.#cancelBackoff.set(accountId, {
      n,
      until: now + delay,
      warned: Math.max(prev.warned, step),
    });
    if (step > prev.warned)
      this.#d.log.warn(
        { accountId, code: refused[0]?.code, refusals: n, retryInMs: delay },
        "SoDEX refused the cancel request; cancelling again after a backoff",
      );
  }

  /**
   * Volume Farm (DEC-317): chiến lược coi lệnh vào đã gửi huỷ là còn sống tới khi engine báo kết thúc
   * (`orderDone` / `orderReject`) và gửi huỷ lại mỗi 10 s. Lần huỷ gặp dòng lệnh đã kết thúc thì báo lại: dòng chưa báo
   * (`done_fed_at` null) đi qua `onOrderClosed` như user stream (đúng một lần, sau fill); dòng đã báo mà chiến lược còn chờ
   * (khởi động lại giữa lúc đánh dấu và bước chiến lược) thì báo lại trực tiếp, Volume Farm bỏ qua tin trùng. Không có dòng
   * lệnh và không còn đang gửi: lệnh chưa bao giờ rời DeskLabs (ghi trước rồi mới gửi). Dòng còn mở / `unknown` thì
   * không báo gì: huỷ / đối soát quyết định theo SoDEX.
   */
  async #reportFarmEnded(
    r: Runner,
    ids: readonly string[],
    rows: readonly OrderRow[],
    inflight: readonly string[],
    now: number,
  ): Promise<void> {
    for (const id of ids) {
      if (inflight.includes(id)) continue;
      const row = rows.find((o) => o.clOrdId === id);
      if (row === undefined) {
        await this.#feed(r, { type: "orderReject", at: now, clOrdID: id, code: "NOT_PLACED" });
        continue;
      }
      // Dòng `unknown` đã bỏ cuộc (trước hoặc sau lần huỷ của chiến lược): quyết định như #farmGaveUp (review #239 M2).
      if (row.status === "unknown" && row.unknownGaveUpAt !== null) {
        await this.#farmGaveUp(r, row, now);
        continue;
      }
      if (!["cancelled", "filled", "rejected", "not_placed"].includes(row.status)) continue;
      const nothing = !dec(row.filledSize).gt(0);
      const rejected = (row.status === "rejected" || row.status === "not_placed") && nothing;
      if (!r.paper && row.doneFedAt === null && row.status !== "not_placed") {
        await this.onOrderClosed(
          accountOf(row),
          id,
          rejected ? "rejected" : row.status === "filled" ? "filled" : "cancelled",
          now,
          row.rejectCode,
        );
        continue;
      }
      if (row.doneFedAt === null) await this.#markDone(r, row.id);
      // Báo lại trực tiếp chỉ khi chiến lược còn chờ đúng lệnh này (review m4): không bao giờ gửi tin trùng cho lệnh nó đã
      // coi là xong hay không theo dõi.
      if (r.strategy === Strategy.volumeFarm) {
        const waiting = (r.state as { orders?: Record<string, { done?: boolean }> }).orders?.[id];
        if (waiting === undefined || waiting.done === true) continue;
      } else if (r.module.awaitsEnd?.(r.state, id) !== true) continue;
      await this.#feed(
        r,
        rejected
          ? { type: "orderReject", at: now, clOrdID: id, code: row.rejectCode ?? "REJECTED" }
          : { type: "orderDone", at: now, clOrdID: id },
      );
    }
  }

  async #cancel(
    r: Runner,
    clOrdIDs: readonly string[],
    /** Giờ Binance của lần cập nhật giá gây ra lần huỷ này (ghi Decisions khi SoDEX xác nhận); thiếu = không ghi. */
    binanceAt?: number,
    /**
     * Lần huỷ lúc áp version (#223): không báo lại lệnh đã kết thúc cho chiến lược (version đang được ghi; chiến lược mới
     * tự huỷ lại các lệnh cũ và nhận báo kết thúc ở lần đó).
     */
    applying = false,
  ): Promise<void> {
    const rows = await this.#d.db
      .select()
      .from(orders)
      .where(and(this.#runnerOrders(r), inArray(orders.clOrdId, [...clOrdIDs])));
    let open = rows.filter((o) => o.status === "open" || o.status === "partially_filled");
    // Một Set dùng chung cho mọi lần huỷ của bot (DEC-254): hai lần huỷ chạy song song từng giữ hai Set riêng, lần xong
    // sau với Set rỗng xoá luôn mục của lần kia và lệnh chờ huỷ bị mất (lệnh mồ côi nằm tới lúc quét).
    let pending = this.#pendingCancels.get(r.botId);
    if (pending === undefined) {
      pending = new Set<string>();
      this.#pendingCancels.set(r.botId, pending);
    }
    // Lệnh đặt còn đang gửi (chưa có dòng, hoặc `unknown` chưa được nhận): giữ chờ huỷ, huỷ khi lệnh được nhận (DEC-254).
    const startedAt = this.#d.now();
    const inflight = clOrdIDs.filter((id) => {
      const row = rows.find((o) => o.clOrdId === id);
      if (row !== undefined && !(row.status === "unknown" && row.ackedAt === null)) {
        this.#inflightCancels.delete(id);
        return false;
      }
      const since = this.#inflightCancels.get(id) ?? startedAt;
      if (startedAt - since >= CANCEL_INFLIGHT.maxMs) {
        this.#inflightCancels.delete(id);
        return false;
      }
      this.#inflightCancels.set(id, since);
      return true;
    });
    // Không còn gì mở: bỏ khỏi danh sách chờ huỷ lại.
    for (const id of clOrdIDs)
      if (!open.some((o) => o.clOrdId === id) && !inflight.includes(id)) pending.delete(id);
    for (const id of inflight) pending.add(id);
    if (inflight.length > 0)
      this.#cancelRetryAt.set(r.botId, startedAt - CANCEL_RETRY_MS + CANCEL_NOT_BOOKED.retryMs);
    // Volume Farm chờ SoDEX xác nhận lệnh đã kết thúc trước khi vào lượt mới và huỷ lại theo nhịp
    // (DEC-317): lệnh bot huỷ mà dòng lệnh đã kết thúc thì báo lại cho chiến lược.
    // Chiến lược khác chờ lệnh version cũ kết thúc sau khi áp version mới (#223): báo lại như Volume Farm, chỉ cho lệnh
    // chiến lược còn chờ.
    const awaits = r.module.awaitsEnd;
    if (!applying && r.strategy === Strategy.volumeFarm)
      await this.#reportFarmEnded(r, clOrdIDs, rows, inflight, startedAt);
    else if (!applying && awaits !== undefined) {
      const waited = clOrdIDs.filter((id) => awaits(r.state, id));
      if (waited.length > 0) await this.#reportFarmEnded(r, waited, rows, inflight, startedAt);
    }
    if (open.length === 0) {
      return;
    }
    // Huỷ của account đang bị SoDEX từ chối cả request (key thu hồi, nonce, 429…): chờ hết nấc chờ, giữ chờ huỷ (DEC-TBD-
    // engine-rest-budget). Không gửi gì nên lệnh vẫn `open`, đối soát vẫn chạy.
    // Bot `multi` (review #738 S2): leg đang chờ giữ lại, leg kia vẫn huỷ ngay.
    const split = this.#cancelSplit(r, open, startedAt);
    if (split.until !== null) {
      for (const o of split.held) pending.add(o.clOrdId);
      this.#cancelRetryAt.set(r.botId, split.until - CANCEL_RETRY_MS);
    }
    if (split.send.length === 0) return;
    open = split.send;
    let results: Awaited<ReturnType<Gateway["cancel"]>>;
    try {
      results = await r.gateway.cancel(
        r.account,
        open.map((o) => ({ clOrdID: o.clOrdId, market: o.market, engine: o.engine })),
        { shard: r.shard, epoch: r.epoch },
      );
    } catch (error) {
      // Request huỷ không rời DRIFT (signer lỗi…): lệnh vẫn sống trên SoDEX, giữ "open" và thử lại ở vòng sau.
      for (const o of open) pending.add(o.clOrdId);
      throw error;
    }
    // Bot `multi`: phần của một sàn không rời DeskLabs trong khi sàn kia đã huỷ (S2). Huỷ ở sàn sống đã gửi; ghi nấc chờ
    // theo leg rồi đi đường lỗi như cổng một sàn (key hỏng → pause account), lệnh giữ "open" và thử lại.
    const notSent = cancelNotSentOf(results);
    if (notSent !== null) {
      this.#noteRunnerCancelResults(
        r,
        open.map((o) => ({ clOrdID: o.clOrdId, market: o.market })),
        results,
      );
      for (const o of open) pending.add(o.clOrdId);
      throw notSent;
    }
    // Huỷ không thành (SoDEX từ chối hoặc không rõ): ghi log để lần ra vì sao lệnh còn sống trên sàn. `not_found` có
    // đường riêng ở dưới.
    this.#noteRunnerCancelResults(
      r,
      open.map((o) => ({ clOrdID: o.clOrdId, market: o.market })),
      results,
    );
    for (const x of results)
      if (
        x.outcome !== "ok" &&
        x.outcome !== "not_found" &&
        x.outcome !== "ended" &&
        !(x.outcome === "rejected" && x.scope === "request")
      )
        this.#d.log.warn(
          {
            botId: r.botId,
            clOrdID: x.clOrdID,
            outcome: x.outcome,
            code: x.outcome === "rejected" ? x.code : undefined,
            detail: x.outcome === "unknown" ? x.detail : undefined,
          },
          "cancel not confirmed",
        );
    // Rút lệnh theo giá Binance: ghi Decisions lúc SoDEX xác nhận huỷ, kèm khoảng cách từ lúc Binance chạy.
    if (binanceAt !== undefined) {
      const done = this.#d.now();
      for (const x of results) {
        if (x.outcome !== "ok") continue;
        const o = open.find((y) => y.clOrdId === x.clOrdID);
        if (o === undefined) continue;
        await this.#event(
          r,
          "decision",
          `${o.side === "sell" ? "Ask" : "Bid"} cancelled`,
          `${exchangeName(accountFor(r, o.market))} confirmed the cancel at ${clockTime(done)} UTC, ${String(done - binanceAt)} ms after the move on Binance.`,
          done,
        );
      }
    }
    // OrderNotFound: lệnh vừa được nhận (< CANCEL_NOT_BOOKED.windowMs) có thể chưa vào sổ (DEC-250): huỷ lại sớm, trước
    // khi nó kịp vào sổ và nằm đó. Lệnh cũ hơn không còn trên sổ (đã khớp / đã huỷ): lần huỷ xong, không huỷ lại; lệnh
    // giữ trong danh sách chờ huỷ (không gửi lại) để #reconcileOpen đọc trạng thái cuối ở lượt tới: fill thật nếu có, không
    // thì cancelled; không bao giờ thành `unknown` (DEC-308).
    const now = this.#d.now();
    const isNotFound = (x: CancelResult) =>
      x.outcome === "not_found" ||
      (x.outcome === "unknown" && x.detail?.includes("OrderNotFound") === true);
    const unbooked = (x: CancelResult) => {
      const row = open.find((y) => y.clOrdId === x.clOrdID);
      const since = (row?.ackedAt ?? row?.submittedAt)?.getTime();
      return since !== undefined && now - since < CANCEL_NOT_BOOKED.windowMs;
    };
    const notBooked = results.some((x) => isNotFound(x) && unbooked(x));
    if (notBooked)
      this.#cancelRetryAt.set(r.botId, now - CANCEL_RETRY_MS + CANCEL_NOT_BOOKED.retryMs);
    // SoDEX từ chối riêng lệnh huỷ này (envelope ok, mã lỗi của lệnh): không nói lệnh đã hết trên sổ. Như OrderNotFound,
    // đọc trạng thái cuối ở #reconcileOpen thay vì tự ghi `cancelled` (DEC-317, quy tắc 1.7).
    const isGone = (x: CancelResult) =>
      x.outcome === "not_found" ||
      x.outcome === "ended" ||
      (x.outcome === "rejected" && x.scope !== "request");
    // Volume Farm: stop trên SoDEX của lượt đã đóng mà huỷ gặp OrderNotFound = SoDEX đã tự huỷ khi vị thế về 0 (DEC-119),
    // hoặc stop đã kích hoạt. Coi là đã kết thúc ngay, không tra lại (không tốn ngân sách khẩn mỗi lượt, PM chốt #248).
    // Fill muộn của nó (nếu có) vẫn an toàn: fill của lệnh chỉ giảm không bao giờ mở vị thế (DEC-317).
    const farm = r.strategy === Strategy.volumeFarm ? (r.state as FarmStateView) : null;
    const stopEnded = new Set(
      results
        .filter((x) => {
          if (x.outcome !== "not_found" || farm === null) return false;
          const row = open.find((y) => y.clOrdId === x.clOrdID);
          const tracked = farm.orders?.[x.clOrdID];
          return (
            row !== undefined &&
            isNativeStop(row) &&
            tracked?.kind === "stop" &&
            tracked.cancelAt !== undefined &&
            farm.xstop?.id !== x.clOrdID
          );
        })
        .map((x) => x.clOrdID),
    );
    let gone = this.#cancelGone.get(r.botId);
    for (const x of results) {
      if (!isGone(x) || stopEnded.has(x.clOrdID)) continue;
      // Sàn nói rõ lệnh đã kết thúc (Ondo, DEC-432): không phải "chưa vào sổ", không huỷ lại sớm.
      if (x.outcome !== "ended" && unbooked(x)) {
        this.#d.log.info(
          { botId: r.botId, clOrdID: x.clOrdID },
          "cancel: order not on the SoDEX book yet; cancelling again shortly",
        );
        continue;
      }
      if (gone === undefined) {
        gone = new Set<string>();
        this.#cancelGone.set(r.botId, gone);
      }
      if (x.outcome === "not_found" || x.outcome === "ended") this.#cancelSaidGone.add(x.clOrdID);
      this.#goneCancelAt.set(x.clOrdID, now);
      if (gone.has(x.clOrdID)) continue;
      gone.add(x.clOrdID);
      const row = open.find((y) => y.clOrdId === x.clOrdID);
      // Đối soát ở lượt #reconcileOpen kế tiếp, không chờ nhịp OPEN_CHECK_MS.
      if (row !== undefined) this.#openChecks.delete(row.id);
      this.#d.log.info(
        {
          botId: r.botId,
          clOrdID: x.clOrdID,
          ...(x.outcome === "ended" ? { final: x.final, code: x.code } : {}),
        },
        x.outcome === "ended"
          ? "cancel: order already ended on the exchange; reading its fills"
          : "cancel: order no longer on the SoDEX book; reconciling its final status",
      );
    }
    // Chỉ coi là đã huỷ khi SoDEX xác nhận đã gỡ (`ok`). Không rõ thì thử lại; không thấy trên sổ hoặc SoDEX từ chối
    // riêng lệnh huỷ thì chờ đối soát (ở trên). Request bị từ chối cả gói (429, key, nonce…) không nói gì về lệnh: như
    // chưa rõ, huỷ lại sau (review #216 F1).
    const settled = new Set(
      results.filter((x) => x.outcome === "ok" || stopEnded.has(x.clOrdID)).map((x) => x.clOrdID),
    );
    const done = open.filter((o) => settled.has(o.clOrdId));
    for (const o of open) {
      if (settled.has(o.clOrdId)) pending.delete(o.clOrdId);
      else pending.add(o.clOrdId);
    }
    // Lệnh đã kết thúc trước lần huỷ (Ondo `order_already_fully_filled` / `order_already_canceled`, DEC-432): đọc lệnh và
    // fill theo `client:<id>` ngay (như #reconcileOpen), fill vào sổ cái của chiến lược. Đọc lỗi hoặc sàn chưa báo trạng
    // thái cuối: để #reconcileOpen đọc ở lượt tới (lệnh đã ở `#cancelGone`), không ghi gì theo phỏng đoán.
    for (const x of results) {
      if (x.outcome !== "ended") continue;
      const row = open.find((y) => y.clOrdId === x.clOrdID);
      if (row === undefined) continue;
      if (await this.#settleEnded(r, row, now)) pending.delete(row.clOrdId);
    }
    if (done.length > 0)
      await this.#fenced(r, (tx) =>
        tx
          .update(orders)
          .set({ status: "cancelled" })
          .where(
            inArray(
              orders.id,
              done.map((o) => o.id),
            ),
          ),
      );
    // Stop của lượt đã đóng đã hết trên SoDEX: báo chiến lược một lần (như user stream), lượt sau không phải chờ.
    for (const id of stopEnded) {
      const row = open.find((y) => y.clOrdId === id);
      if (row !== undefined) await this.onOrderClosed(accountOf(row), id, "cancelled", now);
    }
    // Market Making tính khối lượng còn treo của lệnh đóng cho tới khi SoDEX xác nhận đã gỡ (DEC-100). Volume Farm paper
    // không có user stream báo CANCELED: báo kết thúc ngay để lượt sau không phải chờ (DEC-317). Pool Bot (P2 #758) chờ
    // sàn xác nhận huỷ theo từng ô trước khi đặt lại (DEC-446 mục 4), như Market Making.
    if (
      r.strategy !== Strategy.volumeMaker &&
      r.strategy !== Strategy.poolMaker &&
      !(r.paper && r.strategy === Strategy.volumeFarm)
    )
      return;
    const at = this.#d.now();
    for (const res of results) {
      const o = open.find((x) => x.clOrdId === res.clOrdID);
      // Đánh dấu đã báo: tin CANCELED tới sau từ user stream không báo lần hai.
      if (res.outcome === "ok" && o !== undefined && (await this.#markDone(r, o.id)))
        await this.#feed(r, { type: "orderDone", at, clOrdID: res.clOrdID });
    }
  }

  async #transition(
    r: Runner,
    event: EngineEvent,
    reason: Reason | null,
    /** `why` của event "Running" / "Paused"; null với Pause / Resume của người dùng. */
    why: string | null = null,
    at: number = this.#d.now(),
  ): Promise<void> {
    await this.#fenced(r, async (tx) => {
      const [b] = await tx
        .select({ state: bots.state })
        .from(bots)
        .where(eq(bots.id, r.botId))
        .for("update");
      if (b === undefined) return;
      const next = applyEngineEvent(b.state, event);
      if (next === null) return;
      await tx
        .update(bots)
        .set({
          state: next,
          ...(reason === null ? {} : { reasonCode: reason }),
          ...(next === BotState.stopped ? { positionMismatch: null } : {}),
        })
        .where(eq(bots.id, r.botId));
      await tx.insert(outbox).values({
        topic: `user.${r.account.id}.bot`,
        payload: { botId: r.botId, state: next, reasonCode: reason },
      });
      // Mốc Runtime (BD-06): Start, Resume và Pause của người dùng đều ghi event "Running" / "Paused" cùng transaction với
      // lần đổi trạng thái, để Runtime của lần chạy tính đúng (trước đây Pause / Resume của người dùng không ghi gì).
      if (next === BotState.running || next === BotState.paused)
        await tx.insert(botEvents).values({
          botId: r.botId,
          type: "state",
          decision: next === BotState.running ? "Running" : "Paused",
          why,
          occurredAt: new Date(at),
        });
      // Báo team (DEC-184): bot tiền thật vào running sau một lần Start (starting → running; resume không báo).
      // Vốn tính sẵn ở đây (cùng hàm với Strategy Lab); jobs chỉ hiển thị.
      if (!r.paper && b.state === BotState.starting && next === BotState.running) {
        const cap = botCapitalOf(r.strategy, r.config);
        await tx.insert(outbox).values({
          topic: "jobs.team_ops",
          payload: {
            type: "team_bot_started",
            botId: r.botId,
            capital: cap.capital,
            capitalAsset:
              cap.capital === null ? null : cap.capitalUnit === "base" ? assetOf(r.market) : "USDC",
          },
        });
      }
      if (reason !== null)
        await tx.insert(outbox).values({
          topic: "jobs.notify",
          payload: {
            ...notifyOwner(r.account),
            type: next === "stopped" ? "bot_stopped" : "bot_paused",
            data: { botId: r.botId, reasonCode: reason, ...(r.paper ? { paper: true } : {}) },
          },
        });
    });
  }

  /**
   * Bước Stop của bot `news_signal` (#419 engine B1, DEC-115): đưa `newsStop` cho chiến lược một lần cho mỗi lựa chọn.
   * Keep: TP / SL ở lại SoDEX, thôi áp max hold, Stop kết thúc ngay (runner ở lại quản lý lệnh). Close all: chiến lược đóng
   * từng lệnh bằng market reduce-only, vị thế về 0 mới huỷ TP / SL; bot giữ `stopping` tới khi mọi lệnh đã đóng. Lệnh đóng
   * bị từ chối quá 3 lần thì chiến lược thôi gửi và bật Needs attention, bot vẫn `stopping` (PM chốt engine B điểm 7: không
   * bao giờ ghi `stopped` khi còn vị thế). Trả true khi Stop được làm nốt phần chung (huỷ lệnh còn lại, ghi `stopped`).
   */
  async #newsStopReady(r: Runner, close: boolean): Promise<boolean> {
    const want = close ? "close" : "keep";
    const cur = (r.state as Partial<NewsSignalState>).stopping ?? null;
    // Close all đã bắt đầu thì không quay về Keep; Keep rồi chọn Close all thì đóng.
    if (cur !== want && cur !== "close")
      await this.#feed(r, { type: "newsStop", at: this.#d.now(), close });
    if (!close && cur !== "close") return true;
    return newsTrades(r.state as NewsSignalState).every((t) => t.status === "closed");
  }

  /** Bot Stock Index đang "Sell and stop" (state S6 có `sell.status = selling`). */
  #sellingStop(r: Runner): boolean {
    return (
      r.strategy === Strategy.rebalancing && sellStopActive(r.state as Partial<RebalancingState>)
    );
  }

  /**
   * Bước Stop "Sell and stop" (DEC-409): đưa `sellStop` cho chiến lược đúng một lần (state đã có `sell` thì thôi, kể cả
   * sau khi nạp lại runner). Trả true khi chiến lược báo xong (`sell.status = done`: đã bán hết phần bán được, hoặc quá
   * 24 giờ / bị từ chối và đã ghi phần chưa bán + Needs attention). Lệnh `unknown` vẫn được phần chung đối soát trước khi
   * ghi `stopped`.
   */
  async #sellStopReady(r: Runner): Promise<boolean> {
    const cur = (r.state as Partial<RebalancingState>).sell ?? null;
    if (cur === null) await this.#feed(r, { type: "sellStop", at: this.#d.now() });
    return ((r.state as Partial<RebalancingState>).sell ?? null)?.status === "done";
  }

  /** pause giữ lệnh đang mở (DOMAIN.md mục 7.2). */
  async #pauseBot(
    r: Runner,
    reason: Reason,
    cause?: string,
    /** Trường thêm vào state runtime cùng giao dịch với lần pause (chỉ khi state thật sự đổi). */
    statePatch?: Record<string, unknown>,
  ): Promise<void> {
    const changed = await this.#fenced(r, async (tx) => {
      const [b] = await tx
        .select({ state: bots.state })
        .from(bots)
        .where(eq(bots.id, r.botId))
        .for("update");
      const next = b === undefined ? null : applyReason(b.state, reason);
      if (next === null) return false;
      await tx.update(bots).set({ state: next, reasonCode: reason }).where(eq(bots.id, r.botId));
      if (statePatch !== undefined) {
        r.state = { ...(r.state as Record<string, unknown>), ...statePatch };
        await tx
          .update(botRuntime)
          .set({ state: r.state, updatedAt: new Date() })
          .where(eq(botRuntime.botId, r.botId));
      }
      await tx.insert(outbox).values({
        topic: `user.${r.account.id}.bot`,
        payload: { botId: r.botId, state: next, reasonCode: reason },
      });
      await tx.insert(outbox).values({
        topic: "jobs.notify",
        payload: {
          ...notifyOwner(r.account),
          type: next === "stopped" ? "bot_stopped" : "bot_paused",
          data: { botId: r.botId, reasonCode: reason, ...(r.paper ? { paper: true } : {}) },
        },
      });
      // Báo team (#241): pause vì lỗi khi gửi lệnh của bot tiền thật.
      if (!r.paper && TEAM_PAUSE_REASONS.includes(reason))
        await tx.insert(outbox).values(
          teamIncidentRow({
            kind: "paused_errors",
            botId: r.botId,
            market: r.market,
            detail: cause === undefined ? reason : `${reason} · ${cause}`,
          }),
        );
      return true;
    });
    // Chỉ ghi "Paused" khi state thật sự đổi: bot đang stopping / stopped / paused nhận thêm lệnh pause (ví dụ lệnh
    // reduce-only bị từ chối lúc Stop) thì `applyReason` trả null và không có gì xảy ra (DEC-256).
    if (changed) await this.#event(r, "state", "Paused", reason, this.#d.now());
    // Bot `news_signal` (ví dụ SL bị từ chối): runner chạy tiếp ở chế độ quản lý, chiến lược thôi mở lệnh mới.
    if (changed && r.strategy === Strategy.newsSignal)
      await this.#feed(r, { type: "paused", at: this.#d.now() });
  }

  /**
   * Lệnh mà sàn vừa báo đã kết thúc khi bot xin huỷ (DEC-432): tra `client:<id>`, trạng thái cuối (`filled` / `cancelled`)
   * thì ghi qua #settleOrder (đọc trade, ghi `ondo_fills`, fill vào chiến lược theo `filledSize` nên không đếm trùng, báo
   * kết thúc một lần). Trả `true` khi đã ghi xong; `false` (đọc lỗi, chưa thấy, sàn còn báo đang mở) thì để đối soát.
   */
  async #settleEnded(r: Runner, row: typeof orders.$inferSelect, now: number): Promise<boolean> {
    let found: LookupResult;
    try {
      found = await r.gateway.lookup(this.#rowAccount(r, row), {
        clOrdID: row.clOrdId,
        market: row.market,
        engine: row.engine,
      });
    } catch (error) {
      if (error instanceof FencedError) throw error;
      this.#d.log.warn(
        { err: error, botId: r.botId, clOrdID: row.clOrdId },
        "could not read an order the exchange reported as ended; reconciling next tick",
      );
      return false;
    }
    if (found.status !== "filled" && found.status !== "cancelled") return false;
    await this.#settleOrder(r.shard, r.epoch, this.#rowAccount(r, row), row, found, now, true);
    this.#openChecks.delete(row.id);
    this.#missingSince.delete(row.id);
    this.#cancelGone.get(r.botId)?.delete(row.clOrdId);
    this.#goneCancelAt.delete(row.clOrdId);
    return true;
  }

  /** stop huỷ lệnh của bot rồi (nếu cấu hình) đóng vị thế bằng lệnh reduce-only (DOMAIN.md mục 7.2). */
  async #stopBot(r: Runner, reason: Reason | null, closeIn: boolean): Promise<void> {
    // DEC-435 (#719): từ đây bước chiến lược đang chạy dở không gửi thêm lệnh nào (đặt trước mọi `await`). `news_signal` đi
    // qua chiến lược khi Stop (và Keep giữ runner quản lý lệnh) nên không chặn.
    if (r.strategy !== Strategy.newsSignal) {
      r.stopRun = true;
      r.stopSince ??= this.#d.now();
    }
    let close = closeIn;
    // Chiến lược dừng trong lúc người dùng đang Stop kèm "Close position" (bot `stopping`, closeOnStop = true): giữ lựa
    // chọn của người dùng (keep_base của chiến lược không bỏ được lệnh đóng người dùng đã chọn). Chỉ đọc khi `stopping`:
    // closeOnStop của lần Stop cũ không được reset lúc Start.
    if (reason !== null && !close) {
      const [b] = await this.#d.db
        .select({ state: bots.state, closeOnStop: bots.closeOnStop })
        .from(bots)
        .where(eq(bots.id, r.botId));
      close = b?.state === BotState.stopping && b.closeOnStop;
    }
    // Bot `news_signal` (#419 engine B1): Stop đi qua chiến lược (Keep / Close all), không huỷ / đóng theo sổ cái chung.
    if (r.strategy === Strategy.newsSignal && !(await this.#newsStopReady(r, close))) return;
    // "Sell and stop" của Stock Index (DEC-409): chiến lược bán dần; bot giữ `stopping` tới khi state báo xong (tối đa 24
    // giờ). Xong rồi thì phần chung bên dưới làm như Stop giữ tài sản (S6 không có `ledger` nên không có lệnh đóng chung).
    if (close && r.strategy === Strategy.rebalancing && isStockIndexConfig(r.strategy, r.config)) {
      if (!(await this.#sellStopReady(r))) return;
      close = false;
    }
    const open = await this.#d.db
      .select({ clOrdId: orders.clOrdId })
      .from(orders)
      .where(and(eq(orders.botId, r.botId), inArray(orders.status, ["open", "partially_filled"])));
    // Stop-Keep của bot news: TP / SL đang nằm trên SoDEX ở lại (`keepOnStop`), chỉ huỷ phần còn lại.
    const keep = new Set(
      r.strategy === Strategy.newsSignal ? (r.module.keepOnStop?.(r.state) ?? []) : [],
    );
    // Lệnh SoDEX đã báo không còn trên sổ (`#cancelGone`) không gửi huỷ lại ở mỗi nhịp Stop: #reconcileOpen đọc trạng thái
    // cuối (và tự huỷ lần cuối), #retryCancels huỷ lại chậm.
    const gone = this.#cancelGone.get(r.botId);
    try {
      await this.#cancel(
        r,
        open.map((o) => o.clOrdId).filter((id) => !keep.has(id) && gone?.has(id) !== true),
      );
    } catch (error) {
      // Bot SoDEX (DEC-435 B2): huỷ chưa rời DeskLabs thì lệnh còn `open` và `#sodexStopClean` giữ `stopping` tới mốc bỏ
      // cuộc; key không ký được thì bỏ cuộc ngay. Bot khác giữ hành vi cũ (ném lỗi, nhịp sau thử lại).
      if (error instanceof FencedError || !this.#sodexLive(r)) throw error;
      if (error instanceof NotSentError && KEY_BROKEN.has(error.code)) r.stopKeyBroken = true;
      this.#d.log.warn({ err: error, botId: r.botId }, "stop cancel not sent");
    }
    await this.#ondoStopSweep(r);
    // Lệnh có kết quả `unknown` (timeout) có thể đã nằm trên SoDEX (quy tắc 1.7). Trước đây Stop bỏ qua chúng rồi bỏ
    // runner, nên không ai đối soát / huỷ: lệnh mồ côi nằm lại (harness tranh chấp). Stop của người dùng giữ bot ở
    // `stopping` tới khi #reconcile đối soát xong (≤ NOT_FOUND_AFTER_MS); lệnh hoá ra đang mở thì lượt sau huỷ ở trên.
    // Lệnh đóng vị thế cũng chờ, vì lệnh unknown còn có thể khớp và đổi vị thế.
    // Lệnh SoDEX đã nhận, xác nhận không thấy quá UNKNOWN_CHECK_WINDOW_MS mà chưa được ghi cho người dùng: ghi ngay (runner
    // sắp bị bỏ nên #reconcile sẽ không còn làm được).
    const overdue = await this.#d.db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          eq(orders.status, "unknown"),
          lte(orders.missingConfirmedAt, new Date(this.#d.now() - UNKNOWN_CHECK_WINDOW_MS)),
          isNull(orders.unknownGaveUpAt),
        ),
      );
    for (const o of overdue) await this.#unknownGaveUp(r, o, this.#d.now());
    // Lệnh SoDEX đã nhận rồi không thấy nữa: chỉ thôi chờ khi lần tra thành công đầu tiên xác nhận không thấy
    // (`missing_confirmed_at`) đã quá UNKNOWN_CHECK_WINDOW_MS. Chưa có lần xác nhận nào thì vẫn chờ.
    const [unknown] = await this.#d.db
      .select({ n: sql<number>`count(*)::int` })
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          eq(orders.status, "unknown"),
          or(
            and(isNull(orders.sodexOrderId), isNull(orders.venueOrderId)),
            isNull(orders.missingConfirmedAt),
            gt(orders.missingConfirmedAt, new Date(this.#d.now() - UNKNOWN_CHECK_WINDOW_MS)),
          ),
        ),
      );
    if ((unknown?.n ?? 0) > 0) {
      this.#d.log.warn(
        { botId: r.botId, unknown: unknown?.n, reason },
        "stop waits for unknown orders to be reconciled",
      );
      // Stop của người dùng: bot vẫn `stopping`, nhịp sau gọi lại. Dừng do chiến lược: ghi xuống DB thành `stopping` kèm
      // lý do (bền qua restart / đổi shard), để đường Stop của người dùng làm nốt và giữ lý do + tin báo.
      if (reason !== null) await this.#haltToStopping(r, reason, close);
      return;
    }
    // Bot paper (PB-01): lệnh đóng market cần giá để mô phỏng; chưa có giá thì PaperGateway từ chối (NO_PRICE), lệnh
    // đóng thành `rejected` và bot dừng với vị thế giả còn mở. Kiểm tra giá TRƯỚC khi đặt lệnh đóng: chưa có thì Stop
    // của người dùng giữ `stopping` (nhịp sau thử lại, chưa gửi gì); dừng do chiến lược thì ghi warn.
    if (r.paper && close && !this.#paperPriced(r)) {
      this.#d.log.warn({ botId: r.botId }, "paper close waits: no price for its market yet");
      if (reason === null) return;
    }
    // Bot SoDEX (DEC-435, #719): chỉ đóng / kết thúc khi sổ đã sạch, như Ondo (DEC-432). Lệnh huỷ gặp OrderNotFound
    // (`#cancelGone`, có thể đã khớp mà fill chưa vào sổ cái) phải được đối soát xong, và một lần đọc lệnh mở thật không còn
    // lệnh nào của bot. Chưa sạch / đọc lỗi: giữ `stopping`, nhịp sau xem lại.
    // Hết mốc STOP_GIVE_UP_MS (hoặc key hỏng): kết thúc Stop, bật Needs attention và báo team (B2).
    if (this.#sodexLive(r) && !(await this.#sodexStopClean(r))) {
      if (!this.#stopExpired(r)) {
        if (reason !== null) await this.#haltToStopping(r, reason, close);
        return;
      }
      await this.#stopGaveUp(
        r,
        r.stopKeyBroken === true
          ? "the API key can't sign the cancel"
          : "orders not confirmed cancelled",
      );
    }
    // Bot Ondo (DEC-432): lần quét cuối lệnh mở của bot trên sàn TRƯỚC lệnh đóng. Còn lệnh của bot nằm sổ thì huỷ và giữ
    // `stopping` (lần sau đọc lại); lệnh đóng chỉ đi khi sổ đã sạch, để không lệnh nào khớp sau lệnh đóng và mở lại vị thế
    // (lệnh đóng có clOrdID tất định nên không gửi được lần hai). Đọc lỗi: giữ `stopping`, không đoán. Chạy trước mọi nhánh
    // đóng theo chiến lược (Hedge trên Ondo, #715, đóng hai leg ở nhánh riêng bên dưới).
    if (!(await this.#ondoFinalSweep(r))) {
      if (reason !== null) await this.#haltToStopping(r, reason, close);
      return;
    }
    if (r.strategy === Strategy.copyTrade) {
      // Copy Trade nhiều market (DEC-163): đóng từng market bằng market reduce-only; clOrdID tất định theo thứ tự
      // market trong config, băm từ botId đầy đủ.
      if (close) {
        const positions = copyPositions(normalizeCopyState(r.config as CopyTradeConfig, r.state));
        const markets = copyMarkets(r.config as Record<string, unknown>);
        const closes: StrategyAction[] = markets.flatMap((market, i) => {
          const size = positions[market];
          if (size === undefined || dec(size).isZero()) return [];
          return [
            {
              type: "place" as const,
              order: {
                clOrdID: clOrdId(r.botId, r.version, `close:${String(i)}`),
                market,
                engine: "perps" as const,
                side: dec(size).isPositive() ? ("sell" as const) : ("buy" as const),
                type: "market" as const,
                quantity: dec(size).abs().toString(),
                timeInForce: "IOC" as const,
                reduceOnly: true,
                tag: "close",
              },
            },
          ];
        });
        if (!(await this.#sendCloses(r, closes))) {
          await this.#closeNotSent(r, reason);
          return;
        }
      }
      close = false;
    }
    if (r.strategy === Strategy.hedge) {
      // Hedge (#712, DEC-436): Stop chỉ đóng vị thế CỦA BOT. Khối lượng đóng mỗi leg = sổ cái đã đối soát, vị thế thật chỉ
      // để chặn trên (không đóng vị thế tay / Keep của người dùng trên cùng market). Đọc lỗi: giữ `stopping`, nhịp sau đọc
      // lại, không bao giờ đóng mù (quy tắc 1.7).
      if (close) {
        // Hedge trên Ondo (#715): sổ cái phải đã đối soát (DEC-436) trước khi tính khối lượng đóng. Lệnh vừa huỷ ở lần quét
        // cuối có thể đã khớp mà fill chưa vào sổ cái: chờ mọi dòng `orders` của bot có trạng thái cuối (#reconcileOpen
        // đọc lệnh và trade), như `#sodexStopClean` của bot SoDEX. Hết mốc bỏ cuộc thì đóng theo sổ cái hiện có (kẹp bởi vị
        // thế thật), lệch thì Needs attention ở `#hedgeCheckClosed`.
        if (this.#ondoLive(r) && !(await this.#ordersSettled(r))) {
          if (!this.#stopExpired(r)) {
            if (reason !== null) await this.#haltToStopping(r, reason, close);
            return;
          }
          await this.#stopGaveUp(r, "orders not reconciled");
        }
        const read = await this.#hedgeCloseSizes(r);
        // Đọc lỗi: giữ `stopping` tới mốc bỏ cuộc (STOP_GIVE_UP_MS, DEC-435 B2), rồi kết thúc Stop không đóng (Needs attention).
        if (read === null && !this.#stopExpired(r)) {
          if (reason !== null) await this.#haltToStopping(r, reason, close);
          return;
        }
        if (read === null) await this.#stopGaveUp(r, "could not read the position");
        const legs = read ?? [];
        const closes: StrategyAction[] = legs.flatMap(({ leg, market, size }) =>
          dec(size).isZero()
            ? []
            : [
                {
                  type: "place" as const,
                  order: {
                    clOrdID: clOrdId(r.botId, r.version, `close:${leg}`),
                    market,
                    engine: "perps" as const,
                    side: dec(size).isPositive() ? ("sell" as const) : ("buy" as const),
                    type: "market" as const,
                    quantity: dec(size).abs().toString(),
                    timeInForce: "IOC" as const,
                    reduceOnly: true,
                    tag: "close",
                  },
                },
              ],
        );
        if (!(await this.#sendCloses(r, closes))) {
          await this.#closeNotSent(r, reason);
          return;
        }
        await this.#hedgeCheckClosed(r, legs);
      }
      close = false;
    }
    // Funding Arb giữ hai sổ cái: chỉ đóng chân perp (rủi ro đòn bẩy); tài sản Spot vẫn ở trong account.
    const st = r.state as { ledger?: { position: string }; perp?: { position: string } };
    const arb = r.strategy === Strategy.fundingArb;
    const ledger = arb ? st.perp : st.ledger;
    // Khối lượng đóng: sổ cái của bot; bot Ondo đọc vị thế thật trên sàn (DEC-432: sổ cái từng nói 0 khi Ondo còn short
    // 0.5, Stop không gửi lệnh đóng). Đọc lỗi: giữ `stopping`, nhịp sau đọc lại, không bao giờ đóng mù.
    let position = ledger?.position ?? null;
    if (close && ledger !== undefined && this.#ondoLive(r)) {
      const real = await this.#ondoPosition(r, r.market);
      if (real === null) {
        if (reason !== null) await this.#haltToStopping(r, reason, close);
        return;
      }
      if (!dec(real).eq(ledger.position))
        this.#d.log.warn(
          { botId: r.botId, market: r.market, real, ledger: ledger.position },
          "stop closes the real Ondo position, which differs from the bot ledger",
        );
      position = real;
    }
    // Bot SoDEX Perps (DEC-435 B1, PM chốt): khối lượng đóng = sổ cái ĐÃ ĐỐI SOÁT (`#sodexStopClean` chờ fill của lệnh
    // huỷ gặp OrderNotFound vào sổ cái, lỗi #719). Vị thế thật chỉ để kẹp (`clampStopClose`): hộp thoại Stop đóng "this
    // bot's position", không đóng vị thế user giữ tay hay của bot khác. Lệch nhau: log, Needs attention, Decisions. Đọc
    // lỗi: giữ `stopping` tới mốc bỏ cuộc, không bao giờ đóng mù.
    else if (
      close &&
      ledger !== undefined &&
      !arb &&
      this.#sodexLive(r) &&
      this.#engineOf(r) === "perps"
    ) {
      const real = await this.#sodexPosition(r, r.market);
      if (real === null) {
        if (!this.#stopExpired(r)) {
          if (reason !== null) await this.#haltToStopping(r, reason, close);
          return;
        }
        await this.#stopGaveUp(r, "could not read the position");
        position = "0";
      } else {
        const c = clampStopClose(ledger.position, real);
        if (c.mismatch) await this.#closeMismatch(r, ledger.position, real, c.size);
        position = c.size;
      }
    }
    if (close && position !== null && !dec(position).isZero()) {
      const qty = dec(position).abs().toString();
      const engine = arb ? "perps" : this.#engineOf(r);
      // Băm botId đầy đủ (DEC-186): 8 ký tự đầu của uuidv7 là thời gian, nên bot tạo trong cùng ~65 s
      // từng có chung mã "<8 ký tự>-close-1" và lệnh đóng của bot thứ hai bị bỏ qua (unique theo account + clOrdID).
      const id = clOrdId(r.botId, r.version, "close");
      const sent = await this.#sendCloses(r, [
        {
          type: "place",
          order: {
            clOrdID: id,
            market: r.market,
            engine,
            side: dec(position).isPositive() ? "sell" : "buy",
            type: "market",
            quantity: qty,
            timeInForce: "IOC",
            reduceOnly: engine === "perps",
            tag: "close",
          },
        },
      ]);
      if (!sent) {
        await this.#closeNotSent(r, reason);
        return;
      }
    }
    // Bot paper (PB-01): lệnh đóng market chỉ khớp ở lần giá kế tiếp khi bot còn runner; bot sắp bị bỏ khỏi runner nên
    // khớp ngay ở giá hiện tại, không để lệnh đóng nằm "open" mãi và vị thế giả không bao giờ được đóng.
    if (r.paper && !(await this.#fillPaperNow(r))) {
      // Chưa có giá cho market của lệnh đóng (vừa khởi động / đổi shard): Stop của người dùng giữ bot ở `stopping`,
      // nhịp sau thử lại (lệnh đóng không gửi lại vì trùng clOrdID). Dừng do chiến lược thì không có lần thử lại: ghi warn.
      this.#d.log.warn({ botId: r.botId }, "paper close not filled: no price for its market yet");
      if (reason === null) return;
    }
    // Dừng do chiến lược đã qua `stopping` (lệnh unknown phải đối soát trước): lý do lấy từ event "Stopping" đã ghi, để
    // tin `bot_stopped` vẫn được gửi. Stop của người dùng không có event này nên không gửi tin.
    const haltReason = reason === null ? await this.#haltReasonOf(r.botId) : null;
    const deferred = await this.#fenced(r, async (tx) => {
      const [b] = await tx
        .select({ state: bots.state, reasonCode: bots.reasonCode, closeOnStop: bots.closeOnStop })
        .from(bots)
        .where(eq(bots.id, r.botId))
        .for("update");
      if (b === undefined) return false;
      // Stop kèm "Close position" của người dùng commit SAU lần đọc ở đầu hàm (trong lúc huỷ lệnh trên SoDEX): chưa có lệnh
      // đóng mà vị thế còn. Không kết thúc; chuyển sang `stopping` giữ lý do, để nhịp Stop sau gửi lệnh đóng.
      if (
        reason !== null &&
        !close &&
        b.state === BotState.stopping &&
        b.closeOnStop &&
        this.#hasPosition(r)
      ) {
        await this.#writeHaltStopping(tx, r, reason, true);
        return true;
      }
      const next =
        reason === null
          ? applyEngineEvent(b.state, EngineEvent.confirmedStopped)
          : applyReason(b.state, reason);
      if (next === null) return false;
      // Dừng đúng kế hoạch (MM-01): không còn việc gì cho người dùng, tắt cờ Needs attention (ví dụ cảnh báo 80% budget).
      // Lý do lấy cả từ dòng bot: chiến lược dừng đúng kế hoạch mà đi qua `stopping` (còn lệnh unknown) thì lượt cuối
      // không có reason, nhưng bots.reason_code đã là BUDGET_DONE / MAX_CYCLES.
      const why = reason ?? b.reasonCode;
      const planned =
        next === BotState.stopped &&
        why !== null &&
        (PLANNED_STOP_REASONS as readonly string[]).includes(why);
      await tx
        .update(bots)
        .set({
          state: next,
          ...(reason === null ? {} : { reasonCode: reason }),
          ...(planned ? { needsAttention: false } : {}),
          // Bot đã dừng không còn quản lý vị thế: bỏ cảnh báo lệch vị thế (DEC-306).
          ...(next === BotState.stopped ? { positionMismatch: null } : {}),
        })
        .where(eq(bots.id, r.botId));
      // Sự kiện "Stopped" (BD-06) cùng transaction với lần đổi trạng thái: đúng một lần, không mất khi engine chết giữa
      // chừng. why = reason code của lần dừng (chiến lược dừng đã qua `stopping` thì lấy từ bots.reason_code), hoặc
      // STOPPED_BY_USER khi người dùng bấm Stop.
      if (next === BotState.stopped)
        await tx.insert(botEvents).values({
          botId: r.botId,
          type: "state",
          decision: "Stopped",
          why: reason ?? b.reasonCode ?? STOPPED_BY_USER,
          occurredAt: new Date(this.#d.now()),
        });
      // Version còn chờ áp (Volume Farm dừng khi lượt chưa đóng, DEC-304): không bao giờ được áp nữa,
      // không để "pending" mãi. Start lại (DEC-86) vẫn chạy với config mới nhất.
      if (next === BotState.stopped)
        await tx
          .update(botVersions)
          .set({ status: "superseded" })
          .where(and(eq(botVersions.botId, r.botId), eq(botVersions.status, "pending")));
      await tx.insert(outbox).values({
        topic: `user.${r.account.id}.bot`,
        payload: { botId: r.botId, state: next, reasonCode: reason ?? haltReason },
      });
      // Báo team (DEC-184): bot tiền thật vào running sau một lần Start (starting → running; resume không báo).
      // Vốn tính sẵn ở đây (cùng hàm với Strategy Lab); jobs chỉ hiển thị.
      if (!r.paper && b.state === BotState.starting && next === BotState.running) {
        const cap = botCapitalOf(r.strategy, r.config);
        await tx.insert(outbox).values({
          topic: "jobs.team_ops",
          payload: {
            type: "team_bot_started",
            botId: r.botId,
            capital: cap.capital,
            capitalAsset:
              cap.capital === null ? null : cap.capitalUnit === "base" ? assetOf(r.market) : "USDC",
          },
        });
      }
      const notify = reason ?? haltReason;
      if (notify !== null)
        await tx.insert(outbox).values({
          topic: "jobs.notify",
          payload: {
            ...notifyOwner(r.account),
            type: next === "stopped" ? "bot_stopped" : "bot_paused",
            data: { botId: r.botId, reasonCode: notify, ...(r.paper ? { paper: true } : {}) },
          },
        });
      return false;
    });
    if (deferred) return;
    // Bot dừng hẳn: lệnh huỷ không còn ai huỷ lại; #reconcileOpen vẫn đối soát lệnh còn mở (gửi huỷ cuối trước khi ghi).
    for (const id of this.#cancelGone.get(r.botId) ?? []) this.#goneCancelAt.delete(id);
    this.#cancelGone.delete(r.botId);
    // Bot `news_signal` dừng với "Keep open trades" mà còn lệnh: runner ở lại (chế độ quản lý) cho tới khi hết lệnh.
    if (r.strategy === Strategy.newsSignal && newsHasOpen(r.state)) return;
    // Lệnh đóng vừa gửi (IOC) khớp qua user stream: không để stream đóng ngay khi runner cuối của account bị bỏ.
    // Bot `multi`: giữ stream của cả hai leg (lệnh đóng đi ở cả hai sàn).
    if (!r.paper)
      for (const account of runnerAccounts(r)) {
        const held = this.#streamHolds.get(account.id);
        this.#streamHolds.set(account.id, {
          account,
          engines: new Set([...(held?.engines ?? []), ...r.engines]),
          until: this.#d.now() + STREAM_HOLD_MS,
        });
      }
    this.#ondoSwept.delete(r.botId);
    this.#ondoFinalAt.delete(r.botId);
    this.#sodexFinalAt.delete(r.botId);
    this.#runners.delete(r.botId);
  }

  /**
   * Gửi lệnh đóng vị thế của Stop. Trả `true` khi Stop được kết thúc: lệnh đóng đã rời DeskLabs (SoDEX nhận / từ chối),
   * hoặc bỏ hẳn (xem dưới). Trả `false` khi Stop phải chờ (bot giữ `stopping`, vòng sau gọi lại):
   * - lease của shard không xác nhận được (không ghi dòng lệnh nào);
   * - đang chờ theo nấc thử lại `CLOSE_RETRY` sau lần trước chưa gửi được;
   * - lệnh đóng còn `unknown` (chờ #reconcile; quy tắc 1.7);
   * - lệnh đóng chưa tới SoDEX: `not_placed` do signer / key lỗi (ngay sau khi gửi), hoặc do đối soát không thấy trên
   *   SoDEX (timeout, chuyển shard lúc ký; thấy ở lượt sau). Cả hai đi chung một đường (#closeFailed): tính một lần thử,
   *   xoá dòng `not_placed` (unique theo account + clOrdID từng chặn lần gửi lại), chờ theo nấc, ghi Decisions một lần mỗi
   *   lý do. Key không dùng được, hoặc vẫn chưa tới SoDEX sau `CLOSE_RETRY.giveUpMs`: kết thúc Stop với vị thế còn mở,
   *   bật Needs attention, ghi một dòng "Couldn't close your position".
   */
  async #sendCloses(r: Runner, closes: StrategyAction[]): Promise<boolean> {
    const list = closes.flatMap((a) => (a.type === "place" ? [a.order] : []));
    const ids = list.map((o) => o.clOrdID);
    if (ids.length === 0) return true;
    const now = this.#d.now();
    if (r.closeRetry !== null && now < r.closeRetry.nextAt) return false;
    if (!(await this.#leaseConfirmed(r.shard))) {
      this.#d.log.warn({ botId: r.botId }, "close not sent: shard lease not confirmed");
      return false;
    }
    const mine = and(this.#runnerOrders(r), inArray(orders.clOrdId, ids));
    const read = () =>
      this.#d.db
        .select({ clOrdId: orders.clOrdId, status: orders.status, rejectCode: orders.rejectCode })
        .from(orders)
        .where(mine);
    // Lần gửi trước đối soát ra `not_placed` (SoDEX không có lệnh): tính là một lần thử không thành.
    const before = await read();
    if (before.some((o) => o.status === "not_placed"))
      return this.#closeFailed(r, list, before, now);
    if (before.some((o) => o.status === "unknown")) return false;
    await this.#execute(r, closes, now);
    const rows = await read();
    if (rows.some((o) => o.status === "unknown")) return false;
    if (rows.some((o) => o.status === "not_placed")) return this.#closeFailed(r, list, rows, now);
    r.closeRetry = null;
    return true;
  }

  /**
   * Lệnh đóng chưa tới SoDEX: xoá dòng `not_placed` để lần sau gửi lại cùng clOrdID, rồi chờ theo nấc (trả `false`), hoặc
   * bỏ hẳn (trả `true`: kết thúc Stop với vị thế còn mở).
   */
  async #closeFailed(
    r: Runner,
    list: readonly OrderIntent[],
    rows: readonly { clOrdId: string; status: string; rejectCode: string | null }[],
    now: number,
  ): Promise<boolean> {
    const failed = rows.filter((o) => o.status === "not_placed");
    const code = failed[0]?.rejectCode ?? "NOT_PLACED";
    const markets = [
      ...new Set(
        list.filter((o) => failed.some((f) => f.clOrdId === o.clOrdID)).map((o) => o.market),
      ),
    ].join(", ");
    // Bot `multi`: mọi sàn / account có lệnh đóng chưa gửi được (review #738 nit: cả hai leg cùng lỗi thì nêu và pause đủ).
    const failedAccounts = [
      ...new Map(
        list
          .filter((o) => failed.some((f) => f.clOrdId === o.clOrdID))
          .map((o) => accountFor(r, o.market))
          .map((a) => [a.id, a] as const),
      ).values(),
    ];
    if (failedAccounts.length === 0) failedAccounts.push(r.account);
    const ex = [...new Set(failedAccounts.map(exchangeName))].join(" and ");
    await this.#fenced(r, (tx) =>
      tx.delete(orders).where(
        and(
          this.#runnerOrders(r),
          inArray(
            orders.clOrdId,
            failed.map((f) => f.clOrdId),
          ),
          eq(orders.status, "not_placed"),
        ),
      ),
    );
    const b = r.closeRetry ?? { since: now, attempts: 0, nextAt: now, reasons: new Set<string>() };
    const keyBroken = code === "key_unusable" || code === "key_not_active";
    if (keyBroken || now - b.since >= CLOSE_RETRY.giveUpMs) {
      r.closeRetry = null;
      await this.#fenced(r, async (tx) => {
        await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, r.botId));
        await tx.insert(botEvents).values({
          botId: r.botId,
          type: "error",
          decision: "Couldn't close your position",
          why: `${ex} didn't receive the close order (${code}). Your ${markets} position is still open — close it on ${ex}.`,
          occurredAt: new Date(now),
        });
        if (!r.paper)
          await tx.insert(outbox).values(
            teamIncidentRow({
              kind: "close_failed",
              botId: r.botId,
              detail: `${markets} position still open · close order not sent (${code})`,
            }),
          );
      });
      this.#d.log.warn(
        { botId: r.botId, code, attempts: b.attempts + 1 },
        "stop gave up on its close order",
      );
      // Key hỏng thì mọi bot tiền thật khác của account cũng không ký được (như #notSent).
      if (keyBroken)
        for (const a of failedAccounts) await this.pauseAccount(a.id, ReasonCode.apiKeyUnusable);
      return true;
    }
    b.attempts += 1;
    b.nextAt =
      now + (CLOSE_RETRY.backoffMs[Math.min(b.attempts, CLOSE_RETRY.backoffMs.length) - 1] ?? 0);
    if (!b.reasons.has(code)) {
      b.reasons.add(code);
      await this.#event(
        r,
        "error",
        "Close order not sent",
        `${ex} didn't receive the close order (${code}). DeskLabs will try again.`,
        now,
      );
    }
    r.closeRetry = b;
    return false;
  }

  /** Lệnh đóng chưa gửi được: Stop của người dùng giữ `stopping` (nhịp sau thử lại); dừng do chiến lược thì ghi `stopping`. */
  async #closeNotSent(r: Runner, reason: Reason | null): Promise<void> {
    this.#d.log.warn({ botId: r.botId, reason }, "stop waits: close order not sent yet");
    if (reason !== null) await this.#haltToStopping(r, reason, true);
  }

  /**
   * Chiến lược dừng (halt) khi bot còn lệnh `unknown` (quy tắc 1.7): chuyển bot sang `stopping` kèm lý do và lựa chọn
   * đóng vị thế trong một transaction có fence, rồi ghi event "Stopping" với lý do. UI hiện "Stopping…" đúng sự thật
   * (quy tắc 1.6); đường Stop của người dùng làm nốt khi đã đối soát xong.
   */
  async #haltToStopping(r: Runner, reason: Reason, close: boolean): Promise<void> {
    await this.#fenced(r, async (tx) => {
      const [b] = await tx
        .select({ state: bots.state, closeOnStop: bots.closeOnStop })
        .from(bots)
        .where(eq(bots.id, r.botId))
        .for("update");
      if (b === undefined || b.state === BotState.stopped || b.state === BotState.archived) return;
      // Người dùng đang Stop kèm đóng vị thế thì giữ lựa chọn đó (closeOnStop chỉ có nghĩa khi bot đang `stopping`).
      const userClose = b.state === BotState.stopping && b.closeOnStop;
      await this.#writeHaltStopping(tx, r, reason, close || userClose);
    });
  }

  /** Ghi (trong transaction đang giữ khoá dòng bot): `stopping` + lý do + lựa chọn đóng, outbox và event "Stopping". */
  async #writeHaltStopping(tx: Db, r: Runner, reason: Reason, close: boolean): Promise<void> {
    await tx
      .update(bots)
      .set({ state: BotState.stopping, reasonCode: reason, closeOnStop: close })
      .where(eq(bots.id, r.botId));
    await tx.insert(outbox).values({
      topic: `user.${r.account.id}.bot`,
      payload: { botId: r.botId, state: BotState.stopping, reasonCode: reason },
    });
    // Cùng transaction: lý do của lần dừng không mất nếu engine chết giữa chừng (#haltReasonOf đọc lại event này).
    await tx.insert(botEvents).values({
      botId: r.botId,
      type: "state",
      decision: "Stopping",
      why: reason,
      occurredAt: new Date(this.#d.now()),
    });
  }

  /** Mọi dòng `orders` của bot đã có trạng thái cuối (không còn open / partially_filled): fill đã vào sổ cái. */
  async #ordersSettled(r: Runner): Promise<boolean> {
    const left = await this.#d.db
      .select({ clOrdId: orders.clOrdId })
      .from(orders)
      .where(and(eq(orders.botId, r.botId), inArray(orders.status, ["open", "partially_filled"])));
    if (left.length === 0) return true;
    this.#d.log.info(
      { botId: r.botId, clOrdIDs: left.map((o) => o.clOrdId) },
      "stop waits: orders of the bot are not reconciled yet",
    );
    return false;
  }

  /**
   * Khối lượng đóng từng leg của bot Hedge khi Stop (#712, DEC-436): sổ cái của leg (đã đối soát ở bước Stop trước), chặn
   * bởi vị thế thật. Cùng chiều → min(|sổ cái|, |thật|); thật ngược chiều hoặc = 0 → không đóng leg đó; sổ cái khác thật
   * → `mismatch` (caller ghi log + Needs attention). `size` có dấu theo sổ cái. Bot paper: sổ cái. Null khi đọc lỗi / hết
   * ngân sách khẩn (caller giữ `stopping`).
   */
  async #hedgeCloseSizes(r: Runner): Promise<HedgeCloseLeg[] | null> {
    const legs = hedgeMarketsOf(r.config).map((market, i) => ({
      leg: i === 0 ? ("A" as const) : ("B" as const),
      market,
      ledger: positionOf(r.state, market, "perps") ?? "0",
    }));
    if (r.paper)
      return legs.map(({ leg, market, ledger }) => ({
        leg,
        market,
        ledger,
        size: ledger,
        real: ledger,
        mismatch: false,
      }));
    // Một lần đọc account state cho cả hai leg, tính vào URGENT_LOOKUP_BUDGET (DEC-310); hết ngân sách thì chờ nhịp sau.
    const positions = await this.#hedgeReadPositions(r);
    if (positions === null) return null;
    return legs.map(({ leg, market, ledger }) => {
      const real = positions.get(market)?.size ?? "0";
      // Cùng quy tắc kẹp với Stop của bot SoDEX một market (DEC-435).
      const c = clampStopClose(ledger, real);
      return { leg, market, ledger, size: c.size, real, mismatch: c.mismatch };
    });
  }

  /**
   * Một lần đọc account state SoDEX cho Stop của bot Hedge, tính vào URGENT_LOOKUP_BUDGET (DEC-310). Null khi hết ngân
   * sách hoặc đọc lỗi (caller giữ `stopping`, đọc lại nhịp sau).
   */
  async #hedgeReadPositions(
    r: Runner,
  ): Promise<Map<string, { size: string; entryPrice: string }> | null> {
    // Hedge trên Ondo (#715): đọc vị thế qua OndoGateway, không tính vào ngân sách đọc của SoDEX (như `#ondoPosition`).
    if (this.#ondoLive(r) && this.#d.ondo !== null) {
      try {
        return await this.#d.ondo.gateway.readPositions(r.account);
      } catch (error) {
        if (error instanceof FencedError) throw error;
        this.#d.log.warn(
          { err: error, botId: r.botId },
          "could not read the Ondo positions on stop; the hedge bot stays stopping and reads again",
        );
        return null;
      }
    }
    // Bot SoDEX, và bot `multi` (DEC-439): `MultiVenueGateway.readPositions` đọc cả hai sàn (mỗi leg trên sàn của nó, account
    // của nó); một sàn lỗi thì ném lỗi → null, cả bot giữ `stopping` (S14.1 mục 3). Lần đọc SoDEX tính vào ngân sách khẩn.
    const now = this.#d.now();
    if (this.#urgentUsed(now) + ACCOUNT_READ_WEIGHT > URGENT_LOOKUP_BUDGET.weight) {
      this.#d.log.info({ botId: r.botId }, "hedge stop waits: urgent read budget used up");
      return null;
    }
    this.#urgentLog.push({ at: now, weight: ACCOUNT_READ_WEIGHT });
    try {
      return await r.gateway.readPositions(r.account, { urgent: true });
    } catch (error) {
      if (error instanceof FencedError) throw error;
      this.#d.log.warn(
        { err: error, botId: r.botId },
        "could not read the SoDEX positions on stop; the hedge bot stays stopping and reads again",
      );
      return null;
    }
  }

  /**
   * Sau lệnh đóng IOC của Stop Hedge (#712, DEC-436). Bật Needs attention + ghi lỗi khi (1) sổ cái của leg khác vị thế thật
   * lúc đóng (bot đóng phần của mình, phần còn lại / thiếu cần người dùng xem), hoặc (2) đọc lại thấy leg vừa đóng chưa
   * giảm đủ (IOC khớp một phần), hoặc (3) không đọc lại được (không xác nhận được leg đã đóng, quy tắc 1.8).
   */
  async #hedgeCheckClosed(r: Runner, legs: HedgeCloseLeg[]): Promise<void> {
    if (r.paper) return;
    // Bot `multi`: tên sàn theo leg.
    const exOf = (market: string) => exchangeName(accountFor(r, market));
    const exs = [...new Set(legs.map((l) => exOf(l.market)))];
    const ex = exs.length === 0 ? exchangeName(r.account) : exs.join(" and ");
    const problems: string[] = [];
    for (const l of legs.filter((x) => x.mismatch)) {
      this.#d.log.warn(
        { botId: r.botId, market: l.market, real: l.real, ledger: l.ledger, closed: l.size },
        "hedge stop: the bot ledger differs from the real position; closed only the bot's own part",
      );
      problems.push(
        `${l.market}: the bot's records show ${l.ledger}, ${exOf(l.market)} shows ${l.real}.`,
      );
    }
    const closed = legs.filter((x) => !dec(x.size).isZero());
    if (closed.length > 0) {
      const after = await this.#hedgeReadPositions(r);
      for (const l of closed) {
        if (after === null) {
          problems.push(
            `Couldn't confirm with ${exOf(l.market)} that the ${l.market} close went through.`,
          );
          continue;
        }
        // Vị thế thật sau khi đóng phải giảm đúng phần của bot: còn lớn hơn (cùng chiều) là IOC chưa khớp hết.
        const want = dec(l.real).sub(l.size);
        const now = dec(after.get(l.market)?.size ?? "0");
        const left = dec(l.size).isPositive() ? now.sub(want) : want.sub(now);
        if (left.gt(0))
          problems.push(
            `${exOf(l.market)} still shows ${left.abs().toString()} of the bot's ${l.market} position after the close order. It has no stop loss.`,
          );
      }
    }
    if (problems.length === 0) return;
    this.#d.log.warn({ botId: r.botId, problems }, "hedge stop needs attention");
    await this.#fenced(r, async (tx) => {
      await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, r.botId));
      await tx.insert(botEvents).values({
        botId: r.botId,
        type: "error",
        decision: "Couldn't close your position",
        why: `${problems.join(" ")} Check it on ${ex}.`,
        occurredAt: new Date(this.#d.now()),
      });
      await tx.insert(outbox).values(
        teamIncidentRow({
          kind: "close_failed",
          botId: r.botId,
          detail: `Hedge stop: ${problems.join(" ")}`,
        }),
      );
    });
  }

  /** Bot còn vị thế theo sổ cái (cùng nguồn với lệnh đóng khi Stop). */
  #hasPosition(r: Runner): boolean {
    if (r.strategy === Strategy.hedge)
      return hedgeMarketsOf(r.config).some((m) => {
        const p = positionOf(r.state, m, "perps");
        return p !== null && !dec(p).isZero();
      });
    if (r.strategy === Strategy.copyTrade)
      return Object.values(
        copyPositions(normalizeCopyState(r.config as CopyTradeConfig, r.state)),
      ).some((s) => !dec(s).isZero());
    const st = r.state as { ledger?: { position: string }; perp?: { position: string } };
    const ledger = r.strategy === Strategy.fundingArb ? st.perp : st.ledger;
    return ledger !== undefined && !dec(ledger.position).isZero();
  }

  /** Lý do của lần dừng do chiến lược đang chờ đối soát: event trạng thái gần nhất là "Stopping" kèm reason code. */
  async #haltReasonOf(botId: string): Promise<Reason | null> {
    const [e] = await this.#d.db
      .select({ decision: botEvents.decision, why: botEvents.why })
      .from(botEvents)
      .where(and(eq(botEvents.botId, botId), eq(botEvents.type, "state")))
      .orderBy(desc(botEvents.occurredAt))
      .limit(1);
    if (e?.decision !== "Stopping" || e.why === null) return null;
    return (Object.values(ReasonCode) as string[]).includes(e.why) ? (e.why as Reason) : null;
  }

  /** Market của bot paper đã có giá mô phỏng (cùng nguồn `PaperGateway.priceOf` mà lệnh paper dùng). */
  #paperPriced(r: Runner): boolean {
    const paper = this.#d.paper;
    if (paper === undefined) return true;
    return paper.priceOf(r.market) !== null;
  }

  /**
   * Khớp ngay các lệnh paper đang mở của bot ở giá gần nhất của từng market (lệnh limit chỉ khớp khi giá đã qua).
   * Trả false khi còn lệnh market (lệnh đóng) đang mở vì market của nó chưa có giá.
   */
  async #fillPaperNow(r: Runner): Promise<boolean> {
    const paper = this.#d.paper;
    if (paper === undefined) return true;
    const at = this.#d.now();
    const priced = new Set<string>();
    for (const market of new Set([r.market, ...Object.keys(r.ctx.rules)])) {
      const price = this.#lastPrice.get(market) ?? paper.priceOf(market);
      if (price === null) continue;
      priced.add(market);
      for (const f of await paper.onPrice(market, price, at, [r.botId]))
        await this.onFill(f.accountId, f.clOrdID, f.totalFilled, f.avgPrice, f.fee, at);
    }
    const waiting = await this.#d.db
      .select({ market: orders.market })
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          eq(orders.type, "market"),
          inArray(orders.status, ["open", "partially_filled"]),
        ),
      );
    return waiting.every((o) => priced.has(o.market));
  }

  /** Engine của lệnh đóng khi Stop: Futures Grid / DCA, Volume Maker / Farm và TWAP chạy Perps đều là Perps. */
  #engineOf(r: Runner): "spot" | "perps" {
    return engineOfBot(r.strategy, r.config);
  }

  /** Phí một chiều của bot (DEC-112); account builder chạy live không chịu builder fee. */
  #feeRateOf(
    bot: typeof bots.$inferSelect,
    config: unknown,
    rules: Record<string, MarketRules>,
    route: { account: VenueAccountRef; paper: boolean },
    builderRate: number,
    taker = false,
  ): string {
    // Ondo Perps: phí của market từ `md:instr` (DEC-431, `ondoMarketRules`), thiếu quy tắc thì mức mặc định; không
    // builder fee, quy tắc 4–5 chỉ áp cho SoDEX.
    if (route.account.venue === Venue.ondo) {
      const marketFee = taker ? rules[bot.market]?.takerFee : rules[bot.market]?.makerFee;
      if (marketFee !== undefined) return marketFee;
      return (
        taker
          ? oneWayTakerFeeFraction({
              engine: "perps",
              takerPct: ONDO_FEE_PCT.taker,
              builderRate: 0,
            })
          : oneWayFeeFraction({ engine: "perps", makerPct: ONDO_FEE_PCT.maker, builderRate: 0 })
      ).toString();
    }
    const own =
      !route.paper &&
      this.#d.builderId !== undefined &&
      isBuilderAccount(route.account.sodexAccountId, this.#d.builderId, this.#d.builderExempt);
    return (taker ? botTakerFeeRate : botFeeRate)(
      bot.strategy,
      config,
      rules[bot.market],
      own,
      builderRate,
    );
  }

  /** Builder fee riêng team đặt cho user (DEC-159). */
  async #builderFees(userId: string): Promise<BuilderFeeOverrides> {
    return (await this.#builderFeesOf([userId])).get(userId) ?? {};
  }

  /** Như `#builderFees` cho nhiều user trong một truy vấn (mỗi vòng `#syncBots`). */
  async #builderFeesOf(userIds: readonly string[]): Promise<Map<string, BuilderFeeOverrides>> {
    // Mức theo bậc volume rồi mức team đặt tay (DEC-159, DEC-258), cùng nguồn với API và backtest.
    return builderFeeOverridesOf(this.#d.db, userIds);
  }

  async #event(
    r: Runner,
    type: string,
    decision: string,
    why: string,
    at: number,
    /** Ghi thêm trong cùng transaction (outbox cảnh báo bot copy, DEC-212). */
    also?: (tx: Db) => Promise<void>,
    /** Dữ liệu kèm event (ví dụ clOrdID của lệnh đặt cùng quyết định, BD-02). */
    payload?: Record<string, unknown>,
  ): Promise<void> {
    await this.#fenced(r, async (tx) => {
      await tx.insert(botEvents).values({
        botId: r.botId,
        type,
        decision,
        why,
        occurredAt: new Date(at),
        ...(payload === undefined ? {} : { payload }),
      });
      if (also !== undefined) await also(tx);
    });
  }

  /**
   * Bối cảnh lúc đặt của từng lệnh (Market Making, #233) theo clOrdID, parse lại bằng zod. Sai schema thì bỏ riêng bối
   * cảnh đó (log warn, chỉ tên field); không bao giờ ném lỗi, không bao giờ chặn việc ghi / gửi lệnh.
   */
  #orderContexts(
    r: Runner,
    actions: readonly StrategyAction[],
  ): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>();
    try {
      for (const a of actions) {
        if (a.type !== "place" || a.context === undefined) continue;
        const parsed = mmOrderContextSchema.safeParse(a.context);
        if (parsed.success) out.set(a.order.clOrdID, parsed.data);
        else
          this.#d.log.warn(
            {
              botId: r.botId,
              fields: parsed.error.issues.map((i) => i.path.map(String).join(".")).slice(0, 5),
            },
            "order context dropped: schema mismatch",
          );
      }
    } catch {
      out.clear();
    }
    return out;
  }

  /**
   * Payload của event quyết định: `orders` của bước (BD-02) + dữ liệu chiến lược gắn kèm (`signal` của Volume Farm,
   * #221; `quote` của Market Making, #230). Snapshot không đúng schema thì bỏ riêng nó (log warn, chỉ tên field, không
   * kèm nội dung), không bao giờ chặn việc ghi quyết định hay lệnh.
   */
  #decisionPayload(
    r: Runner,
    placed: { orders: string[] } | undefined,
    extra: DecisionPayload | undefined,
  ): Record<string, unknown> | undefined {
    const dropped = (
      kind: "signal" | "quote",
      issues: readonly { path: readonly PropertyKey[] }[],
    ) => {
      this.#d.log.warn(
        { botId: r.botId, fields: issues.map((i) => i.path.map(String).join(".")).slice(0, 5) },
        `decision ${kind} snapshot dropped: schema mismatch`,
      );
    };
    let signal: VbSignalSnapshot | undefined;
    if (extra?.signal !== undefined) {
      const parsed = vbSignalSnapshotSchema.safeParse(extra.signal);
      if (parsed.success) signal = parsed.data;
      else dropped("signal", parsed.error.issues);
    }
    let quote: MmQuoteSnapshot | undefined;
    if (extra?.quote !== undefined) {
      const parsed = mmQuoteSnapshotSchema.safeParse(extra.quote);
      if (parsed.success) quote = parsed.data;
      else dropped("quote", parsed.error.issues);
    }
    if (placed === undefined && signal === undefined && quote === undefined) return undefined;
    return {
      ...placed,
      ...(signal === undefined ? {} : { signal }),
      ...(quote === undefined ? {} : { quote }),
    };
  }

  /**
   * Dựng dữ liệu cảnh báo bot copy (DEC-212): chỉ bot copy tiền thật; bot paper không bao giờ có tin.
   * Không bao giờ ném lỗi ra transaction đang ghi: lỗi thì log warn (không dữ liệu nhạy cảm) và bỏ tin (PM điều kiện ii).
   */
  #copyAlerts<T>(r: Runner, build: () => T[]): T[] {
    if (r.paper || r.strategy !== Strategy.copyTrade) return [];
    try {
      return build();
    } catch (err) {
      this.#d.log.warn(
        { botId: r.botId, err: err instanceof Error ? err.name : "unknown" },
        "copy bot alert dropped",
      );
      return [];
    }
  }

  // ---------- đối soát & phí ----------

  /**
   * Việc đọc SoDEX theo account trong một bước của shard (DEC-308): các account chạy song song (tối
   * đa ACCOUNT_CONCURRENCY), việc của một account vẫn tuần tự theo thứ tự cũ. Lỗi của một account (SoDEX chậm / lỗi, mạng)
   * chỉ bỏ phần còn lại của account đó ở lượt này (ghi warn, lượt sau thử lại), không bỏ account khác hay các bước sau của
   * shard. Lỗi fencing ném lại.
   */
  async #perAccount<T>(
    phase: ShardPhase,
    items: readonly T[],
    accountOf: (item: T) => string,
    work: (item: T) => Promise<void>,
  ): Promise<void> {
    const groups = new Map<string, T[]>();
    for (const x of items) pushTo(groups, accountOf(x), x);
    await eachLimited([...groups], ACCOUNT_CONCURRENCY, async ([accountId, list]) => {
      try {
        for (const x of list) await work(x);
      } catch (error) {
        if (error instanceof FencedError) throw error;
        // Account Ondo (bot `ondo`, leg Ondo của bot `multi`) ghi đúng sàn (#746): trước đây mọi lỗi ghi "SoDEX".
        const venue = this.#ondoAccountIds.has(accountId) ? Venue.ondo : Venue.sodex;
        this.#d.log.warn(
          { err: error, accountId, venue, phase },
          `${venue === Venue.ondo ? "Ondo" : "SoDEX"} step failed for one account; retrying next tick`,
        );
      }
    });
  }

  /** Lệnh `unknown`: hỏi SoDEX theo clOrdID rồi mới quyết định; không gửi lại (quy tắc 1.7). */
  async #reconcile(shard: number, snap: TickSnapshot): Promise<void> {
    const now = this.#d.now();
    // Lệnh đã bỏ cuộc mà chiến lược chưa được báo kết thúc (đọc trade lỗi lúc bỏ cuộc): thử lại, có nhịp chờ.
    for (const o of snap.gaveUp) {
      const r = this.#runners.get(o.botId);
      if (r === undefined) {
        // Bot không còn runner: không ai thử lại lệnh này ở engine này (#437).
        this.#gaveUpRetryAt.delete(o.id);
        continue;
      }
      if (r.shard !== shard) continue;
      if (now - (this.#gaveUpRetryAt.get(o.id) ?? Number.NEGATIVE_INFINITY) < GAVE_UP_RETRY_MS)
        continue;
      this.#gaveUpRetryAt.set(o.id, now);
      try {
        await this.#farmGaveUp(r, o, now);
      } catch (error) {
        if (error instanceof FencedError) throw error;
        this.#d.log.warn(
          { err: error, botId: r.botId, clOrdID: o.clOrdId },
          "retrying a given-up order failed; trying again later",
        );
      }
    }
    const pending = await this.#fresh(
      snap.unknown.filter((o) => this.#runners.get(o.botId)?.shard === shard),
    );
    await this.#perAccount(
      "reconcile",
      pending,
      (o) => accountOf(o),
      async (o) => {
        const r = this.#runners.get(o.botId);
        if (r?.shard !== shard) return;
        const confirmedAt = o.missingConfirmedAt?.getTime();
        const givingUp =
          venueOrderIdOf(o) !== null &&
          confirmedAt !== undefined &&
          now - confirmedAt >= UNKNOWN_CHECK_WINDOW_MS;
        // Không có trong kế hoạch tra của vòng (ngân sách REST của worker): chờ vòng sau, không đổi nhịp tra lại.
        if (!givingUp && !this.#lookupAllowed(snap, o.id, now)) return;
        // SoDEX đã nhận lệnh mà sau đó không tìm thấy: tra lại giãn dần 15 → 30 → 60 s, không phải mỗi vòng. Quá
        // UNKNOWN_CHECK_WINDOW_MS tính từ lần tra THÀNH CÔNG đầu tiên xác nhận không thấy (`missing_confirmed_at`, bền qua
        // khởi động lại) thì ghi cho người dùng một lần (quy tắc 1.7). Chưa có lần xác nhận nào thì không bỏ cuộc.
        if (venueOrderIdOf(o) !== null) {
          const c = this.#unknownChecks.get(o.id) ?? { n: 0, at: 0 };
          const confirmed = o.missingConfirmedAt?.getTime();
          if (confirmed !== undefined && now - confirmed >= UNKNOWN_CHECK_WINDOW_MS) {
            await this.#unknownGaveUp(r, o, now);
            return;
          }
          if (now - c.at < Math.min(UNKNOWN_RECHECK_MAX_MS, OPEN_CHECK_MS * 2 ** c.n)) return;
          this.#unknownChecks.set(o.id, { ...c, n: c.n + 1, at: now });
        }
        // Một lệnh tra lỗi (SoDEX / mạng) không được làm hỏng cả vòng của shard: #reconcileOpen, huỷ lại, phí, đồng hồ
        // của mọi bot vẫn chạy; lệnh này thử lại ở nhịp sau (follow-up #154).
        try {
          await this.#reconcileOne(r, o, now);
        } catch (error) {
          if (error instanceof FencedError) throw error;
          this.#d.log.warn(
            { err: error, botId: r.botId, clOrdID: o.clOrdId },
            "reconcile failed for one order; retrying next tick",
          );
        }
      },
    );
  }

  /**
   * Lệnh SoDEX đã nhận, `unknown` quá UNKNOWN_CHECK_WINDOW_MS: không còn trong lệnh mở của SoDEX (đã kiểm nhiều lần) nên
   * không khớp thêm được, nhưng không biết đã khớp bao nhiêu. Không đoán (quy tắc 1.7): giữ `unknown`, gắn Needs attention
   * và ghi Decisions một lần để người dùng kiểm tra vị thế trên SoDEX. Lưới an toàn fill vẫn ghi trade nếu nó xuất hiện.
   */
  async #unknownGaveUp(r: Runner, o: typeof orders.$inferSelect, now: number): Promise<void> {
    this.#d.log.error(
      { botId: r.botId, clOrdID: o.clOrdId },
      "order result still unknown after reconciling; needs attention",
    );
    const marked = await this.#fenced(r, async (tx) => {
      // Ghi một lần: chỉ dòng chưa bỏ cuộc mới được đánh dấu (vòng / engine khác đã ghi thì thôi).
      const rows = await tx
        .update(orders)
        .set({ unknownGaveUpAt: new Date(now) })
        .where(and(eq(orders.id, o.id), isNull(orders.unknownGaveUpAt)))
        .returning({ id: orders.id });
      if (rows.length === 0) return false;
      await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, r.botId));
      // Bot `news_signal` (#419 B2): lệnh này thuộc một lệnh của người dùng (chân Edit TP/SL / lệnh Close now) thì lệnh đó
      // thành `unknown` (PM chốt engine B điểm 6), cùng transaction, không retry.
      const command = r.strategy === Strategy.newsSignal ? newsCommandOf(r.state, o.clOrdId) : null;
      if (command !== null)
        await tx
          .update(newsSignalCommands)
          .set({ status: "unknown", result: { clOrdID: o.clOrdId }, updatedAt: new Date(now) })
          .where(
            and(eq(newsSignalCommands.id, command), eq(newsSignalCommands.status, "applying")),
          );
      await tx.insert(botEvents).values({
        botId: r.botId,
        type: "reconcile",
        decision: UNKNOWN_DECISION,
        why: unknownGaveUpWhy(o.clOrdId, exchangeName(this.#rowAccount(r, o))),
        occurredAt: new Date(now),
      });
      if (!r.paper)
        await tx.insert(outbox).values(
          teamIncidentRow({
            kind: "unknown_gave_up",
            botId: r.botId,
            market: o.market,
            detail: `${o.side} ${dec(o.size).toString()} · ${o.clOrdId} · not on SoDEX after 10 min, fills unknown`,
          }),
        );
      return true;
    });
    if (marked) await this.#farmGaveUp(r, o, now);
  }

  /**
   * Volume Farm chờ SoDEX xác nhận lệnh này đã kết thúc trước khi vào lượt mới (DEC-317); dòng `unknown`
   * bỏ cuộc sẽ không bao giờ có `orderDone` (review #239 M2). Quyết định rõ ràng: lần tra thành công đã xác nhận lệnh không
   * còn trên SoDEX (`missing_confirmed_at`, quá UNKNOWN_CHECK_WINDOW_MS) nên không khớp thêm được: đọc trade NGAY LÚC NÀY,
   * có trade thì ghi fill thật trước, rồi báo `orderDone` để bot đi tiếp (kiểm tra vị thế DEC-306 vẫn là lưới an toàn).
   * Không đọc được → vẫn chặn; Volume Farm tự báo sau 10 phút, chiến lược khác được thử lại mỗi GAVE_UP_RETRY_MS (#223).
   */
  async #farmGaveUp(r: Runner, o: typeof orders.$inferSelect, now: number): Promise<void> {
    if (o.missingConfirmedAt === null) return;
    if (r.strategy === Strategy.volumeFarm) {
      const waiting = (
        r.state as { orders?: Record<string, { cancelAt?: number; done?: boolean }> }
      ).orders?.[o.clOrdId];
      if (waiting?.cancelAt === undefined || waiting.done === true) return;
    }
    let trades: OrderTrade[];
    try {
      trades = r.paper ? [] : await this.#orderTrades(this.#rowAccount(r, o), o);
    } catch (error) {
      this.#d.log.warn(
        { err: error, botId: r.botId, clOrdID: o.clOrdId },
        "could not read trades for a given-up order; the bot keeps waiting",
      );
      return;
    }
    // Có trade: ghi fill thật trước (cùng hàng đợi của lệnh), rồi báo kết thúc như khi không có trade: lệnh đã được xác
    // nhận không còn trên sổ nên không khớp thêm được, và không đọc lại trade mỗi 10 s (review #248 minor 1).
    if (trades.length > 0) await this.#recordTrades(this.#rowAccount(r, o), o, trades, now);
    this.#d.log.warn(
      { botId: r.botId, clOrdID: o.clOrdId },
      "given-up order is confirmed missing on SoDEX; its trades are booked and the bot moves on",
    );
    if (r.strategy === Strategy.volumeFarm) {
      await this.#feed(r, { type: "orderDone", at: now, clOrdID: o.clOrdId });
      return;
    }
    // Chiến lược khác (#223 M3): báo kết thúc đúng một lần (`done_fed_at`), để không có gì chờ lệnh này mãi (lệnh khởi
    // tạo của grid, base order của DCA, lệnh version cũ khi áp version mới…).
    if (await this.#markDone(r, o.id))
      await this.#feed(r, { type: "orderDone", at: now, clOrdID: o.clOrdId });
  }

  /** Đối soát một lệnh `unknown` với SoDEX. */
  async #reconcileOne(r: Runner, o: typeof orders.$inferSelect, now: number): Promise<void> {
    // Bot `multi`: account của leg đã gửi lệnh này.
    const account = this.#rowAccount(r, o);
    const found = await r.gateway.lookup(account, {
      clOrdID: o.clOrdId,
      market: o.market,
      engine: o.engine,
    });
    if (found.status === "not_found") {
      if (now - (o.submittedAt?.getTime() ?? now) < NOT_FOUND_AFTER_MS) return;
      // Lịch sử lệnh REST của SoDEX trễ hơn lịch sử khớp: hỏi trade của lệnh trước khi kết luận.
      if (!r.paper) {
        const trades = await this.#orderTrades(account, o);
        const t = foundFromTrades(o, trades, venueOrderIdOf(o) ?? 0n);
        if (t !== null) {
          this.#d.log.info(
            { botId: r.botId, clOrdID: o.clOrdId, filled: t.found.filledQty, done: t.done },
            "unknown order not found on SoDEX, but its trades are; recording the fill",
          );
          this.#unknownChecks.delete(o.id);
          if (o.ackedAt === null) {
            await this.#ack(r, now);
            await this.#feed(r, { type: "orderAck", at: now, clOrdID: o.clOrdId });
          }
          // Lệnh limit khớp một phần có thể vẫn nằm trên sổ: chỉ ghi fill, không kết thúc (M1).
          if (t.done)
            await this.#settleOrder(r.shard, r.epoch, account, o, t.found, now, false, trades);
          else await this.#recordTrades(account, o, trades, now);
          return;
        }
      }
      // SoDEX đã nhận lệnh (có orderID): không phải "chưa đặt". Giữ `unknown`, đối soát lại sau (quy tắc 1.7). Lần tra
      // thành công đầu tiên mà vẫn không thấy được ghi lại (kể cả dòng `unknown` cũ chưa có dấu này).
      if (venueOrderIdOf(o) !== null) {
        if (o.missingConfirmedAt === null)
          await this.#fenced(r, (tx) =>
            tx
              .update(orders)
              .set({ missingConfirmedAt: new Date(now) })
              .where(and(eq(orders.id, o.id), isNull(orders.missingConfirmedAt))),
          );
        return;
      }
      // Ondo (#675): tra `client:<id>` ngay sau timeout có thể chưa thấy lệnh Ondo vừa nhận. Một lần không thấy chưa đủ để
      // kết luận "chưa đặt": cần thêm một lần không thấy ở một vòng sau (vẫn sau NOT_FOUND_AFTER_MS) rồi mới ghi `not_placed`.
      if (account.venue === Venue.ondo && !this.#ondoMissSeen.has(o.id)) {
        this.#ondoMissSeen.add(o.id);
        this.#d.log.info(
          { botId: r.botId, clOrdID: o.clOrdId },
          "unknown ondo order not found yet; checking once more next tick",
        );
        return;
      }
      this.#ondoMissSeen.delete(o.id);
      await this.#fenced(r, (tx) =>
        tx
          .update(orders)
          .set({ status: "not_placed", reconciledAt: new Date(now) })
          .where(eq(orders.id, o.id)),
      );
      await this.#event(
        r,
        "reconcile",
        "Order not placed",
        `${o.clOrdId} was not found on ${exchangeName(account)}.`,
        now,
      );
      await this.#feed(r, {
        type: "orderReject",
        at: now,
        clOrdID: o.clOrdId,
        code: "NOT_PLACED",
      });
      return;
    }
    this.#unknownChecks.delete(o.id);
    this.#ondoMissSeen.delete(o.id);
    await this.#fenced(r, (tx) =>
      tx
        .update(orders)
        .set({
          // Lệnh market (IOC) SoDEX báo đã huỷ: để #reconcileOpen kết thúc nó (hỏi trade trước, báo chiến lược một lần).
          status:
            found.status === "partially_filled" ||
            found.status === "filled" ||
            (found.status === "cancelled" && o.type === "market")
              ? "open"
              : found.status,
          ...orderIdColumns(found.orderId),
          reconciledAt: new Date(now),
          ackedAt: o.ackedAt ?? new Date(now),
        })
        .where(eq(orders.id, o.id)),
    );
    await this.#event(
      r,
      "reconcile",
      `Order found on ${exchangeName(account)}`,
      `${o.clOrdId} is ${found.status}.`,
      now,
    );
    if (found.status === "rejected") {
      await this.#feed(r, {
        type: "orderReject",
        at: now,
        clOrdID: o.clOrdId,
        code: "REJECTED",
        sodex: true,
      });
      return;
    }
    await this.#ack(r, now);
    await this.#feed(r, { type: "orderAck", at: now, clOrdID: o.clOrdId });
    if (dec(found.filledQty).gt(0) && found.avgPrice !== null) {
      await this.onFill(account.id, o.clOrdId, found.filledQty, found.avgPrice, "0", now);
    }
  }

  /**
   * Lịch sử khớp gần đây (500 dòng, như `recentTrades`) của account trên market, đọc tối đa một lần mỗi vòng tick và
   * dùng chung cho đối soát từng lệnh và lưới an toàn fill (giữ hạn mức REST, M4).
   */
  #accountTrades(
    account: VenueAccountRef,
    market: string,
    engine: "spot" | "perps",
    /** Bản đang giữ đọc trước mốc này (`#readSeq`) thì đọc lại. */
    notBefore = 0,
    /** Đọc cho lệnh đã gửi huỷ chưa được xác nhận: ngân sách riêng, mức thường (DEC-317). */
    urgent = false,
  ): Promise<(OrderTrade & { clOrdID: string })[]> {
    const key = `${account.id}:${engine}:${market}`;
    const cached = this.#tradesCache.get(key);
    if (cached !== undefined && cached.seq >= notBefore) return cached.p;
    // Đọc thật: ghi vào cửa sổ ngân sách đọc của worker (DEC-310), kể cả lưới an toàn fill.
    if (account.venue === Venue.ondo || account.paper !== true)
      (urgent ? this.#urgentLog : this.#lookupLog).push({
        at: this.#d.now(),
        weight: TRADES_WEIGHT,
      });
    const entry = {
      seq: ++this.#readSeq,
      p: this.#gatewayOf(account).recentTrades(
        account,
        { market, engine },
        urgent ? { urgent } : undefined,
      ),
    };
    this.#tradesCache.set(key, entry);
    entry.p.catch(() => {
      if (this.#tradesCache.get(key) === entry) this.#tradesCache.delete(key);
    });
    return entry.p;
  }

  /** Trade SoDEX của một lệnh (theo clOrdID), từ lịch sử khớp dùng chung của vòng. */
  async #orderTrades(
    account: VenueAccountRef,
    o: { clOrdId: string; market: string; engine: "spot" | "perps" },
    notBefore = 0,
    urgent = false,
  ): Promise<OrderTrade[]> {
    return (await this.#accountTrades(account, o.market, o.engine, notBefore, urgent)).filter(
      (t) => t.clOrdID === o.clOrdId,
    );
  }

  /**
   * Ghi các trade của lệnh (fill theo `sodex_trade_id`) và phần khớp mới qua `onFill`, không kết thúc lệnh: dùng khi
   * không được kết luận lệnh đã xong (lệnh limit khớp một phần có thể vẫn nằm trên sổ).
   */
  async #recordTrades(
    account: VenueAccountRef,
    o: typeof orders.$inferSelect,
    trades: readonly OrderTrade[],
    now: number,
  ): Promise<void> {
    for (const t of trades) await this.onTrade(account.id, { ...t, clOrdID: o.clOrdId });
    const t = foundFromTrades(o, trades, venueOrderIdOf(o) ?? 0n);
    if (t?.found.avgPrice == null) return;
    await this.#fillFromTrades(
      account.id,
      o.clOrdId,
      trades,
      t.found.filledQty,
      t.found.avgPrice,
      now,
    );
  }

  /**
   * Phần khớp mới theo trade SoDEX, trong hàng đợi của lệnh: phí tính trên dòng lệnh đọc lại ở đó (phần stream đã ghi
   * trong lúc đọc REST không bị tính phí lần hai), rồi đi qua đường fill thường.
   */
  async #fillFromTrades(
    accountId: string,
    clOrdID: string,
    trades: readonly OrderTrade[],
    total: string,
    avg: string,
    now: number,
  ): Promise<void> {
    await this.#inOrderQueue(accountId, clOrdID, async () => {
      const [cur] = await this.#d.db
        .select({ filledSize: orders.filledSize })
        .from(orders)
        .where(and(this.#orderAccount(accountId), eq(orders.clOrdId, clOrdID)))
        .limit(1);
      if (cur === undefined || !dec(total).gt(cur.filledSize)) return;
      const fee = feeBeyond(trades, cur.filledSize).toString();
      await this.#applyOrderFill(accountId, clOrdID, total, avg, fee, now);
    });
  }

  /**
   * Lệnh đang mở của shard cần tra SoDEX ở vòng này (#reconcileOpen), theo thứ tự tra: lệnh nghi ngờ trước (đã gửi huỷ
   * chưa có kết quả, lệnh market, lệnh Volume Farm DRIFT tự huỷ trong khoảng trống stream, DEC-308), rồi lệnh kiểm lâu
   * nhất (chưa kiểm = 0), rồi lệnh cũ nhất (DEC-185); tối đa OPEN_CHECK_BATCH lệnh mỗi account. Không có tác dụng phụ.
   */
  #openDue(
    shard: number,
    snap: TickSnapshot,
    now: number,
  ): (OrderRow & { suspect: boolean; cancelling: boolean })[] {
    // Lệnh bot thật của shard (snapshot của vòng, DEC-105: không bao giờ lệnh paper).
    const rows = snap.open.get(shard) ?? [];
    const gap = (o: OrderRow) => this.#inGap(accountOf(o), o.engine, now);
    // Lệnh bot đã gửi huỷ mà SoDEX chưa xác nhận: đọc trạng thái thật thay vì huỷ lại mãi (DEC-121).
    const cancelling = (o: { botId: string; clOrdId: string }) =>
      this.#pendingCancels.get(o.botId)?.has(o.clOrdId) === true;
    // TP của bot `news_signal` (limit reduce-only, một chân của OCO): tra cả khi bot có runner (#449). Chỉ áp cho bot news:
    // lệnh limit đang nằm sổ của chiến lược khác (grid, DCA…) nhiều hơn nhiều và vẫn dựa vào user stream như trước.
    const newsTp = (o: OrderRow) =>
      o.type === "limit" &&
      o.reduceOnly &&
      this.#runners.get(o.botId)?.strategy === Strategy.newsSignal;
    const open = rows.filter((o) => {
      const r = this.#runners.get(o.botId);
      return (
        o.type === "market" ||
        r === undefined ||
        cancelling(o) ||
        (r.strategy === Strategy.volumeFarm && gap(o)) ||
        newsTp(o)
      );
    });
    // Lệnh Volume Farm DRIFT tự huỷ nhưng chưa xác nhận: có thể đã khớp ngay trước lúc huỷ.
    const unconfirmed = (snap.unconfirmed.get(shard) ?? []).filter((o) => gap(o));
    const lastCheck = (o: { id: string }) => this.#openChecks.get(o.id) ?? 0;
    const suspect = (o: OrderRow) =>
      o.type === "market" || cancelling(o) || unconfirmed.includes(o) ? 0 : 1;
    const accounts = new Set(shardAccounts(snap, shard).map((a) => a.id));
    const perAccount = new Map<string, number>();
    return [...open, ...unconfirmed]
      .filter(
        (o) =>
          now - lastCheck(o) >=
          (newsTp(o) && !cancelling(o) && o.type !== "market" ? NEWS_TP_CHECK_MS : OPEN_CHECK_MS),
      )
      .sort(
        (a, b) =>
          suspect(a) - suspect(b) ||
          lastCheck(a) - lastCheck(b) ||
          (a.submittedAt?.getTime() ?? 0) - (b.submittedAt?.getTime() ?? 0),
      )
      .filter((o) => {
        // Account còn kết nối; tối đa OPEN_CHECK_BATCH lệnh mỗi account mỗi vòng (DEC-308).
        if (!accounts.has(accountOf(o))) return false;
        const n = perAccount.get(accountOf(o)) ?? 0;
        if (n >= OPEN_CHECK_BATCH) return false;
        perAccount.set(accountOf(o), n + 1);
        return true;
      })
      .map((o) => ({ ...o, suspect: suspect(o) === 0, cancelling: cancelling(o) }));
  }

  /**
   * Lệnh `unknown` của shard có thể được tra SoDEX ở vòng này (#reconcile): tới nhịp tra lại. Lập kế hoạch trước khi nạp
   * bot của vòng, nên không đòi runner (#reconcile tự bỏ lệnh không có runner). Không có tác dụng phụ.
   */
  #unknownDue(shard: number, snap: TickSnapshot, now: number): OrderRow[] {
    return snap.unknown.filter((o) => {
      if (this.#shardOf(accountOf(o)) !== shard) return false;
      if (venueOrderIdOf(o) === null) return true;
      const c = this.#unknownChecks.get(o.id) ?? { n: 0, at: 0 };
      const confirmed = o.missingConfirmedAt?.getTime();
      if (confirmed !== undefined && now - confirmed >= UNKNOWN_CHECK_WINDOW_MS) return false;
      return now - c.at >= Math.min(UNKNOWN_RECHECK_MAX_MS, OPEN_CHECK_MS * 2 ** c.n);
    });
  }

  /**
   * Chọn lệnh được tra ở vòng này cho cả worker (DEC-310): lệnh nghi ngờ (`unknown`, đã gửi huỷ, market,
   * Volume Farm tự huỷ trong khoảng trống stream) trước, rồi lệnh đang nằm sổ; trong mỗi nhóm luân phiên giữa các account
   * (mỗi account một lệnh mỗi lượt, giữ thứ tự của account). Số lệnh ≤ phần còn lại của LOOKUP_BUDGET trong 60 s.
   */
  #planLookups(snap: TickSnapshot, shards: readonly number[], now: number): Set<string> | null {
    if (!Number.isFinite(this.#d.lookupBudget)) return null;
    // Lệnh đã gửi huỷ chưa được xác nhận: ngân sách riêng URGENT_LOOKUP_BUDGET, trước mọi nhóm, không chờ phần còn lại
    // của LOOKUP_BUDGET (DEC-317). Hết ngân sách riêng thì xếp vào nhóm nghi ngờ như trước.
    let urgentRoom = Math.floor(
      (URGENT_LOOKUP_BUDGET.weight - this.#urgentUsed(now)) / (LOOKUP_WEIGHT + TRADES_WEIGHT),
    );
    snap.urgent = new Set();
    const suspects = new Map<string, OrderRow[]>();
    const others = new Map<string, OrderRow[]>();
    // Lệnh của bot sẽ được nạp ở vòng này (vừa khởi động lại / nhận shard): kế hoạch lập trước khi nạp nên lệnh trông như
    // không có runner; xếp cuối, sau khi nạp phần lớn không còn tới hạn (chỉ market / đã gửi huỷ / khoảng trống stream).
    const later = new Map<string, OrderRow[]>();
    for (const shard of shards) {
      const loading = new Set(
        (snap.bots.get(shard) ?? [])
          .filter((x) => !this.#runners.has(x.bot.id))
          .map((x) => x.bot.id),
      );
      for (const o of this.#unknownDue(shard, snap, now)) pushTo(suspects, accountOf(o), o);
      for (const o of this.#openDue(shard, snap, now)) {
        if (o.cancelling && urgentRoom > 0) {
          urgentRoom -= 1;
          snap.urgent.add(o.id);
          continue;
        }
        pushTo(o.suspect ? suspects : loading.has(o.botId) ? later : others, accountOf(o), o);
      }
    }
    const room =
      snap.urgent.size +
      Math.max(
        0,
        Math.floor(
          (this.#d.lookupBudget - this.#lookupUsed(now)) / (LOOKUP_WEIGHT + TRADES_WEIGHT),
        ),
      );
    const plan = new Set<string>(snap.urgent);
    for (const tier of [suspects, others, later]) {
      const queues = [...tier.values()];
      for (let round = 0; plan.size < room && queues.some((q) => q.length > round); round += 1)
        for (const q of queues) {
          const o = q[round];
          if (o !== undefined && plan.size < room) plan.add(o.id);
        }
    }
    return plan;
  }

  /** Weight tra lệnh đã dùng trong LOOKUP_BUDGET.windowMs gần nhất (bỏ phần cũ hơn). */
  #lookupUsed(now: number): number {
    this.#lookupLog = this.#lookupLog.filter((x) => now - x.at < LOOKUP_BUDGET.windowMs);
    return this.#lookupLog.reduce((a, x) => a + x.weight, 0);
  }

  /** Weight của các lần tra khẩn (URGENT_LOOKUP_BUDGET) trong cửa sổ gần nhất. */
  #urgentUsed(now: number): number {
    this.#urgentLog = this.#urgentLog.filter((x) => now - x.at < URGENT_LOOKUP_BUDGET.windowMs);
    return this.#urgentLog.reduce((a, x) => a + x.weight, 0);
  }

  /** Lệnh được tra ở vòng này: có trong kế hoạch (hoặc không giới hạn) và còn ngân sách; ghi lần tra vào ngân sách. */
  #lookupAllowed(snap: TickSnapshot, id: string, now: number): boolean {
    if (snap.lookups === null) return true;
    if (snap.urgent.has(id)) {
      if (this.#urgentUsed(now) + LOOKUP_WEIGHT + TRADES_WEIGHT > URGENT_LOOKUP_BUDGET.weight)
        return false;
      this.#urgentLog.push({ at: now, weight: LOOKUP_WEIGHT });
      return true;
    }
    return snap.lookups.has(id) && this.#takeLookup(now);
  }

  /** Ghi một lần tra vào ngân sách; hết ngân sách (lane của vòng trước còn chạy) thì false, không tra. */
  #takeLookup(now: number): boolean {
    if (this.#lookupUsed(now) + LOOKUP_WEIGHT + TRADES_WEIGHT > this.#d.lookupBudget) return false;
    this.#lookupLog.push({ at: now, weight: LOOKUP_WEIGHT });
    return true;
  }

  /**
   * Lệnh còn `open` trong DRIFT mà không ai cập nhật được (DEC-85): bot đã dừng (không còn runner, user stream có
   * thể đã đóng ngay sau lệnh đóng vị thế của Stop), hoặc lệnh market (IOC không thể nằm trên sổ, SoDEX không báo
   * khi hết hạn mà chưa khớp). Đọc trạng thái thật từ SoDEX, ghi fill, cập nhật sổ cái và PnL của bot.
   */
  async #reconcileOpen(shard: number, snap: TickSnapshot): Promise<void> {
    const held = this.#leases.get(shard);
    if (held === undefined) return;
    const now = this.#d.now();
    const due = this.#openDue(shard, snap, now);
    if (due.length === 0) return;
    const accounts = new Map(shardAccounts(snap, shard).map((a) => [a.id, a]));
    const cancelling = (o: { botId: string; clOrdId: string }) =>
      this.#pendingCancels.get(o.botId)?.has(o.clOrdId) === true;
    // Chỉ lệnh có trong kế hoạch tra của vòng (ngân sách REST của cả worker, DEC-310).
    const picked = due.filter((o) => snap.lookups?.has(o.id) !== false);
    const batch = await this.#fresh(picked);
    await this.#perAccount(
      "reconcileOpen",
      batch,
      (o) => accountOf(o),
      async (o) => {
        const account = accounts.get(accountOf(o));
        if (account === undefined) return;
        if (!this.#lookupAllowed(snap, o.id, now)) return;
        this.#openChecks.set(o.id, now);
        const ref = { clOrdID: o.clOrdId, market: o.market, engine: o.engine };
        const lookedAt = ++this.#readSeq;
        // Lệnh đã gửi huỷ chưa được xác nhận: đọc mức thường, không bị phần dự trữ cho lệnh ghi bỏ (DEC-317).
        // Chỉ lệnh nằm trong phần ngân sách riêng của kế hoạch: hết phần đó thì tra như lệnh nghi ngờ thường, có phần dự
        // trữ cho lệnh ghi (review #239 M1).
        const urgent = snap.urgent.has(o.id);
        const found = await this.#gatewayOf(account).lookup(
          account,
          ref,
          urgent ? { urgent } : undefined,
        );
        if (found.status === "open") {
          this.#missingSince.delete(o.id);
          // Lần huỷ trước nhận OrderNotFound mà lệnh vẫn nằm sổ (vào sổ muộn): huỷ lại ở #retryCancels.
          if (this.#cancelGone.get(o.botId)?.delete(o.clOrdId) === true)
            this.#cancelRetryAt.delete(o.botId);
          return;
        }
        if (found.status === "not_found") {
          // Lịch sử lệnh REST trễ vài giây sau khi khớp: không tìm thấy chưa có nghĩa là đã huỷ. Hỏi trade của lệnh trước,
          // kể cả stop loss gốc (stop đã kích hoạt và khớp cũng có thể chưa vào lịch sử).
          const trades = await this.#orderTrades(account, o, 0, urgent);
          const t = foundFromTrades(o, trades, venueOrderIdOf(o) ?? 0n);
          if (t?.done === true) {
            this.#d.log.info(
              { botId: o.botId, clOrdID: o.clOrdId, filled: t.found.filledQty },
              "order not found on SoDEX, but its trades are; recording the fill",
            );
            await this.#settleOrder(
              shard,
              held.epoch,
              account,
              o,
              t.found,
              now,
              cancelling(o),
              trades,
            );
            this.#pendingCancels.get(o.botId)?.delete(o.clOrdId);
            this.#openChecks.delete(o.id);
            this.#missingSince.delete(o.id);
            return;
          }
          // Lệnh limit khớp một phần có thể vẫn nằm trên sổ: ghi fill, chưa kết thúc (M1).
          if (t !== null) await this.#recordTrades(account, o, trades, now);
          // Stop loss gốc đã được SoDEX nhận (DEC-118) mà không còn, không có trade: SoDEX huỷ nó khi vị thế đóng. Lịch sử
          // khớp dùng chung có thể đã đọc TRƯỚC lần tra này (stop vừa kích hoạt và khớp ở giữa): đọc lại trước khi ghi huỷ.
          if (t === null && isNativeStop(o) && o.status === "open" && venueOrderIdOf(o) !== null) {
            const again = await this.#orderTrades(account, o, lookedAt, urgent);
            const fired = foundFromTrades(o, again, venueOrderIdOf(o) ?? 0n);
            if (fired?.done === true) {
              await this.#settleOrder(
                shard,
                held.epoch,
                account,
                o,
                fired.found,
                now,
                false,
                again,
              );
              this.#openChecks.delete(o.id);
              this.#missingSince.delete(o.id);
              return;
            }
            // DEC-435 (#719): "SoDEX huỷ stop khi vị thế đóng" chỉ đúng khi vị thế đã về 0. Prod v2.26.0: stop loss còn sống
            // trên SoDEX (vị thế còn) mà `lookup` không thấy, bị ghi `cancelled`. Chỉ bỏ qua kiểm tra vị thế khi chính lần
            // huỷ của DeskLabs được sàn trả `not_found` / `ended` (S1; `rejected` / `unknown` không nói lệnh đã hết). Đúng
            // dù open orders của SoDEX có liệt kê stop chưa kích hoạt hay không. Còn vị thế: đếm, quá hạn thì `unknown` +
            // Needs attention (S2); đọc lỗi / hết ngân sách: lượt sau tra lại.
            if (!this.#cancelSaidGone.has(o.clOrdId)) {
              const flat = await this.#stopPositionFlat(account, o.market, now);
              if (flat !== true) {
                this.#d.log.warn(
                  { botId: o.botId, clOrdID: o.clOrdId, market: o.market, flat },
                  "native stop not found on SoDEX but the position is not confirmed flat; not recording it cancelled",
                );
                if (flat === false)
                  await this.#nativeStopMissing(shard, held.epoch, account, o, now);
                return;
              }
            }
            this.#cancelSaidGone.delete(o.clOrdId);
            this.#stopMissing.delete(o.id);
            await this.#fenced({ shard, epoch: held.epoch }, (tx) =>
              tx
                .update(orders)
                .set({ status: "cancelled", reconciledAt: new Date(now) })
                .where(eq(orders.id, o.id)),
            );
            this.#openChecks.delete(o.id);
            this.#d.log.info(
              { botId: o.botId, clOrdID: o.clOrdId },
              "native stop no longer on SoDEX and no trades; recorded as cancelled",
            );
            await this.onOrderClosed(accountOf(o), o.clOrdId, "cancelled", now);
            return;
          }
          // Chờ NOT_FOUND_AFTER_MS tính từ lần đầu không thấy (không từ lúc gửi: lệnh nằm sổ lâu cũng được chờ đủ). Vẫn
          // không thấy thì `unknown` (quy tắc 1.7), không suy là đã huỷ; #reconcile đối soát tiếp. Lệnh bot đã gửi huỷ:
          // không còn trong lệnh mở của SoDEX nên không thể khớp nữa, ghi là đã huỷ.
          const since = this.#missingSince.get(o.id) ?? now;
          this.#missingSince.set(o.id, since);
          if (now - since < NOT_FOUND_AFTER_MS) return;
          this.#missingSince.delete(o.id);
          const wasCancelling = cancelling(o);
          const toUnknown = !(o.status === "cancelled" || wasCancelling);
          // Lệnh đã gửi huỷ sắp được ghi `cancelled` chỉ vì REST không thấy: gửi một lệnh huỷ thật ngay trước đó để sàn có
          // tiếng nói cuối (lệnh vào sổ muộn vẫn còn sống, quy tắc 1.7, review #216 M3). Huỷ không rõ / không gửi được thì
          // chưa ghi gì, lượt sau thử lại.
          if (wasCancelling && o.status !== "cancelled") {
            let last: CancelResult | undefined;
            // Account đang trong nấc chờ vì huỷ bị từ chối cả request: chưa gửi, như chưa rõ (thử lại lượt sau).
            if (this.#cancelBlockedUntil(account.id, now) === null)
              try {
                const res = await this.#gatewayOf(account).cancel(account, [ref], {
                  shard,
                  epoch: held.epoch,
                });
                this.#noteCancelResults(account.id, res);
                [last] = res;
              } catch (error) {
                if (error instanceof FencedError) throw error;
                last = undefined;
              }
            // Request bị từ chối cả gói (429, key, nonce…) như chưa rõ: lệnh huỷ chưa được xử lý (review #216 F1).
            if (
              last === undefined ||
              last.outcome === "unknown" ||
              (last.outcome === "rejected" && last.scope === "request")
            ) {
              this.#missingSince.set(o.id, since);
              this.#d.log.warn(
                {
                  botId: o.botId,
                  clOrdID: o.clOrdId,
                  outcome: last?.outcome,
                  code: last?.outcome === "rejected" ? last.code : undefined,
                },
                "final cancel before recording cancelled was not confirmed; checking again",
              );
              return;
            }
            // Lệnh còn sống và vừa được gỡ khỏi sổ: có thể đã khớp một phần sau lần đọc trade ở trên. Không ghi ngay; lần tra
            // sau ghi trạng thái cuối theo SoDEX (số đã khớp thật), không thấy nữa thì chờ lại NOT_FOUND_AFTER_MS.
            // Sàn báo lệnh đã khớp hết (Ondo, DEC-432): không ghi `cancelled`; lần tra sau đọc trade và ghi trạng thái cuối.
            if (last.outcome === "ok" || (last.outcome === "ended" && last.final === "filled")) {
              this.#missingSince.set(o.id, now);
              this.#openChecks.delete(o.id);
              this.#d.log.warn(
                { botId: o.botId, clOrdID: o.clOrdId },
                "order SoDEX could not find was still live; cancelled it, recording its final status next check",
              );
              return;
            }
          }
          await this.#fenced({ shard, epoch: held.epoch }, async (tx) => {
            await tx
              .update(orders)
              .set({
                status: toUnknown ? "unknown" : "cancelled",
                reconciledAt: new Date(now),
                // Lần tra thành công xác nhận lệnh không còn ở đâu: mốc bền cho bỏ cuộc và Stop thôi chờ.
                ...(toUnknown ? { missingConfirmedAt: new Date(now) } : {}),
              })
              .where(eq(orders.id, o.id));
            if (toUnknown)
              await tx.insert(botEvents).values({
                botId: o.botId,
                type: "reconcile",
                decision: UNKNOWN_DECISION,
                why: `${o.clOrdId}: not found on ${exchangeName(account)} and no trades yet. Checking again before anything else is sent for it.`,
                occurredAt: new Date(now),
              });
          });
          if (toUnknown)
            this.#d.log.warn(
              { botId: o.botId, clOrdID: o.clOrdId },
              "order not found on SoDEX and no trades; marked unknown",
            );
          if (wasCancelling) this.#pendingCancels.get(o.botId)?.delete(o.clOrdId);
          // Volume Farm chờ xác nhận này trước khi vào lượt mới (DEC-317): báo một lần như user stream.
          if (!toUnknown && this.#runners.get(o.botId)?.strategy === Strategy.volumeFarm)
            await this.onOrderClosed(accountOf(o), o.clOrdId, "cancelled", now);
          return;
        }
        this.#missingSince.delete(o.id);
        const expected = cancelling(o);
        await this.#settleOrder(shard, held.epoch, account, o, found, now, expected, null, urgent);
        this.#pendingCancels.get(o.botId)?.delete(o.clOrdId);
        this.#openChecks.delete(o.id);
      },
    );
  }

  /**
   * Market Making (DEC-100). (1) Fill của mọi lệnh bot đã gửi trong 10 phút, kể cả lệnh đã huỷ / thay: đọc lịch sử
   * khớp của SoDEX, phần chưa ghi đi qua `onFill` (tính theo `filledSize` nên mỗi phần chỉ được tính một lần).
   * (2) Vị thế thật trên SoDEX gửi cho chiến lược bằng `positionSync`, chỉ khi đây là bot duy nhất của account
   * trên market đó; nếu không thì không chia được vị thế giữa các bot.
   */
  /** Thử huỷ lại các lệnh mà lần huỷ trước chưa được SoDEX xác nhận (DEC-111). */
  async #retryCancels(shard: number): Promise<void> {
    const now = this.#d.now();
    for (const r of [...this.#runners.values()].filter((x) => x.shard === shard)) {
      if (r.strategy === Strategy.volumeFarm && !r.paper)
        try {
          await this.#sweepFarmOrphans(r, now);
        } catch (error) {
          if (error instanceof FencedError) throw error;
          this.#d.log.warn({ err: error, botId: r.botId }, "orphan sweep failed");
        }
      const pending = this.#pendingCancels.get(r.botId);
      if (pending === undefined || pending.size === 0) continue;
      // Lệnh SoDEX đã báo không còn trên sổ: chờ #reconcileOpen (DEC-308), nhưng vẫn huỷ lại chậm
      // (mỗi OPEN_CHECK_MS) phòng khi lệnh vào sổ muộn (quy tắc 1.7, review #216 M3).
      const gone = this.#cancelGone.get(r.botId);
      if (gone !== undefined)
        for (const id of gone)
          if (!pending.has(id)) {
            gone.delete(id);
            this.#goneCancelAt.delete(id);
          }
      const normal = [...pending].filter((id) => gone?.has(id) !== true);
      const normalDue =
        normal.length > 0 && now - (this.#cancelRetryAt.get(r.botId) ?? 0) >= CANCEL_RETRY_MS;
      const slow = [...(gone ?? [])].filter(
        (id) => now - (this.#goneCancelAt.get(id) ?? 0) >= OPEN_CHECK_MS,
      );
      const resend = [...(normalDue ? normal : []), ...slow];
      if (resend.length === 0) continue;
      if (normalDue) this.#cancelRetryAt.set(r.botId, now);
      for (const id of slow) this.#goneCancelAt.set(id, now);
      try {
        await this.#cancel(r, resend);
      } catch (error) {
        if (error instanceof FencedError) throw error;
        this.#d.log.warn({ err: error, botId: r.botId }, "cancel retry failed");
      }
    }
  }

  /**
   * Market Making: lệnh còn "open" trong DRIFT quá `MAKER_ORPHAN_MS` mà chiến lược không còn coi là đang sống (ví dụ
   * lần huỷ trước không gửi được rồi chiến lược đã bỏ theo dõi) thì huỷ. Lệnh mồ côi như vậy làm kiểm tra self-trade
   * chặn mọi báo giá ngược chiều (DEC-111). Lưới an toàn bền qua khởi động lại vì đọc từ DB và state đã lưu.
   */
  async #sweepMakerOrphans(r: Runner, now: number): Promise<void> {
    const tracked = (r.state as { orders?: Record<string, { status?: string }> }).orders ?? {};
    const open = await this.#d.db
      .select({ clOrdId: orders.clOrdId })
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          inArray(orders.status, ["open", "partially_filled"]),
          lt(orders.submittedAt, new Date(now - MAKER_ORPHAN_MS)),
        ),
      );
    // Lệnh SoDEX đã báo không còn trên sổ khi huỷ: đang chờ #reconcileOpen ghi trạng thái cuối, không huỷ lại.
    const gone = this.#cancelGone.get(r.botId);
    const orphans = open
      .map((o) => o.clOrdId)
      .filter((id) => tracked[id]?.status !== "live" && gone?.has(id) !== true);
    if (orphans.length === 0) return;
    await this.#event(
      r,
      "reconcile",
      `Cancelled ${String(orphans.length)} untracked order${orphans.length === 1 ? "" : "s"}`,
      "An earlier cancel did not go through; the order was still open, so the bot cancelled it.",
      now,
    );
    await this.#cancel(r, orphans);
  }

  /**
   * Volume Farm (DEC-317): lệnh còn "open" trong DeskLabs quá `MAKER_ORPHAN_MS` mà chiến lược không còn
   * coi là lệnh đang chạy (lệnh vào / thoát / stop trên SoDEX của lượt hiện tại), không trong danh sách chờ huỷ và không
   * phải lệnh vào chiến lược đang tự huỷ lại: chiến lược đã muốn huỷ nó, nhưng lần huỷ bị mất (danh sách chờ huỷ chỉ nằm
   * trong bộ nhớ, mất khi khởi động lại / đổi shard). Huỷ lại; từ đó lệnh vào danh sách chờ huỷ và được tra bằng ngân
   * sách riêng. Trước đây không ai huỷ lệnh như vậy: #239 nằm trên sổ 10,5 phút rồi khớp. Mỗi bot tối đa một lần
   * mỗi OPEN_CHECK_MS. Câu Decisions dùng lại câu đã duyệt của Market Making (DEC-111).
   */
  async #sweepFarmOrphans(r: Runner, now: number): Promise<void> {
    if (now - (this.#farmSweepAt.get(r.botId) ?? Number.NEGATIVE_INFINITY) < OPEN_CHECK_MS) return;
    this.#farmSweepAt.set(r.botId, now);
    const s = r.state as {
      entry?: { id: string } | null;
      exit?: { id: string } | null;
      xstop?: { id: string } | null;
      orders?: Record<string, { cancelAt?: number; done?: boolean }>;
    };
    const live = new Set([s.entry?.id, s.exit?.id, s.xstop?.id].filter((x) => x !== undefined));
    const chased = (id: string) => {
      const o = s.orders?.[id];
      return o?.cancelAt !== undefined && o.done !== true;
    };
    const open = await this.#d.db
      .select({ clOrdId: orders.clOrdId })
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          inArray(orders.status, ["open", "partially_filled"]),
          lt(orders.submittedAt, new Date(now - MAKER_ORPHAN_MS)),
        ),
      );
    const pending = this.#pendingCancels.get(r.botId);
    const gone = this.#cancelGone.get(r.botId);
    // Bot đang chờ kiểm tra sổ cái (`repairPending`): nhịp đồng hồ không chạy nên chiến lược không tự huỷ lại lệnh nó đang
    // chờ xác nhận huỷ (DEC-317); engine huỷ lại thay nó, không ghi Decisions / báo team (review #253 must fix 2).
    if (r.repairPending !== null) {
      const chasing = open
        .map((o) => o.clOrdId)
        .filter((id) => chased(id) && pending?.has(id) !== true && gone?.has(id) !== true);
      if (chasing.length > 0) {
        this.#d.log.info(
          { botId: r.botId, clOrdIDs: chasing },
          "cancelling again for the strategy while the ledger check waits",
        );
        await this.#cancel(r, chasing);
      }
    }
    const orphans = open
      .map((o) => o.clOrdId)
      .filter(
        (id) => !live.has(id) && !chased(id) && pending?.has(id) !== true && gone?.has(id) !== true,
      );
    if (orphans.length === 0) return;
    this.#d.log.warn(
      { botId: r.botId, clOrdIDs: orphans },
      "volume farm order still open but no longer tracked; cancelling it",
    );
    await this.#event(
      r,
      "reconcile",
      `Cancelled ${String(orphans.length)} untracked order${orphans.length === 1 ? "" : "s"}`,
      "An earlier cancel did not go through; the order was still open, so the bot cancelled it.",
      now,
      // Lần huỷ trước bị mất: đường #239 lặp lại, báo team (warning, DEC-313).
      async (tx) => {
        await tx.insert(outbox).values(
          teamIncidentRow({
            kind: "orphan_cancelled",
            botId: r.botId,
            market: r.market,
            detail: `${String(orphans.length)} untracked open order(s) cancelled · ${orphans.join(", ")}`,
          }),
        );
      },
    );
    await this.#cancel(r, orphans);
  }

  async #reconcileMaker(shard: number): Promise<void> {
    const now = this.#d.now();
    const makers = [...this.#runners.values()].filter(
      (r) => r.shard === shard && r.strategy === Strategy.volumeMaker && !r.paper,
    );
    await this.#perAccount(
      "reconcileMaker",
      makers,
      (r) => r.account.id,
      async (r) => {
        const key = `${r.account.id}:${r.market}`;
        if (now - (this.#makerBackfill.get(key) ?? 0) >= MAKER_BACKFILL_MS) {
          this.#makerBackfill.set(key, now);
          await this.#backfillMaker(r, now);
          await this.#sweepMakerOrphans(r, now).catch((error: unknown) => {
            if (error instanceof FencedError) throw error;
            this.#d.log.warn({ err: error, botId: r.botId }, "orphan sweep failed");
          });
        }
      },
    );
  }

  async #backfillMaker(r: Runner, now: number): Promise<void> {
    const key = `${r.account.id}:${r.market}`;
    const startedAt = this.#d.now();
    await this.#backfillMakerRead(r, now);
    // Chỉ khi đọc và ghi xong (lỗi thì ném ra, mốc giữ nguyên).
    this.#makerHistoryAt.set(key, startedAt);
  }

  async #backfillMakerRead(r: Runner, now: number): Promise<void> {
    const sent = await this.#d.db
      .select()
      .from(orders)
      .where(
        and(
          this.#runnerOrders(r),
          eq(orders.market, r.market),
          gt(orders.submittedAt, new Date(now - MAKER_BACKFILL_WINDOW_MS)),
        ),
      );
    if (sent.length === 0) return;
    const byId = new Map(sent.map((o) => [o.clOrdId, o]));
    const trades = (
      await r.gateway.recentTrades(r.account, { market: r.market, engine: "perps" })
    ).filter((t) => byId.has(t.clOrdID));
    if (trades.length === 0) return;
    const sentIds = sent.map((o) => o.id);
    // Trade đã ghi của các lệnh này: Ondo ở `ondo_fills`, SoDEX ở `fills` (DEC-422).
    const recorded = new Set(
      r.account.venue === Venue.ondo
        ? (
            await this.#d.db
              .select({ tradeId: ondoFills.venueTradeId })
              .from(ondoFills)
              .where(inArray(ondoFills.orderId, sentIds))
          ).map((f) => f.tradeId)
        : (
            await this.#d.db
              .select({ tradeId: fills.sodexTradeId })
              .from(fills)
              .where(inArray(fills.orderId, sentIds))
          ).map((f) => String(f.tradeId)),
    );
    const byOrder = new Map<string, typeof trades>();
    for (const t of trades) byOrder.set(t.clOrdID, [...(byOrder.get(t.clOrdID) ?? []), t]);
    for (const [clOrdID, list] of byOrder) {
      const o = byId.get(clOrdID);
      if (o === undefined) continue;
      const total = list.reduce((a, t) => a.add(t.quantity), dec("0"));
      if (!total.gt(o.filledSize)) continue;
      const value = list.reduce((a, t) => a.add(dec(t.price).mul(t.quantity)), dec("0"));
      const fresh = list.filter((t) => !recorded.has(String(t.tradeId)));
      for (const t of fresh) await this.onTrade(r.account.id, t);
      const fee = fresh.reduce((a, t) => a.add(t.fee), dec("0"));
      await this.onFill(
        r.account.id,
        clOrdID,
        total.toString(),
        value.div(total).toString(),
        fee.toString(),
        now,
      );
    }
  }

  /**
   * Lưới an toàn fill cho mọi bot thật trừ Market Making (đã có #backfillMaker), DEC-303. Lệnh có thể đã
   * khớp mà DRIFT chưa ghi:
   * (a) gửi trong FILL_BACKFILL_WINDOW_MS, chưa khớp đủ và kết thúc không có xác nhận của user stream (`unknown`, hoặc bot
   *     huỷ mà chưa có tin CANCELED): đọc lịch sử khớp tối đa một lần mỗi MAKER_BACKFILL_MS cho account + market;
   * (b) account vừa có khoảng trống user stream: lệnh còn mở hoặc gửi trong MAKER_BACKFILL_WINDOW_MS, đọc MỘT lần cho mỗi
   *     khoảng trống, sau BACKFILL_TRADE_GRACE_MS (M4).
   * Lịch sử khớp dùng chung với đối soát trong vòng. Chỉ trade cũ hơn BACKFILL_TRADE_GRACE_MS được coi là bị mất (tin
   * stream của trade mới hơn có thể đang tới, M5); quyết định chạy trong hàng đợi của lệnh, trên dòng lệnh đọc lại.
   */
  /**
   * Ứng viên của lưới an toàn fill cho cả vòng, MỘT truy vấn (DEC-301): lệnh của runner thật (trừ Market Making) chưa
   * khớp đủ, (a) gửi trong FILL_BACKFILL_WINDOW_MS và `unknown` / bot huỷ mà chưa có tin CANCELED, hoặc (b) của
   * account + engine đang trong khoảng trống stream: còn mở hoặc gửi trong MAKER_BACKFILL_WINDOW_MS.
   */
  async #backfillCandidates(now: number): Promise<OrderRow[]> {
    const runners = [...this.#runners.values()].filter(
      (r) => !r.paper && r.strategy !== Strategy.volumeMaker,
    );
    if (runners.length === 0) return [];
    // Bot `multi`: khoảng trống stream của account nào trong hai leg cũng tính.
    const gapAccounts = [
      ...new Set(runners.flatMap((r) => runnerAccounts(r).map((a) => a.id))),
    ].filter((id) => this.#inGap(id, "spot", now) || this.#inGap(id, "perps", now));
    return (
      await this.#d.db
        .select()
        .from(orders)
        .where(
          and(
            inArray(
              orders.botId,
              runners.map((r) => r.botId),
            ),
            or(
              and(
                gt(orders.submittedAt, new Date(now - FILL_BACKFILL_WINDOW_MS)),
                or(
                  eq(orders.status, "unknown"),
                  and(eq(orders.status, "cancelled"), isNull(orders.doneFedAt)),
                ),
              ),
              gapAccounts.length === 0
                ? undefined
                : and(
                    or(
                      inArray(orders.sodexAccountId, gapAccounts),
                      inArray(orders.ondoAccountId, gapAccounts),
                    ),
                    ne(orders.status, "rejected"),
                    ne(orders.status, "not_placed"),
                    or(
                      inArray(orders.status, ["open", "partially_filled"]),
                      gt(orders.submittedAt, new Date(now - MAKER_BACKFILL_WINDOW_MS)),
                    ),
                  ),
            ),
          ),
        )
    ).filter(
      (o) =>
        dec(o.filledSize).lt(o.size) &&
        (o.status === "unknown" ||
          (o.status === "cancelled" && o.doneFedAt === null) ||
          this.#inGap(accountOf(o), o.engine, now)),
    );
  }

  /**
   * Lưới an toàn fill cho mọi bot thật trừ Market Making (đã có #backfillMaker), DEC-303. Ứng viên đọc
   * một lần mỗi vòng (#backfillCandidates). (a) Lệnh nghi ngờ: đọc lịch sử khớp tối đa một lần mỗi MAKER_BACKFILL_MS cho
   * account + market; (b) khoảng trống stream của account + engine: đọc MỘT lần mỗi khoảng trống, sau
   * BACKFILL_TRADE_GRACE_MS (M4). Lịch sử khớp dùng chung với đối soát trong vòng. Chỉ trade cũ hơn
   * BACKFILL_TRADE_GRACE_MS được coi là bị mất (tin stream của trade mới hơn có thể đang tới, M5); quyết định chạy trong
   * hàng đợi của lệnh, trên dòng lệnh đọc lại.
   */
  async #backfillFills(shard: number, snap: TickSnapshot): Promise<void> {
    const now = this.#d.now();
    const runners = new Map(
      [...this.#runners.values()]
        .filter((r) => r.shard === shard && !r.paper && r.strategy !== Strategy.volumeMaker)
        .map((r) => [r.botId, r]),
    );
    if (runners.size === 0) return;
    const rows = (snap.backfill.get(shard) ?? []).filter((o) => runners.has(o.botId));
    const groups = new Map<string, typeof rows>();
    for (const o of rows) {
      const key = `${accountOf(o)}:${o.engine}:${o.market}`;
      groups.set(key, [...(groups.get(key) ?? []), o]);
    }
    await this.#perAccount(
      "backfillFills",
      [...groups],
      ([, list]) => (list[0] === undefined ? "" : accountOf(list[0])),
      async ([key, list]) => {
        const first = list[0];
        const r = first === undefined ? undefined : runners.get(first.botId);
        if (first === undefined || r === undefined) return;
        const suspect = list.some(
          (o) =>
            (o.submittedAt?.getTime() ?? 0) > now - FILL_BACKFILL_WINDOW_MS &&
            (o.status === "unknown" || (o.status === "cancelled" && o.doneFedAt === null)),
        );
        const gap = this.#streamGaps.get(`${accountOf(first)}:${first.engine}`) ?? -Infinity;
        const gapDue =
          now - gap < STREAM_GAP_MS &&
          now - gap >= BACKFILL_TRADE_GRACE_MS &&
          this.#gapBackfilled.get(key) !== gap;
        const suspectDue = suspect && now - (this.#fillBackfill.get(key) ?? 0) >= MAKER_BACKFILL_MS;
        if (!gapDue && !suspectDue) return;
        if (gapDue) this.#gapBackfilled.set(key, gap);
        this.#fillBackfill.set(key, now);
        try {
          // Account của dòng lệnh (bot `multi`: leg của nhóm này), không phải account chính của runner.
          const account = this.#rowAccount(r, first);
          await this.#backfillGroup(account, first.market, first.engine, list, runners, now);
        } catch (error) {
          if (error instanceof FencedError) throw error;
          this.#d.log.warn({ err: error, accountId: accountOf(first) }, "fill backfill failed");
        }
      },
    );
  }

  async #backfillGroup(
    account: VenueAccountRef,
    market: string,
    engine: "spot" | "perps",
    list: readonly (typeof orders.$inferSelect)[],
    runners: ReadonlyMap<string, Runner>,
    now: number,
  ): Promise<void> {
    const byId = new Map(list.map((o) => [o.clOrdId, o]));
    // Trade quá mới chưa tính: tin user stream của nó có thể vẫn đang tới (M5).
    const trades = (await this.#accountTrades(account, market, engine)).filter(
      (t) => byId.has(t.clOrdID) && t.at <= now - BACKFILL_TRADE_GRACE_MS,
    );
    if (trades.length === 0) return;
    const byOrder = new Map<string, typeof trades>();
    for (const t of trades) byOrder.set(t.clOrdID, [...(byOrder.get(t.clOrdID) ?? []), t]);
    for (const [clOrdID, own] of byOrder) {
      const listed = byId.get(clOrdID);
      const r = listed === undefined ? undefined : runners.get(listed.botId);
      if (listed === undefined || r === undefined) continue;
      for (const t of own) await this.onTrade(account.id, t);
      // Quyết định trên dòng lệnh đọc lại trong hàng đợi của lệnh: fill của stream tới trong lúc đọc REST đã được tính.
      await this.#inOrderQueue(account.id, clOrdID, async () => {
        const [o] = await this.#d.db.select().from(orders).where(eq(orders.id, listed.id)).limit(1);
        if (o === undefined) return;
        const t = foundFromTrades(o, own, venueOrderIdOf(o) ?? 0n);
        if (t === null || !dec(t.found.filledQty).gt(o.filledSize)) return;
        const avg = t.found.avgPrice ?? "0";
        if (o.doneFedAt !== null && !LATE_FILL_STRATEGIES.has(r.strategy)) {
          await this.#lateFill(r, o, t.found.filledQty, avg, now);
          return;
        }
        this.#d.log.info(
          { botId: o.botId, clOrdID, filled: t.found.filledQty, recorded: o.filledSize },
          "fill found in SoDEX trade history; recording it",
        );
        const fee = feeBeyond(own, o.filledSize).toString();
        await this.#applyOrderFill(account.id, clOrdID, t.found.filledQty, avg, fee, now);
        // IOC không nằm trên sổ: đã có trade nghĩa là lệnh đã xong. Báo chiến lược một lần (sau fill, cùng hàng đợi).
        if (o.doneFedAt === null && o.timeInForce === "IOC" && !isNativeStop(o))
          await this.#finishOrder(
            account.id,
            clOrdID,
            t.found.status === "filled" ? "filled" : "cancelled",
            now,
            null,
          );
      });
    }
  }

  /**
   * Fill tìm thấy sau khi chiến lược đã nhận `orderDone` với ít hơn. Không báo lại (chiến lược có thể đã hành động theo
   * số cũ): ghi số thật vào lệnh, gắn Needs attention và ghi Decisions. Không có reason code nào trong DOMAIN.md 7.2 cho
   * trường hợp này nên không pause. `o` là dòng vừa đọc lại trong hàng đợi của lệnh.
   */
  async #lateFill(
    r: Runner,
    o: typeof orders.$inferSelect,
    filled: string,
    avg: string,
    now: number,
  ): Promise<void> {
    this.#d.log.error(
      { botId: r.botId, clOrdID: o.clOrdId, filled, recorded: o.filledSize },
      "fill found after the strategy was told the order ended; needs attention",
    );
    await this.#fenced(r, async (tx) => {
      await tx
        .update(orders)
        .set({
          filledSize: filled,
          avgPrice: avg,
          reconciledAt: new Date(now),
          ...(dec(filled).gte(o.size) ? { status: "filled" as const } : {}),
        })
        .where(eq(orders.id, o.id));
      await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, r.botId));
      await tx.insert(botEvents).values({
        botId: r.botId,
        type: "reconcile",
        decision: "Fill found after the order ended",
        why: `${o.clOrdId}: ${exchangeName(this.#rowAccount(r, o))} shows ${dec(filled).toString()} filled, the bot had counted ${dec(o.filledSize).toString()}. Check this bot's position on ${exchangeName(this.#rowAccount(r, o))}.`,
        occurredAt: new Date(now),
      });
      if (!r.paper)
        await tx.insert(outbox).values(
          teamIncidentRow({
            kind: "late_fill",
            botId: r.botId,
            market: o.market,
            detail: `${o.clOrdId} · SoDEX filled ${dec(filled).toString()}, bot counted ${dec(o.filledSize).toString()}`,
          }),
        );
    });
  }

  // ---------- kiểm tra vị thế thật (DEC-306) ----------

  /** Market Perps bot giữ vị thế (Funding Arb: chân Perps; Copy Trade: mọi market của bot). Bot chỉ Spot: không có. */
  #perpMarketsOf(strategy: string, market: string, engine: string, config: unknown): string[] {
    if (engine === "spot") return [];
    // Bot `news_signal`: market của lệnh đang mở tính riêng từ `news_signal_trades` (#checkPositions); so vị thế của chính bot
    // news làm ở engine B.
    if (strategy === Strategy.newsSignal) return [];
    const c = (config ?? {}) as Record<string, unknown>;
    if (typeof c.perpMarket === "string") return [c.perpMarket];
    if (strategy === Strategy.hedge) return hedgeMarketsOf(c);
    if (strategy === Strategy.copyTrade) return [...new Set([market, ...copyMarkets(c)])];
    return [market];
  }

  /**
   * Mỗi POSITION_CHECK_MS, mỗi account có runner thật trên Perps: đọc account state SoDEX MỘT lần (mọi vị thế), rồi so
   * với sổ cái của runner ở từng market chỉ có đúng MỘT bot thật của account (kể cả bot paused: vị thế không chia được
   * giữa nhiều bot). Market Making nhận vị thế thật bằng `positionSync` (DEC-100), chiến lược tự xử lý. Không market nào
   * so được thì không đọc. Đọc lỗi (rate limit, mạng) thì bỏ lượt, không làm gì. Market có thêm bot thứ hai: bỏ cảnh báo
   * đã ghi của market đó (không còn biết vị thế nào là của bot nào).
   */
  async #checkPositions(shard: number): Promise<void> {
    const now = this.#d.now();
    // SoDEX: mọi chiến lược Perps. Ondo (DEC-432): Market Making (`positionSync`), Volume Farm (DEC-306) và Hedge (#715),
    // đọc vị thế qua OndoGateway; mỗi market Ondo chỉ một bot team (DEC-421).
    const runners = [...this.#runners.values()].filter(
      (r) =>
        r.shard === shard &&
        !r.paper &&
        r.engines.includes("perps") &&
        (r.account.venue === Venue.sodex ||
          (this.#d.ondo !== null &&
            (r.strategy === Strategy.volumeMaker ||
              r.strategy === Strategy.volumeFarm ||
              // Hedge (#715): so hai leg với vị thế thật Ondo, pause HEDGE_LEGS_MISMATCH như SoDEX (DEC-437).
              r.strategy === Strategy.hedge ||
              // Pool Bot (P2 #758): `positionSync` như Market Making, chiến lược tự lấy vị thế thật làm chuẩn.
              r.strategy === Strategy.poolMaker))),
    );
    const due = [...new Set(runners.map((r) => r.account.id))].filter(
      (id) =>
        now - (this.#positionCheckAt.get(id) ?? Number.NEGATIVE_INFINITY) >= POSITION_CHECK_MS,
    );
    if (due.length === 0) return;
    for (const id of due) this.#positionCheckAt.set(id, now);
    const rows = await this.#d.db
      .select({
        id: bots.id,
        sodexAccountId: bots.sodexAccountId,
        ondoAccountId: bots.ondoAccountId,
        venue: bots.venue,
        strategy: bots.strategy,
        market: bots.market,
        engine: bots.engine,
        state: bots.state,
        mismatch: bots.positionMismatch,
        config: botVersions.config,
      })
      .from(bots)
      .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
      .where(
        and(
          or(inArray(bots.sodexAccountId, due), inArray(bots.ondoAccountId, due)),
          eq(bots.mode, "live"),
          inArray(bots.state, [...ENGINE_ACTIVE_STATES, BotState.paused]),
        ),
      );
    // Khoá `holders` theo account của TỪNG LEG (review #738 S3, DEC-439 mục 6): leg Ondo của bot `multi` giữ market Ondo
    // trên account Ondo, nên bot `ondo` cùng account + market thấy nó (và ngược lại).
    const holderKey = (b: (typeof rows)[number], m: string) =>
      `${(b.venue === BotVenue.multi && m === hedgeOndoMarketOf(b.config) ? b.ondoAccountId : (b.sodexAccountId ?? b.ondoAccountId)) ?? ""}:${m}`;
    const holders = new Map<string, number>();
    for (const b of rows)
      for (const m of this.#perpMarketsOf(b.strategy, b.market, b.engine, b.config)) {
        const key = holderKey(b, m);
        holders.set(key, (holders.get(key) ?? 0) + 1);
      }
    // Lệnh `news_signal` đang mở (#419 engine A) cũng giữ vị thế trên market đó: market có thêm lệnh news thì không còn
    // biết vị thế nào là của bot nào, không so cho bot khác (không cảnh báo / sửa sổ cái nhầm). Đọc cả khi bot news đã dừng
    // (Stop-Keep giữ lệnh mở).
    {
      const open = await this.#d.db
        .select({ accountId: newsSignalTrades.sodexAccountId, market: newsSignalTrades.market })
        .from(newsSignalTrades)
        .where(
          and(
            inArray(newsSignalTrades.sodexAccountId, due),
            inArray(newsSignalTrades.status, ["open", "closing"]),
          ),
        );
      for (const t of open) {
        const key = `${t.accountId}:${t.market}`;
        holders.set(key, (holders.get(key) ?? 0) + 1);
      }
    }
    for (const b of rows) {
      const shared = Object.keys(b.mismatch ?? {}).filter(
        (m) => (holders.get(holderKey(b, m)) ?? 0) > 1,
      );
      if (shared.length > 0) await this.#dropMismatch(b.id, shared);
    }
    const stateOf = new Map(rows.map((b) => [b.id, b.state]));
    await this.#perAccount(
      "checkPositions",
      due,
      (id) => id,
      async (accountId) => {
        const pairs = runners
          .filter((r) => r.account.id === accountId)
          .flatMap((r) =>
            // Bot `news_signal` (#419 B2, DEC-306): market của lệnh news đang mở trong state; `holders` đếm lệnh news từ DB
            // một lần cho mỗi account × market, nên market chỉ có bot news này thì được so với `ledgers[m]`.
            (r.strategy === Strategy.newsSignal
              ? newsOpenMarkets(r.state)
              : this.#perpMarketsOf(r.strategy, r.market, "perps", r.config)
            ).flatMap((m) => {
              if (holders.get(`${accountFor(r, m).id}:${m}`) === 1 && stateOf.has(r.botId))
                return [{ r, m }];
              this.#positionWatch.delete(`${r.botId}:${m}`);
              return [];
            }),
          );
        // Bot `multi` (DEC-439): đọc vị thế qua cổng của chính nó (cả hai sàn trong một map; một sàn lỗi thì bỏ lượt), không
        // dùng chung lần đọc account SoDEX với bot khác (thiếu leg Ondo → lệch giả).
        const shared = pairs.filter((x) => x.r.legAccounts === undefined);
        const multis = [
          ...new Set(pairs.filter((x) => x.r.legAccounts !== undefined).map((x) => x.r)),
        ];
        await this.#checkPositionPairs(accountId, shared, stateOf, now);
        for (const r of multis)
          await this.#checkPositionPairs(
            accountId,
            pairs.filter((x) => x.r === r),
            stateOf,
            now,
          );
      },
    );
  }

  /** Một lần đọc vị thế (cổng của runner đầu tiên) rồi so / đưa `positionSync` cho từng cặp bot × market. */
  async #checkPositionPairs(
    accountId: string,
    pairs: readonly { r: Runner; m: string }[],
    stateOf: ReadonlyMap<string, BotState>,
    now: number,
  ): Promise<void> {
    const first = pairs[0];
    if (first === undefined) return;
    let positions: Map<string, { size: string; entryPrice: string }>;
    // #497: lúc bắt đầu đọc; Market Making chỉ lấy số SoDEX làm chuẩn khi số này vừa đọc và không có fill xen giữa.
    const readAt = this.#d.now();
    try {
      positions = await first.r.gateway.readPositions(first.r.account);
    } catch (error) {
      this.#d.log.info(
        { err: error, accountId, venue: first.r.account.venue },
        "position check skipped: could not read the account positions",
      );
      return;
    }
    // Lần đọc này cũng là lần kiểm tra sửa sổ cái cho bot đang chờ (review #253 minor 3): không chỉ trông vào lần đọc
    // khẩn. Chỉ bot đang chạy / đang Resume (bot pause không bao giờ nhận fill, review #248 minor 2).
    for (const r of new Set(pairs.map((x) => x.r))) {
      const st = stateOf.get(r.botId);
      if (r.repairPending === null) continue;
      if (st !== BotState.running && st !== BotState.resuming) continue;
      try {
        await this.#repairWithPositions(r, positions, now);
      } catch (error) {
        if (error instanceof FencedError) throw error;
        this.#d.log.warn({ err: error, botId: r.botId }, "repair from position check failed");
      }
    }
    for (const { r, m } of pairs) {
      const p = positions.get(m);
      try {
        // Hedge (#712) tự so hai leg với vị thế thật (pause HEDGE_LEGS_MISMATCH), không sửa sổ cái theo SoDEX.
        if (
          r.strategy === Strategy.volumeMaker ||
          r.strategy === Strategy.hedge ||
          r.strategy === Strategy.poolMaker
        )
          await this.#feed(r, {
            type: "positionSync",
            // #497: lúc đưa cho chiến lược (không phải lúc bắt đầu lượt kiểm tra), kèm lúc đọc và lần đọc lịch sử khớp
            // gần nhất đã xong.
            at: this.#d.now(),
            readAt,
            historyAt: this.#makerHistoryAt.get(`${accountId}:${m}`) ?? null,
            market: m,
            size: p?.size ?? "0",
            entryPrice: p?.entryPrice ?? "0",
          });
        else
          await this.#comparePosition(r, m, p?.size ?? "0", stateOf.get(r.botId), now, {
            // Chỉ khi lần áp version gần đây bỏ một sổ cái còn vị thế (`initialState`, DEC-38; N2). Volume Farm chỉ áp
            // khi phẳng (DEC-304), version đang chờ chưa đổi sổ cái: lệch lúc đó đi theo bậc 1 / 2 (có đọc trade).
            versionChange:
              r.resetDroppedPosition &&
              r.appliedAt !== null &&
              now - r.appliedAt < POSITION_VERSION_WINDOW_MS,
          });
      } catch (error) {
        if (error instanceof FencedError) throw error;
        this.#d.log.warn({ err: error, botId: r.botId, market: m }, "position check failed");
      }
    }
  }

  /** Bỏ cảnh báo của các market này (không ghi Decisions): bot không còn là bot duy nhất trên market, hoặc đã dừng. */
  async #dropMismatch(botId: string, markets: readonly string[]): Promise<void> {
    const r = this.#runners.get(botId);
    const write = async (tx: Db) => {
      const [b] = await tx
        .select({ mismatch: bots.positionMismatch })
        .from(bots)
        .where(eq(bots.id, botId))
        .for("update");
      const left = Object.fromEntries(
        Object.entries(b?.mismatch ?? {}).filter(([m]) => !markets.includes(m)),
      );
      await tx
        .update(bots)
        .set({ positionMismatch: Object.keys(left).length === 0 ? null : left })
        .where(eq(bots.id, botId));
    };
    if (r === undefined) await this.#d.db.transaction(write);
    else {
      await this.#fenced(r, write);
      const next = new Map(r.positionMismatch);
      for (const m of markets) next.delete(m);
      r.positionMismatch = next;
      if (next.size === 0) r.mismatchWaitLogged = false;
    }
    for (const m of markets) this.#positionWatch.delete(`${botId}:${m}`);
    this.#d.log.info(
      { botId, markets },
      "position mismatch dropped: another bot of the account trades this market",
    );
  }

  /**
   * So vị thế thật với sổ cái của bot trên một market, theo ba bậc (người dùng duyệt 2026-11-17; không pause, không bao
   * giờ tự đóng vị thế). "Cùng độ lệch" = hiệu số thật − sổ cái không đổi (fill đã ghi đổi cả hai số như nhau; fill
   * đang bay làm hiệu số đổi).
   * - bậc 0: lần đầu thấy lệch → chỉ ghi nhớ;
   * - bậc 1: cùng hiệu số qua các lần kiểm tra liên tiếp kéo dài POSITION_CONFIRM_MS, không có lệnh nào của bot đang bay
   *   → đọc lịch sử khớp của account × market một lần (lưới an toàn fill, DEC-303). Bot vừa áp version mới bằng
   *   `initialState` (sổ cái bắt đầu lại trong khi vị thế cũ còn trên SoDEX): không đọc trade, ghi ngay cảnh báo nguyên
   *   nhân "version" (một dòng Decisions riêng);
   * - bậc 2: lần kiểm tra sau đó vẫn cùng hiệu số → `bots.position_mismatch` + một dòng Decisions; bước chiến lược theo thị
   *   trường làm tăng |vị thế thật| bị bỏ cả bước (#feed), lãi / lỗ hiện "Not available" (api).
   * Đã cảnh báo thì khớp POSITION_CLEAR_CHECKS lần liên tiếp mới bỏ (một dòng Decisions).
   */
  async #comparePosition(
    r: Runner,
    market: string,
    real: string,
    botState: BotState | undefined,
    now: number,
    opts: { versionChange: boolean },
  ): Promise<void> {
    const alerted = r.positionMismatch.get(market);
    // Volume Farm đang pause (runner còn) mà còn cảnh báo lệch: chỉ theo dõi và bỏ cảnh báo khi khớp lại, không leo bậc
    // mới. KHÔNG nhận fill khi pause: nhận fill đặt stop trên SoDEX, mà bot pause không bao giờ đặt lệnh (review #248
    // minor 2); việc sửa diễn ra lúc Resume (#repairOnLoad, trước bước chiến lược đầu tiên) hoặc khi bot chạy.
    const pausedRepair =
      botState === BotState.paused && r.strategy === Strategy.volumeFarm && alerted !== undefined;
    // Chỉ bot đang chạy ổn định: lúc starting / pausing / resuming / stopping sổ cái đang đổi.
    if (botState !== BotState.running && !pausedRepair) return;
    const ledger = positionOf(r.state, market, "perps");
    const step = r.ctx.rules[market]?.stepSize;
    if (ledger === null || step === undefined) return;
    const key = `${r.botId}:${market}`;
    const w = this.#positionWatch.get(key);
    const delta = dec(real).sub(ledger);
    const half = dec(step).div(2);
    const fields = { botId: r.botId, market, real, ledger };
    if (delta.abs().lte(half)) this.#adoptTried.delete(key);
    if (delta.abs().lte(half)) {
      if (alerted === undefined) {
        if (w?.backfilledAt != null)
          this.#d.log.info(fields, "position matches the ledger after reading SoDEX trades");
        this.#positionWatch.delete(key);
        return;
      }
      const matches = (w?.matches ?? 0) + 1;
      if (matches < POSITION_CLEAR_CHECKS) {
        this.#positionWatch.set(key, {
          delta: delta.toString(),
          firstSeen: w?.firstSeen ?? now,
          backfilledAt: w?.backfilledAt ?? null,
          matches,
        });
        return;
      }
      this.#positionWatch.delete(key);
      await this.#clearMismatch(r, market, real, now);
      return;
    }
    if (alerted !== undefined) {
      // Vẫn lệch: chặn theo lần đọc mới nhất (vị thế thật và sổ cái lúc đọc, M2); không ghi thêm Decisions.
      r.positionMismatch.set(market, { ...alerted, real, ledger });
      // Độ lệch do fill của chính lệnh bot mà chiến lược đã bỏ qua (kể cả cờ còn từ trước khi nạp lại): nhận vào sổ cái;
      // lần kiểm tra sau khớp và cờ được bỏ như thường (DEC-317).
      const since = Date.parse(alerted.since);
      if (
        !pausedRepair &&
        (await this.#adoptOwnFills(r, market, delta, half, now, Number.isNaN(since) ? now : since))
      )
        return;
      this.#positionWatch.set(key, {
        delta: delta.toString(),
        firstSeen: w?.firstSeen ?? now,
        backfilledAt: w?.backfilledAt ?? null,
        matches: 0,
      });
      return;
    }
    if (w === undefined || dec(w.delta).sub(delta).abs().gt(half)) {
      this.#positionWatch.set(key, {
        delta: delta.toString(),
        firstSeen: now,
        backfilledAt: null,
        matches: 0,
      });
      this.#d.log.info(fields, "position differs from the bot's ledger; checking again");
      return;
    }
    if (w.backfilledAt === null && now - w.firstSeen < POSITION_CONFIRM_MS) return;
    // Lệnh còn bay (kết quả chưa rõ, hoặc vừa gửi: tin khớp có thể đang tới): chờ lần kiểm tra sau.
    if (await this.#positionInFlight(r, market, now)) {
      this.#d.log.info(fields, "position check waits: an order of this bot is in flight");
      return;
    }
    // Sổ cái bắt đầu lại sau khi áp version mới trong lúc vị thế còn mở: đọc trade không giúp được gì.
    if (opts.versionChange && !dec(real).isZero()) {
      await this.#raiseMismatch(r, market, real, ledger, now, "version");
      return;
    }
    if (w.backfilledAt === null) {
      w.backfilledAt = now;
      this.#d.log.warn(fields, "position still differs from the ledger; reading SoDEX trades");
      await this.#positionBackfill(r, market, now);
      return;
    }
    // Lưới an toàn fill không thấy gì thiếu trong DB (fill đã ghi, chiến lược bỏ qua vì đã quên lệnh, #239): nhận fill
    // của chính lệnh bot vào sổ cái thay vì cảnh báo.
    if (await this.#adoptOwnFills(r, market, delta, half, now, w.firstSeen)) return;
    await this.#raiseMismatch(r, market, real, ledger, now, "trades");
  }

  /**
   * Volume Farm (người dùng duyệt 2026-11-18, DEC-317): độ lệch thật − sổ cái được giải thích ĐỦ bởi fill
   * đã ghi trong `fills` của MỘT lệnh mang clOrdID của chính bot mà state chiến lược không còn nhớ (khớp sau khi chiến lược
   * thôi theo dõi; trước bản sửa chiến lược bỏ qua fill đó) → đưa lại fill đó cho chiến lược (kèm chiều lệnh), chiến lược
   * nhận vào vị thế và quản lý thoát. Chỉ khi đúng một lệnh vào đã kết thúc khớp độ lệch trong nửa bước khối lượng và có
   * dấu hiệu bị bỏ qua (fill cuối tới sau một lệnh vào mới hơn của bot, trong ADOPT_WINDOW_MS trước lúc lệch); không đoán khi
   * có nhiều cách giải thích. Lệnh không mang clOrdID của bot (giao dịch tay) không bao giờ được nhận, vẫn chỉ cảnh báo như
   * DEC-306. Mỗi độ lệch chỉ thử một lần (sau khi không còn lệnh bay). `true` khi đã đưa fill.
   */
  async #adoptOwnFills(
    r: Runner,
    market: string,
    delta: Decimal,
    half: Decimal,
    now: number,
    /** Lúc độ lệch xuất hiện (`since` của cảnh báo, hoặc lần đầu thấy): fill phải nằm ngay trước mốc này. */
    anchor: number,
  ): Promise<boolean> {
    if (r.strategy !== Strategy.volumeFarm || r.paper) return false;
    const key = `${r.botId}:${market}`;
    if (this.#adoptTried.get(key) === delta.toString()) return false;
    // Lệnh còn bay (kết quả chưa rõ / vừa gửi): fill của chính lệnh đó có thể đang tới, không nhận lúc này (review m1).
    if (await this.#positionInFlight(r, market, now)) return false;
    this.#adoptTried.set(key, delta.toString());
    const tracked = (r.state as { orders?: Record<string, unknown> }).orders ?? {};
    // Chỉ lệnh vào đã kết thúc (review B1, m1): lệnh thoát / stop luôn được theo dõi tới khi kết thúc nên không bao giờ
    // bị bỏ qua; lệnh vào bị bỏ qua của #239 là lệnh hết 10 s.
    const rows = await this.#d.db
      .select({
        id: orders.id,
        clOrdId: orders.clOrdId,
        side: orders.side,
        size: orders.size,
        filledSize: orders.filledSize,
        avgPrice: orders.avgPrice,
        submittedAt: orders.submittedAt,
      })
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          eq(orders.market, market),
          inArray(orders.status, ["filled", "cancelled"]),
          sql`${orders.tag} ~ '^vf:[0-9]+:in:[0-9]+$'`,
          gt(orders.submittedAt, new Date(anchor - ADOPT_LOOKBACK_MS)),
          sql`${orders.filledSize} > 0`,
        ),
      );
    const sized = rows.filter((o) => {
      if (o.clOrdId in tracked || o.avgPrice === null) return false;
      const signed = o.side === "buy" ? dec(o.filledSize) : dec(o.filledSize).neg();
      return signed.sub(delta).abs().lte(half);
    });
    // Dấu hiệu "chiến lược đã bỏ qua" (#239): fill cuối của lệnh tới SAU khi bot đã gửi một lệnh vào mới hơn (bot đã đi
    // tiếp, coi lệnh đó đã xong), và nằm trong ADOPT_WINDOW_MS ngay trước lúc độ lệch xuất hiện. Lệnh vào được ghi bình
    // thường khớp trước lệnh vào kế tiếp; giao dịch tay trùng khối lượng một lệnh cũ không có dấu hiệu này (review B1).
    const matches: (typeof sized)[number][] = [];
    for (const o of sized) {
      const [last] =
        r.account.venue === Venue.ondo
          ? await this.#d.db
              .select({ at: sql<Date | null>`max(${ondoFills.filledAt})` })
              .from(ondoFills)
              .where(eq(ondoFills.orderId, o.id))
          : await this.#d.db
              .select({ at: sql<Date | null>`max(${fills.filledAt})` })
              .from(fills)
              .where(eq(fills.orderId, o.id));
      const lastAt = last?.at == null ? null : new Date(last.at).getTime();
      if (lastAt === null || lastAt > anchor || lastAt < anchor - ADOPT_WINDOW_MS) continue;
      const [later] = await this.#d.db
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(
            eq(orders.botId, r.botId),
            sql`${orders.tag} ~ '^vf:[0-9]+:in:[0-9]+$'`,
            gt(orders.submittedAt, o.submittedAt ?? new Date(0)),
            lt(orders.submittedAt, new Date(lastAt)),
          ),
        )
        .limit(1);
      if (later !== undefined) matches.push(o);
    }
    const [o] = matches;
    if (o === undefined || matches.length > 1 || o.avgPrice === null) {
      if (matches.length > 1)
        this.#d.log.warn(
          { botId: r.botId, market, delta: delta.toString(), candidates: matches.length },
          "position mismatch matches several own orders; not adopting",
        );
      return false;
    }
    const avgPrice = o.avgPrice;
    const before = positionOf(r.state, market, "perps");
    // Trong hàng đợi của lệnh, trên dòng đọc lại: fill khác của chính lệnh này không chạy chồng (review m1).
    await this.#inOrderQueue(r.account.id, o.clOrdId, async () => {
      const [cur] = await this.#d.db.select().from(orders).where(eq(orders.id, o.id)).limit(1);
      if (cur === undefined || !["filled", "cancelled"].includes(cur.status)) return;
      if (cur.filledSize !== o.filledSize) return;
      const [fee] =
        r.account.venue === Venue.ondo
          ? await this.#d.db
              .select({ total: sql<string>`coalesce(sum(${ondoFills.fee}), 0)::text` })
              .from(ondoFills)
              .where(eq(ondoFills.orderId, o.id))
          : await this.#d.db
              .select({ total: sql<string>`coalesce(sum(${fills.fee}), 0)::text` })
              .from(fills)
              .where(eq(fills.orderId, o.id));
      this.#d.log.warn(
        { botId: r.botId, market, clOrdID: o.clOrdId, quantity: o.filledSize },
        "position mismatch is a fill of the bot's own order the strategy had dropped; adopting it",
      );
      await this.#feed(r, {
        type: "fill",
        at: now,
        clOrdID: o.clOrdId,
        price: avgPrice,
        quantity: o.filledSize,
        fee: fee?.total ?? "0",
        side: o.side,
        reduceOnly: false,
        size: o.size,
        tag: cur.tag,
      });
      // Báo team (info, DEC-313) để kiểm lại fill nào đã được ghi vào sổ cái.
      await this.#fenced(r, (tx) =>
        tx.insert(outbox).values(
          teamIncidentRow({
            kind: "ledger_repaired",
            botId: r.botId,
            market,
            detail: `${o.clOrdId} · ${o.side} ${dec(o.filledSize).toString()} @ ${avgPrice} booked from its own dropped fill`,
          }),
        ),
      );
    });
    const after = positionOf(r.state, market, "perps");
    // Chặn theo vị thế thật hiệu dụng cho tới lần kiểm tra sau: sổ cái lúc đọc đổi đúng phần vừa nhận.
    const mm = r.positionMismatch.get(market);
    if (mm !== undefined && after !== null && after !== before)
      r.positionMismatch.set(market, { ...mm, ledger: after });
    return after !== before;
  }

  /**
   * Nạp lại runner Volume Farm đang bị cảnh báo lệch (DEC-317): đọc vị thế thật một lần và thử nhận fill
   * bị bỏ qua của chính bot cho từng market đang cảnh báo (cùng điều kiện với #adoptOwnFills). Đọc lỗi thì bỏ qua: kiểm
   * tra 30 s sau làm lại, và bước làm tăng vị thế vẫn bị giữ trong lúc lệch.
   */
  async #repairOnLoad(r: Runner): Promise<void> {
    const now = this.#d.now();
    // Đọc mức thường (không bị phần dự trữ 30% của DEC-310 bỏ), tính vào URGENT_LOOKUP_BUDGET; hết ngân sách thì chờ lần
    // sau (review #253 must fix 1).
    if (this.#urgentUsed(now) + ACCOUNT_READ_WEIGHT > URGENT_LOOKUP_BUDGET.weight) {
      this.#repairLater(r, now, null);
      await this.#repairWaiting(r, new Error("urgent read budget used up"));
      return;
    }
    this.#urgentLog.push({ at: now, weight: ACCOUNT_READ_WEIGHT });
    let positions: Map<string, { size: string; entryPrice: string }>;
    try {
      positions = await r.gateway.readPositions(r.account, { urgent: true });
    } catch (error) {
      if (error instanceof FencedError) throw error;
      // Không ngủ trong vòng đồng bộ: hẹn lần sau theo nấc chờ hoặc `retryAfterMs` của SoDEX, lấy cái dài hơn.
      this.#repairLater(r, now, retryAfterOf(error));
      await this.#repairWaiting(r, error);
      return;
    }
    await this.#repairWithPositions(r, positions, now);
  }

  /** Hẹn lần đọc kế tiếp: max(nấc REPAIR_BACKOFF_MS, `retryAfterMs`). */
  #repairLater(r: Runner, now: number, retryAfterMs: number | null): void {
    const p = r.repairPending ?? { since: now, logged: false, nextAt: now, attempts: 0 };
    const step = REPAIR_BACKOFF_MS[Math.min(p.attempts, REPAIR_BACKOFF_MS.length - 1)] ?? 30_000;
    r.repairPending = {
      ...p,
      attempts: p.attempts + 1,
      nextAt: now + Math.max(step, retryAfterMs ?? 0),
    };
  }

  /**
   * Đã đọc được vị thế thật (lần kiểm tra sửa sổ cái, hoặc lần kiểm tra vị thế 30 s, review #253 minor 3): kiểm tra xong.
   * Mọi market đang cảnh báo nhận vị thế thật mới (kể cả khi đã khớp, để `real` cũ trong DB không chặn lệnh thoát, minor 1),
   * market còn lệch thì thử nhận fill bị bỏ qua của chính bot. Đã báo chờ (5 phút) thì ghi "Position checked on SoDEX";
   * Needs attention giữ nguyên (người dùng tự bỏ, như cờ chờ xác nhận huỷ; PM chốt #253). `repairPending` chỉ được bỏ
   * SAU khi mọi việc ghi DB ở đây xong (review #253): lỗi giữa chừng thì bot vẫn chờ và lần sau làm lại.
   */
  async #repairWithPositions(
    r: Runner,
    positions: ReadonlyMap<string, { size: string; entryPrice: string }>,
    now: number,
  ): Promise<void> {
    const waited = r.repairPending;
    if (waited?.logged === true)
      await this.#event(r, "reconcile", REPAIR_DONE_DECISION, REPAIR_DONE_WHY, now);
    for (const [market, mm] of r.positionMismatch) {
      const ledger = positionOf(r.state, market, "perps");
      const step = r.ctx.rules[market]?.stepSize;
      if (ledger === null || step === undefined) continue;
      const real = positions.get(market)?.size ?? "0";
      r.positionMismatch.set(market, { ...mm, real, ledger });
      const delta = dec(real).sub(ledger);
      const half = dec(step).div(2);
      if (delta.abs().lte(half)) continue;
      const since = Date.parse(mm.since);
      try {
        await this.#adoptOwnFills(r, market, delta, half, now, Number.isNaN(since) ? now : since);
      } catch (error) {
        if (error instanceof FencedError) throw error;
        this.#d.log.warn({ err: error, botId: r.botId, market }, "repair on load failed");
      }
    }
    r.repairPending = null;
    r.resumeRepaired = true;
  }

  /** Lệnh reduce-only ở market đang lệch mà vị thế thật đọc gần nhất bằng 0 (không có gì để giảm). */
  #reduceOnZeroReal(r: Runner, a: StrategyAction): boolean {
    if (a.type !== "place" || !a.order.reduceOnly || a.order.engine !== "perps") return false;
    const mm = r.positionMismatch.get(a.order.market);
    return mm !== undefined && dec(mm.real).isZero();
  }

  /**
   * Lần kiểm tra sửa sổ cái chưa đọc được vị thế (v2.12.1): bot tiếp tục chờ (không Running, không bước theo thị trường) và
   * thử lại ở vòng đồng bộ sau. Quá REPAIR_WAIT_MS thì ghi một dòng Decisions + Needs attention, không im lặng.
   */
  async #repairWaiting(r: Runner, error: unknown): Promise<void> {
    const now = this.#d.now();
    const p = r.repairPending;
    if (p === null) return;
    this.#d.log.info(
      { err: error, botId: r.botId, waitingMs: now - p.since, nextInMs: p.nextAt - now },
      "repair on load waits: position not read; the bot does not trade until it is",
    );
    if (p.logged || now - p.since < REPAIR_WAIT_MS) return;
    p.logged = true;
    await this.#event(r, "reconcile", REPAIR_WAIT_DECISION, REPAIR_WAIT_WHY, now, async (tx) => {
      await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, r.botId));
      // Bot tiền thật không giao dịch vì không đọc được vị thế: báo team (warning, DEC-313).
      await tx.insert(outbox).values(
        teamIncidentRow({
          kind: "repair_waiting",
          botId: r.botId,
          market: r.market,
          detail: `position not read for ${String(Math.round((now - p.since) / 60_000))} min · ${error instanceof Error ? error.message : "read failed"}`,
        }),
      );
    });
  }

  /** Lệnh của bot trên market còn `unknown`, hoặc gửi chưa quá BACKFILL_TRADE_GRACE_MS. */
  async #positionInFlight(r: Runner, market: string, now: number): Promise<boolean> {
    const [row] = await this.#d.db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          eq(orders.market, market),
          or(
            eq(orders.status, "unknown"),
            gt(orders.submittedAt, new Date(now - BACKFILL_TRADE_GRACE_MS)),
          ),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /** Bậc 1: đọc lịch sử khớp của account × market một lần cho các lệnh gần nhất chưa khớp đủ của bot (DEC-303). */
  async #positionBackfill(r: Runner, market: string, now: number): Promise<void> {
    const list = await this.#d.db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.botId, r.botId),
          eq(orders.market, market),
          ne(orders.status, "rejected"),
          ne(orders.status, "not_placed"),
          sql`${orders.filledSize} < ${orders.size}`,
        ),
      )
      .orderBy(desc(orders.submittedAt))
      .limit(POSITION_BACKFILL_ORDERS);
    if (list.length === 0) return;
    await this.#backfillGroup(r.account, market, "perps", list, new Map([[r.botId, r]]), now);
  }

  /**
   * Ghi cảnh báo một lần (bền qua khởi động lại). Không đụng `needs_attention`: lệch vị thế là cờ riêng
   * (`position_mismatch`), api gộp hai cờ khi hiện Needs attention, nên các lý do khác không bị tắt nhầm.
   */
  async #raiseMismatch(
    r: Runner,
    market: string,
    real: string,
    ledger: string,
    now: number,
    cause: MismatchCause,
  ): Promise<void> {
    const next = new Map(r.positionMismatch).set(market, {
      real,
      ledger,
      since: new Date(now).toISOString(),
      cause,
    });
    await this.#fenced(r, async (tx) => {
      await tx
        .update(bots)
        .set({ positionMismatch: Object.fromEntries(next) })
        .where(eq(bots.id, r.botId));
      await tx.insert(botEvents).values({
        botId: r.botId,
        type: "reconcile",
        decision: cause === "version" ? POSITION_UNTRACKED_DECISION : POSITION_MISMATCH_DECISION,
        why:
          cause === "version"
            ? positionUntrackedWhy(market, real, exchangeName(r.account))
            : positionMismatchWhy(market, real, ledger, exchangeName(r.account)),
        occurredAt: new Date(now),
      });
      if (!r.paper)
        await tx.insert(outbox).values(
          teamIncidentRow({
            kind: "position_mismatch",
            botId: r.botId,
            market,
            detail: `real ${real} vs ledger ${ledger} · cause ${cause}`,
          }),
        );
    });
    r.positionMismatch = next;
    this.#d.log.warn(
      { botId: r.botId, market, real, ledger, cause },
      "position on SoDEX does not match the bot's ledger; steps that add to it are held",
    );
  }

  /** Vị thế khớp lại: bỏ cảnh báo của market (một dòng Decisions). */
  async #clearMismatch(r: Runner, market: string, real: string, now: number): Promise<void> {
    const next = new Map(r.positionMismatch);
    next.delete(market);
    await this.#fenced(r, async (tx) => {
      await tx
        .update(bots)
        .set({ positionMismatch: next.size === 0 ? null : Object.fromEntries(next) })
        .where(eq(bots.id, r.botId));
      await tx.insert(botEvents).values({
        botId: r.botId,
        type: "reconcile",
        decision: POSITION_MATCH_DECISION,
        why: positionMatchWhy(market, real, exchangeName(r.account)),
        occurredAt: new Date(now),
      });
      if (!r.paper)
        await tx.insert(outbox).values(
          teamIncidentRow({
            kind: "position_matched",
            botId: r.botId,
            market,
            detail: `real ${real} matches the ledger`,
          }),
        );
    });
    r.positionMismatch = next;
    if (next.size === 0) {
      r.mismatchWaitLogged = false;
      r.zeroRealSkipLogged = false;
    }
    this.#d.log.info({ botId: r.botId, market, real }, "position matches the ledger again");
  }

  /**
   * Bước chiến lược có lệnh làm tăng |vị thế thật| ở market đang lệch (`opensPosition` với vị thế thật hiệu dụng, cộng
   * lệnh giảm đang chờ trên sổ và lệnh trước nó trong bước). Bước có pause / stop không bao giờ bị giữ.
   */
  #opensBeyondReal(
    r: Runner,
    actions: readonly StrategyAction[],
    pending: ReadonlyMap<string, Decimal>,
  ): boolean {
    if (actions.some((a) => a.type === "pause" || a.type === "stop")) return false;
    const reducing = new Map(pending);
    for (const a of actions) {
      if (a.type !== "place") continue;
      const o = a.order;
      const key = `${o.market}:${o.side}`;
      const before = (reducing.get(key) ?? dec("0")).toString();
      const mm = o.engine === "perps" ? r.positionMismatch.get(o.market) : undefined;
      if (mm !== undefined) {
        const ledgerNow = positionOf(r.state, o.market, "perps");
        const real = effectiveReal(mm.real, mm.ledger, ledgerNow);
        if (opensPosition(o, real, before)) return true;
      }
      reducing.set(key, dec(before).add(o.quantity));
    }
    return false;
  }

  async #settleOrder(
    shard: number,
    epoch: number,
    account: VenueAccountRef,
    o: typeof orders.$inferSelect,
    reported: Extract<LookupResult, { filledQty: string }>,
    now: number,
    /** Bot đã gửi huỷ lệnh này: SoDEX huỷ đúng như vậy thì không ghi Decisions. */
    cancelRequested = false,
    /** Trade của lệnh đã đọc từ SoDEX (không đọc lại). */
    known: OrderTrade[] | null = null,
    /** Lần tra nằm trong ngân sách khẩn: đọc trade cùng client / ngân sách (DEC-317). */
    urgent = false,
  ): Promise<void> {
    let found = reported;
    let trades = known;
    const readTrades = () => this.#orderTrades(account, o, 0, urgent);
    // IOC SoDEX báo CANCELED mà chưa khớp gì: hỏi trade trước khi tin, lịch sử lệnh REST có thể trễ hơn lịch sử khớp.
    if (
      found.status === "cancelled" &&
      !dec(found.filledQty).gt(0) &&
      o.timeInForce === "IOC" &&
      !isNativeStop(o)
    ) {
      trades ??= await readTrades();
      const confirmed = foundFromTrades(o, trades, found.orderId);
      if (confirmed !== null) {
        this.#d.log.info(
          { botId: o.botId, clOrdID: o.clOrdId, filled: confirmed.found.filledQty },
          "SoDEX reported the IOC cancelled with no fill, but its trades exist; recording the fill",
        );
        found = confirmed.found;
      }
    }
    const delta = sub(found.filledQty, o.filledSize);
    let fee = dec("0");
    if (delta.gt(0)) {
      trades ??= await readTrades();
      for (const t of trades) await this.onTrade(account.id, { ...t, clOrdID: o.clOrdId });
      // Chỉ phí của phần chưa ghi: phần stream đã ghi đã mang phí của nó.
      fee = feeBeyond(trades, o.filledSize);
    }
    const avg = found.avgPrice ?? o.avgPrice;
    const r = this.#runners.get(o.botId);
    if (r !== undefined && delta.gt(0) && avg !== null) {
      await (trades === null
        ? this.onFill(account.id, o.clOrdId, found.filledQty, avg, fee.toString(), now)
        : this.#fillFromTrades(account.id, o.clOrdId, trades, found.filledQty, avg, now));
    }
    await this.#fenced({ shard, epoch }, async (tx) => {
      // Đọc lại trong transaction (khoá dòng): fill có thể vừa được ghi bởi user stream / lưới an toàn, sổ cái đã lưu chỉ
      // cộng phần chưa ghi, và `filledSize` không bao giờ lùi về số cũ hơn của REST.
      const [cur] = await tx
        .select({ filledSize: orders.filledSize })
        .from(orders)
        .where(eq(orders.id, o.id))
        .for("update");
      const curFilled = cur?.filledSize ?? o.filledSize;
      const ledgerDelta = sub(found.filledQty, curFilled);
      await tx
        .update(orders)
        .set({
          status: found.status,
          filledSize: ledgerDelta.lt(0) ? (cur?.filledSize ?? found.filledQty) : found.filledQty,
          avgPrice: avg,
          reconciledAt: new Date(now),
        })
        .where(eq(orders.id, o.id));
      // Huỷ đúng như dự kiến thì không ghi Decisions, nếu không mỗi lượt Volume Farm thêm một dòng. Stop loss gốc
      // SoDEX tự huỷ khi vị thế đóng (DEC-119) cũng là bình thường.
      const stopGone = o.type === "market" && found.status === "cancelled" && !delta.gt(0);
      const asked = cancelRequested && found.status === "cancelled" && !delta.gt(0);
      if (!stopGone && !asked && (delta.gt(0) || o.status !== "cancelled")) {
        await tx.insert(botEvents).values({
          botId: o.botId,
          type: "reconcile",
          decision: `Order ${found.status}`,
          why: `${o.clOrdId}: confirmed from ${exchangeName(account)} (${found.filledQty} filled).`,
          occurredAt: new Date(now),
        });
      }
      // Lệnh đóng của Stop (market IOC) kết thúc mà chưa khớp đủ (DEC-435 S4): vị thế còn lại không còn ai đóng. Bật Needs
      // attention, ghi Decisions và báo team (không tự gửi lại: bot đã / sắp `stopped`).
      const finalFilled = ledgerDelta.lt(0) ? curFilled : found.filledQty;
      if (
        isStopClose(o.tag) &&
        account.venue === Venue.sodex &&
        account.paper !== true &&
        (found.status === "filled" || found.status === "cancelled") &&
        dec(finalFilled).lt(o.size)
      ) {
        const ex = exchangeName(account);
        await tx.update(bots).set({ needsAttention: true }).where(eq(bots.id, o.botId));
        await tx.insert(botEvents).values({
          botId: o.botId,
          type: "error",
          decision: "Close order only partly filled",
          why: `The close order filled ${finalFilled} of ${o.size} ${o.market} on ${ex}. The rest of the position may still be open — check it on ${ex}.`,
          occurredAt: new Date(now),
        });
        await tx.insert(outbox).values(
          teamIncidentRow({
            kind: "close_failed",
            botId: o.botId,
            market: o.market,
            detail: `stop close filled ${finalFilled}/${o.size}`,
          }),
        );
      }
      if (r !== undefined || !ledgerDelta.gt(0) || avg === null) return;
      // Bot đã dừng: không còn chiến lược để nhận fill, ghi thẳng vào sổ cái để PnL đúng.
      await this.#applyToSavedLedger(
        tx,
        o,
        avg,
        ledgerDelta,
        trades === null ? fee : feeBeyond(trades, curFilled),
        now,
      );
    });
    // Lệnh đã kết thúc trên SoDEX: báo chiến lược một lần (sau fill ở trên, cùng hàng đợi của lệnh).
    if (
      r !== undefined &&
      (found.status === "filled" || found.status === "cancelled" || found.status === "rejected")
    )
      await this.onOrderClosed(account.id, o.clOrdId, found.status, now);
  }

  /** Approval phí khác 50 → pause mọi bot của account (quy tắc 1.5), xử lý ở engine. */
  async #checkFees(shard: number, accounts: readonly AccountRef[]): Promise<void> {
    const now = this.#d.now();
    // Chỉ account có bot tiền thật đang chạy trên worker này: bot paper không bao giờ chạm SoDEX (DEC-105) và revoke phí
    // không pause bot paper (`pauseAccount`), nên đọc approval cho account chỉ có bot paper là thừa.
    const live = new Set<string>();
    for (const r of this.#runners.values())
      if (r.shard === shard && !r.paper) live.add(r.account.id);
    for (const account of accounts) {
      if (!live.has(account.id)) continue;
      if (now - (this.#lastFeeCheck.get(account.id) ?? 0) < this.#d.feeCheckMs) continue;
      this.#lastFeeCheck.set(account.id, now);
      // Một account đọc lỗi (SoDEX lỗi, account không còn) không được làm hỏng cả vòng của shard: các bot khác cùng
      // shard vẫn phải chạy. Không đọc được thì chưa pause, thử lại ở lần kiểm tra sau (DEC-113).
      const approved = await this.#d.gateway.builderApproved(account).catch((error: unknown) => {
        this.#d.log.warn({ err: error, accountId: account.id }, "builder fee check failed");
        return null;
      });
      if (approved !== false) continue;
      await this.pauseAccount(account.id, ReasonCode.builderFeeRevoked);
    }
  }

  /** Pause mọi bot đang chạy của account theo reason phạm vi account. Lệnh đang mở được giữ. */
  async pauseAccount(accountId: string, reason: Reason): Promise<number> {
    if (REASON_CODE_META[reason].scope !== "account")
      throw new RangeError("Not an account-scoped reason");
    let count = 0;
    // Lý do phạm vi account (builder fee, API key, giới hạn rủi ro của tiền thật) không áp cho bot paper (DEC-105).
    // Bot `multi` (DEC-439): lý do trên account của bất kỳ leg nào pause cả bot (builder fee SoDEX revoke, Q7; key hỏng của
    // một leg).
    for (const r of [...this.#runners.values()].filter(
      (x) => runnerAccounts(x).some((a) => a.id === accountId) && !x.paper,
    )) {
      // Bot `multi`: ghi key của sàn nào hỏng (H6f #731), để Settings › SoDEX không báo key SoDEX hỏng khi chỉ key Ondo hỏng.
      const venue = runnerAccounts(r).find((a) => a.id === accountId)?.venue;
      await this.#pauseBot(
        r,
        reason,
        undefined,
        reason === ReasonCode.apiKeyUnusable && r.legAccounts !== undefined && venue !== undefined
          ? { keyUnusable: { venue } }
          : undefined,
      );
      count += 1;
    }
    return count;
  }
}
