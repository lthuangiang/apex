import { dec, HEDGE_FUNDING_TIE_PCT, HedgeSides } from "@drift/shared";

import { fnv1a64 } from "../core/ids";

// Chọn chiều mỗi vòng của bot Hedge `one_exchange` (S14, DEC-433). Hàm thuần: cùng bot + vòng → cùng kết quả.

export type HedgeLeg = "A" | "B";

/** Vì sao vòng này chọn chiều như vậy (bảng Rounds của màn F: "Why these sides"). */
export type HedgeSideWhy =
  | "funding_lower" // Long market funding thấp hơn
  | "funding_tie" // Funding chênh dưới 0.001%: ngẫu nhiên
  | "funding_missing" // Thiếu funding của một market: ngẫu nhiên
  | "random"
  | "fixed"
  | "price_higher" // two_exchanges: Short ở sàn giá cao hơn (DEC-439)
  | "price_tie"; // two_exchanges: hai giá bằng nhau, ngẫu nhiên

export interface HedgeSideChoice {
  long: HedgeLeg;
  why: HedgeSideWhy;
}

/** Số ngẫu nhiên tất định trong [0, 1) theo bot, vòng và mục đích (như `farmRandom` của Volume Farm). */
export function hedgeRandom(botId: string, round: number, salt: string): number {
  return Number(fnv1a64(`hedge|${botId}|${String(round)}|${salt}`) % 1_000_000n) / 1_000_000;
}

const coin = (botId: string, round: number): HedgeLeg =>
  hedgeRandom(botId, round, "sides") < 0.5 ? "A" : "B";

/**
 * Chiều của vòng `round`. `funding`: Long market có funding hiện tại thấp hơn (Long trả ít / nhận nhiều hơn), Short market
 * cao hơn; chênh dưới `HEDGE_FUNDING_TIE_PCT` hoặc thiếu funding thì tung đồng xu. `random`: tung đồng xu. `fixed`: luôn Long
 * A / Short B. Funding là % mỗi kỳ (như sự kiện `fundingRate`).
 */
export function chooseHedgeSides(input: {
  sides: HedgeSides;
  botId: string;
  round: number;
  fundingA: string | undefined;
  fundingB: string | undefined;
}): HedgeSideChoice {
  if (input.sides === HedgeSides.fixed) return { long: "A", why: "fixed" };
  if (input.sides === HedgeSides.random)
    return { long: coin(input.botId, input.round), why: "random" };
  if (input.fundingA === undefined || input.fundingB === undefined)
    return { long: coin(input.botId, input.round), why: "funding_missing" };
  const a = dec(input.fundingA);
  const b = dec(input.fundingB);
  if (a.sub(b).abs().lt(HEDGE_FUNDING_TIE_PCT))
    return { long: coin(input.botId, input.round), why: "funding_tie" };
  return { long: a.lt(b) ? "A" : "B", why: "funding_lower" };
}

/** Thời gian giữ ngẫu nhiên (ms) trong [`holdMinMin`, `holdMaxMin`] phút, làm tròn theo giây. */
export function hedgeHoldMs(input: {
  botId: string;
  round: number;
  holdMinMin: number;
  holdMaxMin: number;
  salt?: string;
}): number {
  const span = (input.holdMaxMin - input.holdMinMin) * 60;
  const r = hedgeRandom(input.botId, input.round, input.salt ?? "hold");
  return (input.holdMinMin * 60 + Math.round(r * span)) * 1000;
}

/** Câu "Why these sides" cho Decisions và bảng Rounds. */
export function sideWhyText(why: HedgeSideWhy, longMarket: string): string {
  switch (why) {
    case "funding_lower":
      return `${longMarket} funding was lower`;
    case "funding_tie":
      return `funding within ${HEDGE_FUNDING_TIE_PCT}%, random`;
    case "funding_missing":
      return "funding not available, random";
    case "random":
      return "random";
    case "fixed":
      return "fixed sides";
    case "price_higher":
      return "the short exchange's price was higher";
    case "price_tie":
      return "prices equal, random";
  }
}
