import { AppError, ErrorCode } from "@drift/shared";
import { MemoryRateLimitStore } from "@drift/sodex";
import { describe, expect, it } from "vitest";

import { ONDO_SANDBOX } from "../config";
import { OndoRestClient } from "../rest/client";
import { ONDO_SIGNATURE_PATTERN, ondoRestSignPayload } from "../signer";

import { FAKE_KEY_ID, FAKE_SECRET, hmacHex } from "./fake-signer";
import { fakeFetch, fixture, makeClient, SERVER_AHEAD_MS, type Call, type Reply } from "./helpers";

const ok = (name: string): Reply => ({ json: fixture(name) });

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error("expected the call to throw");
}

const LIMIT_BUY = {
  market: "NVDA-USD.P",
  side: "buy",
  type: "limit",
  price: "133.25",
  size: "1.5",
  postOnly: true,
  clientOrderId: "drift-bot1-0001",
} as const;

describe("OndoRestClient: public market data (sandbox fixtures)", () => {
  it("parses markets into instruments with tick, size step and max leverage", async () => {
    const { client } = makeClient(() => ok("markets.sandbox.json"));
    const instruments = await client.getInstruments();
    const nvda = instruments.find((i) => i.market === "NVDA-USD.P");
    expect(nvda).toEqual({
      market: "NVDA-USD.P",
      tickSize: "0.01",
      sizeStep: "0.01",
      minSize: null,
      maxLeverage: "15",
      defaultLeverage: "15",
      makerFee: "0.00015",
      takerFee: "0.00035",
      disabled: false,
    });
  });

  it("skips a malformed trading pair without losing the others", async () => {
    const body = fixture("markets.sandbox.json") as {
      result: { perps: { tradingPairs: unknown[] } };
    };
    body.result.perps.tradingPairs.push({ market: "BAD", baseIncrement: "x" });
    const { client } = makeClient(() => ({ json: body }));
    const markets = await client.getMarkets();
    expect(markets.pairs.map((p) => p.market)).toEqual(["NVDA-USD.P", "XAU-USD.P"]);
    expect(markets.invalidCount).toBe(1);
  });

  it("reads the order book, trades with a cursor and mark prices without signing", async () => {
    const { client, signer, apiCalls } = makeClient((call) => {
      if (call.path.startsWith("/v1/perps/depth")) return ok("depth.sandbox.json");
      if (call.path.startsWith("/v1/perps/trades")) return ok("trades.sandbox.json");
      return ok("mark-prices.sandbox.json");
    });
    const book = await client.getOrderBook("NVDA-USD.P", 3);
    expect(book.bids[0]).toEqual(["133.46", "530.15"]);
    const trades = await client.getTrades("NVDA-USD.P", { limit: 3 });
    expect(trades.items).toHaveLength(3);
    expect(trades.nextCursor).toBe("PMRHA33TEI5DCNBQGM2DSNRTHAWCEZDJOIRDUML5");
    const marks = await client.getMarkPrices();
    expect(marks.map((m) => m.market).sort()).toEqual(["NVDA-USD.P", "XAU-USD.P"]);
    expect(apiCalls().map((c) => c.path)).toEqual([
      "/v1/perps/depth?market=NVDA-USD.P&depth=3",
      "/v1/perps/trades?market=NVDA-USD.P&limit=3",
      "/v1/perps/mark_prices",
    ]);
    expect(apiCalls().every((c) => c.headers["ONDO-SIGN"] === undefined)).toBe(true);
    expect(signer.restCalls).toHaveLength(0);
  });

  it("reads contracts and keeps isClosed only when Ondo sends it", async () => {
    const body = fixture("contracts.spec.json") as { result: Record<string, unknown>[] };
    body.result.push(
      { market: "NVDA-USD.P", disabled: false, isClosed: true },
      { market: "BAD", isClosed: "yes" },
    );
    const { client, signer, apiCalls } = makeClient(() => ({ json: body }));
    const { contracts, invalidCount } = await client.getContracts();
    expect(contracts).toEqual([
      { market: "AAPL-USD.P", disabled: false },
      { market: "NVDA-USD.P", disabled: false, isClosed: true },
    ]);
    expect(invalidCount).toBe(1);
    expect(apiCalls().map((c) => c.path)).toEqual(["/v1/perps/contracts"]);
    expect(signer.restCalls).toHaveLength(0);
  });

  it("reads server time from /status, falling back to the Date header", async () => {
    const { client } = makeClient(() => ok("status.sandbox.json"));
    const sample = await client.getServerTimeSample();
    expect(sample.source).toBe("status");

    let now = Date.parse("2026-12-08T08:00:00Z");
    const { fetch } = fakeFetch(() => ({
      json: { success: true, result: { marketStatus: "open" } },
      headers: { Date: "Tue, 08 Dec 2026 08:00:03 GMT" },
    }));
    const noServerTime = new OndoRestClient({
      baseUrl: ONDO_SANDBOX.restUrl,
      rateLimit: new MemoryRateLimitStore(() => now),
      bucketKey: "ondo:public",
      fetch,
      now: () => now,
    });
    const fallback = await noServerTime.getServerTimeSample();
    expect(fallback).toMatchObject({ source: "date_header", serverTimeMs: now + 3000 });
    now += 1;
  });
});

