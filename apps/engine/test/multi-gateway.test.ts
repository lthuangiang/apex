import { AppError, ErrorCode } from "@drift/shared";
import type { OrderIntent } from "@drift/strategies";
import { describe, expect, it } from "vitest";

import type {
  CancelResult,
  Gateway,
  OndoAccountRef,
  OndoGatewayApi,
  SodexAccountRef,
  SubmitResult,
  VenueAccountRef,
} from "../src/gateway";
import { NotSentError } from "../src/http-gateway";
import { cancelNotSentOf, MultiVenueGateway, type MultiVenue } from "../src/multi-gateway";

const sodexAccount: SodexAccountRef = {
  venue: "sodex",
  id: "sodex-acc",
  address: "0x1111111111111111111111111111111111111111",
  sodexAccountId: 7n,
  apiKeyId: "k1",
  apiKeyName: "drift",
};
const ondoAccount: OndoAccountRef = {
  venue: "ondo",
  id: "ondo-acc",
  keyId: "ok1",
  last4: "4f2a",
  environment: "mainnet",
};
const fence = { shard: 1, epoch: 1 };

const order = (clOrdID: string, market: string): OrderIntent => ({
  clOrdID,
  market,
  engine: "perps",
  side: "buy",
  type: "limit",
  price: "100",
  quantity: "1",
  timeInForce: "GTC",
  reduceOnly: false,
  tag: "in",
});

type Calls = { method: string; accountId: string; arg?: unknown }[];

/** Cổng giả ghi lại mọi lời gọi (account nhận được + tham số). */
function fake(
  calls: Calls,
  over: Partial<Record<string, (...args: unknown[]) => unknown>> = {},
): Gateway<VenueAccountRef> & OndoGatewayApi {
  const rec =
    (method: string, result: (...args: unknown[]) => unknown) =>
    (account: VenueAccountRef, arg?: unknown, ...rest: unknown[]) => {
      calls.push({ method, accountId: account.id, arg });
      const f = over[method] ?? result;
      return Promise.resolve().then(() => f(account, arg, ...rest));
    };
  const g = {
    submit: rec("submit", (_a, list) =>
      (list as OrderIntent[]).map((o): SubmitResult => ({
        clOrdID: o.clOrdID,
        outcome: "ok",
        orderId: `id-${o.clOrdID}`,
      })),
    ),
    cancel: rec("cancel", (_a, list) =>
      (list as { clOrdID: string }[]).map((o): CancelResult => ({
        clOrdID: o.clOrdID,
        outcome: "ok",
      })),
    ),
    modifyStop: rec("modifyStop", () => ({ outcome: "ok" })),
    lookup: rec("lookup", () => ({ status: "not_found" })),
    tradesOf: rec("tradesOf", () => []),
    recentTrades: rec("recentTrades", () => []),
    readPositions: rec("readPositions", () => new Map()),
    setLeverage: rec("setLeverage", () => ({ outcome: "ok" })),
    readLeverage: rec("readLeverage", () => ({ setting: null, position: null })),
    openOrdersOf: rec("openOrdersOf", () => []),
    openOrders: rec("openOrders", () => []),
    cancelMarkets: rec("cancelMarkets", () => []),
    builderApproved: rec("builderApproved", () => true),
  };
  return g as unknown as Gateway<VenueAccountRef> & OndoGatewayApi;
}

function setup(
  sodexOver: Partial<Record<string, (...args: unknown[]) => unknown>> = {},
  ondoOver: Partial<Record<string, (...args: unknown[]) => unknown>> = {},
) {
  const sodexCalls: Calls = [];
  const ondoCalls: Calls = [];
  const health: [MultiVenue, "ok" | "fail"][] = [];
  const gw = new MultiVenueGateway(
    () => ({
      sodex: { gateway: fake(sodexCalls, sodexOver), account: sodexAccount },
      ondo: { gateway: fake(ondoCalls, ondoOver), account: ondoAccount },
    }),
    new Map<string, MultiVenue>([
      ["ETH-USD", "sodex"],
      ["ETH-USD.P", "ondo"],
    ]),
    (v, o) => health.push([v, o]),
  );
  return { gw, sodexCalls, ondoCalls, health };
}

