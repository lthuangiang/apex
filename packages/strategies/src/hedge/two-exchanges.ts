import { dec, ReasonCode, Venue, type Decimal, type HedgeConfig } from "@drift/shared";

import type { StrategyAction } from "../core/types";

import { hedgeRandom } from "./sides";

// S14.1 Hedge `two_exchanges` (DEC-439): phần thuần riêng của chế độ hai sàn. Một bot gắn một account SoDEX + một account
// Ondo, cùng tài sản; leg định danh theo SÀN (không theo market như `one_exchange`, vì hai leg cùng tài sản). Mỗi vòng
// Short ở sàn có giá giữa cao hơn; `maxGapPct` và giá cũ chỉ làm bot chờ; sàn không phản hồi thì pause `HEDGE_VENUE_DOWN`.
// Không I/O. Engine (H6c, #728) đưa giá, tín hiệu sức khoẻ của từng sàn vào và gọi các hàm này trong bước chiến lược.

/** Leg của bot `two_exchanges`, theo sàn. */
export type HedgeVenueLeg = typeof Venue.sodex | typeof Venue.ondo;

export const HEDGE_VENUE_LEGS: readonly HedgeVenueLeg[] = [Venue.sodex, Venue.ondo];

/** Tên sàn trong câu chữ (nhãn sàn đã duyệt, DEC-424). */
export const HEDGE_VENUE_NAME: Readonly<Record<HedgeVenueLeg, string>> = {
  sodex: "SoDEX",
  ondo: "Ondo Perps",
};

/**
 * Giá của sàn cũ hơn ngần này thì chưa vào phần mới (màn B "Prices updated in the last 5 s"; S14.1 mục 2). Bot vẫn
 * `running`, chỉ chờ.
 */
export const HEDGE_PRICE_FRESH_MS = 5_000;

/** Một sàn "không phản hồi" sau ngần này (DEC-439, Q4; màn E "didn't answer for 30 s"). */
export const HEDGE_VENUE_DOWN_MS = 30_000;

/** Market của từng leg (sàn) của bot `two_exchanges`; null khi config không phải `two_exchanges` hoặc thiếu market. */
export function hedgeVenueMarkets(
  c: Pick<HedgeConfig, "mode" | "marketA" | "marketOndo">,
): Record<HedgeVenueLeg, string> | null {
  if (c.mode !== "two_exchanges" || c.marketA === "" || !c.marketOndo) return null;
  return { sodex: c.marketA, ondo: c.marketOndo };
}

/** Giá giữa đọc được của một sàn và lúc đọc (ms). */
export interface HedgeVenueQuote {
  mid: string;
  at: number;
}

export type HedgeVenueQuotes = Partial<Record<HedgeVenueLeg, HedgeVenueQuote | undefined>>;

/** Lệch giá hai sàn theo % giá nhỏ hơn: |a − b| / min(a, b) × 100. null khi một giá ≤ 0. */
export function hedgePriceGapPct(a: string, b: string): Decimal | null {
  const x = dec(a);
  const y = dec(b);
  if (!x.gt(0) || !y.gt(0)) return null;
  return x
    .sub(y)
    .abs()
    .div(x.lt(y) ? x : y)
    .mul(100);
}

/** Chiều của một vòng `two_exchanges`. */
export interface HedgeVenueSides {
  short: HedgeVenueLeg;
  long: HedgeVenueLeg;
  /** `price_higher`: Short ở sàn giá cao hơn. `price_tie`: hai giá bằng nhau, tung đồng xu tất định theo bot + vòng. */
  why: "price_higher" | "price_tie";
  /** Lệch giá theo bp của giá nhỏ hơn (màn B "higher by 0.6 bp"). */
  gapBp: string;
}

/**
 * Chọn chiều theo giá (DEC-433): Short ở sàn có giá giữa cao hơn, Long ở sàn thấp hơn. Không có điều kiện chênh giá lớn hơn
 * phí. Hai giá bằng nhau thì tung đồng xu tất định (như hoà funding ở `one_exchange`). null khi thiếu / sai giá.
 */
export function chooseVenueSides(input: {
  sodexMid: string;
  ondoMid: string;
  botId: string;
  round: number;
}): HedgeVenueSides | null {
  const gap = hedgePriceGapPct(input.sodexMid, input.ondoMid);
  if (gap === null) return null;
  const gapBp = gap.mul(100).toDecimalPlaces(1).toFixed();
  const s = dec(input.sodexMid);
  const o = dec(input.ondoMid);
  if (s.eq(o)) {
    const short: HedgeVenueLeg =
      hedgeRandom(input.botId, input.round, "venue-sides") < 0.5 ? Venue.sodex : Venue.ondo;
    return { short, long: other(short), why: "price_tie", gapBp };
  }
  const short: HedgeVenueLeg = s.gt(o) ? Venue.sodex : Venue.ondo;
  return { short, long: other(short), why: "price_higher", gapBp };
}

