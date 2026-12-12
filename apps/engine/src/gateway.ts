import type { NotSentRejectCode, Venue } from "@drift/shared";
import type { OrderIntent } from "@drift/strategies";

// Cổng ra sàn của engine. SoDEX: http-gateway.ts ký qua signer và gửi bằng SignedWriteClient. Ondo Perps (DEC-421):
// ondo-gateway.ts. Test dùng bản giả. Không retry ghi (quy tắc 1.7): kết quả không rõ là `unknown`.

/**
 * Account trên SoDEX. Mọi cổng hiện có (HttpGateway, PaperGateway) chỉ nhận loại này: Ondo không bao giờ lọt vào cổng
 * SoDEX ở mức kiểu, và HttpGateway kiểm tra lại `venue` lúc chạy (DEC-421).
 */
export interface SodexAccountRef {
  venue: typeof Venue.sodex;
  /** id trong DB. */
  id: string;
  address: `0x${string}`;
  sodexAccountId: bigint;
  apiKeyId: string;
  apiKeyName: string;
  /**
   * Runner của bot paper (DEC-105): engine gắn cờ này ở đúng một chỗ khi nạp bot. HttpGateway từ chối mọi lời gọi có
   * cờ này; PaperGateway chỉ nhận lời gọi có cờ này.
   */
  paper?: true;
}

/**
 * Account trên Ondo Perps (DEC-421, chỉ role team). Chỉ OndoGateway nhận loại này (#675). Không bao giờ chứa secret: chỉ
 * Key ID (định danh, không phải secret) và 4 ký tự cuối.
 */
export interface OndoAccountRef {
  venue: typeof Venue.ondo;
  /** id trong DB. */
  id: string;
  /** Key ID Ondo (header `ONDO-KEY-ID`). */
  keyId: string;
  last4: string;
  environment: "mainnet" | "sandbox";
}

/** Account của mọi sàn, phân biệt bằng `venue`. */
export type VenueAccountRef = SodexAccountRef | OndoAccountRef;

/** Account mà các cổng SoDEX nhận. Giữ tên cũ để mọi chỗ gọi hiện có không đổi. */
export type AccountRef = SodexAccountRef;

/** Fencing token: signer từ chối ký nếu epoch không còn là epoch hiện tại của shard. */
export interface Fence {
  shard: number;
  epoch: number;
}

/**
 * Lỗi trước khi request rời DRIFT (signer không ký được, mạng tới signer…): SoDEX chưa nhận gì, khác `unknown`
 * (đã gửi mà không có kết quả). `key_unusable` = key DRIFT không giải mã được, cần người dùng ký lại.
 */
export type NotSentCode =
  | "key_unusable"
  | "key_not_active"
  | "stale_epoch"
  | "signer_unavailable"
  /**
   * Không đọc được thông tin market (id symbol) của SoDEX trước khi ký (timeout, RATE_LIMITED, lỗi mạng): chưa gửi gì
   * (DEC-310).
   */
  | "market_info_unavailable";

/**
 * #260: mọi `NotSentCode` phải có trong `NOT_SENT_REJECT_CODES` (Decisions không gọi chúng là "SoDEX rejected it"). Thiếu
 * một mã thì kiểu này thành `never` và typecheck báo lỗi.
 */
export const NOT_SENT_CODES_LISTED: NotSentCode extends NotSentRejectCode ? true : never = true;

/**
 * Order ID / trade ID của sàn: SoDEX là số (`bigint`), Ondo là chuỗi hex 128 bit (DEC-422: không ép về số, lưu ở
 * `orders.venue_order_id` / `ondo_fills.ondo_trade_id`).
 */
export type VenueId = bigint | string;

export type SubmitResult =
  | { clOrdID: string; outcome: "ok"; orderId: VenueId }
  /** `message`: câu lỗi SoDEX trả về (không chứa secret), null khi SoDEX không gửi. */
  | { clOrdID: string; outcome: "rejected"; code: string; message: string | null }
  | { clOrdID: string; outcome: "not_sent"; code: NotSentCode }
  | { clOrdID: string; outcome: "unknown" };

