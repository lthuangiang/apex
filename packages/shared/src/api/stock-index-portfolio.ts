import { z } from "zod";

import { BotState } from "../enums";
import { decimalStringSchema } from "../schemas";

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

export const indexEntrySchema = z.object({
  botId: z.uuid(),
  name: z.string(),
  state: z.enum(BotState),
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
});
export type IndexEntry = z.infer<typeof indexEntrySchema>;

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

export const stockIndexPortfolioResponseSchema = z.object({
  indexes: z.array(indexEntrySchema),
  stocks: z.array(stockAggregateSchema),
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
