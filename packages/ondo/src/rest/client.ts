import { AppError, ErrorCode } from "@drift/shared";
import { TtlCache, type FetchLike, type RateLimitStore } from "@drift/sodex";
import { z } from "zod";

import { OndoClock, type OndoServerTimeSample } from "../clock";
import { ONDO_BATCH_MAX, ONDO_DEFAULT_TIMEOUT_MS } from "../config";
import {
  backoffAfter429,
  ONDO_REST_BUCKETS,
  parseRetryAfter,
  type OndoRestBucket,
  type OndoRestCost,
} from "../rate-limit/limits";
import { scrubOndoText } from "../redact";
import {
  ONDO_SIGNATURE_PATTERN,
  OndoAuthHeader,
  type OndoHttpMethod,
  type OndoSigner,
} from "../signer";

import { toInstrument, type OndoInstrument } from "./instruments";
import {
  ondoAccountSchema,
  ondoAmendOrderSchema,
  ondoAmendStopOrderSchema,
  ondoApiKeySchema,
  ondoBalanceSchema,
  ondoBatchCancelResultSchema,
  ondoBatchPlaceResultSchema,
  ondoBatchPlaceSchema,
  ondoBookSnapshotSchema,
  ondoContractSchema,
  ondoEnvelopeSchema,
  ondoFillSchema,
  ondoLeverageSchema,
  ondoMarketsSchema,
  ondoMarketSchema,
  ondoMarkPriceSchema,
  ondoOrderSchema,
  ondoPageInfoSchema,
  ondoPerpsTradingPairSchema,
  ondoPlaceOrderSchema,
  ondoPositionSchema,
  ondoSetLeverageSchema,
  ondoSetStopOrderSchema,
  ondoStatusSchema,
  ondoStopOrderSchema,
  ondoStopOrdersSchema,
  ondoTradeSchema,
  orderRefSegment,
  type OndoAccount,
  type OndoAmendOrder,
  type OndoAmendStopOrder,
  type OndoApiKey,
  type OndoBalance,
  type OndoBatchCancelResult,
  type OndoBatchPlaceResult,
  type OndoBookSnapshot,
  type OndoContract,
  type OndoFill,
  type OndoLeverage,
  type OndoMarkPrice,
  type OndoOrder,
  type OndoOrderRef,
  type OndoOrderStatus,
  type OndoPerpsTradingPair,
  type OndoPlaceOrder,
  type OndoPosition,
  type OndoSetLeverage,
  type OndoSetStopOrder,
  type OndoStopOrders,
  type OndoStopOrderState,
  type OndoTrade,
} from "./schemas";

// Client REST Ondo Perps (DEC-421, issue #673). Cùng cơ chế với `@drift/sodex`: `fetch` có timeout, token bucket qua
// `RateLimitStore`, mọi response parse bằng zod, lỗi theo C6 (`AppError`).
//
// Đọc: lỗi thì ném `AppError` (ONDO_TIMEOUT / ONDO_UNAVAILABLE / ONDO_REJECTED / RATE_LIMITED), giữ `error_code` của
// Ondo ở `details.ondoErrorCode`.
// Ghi: KHÔNG BAO GIỜ retry (quy tắc 1.7, C10). Lỗi trước khi gửi (hết hạn mức, signer lỗi, input sai) thì ném: chắc
// chắn chưa gửi. Sau khi đã gửi, mọi kết quả trả về dạng `OndoWriteOutcome`, không ném: `unknown` nghĩa là không biết
// Ondo đã nhận hay chưa (timeout, lỗi mạng, 5xx, response không đọc được) → engine đối soát theo `clientOrderId`.

/** Market info đổi ít; cache có hạn, không hard-code (mục 12). */
export const ONDO_MARKETS_TTL_MS = 60_000;
/** Số trang tối đa khi đọc hết lệnh đang mở. */
export const ONDO_OPEN_ORDERS_MAX_PAGES = 10;

export type OndoUnknownReason = "timeout" | "network" | "http_5xx" | "invalid_response";

