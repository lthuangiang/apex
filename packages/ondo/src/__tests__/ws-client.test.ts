import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OndoClock } from "../clock";
import { ONDO_SANDBOX } from "../config";
import { OndoWsClient, type OndoResyncReason, type OndoWsCallbacks } from "../ws/client";

import { FAKE_KEY_ID, FAKE_SECRET, FakeOndoSigner, hmacHex } from "./fake-signer";
import { FakeSocket } from "./helpers";

// Tin public dưới đây ghi từ WS sandbox ngày 2026-12-08 (chỉ dữ liệu thị trường). Tin private viết tay theo
// ws-spec.json (không có account thật).
const SANDBOX_MARK = {
  type: "update",
  channel: "markPricesPerps",
  sequence: 26503,
  timestamp: "2026-12-08T08:28:06.339331586Z",
  data: [
    {
      market: "NVDA-USD.P",
      markPrice: "133.37397",
      oraclePrice: "133.3739709769521131",
      lastExternalPrice: "133.3739709769521131",
      lastUpdatedTime: "2026-12-08T08:28:06.051330731Z",
    },
  ],
};
const SANDBOX_BOOK = {
  type: "update",
  channel: "depthBooksPerps",
  sequence: 1,
  timestamp: "2026-12-08T08:28:06.343331598Z",
  data: [
    {
      market: "NVDA-USD.P",
      time: "2026-12-08T08:28:06.211331206Z",
      asks: [
        ["133.45", "1439.52"],
        ["133.48", "1149.91"],
      ],
      bids: [
        ["133.28", "990.22"],
        ["133.12", "15"],
      ],
      limit: 2,
    },
  ],
};
const SANDBOX_TRADE = {
  type: "update",
  channel: "tradesPerps",
  sequence: 5,
  timestamp: "2026-12-08T08:28:06.343331598Z",
  data: [
    {
      market: "NVDA-USD.P",
      price: "133.47",
      size: "15",
      cost: "2002.05",
      aggressor_side: "sell",
      time: "2026-12-08T08:01:23.505570207Z",
      id: "6ff1649382ed1d8686857cdc8bedc750",
    },
  ],
};
const ack = (channel: string) => ({
  type: "subscribed",
  channel,
  timestamp: "2026-12-08T08:28:06Z",
});

const ORDER = {
  orderId: "197ec08e001658690721be129e7fa595",
  clientOrderId: "drift-bot1-0001",
  side: "buy",
  price: "133.25",
  size: "1.5",
  market: "NVDA-USD.P",
  filledSize: "0",
  status: "open",
  createdAt: "2026-12-08T08:00:00Z",
  type: "limit",
};
const FILL = {
  id: "70a37d8f972f2494837f9dba8364cbb4",
  orderId: ORDER.orderId,
  market: "NVDA-USD.P",
  price: "133.25",
  size: "0.5",
  side: "buy",
  direction: "open long",
  time: "2026-12-08T08:00:01Z",
  isMaker: true,
};

interface Recorder extends OndoWsCallbacks {
  events: string[];
  resyncs: OndoResyncReason[];
  errors: string[];
}

function recorder(): Recorder {
  const r: Recorder = {
    events: [],
    resyncs: [],
    errors: [],
    onBooks: (channel, books) => r.events.push(`books:${channel}:${String(books.length)}`),
    onTrades: (t) => r.events.push(`trades:${String(t.length)}`),
    onMarkPrices: (p) => r.events.push(`marks:${p.map((x) => x.markPrice).join(",")}`),
    onOrders: (o) => r.events.push(`orders:${o.map((x) => x.orderId).join(",")}`),
    onOrderAmends: (a) => r.events.push(`amends:${String(a.length)}`),
    onFills: (f) => r.events.push(`fills:${f.map((x) => x.id).join(",")}`),
    onPositions: (p) => r.events.push(`positions:${String(p.length)}`),
    onResyncNeeded: (reason) => r.resyncs.push(reason),
    onError: (e) => r.errors.push(e.message),
  };
  return r;
}

