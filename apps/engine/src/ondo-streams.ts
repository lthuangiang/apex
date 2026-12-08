import {
  OndoWsClient,
  type OndoClock,
  type OndoSigner,
  type OndoWsFill,
  type OndoWsOrder,
} from "@drift/ondo";
import { dec } from "@drift/shared";
import type { WebSocketFactory } from "@drift/sodex";
import type { Logger } from "pino";

import type { UserStreams } from "./engine";
import type { OndoAccountRef } from "./gateway";

// User stream Ondo của engine (P4, issue #675, DEC-422): mỗi account Ondo đang có bot thật một `OndoWsClient` đã login,
// subscribe `ordersPerps` + `fillsPerps`. Lệnh mở vị thế chỉ đi khi cả hai kênh đã được Ondo ack trên kết nối hiện tại
// (`ready`), như user stream SoDEX (DEC-303). Mỗi lần kết nối sẵn sàng (lần đầu / nối lại / bỏ một tin private sai
// schema) → `onStreamGap`: engine đối soát lệnh của account qua REST (`client:<id>` và fill gần đây).
//
// Dead man's switch: account có bot đang chạy giữ `cancelAllOrdersAfterPerps` bật với `DEAD_MAN_SECONDS`. Ping 1 s của
// WS client làm mới bộ hẹn giờ liên tục; client tự bật lại sau mỗi lần nối lại. Engine chết / mất mạng quá 10 s thì Ondo
// huỷ MỌI lệnh Perps của account (kể cả lệnh của bot đang pause trên cùng account: bộ hẹn giờ là của cả account).

/** Số giây của dead man's switch (brief #675: ~10 s). */
export const DEAD_MAN_SECONDS = 10;

/** Phần engine mà stream gọi vào (để test thay bằng bản giả). */
export interface OndoStreamSink {
  onTrade(
    accountId: string,
    t: {
      tradeId: string;
      clOrdID: string;
      price: string;
      quantity: string;
      fee: string;
      builderFee: string | null;
      isMaker: boolean;
      at: number;
    },
  ): Promise<void>;
  onFill(
    accountId: string,
    clOrdID: string,
    totalFilled: string,
    avgPrice: string,
    fee: string,
    at: number,
  ): Promise<void>;
  onOrderClosed(
    accountId: string,
    clOrdID: string,
    state: "rejected" | "cancelled" | "filled",
    at: number,
    reason?: string | null,
  ): Promise<void>;
  onStreamGap(accountId: string, engine?: "spot" | "perps"): void;
}

export interface OndoStreamsDeps {
  sink: () => OndoStreamSink;
  wsUrlOf: (account: OndoAccountRef) => string;
  authOf: (account: OndoAccountRef) => { signer: OndoSigner; clock: OndoClock };
  log: Pick<Logger, "info" | "warn">;
  createSocket?: WebSocketFactory;
  now?: () => number;
  deadManSeconds?: number;
}

interface Entry {
  account: OndoAccountRef;
  client: OndoWsClient;
  /** Đã nhận `onResyncNeeded` trên kết nối hiện tại (login + mọi subscribe đã ack). */
  ready: boolean;
  deadMan: boolean;
  /** Phí luỹ kế lần trước theo `orderId` (tin `ordersPerps` báo phí luỹ kế; engine cần phí của phần mới khớp). */
  feeSeen: Map<string, { filled: string; fee: string }>;
}

function closedOf(o: OndoWsOrder): "cancelled" | "filled" | null {
  if (o.status === "fullyfilled") return "filled";
  if (o.status === "canceled") return "cancelled";
  return null;
}

function timeOf(o: OndoWsOrder, fallback: number): number {
  const at = o.filledAt ?? o.canceledAt ?? o.amendedAt ?? o.createdAt;
  const ms = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isFinite(ms) ? ms : fallback;
}

export class OndoStreams implements UserStreams<OndoAccountRef> {
  readonly #entries = new Map<string, Entry>();
  readonly #d: OndoStreamsDeps;
  readonly #dmsSeconds: number;

  constructor(deps: OndoStreamsDeps) {
    this.#d = deps;
    this.#dmsSeconds = deps.deadManSeconds ?? DEAD_MAN_SECONDS;
  }

