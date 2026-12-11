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
   * Là số "Moved together X% of the time"; chỉ hiển thị phụ, không dùng để xếp.
   */
  together: decimalStringSchema,
  /** Hệ số tương quan Pearson của lợi nhuận nến 1h, −1..1, chuỗi thập phân. */
  correlation: decimalStringSchema,
  /** Số giờ hai market cùng có dữ liệu (mẫu của `correlation`). */
  hours: z.number().int().nonnegative(),
});
export type HedgePair = z.infer<typeof hedgePairSchema>;

export const hedgePairsSchema = z.object({
  venue: z.enum(["sodex", "ondo"]),
  /** Cửa sổ đo (ngày); nến 1h. */
  windowDays: z.number().int().positive(),
  /** Market Perps đang giao dịch của sàn (cho ô chọn cặp và bảng leg). */
  markets: z.array(hedgeMarketSchema),
  /**
   * Cặp xếp theo `correlation` giảm dần (S14; hoà thì `together`); bỏ cặp có dưới 200 giờ cả hai cùng biến động. Rỗng khi
   * chưa đủ dữ liệu.
   */
  pairs: z.array(hedgePairSchema),
  /** Lúc tính (ISO). */
  asOf: z.string(),
});
export type HedgePairs = z.infer<typeof hedgePairsSchema>;

// Trading Agent của bot Hedge `one_exchange` (bản phác docs/mockups/hedge màn F, #714): `GET /api/v1/bots/:id/hedge`. Chỉ
// chủ bot thuộc role team khi `HEDGE_ENABLED` bật; ngoài ra 404. Số đọc từ state engine đã lưu (`bot_runtime`): sổ cái của
// từng leg cập nhật theo fill thật, nên volume / phí / PnL là số đo, không ước lượng. Thiếu dữ liệu thì null.

export const HEDGE_PHASES = [
  "idle",
  "entering",
  "holding",
  "exiting",
  "unwinding",
  "halted",
  "stopped",
] as const;

/** Lý do chọn chiều của vòng (`HedgeSideWhy` của packages/strategies). */
export const HEDGE_SIDE_WHY = [
  "funding_lower",
  "funding_tie",
  "funding_missing",
  "random",
  "fixed",
  "price_higher",
  "price_tie",
] as const;

export const hedgeLegViewSchema = z.object({
  market: z.string(),
  /** Sàn của leg: `one_exchange` cả hai leg cùng sàn; `two_exchanges` leg A SoDEX, leg B Ondo Perps (H6e #730). */
  venue: z.enum(["sodex", "ondo"]),
  /** null khi leg đang phẳng. */
  side: z.enum(["long", "short"]).nullable(),
  /** Giá trị vị thế theo giá vào (USDC, |khối lượng| × giá vào trung bình). "0" khi phẳng. */
  sizeUsdc: decimalStringSchema,
  entry: decimalStringSchema.nullable(),
  stopLoss: decimalStringSchema.nullable(),
  takeProfit: decimalStringSchema.nullable(),
  /** Funding hiện tại (tỷ lệ thô mỗi kỳ) engine đọc gần nhất. */
  fundingRate: decimalStringSchema.nullable(),
  /**
   * Khoảng tới giá thanh lý còn lại, % khoảng lúc vào (100 = như lúc vào, 0 = chạm giá thanh lý): cùng đơn vị với "Low
   * margin guard" (PM, review #723).
   */
  liquidationRoomPct: decimalStringSchema.nullable(),
  /** Lãi chưa chốt theo giá gần nhất, trước phí. */
  unrealizedPnl: decimalStringSchema.nullable(),
  /**
   * Vị thế thật trên sàn engine đọc gần nhất (`positionSync`), khác sổ cái ở trên: `sizeUsdc` = |khối lượng| × giá vào của
   * sàn, `at` = lúc đọc (ISO). null khi engine chưa đọc lần nào. Cảnh báo lệch leg (màn E) render từ đây.
   */
  real: z
    .object({
      side: z.enum(["long", "short"]).nullable(),
      sizeUsdc: decimalStringSchema,
      at: z.string(),
    })
    .nullable(),
});
export type HedgeLegView = z.infer<typeof hedgeLegViewSchema>;

export const hedgeRoundViewSchema = z.object({
  round: z.number().int(),
  /** Market Long / Short của vòng. */
  long: z.string(),
  short: z.string(),
  why: z.enum(HEDGE_SIDE_WHY),
  heldMs: z.number().int().nullable(),
  volume: decimalStringSchema,
  fees: decimalStringSchema,
  net: decimalStringSchema,
  /** Vì sao vòng kết thúc sớm (câu Decisions của engine, tiếng Anh); null = đóng theo phần như thường. */
  ended: z.string().nullable(),
});
export type HedgeRoundView = z.infer<typeof hedgeRoundViewSchema>;

