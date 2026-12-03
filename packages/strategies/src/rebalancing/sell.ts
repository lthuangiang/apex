import { dec, Decimal, ENTRY_DEPTH_SHARE, RoundMode, roundToStep } from "@drift/shared";

import { meetsMinimum, roundPrice, roundQty } from "../core/rounding";
import type { BidTop, MarketRules } from "../core/types";

import { money } from "./plan";

// "Sell and stop" của Stock Index (#615 PR2, DEC-409): lối thoát chậm do người dùng chọn, không phải lệnh đóng khẩn.
// Phần thuần: cỡ mỗi lần bán, làm tròn, phần lẻ dưới mức tối thiểu, câu Decisions. `index.ts` nối vào bước chiến lược.

/** Tag (và hạt giống clOrdID) của lệnh bán: `close:sell:<asset>:<n>`. Engine chỉ miễn DEC-255 cho đúng tiền tố này. */
export const SELL_STOP_TAG = "close:sell:";
/** Mỗi lần bán lấy tối đa 25% notional 10 mức phía mua (cùng hằng số với lệnh vào, DEC-402 mục 5). */
export const SELL_DEPTH_SHARE = ENTRY_DEPTH_SHARE;
/** Giá lệnh IOC bán = bid × (1 − 0,3%), làm tròn lên theo tick (như lệnh bán rebalance). */
export const SELL_SLIPPAGE = "0.003";
/** Tối đa 24 giờ ở `stopping`; quá hạn thì dừng, phần chưa bán ở lại Spot, bật Needs attention. */
export const SELL_MAX_MS = 24 * 3_600_000;
/** SoDEX từ chối lệnh bán của một mã: mã đó chờ chừng này rồi thử lại; quá `SELL_MAX_REJECTS` lần thì thôi bán mã đó. */
export const SELL_REJECT_WAIT_MS = 5 * 60_000;
export const SELL_MAX_REJECTS = 3;
/**
 * DEC-416: mã `orderReject` engine báo khi giữ lại một lệnh bán vì market đó còn lệnh `unknown` mà chiến lược chưa được
 * báo kết thúc (quy tắc 7). Không phải SoDEX từ chối: không tính vào `SELL_MAX_REJECTS`, mã đó thử lại nhịp sau.
 */
export const SELL_WAIT_UNKNOWN = "EARLIER_ORDER_UNKNOWN";

/**
 * Lý do một mã đang chờ: `no_bids` sổ không có phía mua / đọc lỗi, `thin` 25% phía mua < tối thiểu, `halt` SoDEX tạm
 * ngừng giao dịch market (HALT, DEC-416), `unsettled` lệnh trước ở market đó chưa rõ kết quả (DEC-416).
 */
export type SellWait = "no_bids" | "thin" | "halt" | "unsettled";

/** Trạng thái "Sell and stop" trong state của S6. Thiếu / null = không bán. */
export interface SellStop {
  /** Lúc chiến lược nhận `sellStop` (ms). Hạn = since + 24 giờ. */
  since: number;
  /** `selling` tới khi xong; `done` = engine kết thúc Stop (bot `stopped`). */
  status: "selling" | "done";
  /** Kết quả khi `done`: `sold` = mọi mã còn dưới mức tối thiểu; `unsold` = còn mã chưa bán (quá 24 giờ / bị từ chối). */
  outcome?: "sold" | "unsold";
  /** Số lệnh bán đã đặt của từng mã (hậu tố `<n>` của tag). */
  n: Record<string, number>;
  /** vUSDC về Spot từ các lệnh bán này (giá × khối lượng − phí). */
  proceeds: string;
  /** Mã đang chờ (đã ghi Decisions một lần cho đợt chờ này), xem `SellWait`. */
  waiting: Record<string, SellWait>;
  /**
   * Số lần SoDEX từ chối lệnh bán và lúc được thử lại của từng mã. Lệnh DeskLabs tự chặn (không phải SoDEX) chỉ đặt
   * `retryAt`, không tăng `rejects` (DEC-416).
   */
  rejects: Record<string, number>;
  retryAt: Record<string, number>;
}

export const sellStopActive = (s: { sell?: SellStop | null }): boolean =>
  (s.sell ?? null)?.status === "selling";

export const newSellStop = (at: number): SellStop => ({
  since: at,
  status: "selling",
  n: {},
  proceeds: "0",
  waiting: {},
  rejects: {},
  retryAt: {},
});

/** Giá lệnh IOC bán: bid × (1 − 0,3%), làm tròn LÊN theo tick (không bán rẻ hơn biên trượt giá). */
export const sellPrice = (bid: string, rules: MarketRules): string =>
  roundPrice(dec(bid).mul(dec("1").sub(SELL_SLIPPAGE)), rules, RoundMode.up);

/**
 * Số đang giữ không bán được nữa: sau khi làm tròn theo lot, dưới mức tối thiểu của SoDEX ở `price`. Không có giá thì chỉ
 * coi là phần lẻ khi đúng bằng 0 (không đoán).
 */
export function isDust(holding: string, price: string | null, rules: MarketRules): boolean {
  const q = roundQty(Decimal.max(0, dec(holding)), rules);
  if (dec(q).isZero()) return true;
  if (price === null) return false;
  return !meetsMinimum(price, q, rules);
}

/** Khối lượng nhỏ nhất đạt mức tối thiểu ở `price` (làm tròn LÊN theo lot). */
function minSellable(price: string, rules: MarketRules): Decimal {
  const byNotional = dec(rules.minNotional).div(price);
  return roundToStep(Decimal.max(byNotional, dec(rules.minQuantity)), rules.stepSize, RoundMode.up);
}