describe("OndoRestClient: signing", () => {
  it("signs the exact path with query, method and empty body for a GET", async () => {
    const { client, signer, apiCalls, now } = makeClient(() => ok("orders.spec.json"));
    await client.getOrders({ market: "NVDA-USD.P", status: "open", limit: 50 });
    const call = apiCalls()[0];
    const signed = signer.restCalls[0];
    expect(call?.path).toBe("/v1/perps/orders?market=NVDA-USD.P&status=open&limit=50");
    expect(signed).toEqual({
      timestamp: call?.headers["ONDO-TIMESTAMP"],
      method: "GET",
      path: "/v1/perps/orders?market=NVDA-USD.P&status=open&limit=50",
      body: "",
    });
    expect(call?.headers["ONDO-KEY-ID"]).toBe(FAKE_KEY_ID);
    expect(call?.headers["ONDO-SIGN"]).toBe(
      hmacHex(
        FAKE_SECRET,
        ondoRestSignPayload(signed ?? { timestamp: "", method: "GET", path: "", body: "" }),
      ),
    );
    // Timestamp theo giờ server (sớm hơn máy 2 s), lùi biên an toàn: không bao giờ sớm hơn server.
    const ts = Number(call?.headers["ONDO-TIMESTAMP"]);
    expect(ts).toBeLessThanOrEqual(now() + SERVER_AHEAD_MS);
    expect(ts).toBeGreaterThan(now() + SERVER_AHEAD_MS - 10_000);
  });

  it("signs and sends the very same body bytes for a POST", async () => {
    const { client, signer, apiCalls } = makeClient(() => ok("place-order.spec.json"));
    const res = await client.placeOrder(LIMIT_BUY);
    expect(res.outcome).toBe("ok");
    const call = apiCalls()[0];
    expect(call?.method).toBe("POST");
    expect(call?.headers["Content-Type"]).toBe("application/json");
    expect(signer.restCalls[0]?.body).toBe(call?.body);
    expect(JSON.parse(call?.body ?? "{}")).toEqual(LIMIT_BUY);
  });

  it("addresses orders by client id and batch-cancels with a comma list", async () => {
    const { client, signer, apiCalls } = makeClient((call) =>
      call.path.includes("batch") ? ok("batch-cancel.spec.json") : ok("order.spec.json"),
    );
    await client.getOrder({ clientOrderId: "drift-bot1-0001" });
    await client.batchCancelOrders([
      { orderId: "197ec08e001658690721be129e7fa595" },
      { clientOrderId: "drift-bot1-0002" },
    ]);
    expect(apiCalls().map((c) => c.path)).toEqual([
      "/v1/perps/orders/client:drift-bot1-0001",
      "/v1/perps/orders/batch?orderIDs=197ec08e001658690721be129e7fa595%2Cclient%3Adrift-bot1-0002",
    ]);
    expect(signer.restCalls.map((c) => c.path)).toEqual(apiCalls().map((c) => c.path));
  });

  it("does not send when the signer fails or returns a malformed signature", async () => {
    const { client, signer, apiCalls } = makeClient(() => ok("place-order.spec.json"));
    signer.fail = "throw";
    await expect(client.placeOrder(LIMIT_BUY)).rejects.toThrow("signer unavailable");
    signer.fail = "bad_signature";
    const err = await rejection(client.placeOrder(LIMIT_BUY));
    expect(err.code).toBe(ErrorCode.internal);
    expect(apiCalls()).toHaveLength(0);
  });

  it("refuses private calls without a signer", async () => {
    const now = Date.now();
    const { fetch, calls } = fakeFetch(() => ok("balance.spec.json"));
    const publicOnly = new OndoRestClient({
      baseUrl: ONDO_SANDBOX.restUrl,
      rateLimit: new MemoryRateLimitStore(() => now),
      bucketKey: "ondo:public",
      fetch,
    });
    await expect(publicOnly.getBalance()).rejects.toThrow("signer is required");
    expect(calls).toHaveLength(0);
  });

  it("produces a hex HMAC signature in the header", async () => {
    const { client, apiCalls } = makeClient(() => ok("balance.spec.json"));
    await client.getBalance();
    expect(apiCalls()[0]?.headers["ONDO-SIGN"]).toMatch(ONDO_SIGNATURE_PATTERN);
  });
});

