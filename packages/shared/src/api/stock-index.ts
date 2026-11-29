import { z } from "zod";

import { decimalStringSchema, isoDateTimeSchema } from "../schemas";

import { BOOK_STATUSES, BookStatus, marketDepthSchema } from "./us-market";

// Stock Index bản đầu (#613, DEC-406 mục 2, DEC-407): `GET /api/v1/markets/stocks` trả các cổ phiếu token đang có trên
// spot SoDEX (không lấy từ perps), kèm giá, trạng thái sổ, sổ 10 mức mỗi phía và luật lệnh. Cách nhận diện cổ phiếu ở
// `../stock-tokens`. Không bịa số (quy tắc 8): trường không đọc được là null, web hiện "Not provided"; không bao giờ "0".

/** Cache của `GET /api/v1/markets/stocks` (DEC-402 mục 4: 30–60 s; cùng chu kỳ với `/markets/us`). */
export const STOCK_INDEX_CACHE_MS = 30_000;

/** Một mức giá của sổ: [giá, khối lượng base] dạng chuỗi thập phân, đúng như SoDEX trả. */
export const stockBookLevelSchema = z.tuple([decimalStringSchema, decimalStringSchema]);

export const stockRowSchema = z.object({
  /** Cặp spot SoDEX (`vNVDA_vUSDC`): đây là `market` của tài sản trong bot Rebalancing. */
  symbol: z.string(),
  /** Mã không tiền tố (`NVDA`): đây là `asset` của tài sản trong bot Rebalancing (quote là `USDC`). */
  ticker: z.string(),
  /** Tên công ty (`NVIDIA`). */
  name: z.string(),
  /** Tên hiển thị SoDEX trả (`NVDA/USDC`); null khi không có. */
  displayName: z.string().nullable(),
  /** Giá khớp gần nhất (ticker); null khi chưa khớp lần nào hoặc không đọc được. */
  lastPrice: decimalStringSchema.nullable(),
  /** Khối lượng quote của ticker; null khi lần khớp cuối cũ hơn 24 giờ hoặc không đọc được (DEC-402 mục 3). */
  volume24h: decimalStringSchema.nullable(),
  lastTradeAt: isoDateTimeSchema.nullable(),
  /**
   * `trading` / `empty` (một phía sổ rỗng) / `halted` (symbol HALT); null = không đọc được symbol hoặc sổ ("Not
   * provided").
   */
  bookStatus: z.enum(BOOK_STATUSES).nullable(),
  /**
   * Thêm được vào index: chỉ khi `bookStatus = trading`. HALT, sổ rỗng một phía hoặc không đọc được → false (mã vẫn
   * hiện, nút "Can't add").
   */
  addable: z.boolean(),
  /**
   * Độ sâu 10 mức (notional mỗi phía, nhãn `thin` / `very_thin`, `maxPositionUsd` = phía mỏng hơn khi mỏng). null khi
   * mã HALT (không đọc sổ) hoặc không đọc được sổ.
   */
  depth: marketDepthSchema.nullable(),
  /** Sổ 10 mức mỗi phía (bids giảm dần, asks tăng dần), cùng lần đọc với `depth`; null như `depth`. */
  book: z
    .object({
      bids: z.array(stockBookLevelSchema).max(10),
      asks: z.array(stockBookLevelSchema).max(10),
    })
    .nullable(),
  /** Luật lệnh của SoDEX cho cặp này; null khi không đọc được symbol. */
  rules: z
    .object({
      /** Notional tối thiểu một lệnh (USD quote), ví dụ "5". */
      minNotional: decimalStringSchema,
      /** Bước khối lượng (base). */
      stepSize: decimalStringSchema,
      minQuantity: decimalStringSchema,
      tickSize: decimalStringSchema,
    })
    .nullable(),
});
export type StockRow = z.infer<typeof stockRowSchema>;

export const stocksResponseSchema = z.object({
  readAt: isoDateTimeSchema,
  /**
   * `ok`: danh sách symbol spot đọc được (có thể rỗng). `not_provided`: không đọc được danh sách symbol spot (không
   * đoán từ danh sách cố định).
   */
  stocks: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ok"), items: z.array(stockRowSchema) }),
    z.object({ status: z.literal("not_provided") }),
  ]),
  /**
   * Cổ phiếu hiện chỉ có perps trên SoDEX (trong danh sách cổ phiếu đã biết, có `<TICKER>-USD` mà chưa có cặp spot);
   * null khi không đọc được symbol perps hoặc spot.
   */
  perpsOnly: z.array(z.object({ ticker: z.string(), name: z.string() })).nullable(),
});
export type StocksResponse = z.infer<typeof stocksResponseSchema>;

/** Chỉ mã đang giao dịch, sổ có cả hai phía, mới thêm được vào index. */
export const stockAddable = (status: BookStatus | null): boolean => status === BookStatus.trading;
