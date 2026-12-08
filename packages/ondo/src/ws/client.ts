import {
  initialBucket,
  reconnectDelay,
  takeTokens,
  type BucketState,
  type WebSocketFactory,
  type WebSocketLike,
} from "@drift/sodex";
import type { z } from "zod";

import type { OndoClock } from "../clock";
import { ONDO_PERPS_MARKET_PATTERN } from "../config";
import { ONDO_WS_BUCKET } from "../rate-limit/limits";
import { scrubOndoText } from "../redact";
import { ONDO_SIGNATURE_PATTERN, type OndoSigner } from "../signer";

import {
  ondoWsBookSchema,
  ondoWsFillSchema,
  ondoWsMarkPriceSchema,
  ondoWsMessageSchema,
  ondoWsOrderAmendSchema,
  ondoWsOrderSchema,
  ondoWsPositionSchema,
  ondoWsTradeSchema,
  type OndoWsBook,
  type OndoWsFill,
  type OndoWsMarkPrice,
  type OndoWsOrder,
  type OndoWsOrderAmend,
  type OndoWsPosition,
  type OndoWsTrade,
} from "./schemas";

// WS Ondo Perps (DEC-421, issue #673). Cùng cơ chế với `@drift/sodex` / `@drift/hyperliquid`: `WebSocketFactory`
// tiêm được, nối lại theo `reconnectDelay` (mũ + jitter, tối đa 30 s). Nguồn: ws-spec.json và Spot API guide mục 11–12.
//
// - Một kết nối: kênh public (sổ lệnh, trade, mark price) và, sau `login`, kênh private (`ordersPerps`,
//   `fillsPerps`, `positionsPerps`, `orderAmendsPerps`) cùng dead man's switch `cancelAllOrdersAfterPerps`.
// - Ping mỗi giây (Builder Integration Guide; server đóng kết nối im lặng 180 s). Không có tin nào trong `staleMs`
//   thì coi là chết và nối lại.
// - Mọi tin gửi đi qua token bucket 25/s, burst 50 (ws-spec.json), kể cả ping.
// - Tin nhận được parse bằng zod từng phần tử: phần tử sai bị bỏ riêng và báo `onError`, không bỏ cả batch. Bỏ một
//   phần tử private (lệnh, fill, vị thế) thì phát `onResyncNeeded` để engine đối soát qua REST.
// - Sau mỗi lần kết nối (đã login và Ondo đã ack mọi subscribe) phát `onResyncNeeded`: tin trước lúc đó không bao giờ
//   tới, nên engine đọc lại lệnh / fill / vị thế qua REST.

export const ONDO_WS_PING_INTERVAL_MS = 1_000;
export const ONDO_WS_STALE_MS = 10_000;
export const ONDO_WS_ACK_TIMEOUT_MS = 10_000;
/** Hàng đợi gửi tối đa; quá thì kết nối được coi là hỏng và nối lại. */
export const ONDO_WS_MAX_QUEUE = 500;
const OPEN = 1;

export type OndoPublicSubscription =
  | {
      channel: "depthBooksPerps";
      markets: string[];
      /** Số mức tối đa mỗi phía; 0 = không giới hạn. */
      limit?: number;
      /** Bước gộp giá (chuỗi thập phân), không phải số mức. */
      depthLevels?: string;
    }
  | { channel: "topOfBooksPerps"; markets: string[] }
  | { channel: "tradesPerps"; markets: string[]; numPastTrades?: number }
  | { channel: "markPricesPerps"; markets: string[] };

export type OndoPrivateSubscription =
  | { channel: "ordersPerps" | "fillsPerps" | "orderAmendsPerps"; markets?: string[] }
  | { channel: "positionsPerps" };

export type OndoSubscription = OndoPublicSubscription | OndoPrivateSubscription;

const PRIVATE_CHANNELS = new Set<string>([
  "ordersPerps",
  "fillsPerps",
  "orderAmendsPerps",
  "positionsPerps",
]);
export const ONDO_DMS_CHANNEL = "cancelAllOrdersAfterPerps";

export type OndoResyncReason =
  /** Kết nối đầu tiên đã sẵn sàng. */
  | "connected"
  /** Đã nối lại: có thể đã lỡ tin trong lúc mất kết nối. */
  | "reconnect"
  /** Bỏ một tin / phần tử private sai schema. */
  | "bad_private_message";

