import { readdirSync, readFileSync } from "node:fs";
import { Writable } from "node:stream";

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { buildSignerApp } from "../src/app";
import { KeyUnusableError, type VaultTransit } from "../src/vault";

// #674 (DEC-421): endpoint Ondo của signer với Postgres thật (schema từ migration) và Vault giả. Vector HMAC tính độc lập
// bằng openssl (xem ondo-sign.test.ts):
//   printf '%s' '<payload>' | openssl dgst -sha256 -hmac 'ondoApiSecret_testVectorSecret0001' -hex
// Secret là chuỗi giả, không phải key thật. Kiểm CN (mTLS) ở mtls.test.ts.

const MIGRATIONS = new URL("../../../packages/db/src/migrations/", import.meta.url);
const SECRET = "ondoApiSecret_testVectorSecret0001";
const KEY_ID = "ondoKeyId_testVectorKey4f2a";
const TS = "1765180800000";
const NOW = Number(TS) + 1_000;

let pgContainer: StartedPostgreSqlContainer;
let pool: pg.Pool;

/** Vault giả: "mã hoá" bằng base64, ghi lại plaintext đã thấy để kiểm không lộ ra ngoài. */
function fakeVault(opts: { failDecrypt?: "unusable" | "down" } = {}): VaultTransit {
  return {
    keyRef: "vault-transit:drift-ondo",
    encrypt: (b) => Promise.resolve(`vault:v1:${b.toString("base64")}`),
    decrypt: (c) => {
      if (opts.failDecrypt === "unusable") return Promise.reject(new KeyUnusableError());
      if (opts.failDecrypt === "down") return Promise.reject(new Error("vault down"));
      return Promise.resolve(Buffer.from(c.replace(/^vault:v1:/, ""), "base64"));
    },
  };
}

beforeAll(async () => {
  pgContainer = await new PostgreSqlContainer("timescale/timescaledb:2.16.1-pg16").start();
  pool = new pg.Pool({ connectionString: pgContainer.getConnectionUri() });
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    for (const statement of readFileSync(new URL(file, MIGRATIONS), "utf8").split(
      "--> statement-breakpoint",
    )) {
      await pool.query(statement);
    }
  }
  await pool.query(
    "insert into shard_epochs (shard, epoch, owner, acquired_at) values (3, 5, 'w', now()) on conflict (shard) do update set epoch = 5",
  );
});

afterAll(async () => {
  await pool.end();
  await pgContainer.stop();
});

function build(vault: VaultTransit | null = fakeVault()) {
  const logs: string[] = [];
  const app = buildSignerApp({
    pool,
    vault: {} as VaultTransit,
    ...(vault === null ? {} : { ondoVault: vault }),
    now: () => NOW,
    logLevel: "trace",
    logStream: new Writable({
      write(chunk: Buffer, _enc, done) {
        logs.push(chunk.toString());
        done();
      },
    }),
  });
  return { app, logs };
}

async function seedUser(): Promise<string> {
  const userId = uuidv7();
  await pool.query("insert into users (id, email) values ($1, $2)", [
    userId,
    `${userId}@example.com`,
  ]);
  return userId;
}

