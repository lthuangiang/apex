import { decimalStringSchema } from "@drift/shared";
import { z } from "zod";

import { ONDO_BATCH_MAX, ONDO_CLIENT_ORDER_ID_PATTERN, ONDO_PERPS_MARKET_PATTERN } from "../config";

// Schema REST Ondo Perps, chép từ OpenAPI chính thức (api-reference/rest-spec.json, tra 2026-12-08). Field bắt buộc
// theo `required` của spec; field khác optional. Không thêm field ngoài spec, trừ chỗ ghi rõ "quan sát" (đã thấy trên
// sandbox, spec chưa có). Field thừa Ondo gửi thêm bị bỏ qua (zod object mặc định).

const dec = decimalStringSchema;
const isoTime = z.string().min(1);

export const ondoSideSchema = z.enum(["buy", "sell"]);
export type OndoSide = z.infer<typeof ondoSideSchema>;

/** GenericResponse: `{success, error?, error_code?, deprecated?}`; `result` tuỳ endpoint. */
export const ondoEnvelopeSchema = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  error_code: z.string().optional(),
  deprecated: z.string().optional(),
});
export type OndoEnvelope = z.infer<typeof ondoEnvelopeSchema>;

/** PageInfo. */
export const ondoPageInfoSchema = z.object({
  prevCursor: z.string().optional(),
  nextCursor: z.string().optional(),
});

// --- Public ---------------------------------------------------------------------------------------------------

/** `GET /status` → StatusResult. `serverTime` (Unix ms) có trên sandbox nhưng chưa có trong spec (quan sát). */
export const ondoStatusSchema = z.object({
  marketStatus: z.string().optional(),
  serverTime: z.number().int().positive().optional(),
});

/** PerpsTradingPair.marginInfo[]. */
export const ondoMarginBracketSchema = z.object({
  positionBracketUsd: dec.optional(),
  maxLeverage: dec.optional(),
  maintenanceMarginRate: dec.optional(),
  maintenanceAmount: dec.optional(),
});

/** PerpsTradingPair (không có field bắt buộc trong spec; `market` và hai increment là tối thiểu để giao dịch). */
export const ondoPerpsTradingPairSchema = z.object({
  market: z.string().regex(ONDO_PERPS_MARKET_PATTERN),
  baseIncrement: dec,
  quoteIncrement: dec,
  longName: z.string().optional(),
  tags: z.array(z.string()).optional(),
  disabled: z.boolean().optional(),
  defaultLeverage: dec.optional(),
  marginInfo: z.array(ondoMarginBracketSchema).optional(),
  makerFee: dec.optional(),
  takerFee: dec.optional(),
  fundingRateCap: dec.optional(),
  fundingRateMultiplier: dec.optional(),
});
export type OndoPerpsTradingPair = z.infer<typeof ondoPerpsTradingPairSchema>;

/** `GET /v1/markets` → MarketsResult (chỉ phần Perps; Spot và tokenConfig không dùng). */
export const ondoMarketsSchema = z.object({
  perps: z.object({ tradingPairs: z.array(z.unknown()).optional() }).optional(),
});

/** BookLevel: `[price, quantity]`. */
export const ondoBookLevelSchema = z.tuple([dec, dec]);

/** `GET /v1/perps/depth` → ApiBookSnapshot. */
export const ondoBookSnapshotSchema = z.object({
  market: z.string(),
  time: isoTime,
  bids: z.array(ondoBookLevelSchema),
  asks: z.array(ondoBookLevelSchema),
});
export type OndoBookSnapshot = z.infer<typeof ondoBookSnapshotSchema>;

/** `GET /v1/perps/trades` → ApiTrade[]. */
export const ondoTradeSchema = z.object({
  market: z.string(),
  price: dec,
  size: dec,
  cost: dec,
  aggressor_side: ondoSideSchema,
  time: isoTime,
  id: z.string(),
});
export type OndoTrade = z.infer<typeof ondoTradeSchema>;