export interface OndoWsCallbacks {
  onBooks?(channel: "depthBooksPerps" | "topOfBooksPerps", books: OndoWsBook[]): void;
  onTrades?(trades: OndoWsTrade[]): void;
  onMarkPrices?(prices: OndoWsMarkPrice[]): void;
  onOrders?(orders: OndoWsOrder[]): void;
  onOrderAmends?(amends: OndoWsOrderAmend[]): void;
  onFills?(fills: OndoWsFill[]): void;
  onPositions?(positions: OndoWsPosition[]): void;
  /** Engine đối soát qua REST (lệnh đang mở, fill gần đây, vị thế). */
  onResyncNeeded(reason: OndoResyncReason): void;
  /** Lỗi parse, lỗi Ondo, mất kết nối… Không chứa payload (có thể là dữ liệu account) hay chữ ký. */
  onError(error: Error): void;
}

export interface OndoWsOptions {
  /** `ONDO_SANDBOX.wsUrl` hoặc `ONDO_PROD.wsUrl`. */
  url: string;
  callbacks: OndoWsCallbacks;
  /** Cần cho kênh private và dead man's switch; đi cùng `clock` (dùng chung với REST client). */
  auth?: { signer: OndoSigner; clock: OndoClock };
  createSocket?: WebSocketFactory;
  pingIntervalMs?: number;
  staleMs?: number;
  ackTimeoutMs?: number;
  now?: () => number;
}

type ConnState = "idle" | "open" | "loggedIn";

function subKey(sub: OndoSubscription): string {
  return JSON.stringify(sub);
}

function isPrivate(sub: OndoSubscription): sub is OndoPrivateSubscription {
  return PRIVATE_CHANNELS.has(sub.channel);
}

function validateSubscription(sub: OndoSubscription): void {
  const markets = "markets" in sub ? sub.markets : undefined;
  if (markets !== undefined) {
    if (markets.length === 0)
      throw new RangeError("Ondo WS subscription needs at least one market");
    for (const m of markets) {
      if (!ONDO_PERPS_MARKET_PATTERN.test(m)) throw new RangeError("Invalid Ondo market");
    }
  }
}

export class OndoWsClient {
  readonly #url: string;
  readonly #cb: OndoWsCallbacks;
  readonly #auth: { signer: OndoSigner; clock: OndoClock } | undefined;
  readonly #create: WebSocketFactory;
  readonly #pingMs: number;
  readonly #staleMs: number;
  readonly #ackTimeoutMs: number;
  readonly #now: () => number;
  readonly #subs = new Map<string, OndoSubscription>();

  #ws: WebSocketLike | null = null;
  #state: ConnState = "idle";
  #started = false;
  #closed = false;
  #hasConnected = false;
  #attempt = 0;
  #lastMessageAt = 0;
  /** Số subscribe chưa được ack trên kết nối hiện tại, theo channel. */
  readonly #pendingAcks = new Map<string, number>();
  #resyncPending: OndoResyncReason | null = null;
  #dmsSeconds: number | null = null;