export type OndoWriteOutcome<T> =
  /** HTTP 2xx, `success: true`, `result` khớp schema. Batch vẫn có thể lỗi từng lệnh (xem `failedOrders`). */
  | { outcome: "ok"; result: T }
  /** Ondo trả lỗi rõ ràng (4xx `success: false`, hoặc 429): chắc chắn không được nhận. */
  | {
      outcome: "rejected";
      status: number;
      /** `error_code` của Ondo (ví dụ `post_only_has_match`, `too_many_requests`); chuỗi rỗng nếu không có. */
      errorCode: string;
      /** Mô tả của Ondo đã che key / chữ ký; chỉ để log, không hiện cho người dùng. */
      error: string;
      /** Chỉ có với 429. */
      retryAfterMs?: number;
    }
  /** Không biết Ondo đã nhận hay chưa: đối soát trước khi gửi lại bất cứ thứ gì. */
  | {
      outcome: "unknown";
      reason: OndoUnknownReason;
      status?: number;
      /** `invalid_response` vì `result` sai schema: đường dẫn field + mã lỗi zod (không bao giờ có giá trị), để log. */
      issues?: string[];
    };

export interface OndoPage<T> {
  items: T[];
  /** `null` khi hết trang. */
  nextCursor: string | null;
}

export interface OndoMarkets {
  pairs: OndoPerpsTradingPair[];
  /** Số pair sai schema bị bỏ qua (mỗi pair parse riêng, một pair lỗi không làm mất cả danh sách). */
  invalidCount: number;
}

export interface OndoContracts {
  contracts: OndoContract[];
  /** Số contract sai schema bị bỏ qua (mỗi phần tử parse riêng). */
  invalidCount: number;
}

export interface OndoRestOptions {
  /** `ONDO_SANDBOX.restUrl` hoặc `ONDO_PROD.restUrl`. */
  baseUrl: string;
  rateLimit: RateLimitStore;
  /** Tiền tố khoá bucket, ví dụ `ondo:acct:<accountId>` (hạn mức Ondo tính theo account). */
  bucketKey: string;
  /** Không có signer thì chỉ gọi được endpoint public. */
  signer?: OndoSigner;
  /** Dùng chung đồng hồ với WS client; mặc định tự tạo, đo bằng `GET /status`. */
  clock?: OndoClock;
  fetch?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

type SendResult =
  | { kind: "response"; status: number; headers: Headers; text: string }
  | { kind: "timeout" }
  | { kind: "network" };

interface Parsed {
  status: number;
  headers: Headers;
  /** Body JSON thô (`undefined` nếu không phải JSON). */
  json: unknown;
  envelope: z.infer<typeof ondoEnvelopeSchema> | null;
}

function isTimeout(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

function invalidInput(error: z.ZodError): AppError {
  return new AppError(ErrorCode.validationFailed, "Invalid Ondo request", {
    issues: error.issues.map((issue) => issue.path.join(".")),
  });
}

function validate<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  return parsed.data;
}

function schemaMismatch(path: string, error: z.ZodError): AppError {
  // Chỉ ghi đường dẫn field, không ghi giá trị (có thể là dữ liệu account).
  return new AppError(ErrorCode.ondoUnavailable, "Ondo response did not match schema", {
    path,
    issues: error.issues.map((issue) => issue.path.join(".")),
    // Sàn đã trả lời, DeskLabs đọc sai: không bao giờ tính là sàn chết (DEC-440, #746).
    schemaMismatch: true,
  });
}

function withQuery(path: string, params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) q.set(key, String(value));
  }
  const s = q.toString();
  return s === "" ? path : `${path}?${s}`;
}

function pageOf<T>(items: T[], body: unknown): OndoPage<T> {
  const info = z.object({ pageInfo: ondoPageInfoSchema.optional() }).safeParse(body);
  const next = info.success ? info.data.pageInfo?.nextCursor : undefined;
  return { items, nextCursor: next === undefined || next === "" ? null : next };
}