export function otherVenue(leg: HedgeVenueLeg): HedgeVenueLeg {
  return leg === Venue.sodex ? Venue.ondo : Venue.sodex;
}
const other = otherVenue;

/** Câu "Why these sides" của vòng `two_exchanges`. */
export function venueSideWhyText(sides: HedgeVenueSides): string {
  return sides.why === "price_tie"
    ? "prices equal, random"
    : `${HEDGE_VENUE_NAME[sides.short]} price higher by ${sides.gapBp} bp`;
}

/** Có vào phần mới được không: giá cả hai sàn còn mới và lệch không quá `maxGapPct`. */
export type HedgeEntryGate =
  | { ok: true; gapPct: Decimal }
  | { ok: false; wait: "missing"; venue: HedgeVenueLeg }
  | { ok: false; wait: "stale"; venue: HedgeVenueLeg; ageMs: number }
  | { ok: false; wait: "gap"; gapPct: Decimal };

/**
 * Cổng trước mỗi phần vào (S14.1 mục 2): thiếu giá một sàn, giá cũ hơn `HEDGE_PRICE_FRESH_MS`, hoặc lệch quá `maxGapPct`
 * thì chờ. Chờ bao lâu cũng không pause (DEC-439, Q6). Không áp cho lệnh đóng / ra: thoát không chờ giá.
 */
export function hedgeEntryGate(input: {
  maxGapPct: string;
  quotes: HedgeVenueQuotes;
  now: number;
}): HedgeEntryGate {
  for (const venue of HEDGE_VENUE_LEGS) {
    const q = input.quotes[venue];
    if (q === undefined || !dec(q.mid).gt(0)) return { ok: false, wait: "missing", venue };
    const ageMs = input.now - q.at;
    if (ageMs > HEDGE_PRICE_FRESH_MS) return { ok: false, wait: "stale", venue, ageMs };
  }
  const gapPct = hedgePriceGapPct(input.quotes.sodex?.mid ?? "0", input.quotes.ondo?.mid ?? "0");
  if (gapPct === null) return { ok: false, wait: "missing", venue: Venue.sodex };
  if (gapPct.gt(input.maxGapPct)) return { ok: false, wait: "gap", gapPct };
  return { ok: true, gapPct };
}

/** Dòng Decisions khi chờ vì lệch giá (màn E). Ghi một lần mỗi đợt chờ (chiến lược giữ cờ). */
export function gapWaitLog(gapPct: Decimal, maxGapPct: string): StrategyAction {
  return {
    type: "log",
    decision: "Waiting: prices too far apart.",
    why: `SoDEX and Ondo Perps are ${gapPct.toDecimalPlaces(2).toFixed()}% apart (limit ${maxGapPct}%). Usually a stale price on one exchange. The next slice waits until they are closer.`,
  };
}

/**
 * Tín hiệu sức khoẻ của một sàn, engine giữ. `restFailingSince`: lần đầu một lần gọi REST tới sàn cho account của bot thất
 * bại (lỗi sàn, timeout, lỗi mạng) kể từ lần thành công gần nhất; null khi lần gần nhất thành công hoặc chưa gọi. Lỗi
 * `RATE_LIMITED` do bucket Redis của chính DeskLabs không bao giờ đặt mốc này (DEC-439, Q4). `priceAt`: lúc đọc giá gần
 * nhất (null = chưa có). `wsDownSince`: chỉ Ondo, lúc WS private mất login (null = đang login, undefined = không áp).
 * WS rớt rồi login lại trong `HEDGE_VENUE_DOWN_MS` (reconnect thường gặp) không tính là sàn chết (review #732).
 */
export interface HedgeVenueHealth {
  restFailingSince: number | null;
  priceAt: number | null;
  wsDownSince?: number | null;
  /** Lần REST thành công gần nhất của leg (DEC-444: điều kiện chạy tiếp). Thiếu = không biết. */
  restOkAt?: number | null;
  /** Leg đang có lỗi REST chưa được thành công nào xoá (`hedgeRestFailing`). */
  restFailing?: boolean;
}