  #queue: string[] = [];
  #bucket: BucketState;
  #flushTimer: ReturnType<typeof setTimeout> | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #ackTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: OndoWsOptions) {
    this.#url = options.url;
    this.#cb = options.callbacks;
    this.#auth = options.auth;
    this.#create = options.createSocket ?? ((url) => new WebSocket(url));
    this.#pingMs = options.pingIntervalMs ?? ONDO_WS_PING_INTERVAL_MS;
    this.#staleMs = options.staleMs ?? ONDO_WS_STALE_MS;
    this.#ackTimeoutMs = options.ackTimeoutMs ?? ONDO_WS_ACK_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
    this.#bucket = initialBucket(ONDO_WS_BUCKET, this.#now());
  }

  /** `open`: đã kết nối; `loggedIn`: đã login (kênh private hoạt động). */
  get state(): ConnState {
    return this.#state;
  }

  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#open();
  }

  close(): void {
    this.#closed = true;
    this.#clearTimers();
    this.#queue = [];
    const ws = this.#ws;
    this.#ws = null;
    this.#state = "idle";
    ws?.close();
  }

  subscribe(sub: OndoSubscription): void {
    validateSubscription(sub);
    if (isPrivate(sub) && this.#auth === undefined) {
      throw new Error("Ondo private channels need a signer");
    }
    const key = subKey(sub);
    if (this.#subs.has(key)) return;
    this.#subs.set(key, sub);
    if (this.#canSend(sub)) this.#sendSub("subscribe", sub);
  }

  unsubscribe(sub: OndoSubscription): void {
    const key = subKey(sub);
    if (!this.#subs.delete(key)) return;
    if (this.#canSend(sub)) this.#enqueue({ op: "unsubscribe", ...sub });
  }

  /**
   * Bật dead man's switch: Ondo huỷ MỌI lệnh Perps của account nếu không nhận tin nào từ client trong
   * `timeoutSeconds` (ping cũng tính). Tự bật lại sau mỗi lần nối lại. Bộ hẹn giờ là của cả account: bật ở kết nối
   * khác sẽ thay cái này (Spot API guide mục 12).
   */
  armDeadManSwitch(timeoutSeconds: number): void {
    if (this.#auth === undefined) throw new Error("Ondo dead man's switch needs a signer");
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) {
      throw new RangeError("timeoutSeconds must be a positive integer");
    }
    this.#dmsSeconds = timeoutSeconds;
    if (this.#state === "loggedIn") this.#sendDms();
  }

  /** Tắt dead man's switch. Không huỷ lệnh đang có. */
  disarmDeadManSwitch(): void {
    const wasArmed = this.#dmsSeconds !== null;
    this.#dmsSeconds = null;
    if (wasArmed && this.#state === "loggedIn") {
      // Spec Perps bắt buộc `timeout_seconds` cả khi unsubscribe; 0 = tắt (Spot API guide mục 12).
      this.#enqueue({ op: "unsubscribe", channel: ONDO_DMS_CHANNEL, timeout_seconds: 0 });
    }
  }

  // --- Kết nối ---------------------------------------------------------------------------------------------------

  #canSend(sub: OndoSubscription): boolean {
    return isPrivate(sub) ? this.#state === "loggedIn" : this.#state !== "idle";
  }

  #open(): void {
    const ws = this.#create(this.#url);
    this.#ws = ws;
    ws.addEventListener("open", () => {
      if (this.#ws !== ws) return;
      this.#state = "open";
      this.#lastMessageAt = this.#now();
      this.#bucket = initialBucket(ONDO_WS_BUCKET, this.#now());
      this.#resyncPending = this.#hasConnected ? "reconnect" : "connected";
      this.#hasConnected = true;
      this.#pendingAcks.clear();
      this.#startPing(ws);
      for (const sub of this.#subs.values()) if (!isPrivate(sub)) this.#sendSub("subscribe", sub);
      // Login và subscribe phải được ack trong `ackTimeoutMs`, nếu không thì nối lại.
      this.#armAckTimer(ws);
      if (this.#auth === undefined) {
        this.#attempt = 0;
        this.#maybeResync();
      } else {
        void this.#login(ws, this.#auth);
      }
    });
    ws.addEventListener("message", (event) => {
      if (this.#ws !== ws) return;
      this.#lastMessageAt = this.#now();
      if (typeof event.data === "string") this.#handle(ws, event.data);
    });
    ws.addEventListener("close", () => {
      this.#drop(ws, "Ondo WS closed");
    });
    ws.addEventListener("error", () => {
      this.#drop(ws, "Ondo WS error");
    });
  }

  async #login(ws: WebSocketLike, auth: { signer: OndoSigner; clock: OndoClock }): Promise<void> {
    let time: string;
    let sign: string;
    try {
      time = await auth.clock.timestamp();
      sign = await auth.signer.signWsLogin({ time });
    } catch {
      if (this.#ws === ws) this.#drop(ws, "Ondo WS login signing failed");
      return;
    }
    if (this.#ws !== ws) return;
    if (!ONDO_SIGNATURE_PATTERN.test(sign)) {
      this.#drop(ws, "Ondo signer returned an invalid signature");
      return;
    }
    this.#enqueue({ op: "login", args: { key: auth.signer.keyId, time, sign } });
  }

  #onLoggedIn(ws: WebSocketLike): void {
    this.#state = "loggedIn";
    this.#attempt = 0;
    for (const sub of this.#subs.values()) if (isPrivate(sub)) this.#sendSub("subscribe", sub);
    if (this.#dmsSeconds !== null) this.#sendDms();
    this.#armAckTimer(ws);
    this.#maybeResync();
  }

  #drop(ws: WebSocketLike, reason: string): void {
    if (this.#ws !== ws) return;
    this.#ws = null;
    this.#state = "idle";
    this.#clearTimers();
    this.#queue = [];
    this.#pendingAcks.clear();
    ws.close();
    if (this.#closed) return;
    this.#cb.onError(new Error(reason));
    const delay = reconnectDelay(this.#attempt);
    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#open();
    }, delay);
  }

  #startPing(ws: WebSocketLike): void {
    if (this.#pingTimer !== null) clearInterval(this.#pingTimer);
    this.#pingTimer = setInterval(() => {
      if (this.#ws !== ws) return;
      if (this.#now() - this.#lastMessageAt > this.#staleMs) {
        this.#drop(ws, "Ondo WS went quiet");
        return;
      }
      // Không chồng ping khi hàng đợi còn tin (đang bị giới hạn tốc độ).
      if (this.#queue.length === 0) this.#enqueue({ op: "ping" });
    }, this.#pingMs);
  }

  #armAckTimer(ws: WebSocketLike): void {
    if (this.#ackTimer !== null) clearTimeout(this.#ackTimer);
    this.#ackTimer = setTimeout(() => {
      this.#ackTimer = null;
      if (this.#ws !== ws) return;
      if (this.#pendingAcks.size > 0 || (this.#auth !== undefined && this.#state !== "loggedIn")) {
        this.#drop(ws, "Ondo WS subscribe / login was not acknowledged");
      }
    }, this.#ackTimeoutMs);
  }

  #maybeResync(): void {
    if (this.#resyncPending === null || this.#pendingAcks.size > 0) return;
    if (this.#auth !== undefined && this.#state !== "loggedIn") return;
    const reason = this.#resyncPending;
    this.#resyncPending = null;
    this.#cb.onResyncNeeded(reason);
  }

  // --- Gửi -------------------------------------------------------------------------------------------------------

  #sendSub(op: "subscribe", sub: OndoSubscription): void {
    this.#pendingAcks.set(sub.channel, (this.#pendingAcks.get(sub.channel) ?? 0) + 1);
    this.#enqueue({ op, ...sub });
  }

  #sendDms(): void {
    if (this.#dmsSeconds === null) return;
    this.#enqueue({
      op: "subscribe",
      channel: ONDO_DMS_CHANNEL,
      timeout_seconds: this.#dmsSeconds,
    });
  }

  #enqueue(message: Record<string, unknown>): void {
    const ws = this.#ws;
    if (ws === null) return;
    if (this.#queue.length >= ONDO_WS_MAX_QUEUE) {
      this.#drop(ws, "Ondo WS send queue overflowed");
      return;
    }
    this.#queue.push(JSON.stringify(message));
    this.#flush();
  }

  #flush(): void {
    const ws = this.#ws;
    if (ws === null || this.#flushTimer !== null) return;
    while (this.#queue.length > 0) {
      if (ws.readyState !== OPEN) return;
      const result = takeTokens(ONDO_WS_BUCKET, this.#bucket, 1, this.#now());
      this.#bucket = result.state;
      if (!result.allowed) {
        this.#flushTimer = setTimeout(() => {
          this.#flushTimer = null;
          this.#flush();
        }, result.retryAfterMs);
        return;
      }
      const next = this.#queue.shift();
      if (next !== undefined) ws.send(next);
    }
  }

  #clearTimers(): void {
    for (const t of [this.#flushTimer, this.#ackTimer, this.#reconnectTimer]) {
      if (t !== null) clearTimeout(t);
    }
    if (this.#pingTimer !== null) clearInterval(this.#pingTimer);
    this.#flushTimer = null;
    this.#ackTimer = null;
    this.#reconnectTimer = null;
    this.#pingTimer = null;
  }

  // --- Nhận ------------------------------------------------------------------------------------------------------

  #hasPrivateSubs(): boolean {
    for (const sub of this.#subs.values()) if (isPrivate(sub)) return true;
    return false;
  }

  #handle(ws: WebSocketLike, raw: string): void {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      this.#cb.onError(new Error("Ondo WS sent invalid JSON"));
      if (this.#hasPrivateSubs()) this.#cb.onResyncNeeded("bad_private_message");
      return;
    }
    const message = ondoWsMessageSchema.safeParse(body);
    if (!message.success) {
      this.#cb.onError(new Error("Ondo WS message did not match schema"));
      if (this.#hasPrivateSubs()) this.#cb.onResyncNeeded("bad_private_message");
      return;
    }
    const m = message.data;
    switch (m.type) {
      case "pong":
      case "unsubscribed":
        return;
      case "loggedIn":
        if (this.#state === "open") this.#onLoggedIn(ws);
        return;
      case "subscribed": {
        // Sandbox (2026-12-08): ack có `channel` và `data` là subscribe đã gửi.
        const channel = m.channel;
        if (channel !== undefined) {
          const left = (this.#pendingAcks.get(channel) ?? 0) - 1;
          if (left > 0) this.#pendingAcks.set(channel, left);
          else this.#pendingAcks.delete(channel);
        }
        this.#maybeResync();
        return;
      }
      case "error": {
        // `msg` thuộc danh sách cố định của spec (WebSocketError); vẫn che phòng khi Ondo đổi.
        const text = scrubOndoText(m.msg ?? "unknown");
        this.#cb.onError(new Error(`Ondo WS error: ${text}`));
        // Lỗi trước khi login xong (login bị từ chối, quá nhiều kết nối): nối lại theo backoff.
        if (this.#auth !== undefined && this.#state === "open")
          this.#drop(ws, "Ondo WS login failed");
        return;
      }
      case "update":
        this.#dispatch(m.channel, m.data);
        return;
    }
  }

  #dispatch(channel: string | undefined, data: unknown): void {
    if (channel === undefined) return;
    switch (channel) {
      case "depthBooksPerps":
      case "topOfBooksPerps": {
        const books = this.#items(channel, data, ondoWsBookSchema);
        if (books.length > 0) this.#cb.onBooks?.(channel, books);
        return;
      }
      case "tradesPerps": {
        const trades = this.#items(channel, data, ondoWsTradeSchema);
        if (trades.length > 0) this.#cb.onTrades?.(trades);
        return;
      }
      case "markPricesPerps": {
        const prices = this.#items(channel, data, ondoWsMarkPriceSchema);
        if (prices.length > 0) this.#cb.onMarkPrices?.(prices);
        return;
      }
      case "ordersPerps": {
        const orders = this.#items(channel, data, ondoWsOrderSchema);
        if (orders.length > 0) this.#cb.onOrders?.(orders);
        return;
      }
      case "orderAmendsPerps": {
        const amends = this.#items(channel, data, ondoWsOrderAmendSchema);
        if (amends.length > 0) this.#cb.onOrderAmends?.(amends);
        return;
      }
      case "fillsPerps": {
        const fills = this.#items(channel, data, ondoWsFillSchema);
        if (fills.length > 0) this.#cb.onFills?.(fills);
        return;
      }
      case "positionsPerps": {
        const positions = this.#items(channel, data, ondoWsPositionSchema);
        if (positions.length > 0) this.#cb.onPositions?.(positions);
        return;
      }
      default:
        // `cancelAllOrdersAfterPerps` và kênh khác: không có dữ liệu engine dùng.
        return;
    }
  }

  /** Parse từng phần tử; phần tử sai bị bỏ riêng và báo lỗi (không kèm dữ liệu). */
  #items<T extends z.ZodType>(channel: string, data: unknown, schema: T): z.output<T>[] {
    const list = Array.isArray(data) ? (data as unknown[]) : null;
    const out: z.output<T>[] = [];
    let invalid = 0;
    if (list === null) {
      invalid = 1;
    } else {
      for (const item of list) {
        const parsed = schema.safeParse(item);
        if (parsed.success) out.push(parsed.data);
        else invalid += 1;
      }
    }
    if (invalid > 0) {
      this.#cb.onError(
        new Error(
          `Ondo WS ${channel}: skipped ${String(invalid)} item(s) that did not match schema`,
        ),
      );
      if (PRIVATE_CHANNELS.has(channel)) this.#cb.onResyncNeeded("bad_private_message");
    }
    return out;
  }
}