export const hedgeViewSchema = z.object({
  /** Chế độ của config (`two_exchanges`: màn D, H6e #730). */
  mode: z.enum(["one_exchange", "two_exchanges"]),
  phase: z.enum(HEDGE_PHASES),
  /** Vòng hiện tại (0 = chưa vòng nào). */
  round: z.number().int().nonnegative(),
  sides: z.enum(["funding", "random", "fixed"]),
  /** Lý do chọn chiều của vòng hiện tại; null trước vòng đầu. */
  sidesWhy: z.enum(HEDGE_SIDE_WHY).nullable(),
  /** Market đang Long trong vòng hiện tại; null khi chưa chọn. */
  longMarket: z.string().nullable(),
  /** Phần đang vào / ra; null khi không có. */
  slice: z
    .object({
      dir: z.enum(["in", "out"]),
      index: z.number().int().positive(),
      of: z.number().int().nonnegative(),
      tries: z.number().int().nonnegative(),
      maxTries: z.number().int().positive(),
    })
    .nullable(),
  slicesPlanned: z.number().int().nonnegative(),
  /** Size mỗi leg của config (USDC): cột "Filled x / size" của màn D. */
  sizeUsdc: decimalStringSchema,
  /**
   * Chỉ `two_exchanges` (null ở `one_exchange`): giá hai sàn lệch nhau bao nhiêu % (|SoDEX − Ondo| / giá nhỏ hơn, giá engine
   * đọc gần nhất), giới hạn `maxGapPct` của config, và engine có đang chờ vì lệch quá giới hạn không (màn E "Waiting: prices
   * too far apart.", bot vẫn running).
   */
  gap: z
    .object({
      pct: decimalStringSchema.nullable(),
      limitPct: decimalStringSchema,
      waiting: z.boolean(),
    })
    .nullable(),
  /**
   * Chỉ `two_exchanges`: sàn và nguyên nhân của lần pause `HEDGE_VENUE_DOWN` gần nhất (`rest` / `price`: không trả lời 30 s,
   * `ws`: mất kết nối lệnh trực tiếp). null khi chưa có lần nào (hoặc state ghi trước H6e). UI chỉ dùng khi bot đang pause
   * vì lý do này.
   */
  venueDown: z
    .object({ venue: z.enum(["sodex", "ondo"]), cause: z.enum(["rest", "price", "ws"]) })
    .nullable(),
  /**
   * Chỉ `two_exchanges` (DEC-444): bot vẫn running nhưng đang chờ một sàn không phản hồi (màn D / E "Waiting: {venue} is
   * not responding."), từ lúc `since` (ISO). null / thiếu khi không chờ.
   */
  venueWaiting: z
    .object({
      venue: z.enum(["sodex", "ondo"]),
      cause: z.enum(["rest", "price", "ws"]),
      since: z.string(),
    })
    .nullable()
    .optional(),
  /** Giữ vòng: lúc bắt đầu giữ và lúc sẽ đóng (ISO); null ngoài lúc giữ. */
  holdStartedAt: z.string().nullable(),
  holdUntil: z.string().nullable(),
  /** Thời gian giữ ngẫu nhiên của config (phút): "closes in" hiện khoảng như bản phác, không lộ mốc đã bốc. */
  holdMinMin: z.number().int().nonnegative(),
  holdMaxMin: z.number().int().nonnegative(),
  /** "Close early at" của config (USDC, DEC-441); thiếu / null = tắt, giữ đủ thời gian. */
  earlyCloseUsdc: decimalStringSchema.nullable().optional(),
  /** "Low margin guard" của config (% khoảng thanh lý lúc vào); cùng đơn vị với `liquidationRoomPct`. */
  marginGuardPct: decimalStringSchema,
  /**
   * Lúc engine ghi state lần cuối (ISO); null khi không biết. Khi bot không chạy, uPnL / Net / Funding / To liquidation là
   * số tại mốc này.
   */
  stateAt: z.string().nullable(),
  /** Hai leg theo thứ tự A, B. */
  legs: z.array(hedgeLegViewSchema),
  totals: z.object({
    /** Volume đã khớp (USDC, cả 2 leg, vào và ra). */
    volume: decimalStringSchema,
    fees: decimalStringSchema,
    /** PnL ròng sau phí và funding, gồm phần chưa chốt; null khi thiếu giá của leg đang mở. */
    net: decimalStringSchema.nullable(),
    /** −net / volume × 1,000,000 (âm = lãi); null khi chưa có volume hoặc thiếu net. */
    costPerMillion: decimalStringSchema.nullable(),
    targetVolume: decimalStringSchema.nullable(),
    maxLoss: decimalStringSchema,
  }),
  /** Các vòng gần nhất, mới nhất trước (tối đa 20; lịch sử đầy đủ ở Decisions). */
  rounds: z.array(hedgeRoundViewSchema),
});
export type HedgeView = z.infer<typeof hedgeViewSchema>;

/** `view` null khi bot chưa có state engine (chưa chạy lần nào). */
export const hedgeViewResponseSchema = z.object({ view: hedgeViewSchema.nullable() });
export type HedgeViewResponse = z.infer<typeof hedgeViewResponseSchema>;

// Market cho Hedge `two_exchanges` (màn B, H6e #730): `GET /api/v1/team/hedge/two-markets`. Chỉ tài sản niêm yết trên cả
// SoDEX và Ondo Perps (`hedgePairMarkets`, DEC-439 Q1), kèm phí / đòn bẩy / funding của từng sàn và giá gần nhất của từng
// sàn. Chỉ role team khi `HEDGE_ENABLED` và `ONDO_ENABLED` bật; ngoài ra 404. Thiếu giá thì null ("Not available").

export const hedgeLastPriceSchema = z.object({
  price: decimalStringSchema,
  /** Lúc của giá (ISO). */
  at: z.string(),
});

export const hedgeTwoMarketSchema = z.object({
  /** `BASE-QUOTE` chung (ví dụ "ETH-USD"). */
  asset: z.string(),
  sodex: hedgeMarketSchema,
  ondo: hedgeMarketSchema,
  sodexLast: hedgeLastPriceSchema.nullable(),
  ondoLast: hedgeLastPriceSchema.nullable(),
});
export type HedgeTwoMarket = z.infer<typeof hedgeTwoMarketSchema>;

export const hedgeTwoMarketsSchema = z.object({
  markets: z.array(hedgeTwoMarketSchema),
  asOf: z.string(),
});
export type HedgeTwoMarkets = z.infer<typeof hedgeTwoMarketsSchema>;