/** `GET /v1/perps/mark_prices` → map market → MarkPrice. */
export const ondoMarkPriceSchema = z.object({
  market: z.string(),
  pair: z.object({ base: z.string().optional(), quote: z.string().optional() }),
  price: dec,
  markPrice: dec,
  oraclePrice: dec,
  lastExternalPrice: dec,
  lastUpdatedTime: isoTime,
});
export type OndoMarkPrice = z.infer<typeof ondoMarkPriceSchema>;

/**
 * `GET /v1/perps/contracts` → Contract[] (public). Chỉ giữ field marketdata dùng. `isClosed` (spec: "If true, the
 * underlying market is currently closed (e.g. outside trading hours for equities)") không bắt buộc trong spec: vắng =
 * không biết, không suy ra.
 */
export const ondoContractSchema = z.object({
  market: z.string(),
  disabled: z.boolean(),
  isClosed: z.boolean().optional(),
});
export type OndoContract = z.infer<typeof ondoContractSchema>;

// --- Private --------------------------------------------------------------------------------------------------

/** `GET /v1/account` → AccountInfo (chỉ phần engine cần; field còn lại bị bỏ qua). */
export const ondoAccountSchema = z.object({
  accountID: z.string(),
  identifier: z.string(),
  authType: z.enum(["web3", "web2:email_pass", "web2:google", "unknown"]),
  accountState: z.enum(["open", "disabled", "offboarding", "closed"]),
  disabledFunctionality: z
    .object({ disablePerps: z.boolean().optional(), disableAPIKeys: z.boolean().optional() })
    .optional(),
});
export type OndoAccount = z.infer<typeof ondoAccountSchema>;

/** `GET /v1/perps/balance` → MarginAccountBalanceSummary. */
export const ondoBalanceSchema = z.object({
  walletBalance: dec,
  realizedPnl: dec,
  unrealizedPnl: dec,
  marginBalance: dec,
  usedMargin: dec,
  availableMargin: dec,
  withdrawableMargin: dec,
  maintenanceMarginRequirement: dec,
  totalMaintenanceMargin: dec,
  marginRatio: dec,
  leverage: dec,
  underLiquidation: z.boolean(),
  totalFundingPayments: dec,
  totalTradingFees: dec,
  totalPnL: dec,
  netInvested: dec.optional(),
});
export type OndoBalance = z.infer<typeof ondoBalanceSchema>;

/** `GET /v1/perps/positions` → ApiPosition[]. */
export const ondoPositionSchema = z.object({
  market: z.string(),
  direction: z.enum(["long", "short", "neutral"]),
  netQuantity: dec,
  averageEntryPrice: dec,
  usedMargin: dec,
  unrealizedPnl: dec,
  markPrice: dec,
  liquidationPrice: dec,
  bankruptcyPrice: dec,
  maintenanceMargin: dec,
  notionalValue: dec,
  leverage: dec,
  netFundingSinceNeutral: dec,
  returnOnEquity: dec,
  stopLossTriggerPrice: dec.optional(),
  takeProfitTriggerPrice: dec.optional(),
});
export type OndoPosition = z.infer<typeof ondoPositionSchema>;

export const ondoOrderStatusSchema = z.enum([
  "open",
  "fullyfilled",
  "canceled",
  "pending",
  "untriggered",
]);
export type OndoOrderStatus = z.infer<typeof ondoOrderStatusSchema>;

/**
 * ApiOrder. `cancelReason` để `string`: mô tả trong spec liệt kê giá trị chữ thường khác với enum, nên không ép enum
 * (một lý do mới không được làm hỏng cả response). `version` vắng mặt nghĩa là 0 (spec).
 */
