import { ONDO_SANDBOX, OndoRestClient, type OndoSigner } from "@drift/ondo";
import { MemoryRateLimitStore, type FetchLike } from "@drift/sodex";
import type { OrderIntent } from "@drift/strategies";
import { describe, expect, it } from "vitest";

import type { AccountRef, OndoAccountRef } from "../src/gateway";
import { NotSentError } from "../src/http-gateway";
import {
  OndoGateway,
  type OndoGatewayDeps,
  OndoLocalReject,
  OndoVenueRefusedError,
  toOndoOrder,
} from "../src/ondo-gateway";

// OndoGateway (#675) với `OndoRestClient` thật trên transport giả và signer giả: không gọi mạng, không có key thật.

const SIG = "ab".repeat(32);

class FakeSigner implements OndoSigner {
  readonly keyId = "ondoKeyId_TESTONLY";
  fail: Error | null = null;
  signRest(): Promise<string> {
    return this.fail === null ? Promise.resolve(SIG) : Promise.reject(this.fail);
  }
  signWsLogin(): Promise<string> {
    return Promise.resolve(SIG);
  }
}

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}
type Reply = { status?: number; json?: unknown } | { throws: Error };

function setup(route: (c: Call) => Reply, extra: Partial<OndoGatewayDeps> = {}) {
  const calls: Call[] = [];
  const fetch: FetchLike = (input, init) => {
    const url = new URL(input);
    const path = `${url.pathname}${url.search}`;
    if (path === "/status")
      return Promise.resolve(
        new Response(
          JSON.stringify({ success: true, result: { marketStatus: "open", serverTime: 1 } }),
        ),
      );
    const c: Call = {
      method: init.method ?? "GET",
      path,
      body:
        typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    };
    calls.push(c);
    const r = route(c);
    if ("throws" in r) return Promise.reject(r.throws);
    return Promise.resolve(
      new Response(JSON.stringify(r.json ?? { success: true }), { status: r.status ?? 200 }),
    );
  };
  const signer = new FakeSigner();
  const client = new OndoRestClient({
    baseUrl: ONDO_SANDBOX.restUrl,
    rateLimit: new MemoryRateLimitStore(),
    bucketKey: "ondo:acct:test",
    signer,
    fetch,
  });
  const used: OndoAccountRef[] = [];
  const gw = new OndoGateway({
    clientFor: (a) => {
      used.push(a);
      return client;
    },
    ...extra,
  });
  return { gw, calls, signer, used };
}

const ACCOUNT: OndoAccountRef = {
  venue: "ondo",
  id: "acc-1",
  keyId: "ondoKeyId_TESTONLY",
  last4: "ONLY",
  environment: "sandbox",
};
const ID = "197ec08e001658690721be129e7fa595";

const limit = (clOrdID: string, extra: Partial<OrderIntent> = {}): OrderIntent => ({
  clOrdID,
  market: "NVDA-USD.P",
  engine: "perps",
  side: "buy",
  type: "limit",
  price: "130.5",
  quantity: "2",
  timeInForce: "GTX",
  reduceOnly: false,
  tag: "grid:1:buy",
  ...extra,
});

const order = (o: Record<string, unknown> = {}) => ({
  orderId: ID,
  clientOrderId: "dabc123-1-ff-0",
  side: "buy",
  price: "130.5",
  size: "2",
  market: "NVDA-USD.P",
  filledSize: "0",
  lastFillSize: "0",
  filledCost: "0",
  fee: "0",
  status: "open",
  createdAt: "2026-12-08T08:00:00Z",
  type: "limit",
  version: 0,
  ...o,
});
const ok = (result: unknown) => ({ json: { success: true, result } });
const fail = (status: number, code: string) => ({
  status,
  json: { success: false, error: code, error_code: code },
});

describe("toOndoOrder", () => {
  it("maps GTX to GTC + postOnly, keeps clOrdID as clientOrderId and never sends builderCode", () => {
    const x = toOndoOrder(limit("dabc123-1-ff-0"));
    expect(x).toEqual({
      market: "NVDA-USD.P",
      side: "buy",
      type: "limit",
      price: "130.5",
      size: "2",
      timeInForce: "GTC",
      postOnly: true,
      reduceOnly: false,
      clientOrderId: "dabc123-1-ff-0",
    });
    expect(JSON.stringify(x)).not.toContain("builder");
    expect(toOndoOrder(limit("c", { timeInForce: "IOC" }))).toMatchObject({
      timeInForce: "IOC",
    });
    expect(toOndoOrder({ ...limit("c"), type: "market", timeInForce: "IOC", price: "1" })).toEqual({
      market: "NVDA-USD.P",
      side: "buy",
      type: "market",
      size: "2",
      reduceOnly: false,
      clientOrderId: "c",
    });
  });
});