/** Kết quả dời giá kích hoạt của stop loss gốc trên SoDEX (DEC-118). */
export type ModifyStopResult =
  | { outcome: "ok" }
  | { outcome: "rejected"; code: string }
  | { outcome: "not_sent"; code: NotSentCode }
  | { outcome: "unknown" };

export type LeverageResult =
  | { outcome: "ok" }
  | { outcome: "rejected"; code: string }
  | { outcome: "not_sent"; code: NotSentCode }
  | { outcome: "unknown" };

/**
 * Kết quả huỷ từng lệnh. `ok`: SoDEX xác nhận đã gỡ khỏi sổ, lệnh không khớp thêm được nữa. `rejected`: SoDEX
 * từ chối (thường vì lệnh đã khớp hết / đã huỷ). `not_found`: SoDEX trả `OrderNotFound`, lệnh không có trên sổ (đã
 * khớp / đã huỷ, hoặc vừa được nhận mà chưa vào sổ, DEC-250); engine đối soát trạng thái cuối, không huỷ lại mãi.
 * `unknown`: không rõ, chờ fill hoặc đối soát.
 */
export type CancelResult =
  | { clOrdID: string; outcome: "ok" }
  /**
   * `scope: "request"`: SoDEX từ chối cả request (envelope lỗi: 429, key 401 / 403, nonce / chữ ký 400…), lệnh huỷ không
   * được xử lý nên không nói gì về lệnh. Không có `scope` = kết quả của chính lệnh (đã khớp / đã huỷ…).
   */
  | { clOrdID: string; outcome: "rejected"; code: string; scope?: "request" }
  | { clOrdID: string; outcome: "not_found" }
  /**
   * Sàn trả lời rõ lệnh đã kết thúc trước lần huỷ này (chỉ Ondo: `order_already_fully_filled` → `filled`,
   * `order_already_canceled` → `cancelled`, DEC-432). Không còn gì để huỷ; engine đọc lệnh / fill theo `client:<id>` ngay
   * (như đối soát) để fill vào sổ cái, không huỷ lại như "chưa vào sổ". SoDEX không bao giờ trả kết quả này.
   */
  | { clOrdID: string; outcome: "ended"; final: "filled" | "cancelled"; code: string }
  | { clOrdID: string; outcome: "unknown"; detail?: string };

/** Mã DeskLabs tự từ chối lệnh cho market không có trong danh sách symbol của SoDEX (không gửi gì). */
export const MARKET_NOT_FOUND = "MARKET_NOT_FOUND";

export interface LeverageSetting {
  leverage: number;
  marginMode: "cross" | "isolated";
}

export interface OrderTrade {
  tradeId: VenueId;
  price: string;
  quantity: string;
  fee: string;
  builderFee: string | null;
  isMaker: boolean;
  at: number;
}

export type LookupResult =
  | {
      status: "open" | "partially_filled" | "filled" | "cancelled" | "rejected";
      filledQty: string;
      avgPrice: string | null;
      orderId: VenueId;
    }
  | { status: "not_found" };

/**
 * Tuỳ chọn của lời gọi đọc đối soát. `urgent`: tra lệnh bot đã gửi huỷ mà SoDEX chưa xác nhận (lệnh có thể còn sống trên
 * sổ trong khi chiến lược đã thôi theo dõi): dùng mức thường như lời gọi trên đường gửi lệnh, không bị phần dự trữ 30%
 * cho lệnh ghi chặn (DEC-310 → DEC-317). Engine giới hạn số lần bằng ngân sách riêng.
 */
export interface ReadOptions {
  urgent?: boolean;
}

/**
 * Kết quả sửa giá / khối lượng của một lệnh limit đang nằm sổ (`amend`, chỉ Ondo, #675). `version_mismatch`: lệnh đã bị
 * sửa / khớp ở nơi khác từ lần đọc trước; cổng đã đọc lại lệnh (`order`, null = không còn trên sàn / đọc lỗi) để caller
 * quyết định, KHÔNG tự gửi lại (quy tắc 1.7).
 */
