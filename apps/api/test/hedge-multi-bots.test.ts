import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";

import {
  botDetailSchema,
  botSummarySchema,
  errorResponseSchema,
  hedgeTwoMarketsSchema,
  startChecksSchema,
  type MdInstrumentValue,
} from "@drift/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// H6d (#729, DEC-439): bot Hedge `two_exchanges` = bot `multi`, leg SoDEX `marketA` trên account SoDEX của user, leg Ondo
// `marketOndo` trên key Ondo đã ghim vào đúng account đó (S2). Market Ondo của leg Ondo do bot giữ như bot Ondo (review #738
// S3). SoDEX là mock, dữ liệu Ondo giả; không gọi sàn thật.

const ADDRESS = "0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db";
const ONDO = "BTC-USD.P";
const state = {
  instruments: new Map<string, MdInstrumentValue>(),
  prices: new Map<string, { price: string; at: number }>(),
};
let env: TestEnv;

beforeAll(async () => {
  env = await startTestEnv({
    hedge: { enabled: true },
    ondo: {
      enabled: () => true,
      signer: {
        store: () => Promise.reject(new Error("not used")),
        signVerify: () => Promise.reject(new Error("not used")),
        remove: () => Promise.reject(new Error("not used")),
      },
      reader: () => ({ getAccount: () => Promise.reject(new Error("not used")) }),
      market: {
        markets: () => Promise.resolve([...state.instruments.keys()]),
        instrument: (m) => Promise.resolve(state.instruments.get(m) ?? null),
        lastPrice: (m) => Promise.resolve(state.prices.get(m) ?? null),
      },
    },
  });
});
afterAll(async () => {
  await env.close();
});
beforeEach(async () => {
  const at = env.clock.now.getTime();
  state.instruments = new Map([
    [
      ONDO,
      {
        market: ONDO,
        tickSize: "0.1",
        sizeStep: "0.0001",
        minSize: null,
        maxLeverage: "10",
        disabled: false,
        at,
      },
    ],
  ]);
  state.prices = new Map([[ONDO, { price: "100000", at }]]);
  await env.pool.query("update bots set state = 'stopped' where venue in ('ondo', 'multi')");
});

const errorOf = (body: string) => errorResponseSchema.parse(JSON.parse(body)).error;

const two = (over: Record<string, unknown> = {}) => ({
  mode: "two_exchanges",
  marketA: "BTC-USD",
  marketOndo: ONDO,
  sizeUsdc: "400",
  sliceUsdc: "200",
  leverage: 3,
  maxLossUsdc: "50",
  ...over,
});