describe("toOndoOrder reduce-only (DEC-430)", () => {
  it("never sends reduceOnly with post-only; keeps it on IOC limit and market", () => {
    expect(toOndoOrder(limit("c", { reduceOnly: true }))).toMatchObject({
      postOnly: true,
      reduceOnly: false,
    });
    expect(toOndoOrder(limit("c", { reduceOnly: true, timeInForce: "IOC" }))).toMatchObject({
      timeInForce: "IOC",
      reduceOnly: true,
    });
    expect(
      toOndoOrder({ ...limit("c"), type: "market", timeInForce: "IOC", reduceOnly: true }),
    ).toMatchObject({ type: "market", reduceOnly: true });
  });
});

describe("toOndoOrder reduce-only on resting limits (#750)", () => {
  it("never sends reduceOnly on a GTC limit: a Hedge exit slice on the Ondo leg is accepted, not reduce_only_invalid_tif", () => {
    expect(
      toOndoOrder(
        limit("c", { timeInForce: "GTC", reduceOnly: true, side: "buy", tag: "hg:1:out1:B:t1" }),
      ),
    ).toMatchObject({ type: "limit", timeInForce: "GTC", reduceOnly: false });
  });

  it("covers every Hedge order kind on the Ondo leg: only IOC / market keep reduce-only", () => {
    const kinds: [string, OrderIntent, boolean][] = [
      [
        "entry slice",
        limit("c", { timeInForce: "GTC", reduceOnly: false, tag: "hg:1:in1:B:t1" }),
        false,
      ],
      [
        "entry retry",
        limit("c", { timeInForce: "GTC", reduceOnly: false, tag: "hg:1:in1:B:t2" }),
        false,
      ],
      [
        "exit slice",
        limit("c", { timeInForce: "GTC", reduceOnly: true, tag: "hg:1:out1:B:t1" }),
        false,
      ],
      [
        "exit retry",
        limit("c", { timeInForce: "GTC", reduceOnly: true, tag: "hg:1:out1:B:t3" }),
        false,
      ],
      [
        "trim",
        {
          ...limit("c"),
          type: "market",
          timeInForce: "IOC",
          reduceOnly: true,
          tag: "hg:1:in1:trim:B",
        },
        true,
      ],
      [
        "close",
        {
          ...limit("c"),
          type: "market",
          timeInForce: "IOC",
          reduceOnly: true,
          tag: "hg:1:close:B:0",
        },
        true,
      ],
    ];
    for (const [name, o, ro] of kinds) expect(toOndoOrder(o).reduceOnly, name).toBe(ro);
  });

  it("sends the exit slice to Ondo without reduceOnly on the wire", async () => {
    const { gw, calls } = setup(() => ok(order()));
    await gw.submit(ACCOUNT, [
      limit("dabc123-1-ff-0", { timeInForce: "GTC", reduceOnly: true, tag: "hg:1:out1:B:t1" }),
    ]);
    expect(calls[0]?.body).toMatchObject({ timeInForce: "GTC", reduceOnly: false });
    expect(calls[0]?.body).not.toHaveProperty("postOnly");
  });
});