  open(account: OndoAccountRef, engine: "spot" | "perps"): void {
    // Ondo chỉ có Perps.
    if (engine !== "perps") return;
    const cur = this.#entries.get(account.id);
    // Key đổi (xoá rồi kết nối key mới): đóng kết nối cũ, login lại bằng key mới.
    if (cur !== undefined && cur.account.keyId === account.keyId) return;
    if (cur !== undefined) this.#close(account.id);
    const entry: Entry = {
      account,
      client: undefined as unknown as OndoWsClient,
      ready: false,
      deadMan: false,
      feeSeen: new Map(),
    };
    const id = account.id;
    entry.client = new OndoWsClient({
      url: this.#d.wsUrlOf(account),
      auth: this.#d.authOf(account),
      ...(this.#d.createSocket === undefined ? {} : { createSocket: this.#d.createSocket }),
      ...(this.#d.now === undefined ? {} : { now: this.#d.now }),
      callbacks: {
        onOrders: (list) => {
          for (const o of list) this.#onOrder(entry, o);
        },
        onFills: (list) => {
          for (const f of list) this.#onFillMsg(entry, f);
        },
        onResyncNeeded: (reason) => {
          if (this.#entries.get(id) !== entry) return;
          if (reason !== "bad_private_message") entry.ready = true;
          this.#d.sink().onStreamGap(id, "perps");
          this.#d.log.info({ accountId: id, reason }, "ondo stream ready; reconciling");
        },
        onError: (error) => {
          // Mất kết nối: chưa sẵn sàng tới khi login + subscribe lại xong. Không ghi payload (có thể là dữ liệu account).
          if (entry.client.state !== "loggedIn") entry.ready = false;
          this.#d.log.warn({ accountId: id, err: error.message }, "ondo stream error");
        },
      },
    });
    entry.client.subscribe({ channel: "ordersPerps" });
    entry.client.subscribe({ channel: "fillsPerps" });
    this.#entries.set(id, entry);
    entry.client.start();
    this.#d.log.info({ accountId: id }, "ondo stream connecting");
  }

  ready(accountId: string, engine: "spot" | "perps"): boolean {
    if (engine !== "perps") return false;
    const e = this.#entries.get(accountId);
    return e !== undefined && e.ready && e.client.state === "loggedIn";
  }

  /**
   * Gọi sau mỗi vòng tick với `engine.activeOndoAccounts()`: mở stream còn thiếu, đóng stream không còn cần, bật / tắt
   * dead man's switch theo account có bot đang chạy hay không.
   */
  sync(wanted: readonly { account: OndoAccountRef; deadMan: boolean }[]): void {
    const want = new Map(wanted.map((w) => [w.account.id, w]));
    for (const id of [...this.#entries.keys()]) if (!want.has(id)) this.#close(id);
    for (const w of want.values()) {
      this.open(w.account, "perps");
      const e = this.#entries.get(w.account.id);
      if (e === undefined || e.deadMan === w.deadMan) continue;
      e.deadMan = w.deadMan;
      if (w.deadMan) e.client.armDeadManSwitch(this.#dmsSeconds);
      else e.client.disarmDeadManSwitch();
      this.#d.log.info(
        { accountId: w.account.id, deadMan: w.deadMan, seconds: this.#dmsSeconds },
        w.deadMan ? "ondo dead man's switch armed" : "ondo dead man's switch disarmed",
      );
    }
  }

  /** Trạng thái để test / log. */
  status(accountId: string): { ready: boolean; deadMan: boolean } | undefined {
    const e = this.#entries.get(accountId);
    return e === undefined
      ? undefined
      : { ready: this.ready(accountId, "perps"), deadMan: e.deadMan };
  }

  close(): void {
    for (const id of [...this.#entries.keys()]) this.#close(id);
  }

  #close(id: string): void {
    const e = this.#entries.get(id);
    if (e === undefined) return;
    this.#entries.delete(id);
    // Đóng kết nối có chủ đích: không tắt DMS trước (bot đã dừng hết thì DMS đã tắt ở `sync`).
    e.client.close();
    this.#d.log.info({ accountId: id }, "ondo stream closed");
  }

  #onFillMsg(e: Entry, f: OndoWsFill): void {
    // Fill không có `clientOrderId` không phải lệnh DeskLabs gửi (mọi lệnh engine đều có): bỏ qua.
    if (f.clientOrderId === undefined) return;
    const at = Date.parse(f.time);
    void this.#d
      .sink()
      .onTrade(e.account.id, {
        tradeId: f.id,
        clOrdID: f.clientOrderId,
        price: f.price,
        quantity: f.size,
        fee: f.fee ?? "0",
        builderFee: null,
        isMaker: f.isMaker,
        at: Number.isFinite(at) ? at : (this.#d.now ?? Date.now)(),
      })
      .catch((error: unknown) => {
        this.#d.log.warn({ err: error, accountId: e.account.id }, "ondo trade handling failed");
      });
  }

  #onOrder(e: Entry, o: OndoWsOrder): void {
    const clOrdID = o.clientOrderId;
    if (clOrdID === undefined) return;
    const id = e.account.id;
    const at = timeOf(o, (this.#d.now ?? Date.now)());
    const closed = closedOf(o);
    const filled = o.filledSize ?? "0";
    const hasFill = dec(filled).gt(0) && o.filledCost !== undefined;
    let fee = "0";
    if (hasFill) {
      // Phí của phần mới khớp = phí luỹ kế − phí luỹ kế lần trước. Chưa thấy lần nào (sau khi engine khởi động lại) mà
      // lệnh đã khớp nhiều lần: chia theo tỉ lệ `lastFillSize` (câu hỏi sandbox #675: `fee` có luỹ kế không).
      const cumulative = dec(o.fee ?? "0");
      const prev = e.feeSeen.get(o.orderId);
      if (prev !== undefined) fee = cumulative.sub(prev.fee).toString();
      else if (o.lastFillSize === undefined || dec(o.lastFillSize).gte(filled))
        fee = cumulative.toString();
      else fee = cumulative.mul(o.lastFillSize).div(filled).toString();
      if (dec(fee).lt(0)) fee = "0";
      e.feeSeen.set(o.orderId, { filled, fee: cumulative.toString() });
    }
    if (closed !== null) e.feeSeen.delete(o.orderId);
    if (closed === null && !hasFill) return;
    const sink = this.#d.sink();
    void (async () => {
      if (hasFill)
        await sink.onFill(
          id,
          clOrdID,
          filled,
          dec(o.filledCost ?? "0")
            .div(filled)
            .toString(),
          fee,
          at,
        );
      if (closed !== null)
        await sink.onOrderClosed(id, clOrdID, closed, at, o.cancelReason ?? null);
    })().catch((error: unknown) => {
      this.#d.log.warn({ err: error, accountId: id }, "ondo order update handling failed");
    });
  }
}
