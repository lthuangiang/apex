import { decimalStringSchema } from "@drift/shared";
import { z } from "zod";

import { ondoBookLevelSchema, ondoSideSchema, ondoOrderStatusSchema } from "../rest/schemas";

// Schema WS Ondo Perps, chép từ api-reference/ws-spec.json (tra 2026-12-08). Spec WS không đánh dấu field bắt buộc;
// ở đây bắt buộc những field engine không thể thiếu (định danh, giá, khối lượng, trạng thái), còn lại optional. Một
// phần tử sai schema bị bỏ riêng, không làm mất cả batch (ws/client.ts).

const dec = decimalStringSchema;
const isoTime = z.string().min(1);

/** WebSocketResponse: mọi message server → client có `type`. */
export const ondoWsMessageSchema = z.object({
  type: z.enum(["pong", "loggedIn", "subscribed", "unsubscribed", "update", "error"]),
  channel: z.string().optional(),
  code: z.number().int().optional(),
  msg: z.string().optional(),
  data: z.unknown().optional(),
});
export type OndoWsMessage = z.infer<typeof ondoWsMessageSchema>;

/** BookSnapshot (`depthBooksPerps`, `topOfBooksPerps`): bản thay thế toàn bộ, không phải delta (Spot API guide mục 11). */
export const ondoWsBookSchema = z.object({
  market: z.string(),
  time: isoTime.optional(),
  bids: z.array(ondoBookLevelSchema),
  asks: z.array(ondoBookLevelSchema),
  depthLevels: z.string().optional(),
});
export type OndoWsBook = z.infer<typeof ondoWsBookSchema>;

/** Trade (`tradesPerps`). */
export const ondoWsTradeSchema = z.object({
  market: z.string(),
  price: dec,
  size: dec,
  cost: dec.optional(),
  aggressor_side: ondoSideSchema,
  time: isoTime,
  id: z.string(),
});
export type OndoWsTrade = z.infer<typeof ondoWsTradeSchema>;

/** MarkPrice (`markPricesPerps`): spec WS chỉ có `market` và `markPrice`. */
export const ondoWsMarkPriceSchema = z.object({ market: z.string(), markPrice: dec });
export type OndoWsMarkPrice = z.infer<typeof ondoWsMarkPriceSchema>;

/**
 * Order (`ordersPerps`). Khác REST: `type` chỉ `limit` / `market`, `timeInForce` có thêm `FOK`, `stopOrderType` và
 * `cancelReason` là chuỗi tự do. Giữ `type` / `timeInForce` dạng chuỗi để lệnh stop (nếu Ondo đẩy `stopMarket`)
 * không bị bỏ.
 */
export const ondoWsOrderSchema = z.object({
  orderId: z.string(),
  clientOrderId: z.string().optional(),
  parentOrderId: z.string().optional(),
  side: ondoSideSchema,
  price: dec.optional(),
  size: dec.optional(),
  market: z.string(),
  filledSize: dec.optional(),
  lastFillSize: dec.optional(),
  filledCost: dec.optional(),
  realizedPnl: dec.optional(),
  fee: dec.optional(),
  feeRebate: dec.optional(),
  status: ondoOrderStatusSchema,
  createdAt: isoTime.optional(),
  filledAt: isoTime.optional(),
  canceledAt: isoTime.optional(),
  amendedAt: isoTime.optional(),
  /** Số lần đã sửa; vắng mặt = 0. */
  version: z.number().int().min(0).optional(),
  cancelReason: z.string().optional(),
  type: z.string().optional(),
  timeInForce: z.string().optional(),
  reduceOnly: z.boolean().optional(),
  liquidationId: z.string().optional(),
  closePosition: z.boolean().optional(),
  stopOrderType: z.string().optional(),
  triggerPrice: dec.optional(),
});
export type OndoWsOrder = z.infer<typeof ondoWsOrderSchema>;

/** OrderAmend / StopOrderAmend (`orderAmendsPerps`): order hiện tại + giá trị trước khi sửa. */
export const ondoWsOrderAmendSchema = ondoWsOrderSchema.extend({
  previousSize: dec.optional(),
  previousPrice: dec.optional(),
  previousTriggerPrice: dec.optional(),
});
export type OndoWsOrderAmend = z.infer<typeof ondoWsOrderAmendSchema>;

/**
 * Fill (`fillsPerps`). `direction` để chuỗi: spec WS dùng `open long`… còn REST dùng `openLong`… (câu hỏi mở PR #673).
 */
export const ondoWsFillSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  clientOrderId: z.string().optional(),
  parentOrderID: z.string().optional(),
  market: z.string(),
  price: dec,
  size: dec,
  side: ondoSideSchema,
  direction: z.string().optional(),
  filledCost: dec.optional(),
  fee: dec.optional(),
  feeRebate: dec.optional(),
  pnl: dec.optional(),
  time: isoTime,
  isADL: z.boolean().optional(),
  adlReason: z.string().optional(),
  isMaker: z.boolean(),
});
export type OndoWsFill = z.infer<typeof ondoWsFillSchema>;

/** Position (`positionsPerps`). Spec WS: `direction` chỉ `long` / `short`; nhận thêm `neutral` như REST. */
export const ondoWsPositionSchema = z.object({
  market: z.string(),
  direction: z.enum(["long", "short", "neutral"]),
  netQuantity: dec,
  averageEntryPrice: dec.optional(),
  usedMargin: dec.optional(),
  unrealizedPnl: dec.optional(),
  markPrice: dec.optional(),
  liquidationPrice: dec.optional(),
  bankruptcyPrice: dec.optional(),
  maintenanceMargin: dec.optional(),
  notionalValue: dec.optional(),
  leverage: dec.optional(),
  netFundingSinceNeutral: dec.optional(),
  stopLossTriggerPrice: dec.optional(),
  takeProfitTriggerPrice: dec.optional(),
  returnOnEquity: dec.optional(),
});
export type OndoWsPosition = z.infer<typeof ondoWsPositionSchema>;