describe("OndoRestClient: private reads (spec examples)", () => {
  it("parses account, balance, positions, fills, leverage and API keys", async () => {
    const byPath: Record<string, string> = {
      "/v1/account": "account.spec.json",
      "/v1/perps/balance": "balance.spec.json",
      "/v1/perps/positions": "positions.spec.json",
      "/v1/perps/fills": "fills.spec.json",
      "/v1/perps/leverage": "leverage.spec.json",
      "/v1/api_keys": "api-keys.spec.json",
    };
    const { client } = makeClient((call) => ok(byPath[call.path.split("?")[0] ?? ""] ?? "x"));
    expect((await client.getAccount()).accountState).toBe("open");
    expect((await client.getBalance()).underLiquidation).toBe(false);
    expect((await client.getPositions())[0]?.direction).toBe("long");
    const fills = await client.getFills();
    expect(fills.items[0]?.isMaker).toBe(false);
    expect(fills.nextCursor).toBe("NQ5WWO3THN3Q====");
    expect(await client.getLeverage()).toEqual(expect.any(Array));
    expect((await client.getApiKeys())[0]?.scopes).toEqual(["trade", "transfer"]);
  });

  it("rejects an API key list with an unknown scope instead of guessing", async () => {
    const { client } = makeClient(() => ({
      json: {
        success: true,
        result: [
          {
            keyId: "ondoKeyId_x",
            name: "k",
            createdAt: "2025-01-01T00:00:00Z",
            scopes: ["withdraw"],
          },
        ],
      },
    }));
    const err = await rejection(client.getApiKeys());
    expect(err.code).toBe(ErrorCode.ondoUnavailable);
    expect(err.message).toBe("Ondo response did not match schema");
    // Đánh dấu để engine không bao giờ tính lỗi đọc schema là sàn chết (DEC-440, #746).
    expect(err.details.schemaMismatch).toBe(true);
  });

  it("reads a TP / SL stop order that has no size (closes the whole position, #746)", async () => {
    const order = (fixture("order.spec.json") as { result: Record<string, unknown> }).result;
    const noSize: Record<string, unknown> = { ...order };
    delete noSize.size;
    const { client } = makeClient(() => ({
      json: {
        success: true,
        result: {
          ...noSize,
          type: "stopMarket",
          status: "untriggered",
          filledSize: "0",
          lastFillSize: "0",
          filledCost: "0",
          fee: "0",
          reduceOnly: true,
          triggerPrice: "3200",
        },
      },
    }));
    const got = await client.getOrder({ clientOrderId: "dkdy766-1-8q7tqcq2zww4-0" });
    expect(got).toMatchObject({ type: "stopMarket", status: "untriggered", filledSize: "0" });
    expect(got?.size).toBeUndefined();
  });

  it("returns null for order_not_found so unknown orders can be reconciled", async () => {
    const { client } = makeClient(() => ({
      status: 400,
      json: { success: false, error: "order not found", error_code: "order_not_found" },
    }));
    await expect(client.getOrder({ clientOrderId: "drift-bot1-0009" })).resolves.toBeNull();
  });

  it("reads every page of open orders", async () => {
    let page = 0;
    const { client, apiCalls } = makeClient(() => {
      page += 1;
      const body = fixture("orders.spec.json") as { pageInfo?: { nextCursor?: string } };
      body.pageInfo = { nextCursor: page === 1 ? "NEXT" : "" };
      return { json: body };
    });
    const orders = await client.getOpenOrders("NVDA-USD.P");
    expect(orders.length).toBeGreaterThan(0);
    expect(apiCalls().map((c) => c.path)).toEqual([
      "/v1/perps/orders?market=NVDA-USD.P&status=open&limit=1000",
      "/v1/perps/orders?market=NVDA-USD.P&status=open&limit=1000&cursor=NEXT",
    ]);
  });
});

