import { createHmac, randomUUID } from "node:crypto";

import { ONDO_SANDBOX, OndoRestClient } from "@drift/ondo";
import {
  errorResponseSchema,
  featuresSchema,
  ondoKeyStateSchema,
  ondoKeyViewSchema,
} from "@drift/shared";
import { MemoryRateLimitStore, type FetchLike } from "@drift/sodex";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { OndoKeySigner } from "../src/modules/ondo/service";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #674 (DEC-421): POST / GET / DELETE /api/v1/team/venues/ondo/key. Signer giả (giữ secret trong bộ nhớ như signer thật
// giữ trong Vault, ghi dòng `ondo_accounts` như signer thật) và HTTP Ondo giả (fetch giả cho `OndoRestClient` thật).
// Key ID / secret là chuỗi giả, không phải key thật. Không gọi Ondo thật.

const PATH = "/api/v1/team/venues/ondo/key";

const ACCOUNT = { accountID: "acc-1", identifier: "0xabc", authType: "web3", accountState: "open" };

const state = {
  enabled: true,
  /** Account Ondo trả cho `GET /v1/account` (DEC-427). */
  account: ACCOUNT as Record<string, unknown>,
  /** Header của các lần gọi `GET /v1/account`. */
  ondoCalls: [] as Record<string, string>[],
};

/** Secret signer giả đang giữ, theo id dòng. */
const held = new Map<string, string>();

let env: TestEnv;

const signer: OndoKeySigner = {
  async store(input) {
    const id = uuidv7();
    await env.pool.query(
      `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, status)
       values ($1, $2, $3, $4, $5, 'vault-transit:drift-ondo', $6, 'pending')`,
      [id, input.userId, input.environment, input.keyId, `vault:v1:${id}`, input.keyId.slice(-4)],
    );
    held.set(id, input.secret);
    return { id, last4: input.keyId.slice(-4) };
  },
  signVerify(id, timestamp) {
    const secret = held.get(id);
    if (secret === undefined) return Promise.reject(new Error("no key"));
    return Promise.resolve(
      createHmac("sha256", secret).update(`${timestamp}GET/v1/account`).digest("hex"),
    );
  },
  async remove(id) {
    held.delete(id);
    await env.pool.query(
      "update ondo_accounts set secret_ciphertext = null, status = 'deleted' where id = $1",
      [id],
    );
  },
};

function ondoFetch(): FetchLike {
  return (input, init) => {
    const url = new URL(input);
    const reply = (json: unknown) =>
      Promise.resolve(new Response(JSON.stringify(json), { status: 200 }));
    if (url.pathname === "/status")
      return reply({ success: true, result: { marketStatus: "open", serverTime: Date.now() } });
    if (url.pathname === "/v1/account") {
      const headers = Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toUpperCase(),
          v,
        ]),
      );
      state.ondoCalls.push(headers);
      return reply({ success: true, result: state.account });
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  };
}

beforeAll(async () => {
  env = await startTestEnv({
    ondo: {
      enabled: () => state.enabled,
      signer,
      reader: (_environment, ondoSigner, rowId) =>
        new OndoRestClient({
          baseUrl: ONDO_SANDBOX.restUrl,
          rateLimit: new MemoryRateLimitStore(),
          bucketKey: `ondo:acct:${rowId}`,
          signer: ondoSigner,
          fetch: ondoFetch(),
        }),
    },
  });
});
afterAll(async () => {
  await env.close();
});
beforeEach(() => {
  state.enabled = true;
  state.account = ACCOUNT;
  state.ondoCalls = [];
});