export type AmendResult =
  | { clOrdID: string; outcome: "ok"; version: number }
  | { clOrdID: string; outcome: "rejected"; code: string; message: string | null }
  | {
      clOrdID: string;
      outcome: "version_mismatch";
      order: (Extract<LookupResult, { filledQty: string }> & { version: number }) | null;
    }
  | { clOrdID: string; outcome: "not_sent"; code: NotSentCode }
  | { clOrdID: string; outcome: "unknown" };

/**
 * Cổng đặt lệnh cho account loại `A`. HttpGateway / PaperGateway: `Gateway` (SoDEX). OndoGateway: `Gateway<OndoAccountRef>`.
 * Engine giữ cổng của runner dạng `Gateway<VenueAccountRef>` và chỉ gọi nó với đúng account đã chọn ở `#gatewayFor`; mỗi
 * cổng còn tự từ chối account sai sàn lúc chạy.
 */
export interface Gateway<A extends VenueAccountRef = AccountRef> {
  submit(
    account: A,
    orders: readonly OrderIntent[],
    fence: Fence,
    /** Builder fee của chiến lược (phần mười bp, DEC-94); thiếu thì dùng mức mặc định 0.01%. */
    builderFeeRate?: number,
  ): Promise<SubmitResult[]>;
  cancel(
    account: A,
    orders: readonly { clOrdID: string; market: string; engine: "spot" | "perps" }[],
    fence: Fence,
  ): Promise<CancelResult[]>;
  /** Dời giá kích hoạt của một stop loss gốc trên SoDEX (`modifyOrder`, chỉ Perps, DEC-118). */
  modifyStop(
    account: A,
    order: { clOrdID: string; market: string; stopPrice: string },
    fence: Fence,
  ): Promise<ModifyStopResult>;
  lookup(
    account: A,
    order: { clOrdID: string; market: string; engine: "spot" | "perps" },
    opts?: ReadOptions,
  ): Promise<LookupResult>;
  /** Các lần khớp của một lệnh theo SoDEX: dùng khi user stream không còn mở lúc lệnh khớp (DEC-85). */
  tradesOf(
    account: A,
    order: { clOrdID: string; market: string; engine: "spot" | "perps" },
    opts?: ReadOptions,
  ): Promise<OrderTrade[]>;
  /**
   * Các lần khớp gần đây của account trên một market (mọi lệnh, kèm clOrdID): Market Making đối soát lệnh đã
   * huỷ / thay mà tin khớp chưa tới (DEC-100). Một REST call.
   */
  recentTrades(
    account: A,
    q: { market: string; engine: "spot" | "perps" },
    opts?: ReadOptions,
  ): Promise<(OrderTrade & { clOrdID: string })[]>;
  /**
   * Mọi vị thế Perps đang mở của account trên SoDEX, theo market: `size` có dấu (âm = short), market không có trong map
   * = không có vị thế. MỘT lần đọc account state (`/perps/accounts/{addr}/state`). Chỉ đọc.
   */
  readPositions(
    account: A,
    /** `urgent`: lần đọc sửa sổ cái lúc nạp lại bot (DEC-317 sửa đổi v2.12.1), không bị phần dự trữ chặn. */
    opts?: ReadOptions,
  ): Promise<Map<string, { size: string; entryPrice: string }>>;
  /**
   * Đặt đòn bẩy + margin mode của account cho một market Perps trên SoDEX. Phải gọi trước lệnh đầu tiên:
   * SoDEX áp thiết lập này cho mọi lệnh trên symbol, không gửi thì lệnh dùng thiết lập sẵn có của account.
   */
  setLeverage(
    account: A,
    input: { market: string; leverage: number; marginMode: "cross" | "isolated" },
    fence: Fence,
  ): Promise<LeverageResult>;
  /**
   * Thiết lập hiện tại trên SoDEX cho market (account state `S`) và thiết lập của vị thế đang mở (`P`, sz ≠ 0);
   * null khi không có. Chỉ đọc.
   */
  readLeverage(
    account: A,
    market: string,
  ): Promise<{ setting: LeverageSetting | null; position: LeverageSetting | null }>;
  /**
   * Lệnh đang mở của account trên một market SoDEX (`GET /{engine}/accounts/{addr}/orders?symbol=`, weight 5), chỉ đọc.
   * Dùng cho lần quét cuối khi Stop bot SoDEX (DEC-435): lệnh mang tiền tố clOrdID của bot thì huỷ. Chưa xác minh SoDEX
   * có trả stop loss gốc chưa kích hoạt ở đây không (#719), nên Stop vẫn huỷ theo dòng `orders` trước. Không có phương
   * thức này (cổng Ondo / paper / giả lập) = không quét.
   */
  openOrdersOf?(
    account: A,
    q: { market: string; engine: "spot" | "perps" },
    opts?: ReadOptions,
  ): Promise<{ clOrdID: string; market: string; engine: "spot" | "perps" }[]>;
  /** Approval của DRIFT = 50 trên cả Spot và Perps (đọc lại từ SoDEX). Ondo: luôn true (không có builder code, DEC-421). */
  builderApproved(account: A): Promise<boolean>;
  /**
   * Sửa giá / khối lượng của lệnh limit đang nằm sổ, kèm `version` hiện tại (chỉ Ondo, #675; SoDEX không có). Lệnh gốc
   * post-only thì luôn gửi `postOnly: true`. Không có phương thức này = sàn không hỗ trợ, caller huỷ rồi đặt lại.
   */
  amend?(
    account: A,
    order: {
      clOrdID: string;
      market: string;
      price?: string;
      quantity?: string;
      version: number;
      postOnly: boolean;
    },
    fence: Fence,
  ): Promise<AmendResult>;
}

