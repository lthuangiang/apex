// Hằng số web cũng cần (preview "checks every 5 min"); tách khỏi `index.ts` để web không kéo logic bước.

export const REBALANCE_CHECK_MS = 5 * 60_000;

/** "Wait for a dip" (#615, DEC-410): mua khi giá giữa bật lên 1,5% từ đáy kể từ lúc tới kỳ, hoặc sau 72 giờ. Không chỉnh được. */
export const DIP_BOUNCE = "0.015";
export const DIP_MAX_WAIT_MS = 72 * 3_600_000;
/**
 * Lệch quá ngưỡng mà lần mua kế còn trong chừng này (#615): thử phân bổ lần mua đó trên giấy trước khi bán. Xa hơn thì
 * cân bằng ngay.
 */
export const NEXT_BUY_HORIZON_MS = 7 * 24 * 3_600_000;