describe("OndoGateway submit", () => {
  it("places one order and returns the Ondo order id", async () => {
    const { gw, calls } = setup(() => ok(order()));
    expect(await gw.submit(ACCOUNT, [limit("dabc123-1-ff-0")])).toEqual([
      { clOrdID: "dabc123-1-ff-0", outcome: "ok", orderId: ID },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v1/perps/orders" });
    expect(calls[0]?.body).toMatchObject({ clientOrderId: "dabc123-1-ff-0", postOnly: true });
    expect(calls[0]?.body).not.toHaveProperty("builderCode");
  });

  it("keeps Ondo's error code on a rejection", async () => {
    const { gw } = setup(() => fail(400, "post_only_has_match"));
    expect(await gw.submit(ACCOUNT, [limit("c1")])).toEqual([
      { clOrdID: "c1", outcome: "rejected", code: "post_only_has_match", message: null },
    ]);
  });

  it("returns unknown on a timeout / network error and never resends", async () => {
    const { gw, calls } = setup(() => ({ throws: new TypeError("socket hang up") }));
    expect(await gw.submit(ACCOUNT, [limit("c1")])).toEqual([
      { clOrdID: "c1", outcome: "unknown" },
    ]);
    expect(calls).toHaveLength(1);
  });

  it("returns not_sent when the signer refuses (stale epoch) and Ondo receives nothing", async () => {
    const { gw, calls, signer } = setup(() => ok(order()));
    signer.fail = new NotSentError("stale_epoch");
    expect(await gw.submit(ACCOUNT, [limit("c1")])).toEqual([
      { clOrdID: "c1", outcome: "not_sent", code: "stale_epoch" },
    ]);
    expect(calls).toHaveLength(0);
  });

  it("rejects a clOrdID Ondo would not accept without sending", async () => {
    const { gw, calls } = setup(() => ok(order()));
    expect(await gw.submit(ACCOUNT, [limit("bad id!")])).toEqual([
      {
        clOrdID: "bad id!",
        outcome: "rejected",
        code: OndoLocalReject.clientOrderIdInvalid,
        message: null,
      },
    ]);
    expect(calls).toHaveLength(0);
  });

  it("batches orders with a clientOrderId each and maps results by clientOrderId", async () => {
    const { gw, calls } = setup(() =>
      ok({
        addedOrders: [order({ clientOrderId: "c1" })],
        failedOrders: [
          { order: { clientOrderId: "c2" }, error: "x", errorCode: "insufficient_margin" },
        ],
      }),
    );
    const res = await gw.submit(ACCOUNT, [limit("c1"), limit("c2"), limit("c3")]);
    expect(res).toEqual([
      { clOrdID: "c1", outcome: "ok", orderId: ID },
      { clOrdID: "c2", outcome: "rejected", code: "insufficient_margin", message: null },
      // Ondo không nói gì về c3: không đoán.
      { clOrdID: "c3", outcome: "unknown" },
    ]);
    expect(calls).toHaveLength(1);
    const sent = (calls[0]?.body?.orders ?? []) as { clientOrderId: string }[];
    expect(sent.map((o) => o.clientOrderId)).toEqual(["c1", "c2", "c3"]);
  });

  it("matches added orders without a clientOrderId by market, side, price and size (Ondo spec)", async () => {
    const noId = (o: Record<string, unknown>) => {
      const x: Record<string, unknown> = { ...order(o) };
      delete x.clientOrderId;
      return x;
    };
    const { gw } = setup(() =>
      ok({
        addedOrders: [
          noId({ orderId: "ask-1", side: "sell", price: "130.60", size: "2.00" }),
          noId({ orderId: "bid-1", side: "buy", price: "130.50", size: "2" }),
        ],
        failedOrders: [],
      }),
    );
    const res = await gw.submit(ACCOUNT, [
      limit("c1"),
      limit("c2", { side: "sell", price: "130.6" }),
    ]);
    expect(res).toEqual([
      { clOrdID: "c1", outcome: "ok", orderId: "bid-1" },
      { clOrdID: "c2", outcome: "ok", orderId: "ask-1" },
    ]);
  });

  it("keeps unknown when two sent orders look the same and Ondo gives no clientOrderId", async () => {
    const warns: string[] = [];
    const noId = (o: Record<string, unknown>) => {
      const x: Record<string, unknown> = { ...order(o) };
      delete x.clientOrderId;
      return x;
    };
    const { gw } = setup(() => ok({ addedOrders: [noId({ orderId: "x" })], failedOrders: [] }), {
      warn: (_o: Record<string, unknown>, msg: string) => warns.push(msg),
    });
    const res = await gw.submit(ACCOUNT, [limit("c1"), limit("c2")]);
    expect(res).toEqual([
      { clOrdID: "c1", outcome: "unknown" },
      { clOrdID: "c2", outcome: "unknown" },
    ]);
    expect(warns).toEqual([
      "ondo batch place: order not in the result",
      "ondo batch place: order not in the result",
    ]);
  });

  it("reads a batch result whose failedOrders is null (Ondo returns null, not [])", async () => {
    const { gw } = setup(() =>
      ok({
        addedOrders: [
          order({ clientOrderId: "c1" }),
          order({ orderId: "o2", clientOrderId: "c2" }),
        ],
        failedOrders: null,
      }),
    );
    expect(await gw.submit(ACCOUNT, [limit("c1"), limit("c2", { side: "sell" })])).toEqual([
      { clOrdID: "c1", outcome: "ok", orderId: ID },
      { clOrdID: "c2", outcome: "ok", orderId: "o2" },
    ]);
  });

  it("logs schema issue paths (never values) when a batch result cannot be read", async () => {
    const warns: Record<string, unknown>[] = [];
    const { gw } = setup(() => ok({ addedOrders: [{ orderId: 5 }] }), {
      warn: (o: Record<string, unknown>) => warns.push(o),
    });
    const res = await gw.submit(ACCOUNT, [limit("c1"), limit("c2", { side: "sell" })]);
    expect(res.every((r) => r.outcome === "unknown")).toBe(true);
    expect(warns[0]?.issues).toEqual(
      expect.arrayContaining(["addedOrders.0.orderId:invalid_type"]),
    );
    expect(JSON.stringify(warns)).not.toContain("5");
  });

  it("splits more than 20 orders into batches of 20", async () => {
    const { gw, calls } = setup((c) =>
      ok({
        addedOrders: ((c.body?.orders ?? []) as { clientOrderId: string }[]).map((o) =>
          order({ clientOrderId: o.clientOrderId }),
        ),
        failedOrders: [],
      }),
    );
    const list = Array.from({ length: 25 }, (_, i) => limit(`c${String(i)}`));
    const res = await gw.submit(ACCOUNT, list);
    expect(res.every((r) => r.outcome === "ok")).toBe(true);
    expect(calls.map((c) => ((c.body?.orders ?? []) as unknown[]).length)).toEqual([20, 5]);
  });

  it("sends a native stop as a stop order closing the position", async () => {
    const { gw, calls } = setup(() =>
      ok({
        orderId: ID,
        clientOrderId: "sl1",
        market: "NVDA-USD.P",
        positionDirection: "long",
        stopLoss: "120",
        takeProfit: null,
      }),
    );
    const stop = limit("sl1", {
      side: "sell",
      type: "market",
      timeInForce: "IOC",
      reduceOnly: true,
      stop: { price: "120" },
    });
    expect(await gw.submit(ACCOUNT, [stop])).toEqual([
      { clOrdID: "sl1", outcome: "ok", orderId: ID },
    ]);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v1/perps/stop_order" });
    expect(calls[0]?.body).toMatchObject({
      positionDirection: "long",
      type: "stopLoss",
      triggerPrice: "120",
      clientOrderId: "sl1",
    });
  });
});

describe("OndoGateway cancel / lookup / amend", () => {
  it("cancels by client:<id> and maps order_not_found", async () => {
    let n = 0;
    const { gw, calls } = setup(() => {
      n += 1;
      return n === 1 ? ok(order({ status: "canceled" })) : fail(400, "order_not_found");
    });
    const ref = (id: string) => ({ clOrdID: id, market: "NVDA-USD.P", engine: "perps" as const });
    expect(await gw.cancel(ACCOUNT, [ref("c1"), ref("c2")])).toEqual([
      { clOrdID: "c1", outcome: "ok" },
      { clOrdID: "c2", outcome: "not_found" },
    ]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /v1/perps/orders/client:c1",
      "DELETE /v1/perps/orders/client:c2",
    ]);
  });

  it("maps an already-filled / already-cancelled answer to a final outcome, not a retry (DEC-432)", async () => {
    let n = 0;
    const { gw } = setup(() => {
      n += 1;
      return n === 1
        ? fail(400, "order_already_fully_filled")
        : n === 2
          ? fail(400, "order_already_canceled")
          : fail(400, "order_is_busy");
    });
    const ref = (id: string) => ({ clOrdID: id, market: "NVDA-USD.P", engine: "perps" as const });
    expect(await gw.cancel(ACCOUNT, [ref("c1"), ref("c2"), ref("c3")])).toEqual([
      { clOrdID: "c1", outcome: "ended", final: "filled", code: "order_already_fully_filled" },
      { clOrdID: "c2", outcome: "ended", final: "cancelled", code: "order_already_canceled" },
      // Mã khác vẫn là từ chối của chính lệnh như trước.
      { clOrdID: "c3", outcome: "rejected", code: "order_is_busy" },
    ]);
  });

  it("reads open orders of a market for the stop sweep (read only, every page)", async () => {
    const { gw, calls } = setup(() =>
      ok([
        order({ status: "open", clientOrderId: "dabc123-1-ff-0" }),
        order({ status: "open", clientOrderId: undefined }),
      ]),
    );
    expect(await gw.openOrders(ACCOUNT, "NVDA-USD.P")).toEqual([
      { clOrdID: "dabc123-1-ff-0", market: "NVDA-USD.P" },
      { clOrdID: null, market: "NVDA-USD.P" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.path).toMatch(/^\/v1\/perps\/orders\?/);
    expect(calls[0]?.path).toContain("status=open");
    expect(calls[0]?.path).toContain("market=NVDA-USD.P");
  });

  it("cancels every order of each market with cancelAllOrders", async () => {
    const { gw, calls } = setup(() => ok(null));
    expect(await gw.cancelMarkets(ACCOUNT, ["NVDA-USD.P", "NVDA-USD.P", "AAPL-USD.P"])).toEqual([
      { market: "NVDA-USD.P", outcome: "ok" },
      { market: "AAPL-USD.P", outcome: "ok" },
    ]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /v1/perps/orders?market=NVDA-USD.P",
      "DELETE /v1/perps/orders?market=AAPL-USD.P",
    ]);
  });

  it("looks orders up by client:<id>", async () => {
    let reply: Reply = ok(
      order({ status: "open", filledSize: "1", filledCost: "130", fee: "0.02" }),
    );
    const { gw, calls } = setup(() => reply);
    const ref = { clOrdID: "c1", market: "NVDA-USD.P", engine: "perps" as const };
    expect(await gw.lookup(ACCOUNT, ref)).toEqual({
      status: "partially_filled",
      filledQty: "1",
      avgPrice: "130",
      orderId: ID,
    });
    expect(calls[0]).toMatchObject({ method: "GET", path: "/v1/perps/orders/client:c1" });
    reply = fail(400, "order_not_found");
    expect(await gw.lookup(ACCOUNT, ref)).toEqual({ status: "not_found" });
    reply = ok(order({ status: "fullyfilled", filledSize: "2", filledCost: "261" }));
    expect(await gw.lookup(ACCOUNT, ref)).toMatchObject({ status: "filled", avgPrice: "130.5" });
  });

  it("looks up a TP / SL stop with no size as a live order, not an error (#746)", async () => {
    // Bot 01a26363: SL / TP trên vị thế không có `size`; trước đây mỗi lần tra ném ONDO_UNAVAILABLE (schema, issues ['size']).
    const stop: Record<string, unknown> = order({
      status: "untriggered",
      type: "stopMarket",
      filledSize: "0",
      filledCost: "0",
      fee: "0",
    });
    delete stop.size;
    const { gw } = setup(() => ok({ ...stop, reduceOnly: true, triggerPrice: "3200" }));
    const ref = {
      clOrdID: "dkdy766-1-8q7tqcq2zww4-0",
      market: "ETH-USD.P",
      engine: "perps" as const,
    };
    expect(await gw.lookup(ACCOUNT, ref)).toEqual({
      status: "open",
      filledQty: "0",
      avgPrice: null,
      orderId: ID,
    });
  });

  it("amends with version and postOnly, and rereads on amend_version_mismatch without resending", async () => {
    const replies: Reply[] = [
      ok(order({ version: 1, price: "131" })),
      fail(409, "amend_version_mismatch"),
      ok(order({ version: 2, filledSize: "1", filledCost: "130.5" })),
    ];
    const { gw, calls } = setup(() => replies.shift() ?? fail(500, "unknown"));
    const input = {
      clOrdID: "c1",
      market: "NVDA-USD.P",
      price: "131",
      version: 0,
      postOnly: true,
    };
    expect(await gw.amend(ACCOUNT, input)).toEqual({
      clOrdID: "c1",
      outcome: "ok",
      version: 1,
    });
    expect(calls[0]).toMatchObject({
      method: "PATCH",
      path: "/v1/perps/orders/client:c1",
      body: { price: "131", version: 0, postOnly: true },
    });
    expect(await gw.amend(ACCOUNT, { ...input, version: 1 })).toEqual({
      clOrdID: "c1",
      outcome: "version_mismatch",
      order: {
        status: "partially_filled",
        filledQty: "1",
        avgPrice: "130.5",
        orderId: ID,
        version: 2,
      },
    });
    // PATCH, PATCH (sai version), GET đọc lại: không có PATCH thứ ba.
    expect(calls.map((c) => c.method)).toEqual(["PATCH", "PATCH", "GET"]);
  });

  it("returns unknown when an amend times out", async () => {
    const { gw } = setup(() => ({ throws: new TypeError("reset") }));
    expect(
      await gw.amend(ACCOUNT, {
        clOrdID: "c1",
        market: "NVDA-USD.P",
        quantity: "3",
        version: 0,
        postOnly: false,
      }),
    ).toEqual({ clOrdID: "c1", outcome: "unknown" });
  });
});

describe("OndoGateway reads", () => {
  it("maps fills with clientOrderId to trades (string ids, no builder fee)", async () => {
    const { gw, calls } = setup(() => ({
      json: {
        success: true,
        result: [
          {
            id: "70a37d8f972f2494837f9dba8364cbb4",
            orderId: ID,
            clientOrderId: "c1",
            market: "NVDA-USD.P",
            price: "130.5",
            size: "1",
            side: "buy",
            filledCost: "130.5",
            fee: "0.0248",
            time: "2026-12-08T08:00:01Z",
            isMaker: true,
          },
          {
            id: "80a37d8f972f2494837f9dba8364cbb4",
            orderId: ID,
            market: "NVDA-USD.P",
            price: "130.5",
            size: "1",
            side: "buy",
            filledCost: "130.5",
            fee: "0.0248",
            time: "2026-12-08T08:00:02Z",
            isMaker: true,
          },
        ],
        pageInfo: {},
      },
    }));
    const trades = await gw.tradesOf(ACCOUNT, {
      clOrdID: "c1",
      market: "NVDA-USD.P",
      engine: "perps",
    });
    expect(trades).toEqual([
      {
        tradeId: "70a37d8f972f2494837f9dba8364cbb4",
        price: "130.5",
        quantity: "1",
        fee: "0.0248",
        builderFee: null,
        isMaker: true,
        at: Date.parse("2026-12-08T08:00:01Z"),
      },
    ]);
    expect(calls[0]?.path).toContain("/v1/perps/fills");
  });

  it("reads positions with a signed size", async () => {
    const pos = (market: string, direction: string, netQuantity: string) => ({
      market,
      direction,
      netQuantity,
      averageEntryPrice: "100",
      usedMargin: "0",
      unrealizedPnl: "0",
      markPrice: "100",
      liquidationPrice: "0",
      bankruptcyPrice: "0",
      maintenanceMargin: "0",
      notionalValue: "0",
      leverage: "2",
      netFundingSinceNeutral: "0",
      returnOnEquity: "0",
    });
    const { gw } = setup(() =>
      ok([
        pos("NVDA-USD.P", "long", "2"),
        pos("AAPL-USD.P", "short", "3"),
        pos("TSLA-USD.P", "neutral", "0"),
      ]),
    );
    expect([...(await gw.readPositions(ACCOUNT))]).toEqual([
      ["NVDA-USD.P", { size: "2", entryPrice: "100" }],
      ["AAPL-USD.P", { size: "-3", entryPrice: "100" }],
    ]);
  });

  it("refuses isolated margin locally and reports builder approval as always true", async () => {
    const { gw, calls } = setup(() => ok(null));
    expect(
      await gw.setLeverage(ACCOUNT, { market: "NVDA-USD.P", leverage: 3, marginMode: "isolated" }),
    ).toEqual({ outcome: "rejected", code: OndoLocalReject.marginModeUnsupported });
    expect(calls).toHaveLength(0);
    expect(await gw.builderApproved(ACCOUNT)).toBe(true);
  });
});

describe("OndoGateway venue guard", () => {
  it("refuses a SoDEX account before signing or sending anything", async () => {
    const { gw, calls, used } = setup(() => ok(order()));
    const sodex = {
      venue: "sodex",
      id: "s1",
      address: "0x0",
      sodexAccountId: 1n,
      apiKeyId: "k",
      apiKeyName: "n",
      last4: "abcd",
    } as unknown as AccountRef;
    const wrong = sodex as unknown as OndoAccountRef;
    const ref = { clOrdID: "c1", market: "NVDA-USD.P", engine: "perps" as const };
    const attempts: (() => Promise<unknown>)[] = [
      () => gw.submit(wrong, [limit("c1")]),
      () => gw.cancel(wrong, [ref]),
      () => gw.cancelMarkets(wrong, ["NVDA-USD.P"]),
      () => gw.lookup(wrong, ref),
      () => gw.recentTrades(wrong, { market: "NVDA-USD.P", engine: "perps" }),
      () => gw.readPositions(wrong),
      () => gw.builderApproved(wrong),
    ];
    for (const a of attempts) await expect(a()).rejects.toBeInstanceOf(OndoVenueRefusedError);
    expect(calls).toHaveLength(0);
    expect(used).toHaveLength(0);
  });
});