/** User team có account SoDEX + key DeskLabs; `pin`: key Ondo ghim vào account SoDEX (`true`), không ghim, hoặc không có key. */
async function teamUser(pin: boolean | "none" = true) {
  const client = new TestClient(env.app);
  const email = `hedge-multi-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  const u = await env.pool.query<{ id: string }>("select id from users where email = $1", [email]);
  const userId = u.rows[0]?.id ?? "";
  await env.pool.query("update users set role = 'team' where id = $1", [userId]);
  const accountID = Math.floor(Math.random() * 1e9);
  env.sodex.addUser(ADDRESS, accountID);
  const { rows } = await env.pool.query<{ id: string }>(
    "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, $2, $3, 'mainnet', 'connected') returning id",
    [userId, ADDRESS, accountID],
  );
  const sodexId = rows[0]?.id ?? "";
  await env.pool.query(
    "insert into api_keys (id, sodex_account_id, name, public_key, ciphertext, kms_key_ref, last4, permissions_mask, expires_at, status) values (gen_random_uuid(), $1, 'DRIFT', $2, 'x', 'x', '5508', 14, now() + interval '100 days', 'active')",
    [sodexId, ADDRESS],
  );
  const ondoId = randomUUID();
  if (pin !== "none")
    await env.pool.query(
      `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, scopes, status, shard_sodex_account_id)
       values ($3, $1, 'mainnet', $2, 'vault:v1:test', 'vault-transit:drift-ondo', 'ab12', '{trade}', 'active', $4)`,
      [userId, `ondoKeyId_test${randomUUID().slice(0, 8)}`, ondoId, pin ? sodexId : null],
    );
  return { client, userId, sodexId, ondoId };
}

function create(client: TestClient, config: Record<string, unknown>) {
  return client.request("POST", "/api/v1/bots", {
    body: { name: "Hedge 2x", paramSource: "manual", strategy: "hedge", config },
  });
}

const vmOn = (market: string) => ({
  market,
  leverage: 2,
  volumeTarget: "100000",
  orderSize: "200",
  distanceBp: "1",
  maxInventory: "1000",
  refreshSeconds: 3,
  runUntil: "target_or_budget",
  costBudget: "100",
  inventoryLossStop: "50",
  onStop: "close_inventory",
});

describe("Hedge two_exchanges bots API (H6d #729)", () => {
  it("creates a multi bot owned by both the SoDEX account and the pinned Ondo key", async () => {
    const { client, sodexId, ondoId } = await teamUser();
    const res = await create(client, two());
    expect(res.statusCode).toBe(201);
    const bot = botSummarySchema.parse(res.json());
    expect(bot.market).toBe("BTC-USD");
    const { rows } = await env.pool.query<{
      venue: string;
      sodex_account_id: string;
      ondo_account_id: string;
    }>("select venue, sodex_account_id, ondo_account_id from bots where id = $1", [bot.id]);
    expect(rows[0]).toEqual({ venue: "multi", sodex_account_id: sodexId, ondo_account_id: ondoId });
  });

  it("needs an Ondo key, pinned to this SoDEX account", async () => {
    const none = await teamUser("none");
    const a = await create(none.client, two());
    expect(a.statusCode).toBe(409);
    expect(errorOf(a.body).code).toBe("ONDO_NOT_CONNECTED");
    const unpinned = await teamUser(false);
    const b = await create(unpinned.client, two());
    expect(b.statusCode).toBe(409);
    expect(errorOf(b.body).code).toBe("ONDO_NOT_LINKED");
    const { rows } = await env.pool.query<{ n: string }>(
      "select count(*) as n from bots where user_id = any($1)",
      [[none.userId, unpinned.userId]],
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });

  it("checks the Ondo leg: listed on Ondo and leverage under its maximum", async () => {
    const { client } = await teamUser();
    state.instruments.delete(ONDO);
    const missing = await create(client, two());
    expect(errorOf(missing.body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { marketOndo: ["Market not found on Ondo Perps."] } },
    });
    state.instruments.set(ONDO, {
      market: ONDO,
      tickSize: "0.1",
      sizeStep: "0.0001",
      minSize: null,
      maxLeverage: "10",
      disabled: false,
      at: env.clock.now.getTime(),
    });
    const lev = await create(client, two({ leverage: 15 }));
    expect(errorOf(lev.body).code).toBe("VALIDATION_FAILED");
  });

  it("refuses one_exchange as multi and two_exchanges on the Ondo route", async () => {
    const { client } = await teamUser();
    const ondo = await client.request("POST", "/api/v1/bots", {
      body: { name: "H", paramSource: "manual", strategy: "hedge", venue: "ondo", config: two() },
    });
    expect(errorOf(ondo.body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { venue: ["Pick SoDEX."] } },
    });
  });

  it("holds the Ondo market: no other team bot on it, and the reverse", async () => {
    const team = await teamUser();
    const other = await teamUser();
    const vm = await other.client.request("POST", "/api/v1/bots", {
      body: {
        name: "VM",
        paramSource: "manual",
        venue: "ondo",
        strategy: "volume_maker",
        config: vmOn(ONDO),
      },
    });
    expect(vm.statusCode).toBe(201);
    const vmId = vm.json<{ id: string }>().id;
    await env.pool.query("update bots set state = 'running' where id = $1", [vmId]);
    const taken = await create(team.client, two());
    expect(taken.statusCode).toBe(409);
    expect(errorOf(taken.body)).toMatchObject({
      code: "ONDO_MARKET_TAKEN",
      details: { market: ONDO },
    });
    await env.pool.query("update bots set state = 'stopped' where id = $1", [vmId]);
    const h = await create(team.client, two());
    expect(h.statusCode).toBe(201);
    await env.pool.query("update bots set state = 'running' where id = $1", [
      h.json<{ id: string }>().id,
    ]);
    // Bot `multi` đang chạy giữ market Ondo của leg Ondo.
    const blocked = await other.client.request("POST", "/api/v1/bots", {
      body: {
        name: "VM",
        paramSource: "manual",
        venue: "ondo",
        strategy: "volume_maker",
        config: vmOn(ONDO),
      },
    });
    expect(blocked.statusCode).toBe(409);
    expect(errorOf(blocked.body).code).toBe("ONDO_MARKET_TAKEN");
  });

  it("refuses Start when the Ondo key was re-pinned to another account", async () => {
    const team = await teamUser();
    const h = await create(team.client, two());
    expect(h.statusCode).toBe(201);
    await env.pool.query("update ondo_accounts set shard_sodex_account_id = null where id = $1", [
      team.ondoId,
    ]);
    const res = await team.client.request(
      "POST",
      `/api/v1/bots/${h.json<{ id: string }>().id}/actions/start`,
      { body: { acknowledged: true } },
    );
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe("ONDO_NOT_LINKED");
  });

  it("merges SoDEX and Ondo checks before it starts", async () => {
    const team = await teamUser();
    const ok = await team.client.request("POST", "/api/v1/bots/checks", {
      body: { strategy: "hedge", config: two() },
    });
    expect(ok.statusCode).toBe(200);
    const okChecks = startChecksSchema.parse(ok.json()).checks;
    expect(okChecks.find((c) => c.key === "api_key")?.ok).toBe(true);
    // Bot multi không áp giới hạn theo account (S14.1 mục 7, review #740).
    expect(okChecks.find((c) => c.key === "risk_limits")).toMatchObject({
      ok: true,
      detail: "bot_only",
    });
    // Một key chỉ xuất hiện một lần.
    expect(new Set(okChecks.map((c) => c.key)).size).toBe(okChecks.length);
    // Giá Ondo cũ → fresh_price ✕ dù SoDEX có giá mới.
    state.prices.set(ONDO, { price: "100000", at: env.clock.now.getTime() - 120_000 });
    const stale = await team.client.request("POST", "/api/v1/bots/checks", {
      body: { strategy: "hedge", config: two() },
    });
    expect(
      startChecksSchema.parse(stale.json()).checks.find((c) => c.key === "fresh_price")?.ok,
    ).toBe(false);
    // Key Ondo chưa ghim → api_key ✕ (dry run không chặn, chỉ báo).
    const unpinned = await teamUser(false);
    const res = await unpinned.client.request("POST", "/api/v1/bots/checks", {
      body: { strategy: "hedge", config: two() },
    });
    expect(startChecksSchema.parse(res.json()).checks.find((c) => c.key === "api_key")?.ok).toBe(
      false,
    );
  });

  it("edits a multi bot under both exchanges' rules", async () => {
    const team = await teamUser();
    const h = await create(team.client, two());
    expect(h.statusCode).toBe(201);
    const id = h.json<{ id: string }>().id;
    const ok = await team.client.request("POST", `/api/v1/bots/${id}/versions`, {
      body: { paramSource: "manual", config: two({ slPct: "4" }) },
    });
    expect(ok.statusCode).toBe(202);
    // Ondo BTC-USD.P tối đa 10×: 15× bị từ chối dù SoDEX cho 20×.
    const lev = await team.client.request("POST", `/api/v1/bots/${id}/versions`, {
      body: { paramSource: "manual", config: two({ leverage: 15 }) },
    });
    expect(errorOf(lev.body).code).toBe("VALIDATION_FAILED");
    const mode = await team.client.request("POST", `/api/v1/bots/${id}/versions`, {
      body: {
        paramSource: "manual",
        config: two({ mode: "one_exchange", marketOndo: undefined, marketB: "ETH-USD" }),
      },
    });
    expect(errorOf(mode.body).code).toBe("VALIDATION_FAILED");
  });
});

describe("GET /api/v1/team/hedge/two-markets (H6e #730)", () => {
  it("lists assets on both exchanges with each exchange's fees and last price", async () => {
    const { client } = await teamUser();
    env.prices.set("BTC-USD", { price: "100010", at: env.clock.now.getTime() });
    const res = await client.request("GET", "/api/v1/team/hedge/two-markets");
    expect(res.statusCode).toBe(200);
    const body = hedgeTwoMarketsSchema.parse(res.json());
    const btc = body.markets.find((m) => m.asset === "BTC-USD");
    expect(btc).toMatchObject({
      sodex: { market: "BTC-USD" },
      ondo: { market: ONDO, maxLeverage: 10 },
      sodexLast: { price: "100010" },
      ondoLast: { price: "100000" },
    });
    // Chỉ tài sản có trên cả hai sàn: market SoDEX không có trên Ondo thì không có trong danh sách.
    expect(body.markets.every((m) => m.ondo.market.endsWith(".P"))).toBe(true);
  });

  it("is 404 for users outside the team", async () => {
    const { client, userId } = await teamUser();
    await env.pool.query("update users set role = 'user' where id = $1", [userId]);
    const res = await client.request("GET", "/api/v1/team/hedge/two-markets");
    expect(res.statusCode).toBe(404);
  });
});

/** Đọc các file của ZIP export (PKZIP tối giản của `lib/zip`: deflate, không data descriptor). */
function unzip(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString("utf8");
    const start = at + 30 + nameLen + extra;
    out.set(name, inflateRawSync(buf.subarray(start, start + size)).toString("utf8"));
    at = start + size;
  }
  return out;
}

// H6f (#731): các đường dùng chung của S14.1 mục 7 với bot `multi` (lệnh leg SoDEX theo account SoDEX, lệnh leg Ondo theo
// account Ondo).
describe("Hedge two_exchanges shared paths (H6f #731)", () => {
  async function multiBot() {
    const u = await teamUser();
    const res = await create(u.client, two());
    expect(res.statusCode).toBe(201);
    return { ...u, botId: botSummarySchema.parse(res.json()).id };
  }
  const order = (
    botId: string,
    leg: { sodex: string } | { ondo: string },
    clOrdId: string,
    status: string,
  ) =>
    env.pool.query<{ id: string }>(
      `insert into orders (id, bot_id, sodex_account_id, ondo_account_id, cl_ord_id, market, engine, side, type, time_in_force, size, filled_size, status, tag, epoch)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, 'perps', 'buy', 'limit', 'GTX', '0.002', $6, $7, 'hg:1:in1:A', 1) returning id`,
      [
        botId,
        "sodex" in leg ? leg.sodex : null,
        "ondo" in leg ? leg.ondo : null,
        clOrdId,
        "sodex" in leg ? "BTC-USD" : ONDO,
        status === "filled" ? "0.002" : "0",
        status,
      ],
    );

  it("archive is refused while an order is still open on either exchange", async () => {
    const { client, botId, ondoId } = await multiBot();
    await env.pool.query("update bots set state = 'stopped' where id = $1", [botId]);
    const cl = `hg-${randomUUID().slice(0, 8)}`;
    await order(botId, { ondo: ondoId }, cl, "open");
    const archive = () => client.request("POST", `/api/v1/bots/${botId}/actions/archive`);
    const refused = await archive();
    expect(refused.statusCode).toBe(409);
    expect(errorOf(refused.body).details).toMatchObject({ reason: "open_orders" });
    await env.pool.query("update orders set status = 'cancelled' where cl_ord_id = $1", [cl]);
    expect((await archive()).statusCode).toBe(202);
  });

  it("decision outcomes find the orders of both legs", async () => {
    const { client, botId, sodexId, ondoId } = await multiBot();
    const tag = randomUUID().slice(0, 8);
    await order(botId, { sodex: sodexId }, `a-${tag}`, "filled");
    await order(botId, { ondo: ondoId }, `b-${tag}`, "filled");
    for (const [name, id] of [
      ["Slice A placed", `a-${tag}`],
      ["Slice B placed", `b-${tag}`],
    ] as const)
      await env.pool.query(
        "insert into bot_events (id, bot_id, type, decision, payload, occurred_at) values (gen_random_uuid(), $1, 'decision', $2, $3, $4)",
        [botId, name, JSON.stringify({ orders: [id] }), env.clock.now],
      );
    const detail = botDetailSchema.parse(
      (await client.request("GET", `/api/v1/bots/${botId}`)).json(),
    );
    const outcome = (d: string) => detail.events.find((e) => e.decision === d)?.outcome;
    expect(outcome("Slice A placed")).toBe("filled");
    expect(outcome("Slice B placed")).toBe("filled");
  });

  it("export names the exchange of every order and fill", async () => {
    const { client, botId, sodexId, ondoId } = await multiBot();
    const tag = randomUUID().slice(0, 8);
    const { rows: a } = await order(botId, { sodex: sodexId }, `a-${tag}`, "filled");
    const { rows: b } = await order(botId, { ondo: ondoId }, `b-${tag}`, "filled");
    await env.pool.query(
      "insert into fills (id, order_id, sodex_trade_id, price, size, fee, builder_fee, is_maker, filled_at) values (gen_random_uuid(), $1, $2, '100000', '0.002', '0.02', '0.02', true, $3)",
      [a[0]?.id ?? "", Math.floor(Math.random() * 1e12), env.clock.now],
    );
    await env.pool.query(
      "insert into ondo_fills (id, order_id, venue_trade_id, price, size, fee, builder_fee, is_maker, filled_at) values (gen_random_uuid(), $1, $2, '100010', '0.002', '0.04', null, true, $3)",
      [b[0]?.id ?? "", `o-${tag}`, env.clock.now],
    );
    const r = await client.request("GET", `/api/v1/bots/${botId}/export`);
    expect(r.statusCode).toBe(200);
    const files = unzip(r.rawPayload);
    const rowsOf = (name: string) => {
      const [head = "", ...lines] = (files.get(name) ?? "").trim().split("\n");
      const cols = head.split(",");
      return lines.map((l) => {
        const cells = l.split(",");
        return Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
      });
    };
    expect(
      rowsOf("orders.csv")
        .map((o) => [o.cl_ord_id, o.market, o.venue])
        .sort(),
    ).toEqual([
      [`a-${tag}`, "BTC-USD", "sodex"],
      [`b-${tag}`, ONDO, "ondo"],
    ]);
    expect(
      rowsOf("fills.csv")
        .map((f) => [f.market, f.venue])
        .sort(),
    ).toEqual([
      ["BTC-USD", "sodex"],
      [ONDO, "ondo"],
    ]);
  });

  it("a broken Ondo key does not show the SoDEX key as unusable; a broken SoDEX key does (old state counts as SoDEX)", async () => {
    const { client, botId } = await multiBot();
    const { rows: v } = await env.pool.query<{ id: string }>(
      "select active_version_id as id from bots where id = $1",
      [botId],
    );
    await env.pool.query(
      "update bots set state = 'paused', reason_code = 'API_KEY_UNUSABLE', updated_at = now() + interval '1 minute' where id = $1",
      [botId],
    );
    const keyStatus = async (state: unknown) => {
      await env.pool.query("delete from bot_runtime where bot_id = $1", [botId]);
      if (state !== null)
        await env.pool.query(
          "insert into bot_runtime (bot_id, version_id, state, epoch) values ($1, $2, $3, 1)",
          [botId, v[0]?.id ?? "", JSON.stringify(state)],
        );
      const res = await client.request("GET", "/api/v1/sodex/connection");
      return res.json<{ connection: { apiKey: { status: string } | null } }>().connection.apiKey
        ?.status;
    };
    expect(await keyStatus({ keyUnusable: { venue: "ondo" } })).toBe("active");
    expect(await keyStatus({ keyUnusable: { venue: "sodex" } })).toBe("unusable");
    expect(await keyStatus({})).toBe("unusable");
    expect(await keyStatus(null)).toBe("unusable");
  });
});

// Profit since start của bot Hedge (sau #741): cộng hai leg, mỗi leg theo giá market của leg; leg Ondo đọc giá Ondo.
describe("Hedge Profit since start", () => {
  it("adds both legs at each leg's own price; an open leg without a price → null; stopped → settled only", async () => {
    const { client } = await teamUser();
    const made = await create(client, two());
    const botId = botSummarySchema.parse(made.json()).id;
    const { rows } = await env.pool.query<{ id: string }>(
      "select active_version_id as id from bots where id = $1",
      [botId],
    );
    const ledger = (position: string, avgCost: string, realized: string, fees: string) => ({
      position,
      avgCost,
      realized,
      fees,
      funding: "0",
      invested: "0",
    });
    await env.pool.query(
      "insert into bot_runtime (bot_id, version_id, state, epoch) values ($1, $2, $3, 1)",
      [
        botId,
        rows[0]?.id ?? "",
        JSON.stringify({
          ledgers: {
            A: ledger("0.01", "100000", "2", "0.5"),
            B: ledger("-0.01", "100100", "1", "0.7"),
          },
          legMarkets: { A: "BTC-USD", B: ONDO },
        }),
      ],
    );
    await env.pool.query("update bots set state = 'running' where id = $1", [botId]);
    const net = async () =>
      botDetailSchema.parse((await client.request("GET", `/api/v1/bots/${botId}`)).json()).bot
        .netPnl;
    const listed = async () =>
      (await client.request("GET", "/api/v1/bots"))
        .json<{ items: { id: string; netPnl: string | null }[] }>()
        .items.find((b) => b.id === botId)?.netPnl;
    const at = env.clock.now.getTime();
    env.prices.set("BTC-USD", { price: "100500", at });
    env.prices.delete(`ondo:${ONDO}`);
    // Leg Ondo đang mở mà không có giá Ondo: không hiện một con số thiếu phần chưa chốt.
    expect(await net()).toBeNull();
    // Giá SoDEX trùng tên market không được dùng cho leg Ondo.
    env.prices.set(ONDO, { price: "1", at });
    expect(await net()).toBeNull();
    env.prices.set(`ondo:${ONDO}`, { price: "100300", at });
    // A: 2 − 0.5 + 0.01 × (100500 − 100000) = 6.5; B: 1 − 0.7 + (−0.01) × (100300 − 100100) = −1.7.
    expect(Number(await net())).toBeCloseTo(4.8, 8);
    expect(Number(await listed())).toBeCloseTo(4.8, 8);
    // Bot đã dừng: chỉ phần đã chốt của hai leg (2 − 0.5 + 1 − 0.7).
    await env.pool.query("update bots set state = 'stopped' where id = $1", [botId]);
    expect(Number(await net())).toBeCloseTo(1.8, 8);
  });
});
