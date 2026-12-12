import { z } from "zod";

import { decimalStringSchema } from "../schemas";

// Pool Bot (`pool_maker`, DEC-446, DEC-447, P2 #758). Chỉ role team khi `POOL_BOT_ENABLED` + `ONDO_ENABLED` bật; ngoài ra
// 404. Chỉ số đo thật (state engine, sổ Ondo `md:depth`, mẫu `pool_band_hours`), không ước tính thưởng. Thiếu dữ liệu thì
// field là null (UI hiện "Not available", không bao giờ 0).

/** Một mức sổ: giá và khối lượng base (chuỗi thập phân của sàn). */
export const bookLevelSchema = z.object({ price: decimalStringSchema, size: decimalStringSchema });

/**
 * `GET /api/v1/team/venues/ondo/markets/:market/orderbook` (role team, `ONDO_ENABLED`): sổ nhiều mức của Ondo (tối đa 20
 * mức mỗi phía, bid giảm dần, ask tăng dần), gồm cả lệnh của bot. `at`: giờ marketdata nhận sổ (ms); sổ cũ hơn 10 s hoặc
 * chưa có thì `at` null và hai mảng rỗng.
 */
export const ondoOrderBookSchema = z.object({
  market: z.string(),
  at: z.number().int().nullable(),
  bids: z.array(bookLevelSchema),
  asks: z.array(bookLevelSchema),
});
export type OndoOrderBook = z.infer<typeof ondoOrderBookSchema>;

export const POOL_LEVEL_STATUSES = [
  "resting",
  "paused_refill_cap",
  "pulled_fast_move",
  "inventory_cap",
  "margin_wait",
  "waiting",
  "stopped",
] as const;

/** Một bậc × phía của `GET /api/v1/bots/:id/pool`. */
export const poolLevelStatusSchema = z.object({
  /** 1 = L1. */
  level: z.number().int(),
  side: z.enum(["buy", "sell"]),
  status: z.enum(POOL_LEVEL_STATUSES),
  /** ISO: hết nghỉ (refill cap), báo giá lại sau giá chạy nhanh, hoặc thử lại sau thiếu margin; null với trạng thái khác. */
  resumesAt: z.string().nullable(),
  /** Số lệnh con đang nằm sổ / theo cấu hình. */
  orders: z.number().int(),
  ordersSet: z.number().int(),
  priceNear: decimalStringSchema.nullable(),
  priceFar: decimalStringSchema.nullable(),
  /** bps tới giá giữa hiện tại; null khi không có sổ mới. */
  bpsNear: decimalStringSchema.nullable(),
  bpsFar: decimalStringSchema.nullable(),
  /** USD đang nằm sổ (giá × phần chưa khớp); "0" khi bậc phía này không có lệnh nằm sổ. */
  sizeUsd: decimalStringSchema,
  /** Lần refill trong một giờ trượt, chung hai phía của bậc; trần theo cấu hình (null = không giới hạn). */
  refillsLastHour: z.number().int(),
  refillCap: z.number().int().nullable(),
  /** % mẫu trong band trong 24 giờ qua (lúc bot running và có sổ mới); null khi chưa có mẫu nào. */
  inBand24hPct: decimalStringSchema.nullable(),
  /** Số giờ (0–24) có mẫu trong cửa sổ 24 giờ: P3 dùng để ghi "since …" khi bot chạy chưa đủ 24 giờ. */
  inBandHours: z.number().int(),
  children: z.array(
    z.object({
      /** 1 = gần giá giữa nhất. */
      index: z.number().int(),
      price: decimalStringSchema,
      qty: decimalStringSchema,
      filled: decimalStringSchema,
      bps: decimalStringSchema.nullable(),
      inBand: z.boolean().nullable(),
    }),
  ),
});
export type PoolLevelStatusRow = z.infer<typeof poolLevelStatusSchema>;

/** Phần của sổ theo band × phía: USD của bot ÷ USD mọi lệnh trong band (gồm lệnh của bot). */
export const poolShareSchema = z.object({
  band: z.enum(["b1", "b2", "b3"]),
  side: z.enum(["buy", "sell"]),
  yourUsd: decimalStringSchema,
  /** null khi sổ (20 mức) không phủ hết band. */
  bookUsd: decimalStringSchema.nullable(),
  /** null khi bookUsd null / 0, hoặc sổ chưa thấy lệnh của bot (chụp lệch giờ). */
  sharePct: decimalStringSchema.nullable(),
});

export const poolStatusSchema = z.object({
  /** ISO, giờ api dựng câu trả lời. */
  at: z.string(),
  /** Giá giữa sổ Ondo còn mới (≤ 10 s); null khi không có. */
  mid: decimalStringSchema.nullable(),
  /** ISO, giờ của sổ dùng cho bps / phần của sổ; null khi không có. */
  bookAt: z.string().nullable(),
  /** ISO, lần engine ghi state gần nhất. */
  stateAt: z.string(),
  levels: z.array(poolLevelStatusSchema),
  /** Lệnh đóng post-only đang nằm sổ (chạm Max inventory). */
  closing: z.array(
    z.object({
      side: z.enum(["buy", "sell"]),
      price: decimalStringSchema,
      qty: decimalStringSchema,
      filled: decimalStringSchema,
      bps: decimalStringSchema.nullable(),
    }),
  ),
  /** Rỗng khi không có sổ mới. */
  share: z.array(poolShareSchema),
  /** Vị thế theo sổ cái của bot (base, có dấu) và giá trị USD theo giá giữa (null khi không có giá giữa). */
  inventory: decimalStringSchema,
  inventoryUsd: decimalStringSchema.nullable(),
  maxInventoryUsd: decimalStringSchema,
  /** Khối lượng, chi phí (phí + lỗ đã chốt + lỗ chưa chốt) so với ngân sách, theo state engine của lần chạy này. */
  volume: decimalStringSchema,
  cost: decimalStringSchema,
  costBudget: decimalStringSchema,
});
export type PoolStatus = z.infer<typeof poolStatusSchema>;

/** `GET /api/v1/bots/:id/pool`. `pool` null khi engine chưa ghi state (bot chưa chạy) hoặc state không đọc được. */
export const poolStatusResponseSchema = z.object({ pool: poolStatusSchema.nullable() });
export type PoolStatusResponse = z.infer<typeof poolStatusResponseSchema>;