describe("OndoRestClient: read errors map to C6", () => {
  it("keeps Ondo's error_code on a rejected read and scrubs the key ID", async () => {
    const { client } = makeClient(() => ({
      status: 401,
      json: {
        success: false,
        error: `IP addr 1.2.3.4 is not allowed for key ${FAKE_KEY_ID}`,
        error_code: "ip_not_permitted",
      },
    }));
    const err = await rejection(client.getBalance());
    expect(err.code).toBe(ErrorCode.ondoRejected);
    expect(err.details).toMatchObject({ status: 401, ondoErrorCode: "ip_not_permitted" });
    expect(JSON.stringify(err.details)).not.toContain(FAKE_KEY_ID);
  });

  it("maps 5xx, invalid JSON and timeouts", async () => {
    const replies: Reply[] = [
      { status: 500, json: { success: false, error: "x", error_code: "unknown" } },
      { status: 502, text: "<html>bad gateway</html>" },
      { throws: new DOMException("timed out", "TimeoutError") },
      { throws: new TypeError("fetch failed") },
    ];
    const { client } = makeClient(() => replies.shift() ?? { json: {} });
    expect((await rejection(client.getPositions())).code).toBe(ErrorCode.ondoUnavailable);
    expect((await rejection(client.getPositions())).code).toBe(ErrorCode.ondoUnavailable);
    expect((await rejection(client.getPositions())).code).toBe(ErrorCode.ondoTimeout);
    expect((await rejection(client.getPositions())).code).toBe(ErrorCode.ondoUnavailable);
  });

  it("resyncs the clock and retries a read once after timestamp_too_far", async () => {
    let first = true;
    const { client, apiCalls, calls } = makeClient(() => {
      if (first) {
        first = false;
        return {
          status: 401,
          json: { success: false, error: "t", error_code: "timestamp_too_far" },
        };
      }
      return ok("positions.spec.json");
    });
    await expect(client.getPositions()).resolves.toHaveLength(1);
    expect(apiCalls()).toHaveLength(2);
    expect(calls.filter((c: Call) => c.path === "/status")).toHaveLength(2);
  });
});

