import { z } from "zod";

import { decimalStringSchema } from "../schemas";

// Gợi ý cặp cho Hedge `one_exchange` (S14, DEC-433, #713): `GET /api/v1/team/hedge/pairs?venue=sodex`. Chỉ role team khi
// `HEDGE_ENABLED` bật; ngoài ra 404. Số liệu đo từ dữ liệu đã lưu (nến 1m gộp thành nến 1h trong 30 ngày) và funding hiện
// tại của sàn; là số quá khứ, không dự báo. Thiếu dữ liệu thì field là null (UI hiện "Not available", không bao giờ 0).

/** Một market Perps của sàn: funding hiện tại và phí maker / taker (tỷ lệ thô, ví dụ "0.00012" = 0.012%). */
export const hedgeMarketSchema = z.object({
  market: z.string(),
  /** Funding kỳ hiện tại (tỷ lệ thô mỗi kỳ, ví dụ "-0.000009" = −0.0009%); null khi sàn không trả. */
  fundingRate: decimalStringSchema.nullable(),
  makerFee: decimalStringSchema.nullable(),
  takerFee: decimalStringSchema.nullable(),
  maxLeverage: z.number().int().positive().nullable(),
});
export type HedgeMarket = z.infer<typeof hedgeMarketSchema>;

/**
 * Một cặp gợi ý. `marketA` là market có funding thấp hơn lúc đọc (vòng tới "Follow funding" sẽ Long A, Short B); thiếu
 * funding thì theo thứ tự tên.
 */
export const hedgePairSchema = z.object({
  marketA: z.string(),
  marketB: z.string(),
  /**
   * Tỷ lệ số giờ hai market đi cùng chiều (lợi nhuận nến 1h cùng dấu, bỏ giờ một bên đứng yên), 0–1, chuỗi thập phân.
   * Là số "Moved together X% of the time".
   */
  together: decimalStringSchema,
  /** Hệ số tương quan Pearson của lợi nhuận nến 1h, −1..1, chuỗi thập phân. */
  correlation: decimalStringSchema,
  /** Số giờ hai market cùng có dữ liệu (mẫu của hai số trên). */
  hours: z.number().int().nonnegative(),
});
export type HedgePair = z.infer<typeof hedgePairSchema>;

export const hedgePairsSchema = z.object({
  venue: z.enum(["sodex", "ondo"]),
  /** Cửa sổ đo (ngày) và cỡ nến (giờ). */
  windowDays: z.number().int().positive(),
  /** Market Perps đang giao dịch của sàn (cho ô chọn cặp và bảng leg). */
  markets: z.array(hedgeMarketSchema),
  /** Cặp xếp theo `together` giảm dần (hoà thì `correlation`); rỗng khi chưa đủ dữ liệu. */
  pairs: z.array(hedgePairSchema),
  /** Lúc tính (ISO). */
  asOf: z.string(),
});
export type HedgePairs = z.infer<typeof hedgePairsSchema>;