/** DEC-444: chờ liên tục quá ngần này (ms) thì mới pause `HEDGE_VENUE_DOWN`. */
export const HEDGE_VENUE_WAIT_MAX_MS = 15 * 60_000;
/** DEC-444: sàn phải ổn liên tục ngần này (ms) trước khi bot chạy tiếp. */
export const HEDGE_VENUE_BACK_MS = 30_000;

/**
 * DEC-444: sàn đang chờ đã ổn lại chưa (một lần xét): sàn đó có REST thành công sau lúc bắt đầu chờ và không còn lỗi REST
 * chưa xoá; giá của CẢ HAI sàn mới (≤ `HEDGE_PRICE_FRESH_MS`); nguyên nhân là WS thì WS private Ondo đã login lại. Bot chỉ
 * chạy tiếp khi điều này đúng liên tục `HEDGE_VENUE_BACK_MS`.
 */
export function hedgeVenueBack(input: {
  health: Readonly<Record<HedgeVenueLeg, HedgeVenueHealth>>;
  venue: HedgeVenueLeg;
  cause: HedgeVenueDownCause;
  since: number;
  now: number;
}): boolean {
  const h = input.health[input.venue];
  if (h.restFailing === true || h.restFailingSince !== null) return false;
  if (h.restOkAt === undefined || h.restOkAt === null || h.restOkAt <= input.since) return false;
  for (const v of HEDGE_VENUE_LEGS) {
    const at = input.health[v].priceAt;
    if (at === null || input.now - at > HEDGE_PRICE_FRESH_MS) return false;
  }
  if (input.cause === "ws") {
    const ws = input.health.ondo.wsDownSince;
    if (ws !== undefined && ws !== null) return false;
  }
  return true;
}

/** Dòng Decisions khi bắt đầu chờ một sàn (DEC-444, ghi một lần mỗi đợt chờ). */
export function venueWaitLog(venue: HedgeVenueLeg): StrategyAction {
  return {
    type: "log",
    decision: `Waiting: ${HEDGE_VENUE_NAME[venue]} is not responding.`,
    why: "No new slices; stop loss and take profit stay on each exchange.",
  };
}

/** Lịch sử REST gần nhất của một leg (engine giữ): lần thành công cuối, lần lỗi đầu và cuối kể từ lần thành công đó. */
export interface HedgeRestTrack {
  okAt: number | null;
  firstFailAt: number | null;
  lastFailAt: number | null;
  /** Số lần thử lỗi riêng biệt kể từ lần thành công cuối (DEC-442): các lỗi cách nhau dưới `HEDGE_REST_FAIL_GAP_MS` tính một. */
  fails: number;
}

/** Cần ít nhất ngần này lần thử lỗi riêng biệt mới coi REST của sàn là hỏng (DEC-442). */
export const HEDGE_REST_MIN_FAILS = 3;
/** Các lỗi cách nhau dưới ngần này (ms) là cùng một lần thử (nhiều lời gọi song song cùng hết giờ). */
export const HEDGE_REST_FAIL_GAP_MS = 1_000;
/** Đang có lỗi REST: engine thăm dò sàn bằng một lệnh đọc rẻ mỗi ngần này (ms, DEC-442). */
export const HEDGE_REST_PROBE_MS = 5_000;

/** Ghi một kết quả REST của một leg (DEC-442): thành công xoá hết; lỗi đặt mốc đầu, cập nhật mốc cuối, đếm lần thử riêng biệt. */
export function noteHedgeRest(
  track: HedgeRestTrack | undefined,
  outcome: "ok" | "fail",
  now: number,
): HedgeRestTrack {
  if (outcome === "ok") return { okAt: now, firstFailAt: null, lastFailAt: null, fails: 0 };
  const cur = track ?? { okAt: null, firstFailAt: null, lastFailAt: null, fails: 0 };
  const same = cur.lastFailAt !== null && now - cur.lastFailAt < HEDGE_REST_FAIL_GAP_MS;
  return {
    okAt: cur.okAt,
    firstFailAt: cur.firstFailAt ?? now,
    lastFailAt: now,
    fails: same ? cur.fails : cur.fails + 1,
  };
}

/** Leg đang có lỗi REST chưa được một lần thành công xoá (engine thăm dò khi đúng, DEC-442). */
export function hedgeRestFailing(track: HedgeRestTrack | undefined): boolean {
  if (track === undefined || track.lastFailAt === null) return false;
  return track.okAt === null || track.okAt < track.lastFailAt;
}