describe("OndoRestClient: writes never retry and report unknown outcomes", () => {
  it("returns ok with the parsed order", async () => {
    const { client } = makeClient(() => ok("place-order.spec.json"));
    const res = await client.placeOrder(LIMIT_BUY);
    expect(res.outcome === "ok" && res.result.orderId).toBe("197ec08e001658690721be129e7fa595");
  });

  it("returns rejected with Ondo's error_code (post_only_has_match)", async () => {
    const { client } = makeClient(() => ({
      status: 400,
      json: { success: false, error: "would match", error_code: "post_only_has_match" },
    }));
    await expect(client.placeOrder(LIMIT_BUY)).resolves.toEqual({
      outcome: "rejected",
      status: 400,
      errorCode: "post_only_has_match",
      error: "would match",
    });
  });

  it.each<[string, Reply, string]>([
    ["timeout", { throws: new DOMException("timed out", "TimeoutError") }, "timeout"],
    ["network error", { throws: new TypeError("fetch failed") }, "network"],
    [
      "HTTP 500 with an envelope",
      { status: 500, json: { success: false, error_code: "unknown" } },
      "http_5xx",
    ],
    ["HTTP 503 HTML", { status: 503, text: "<html/>" }, "http_5xx"],
    ["a non-JSON 200", { status: 200, text: "ok" }, "invalid_response"],
    [
      "a 200 whose result does not match",
      { json: { success: true, result: { orderId: 1 } } },
      "invalid_response",
    ],
    ["a 200 with success false", { json: { success: false, error_code: "x" } }, "invalid_response"],
  ])("marks the outcome unknown on %s and sends exactly once", async (_name, reply, reason) => {
    const { client, apiCalls } = makeClient(() => reply);
    const res = await client.placeOrder(LIMIT_BUY);
    expect(res).toMatchObject({ outcome: "unknown", reason });
    expect(apiCalls()).toHaveLength(1);
  });

  it("amends with PATCH and the version, and reports amend_version_mismatch as rejected", async () => {
    const { client, apiCalls } = makeClient(() => ({
      status: 409,
      json: {
        success: false,
        error: "the order is at version 1, not 0: it was amended since",
        error_code: "amend_version_mismatch",
      },
    }));
    const res = await client.amendOrder(
      { clientOrderId: "drift-bot1-0001" },
      { price: "133.30", version: 0 },
    );
    expect(res).toMatchObject({
      outcome: "rejected",
      status: 409,
      errorCode: "amend_version_mismatch",
    });
    expect(apiCalls()[0]).toMatchObject({
      method: "PATCH",
      path: "/v1/perps/orders/client:drift-bot1-0001",
      body: '{"price":"133.30","version":0}',
    });
  });

  it("parses amend, cancel, stop order and leverage responses", async () => {
    const byKey: Record<string, string> = {
      "PATCH /v1/perps/orders/197ec08e001658690721be129e7fa595": "amend-order.spec.json",
      "DELETE /v1/perps/orders/197ec08e001658690721be129e7fa595": "cancel-order.spec.json",
      "POST /v1/perps/stop_order": "stop-order.spec.json",
      "PATCH /v1/perps/stop_order/client:sl-1": "amend-stop-order.spec.json",
    };
    const { client } = makeClient((call) => {
      const name = byKey[`${call.method} ${call.path}`];
      return name === undefined ? { json: { success: true } } : ok(name);
    });
    const ref = { orderId: "197ec08e001658690721be129e7fa595" };
    expect((await client.amendOrder(ref, { size: "12.00", version: 0 })).outcome).toBe("ok");
    expect((await client.cancelOrder(ref)).outcome).toBe("ok");
    expect(
      (
        await client.setStopOrder({
          market: "NVDA-USD.P",
          positionDirection: "long",
          type: "stopLoss",
          triggerPrice: "120",
          clientOrderId: "sl-1",
        })
      ).outcome,
    ).toBe("ok");
    expect(
      (await client.amendStopOrder({ clientOrderId: "sl-1" }, { triggerPrice: "121", version: 0 }))
        .outcome,
    ).toBe("ok");
    expect(await client.setLeverage({ market: "NVDA-USD.P", leverage: "5" })).toEqual({
      outcome: "ok",
      result: null,
    });
    expect(await client.cancelAllOrders({ market: "NVDA-USD.P" })).toEqual({
      outcome: "ok",
      result: null,
    });
  });

  it("keeps partial batch results and refuses more than 20 orders before sending", async () => {
    const { client, apiCalls } = makeClient(() => ({
      json: {
        success: true,
        result: {
          addedOrders: (fixture("batch-place.spec.json") as { result: { addedOrders: unknown[] } })
            .result.addedOrders,
          failedOrders: [
            {
              order: { clientOrderId: "drift-bot1-0002" },
              error: "insufficient margin",
              errorCode: "insufficient_margin",
            },
          ],
        },
      },
    }));
    const res = await client.batchPlaceOrders([
      LIMIT_BUY,
      { ...LIMIT_BUY, clientOrderId: "drift-bot1-0002" },
    ]);
    expect(res.outcome === "ok" && res.result.failedOrders?.[0]?.errorCode).toBe(
      "insufficient_margin",
    );
    const tooMany = Array.from({ length: 21 }, (_, i) => ({
      ...LIMIT_BUY,
      clientOrderId: `c-${String(i)}`,
    }));
    expect((await rejection(client.batchPlaceOrders(tooMany))).code).toBe(
      ErrorCode.validationFailed,
    );
    expect(apiCalls()).toHaveLength(1);
  });

  it("validates inputs before sending (client order id, market order fields, cancel-all market)", async () => {
    const { client, apiCalls } = makeClient(() => ok("place-order.spec.json"));
    const bad = [
      client.placeOrder({ ...LIMIT_BUY, clientOrderId: "has space" }),
      client.placeOrder({
        market: "NVDA-USD.P",
        side: "buy",
        type: "market",
        size: "1",
        price: "1",
      }),
      client.placeOrder({ market: "NVDA-USD.P", side: "buy", size: "1" }),
      client.cancelOrder({ clientOrderId: "a/b" }),
      client.amendOrder({ orderId: "abc" }, { version: 0 }),
      client.cancelAllOrders({ market: "" }),
    ];
    for (const p of bad) expect((await rejection(p)).code).toBe(ErrorCode.validationFailed);
    expect(apiCalls()).toHaveLength(0);
  });
});

