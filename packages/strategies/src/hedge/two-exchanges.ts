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
}

/** Lịch sử REST gần nhất của một leg (engine giữ): lần thành công cuối, lần lỗi đầu và cuối kể từ lần thành công đó. */
export interface HedgeRestTrack {
  okAt: number | null;
  firstFailAt: number | null;
  lastFailAt: number | null;
}

/**
 * `restFailingSince` cho `HedgeVenueHealth` (DEC-440, review #738 S4). Chỉ lỗi của sàn / mạng (timeout, 5xx, mất kết nối)
 * được ghi vào `track`; signer / Vault (`NotSentError`) và `RATE_LIMITED` của DeskLabs không bao giờ được ghi. Mốc là lần
 * thành công cuối (chưa từng thành công: lần lỗi đầu). Chỉ coi là "REST hỏng 30 s" khi vẫn còn lần thử lỗi từ 30 s sau mốc
 * trở đi: một lần lỗi rồi im lặng (không gọi thêm) không làm sàn bị coi là chết. Trả mốc, hoặc null khi chưa đủ.
 */
export function hedgeRestFailingSince(track: HedgeRestTrack): number | null {
  if (track.lastFailAt === null) return null;
  if (track.okAt !== null && track.okAt >= track.lastFailAt) return null;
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
  const secs = String(Math.max(30, Math.round(down.forMs / 1000)));
  // Câu theo đúng nguyên nhân (quy tắc 1.8, #746): giá cũ không phải là sàn "không trả lời".
  const what =
    down.cause === "ws"
      ? `${name} dropped the live order connection.`
      : down.cause === "price"
        ? `No fresh ${name} price for ${secs} s.`
        : `${name} didn't answer for ${secs} s.`;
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