export const ondoOrderSchema = z.object({
  orderId: z.string(),
  clientOrderId: z.string().optional(),
  parentOrderId: z.string().optional(),
  side: ondoSideSchema,
  price: dec,
  size: dec,
  market: z.string(),
  filledSize: dec,
  lastFillSize: dec,
  filledCost: dec,
  realizedPnl: dec.optional(),
  fee: dec,
  feeRebate: dec.optional(),
  status: ondoOrderStatusSchema,
  createdAt: isoTime,
  filledAt: isoTime.optional(),
  canceledAt: isoTime.optional(),
  amendedAt: isoTime.optional(),
  version: z.number().int().min(0).optional(),
  cancelReason: z.string().optional(),
  type: z.enum(["limit", "market", "stopMarket", "takeProfitMarket"]),
  timeInForce: z.enum(["GTC", "IOC"]).optional(),
  reduceOnly: z.boolean().optional(),
  liquidationId: z.string().optional(),
  closePosition: z.boolean().optional(),
  stopOrderType: z.enum(["stopLoss", "takeProfit"]).optional(),
  triggerPrice: dec.optional(),
});
export type OndoOrder = z.infer<typeof ondoOrderSchema>;

/**
 * Lệnh stop (TP / SL) trả về từ Amend Stop Order: ví dụ trong spec không có `size` (stop đóng cả vị thế không có size
 * riêng), dù ApiOrder ghi `size` là bắt buộc. Chỉ nới `size` ở đây.
 */
export const ondoStopOrderSchema = ondoOrderSchema.extend({ size: dec.optional() });
export type OndoStopOrderState = z.infer<typeof ondoStopOrderSchema>;

/**
 * ApiFill. `direction` để chuỗi: enum REST ghi `openLong`… nhưng ví dụ của chính endpoint này (và spec WS) dùng
 * `open long`… (câu hỏi mở PR #673). Engine không dùng field này để tính toán.
 */
export const ondoFillSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  clientOrderId: z.string().optional(),
  parentOrderID: z.string().optional(),
  market: z.string(),
  price: dec,
  size: dec,
  side: ondoSideSchema,
  direction: z.string().optional(),
  filledCost: dec,
  fee: dec,
  feeRebate: dec.optional(),
  pnl: dec.optional(),
  time: isoTime,
  isMaker: z.boolean(),
  isADL: z.boolean().optional(),
});
export type OndoFill = z.infer<typeof ondoFillSchema>;

/** BatchAddOrderRes: có thể thành công một phần (spec: "Some orders may succeed while others fail"). */
export const ondoBatchPlaceResultSchema = z.object({
  // Ondo có thể trả `null` thay cho mảng rỗng: coi như không có.
  addedOrders: z.array(ondoOrderSchema).nullish(),
  failedOrders: z
    .array(
      z.object({
        order: z.object({ clientOrderId: z.string().nullish() }).nullish(),
        error: z.string().nullish(),
        errorCode: z.string().nullish(),
      }),
    )
    .nullish(),
});
export type OndoBatchPlaceResult = z.infer<typeof ondoBatchPlaceResultSchema>;

/** BatchCancelResult. */
export const ondoBatchCancelResultSchema = z.object({
  successfulCancels: z.array(ondoOrderSchema).nullish(),
  failedCancels: z
    .array(z.object({ orderId: z.string().nullish(), errorCode: z.string().nullish() }))
    .nullish(),
});
export type OndoBatchCancelResult = z.infer<typeof ondoBatchCancelResultSchema>;

/** ApiStopOrders (Set Stop Order). */
export const ondoStopOrdersSchema = z.object({
  orderId: z.string().optional(),
  clientOrderId: z.string().optional(),
  market: z.string(),
  positionDirection: z.enum(["long", "short", "neutral"]),
  stopLoss: dec.nullable().optional(),
  takeProfit: dec.nullable().optional(),
});
export type OndoStopOrders = z.infer<typeof ondoStopOrdersSchema>;

/** ApiLeverage. */
export const ondoLeverageSchema = z.object({ market: z.string(), leverage: dec });
export type OndoLeverage = z.infer<typeof ondoLeverageSchema>;

/**
 * ApiKeyInfo. `scopes` giữ enum chặt của spec (`trade`, `transfer`): scope lạ làm parse lỗi, nghĩa là P3 từ chối key
 * thay vì nhận nhầm (DEC-421: key có `transfer` bị từ chối).
 */
export const ondoApiKeySchema = z.object({
  keyId: z.string(),
  name: z.string(),
  createdAt: isoTime,
  scopes: z.array(z.enum(["trade", "transfer"])),
  whitelistedIPs: z.array(z.string()).optional(),
});
export type OndoApiKey = z.infer<typeof ondoApiKeySchema>;

