import { z } from "zod";

import { BotState } from "../enums";
import { decimalStringSchema, isoDateTimeSchema } from "../schemas";

// Stock Index summary trong Portfolio › My Wealth (#632, DEC-413).
// Endpoint: GET /api/v1/portfolio/stock-indexes (cần đăng nhập).
// Quy tắc 8: trường không tính được → null (không bao giờ 0).

export const stockHoldingSchema = z.object({
  /** Mã cổ phiếu không có tiền tố v (`NVDA`). */
  ticker: z.string(),
  /** Số lượng đang giữ (string thập phân). */
  holding: decimalStringSchema,
  /** Tỉ trọng mục tiêu (0–100). */
  targetPct: z.number(),
  /** Giá vốn trung bình; null nếu không dựng được (holdings = 0 hoặc không có dữ liệu). */
  avgCost: decimalStringSchema.nullable(),
  /** Tổng giá vốn (gồm phí mua) của số đang giữ; null khi bot không có sổ giá vốn (#615) hoặc không giữ gì. */
  costHeld: decimalStringSchema.nullable().default(null),
  /** Giá spot gần nhất; null nếu chưa có. */
  price: decimalStringSchema.nullable(),
  /** Giá trị hiện tại = holding × price; null nếu thiếu price. */
  value: decimalStringSchema.nullable(),
});
export type StockHolding = z.infer<typeof stockHoldingSchema>;

export const indexNextActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("rebalance"), threshold: z.number() }),
  z.object({
    type: z.literal("buy"),
    /** Lúc mua kế tiếp (ms, `nextBuyAt` của kế hoạch mua #615). */
    at: z.number(),
    /** Số tiền mỗi lần mua (`buyPlan.amountPerBuy`). */
    amount: decimalStringSchema,
    /** Lần mua kế tiếp là lần thứ mấy (1-based) trên `buyCount`. */
    buyNumber: z.number().int(),
    buyCount: z.number().int(),
    /** Nhịp của kế hoạch mua (`buyPlan.frequency`). */
    frequency: z.enum(["daily", "weekly", "monthly"]),
  }),
]);
export type IndexNextAction = z.infer<typeof indexNextActionSchema>;

/**
 * Quy tắc của index (DEC-417), chép từ config S6 đang dùng + tiến độ trong state. Field không có trong config / state → null
 * (quy tắc 8), không bao giờ đoán.
 */
export const indexRulesSchema = z.object({
  /** `threshold` / `schedule` / `new_money` / `never` (config `rebalanceWhen`). */
  rebalanceWhen: z.enum(["threshold", "schedule", "new_money", "never"]),
  /** Ngưỡng lệch (%) khi `threshold`; null ở chế độ khác. */
  thresholdPct: z.number().nullable(),
  /** Chu kỳ lịch khi `schedule`; null khi config dùng `scheduleHours` cũ hoặc chế độ khác. */
  schedule: z.enum(["daily", "weekly", "monthly"]).nullable(),
  /** Kế hoạch mua theo lịch (#615); null khi bot mua một lần lúc start. */
  buyPlan: z
    .object({
      amount: decimalStringSchema,
      frequency: z.enum(["daily", "weekly", "monthly"]),
      /** 0 = Chủ nhật … 6 = Thứ bảy (weekly); null = mặc định của lịch (thứ Hai). */
      dayOfWeek: z.number().int().nullable(),
      /** 1–28 (monthly); null = mặc định (ngày 1). */
      dayOfMonth: z.number().int().nullable(),
      /** `HH:mm` theo `timeZone`. */
      time: z.string(),
      timeZone: z.string(),
      buyCount: z.number().int(),
      /** Số lần mua đã tới kỳ (state `buysDone`); null khi state chưa có. */
      buysDone: z.number().int().nullable(),
    })
    .nullable(),
  /** Ngân sách kế hoạch mua chưa tới kỳ (state `reserve`); null khi bot không có kế hoạch mua hoặc state chưa có. */
  reserve: decimalStringSchema.nullable(),
});
export type IndexRules = z.infer<typeof indexRulesSchema>;

export const indexEntrySchema = z.object({
  botId: z.uuid(),
  name: z.string(),
  state: z.enum(BotState),
  /** "Sell and stop" đang chạy (DEC-409): `stopping` + closeOnStop; UI hiện "Selling…" theo backend (quy tắc 6). */
  selling: z.boolean().default(false),
  stocks: z.array(stockHoldingSchema),
  /** Tổng giá trị danh mục; null nếu thiếu giá bất kỳ mã nào. */
  value: decimalStringSchema.nullable(),
  /** "Put in": investment trừ ngân sách kế hoạch mua chưa tới kỳ (`reserve`, #615). */
  cost: decimalStringSchema,
  /** Tổng phí đã trả. */
  feesTotal: decimalStringSchema,
  /** Lãi/lỗ = value - cost (đã gồm phí); null nếu value null. */
  result: decimalStringSchema.nullable(),
  /** Hành động kế tiếp của bot; null nếu không xác định. */
  nextAction: indexNextActionSchema.nullable(),
  /** Tiền mặt trong bot (state `cash`); null khi state chưa có (DEC-417). */
  cash: decimalStringSchema.nullable().default(null),
  /** Quy tắc của index (DEC-417); null ở client cũ / config không đọc được. */
  rules: indexRulesSchema.nullable().default(null),
  /** Lần rebalance gần nhất (không tính lần phân bổ đầu); null khi chưa có (DEC-417). */
  lastRebalanceAt: isoDateTimeSchema.nullable().default(null),
});
export type IndexEntry = z.infer<typeof indexEntrySchema>;

