import { z } from "zod";

import { Venue } from "./enums";
import { decimalStringSchema } from "./schemas";

// Khoá Redis dữ liệu thị trường do marketdata ghi (`md:<kind>:...`). Mọi nơi đọc / ghi dựng khoá bằng `marketDataKey`,
// không tự viết chuỗi.
// - SoDEX giữ nguyên khoá cũ không có tên sàn: `md:last:<market>` (mọi app đang đọc khoá này, không đổi).
// - Sàn khác có namespace riêng: `md:<kind>:<venue>:<market>`, ví dụ `md:last:ondo:NVDA-USD.P` (DEC-421, #676), nên
//   không bao giờ ghi đè hay đọc nhầm khoá SoDEX.

export const MarketDataKind = {
  /** Giá khớp gần nhất `{ price, at }` (cùng dạng `md:last:<market>` của SoDEX). */
  last: "last",
  /** Mark price `{ price, at }`. */
  mark: "mark",
  /** Giá mua / bán tốt nhất `{ s, b, a, E, at }` (cùng dạng tin `md.<market>.book`). */
  book: "book",
  /** Sổ lệnh nhiều mức `{ s, bids, asks, E, at }`. */
  depth: "depth",
  /** Thông số giao dịch của market (tick, bước size, size tối thiểu, đòn bẩy tối đa). */
  instr: "instr",
  /** Nguồn giá ngoài của market đang mở hay đóng: `open` | `closed` | `unknown`. */
  feed: "feed",
  /**
   * Nến 1 phút đã đóng, dựng từ trade của sàn (chỉ sàn không có `candles_1m`, hiện là Ondo; DEC-423):
   * `{ s, candles: [{ t, o, h, l, c, v }], at }`, cũ → mới.
   */
  candles: "candles",
} as const;
export type MarketDataKind = (typeof MarketDataKind)[keyof typeof MarketDataKind];

export function marketDataKey(kind: MarketDataKind, market: string, venue: Venue = Venue.sodex) {
  return venue === Venue.sodex ? `md:${kind}:${market}` : `md:${kind}:${venue}:${market}`;
}

/** Giá + thời điểm (ms) của giá đó: `md:last:*`, `md:mark:*`. */
export const mdPriceValueSchema = z.object({ price: decimalStringSchema, at: z.number().int() });
export type MdPriceValue = z.infer<typeof mdPriceValueSchema>;

/** `md:book:<venue>:<market>`: cùng field với `MmBookMessage`. `E`: giờ sàn; `at`: giờ marketdata nhận. */
export const mdBookValueSchema = z.object({
  s: z.string(),
  b: decimalStringSchema,
  a: decimalStringSchema,
  E: z.number().int(),
  at: z.number().int(),
});
export type MdBookValue = z.infer<typeof mdBookValueSchema>;

const levelSchema = z.tuple([decimalStringSchema, decimalStringSchema]);

/** `md:depth:<venue>:<market>`: mức `[giá, khối lượng]`, bid giảm dần, ask tăng dần (đúng thứ tự sàn gửi). */
export const mdDepthValueSchema = z.object({
  s: z.string(),
  bids: z.array(levelSchema),
  asks: z.array(levelSchema),
  E: z.number().int(),
  at: z.number().int(),
});
export type MdDepthValue = z.infer<typeof mdDepthValueSchema>;

/**
 * `md:instr:<venue>:<market>`. `minSize` / `maxLeverage` null = sàn không cung cấp (không suy ra, quy tắc 1.8).
 * `makerFee` / `takerFee`: phí của market theo sàn, tỷ lệ thô (Ondo `"0.0002"` = 0,02%); vắng (khoá ghi trước DEC-431)
 * hoặc null = sàn không trả, người đọc dùng mức mặc định. `at`: lần cuối đọc được từ sàn.
 */
export const mdInstrumentValueSchema = z.object({
  market: z.string(),
  tickSize: decimalStringSchema,
  sizeStep: decimalStringSchema,
  minSize: decimalStringSchema.nullable(),
  maxLeverage: decimalStringSchema.nullable(),
  makerFee: decimalStringSchema.nullable().optional(),
  takerFee: decimalStringSchema.nullable().optional(),
  disabled: z.boolean(),
  at: z.number().int(),
});
export type MdInstrumentValue = z.infer<typeof mdInstrumentValueSchema>;

/** Một nến 1 phút: `t` = giờ mở nến (ms), `v` = khối lượng base. */
export const mdCandleSchema = z.object({
  t: z.number().int(),
  o: decimalStringSchema,
  h: decimalStringSchema,
  l: decimalStringSchema,
  c: decimalStringSchema,
  v: decimalStringSchema,
});
export type MdCandle = z.infer<typeof mdCandleSchema>;

/**
 * `md:candles:<venue>:<market>`: tối đa `MD_CANDLES_KEEP` nến 1 phút đã đóng, cũ → mới, liền nhau theo phút (phút không có
 * trade là nến phẳng o = h = l = c = giá đóng trước, v = 0, như nến của sàn). `at`: lần ghi.
 */
export const mdCandlesValueSchema = z.object({
  s: z.string(),
  candles: z.array(mdCandleSchema),
  at: z.number().int(),
});
export type MdCandlesValue = z.infer<typeof mdCandlesValueSchema>;
/** Bằng số nến Volume Builder đọc mỗi lần (`FARM_CANDLES` của engine). */
export const MD_CANDLES_KEEP = 120;

export const mdFeedStateSchema = z.enum(["open", "closed", "unknown"]);
export type MdFeedState = z.infer<typeof mdFeedStateSchema>;

/**
 * Giá trị có `at` đã cũ hơn `maxAgeMs` chưa. `at` ở tương lai (lệch đồng hồ) coi như mới. Người đọc tự chọn ngưỡng;
 * khoá còn có TTL nên dữ liệu chết quá lâu sẽ mất hẳn.
 */
export function isMarketDataStale(at: number, now: number, maxAgeMs: number): boolean {
  return now - at > maxAgeMs;
}