async function user(role: "team" | "user" = "team") {
  const client = new TestClient(env.app);
  const email = `ondo-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  const r = await env.pool.query<{ id: string }>("select id from users where email = $1", [email]);
  const userId = r.rows[0]?.id ?? "";
  if (role === "team")
    await env.pool.query("update users set role = 'team' where id = $1", [userId]);
  return { client, userId };
}

let n = 0;
function fakeKey() {
  n += 1;
  const tail = n.toString(16).padStart(4, "0");
  return {
    keyId: `ondoKeyId_testKey${randomUUID().slice(0, 8)}${tail}`,
    secret: `ondoApiSecret_marker${randomUUID().replace(/-/g, "")}`,
    tail,
  };
}

const code = (body: string) => errorResponseSchema.parse(JSON.parse(body)).error;

async function rows(userId: string) {
  const r = await env.pool.query<{
    id: string;
    status: string;
    secret_ciphertext: string | null;
    scopes: string[];
  }>(
    "select id, status, secret_ciphertext, scopes from ondo_accounts where user_id = $1 order by created_at",
    [userId],
  );
  return r.rows;
}

/** Secret không được nằm ở response, log, audit, idempotency hay analytics. */
async function expectNoLeak(secret: string, bodies: string[]) {
  for (const b of bodies) expect(b).not.toContain(secret);
  expect(env.logs.join("")).not.toContain(secret);
  for (const table of ["audit_log", "idempotency_keys"]) {
    const dump = await env.pool.query<{ t: string }>(
      `select coalesce(string_agg(x::text, ''), '') as t from ${table} x`,
    );
    expect(dump.rows[0]?.t ?? "").not.toContain(secret);
  }
  const sig = state.ondoCalls.map((h) => h["ONDO-SIGN"] ?? "").filter((s) => s !== "");
  for (const s of sig) expect(env.logs.join("")).not.toContain(s);
}

describe("Ondo key routes (#674)", () => {
  it("returns 404 on every route while ONDO_ENABLED is off", async () => {
    state.enabled = false;
    const { client } = await user();
    const k = fakeKey();
    expect((await client.request("GET", PATH)).statusCode).toBe(404);
    const post = await client.request("POST", PATH, {
      body: { environment: "sandbox", ...{ keyId: k.keyId, secret: k.secret } },
    });
    expect(post.statusCode).toBe(404);
    expect(
      (await client.request("DELETE", PATH, { body: { environment: "sandbox" } })).statusCode,
    ).toBe(404);
    expect(held.size).toBe(0);
  });

  it("features.ondoTeam is true only for team while ONDO_ENABLED is on (#678)", async () => {
    const features = async (client: TestClient) =>
      featuresSchema.parse(JSON.parse((await client.request("GET", "/api/v1/features")).body))
        .ondoTeam;
    const team = await user();
    const regular = await user("user");
    expect(await features(team.client)).toBe(true);
    expect(await features(regular.client)).toBe(false);
    state.enabled = false;
    expect(await features(team.client)).toBe(false);
  });

  it("returns 403 for non-team users and stores nothing", async () => {
    const { client, userId } = await user("user");
    const k = fakeKey();
    const get = await client.request("GET", PATH);
    expect(get.statusCode).toBe(403);
    expect(code(get.body).code).toBe("FORBIDDEN");
    const post = await client.request("POST", PATH, {
      body: { environment: "sandbox", keyId: k.keyId, secret: k.secret },
    });
    expect(post.statusCode).toBe(403);
    expect(
      (await client.request("DELETE", PATH, { body: { environment: "sandbox" } })).statusCode,
    ).toBe(403);
    expect(await rows(userId)).toEqual([]);
    await expectNoLeak(k.secret, [post.body]);
  });

  it("rejects a disabled Ondo account and deletes its secret immediately (DEC-427)", async () => {
    const { client, userId } = await user();
    const k = fakeKey();
    state.account = { ...ACCOUNT, disabledFunctionality: { disableAPIKeys: true } };
    const res = await client.request("POST", PATH, {
      body: { environment: "sandbox", keyId: k.keyId, secret: k.secret },
    });
    expect(res.statusCode).toBe(422);
    expect(code(res.body)).toMatchObject({
      code: "ONDO_KEY_SCOPE_INVALID",
      details: { reason: "account_disabled" },
    });
    expect(await rows(userId)).toEqual([
      expect.objectContaining({ status: "deleted", secret_ciphertext: null }),
    ]);
    expect([...held.values()]).not.toContain(k.secret);
    // Signer ký đúng `GET /v1/account` bằng chính key vừa dán (HMAC tính lại độc lập ở đây).
    const call = state.ondoCalls[0];
    expect(call?.["ONDO-KEY-ID"]).toBe(k.keyId);
    expect(call?.["ONDO-SIGN"]).toBe(
      createHmac("sha256", k.secret)
        .update(`${call?.["ONDO-TIMESTAMP"] ?? ""}GET/v1/account`)
        .digest("hex"),
    );
    await expectNoLeak(k.secret, [res.body]);
    // Account không mở: cũng từ chối.
    state.account = { ...ACCOUNT, accountState: "disabled" };
    const closed = await client.request("POST", PATH, {
      body: { environment: "sandbox", keyId: fakeKey().keyId, secret: fakeKey().secret },
    });
    expect(code(closed.body)).toMatchObject({ details: { reason: "account_disabled" } });
    // Bị từ chối trước khi lưu gì: team dán key khác ngay được.
    state.account = ACCOUNT;
    const k2 = fakeKey();
    const ok = await client.request("POST", PATH, {
      body: { environment: "sandbox", keyId: k2.keyId, secret: k2.secret },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("stores a key Ondo accepts and returns last4; scope and IP whitelist are not readable (DEC-427)", async () => {
    const { client, userId } = await user();
    const k = fakeKey();
    const res = await client.request("POST", PATH, {
      body: { environment: "sandbox", keyId: k.keyId, secret: k.secret },
    });
    expect(res.statusCode).toBe(200);
    expect(ondoKeyViewSchema.parse(res.json())).toMatchObject({
      environment: "sandbox",
      last4: k.tail,
      scopes: [],
      whitelistedIps: null,
    });
    expect(Object.keys(res.json<Record<string, unknown>>()).sort()).toEqual([
      "connectedAt",
      "environment",
      "last4",
      "scopes",
      "whitelistedIps",
    ]);
    expect(res.body).not.toContain(k.keyId);
    expect(await rows(userId)).toEqual([expect.objectContaining({ status: "active", scopes: [] })]);

    const k2 = fakeKey();
    const main = await client.request("POST", PATH, {
      body: { environment: "mainnet", keyId: k2.keyId, secret: k2.secret },
    });
    expect(main.statusCode).toBe(200);

    const state1 = ondoKeyStateSchema.parse((await client.request("GET", PATH)).json());
    expect(state1.keys.map((x) => [x.environment, x.last4])).toEqual([
      ["mainnet", k2.tail],
      ["sandbox", k.tail],
    ]);
    // Đã có key cho môi trường này: phải xoá trước.
    const again = await client.request("POST", PATH, {
      body: { environment: "sandbox", keyId: fakeKey().keyId, secret: fakeKey().secret },
    });
    expect(again.statusCode).toBe(409);
    await expectNoLeak(k.secret, [res.body]);
    await expectNoLeak(k2.secret, [main.body]);
  });

  it("rejects malformed bodies without echoing the secret", async () => {
    const { client } = await user();
    const k = fakeKey();
    for (const body of [
      { environment: "testnet", keyId: k.keyId, secret: k.secret },
      { environment: "sandbox", keyId: k.keyId },
      { environment: "sandbox", keyId: "nope", secret: k.secret },
      { environment: "sandbox", keyId: k.keyId, secret: k.secret, scopes: ["trade"] },
    ]) {
      const res = await client.request("POST", PATH, { body });
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain(k.secret);
    }
    expect(
      (
        await client.request("POST", PATH, {
          body: { environment: "sandbox", keyId: k.keyId, secret: k.secret },
          idempotencyKey: false,
        })
      ).statusCode,
    ).toBe(400);
  });

  it("deletes the key in signer and DB and leaves SoDEX bots untouched", async () => {
    const { client, userId } = await user();
    const acc = await env.pool.query<{ id: string }>(
      "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, $2, $3, 'mainnet', 'connected') returning id",
      [
        userId,
        `0x${randomUUID().replace(/-/g, "").padEnd(40, "0")}`,
        Math.floor(Math.random() * 1e9),
      ],
    );
    await env.pool.query(
      "insert into bots (id, user_id, sodex_account_id, strategy, market, engine, name, state) values (gen_random_uuid(), $1, $2, 'spot_grid', 'vBTC_vUSDC', 'spot', 'Grid', 'running')",
      [userId, acc.rows[0]?.id],
    );
    const k = fakeKey();
    expect(
      (
        await client.request("POST", PATH, {
          body: { environment: "sandbox", keyId: k.keyId, secret: k.secret },
        })
      ).statusCode,
    ).toBe(200);
    const before = await env.pool.query(
      "select id, state, reason_code, updated_at from bots order by id",
    );

    const del = await client.request("DELETE", PATH, { body: { environment: "sandbox" } });
    expect(del.statusCode).toBe(204);
    expect(await rows(userId)).toEqual([
      expect.objectContaining({ status: "deleted", secret_ciphertext: null }),
    ]);
    expect([...held.values()]).not.toContain(k.secret);
    expect(
      (await env.pool.query("select id, state, reason_code, updated_at from bots order by id"))
        .rows,
    ).toEqual(before.rows);
    const empty = ondoKeyStateSchema.parse((await client.request("GET", PATH)).json());
    expect(empty.keys).toEqual([]);
    // Không còn key: 404.
    expect(
      (await client.request("DELETE", PATH, { body: { environment: "sandbox" } })).statusCode,
    ).toBe(404);
    const audits = await env.pool.query<{ action: string }>(
      "select action from audit_log where user_id = $1 order by created_at",
      [userId],
    );
    expect(audits.rows.map((a) => a.action)).toEqual(
      expect.arrayContaining(["ondo.key_connected", "ondo.key_deleted"]),
    );
    await expectNoLeak(k.secret, [del.body]);
  });

  it("pauses the account's Ondo bots with API_KEY_DELETED when the key is deleted (#675)", async () => {
    const { client, userId } = await user();
    const k = fakeKey();
    expect(
      (
        await client.request("POST", PATH, {
          body: { environment: "sandbox", keyId: k.keyId, secret: k.secret },
        })
      ).statusCode,
    ).toBe(200);
    const [acc] = await rows(userId);
    const insertBot = async (state: string) =>
      (
        await env.pool.query<{ id: string }>(
          "insert into bots (id, user_id, venue, ondo_account_id, strategy, market, engine, name, state) values (gen_random_uuid(), $1, 'ondo', $2, 'futures_grid', 'NVDA-USD.P', 'perps', 'Ondo grid', $3) returning id",
          [userId, acc?.id, state],
        )
      ).rows[0]?.id ?? "";
    const running = await insertBot("running");
    const stopped = await insertBot("stopped");

    const del = await client.request("DELETE", PATH, { body: { environment: "sandbox" } });
    expect(del.statusCode).toBe(204);
    const after = await env.pool.query<{ id: string; state: string; reason_code: string | null }>(
      "select id, state, reason_code from bots where user_id = $1",
      [userId],
    );
    const byId = new Map(after.rows.map((b) => [b.id, b]));
    expect(byId.get(running)).toEqual(
      expect.objectContaining({ state: "paused", reason_code: "API_KEY_DELETED" }),
    );
    // Bot đã dừng không đổi.
    expect(byId.get(stopped)).toEqual(
      expect.objectContaining({ state: "stopped", reason_code: null }),
    );
    const events = await env.pool.query<{ topic: string; payload: { botId: string } }>(
      "select topic, payload from outbox where topic = $1",
      [`user.${acc?.id ?? ""}.bot`],
    );
    expect(events.rows.map((e) => e.payload.botId)).toEqual([running]);
  });
  it("pins a mainnet key to the user's only connected SoDEX account, and nothing else (DEC-439)", async () => {
    const sodexOf = async (userId: string, status = "connected", network = "mainnet") =>
      (
        await env.pool.query<{ id: string }>(
          "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, $2, $3, $4, $5) returning id",
          [
            userId,
            `0x${randomUUID().replace(/-/g, "").padEnd(40, "0")}`,
            Math.floor(Math.random() * 1e9),
            network,
            status,
          ],
        )
      ).rows[0]?.id ?? "";
    const pinOf = async (userId: string, environment: string) =>
      (
        await env.pool.query<{ pin: string | null }>(
          "select shard_sodex_account_id as pin from ondo_accounts where user_id = $1 and environment = $2 and status = 'active'",
          [userId, environment],
        )
      ).rows[0]?.pin;
    const paste = async (client: TestClient, environment: string) => {
      const k = fakeKey();
      const res = await client.request("POST", PATH, {
        body: { environment, keyId: k.keyId, secret: k.secret },
      });
      expect(res.statusCode).toBe(200);
    };

    const one = await user();
    const only = await sodexOf(one.userId);
    await sodexOf(one.userId, "disconnected");
    await paste(one.client, "mainnet");
    await paste(one.client, "sandbox");
    expect(await pinOf(one.userId, "mainnet")).toBe(only);
    expect(await pinOf(one.userId, "sandbox")).toBeNull();

    const two = await user();
    await sodexOf(two.userId);
    await sodexOf(two.userId);
    await paste(two.client, "mainnet");
    expect(await pinOf(two.userId, "mainnet")).toBeNull();

    const none = await user();
    await paste(none.client, "mainnet");
    expect(await pinOf(none.userId, "mainnet")).toBeNull();
  });

  it("pauses a two-exchange Hedge bot with API_KEY_DELETED when its Ondo key is deleted (DEC-439)", async () => {
    const { client, userId } = await user();
    const sodex =
      (
        await env.pool.query<{ id: string }>(
          "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, $2, $3, 'mainnet', 'connected') returning id",
          [
            userId,
            `0x${randomUUID().replace(/-/g, "").padEnd(40, "0")}`,
            Math.floor(Math.random() * 1e9),
          ],
        )
      ).rows[0]?.id ?? "";
    const k = fakeKey();
    expect(
      (
        await client.request("POST", PATH, {
          body: { environment: "mainnet", keyId: k.keyId, secret: k.secret },
        })
      ).statusCode,
    ).toBe(200);
    const [acc] = await rows(userId);
    const bot =
      (
        await env.pool.query<{ id: string }>(
          "insert into bots (id, user_id, venue, sodex_account_id, ondo_account_id, strategy, market, engine, name, state) values (gen_random_uuid(), $1, 'multi', $2, $3, 'hedge', 'ETH-USD', 'perps', 'Hedge two', 'running') returning id",
          [userId, sodex, acc?.id],
        )
      ).rows[0]?.id ?? "";

    expect(
      (await client.request("DELETE", PATH, { body: { environment: "mainnet" } })).statusCode,
    ).toBe(204);
    const after = await env.pool.query<{ state: string; reason_code: string | null }>(
      "select state, reason_code from bots where id = $1",
      [bot],
    );
    expect(after.rows[0]).toEqual({ state: "paused", reason_code: "API_KEY_DELETED" });
  });
});
