import { OndoClock, type OndoSigner } from "@drift/ondo";
import type { WebSocketLike } from "@drift/sodex";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OndoAccountRef } from "../src/gateway";
import { DEAD_MAN_SECONDS, OndoStreams, type OndoStreamSink } from "../src/ondo-streams";

// User stream Ondo của engine (#675): socket giả, signer giả, đồng hồ giả. Không gọi mạng, không có key thật.

class FakeSocket implements WebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  closed = false;
  readonly #l = new Map<string, ((event: never) => void)[]>();
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  addEventListener(type: string, listener: (event: never) => void): void {
    this.#l.set(type, [...(this.#l.get(type) ?? []), listener]);
  }
  #emit(type: string, event: unknown): void {
    for (const l of this.#l.get(type) ?? []) (l as (e: unknown) => void)(event);
  }
  open(): void {
    this.readyState = 1;
    this.#emit("open", {});
  }
  server(message: unknown): void {
    this.#emit("message", { data: JSON.stringify(message) });
  }
  drop(): void {
    this.readyState = 3;
    this.#emit("close", { code: 1006 });
  }
  messages(): Record<string, unknown>[] {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const signer: OndoSigner = {
  keyId: "ondoKeyId_TESTONLY",
  signRest: () => Promise.resolve("ab".repeat(32)),
  signWsLogin: () => Promise.resolve("ab".repeat(32)),
};

const ACCOUNT: OndoAccountRef = {
  venue: "ondo",
  id: "acc-1",
  keyId: "ondoKeyId_TESTONLY",
  last4: "ONLY",
  environment: "sandbox",
};

const ack = (channel: string) => ({ type: "subscribed", channel });

function setup() {
  const sockets: FakeSocket[] = [];
  const calls: string[] = [];
  const sink: OndoStreamSink = {
    onTrade: (id, t) => {
      calls.push(
        `trade:${id}:${t.tradeId}:${t.clOrdID}:${t.quantity}:${t.fee}:${String(t.builderFee)}`,
      );
      return Promise.resolve();
    },
    onFill: (id, cl, total, avg, fee) => {
      calls.push(`fill:${id}:${cl}:${total}:${avg}:${fee}`);
      return Promise.resolve();
    },
    onOrderClosed: (id, cl, state) => {
      calls.push(`closed:${id}:${cl}:${state}`);
      return Promise.resolve();
    },
    onStreamGap: (id, engine) => {
      calls.push(`gap:${id}:${String(engine)}`);
    },
  };
  const clock = new OndoClock({
    sample: () =>
      Promise.resolve({
        serverTimeMs: Date.now(),
        sentAtMs: Date.now(),
        receivedAtMs: Date.now(),
        source: "status",
      }),
  });
  const streams = new OndoStreams({
    sink: () => sink,
    wsUrlOf: () => "wss://api.ondoperps-sandbox.xyz/ws",
    authOf: () => ({ signer, clock }),
    log: { info: () => undefined, warn: () => undefined },
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
  });
  const last = () => {
    const s = sockets.at(-1);
    if (s === undefined) throw new Error("no socket");
    return s;
  };
  /** Mở, login, ack hai kênh private. */
  const handshake = async () => {
    last().open();
    await vi.advanceTimersByTimeAsync(0);
    last().server({ type: "loggedIn" });
    last().server(ack("ordersPerps"));
    last().server(ack("fillsPerps"));
  };
  return { streams, sockets, calls, last, handshake };
}

const dms = (s: FakeSocket) =>
  s.messages().filter((m) => m.channel === "cancelAllOrdersAfterPerps");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-08T08:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("OndoStreams", () => {
  it("is ready only after login and both private channels are acknowledged, then reconciles", async () => {
    const { streams, calls, last } = setup();
    streams.sync([{ account: ACCOUNT, deadMan: false }]);
    expect(streams.ready(ACCOUNT.id, "perps")).toBe(false);
    last().open();
    await vi.advanceTimersByTimeAsync(0);
    last().server({ type: "loggedIn" });
    expect(last().messages().slice(1)).toEqual([
      { op: "subscribe", channel: "ordersPerps" },
      { op: "subscribe", channel: "fillsPerps" },
    ]);
    last().server(ack("ordersPerps"));
    expect(streams.ready(ACCOUNT.id, "perps")).toBe(false);
    last().server(ack("fillsPerps"));
    expect(streams.ready(ACCOUNT.id, "perps")).toBe(true);
    // Ondo không có Spot.
    expect(streams.ready(ACCOUNT.id, "spot")).toBe(false);
    expect(calls).toEqual([`gap:${ACCOUNT.id}:perps`]);
  });

  it("arms the dead man's switch for an account with running bots, refreshes it by ping and re-arms after a reconnect", async () => {
    const { streams, sockets, calls, last, handshake } = setup();
    streams.sync([{ account: ACCOUNT, deadMan: true }]);
    await handshake();
    expect(dms(last())).toEqual([
      {
        op: "subscribe",
        channel: "cancelAllOrdersAfterPerps",
        timeout_seconds: DEAD_MAN_SECONDS,
      },
    ]);
    expect(DEAD_MAN_SECONDS).toBe(10);
    // Ping mỗi giây làm mới bộ hẹn giờ của Ondo (mọi tin từ client đều tính).
    last().server({ type: "pong" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(
      last()
        .messages()
        .filter((m) => m.op === "ping").length,
    ).toBeGreaterThanOrEqual(3);
    // Sync lại không gửi trùng.
    streams.sync([{ account: ACCOUNT, deadMan: true }]);
    expect(dms(last())).toHaveLength(1);

    // Mất kết nối: chưa sẵn sàng, rồi login lại và bật lại DMS, đối soát lại (reconnect).
    last().drop();
    expect(streams.ready(ACCOUNT.id, "perps")).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);
    await handshake();
    expect(dms(last())).toEqual([
      {
        op: "subscribe",
        channel: "cancelAllOrdersAfterPerps",
        timeout_seconds: DEAD_MAN_SECONDS,
      },
    ]);
    expect(streams.ready(ACCOUNT.id, "perps")).toBe(true);
    expect(calls.filter((c) => c.startsWith("gap:"))).toHaveLength(2);

    // Không còn bot chạy: tắt DMS (không huỷ lệnh đang có). Không còn cần account: đóng kết nối.
    streams.sync([{ account: ACCOUNT, deadMan: false }]);
    expect(dms(last()).at(-1)).toEqual({
      op: "unsubscribe",
      channel: "cancelAllOrdersAfterPerps",
      timeout_seconds: 0,
    });
    streams.sync([]);
    expect(last().closed).toBe(true);
    expect(streams.status(ACCOUNT.id)).toBeUndefined();
  });

  it("maps fills to trades and order updates to fills / closes with the fee of the new part", async () => {
    const { streams, calls, last, handshake } = setup();
    streams.sync([{ account: ACCOUNT, deadMan: true }]);
    await handshake();
    calls.length = 0;
    const order = {
      orderId: "197ec08e001658690721be129e7fa595",
      clientOrderId: "dabc123-1-ff-0",
      side: "buy",
      market: "NVDA-USD.P",
      size: "2",
      createdAt: "2026-12-08T08:00:00Z",
    };
    last().server({
      type: "update",
      channel: "fillsPerps",
      data: [
        {
          id: "70a37d8f972f2494837f9dba8364cbb4",
          orderId: order.orderId,
          clientOrderId: order.clientOrderId,
          market: "NVDA-USD.P",
          price: "130",
          size: "1",
          side: "buy",
          fee: "0.03",
          time: "2026-12-08T08:00:01Z",
          isMaker: true,
        },
        // Không có clientOrderId: không phải lệnh DeskLabs gửi.
        {
          id: "80a37d8f972f2494837f9dba8364cbb4",
          orderId: "x",
          market: "NVDA-USD.P",
          price: "130",
          size: "1",
          side: "buy",
          time: "2026-12-08T08:00:01Z",
          isMaker: false,
        },
      ],
    });
    last().server({
      type: "update",
      channel: "ordersPerps",
      data: [
        {
          ...order,
          status: "open",
          filledSize: "1",
          lastFillSize: "1",
          filledCost: "130",
          fee: "0.03",
        },
        {
          ...order,
          status: "fullyfilled",
          filledSize: "2",
          lastFillSize: "1",
          filledCost: "262",
          fee: "0.05",
          filledAt: "2026-12-08T08:00:02Z",
        },
        { ...order, clientOrderId: "c2", orderId: "o2", status: "canceled", filledSize: "0" },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    // Lệnh khác nhau chạy song song (engine xếp hàng theo lệnh); trong một lệnh, fill luôn trước close.
    expect(calls.filter((c) => c.includes("dabc123"))).toEqual([
      `trade:${ACCOUNT.id}:70a37d8f972f2494837f9dba8364cbb4:dabc123-1-ff-0:1:0.03:null`,
      `fill:${ACCOUNT.id}:dabc123-1-ff-0:1:130:0.03`,
      `fill:${ACCOUNT.id}:dabc123-1-ff-0:2:131:0.02`,
      `closed:${ACCOUNT.id}:dabc123-1-ff-0:filled`,
    ]);
    expect(calls).toContain(`closed:${ACCOUNT.id}:c2:cancelled`);
  });

  it("opens nothing for an empty list (flag off: engine returns no Ondo accounts)", () => {
    const { streams, sockets } = setup();
    streams.sync([]);
    expect(sockets).toHaveLength(0);
  });
});