export class OndoRestClient {
  readonly clock: OndoClock;
  readonly #base: string;
  readonly #rateLimit: RateLimitStore;
  readonly #bucketKey: string;
  readonly #signer: OndoSigner | undefined;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #markets = new TtlCache<OndoMarkets>(ONDO_MARKETS_TTL_MS);
  /**
   * Sau 429: không gửi request nào dùng bucket này tới lúc này (ms). Theo bucket, để một 429 khi đặt lệnh không chặn
   * lệnh huỷ.
   */
  readonly #cooldownUntil = new Map<OndoRestBucket, number>();
  #consecutive429 = 0;

  constructor(options: OndoRestOptions) {
    this.#base = options.baseUrl.replace(/\/+$/, "");
    this.#rateLimit = options.rateLimit;
    this.#bucketKey = options.bucketKey;
    this.#signer = options.signer;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? ONDO_DEFAULT_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
    this.clock =
      options.clock ?? new OndoClock({ sample: () => this.getServerTimeSample(), now: this.#now });
  }

  // --- Public ---------------------------------------------------------------------------------------------------

  /**
   * Đo giờ server: `GET /status` → `serverTime` (Unix ms; có trên sandbox, chưa có trong spec), nếu thiếu thì header
   * HTTP `Date`. Ondo không có endpoint giờ server được ghi trong tài liệu (câu hỏi mở PR #673).
   */
  async getServerTimeSample(): Promise<OndoServerTimeSample> {
    const sentAtMs = this.#now();
    const parsed = await this.#readRaw("GET", "/status", false, [{ bucket: "other", cost: 1 }]);
    const receivedAtMs = this.#now();
    const status = ondoStatusSchema.safeParse(parsed.envelope?.result);
    if (status.success && status.data.serverTime !== undefined) {
      return { serverTimeMs: status.data.serverTime, sentAtMs, receivedAtMs, source: "status" };
    }
    const date = Date.parse(parsed.headers.get("date") ?? "");
    if (Number.isNaN(date)) {
      throw new AppError(ErrorCode.ondoUnavailable, "Ondo server time is not available", {
        path: "/status",
      });
    }
    return { serverTimeMs: date, sentAtMs, receivedAtMs, source: "date_header" };
  }

  /**
   * Market Perps. `signed: true` đọc kèm xác thực (phí theo account, spec `GET /v1/markets`). Mỗi pair parse riêng.
   * Cache 60 s.
   */
  getMarkets(options: { signed?: boolean } = {}): Promise<OndoMarkets> {
    const signed = options.signed === true;
    return this.#markets.get(signed ? "signed" : "public", async () => {
      const result = await this.#read(
        "GET",
        "/v1/markets",
        ondoMarketsSchema,
        [{ bucket: "other", cost: 1 }],
        signed,
      );
      const pairs: OndoPerpsTradingPair[] = [];
      let invalidCount = 0;
      for (const raw of result.perps?.tradingPairs ?? []) {
        const pair = ondoPerpsTradingPairSchema.safeParse(raw);
        if (pair.success) pairs.push(pair.data);
        else invalidCount += 1;
      }
      return { pairs, invalidCount };
    });
  }

  async getInstruments(options: { signed?: boolean } = {}): Promise<OndoInstrument[]> {
    const { pairs } = await this.getMarkets(options);
    return pairs.map(toInstrument);
  }

  /** Sổ lệnh: `depth` mức mỗi phía (mặc định 10, tối đa 100). */
  getOrderBook(market: string, depth = 10): Promise<OndoBookSnapshot> {
    return this.#guard(() => {
      const d = validate(z.number().int().min(1).max(100), depth);
      return this.#read(
        "GET",
        withQuery("/v1/perps/depth", { market, depth: d }),
        ondoBookSnapshotSchema,
        [{ bucket: "other", cost: 1 }],
        false,
      );
    });
  }

  async getTrades(
    market: string,
    query: { limit?: number; cursor?: string } = {},
  ): Promise<OndoPage<OndoTrade>> {
    const { items, body } = await this.#readWithBody(
      "GET",
      withQuery("/v1/perps/trades", { market, limit: query.limit, cursor: query.cursor }),
      z.array(ondoTradeSchema),
      [{ bucket: "other", cost: 1 }],
      false,
    );
    return pageOf(items, body);
  }

  /** Mark price mọi market Perps. */
  async getMarkPrices(): Promise<OndoMarkPrice[]> {
    const map = await this.#read(
      "GET",
      "/v1/perps/mark_prices",
      z.record(z.string(), ondoMarkPriceSchema),
      [{ bucket: "other", cost: 1 }],
      false,
    );
    return Object.values(map);
  }

  /**
   * Contract Perps kèm dữ liệu thị trường (public). Mỗi phần tử parse riêng. Không cache: `isClosed` đổi theo giờ thị
   * trường, người gọi tự chọn nhịp đọc.
   */
  async getContracts(): Promise<OndoContracts> {
    const list = await this.#read(
      "GET",
      "/v1/perps/contracts",
      z.array(z.unknown()),
      [{ bucket: "other", cost: 1 }],
      false,
    );
    const contracts: OndoContract[] = [];
    let invalidCount = 0;
    for (const raw of list) {
      const parsed = ondoContractSchema.safeParse(raw);
      if (parsed.success) contracts.push(parsed.data);
      else invalidCount += 1;
    }
    return { contracts, invalidCount };
  }

  // --- Private: đọc ----------------------------------------------------------------------------------------------

  getAccount(): Promise<OndoAccount> {
    return this.#read(
      "GET",
      "/v1/account",
      ondoAccountSchema,
      [{ bucket: "other", cost: 1 }],
      true,
    );
  }

  getBalance(): Promise<OndoBalance> {
    return this.#read(
      "GET",
      "/v1/perps/balance",
      ondoBalanceSchema,
      [{ bucket: "other", cost: 1 }],
      true,
    );
  }

  getPositions(): Promise<OndoPosition[]> {
    return this.#read(
      "GET",
      "/v1/perps/positions",
      z.array(ondoPositionSchema),
      [{ bucket: "other", cost: 1 }],
      true,
    );
  }

  async getOrders(
    query: {
      market?: string;
      status?: Extract<OndoOrderStatus, "open" | "canceled" | "fullyfilled">;
      startTime?: number;
      endTime?: number;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<OndoPage<OndoOrder>> {
    const { items, body } = await this.#readWithBody(
      "GET",
      withQuery("/v1/perps/orders", {
        market: query.market,
        status: query.status,
        startTime: query.startTime,
        endTime: query.endTime,
        limit: query.limit,
        cursor: query.cursor,
      }),
      z.array(ondoOrderSchema),
      [{ bucket: "listOrders", cost: 1 }],
      true,
    );
    return pageOf(items, body);
  }

  /** Mọi lệnh đang mở (đọc hết trang, tối đa `ONDO_OPEN_ORDERS_MAX_PAGES`; quá thì ném, không trả danh sách thiếu). */
  async getOpenOrders(market?: string): Promise<OndoOrder[]> {
    const out: OndoOrder[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < ONDO_OPEN_ORDERS_MAX_PAGES; page += 1) {
      const res = await this.getOrders({
        status: "open",
        limit: 1000,
        ...(market === undefined ? {} : { market }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      out.push(...res.items);
      if (res.nextCursor === null) return out;
      cursor = res.nextCursor;
    }
    throw new AppError(ErrorCode.ondoUnavailable, "Too many Ondo open order pages", {
      pages: ONDO_OPEN_ORDERS_MAX_PAGES,
    });
  }

  /**
   * Một lệnh theo order ID hoặc client order ID. `null` khi Ondo trả `order_not_found` (dùng để đối soát lệnh
   * `unknown`: không thấy theo `clientOrderId` thì lệnh chưa được nhận).
   */
  async getOrder(ref: OndoOrderRef): Promise<OndoStopOrderState | null> {
    const segment = this.#segment(ref);
    try {
      // Lệnh stop (TP / SL) đóng cả vị thế không có `size` (#746): đọc bằng schema nới `size` như Amend Stop Order.
      return await this.#read(
        "GET",
        `/v1/perps/orders/${segment}`,
        ondoStopOrderSchema,
        [{ bucket: "other", cost: 1 }],
        true,
      );
    } catch (error) {
      if (error instanceof AppError && error.details.ondoErrorCode === "order_not_found") {
        return null;
      }
      throw error;
    }
  }

  async getFills(
    query: {
      market?: string;
      startTime?: number;
      endTime?: number;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<OndoPage<OndoFill>> {
    const { items, body } = await this.#readWithBody(
      "GET",
      withQuery("/v1/perps/fills", {
        market: query.market,
        startTime: query.startTime,
        endTime: query.endTime,
        limit: query.limit,
        cursor: query.cursor,
      }),
      z.array(ondoFillSchema),
      [{ bucket: "listFills", cost: 1 }],
      true,
    );
    return pageOf(items, body);
  }

  getLeverage(market?: string): Promise<OndoLeverage[]> {
    return this.#read(
      "GET",
      withQuery("/v1/perps/leverage", { market }),
      z.array(ondoLeverageSchema),
      [{ bucket: "other", cost: 1 }],
      true,
    );
  }

  /** API key của account (P3 kiểm tra scope: chỉ `trade`). */
  getApiKeys(): Promise<OndoApiKey[]> {
    return this.#read(
      "GET",
      "/v1/api_keys",
      z.array(ondoApiKeySchema),
      [{ bucket: "other", cost: 1 }],
      true,
    );
  }

  // --- Private: ghi (không retry) --------------------------------------------------------------------------------

  placeOrder(order: OndoPlaceOrder): Promise<OndoWriteOutcome<OndoOrder>> {
    return this.#guard(() => {
      const body = validate(ondoPlaceOrderSchema, order);
      return this.#write("POST", "/v1/perps/orders", body, ondoOrderSchema, [
        { bucket: "placeOrder", cost: 1 },
        { bucket: "orderAdd", cost: 1 },
      ]);
    });
  }

  /** Tối đa 20 lệnh; có thể thành công một phần (`failedOrders`). */
  batchPlaceOrders(orders: OndoPlaceOrder[]): Promise<OndoWriteOutcome<OndoBatchPlaceResult>> {
    return this.#guard(() => {
      const list = validate(ondoBatchPlaceSchema, orders);
      return this.#write(
        "POST",
        "/v1/perps/orders/batch",
        { orders: list },
        ondoBatchPlaceResultSchema,
        [
          { bucket: "batchPlace", cost: 1 },
          { bucket: "orderAdd", cost: list.length },
        ],
      );
    });
  }

  /** Sửa `size` / `price` của lệnh limit đang nằm trên sổ; `version` là số lần đã sửa (0 nếu chưa). */
  amendOrder(ref: OndoOrderRef, amend: OndoAmendOrder): Promise<OndoWriteOutcome<OndoOrder>> {
    return this.#guard(() => {
      const segment = this.#segment(ref);
      const body = validate(ondoAmendOrderSchema, amend);
      return this.#write("PATCH", `/v1/perps/orders/${segment}`, body, ondoOrderSchema, [
        { bucket: "amendOrder", cost: 1 },
        { bucket: "orderAdd", cost: 1 },
      ]);
    });
  }

  cancelOrder(ref: OndoOrderRef): Promise<OndoWriteOutcome<OndoOrder>> {
    return this.#guard(() => {
      const segment = this.#segment(ref);
      return this.#write("DELETE", `/v1/perps/orders/${segment}`, null, ondoOrderSchema, [
        { bucket: "cancelOrder", cost: 1 },
        { bucket: "orderCancel", cost: 1 },
      ]);
    });
  }

  /** Huỷ nhiều lệnh (tối đa 20, xem PR #673); kết quả từng lệnh ở `successfulCancels` / `failedCancels`. */
  batchCancelOrders(refs: OndoOrderRef[]): Promise<OndoWriteOutcome<OndoBatchCancelResult>> {
    return this.#guard(() => {
      if (refs.length === 0 || refs.length > ONDO_BATCH_MAX) {
        throw new AppError(ErrorCode.validationFailed, "Invalid Ondo request", {
          issues: ["orderIDs"],
        });
      }
      const ids = refs.map((ref) => this.#segment(ref)).join(",");
      return this.#write(
        "DELETE",
        withQuery("/v1/perps/orders/batch", { orderIDs: ids }),
        null,
        ondoBatchCancelResultSchema,
        [
          { bucket: "batchCancel", cost: 1 },
          { bucket: "orderCancel", cost: refs.length },
        ],
      );
    });
  }

  /**
   * Huỷ mọi lệnh của MỘT market. Ondo cho bỏ trống `market` để huỷ cả account; package bắt buộc market để một bot
   * không bao giờ huỷ lệnh của bot khác (mỗi market Ondo chỉ một bot team, DEC-421).
   */
  cancelAllOrders(input: { market: string }): Promise<OndoWriteOutcome<null>> {
    return this.#guard(() => {
      const { market } = validate(z.object({ market: ondoMarketSchema }).strict(), input);
      return this.#write(
        "DELETE",
        withQuery("/v1/perps/orders", { market }),
        null,
        z.unknown().transform(() => null),
        [{ bucket: "cancelAll", cost: 1 }],
      );
    });
  }

  setStopOrder(req: OndoSetStopOrder): Promise<OndoWriteOutcome<OndoStopOrders>> {
    return this.#guard(() => {
      const body = validate(ondoSetStopOrderSchema, req);
      return this.#write("POST", "/v1/perps/stop_order", body, ondoStopOrdersSchema, [
        { bucket: "other", cost: 1 },
        { bucket: "orderAdd", cost: 1 },
      ]);
    });
  }

  amendStopOrder(
    ref: OndoOrderRef,
    amend: OndoAmendStopOrder,
  ): Promise<OndoWriteOutcome<OndoStopOrderState>> {
    return this.#guard(() => {
      const segment = this.#segment(ref);
      const body = validate(ondoAmendStopOrderSchema, amend);
      return this.#write("PATCH", `/v1/perps/stop_order/${segment}`, body, ondoStopOrderSchema, [
        { bucket: "amendOrder", cost: 1 },
        { bucket: "orderAdd", cost: 1 },
      ]);
    });
  }

  setLeverage(req: OndoSetLeverage): Promise<OndoWriteOutcome<null>> {
    return this.#guard(() => {
      const body = validate(ondoSetLeverageSchema, req);
      return this.#write(
        "POST",
        "/v1/perps/leverage",
        body,
        z.unknown().transform(() => null),
        [{ bucket: "other", cost: 1 }],
      );
    });
  }

  // --- Nội bộ ----------------------------------------------------------------------------------------------------

  /** Lỗi kiểm tra input (đồng bộ) trả về dạng promise bị từ chối, như mọi lỗi khác của client. */
  #guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return fn();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #segment(ref: OndoOrderRef): string {
    try {
      return orderRefSegment(ref);
    } catch (error) {
      if (error instanceof z.ZodError) throw invalidInput(error);
      throw error;
    }
  }

  async #take(costs: readonly OndoRestCost[]): Promise<void> {
    const wait = this.#retryAfterMs(costs);
    if (wait > 0) {
      throw new AppError(ErrorCode.rateLimited, "Ondo rate limit reached", {
        retryAfterMs: wait,
        source: "ondo_429",
      });
    }
    for (const { bucket, cost } of costs) {
      const result = await this.#rateLimit.take(
        `${this.#bucketKey}:${bucket}`,
        ONDO_REST_BUCKETS[bucket],
        cost,
      );
      if (!result.allowed) {
        throw new AppError(ErrorCode.rateLimited, "Ondo rate limit reached", {
          retryAfterMs: result.retryAfterMs,
          bucket,
          source: "local",
        });
      }
    }
  }

  /** Gửi một request. Lỗi trước khi gửi thì ném; sau khi gửi thì trả `SendResult`, không ném. */
  async #send(
    method: OndoHttpMethod,
    pathWithQuery: string,
    body: string | null,
    signed: boolean,
    costs: readonly OndoRestCost[],
  ): Promise<SendResult> {
    const signer = this.#signer;
    if (signed && signer === undefined) {
      throw new AppError(ErrorCode.internal, "Ondo signer is required for this request");
    }
    await this.#take(costs);

    const url = new URL(`${this.#base}${pathWithQuery}`);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== null) headers["Content-Type"] = "application/json";
    if (signer !== undefined && signed) {
      const timestamp = await this.clock.timestamp();
      // Ký đúng path + query mà fetch sẽ gửi (sau khi URL chuẩn hoá), và đúng byte body.
      const signature = await signer.signRest({
        timestamp,
        method,
        path: `${url.pathname}${url.search}`,
        body: body ?? "",
      });
      if (!ONDO_SIGNATURE_PATTERN.test(signature)) {
        throw new AppError(ErrorCode.internal, "Ondo signer returned an invalid signature");
      }
      headers[OndoAuthHeader.keyId] = signer.keyId;
      headers[OndoAuthHeader.timestamp] = timestamp;
      headers[OndoAuthHeader.sign] = signature;
    }

    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url.href, {
        method,
        headers,
        ...(body === null ? {} : { body }),
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      return isTimeout(error) ? { kind: "timeout" } : { kind: "network" };
    }

    if (response.status === 429) {
      this.#consecutive429 += 1;
      const now = this.#now();
      const wait =
        parseRetryAfter(response.headers.get("retry-after"), now) ??
        backoffAfter429(this.#consecutive429);
      for (const { bucket } of costs) {
        this.#cooldownUntil.set(bucket, Math.max(this.#cooldownUntil.get(bucket) ?? 0, now + wait));
      }
    } else {
      this.#consecutive429 = 0;
    }
    return { kind: "response", status: response.status, headers: response.headers, text };
  }

  #parse(res: Extract<SendResult, { kind: "response" }>): Parsed {
    let json: unknown;
    try {
      json = JSON.parse(res.text);
    } catch {
      return { status: res.status, headers: res.headers, json: undefined, envelope: null };
    }
    const env = ondoEnvelopeSchema.safeParse(json);
    return {
      status: res.status,
      headers: res.headers,
      json,
      envelope: env.success ? env.data : null,
    };
  }

  #retryAfterMs(costs: readonly OndoRestCost[]): number {
    const now = this.#now();
    let wait = 0;
    for (const { bucket } of costs) {
      wait = Math.max(wait, (this.#cooldownUntil.get(bucket) ?? 0) - now);
    }
    return wait;
  }

  /**
   * Đọc: trả envelope khi HTTP 2xx và `success: true`, còn lại ném `AppError`. `timestamp_too_far` thì đồng bộ lại
   * giờ server và thử lại đúng một lần (đọc idempotent, C10).
   */
  async #readRaw(
    method: "GET",
    path: string,
    signed: boolean,
    costs: readonly OndoRestCost[],
  ): Promise<Parsed> {
    for (let attempt = 0; ; attempt += 1) {
      const res = await this.#send(method, path, null, signed, costs);
      if (res.kind === "timeout") {
        throw new AppError(ErrorCode.ondoTimeout, "Ondo request timed out", { path });
      }
      if (res.kind === "network") {
        throw new AppError(ErrorCode.ondoUnavailable, "Ondo request failed", { path });
      }
      const parsed = this.#parse(res);
      const env = parsed.envelope;
      if (res.status === 429) {
        throw new AppError(ErrorCode.rateLimited, "Ondo rate limit reached", {
          path,
          status: 429,
          retryAfterMs: this.#retryAfterMs(costs),
          ondoErrorCode: env?.error_code ?? "too_many_requests",
          source: "ondo_429",
        });
      }
      if (env === null) {
        throw new AppError(ErrorCode.ondoUnavailable, "Ondo returned an unreadable response", {
          path,
          status: res.status,
        });
      }
      if (res.status >= 200 && res.status < 300 && env.success) {
        return parsed;
      }
      const ondoErrorCode = env.error_code ?? "";
      if (ondoErrorCode === "timestamp_too_far" && attempt === 0) {
        this.clock.invalidate();
        continue;
      }
      if (ondoErrorCode === "timestamp_too_far") this.clock.invalidate();
      throw new AppError(
        res.status >= 500 ? ErrorCode.ondoUnavailable : ErrorCode.ondoRejected,
        "Ondo returned an error",
        { path, status: res.status, ondoErrorCode, ondoError: scrubOndoText(env.error ?? "") },
      );
    }
  }

  async #readWithBody<T extends z.ZodType>(
    method: "GET",
    path: string,
    schema: T,
    costs: readonly OndoRestCost[],
    signed: boolean,
  ): Promise<{ items: z.output<T>; body: unknown }> {
    const parsed = await this.#readRaw(method, path, signed, costs);
    const result = schema.safeParse(parsed.envelope?.result);
    if (!result.success) throw schemaMismatch(path.split("?")[0] ?? path, result.error);
    return { items: result.data, body: parsed.json };
  }

  async #read<T extends z.ZodType>(
    method: "GET",
    path: string,
    schema: T,
    costs: readonly OndoRestCost[],
    signed: boolean,
  ): Promise<z.output<T>> {
    return (await this.#readWithBody(method, path, schema, costs, signed)).items;
  }

  async #write<T extends z.ZodType>(
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    body: unknown,
    schema: T,
    costs: readonly OndoRestCost[],
  ): Promise<OndoWriteOutcome<z.output<T>>> {
    const text = body === null ? null : JSON.stringify(body);
    const res = await this.#send(method, path, text, true, costs);
    if (res.kind === "timeout") return { outcome: "unknown", reason: "timeout" };
    if (res.kind === "network") return { outcome: "unknown", reason: "network" };

    const parsed = this.#parse(res);
    const env = parsed.envelope;
    if (res.status === 429) {
      // Bị chặn ở cổng hạn mức: chưa được xử lý.
      return {
        outcome: "rejected",
        status: 429,
        errorCode: env?.error_code ?? "too_many_requests",
        error: scrubOndoText(env?.error ?? ""),
        retryAfterMs: this.#retryAfterMs(costs),
      };
    }
    if (res.status >= 500) return { outcome: "unknown", reason: "http_5xx", status: res.status };
    if (env === null) return { outcome: "unknown", reason: "invalid_response", status: res.status };

    const ok = res.status >= 200 && res.status < 300;
    if (!ok && !env.success) {
      const errorCode = env.error_code ?? "";
      if (errorCode === "timestamp_too_far") this.clock.invalidate();
      return {
        outcome: "rejected",
        status: res.status,
        errorCode,
        error: scrubOndoText(env.error ?? ""),
      };
    }
    // 2xx mà `success: false`, hoặc 4xx mà `success: true`: không rõ ràng → không đoán.
    if (!ok || !env.success) {
      return { outcome: "unknown", reason: "invalid_response", status: res.status };
    }
    const result = schema.safeParse(env.result);
    if (!result.success) {
      // Ondo đã nhận (2xx) nhưng không đọc được kết quả: đối soát, không coi là thành công hay thất bại.
      return {
        outcome: "unknown",
        reason: "invalid_response",
        status: res.status,
        issues: schemaIssues(result.error),
      };
    }
    return { outcome: "ok", result: result.data };
  }
}

/** Lỗi zod → "đường.dẫn:mã" (tối đa 10), không kèm giá trị nhận được. */
export function schemaIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "(root)"}:${i.code}`);
}