const storedSchema = z.object({ id: z.uuid(), last4: z.string() }).strict();
const signatureSchema = z.object({ signature: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

async function store(
  app: ReturnType<typeof build>["app"],
  userId: string,
  environment = "sandbox",
) {
  const res = await app.inject({
    method: "POST",
    url: "/v1/ondo/keys",
    payload: { userId, environment, keyId: KEY_ID, secret: SECRET },
  });
  return res;
}

describe("signer Ondo keys", () => {
  it("stores the secret only as a Vault ciphertext and never echoes or logs it", async () => {
    const { app, logs } = build();
    const userId = await seedUser();
    const res = await store(app, userId);
    expect(res.statusCode).toBe(201);
    const body = storedSchema.parse(res.json());
    expect(body.last4).toBe("4f2a");
    expect(res.body).not.toContain(SECRET);
    const { rows } = await pool.query<{
      secret_ciphertext: string;
      status: string;
      kms_key_ref: string;
      key_id: string;
    }>("select secret_ciphertext, status, kms_key_ref, key_id from ondo_accounts where id = $1", [
      body.id,
    ]);
    expect(rows[0]).toMatchObject({
      status: "pending",
      kms_key_ref: "vault-transit:drift-ondo",
      key_id: KEY_ID,
    });
    expect(rows[0]?.secret_ciphertext).toMatch(/^vault:v1:/);
    expect(rows[0]?.secret_ciphertext).not.toContain(SECRET);
    expect(logs.join("")).not.toContain(SECRET);
    expect(logs.join("")).not.toContain(KEY_ID);
    // Một key `pending` / `active` mỗi user × môi trường.
    expect((await store(app, userId)).statusCode).toBe(409);
    expect((await store(app, userId, "mainnet")).statusCode).toBe(201);
    await app.close();
  });

  it("rejects malformed store bodies", async () => {
    const { app } = build();
    const userId = await seedUser();
    for (const payload of [
      { userId, environment: "sandbox", keyId: KEY_ID },
      { userId, environment: "testnet", keyId: KEY_ID, secret: SECRET },
      { userId, environment: "sandbox", keyId: "abc", secret: SECRET },
      { userId, environment: "sandbox", keyId: KEY_ID, secret: SECRET, scopes: ["trade"] },
    ]) {
      const res = await app.inject({ method: "POST", url: "/v1/ondo/keys", payload });
      expect(res.statusCode).toBe(400);
    }
    await app.close();
  });

  it("returns 503 when the Ondo transit key is not configured", async () => {
    const { app } = build(null);
    const res = await store(app, await seedUser());
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "ondo_disabled" });
    await app.close();
  });

  it("signs only GET /v1/api_keys for a pending key (known vector)", async () => {
    const { app, logs } = build();
    const { id } = storedSchema.parse((await store(app, await seedUser())).json());
    const res = await app.inject({
      method: "POST",
      url: `/v1/ondo/keys/${id}/verify-sign`,
      payload: { timestamp: TS },
    });
    expect(res.statusCode).toBe(200);
    expect(signatureSchema.parse(res.json()).signature).toBe(
      "679974770995b0a37e9e08c66255de1387835af53e0be25f1e54a956999fbbd8",
    );
    expect(logs.join("")).not.toContain(
      "679974770995b0a37e9e08c66255de1387835af53e0be25f1e54a956999fbbd8",
    );
    // Không nhận method / path / body: chỉ timestamp.
    for (const payload of [
      { timestamp: TS, method: "POST" },
      { timestamp: TS, path: "/v1/perps/orders" },
      { payload: `${TS}GET/v1/api_keys` },
    ]) {
      const bad = await app.inject({
        method: "POST",
        url: `/v1/ondo/keys/${id}/verify-sign`,
        payload,
      });
      expect(bad.statusCode).toBe(400);
    }
    const stale = await app.inject({
      method: "POST",
      url: `/v1/ondo/keys/${id}/verify-sign`,
      payload: { timestamp: String(NOW - 120_000) },
    });
    expect(stale.statusCode).toBe(400);
    // Key `active` thì api không ký được nữa.
    await pool.query("update ondo_accounts set status = 'active' where id = $1", [id]);
    const active = await app.inject({
      method: "POST",
      url: `/v1/ondo/keys/${id}/verify-sign`,
      payload: { timestamp: TS },
    });
    expect(active.statusCode).toBe(404);
    await app.close();
  });

  it("signs REST and WS login for an active key with the current epoch only", async () => {
    const { app } = build();
    const { id } = storedSchema.parse((await store(app, await seedUser())).json());
    const fence = { ondoAccountId: id, shard: 3, epoch: 5 };
    const rest = {
      ...fence,
      timestamp: TS,
      method: "POST",
      path: "/v1/perps/orders",
      body: '{"market":"NVDA-USD.P","side":"buy"}',
    };
    // Còn `pending`: engine chưa ký được.
    expect(
      (await app.inject({ method: "POST", url: "/v1/ondo/sign/rest", payload: rest })).statusCode,
    ).toBe(404);
    await pool.query("update ondo_accounts set status = 'active' where id = $1", [id]);

    const ok = await app.inject({ method: "POST", url: "/v1/ondo/sign/rest", payload: rest });
    expect(ok.statusCode).toBe(200);
    expect(signatureSchema.parse(ok.json()).signature).toBe(
      "4fb7c75fc13cb5a085ec4f9b1ad812b33f8c8f43bd74294b877d784f9b0bcf7e",
    );
    const del = await app.inject({
      method: "POST",
      url: "/v1/ondo/sign/rest",
      payload: {
        ...fence,
        timestamp: TS,
        method: "DELETE",
        path: "/v1/perps/orders?clientOrderIds=a%2Cb",
        body: "",
      },
    });
    expect(signatureSchema.parse(del.json()).signature).toBe(
      "e012b2c1ff3a9d5b2e2d168ae3b97e0b729ef4fd6f1d1542313625d599538686",
    );
    const ws = await app.inject({
      method: "POST",
      url: "/v1/ondo/sign/ws-login",
      payload: { ...fence, time: TS },
    });
    expect(signatureSchema.parse(ws.json()).signature).toBe(
      "512cdfe8296608402e2fcd002505750ea87b0cbdc6447efb126e3afff06b51e8",
    );

    const stale = await app.inject({
      method: "POST",
      url: "/v1/ondo/sign/rest",
      payload: { ...rest, epoch: 4 },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: "stale_epoch" });
    const staleWs = await app.inject({
      method: "POST",
      url: "/v1/ondo/sign/ws-login",
      payload: { ...fence, epoch: 4, time: TS },
    });
    expect(staleWs.statusCode).toBe(409);
    await app.close();
  });

  it("refuses arbitrary payloads on the engine sign path", async () => {
    const { app } = build();
    const { id } = storedSchema.parse((await store(app, await seedUser())).json());
    await pool.query("update ondo_accounts set status = 'active' where id = $1", [id]);
    const fence = { ondoAccountId: id, shard: 3, epoch: 5 };
    const base = { ...fence, timestamp: TS, method: "GET", path: "/v1/account", body: "" };
    for (const payload of [
      { ...fence, payload: `${TS}GET/v1/account` },
      { ...base, payload: "x" },
      { ...base, path: "/v1/account\nPOST" },
      { ...base, path: "https://api.ondoperps.xyz/v1/account" },
      { ...base, method: "get" },
      { ...base, body: "not json" },
      { ...base, timestamp: String(NOW + 120_000) },
    ]) {
      const res = await app.inject({ method: "POST", url: "/v1/ondo/sign/rest", payload });
      expect(res.statusCode).toBe(400);
    }
    const ws = await app.inject({
      method: "POST",
      url: "/v1/ondo/sign/ws-login",
      payload: { ...fence, time: TS, suffix: "x" },
    });
    expect(ws.statusCode).toBe(400);
    await app.close();
  });

  it("reports an undecryptable secret as unusable and Vault errors as 503", async () => {
    const userId = await seedUser();
    const { app: storing } = build();
    const { id } = storedSchema.parse((await store(storing, userId)).json());
    await storing.close();
    await pool.query("update ondo_accounts set status = 'active' where id = $1", [id]);
    const payload = { ondoAccountId: id, shard: 3, epoch: 5, time: TS };
    const { app: unusable } = build(fakeVault({ failDecrypt: "unusable" }));
    const a = await unusable.inject({ method: "POST", url: "/v1/ondo/sign/ws-login", payload });
    expect(a.statusCode).toBe(422);
    await unusable.close();
    const { app: down } = build(fakeVault({ failDecrypt: "down" }));
    const b = await down.inject({ method: "POST", url: "/v1/ondo/sign/ws-login", payload });
    expect(b.statusCode).toBe(503);
    await down.close();
  });

  it("deletes the ciphertext and never signs with a deleted key", async () => {
    const { app } = build();
    const userId = await seedUser();
    const { id } = storedSchema.parse((await store(app, userId)).json());
    await pool.query("update ondo_accounts set status = 'active' where id = $1", [id]);
    const res = await app.inject({ method: "POST", url: `/v1/ondo/keys/${id}/delete` });
    expect(res.statusCode).toBe(204);
    const { rows } = await pool.query<{ secret_ciphertext: string | null; status: string }>(
      "select secret_ciphertext, status from ondo_accounts where id = $1",
      [id],
    );
    expect(rows[0]).toEqual({ secret_ciphertext: null, status: "deleted" });
    const sign = await app.inject({
      method: "POST",
      url: "/v1/ondo/sign/ws-login",
      payload: { ondoAccountId: id, shard: 3, epoch: 5, time: TS },
    });
    expect(sign.statusCode).toBe(404);
    // Gọi lại vẫn 204; id lạ 404. Sau khi xoá, lưu key mới cho cùng môi trường được.
    expect(
      (await app.inject({ method: "POST", url: `/v1/ondo/keys/${id}/delete` })).statusCode,
    ).toBe(204);
    expect(
      (await app.inject({ method: "POST", url: `/v1/ondo/keys/${uuidv7()}/delete` })).statusCode,
    ).toBe(404);
    expect((await store(app, userId)).statusCode).toBe(201);
    await app.close();
  });
});