describe("OndoRestClient: rate limiting", () => {
  it("refuses locally before sending once the bucket is empty", async () => {
    const { client, apiCalls } = makeClient(() => ok("cancel-order.spec.json"), {});
    // cancelAll: capacity 2 (một nửa burst 5 của tài liệu).
    await client.cancelAllOrders({ market: "NVDA-USD.P" });
    await client.cancelAllOrders({ market: "NVDA-USD.P" });
    const err = await rejection(client.cancelAllOrders({ market: "NVDA-USD.P" }));
    expect(err.code).toBe(ErrorCode.rateLimited);
    expect(err.details).toMatchObject({ bucket: "cancelAll", source: "local" });
    expect(apiCalls()).toHaveLength(2);
  });

  it("honours Retry-After on 429: write rejected, same bucket waits, cancels still go out", async () => {
    let first = true;
    const { client, apiCalls, advance } = makeClient((call) => {
      if (first) {
        first = false;
        return {
          status: 429,
          headers: { "Retry-After": "2" },
          json: { success: false, error: "slow down", error_code: "too_many_requests" },
        };
      }
      return call.method === "DELETE" ? ok("cancel-order.spec.json") : ok("place-order.spec.json");
    });
    await expect(client.placeOrder(LIMIT_BUY)).resolves.toMatchObject({
      outcome: "rejected",
      status: 429,
      errorCode: "too_many_requests",
      retryAfterMs: 2000,
    });
    const err = await rejection(client.placeOrder(LIMIT_BUY));
    expect(err.code).toBe(ErrorCode.rateLimited);
    expect(err.details).toMatchObject({ source: "ondo_429", retryAfterMs: 2000 });
    expect(apiCalls()).toHaveLength(1);
    // Huỷ lệnh dùng bucket khác: không bị chặn bởi 429 của lệnh đặt.
    expect((await client.cancelOrder({ clientOrderId: "drift-bot1-0001" })).outcome).toBe("ok");
    advance(2_000);
    expect((await client.placeOrder(LIMIT_BUY)).outcome).toBe("ok");
    expect(apiCalls()).toHaveLength(3);
  });

  it("backs off without Retry-After and surfaces the 429 on reads", async () => {
    const { client } = makeClient(() => ({ status: 429, text: "Too Many Requests" }));
    const err = await rejection(client.getPositions());
    expect(err.code).toBe(ErrorCode.rateLimited);
    expect(err.details).toMatchObject({
      status: 429,
      retryAfterMs: 1000,
      ondoErrorCode: "too_many_requests",
    });
  });
});