describe("MultiVenueGateway (Hedge two_exchanges, #728)", () => {
  it("splits a batch by market venue, uses each leg's own account and keeps input order", async () => {
    const { gw, sodexCalls, ondoCalls } = setup();
    // Tham số account của engine bị bỏ qua: luôn dùng account của leg.
    const res = await gw.submit(
      sodexAccount,
      [order("a1", "ETH-USD.P"), order("a2", "ETH-USD"), order("a3", "ETH-USD.P")],
      fence,
      7,
    );
    expect(res.map((r) => r.clOrdID)).toEqual(["a1", "a2", "a3"]);
    expect(res.every((r) => r.outcome === "ok")).toBe(true);
    expect(sodexCalls).toHaveLength(1);
    expect(sodexCalls[0]?.accountId).toBe("sodex-acc");
    expect((sodexCalls[0]?.arg as OrderIntent[]).map((o) => o.clOrdID)).toEqual(["a2"]);
    expect(ondoCalls).toHaveLength(1);
    expect(ondoCalls[0]?.accountId).toBe("ondo-acc");
    expect((ondoCalls[0]?.arg as OrderIntent[]).map((o) => o.clOrdID)).toEqual(["a1", "a3"]);
  });

  it("keeps the other venue's results when one venue throws", async () => {
    const { gw } = setup(
      {},
      {
        submit: () => {
          throw new NotSentError("signer_unavailable");
        },
      },
    );
    const res = await gw.submit(
      sodexAccount,
      [order("a1", "ETH-USD"), order("b1", "ETH-USD.P")],
      fence,
    );
    expect(res).toEqual([
      { clOrdID: "a1", outcome: "ok", orderId: "id-a1" },
      { clOrdID: "b1", outcome: "not_sent", code: "signer_unavailable" },
    ]);
    const { gw: gw2 } = setup({
      submit: () => {
        throw new Error("socket hang up");
      },
    });
    const res2 = await gw2.submit(sodexAccount, [order("a1", "ETH-USD")], fence);
    expect(res2).toEqual([{ clOrdID: "a1", outcome: "unknown" }]);
  });

  it("refuses a market that is not mapped to a venue", async () => {
    const { gw } = setup();
    await expect(gw.submit(sodexAccount, [order("x", "BTC-USD")], fence)).rejects.toThrow(
      /no venue/,
    );
  });

  it("routes cancel, lookup, trades, stops and leverage by market", async () => {
    const { gw, sodexCalls, ondoCalls } = setup();
    const res = await gw.cancel(
      ondoAccount,
      [
        { clOrdID: "b1", market: "ETH-USD.P", engine: "perps" },
        { clOrdID: "a1", market: "ETH-USD", engine: "perps" },
      ],
      fence,
    );
    expect(res.map((r) => r.clOrdID)).toEqual(["b1", "a1"]);
    await gw.lookup(sodexAccount, { clOrdID: "b1", market: "ETH-USD.P", engine: "perps" });
    await gw.tradesOf(sodexAccount, { clOrdID: "a1", market: "ETH-USD", engine: "perps" });
    await gw.recentTrades(sodexAccount, { market: "ETH-USD.P", engine: "perps" });
    await gw.modifyStop(sodexAccount, { clOrdID: "a1", market: "ETH-USD", stopPrice: "1" }, fence);
    await gw.setLeverage(
      sodexAccount,
      { market: "ETH-USD.P", leverage: 3, marginMode: "cross" },
      fence,
    );
    await gw.readLeverage(sodexAccount, "ETH-USD");
    expect(sodexCalls.map((c) => c.method)).toEqual([
      "cancel",
      "tradesOf",
      "modifyStop",
      "readLeverage",
    ]);
    expect(ondoCalls.map((c) => c.method)).toEqual([
      "cancel",
      "lookup",
      "recentTrades",
      "setLeverage",
    ]);
    expect(new Set(sodexCalls.map((c) => c.accountId))).toEqual(new Set(["sodex-acc"]));
    expect(new Set(ondoCalls.map((c) => c.accountId))).toEqual(new Set(["ondo-acc"]));
  });

  it("keeps the live venue's cancel results when one venue throws (review #738 S2)", async () => {
    const boom = () => {
      throw new NotSentError("key_unusable");
    };
    const list = [
      { clOrdID: "a1", market: "ETH-USD", engine: "perps" as const },
      { clOrdID: "b1", market: "ETH-USD.P", engine: "perps" as const },
    ];
    const { gw } = setup({ cancel: boom });
    const res = await gw.cancel(sodexAccount, list, fence);
    expect(res).toEqual([
      { clOrdID: "a1", outcome: "rejected", code: "not_sent:key_unusable", scope: "request" },
      { clOrdID: "b1", outcome: "ok" },
    ]);
    expect(cancelNotSentOf(res)?.code).toBe("key_unusable");
    const net = setup(undefined, {
      cancel: () => {
        throw new Error("ETIMEDOUT");
      },
    });
    const res2 = await net.gw.cancel(sodexAccount, list, fence);
    expect(res2[1]).toEqual({
      clOrdID: "b1",
      outcome: "rejected",
      code: "venue_error",
      scope: "request",
    });
    expect(cancelNotSentOf(res2)).toBeNull();
    // Cả hai sàn lỗi: ném như cổng một sàn.
    const both = setup({ cancel: boom }, { cancel: boom });
    await expect(both.gw.cancel(sodexAccount, list, fence)).rejects.toBeInstanceOf(NotSentError);
  });

  it("merges positions of both venues and fails when one venue can't be read", async () => {
    const { gw } = setup(
      { readPositions: () => new Map([["ETH-USD", { size: "1", entryPrice: "100" }]]) },
      {
        readPositions: () =>
          new Map([
            ["ETH-USD.P", { size: "-1", entryPrice: "101" }],
            // Vị thế tay trên market khác của account Ondo: không thuộc bot, bỏ.
            ["ETH-USD", { size: "9", entryPrice: "1" }],
          ]),
      },
    );
    const pos = await gw.readPositions(sodexAccount);
    expect(Object.fromEntries(pos)).toEqual({
      "ETH-USD": { size: "1", entryPrice: "100" },
      "ETH-USD.P": { size: "-1", entryPrice: "101" },
    });
    const { gw: bad } = setup(
      {},
      {
        readPositions: () => {
          throw new Error("timeout");
        },
      },
    );
    await expect(bad.readPositions(sodexAccount)).rejects.toThrow("timeout");
  });

  it("reads open orders per venue and builder approval on SoDEX only", async () => {
    const { gw, sodexCalls, ondoCalls } = setup(
      { openOrdersOf: () => [{ clOrdID: "a1", market: "ETH-USD", engine: "perps" }] },
      {
        openOrders: () => [
          { clOrdID: "b1", market: "ETH-USD.P" },
          { clOrdID: null, market: "ETH-USD.P" },
        ],
      },
    );
    expect(await gw.openOrdersOf(sodexAccount, { market: "ETH-USD.P", engine: "perps" })).toEqual([
      { clOrdID: "b1", market: "ETH-USD.P", engine: "perps" },
    ]);
    expect(await gw.openOrdersOf(ondoAccount, { market: "ETH-USD", engine: "perps" })).toEqual([
      { clOrdID: "a1", market: "ETH-USD", engine: "perps" },
    ]);
    expect(await gw.builderApproved()).toBe(true);
    expect(sodexCalls.map((c) => c.method)).toEqual(["openOrdersOf", "builderApproved"]);
    expect(ondoCalls.map((c) => c.method)).toEqual(["openOrders"]);
    expect("amend" in gw).toBe(false);
  });

  it("notes venue health: answers are ok, errors fail, RATE_LIMITED and not-sent are neutral", async () => {
    const limited = () => {
      throw new AppError(ErrorCode.rateLimited, "rate limit");
    };
    const { gw, health } = setup(
      { lookup: limited },
      {
        lookup: () => {
          throw new Error("ETIMEDOUT");
        },
        submit: (_a: unknown, list: unknown) =>
          (list as OrderIntent[]).map((o): SubmitResult => ({
            clOrdID: o.clOrdID,
            outcome: "rejected",
            code: "RATE_LIMITED",
            message: null,
          })),
      },
    );
    await expect(
      gw.lookup(sodexAccount, { clOrdID: "a", market: "ETH-USD", engine: "perps" }),
    ).rejects.toThrow();
    await expect(
      gw.lookup(sodexAccount, { clOrdID: "b", market: "ETH-USD.P", engine: "perps" }),
    ).rejects.toThrow();
    // Ondo trả RATE_LIMITED (bucket của DeskLabs): trung tính; SoDEX nhận lệnh: ok.
    await gw.submit(sodexAccount, [order("a1", "ETH-USD"), order("b1", "ETH-USD.P")], fence);
    await gw.readPositions(sodexAccount);
    expect(health).toEqual([
      ["ondo", "fail"],
      ["sodex", "ok"],
      ["sodex", "ok"],
      ["ondo", "ok"],
    ]);
  });

  it("a response that doesn't match our schema means the venue answered: never fail, never the other venue (#746)", async () => {
    // Tái hiện bot 01a26363: lệnh stop Ondo không có `size` → client Ondo ném lỗi schema mỗi lần tra.
    const mismatch = (venue: "Ondo" | "SoDEX") => () => {
      throw new AppError(
        venue === "Ondo" ? ErrorCode.ondoUnavailable : ErrorCode.sodexUnavailable,
        `${venue} response did not match schema`,
        { path: "/v1/perps/orders/client:x", issues: ["size"], schemaMismatch: true },
      );
    };
    const { gw, health } = setup({ lookup: mismatch("SoDEX") }, { lookup: mismatch("Ondo") });
    for (let i = 0; i < 3; i++)
      await expect(
        gw.lookup(sodexAccount, { clOrdID: "stop", market: "ETH-USD.P", engine: "perps" }),
      ).rejects.toThrow("did not match schema");
    await expect(
      gw.lookup(sodexAccount, { clOrdID: "s", market: "ETH-USD", engine: "perps" }),
    ).rejects.toThrow("did not match schema");
    expect(health).toEqual([
      ["ondo", "ok"],
      ["ondo", "ok"],
      ["ondo", "ok"],
      ["sodex", "ok"],
    ]);
    expect(health.some(([, o]) => o === "fail")).toBe(false);
  });
});