/**
 * Một mã của index đã dừng (DEC-417): số giữ lúc dừng theo sổ bot (`holding`, giá / giá trị theo giá spot mới nhất) và
 * `spotNow` = số dư Spot thật đọc từ SoDEX (chỉ đọc); đọc lỗi hoặc không biết coin của market → null ("Not available").
 */
export const stoppedStockSchema = stockHoldingSchema.extend({
  spotNow: decimalStringSchema.nullable(),
  /**
   * #647: `spotNow` > 0 nhưng dưới mức lệnh tối thiểu của market SoDEX (`spotNow < minQuantity` hoặc
   * `spotNow × price < minNotional`) nên không bán được. false = bán được; null khi `spotNow` = 0 hoặc thiếu `spotNow`,
   * giá hay quy tắc market (không đoán).
   */
  belowMinOrder: z.boolean().nullable().default(null),
});
export type StoppedStock = z.infer<typeof stoppedStockSchema>;

/**
 * Bot Stock Index đã dừng (DEC-414, sửa bởi DEC-417): sau Stop DeskLabs không còn giao dịch các mã này (người dùng có thể
 * bán trên SoDEX), nên không cộng vào tổng hay look-through. Từ DEC-417 có bảng từng mã + số dư Spot thật.
 */
export const stoppedIndexSchema = z.object({
  botId: z.uuid(),
  name: z.string(),
  /** Mã cổ phiếu trong rổ (không có tiền tố v). */
  tickers: z.array(z.string()),
  /** Lúc dừng (sự kiện "Stopped" gần nhất); null khi không biết. */
  stoppedAt: isoDateTimeSchema.nullable(),
  /** Số mã còn giữ (> 0) lúc dừng, theo sổ của bot. 0 = đã bán hết ("Sold"). */
  holdingsAtStop: z.number().int().nonnegative(),
  /** Bảng từng mã lúc dừng + `spotNow` (DEC-417). */
  stocks: z.array(stoppedStockSchema).default([]),
  /** Tiền mặt trong bot lúc dừng (state `cash`); null khi state chưa có. */
  cash: decimalStringSchema.nullable().default(null),
  rules: indexRulesSchema.nullable().default(null),
  lastRebalanceAt: isoDateTimeSchema.nullable().default(null),
});
export type StoppedIndex = z.infer<typeof stoppedIndexSchema>;

export const stockAggregateSchema = z.object({
  /** Mã cổ phiếu không có tiền tố v (`NVDA`). */
  ticker: z.string(),
  /** Tên công ty (`NVIDIA`). */
  name: z.string(),
  /** Tên các bot chứa mã này. */
  inIndexes: z.array(z.string()),
  /** Tổng số lượng qua mọi index. */
  quantity: decimalStringSchema,
  /** Giá spot gần nhất; null nếu chưa có. */
  price: decimalStringSchema.nullable(),
  /** Tổng giá trị = quantity × price; null nếu thiếu price. */
  value: decimalStringSchema.nullable(),
  /** Giá vốn trung bình gộp; null nếu không tính được. */
  avgCost: decimalStringSchema.nullable(),
  /** Lãi/lỗ chưa chốt = value - avgCost × quantity; null nếu thiếu giá hoặc avgCost. */
  result: decimalStringSchema.nullable(),
  /** % trên tổng giá trị cổ phiếu (không tính tiền mặt của bot); null nếu thiếu giá. */
  sharePct: z.number().nullable(),
});
export type StockAggregate = z.infer<typeof stockAggregateSchema>;

/**
 * Một dòng Activity của index (DEC-417), từ nhật ký của bot (`bot_events`): bật / tạm dừng / dừng, lần phân bổ đầu,
 * rebalance, lần mua theo kế hoạch xong, hết kế hoạch mua.
 */
export const indexActivitySchema = z.object({
  botId: z.uuid(),
  name: z.string(),
  at: isoDateTimeSchema,
  kind: z.enum(["running", "paused", "stopped", "initial", "rebalanced", "buy", "planFinished"]),
  /** Tiền đã chi (gồm phí) của lần mua, theo nhật ký bot; null ở dòng khác hoặc khi không đọc được. */
  amount: decimalStringSchema.nullable(),
});
export type IndexActivity = z.infer<typeof indexActivitySchema>;

export const stockIndexPortfolioResponseSchema = z.object({
  /** Index đang được theo dõi (mọi trạng thái trừ stopped / draft / archived). */
  indexes: z.array(indexEntrySchema),
  /** Index đã dừng: danh sách riêng, không vào tổng hay look-through (DEC-414). */
  stopped: z.array(stoppedIndexSchema).default([]),
  stocks: z.array(stockAggregateSchema),
  /** Activity của mọi index (đang chạy và đã dừng), mới nhất trước, tối đa 50 dòng (DEC-417). */
  activity: z.array(indexActivitySchema).default([]),
  total: z.object({
    /** Tổng value qua mọi index; null nếu bất kỳ index nào null. */
    value: decimalStringSchema.nullable(),
    /** Tổng investment qua mọi index. */
    cost: decimalStringSchema,
    /** Tổng lãi/lỗ; null nếu value null. */
    result: decimalStringSchema.nullable(),
    /** Tổng phí qua mọi index. */
    feesTotal: decimalStringSchema,
  }),
});
export type StockIndexPortfolioResponse = z.infer<typeof stockIndexPortfolioResponseSchema>;