export type SellSize =
  | { kind: "sell"; price: string; quantity: string }
  | { kind: "dust" }
  | { kind: "wait"; reason: "no_bids" | "thin" | "halt" };

/**
 * Cỡ một lần bán của một mã: `min(holding, 25% × bidNotional 10 mức / bid)`, làm tròn xuống theo lot, ở giá
 * `bid × (1 − 0,3%)`. Không bao giờ quá số đang giữ. Lần này bị trần cắt mà phần còn lại sẽ thành phần lẻ không bán được
 * thì bớt lần này đi đúng một khối lượng tối thiểu để lần sau bán nốt (khi lần này vẫn đạt tối thiểu).
 * - `dust`: số đang giữ dưới mức tối thiểu (ở giá bán) → mã này xong, phần lẻ giữ lại.
 * - `wait`: `halt` khi SoDEX báo market HALT (`rules.status`, DEC-416); `no_bids` khi không có phía mua (rỗng / đọc lỗi);
 *   `thin` khi 25% phía mua nhỏ hơn mức tối thiểu. Chỉ cần phía mua: sổ có bid mà không có ask vẫn bán (DEC-416).
 */
export function sellSize(
  holding: string,
  book: BidTop | null,
  rules: MarketRules,
  fallbackPrice: string | null,
): SellSize {
  const halted = rules.status === "HALT";
  if (halted || book === null || !dec(book.bid).gt(0)) {
    return isDust(holding, fallbackPrice, rules)
      ? { kind: "dust" }
      : { kind: "wait", reason: halted ? "halt" : "no_bids" };
  }
  const price = sellPrice(book.bid, rules);
  const h = Decimal.max(0, dec(holding));
  if (isDust(h.toString(), price, rules)) return { kind: "dust" };
  const cap = dec(book.bidNotional).mul(SELL_DEPTH_SHARE).div(book.bid);
  const all = dec(roundQty(h, rules));
  let qty = dec(roundQty(Decimal.min(h, cap), rules));
  // Chỉ khi lần này bị trần cắt: phần dưới một lot (không bao giờ bán được) không tính.
  const rest = all.sub(qty);
  if (rest.gt(0) && isDust(rest.toString(), price, rules)) {
    const alt = dec(roundQty(h.sub(minSellable(price, rules)), rules));
    if (alt.gt(0) && meetsMinimum(price, alt, rules)) qty = alt;
  }
  if (!meetsMinimum(price, qty, rules)) return { kind: "wait", reason: "thin" };
  return { kind: "sell", price, quantity: qty.toString() };
}

/** Khối lượng để in: bỏ số 0 thừa, tối đa 8 chữ số thập phân (làm tròn xuống, không in nhiều hơn số thật). */
export const qtyText = (v: string): string =>
  dec(v).toDecimalPlaces(8, Decimal.ROUND_DOWN).toString();

/** "1.2 NVDA, 0.5 AAPL" (chỉ mã có số > 0). */
export const amountsText = (list: readonly { asset: string; qty: string }[]): string =>
  list.map((x) => `${qtyText(x.qty)} ${x.asset}`).join(", ");

/**
 * Câu Decisions khi một mã bắt đầu chờ (một lần mỗi đợt chờ). "Waiting: no bids" (tiêu đề PM đã duyệt) và "Waiting: order
 * book too thin" từ DEC-409; "Waiting: trading paused" và "Waiting: earlier order" mới (DEC-416, chờ PM duyệt).
 */
export function waitLine(
  reason: SellWait,
  asset: string,
  market: string,
  rules: MarketRules | undefined,
): { decision: string; why: string } {
  switch (reason) {
    case "no_bids":
      return {
        decision: "Waiting: no bids",
        why: `${asset}: the order book has no bids right now. Other stocks keep selling.`,
      };
    case "thin":
      return {
        decision: "Waiting: order book too thin",
        why: `${asset}: 25% of the top 10 bid levels is below SoDEX's minimum of ${rules?.minNotional ?? ""}. Other stocks keep selling.`,
      };
    case "halt":
      return {
        decision: "Waiting: trading paused",
        why: `${asset}: SoDEX has paused trading in this stock. Selling goes on when it reopens. Other stocks keep selling.`,
      };
    case "unsettled":
      return {
        decision: "Waiting: earlier order",
        why: `${asset}: waiting for an earlier order on ${market} to settle. Other stocks keep selling.`,
      };
  }
}

/** Câu Decisions "Selling" · "{T}: sold {q}; {left} left." (PM duyệt). */
export const sellingWhy = (asset: string, sold: string, left: string): string =>
  `${asset}: sold ${qtyText(sold)}; ${qtyText(left)} left.`;

/** Câu Decisions "Sold and stopped" · "{total} vUSDC back in Spot. {dust} left below SoDEX's minimum." (PM duyệt). */
export function soldWhy(proceeds: string, dust: readonly { asset: string; qty: string }[]): string {
  const head = `${money(proceeds)} vUSDC back in Spot.`;
  return dust.length === 0 ? head : `${head} ${amountsText(dust)} left below SoDEX's minimum.`;
}

/**
 * Câu mới (chờ PM duyệt): dừng khi còn mã chưa bán. "Stopped before selling everything" ·
 * "{total} vUSDC back in Spot. Not sold, still in your SoDEX Spot: {list}. {lý do}"
 */
export function unsoldWhy(
  proceeds: string,
  unsold: readonly { asset: string; qty: string }[],
  expired: boolean,
  rejected: readonly string[],
): string {
  const why = expired
    ? "Selling stopped after 24 hours."
    : `SoDEX rejected the sell orders for ${rejected.join(", ")}.`;
  return `${money(proceeds)} vUSDC back in Spot. Not sold, still in your SoDEX Spot: ${amountsText(unsold)}. ${why}`;
}