function setup(withAuth: boolean) {
  const sockets: FakeSocket[] = [];
  const cb = recorder();
  const signer = new FakeOndoSigner();
  const clock = new OndoClock({
    sample: () =>
      Promise.resolve({
        serverTimeMs: Date.now() + 1000,
        sentAtMs: Date.now(),
        receivedAtMs: Date.now(),
        source: "status",
      }),
  });
  const client = new OndoWsClient({
    url: ONDO_SANDBOX.wsUrl,
    callbacks: cb,
    ...(withAuth ? { auth: { signer, clock } } : {}),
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
  return { client, cb, signer, sockets, last };
}

/** Chạy hết promise đang chờ (ký login là async). */
async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-08T08:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("OndoWsClient: public channels", () => {
  it("subscribes on open, parses recorded sandbox updates and signals resync after the acks", () => {
    const { client, cb, last } = setup(false);
    client.subscribe({ channel: "markPricesPerps", markets: ["NVDA-USD.P"] });
    client.subscribe({ channel: "depthBooksPerps", markets: ["NVDA-USD.P"], limit: 2 });
    client.subscribe({ channel: "tradesPerps", markets: ["NVDA-USD.P"], numPastTrades: 1 });
    client.start();
    const ws = last();
    expect(ws.url).toBe("wss://api.ondoperps-sandbox.xyz/ws");
    ws.serverOpen();
    expect(ws.messages()).toEqual([
      { op: "subscribe", channel: "markPricesPerps", markets: ["NVDA-USD.P"] },
      { op: "subscribe", channel: "depthBooksPerps", markets: ["NVDA-USD.P"], limit: 2 },
      { op: "subscribe", channel: "tradesPerps", markets: ["NVDA-USD.P"], numPastTrades: 1 },
    ]);
    ws.serverSend(ack("markPricesPerps"));
    ws.serverSend(ack("depthBooksPerps"));
    expect(cb.resyncs).toEqual([]);
    ws.serverSend(ack("tradesPerps"));
    expect(cb.resyncs).toEqual(["connected"]);

    ws.serverSend(SANDBOX_MARK);
    ws.serverSend(SANDBOX_BOOK);
    ws.serverSend(SANDBOX_TRADE);
    expect(cb.events).toEqual(["marks:133.37397", "books:depthBooksPerps:1", "trades:1"]);
    expect(cb.errors).toEqual([]);
  });

  it("pings every second and reconnects when the connection goes quiet", async () => {
    const { client, cb, sockets, last } = setup(false);
    client.start();
    last().serverOpen();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(
      last()
        .messages()
        .filter((m) => m.op === "ping"),
    ).toHaveLength(3);
    // Không có tin nào (kể cả pong) quá 10 s.
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sockets[0]?.closed).toBe(true);
    expect(cb.errors).toContain("Ondo WS went quiet");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);
  });

  it("skips a bad item without dropping the rest of the batch", () => {
    const { client, cb, last } = setup(false);
    client.subscribe({ channel: "markPricesPerps", markets: ["NVDA-USD.P"] });
    client.start();
    last().serverOpen();
    last().serverSend({
      type: "update",
      channel: "markPricesPerps",
      data: [{ market: "NVDA-USD.P", markPrice: "oops" }, ...SANDBOX_MARK.data],
    });
    expect(cb.events).toEqual(["marks:133.37397"]);
    expect(cb.errors).toEqual([
      "Ondo WS markPricesPerps: skipped 1 item(s) that did not match schema",
    ]);
    // Kênh public: không cần đối soát.
    expect(cb.resyncs).toEqual([]);
  });

  it("rate limits outgoing messages to a burst of 50 then 25 per second", async () => {
    const { client, last } = setup(false);
    client.start();
    last().serverOpen();
    const markets = Array.from({ length: 60 }, (_, i) => `M${String(i)}-USD.P`);
    for (const m of markets) client.subscribe({ channel: "markPricesPerps", markets: [m] });
    expect(last().sent).toHaveLength(50);
    await vi.advanceTimersByTimeAsync(400);
    expect(last().sent).toHaveLength(60);
  });

  it("refuses private channels and the dead man's switch without a signer", () => {
    const { client } = setup(false);
    expect(() => {
      client.subscribe({ channel: "ordersPerps" });
    }).toThrow("need a signer");
    expect(() => {
      client.armDeadManSwitch(30);
    }).toThrow("needs a signer");
    expect(() => {
      client.subscribe({ channel: "markPricesPerps", markets: ["nvda"] });
    }).toThrow("Invalid Ondo market");
  });
});