// --- Request ---------------------------------------------------------------------------------------------------

const clientOrderIdSchema = z.string().regex(ONDO_CLIENT_ORDER_ID_PATTERN);
export const ondoMarketSchema = z.string().regex(ONDO_PERPS_MARKET_PATTERN);
const marketSchema = ondoMarketSchema;

/**
 * AddOrderReq (phần engine dùng). `builderCode` có trong spec nhưng DeskLabs không dùng (DEC-421: không gắn builder code
 * Ondo); để sẵn kiểu, không bao giờ tự điền. Không có `quoteSize`, `takeProfit`, `stopLoss`.
 */
export const ondoPlaceOrderSchema = z
  .object({
    market: marketSchema,
    side: ondoSideSchema,
    type: z.enum(["limit", "market"]).optional(),
    price: dec.optional(),
    size: dec,
    timeInForce: z.enum(["GTC", "IOC"]).optional(),
    postOnly: z.boolean().optional(),
    reduceOnly: z.boolean().optional(),
    clientOrderId: clientOrderIdSchema.optional(),
    builderCode: z
      .object({ code: z.string().min(1), feeRateBpsFractional: z.number().positive().optional() })
      .optional(),
  })
  .strict()
  .refine((o) => o.type === "market" || o.price !== undefined, {
    message: "Limit orders need a price",
  })
  .refine((o) => o.type !== "market" || (o.price === undefined && o.timeInForce === undefined), {
    message: "Market orders take no price or timeInForce",
  });
export type OndoPlaceOrder = z.infer<typeof ondoPlaceOrderSchema>;

export const ondoBatchPlaceSchema = z.array(ondoPlaceOrderSchema).min(1).max(ONDO_BATCH_MAX);

/** AmendOrderReq: `size`, `price` hoặc cả hai, kèm `version` hiện tại. */
export const ondoAmendOrderSchema = z
  .object({
    size: dec.optional(),
    price: dec.optional(),
    version: z.number().int().min(0),
    postOnly: z.boolean().optional(),
  })
  .strict()
  .refine((a) => a.size !== undefined || a.price !== undefined, {
    message: "Send size, price or both",
  });
export type OndoAmendOrder = z.infer<typeof ondoAmendOrderSchema>;

/** SetStopOrderReq (không có builderCode). */
export const ondoSetStopOrderSchema = z
  .object({
    market: marketSchema,
    positionDirection: z.enum(["long", "short"]),
    type: z.enum(["stopLoss", "takeProfit"]),
    triggerPrice: dec,
    quantity: dec.optional(),
    clientOrderId: clientOrderIdSchema.optional(),
  })
  .strict();
export type OndoSetStopOrder = z.infer<typeof ondoSetStopOrderSchema>;

/** AmendStopOrderReq. */
export const ondoAmendStopOrderSchema = z
  .object({
    triggerPrice: dec.optional(),
    quantity: dec.optional(),
    version: z.number().int().min(0),
  })
  .strict()
  .refine((a) => a.triggerPrice !== undefined || a.quantity !== undefined, {
    message: "Send triggerPrice, quantity or both",
  });
export type OndoAmendStopOrder = z.infer<typeof ondoAmendStopOrderSchema>;

/** SetLeverageReq: số nguyên dương dạng chuỗi. */
export const ondoSetLeverageSchema = z
  .object({ market: marketSchema, leverage: z.string().regex(/^[1-9]\d*$/) })
  .strict();
export type OndoSetLeverage = z.infer<typeof ondoSetLeverageSchema>;

/** Tham chiếu một lệnh: order ID nội bộ hoặc client order ID (path `client:{id}`). */
export type OndoOrderRef = { orderId: string } | { clientOrderId: string };

const orderIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** Đoạn path của một lệnh. Kiểm tra ký tự để path đã ký không cần percent-encode. */
export function orderRefSegment(ref: OndoOrderRef): string {
  if ("orderId" in ref) return orderIdSchema.parse(ref.orderId);
  return `client:${clientOrderIdSchema.parse(ref.clientOrderId)}`;
}