/**
 * `restFailingSince` cho `HedgeVenueHealth` (DEC-440, sửa theo DEC-442). Chỉ lỗi của sàn / mạng (timeout, 5xx, mất kết nối)
 * được ghi vào `track`; signer / Vault (`NotSentError`), `RATE_LIMITED` của DeskLabs và lỗi schema không bao giờ là lỗi.
 * Mốc là lần thành công cuối (chưa từng thành công: lần lỗi đầu). "REST hỏng" chỉ khi CẢ HAI: vẫn còn lần thử lỗi từ 30 s
 * sau mốc trở đi, và có ít nhất `HEDGE_REST_MIN_FAILS` lần thử lỗi riêng biệt kể từ mốc. Một request chậm treo tới hết giờ
 * chỉ là một lần thử, không làm sàn bị coi là chết. Trả mốc, hoặc null khi chưa đủ.
 */
export function hedgeRestFailingSince(track: HedgeRestTrack): number | null {
  if (!hedgeRestFailing(track) || track.lastFailAt === null) return null;
  if (track.fails < HEDGE_REST_MIN_FAILS) return null;
  const since = track.okAt ?? track.firstFailAt ?? track.lastFailAt;
  return track.lastFailAt - since >= HEDGE_VENUE_DOWN_MS ? since : null;
}

export type HedgeVenueDownCause = "rest" | "price" | "ws";

export interface HedgeVenueDown {
  venue: HedgeVenueLeg;
  cause: HedgeVenueDownCause;
  /** Thời gian không phản hồi (ms) tới `now`. */
  forMs: number;
}

/**
 * Sàn không phản hồi (DEC-439, Q4): REST lỗi liên tục ≥ 30 s, HOẶC giá cũ hơn 30 s, HOẶC (Ondo) WS private mất login
 * liên tục ≥ 30 s (cùng ngưỡng, để một lần reconnect không pause bot).
 * `watchSince`: lúc bot bắt đầu theo dõi (Start / Resume / nạp lại runner), để không coi "chưa có giá" lúc khởi động là sàn
 * chết trước khi đủ 30 s. Trả sàn đầu tiên không phản hồi (SoDEX trước), null khi cả hai ổn.
 */
export function hedgeVenueDown(input: {
  health: Readonly<Record<HedgeVenueLeg, HedgeVenueHealth>>;
  watchSince: number;
  now: number;
}): HedgeVenueDown | null {
  for (const venue of HEDGE_VENUE_LEGS) {
    const h = input.health[venue];
    if (h.restFailingSince !== null && input.now - h.restFailingSince >= HEDGE_VENUE_DOWN_MS)
      return { venue, cause: "rest", forMs: input.now - h.restFailingSince };
    const priceFrom = h.priceAt ?? input.watchSince;
    if (input.now - priceFrom >= HEDGE_VENUE_DOWN_MS)
      return { venue, cause: "price", forMs: input.now - priceFrom };
    if (
      h.wsDownSince !== undefined &&
      h.wsDownSince !== null &&
      input.now - h.wsDownSince >= HEDGE_VENUE_DOWN_MS
    )
      return { venue, cause: "ws", forMs: input.now - h.wsDownSince };
  }
  return null;
}

/**
 * Hành động khi một sàn không phản hồi (DEC-439 mục 5): huỷ lệnh chờ của phần dở (chiến lược tự thêm, vì nó giữ danh sách
 * lệnh), Decisions, Needs attention, pause `HEDGE_VENUE_DOWN`. Không có lệnh đóng nào: không bao giờ tự đóng leg ở sàn
 * còn sống (Q5); SL / TP đã nằm trên sổ của cả hai sàn giữ nguyên.
 */
export function venueDownActions(down: HedgeVenueDown): StrategyAction[] {
  const name = HEDGE_VENUE_NAME[down.venue];
  // DEC-444: pause chỉ sau 15 phút chờ, nên thời gian dài ghi theo phút.
  const secsN = Math.max(30, Math.round(down.forMs / 1000));
  const secs = secsN >= 120 ? String(Math.floor(secsN / 60)) : String(secsN);
  const unit = secsN >= 120 ? "min" : "s";
  // Câu theo đúng nguyên nhân (quy tắc 1.8, #746): giá cũ không phải là sàn "không trả lời".
  const what =
    down.cause === "ws"
      ? `${name} dropped the live order connection.`
      : down.cause === "price"
        ? `No fresh ${name} price for ${secs} ${unit}.`
        : `${name} didn't answer for ${secs} ${unit}.`;
  return [
    {
      type: "log",
      decision: "Paused: one exchange is not responding.",
      why: `${what} No new slices. Open legs keep their stop loss and take profit on each exchange. The bot resumes when you press Resume.`,
    },
    { type: "flag", needsAttention: true },
    { type: "pause", reason: ReasonCode.hedgeVenueDown },
  ];
}