describe("OndoWsClient: login and private channels", () => {
  it("logs in with a signed time, then subscribes private channels and arms the dead man's switch", async () => {
    const { client, cb, signer, last } = setup(true);
    client.subscribe({ channel: "markPricesPerps", markets: ["NVDA-USD.P"] });
    client.subscribe({ channel: "ordersPerps", markets: ["NVDA-USD.P"] });
    client.subscribe({ channel: "fillsPerps", markets: ["NVDA-USD.P"] });
    client.subscribe({ channel: "positionsPerps" });
    client.subscribe({ channel: "orderAmendsPerps", markets: ["NVDA-USD.P"] });
    client.armDeadManSwitch(30);
    client.start();
    const ws = last();
    ws.serverOpen();
    await flush();

    const [sub, login] = ws.messages();
    expect(sub).toEqual({ op: "subscribe", channel: "markPricesPerps", markets: ["NVDA-USD.P"] });
    const time = signer.wsCalls[0]?.time ?? "";
    expect(login).toEqual({
      op: "login",
      args: {
        key: FAKE_KEY_ID,
        time,
        sign: hmacHex(FAKE_SECRET, `${time}ondo_perps_ws_login`),
      },
    });
    // Giờ server sớm hơn máy 1 s, trừ biên an toàn 500 ms.
    expect(Number(time)).toBe(Date.now() + 500);
    expect(ws.messages()).toHaveLength(2);

    ws.serverSend({ type: "loggedIn", msg: "Login successful" });
    expect(client.state).toBe("loggedIn");
    expect(ws.messages().slice(2)).toEqual([
      { op: "subscribe", channel: "ordersPerps", markets: ["NVDA-USD.P"] },
      { op: "subscribe", channel: "fillsPerps", markets: ["NVDA-USD.P"] },
      { op: "subscribe", channel: "positionsPerps" },
      { op: "subscribe", channel: "orderAmendsPerps", markets: ["NVDA-USD.P"] },
      { op: "subscribe", channel: "cancelAllOrdersAfterPerps", timeout_seconds: 30 },
    ]);
    for (const c of ["markPricesPerps", "ordersPerps", "fillsPerps", "positionsPerps"]) {
      ws.serverSend(ack(c));
    }
    expect(cb.resyncs).toEqual([]);
    ws.serverSend(ack("orderAmendsPerps"));
    expect(cb.resyncs).toEqual(["connected"]);

    ws.serverSend({ type: "update", channel: "ordersPerps", data: [ORDER] });
    ws.serverSend({ type: "update", channel: "fillsPerps", data: [FILL] });
    ws.serverSend({
      type: "update",
      channel: "orderAmendsPerps",
      data: [
        { ...ORDER, version: 1, price: "133.30", previousPrice: "133.25", previousSize: "1.5" },
      ],
    });
    ws.serverSend({
      type: "update",
      channel: "positionsPerps",
      data: [{ market: "NVDA-USD.P", direction: "long", netQuantity: "0.5" }],
    });
    expect(cb.events).toEqual([
      `orders:${ORDER.orderId}`,
      `fills:${FILL.id}`,
      "amends:1",
      "positions:1",
    ]);

    client.disarmDeadManSwitch();
    expect(ws.messages().at(-1)).toEqual({
      op: "unsubscribe",
      channel: "cancelAllOrdersAfterPerps",
      timeout_seconds: 0,
    });
  });

  it("asks for a resync when a private item is skipped, and still delivers the good ones", async () => {
    const { client, cb, last } = setup(true);
    client.subscribe({ channel: "fillsPerps" });
    client.start();
    last().serverOpen();
    await flush();
    last().serverSend({ type: "loggedIn" });
    last().serverSend(ack("fillsPerps"));
    expect(cb.resyncs).toEqual(["connected"]);
    last().serverSend({
      type: "update",
      channel: "fillsPerps",
      data: [
        { ...FILL, size: 0.5 },
        { ...FILL, id: "f2" },
      ],
    });
    expect(cb.events).toEqual(["fills:f2"]);
    expect(cb.resyncs).toEqual(["connected", "bad_private_message"]);
    last().serverSend("{not json");
    expect(cb.resyncs.at(-1)).toBe("bad_private_message");
    expect(cb.errors).toContain("Ondo WS sent invalid JSON");
  });

  it("reconnects with backoff, logs in again, resubscribes, re-arms and signals a reconnect resync", async () => {
    const { client, cb, sockets, last } = setup(true);
    client.subscribe({ channel: "ordersPerps" });
    client.armDeadManSwitch(15);
    client.start();
    last().serverOpen();
    await flush();
    last().serverSend({ type: "loggedIn" });
    last().serverSend(ack("ordersPerps"));
    expect(cb.resyncs).toEqual(["connected"]);

    last().serverClose();
    expect(cb.errors).toContain("Ondo WS closed");
    await vi.advanceTimersByTimeAsync(1_300);
    expect(sockets).toHaveLength(2);
    const ws = last();
    ws.serverOpen();
    await flush();
    expect(ws.messages()[0]?.op).toBe("login");
    ws.serverSend({ type: "loggedIn" });
    expect(ws.messages().slice(1)).toEqual([
      { op: "subscribe", channel: "ordersPerps" },
      { op: "subscribe", channel: "cancelAllOrdersAfterPerps", timeout_seconds: 15 },
    ]);
    expect(cb.resyncs).toEqual(["connected"]);
    ws.serverSend(ack("ordersPerps"));
    expect(cb.resyncs).toEqual(["connected", "reconnect"]);
  });

  it("drops and retries when login is refused or never acknowledged", async () => {
    const { client, cb, sockets, last } = setup(true);
    client.subscribe({ channel: "ordersPerps" });
    client.start();
    last().serverOpen();
    await flush();
    last().serverSend({ type: "error", msg: "account already has too many connections" });
    expect(cb.errors).toEqual([
      "Ondo WS error: account already has too many connections",
      "Ondo WS login failed",
    ]);
    expect(sockets[0]?.closed).toBe(true);

    await vi.advanceTimersByTimeAsync(1_300);
    last().serverOpen();
    await flush();
    // Không có `loggedIn`; pong vẫn tới nên kết nối không "im lặng", nhưng hết hạn ack thì nối lại.
    for (let i = 0; i < 10; i += 1) {
      last().serverSend({ type: "pong" });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(cb.errors).toContain("Ondo WS subscribe / login was not acknowledged");
    expect(cb.resyncs).toEqual([]);
  });

  it("does not send the login when the signer fails", async () => {
    const { client, cb, signer, last } = setup(true);
    signer.fail = "bad_signature";
    client.start();
    last().serverOpen();
    await flush();
    expect(
      last()
        .messages()
        .some((m) => m.op === "login"),
    ).toBe(false);
    expect(cb.errors).toContain("Ondo signer returned an invalid signature");
  });

  it("stops reconnecting after close()", async () => {
    const { client, sockets, last } = setup(true);
    client.start();
    last().serverOpen();
    client.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });
});
