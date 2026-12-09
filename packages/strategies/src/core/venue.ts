import {
  dec,
  ONDO_FEE_PCT,
  ONDO_REFERRAL_FACTOR,
  type MdFeedState,
  type MdInstrumentValue,
} from "@drift/shared";

import type { MarketRules } from "./types";

// Phần riêng của Ondo Perps cho chiến lược (DEC-421, DEC-423). Hàm thuần: engine đọc Redis, chiến lược chỉ nhận tham số.

/**
 * Quy tắc market Ondo từ `md:instr:ondo:<SYM>` (marketdata, #676): tick và bước size của sàn; `minSize` null (API Ondo
 * không trả) = một bước size; không có min notional (0). Phí là phí Base của market Ondo trả, trừ 5% referral (DEC-421
 * mục 6, DEC-431), tỷ lệ thô; Ondo không trả thì dùng `ONDO_FEE_PCT` (đã trừ referral).
 * Market bị Ondo tắt (`disabled`) hoặc tick / bước size không dương thì trả undefined: chiến lược không đặt lệnh.
 */
export function ondoMarketRules(instr: MdInstrumentValue): MarketRules | undefined {
  if (instr.disabled) return undefined;
  if (!dec(instr.tickSize).gt(0) || !dec(instr.sizeStep).gt(0)) return undefined;
  const minQuantity =
    instr.minSize !== null && dec(instr.minSize).gt(0) ? instr.minSize : instr.sizeStep;
  const maxLeverage = instr.maxLeverage === null ? null : Math.floor(Number(instr.maxLeverage));
  return {
    tickSize: instr.tickSize,
    stepSize: instr.sizeStep,
    minQuantity,
    minNotional: "0",
    makerFee: feeOf(instr.makerFee, ONDO_FEE_PCT.maker),
    takerFee: feeOf(instr.takerFee, ONDO_FEE_PCT.taker),
    ...(maxLeverage !== null && Number.isFinite(maxLeverage) && maxLeverage >= 1
      ? { maxLeverage }
      : {}),
  };
}

/**
 * Phí Base của market trừ referral (tỷ lệ thô) nếu sàn trả một số không âm; không thì mức mặc định (phần trăm, đã trừ
 * referral) đổi ra tỷ lệ.
 */
function feeOf(fee: string | null | undefined, fallbackPct: string): string {
  if (fee != null && dec(fee).gte(0)) return dec(fee).times(ONDO_REFERRAL_FACTOR).toString();
  return dec(fallbackPct).div(100).toString();
}

/**
 * Market Making trên Ondo (DEC-423): giá mới cách giá lệnh đang nằm sổ không quá ngần này bp của giá giữa thì sửa giá
 * (`amend`, một request, lệnh không lúc nào vắng mặt khỏi sổ) thay vì huỷ rồi đặt lại (hai request, phía đó trống tới khi
 * sàn xác nhận huỷ, DEC-257). 10 bp nằm trong vùng ±25 bp tính điểm Liquidity Pool và trên mức giá chạy thường gặp mỗi
 * nhịp báo giá (3 s) của các market ứng viên; xa hơn (giá giật, mở lại sau cuối tuần) thì huỷ rồi đặt lại cho chắc.
 */
export const ONDO_AMEND_MAX_BP = 10;

/**
 * Cửa sổ rút báo giá quanh lúc nguồn giá ngoài mở lại (DEC-423): từ 10 phút trước tới 5 phút sau. API Ondo chỉ cho biết
 * đang mở / đóng (`isClosed`), không cho biết giờ mở lại, và DeskLabs không tự dựng lịch thị trường (DEC-402). Vì vậy
 * lúc nguồn giá đóng hoặc không rõ, bot luôn rút (phía an toàn, bao trọn 10 phút trước); `beforeMs` chỉ có tác dụng khi
 * sau này có nguồn lịch tin cậy.
 */
export const ONDO_FEED_WINDOW = { beforeMs: 10 * 60_000, afterMs: 5 * 60_000 } as const;

/** Trạng thái nguồn giá chiến lược đã thấy: `openSince` = lúc thấy chuyển sang mở (null = đã mở trước khi bắt đầu xem). */
export interface FeedWatch {
  state: MdFeedState;
  openSince: number | null;
}

/** Cập nhật `FeedWatch` theo lần đọc mới. Lần đọc đầu tiên đã `open` thì coi như mở từ trước (không giữ 5 phút). */
export function nextFeedWatch(
  prev: FeedWatch | null | undefined,
  state: MdFeedState,
  at: number,
): FeedWatch {
  // Không đổi thì trả lại đúng object cũ, để nhịp đồng hồ không có gì mới không phải ghi state.
  if (state !== "open")
    return prev?.state === state && prev.openSince === null ? prev : { state, openSince: null };
  if (prev == null) return { state, openSince: null };
  if (prev.state === "open") return prev;
  return { state, openSince: at };
}

/** Có phải rút báo giá lúc `at` không: nguồn giá đóng / không rõ, hoặc mới mở lại chưa đủ `afterMs`. */
export function feedPaused(w: FeedWatch | null | undefined, at: number): boolean {
  if (w?.state !== "open") return true;
  return w.openSince !== null && at - w.openSince < ONDO_FEED_WINDOW.afterMs;
}

/** Thứ Ba 00:00 UTC (đầu tuần thưởng của Ondo) chứa thời điểm `at`, ms. */
export function ondoWeekStart(at: number): number {
  const d = new Date(at);
  const back = (d.getUTCDay() - 2 + 7) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back);
}

/** Lúc bắt đầu tuần thưởng kế tiếp (tuần hiện tại + 7 ngày), ms. */
export function ondoNextWeekStart(at: number): number {
  return ondoWeekStart(at) + 7 * 86_400_000;
}