/** Kết quả huỷ mọi lệnh của một market Ondo (`cancelAllOrders({market})`). */
export type CancelMarketResult =
  | { market: string; outcome: "ok" }
  | { market: string; outcome: "rejected"; code: string }
  | { market: string; outcome: "not_sent"; code: NotSentCode }
  | { market: string; outcome: "unknown" };

/** Cổng Ondo Perps của engine (#675): `Gateway` cộng huỷ theo market cho Stop / kill switch. */
export interface OndoGatewayApi extends Gateway<OndoAccountRef> {
  /**
   * Huỷ mọi lệnh của account trên từng market (`DELETE /v1/perps/orders?market=`). Mỗi market Ondo chỉ một bot team đang
   * chạy (DEC-421), nên huỷ theo market của bot chỉ chạm lệnh của chính bot đó.
   */
  cancelMarkets(
    account: OndoAccountRef,
    markets: readonly string[],
    fence: Fence,
  ): Promise<CancelMarketResult[]>;
  /**
   * Lệnh đang mở của account trên một market (`GET /v1/perps/orders?status=open&market=`, đọc hết trang). Chỉ đọc. Dùng
   * cho lần quét cuối khi Stop (DEC-432): lệnh còn nằm sổ mang tiền tố clOrdID của bot thì huỷ. `clOrdID` null = lệnh
   * không có `clientOrderId` (không phải lệnh DeskLabs gửi).
   */
  openOrders(
    account: OndoAccountRef,
    market: string,
  ): Promise<{ clOrdID: string | null; market: string }[]>;
  /**
   * Margin khả dụng của account Perps (`GET /v1/perps/balance` → `availableMargin`, USD). Chỉ đọc. Pool Bot kiểm trước khi
   * gửi lệnh mở (P2 #758, DEC-447). Tuỳ chọn: cổng không có hàm này thì Pool Bot không gửi lệnh mở.
   */
  readAvailableMargin?(account: OndoAccountRef): Promise<string>;
}
