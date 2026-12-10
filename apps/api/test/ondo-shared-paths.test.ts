import { randomUUID } from "node:crypto";

import { meSchema } from "@drift/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #679 (DEC-424): fill Ondo hiện ở trang bot Ondo (đọc `venue_fills`), nhưng không bao giờ đổi số SoDEX: builder revenue,
// Platform Stats, số công khai.

let env: TestEnv;
const ADDRESS = "0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db";
const DAY = 86_400_000;

beforeAll(async () => {
  env = await startTestEnv();
});
afterAll(async () => {
  await env.close();
});

describe("Ondo bots on shared paths (#679)", () => {
  it("an Ondo fill shows on its bot page but changes no SoDEX total", async () => {
    const client = new TestClient(env.app);
    const me = meSchema.parse((await signIn(env, client, "ondo-shared@example.com")).json());
    await env.pool.query("update users set role = 'team' where id = $1", [me.id]);
    const now = env.clock.now.getTime();

    // Một bot SoDEX có fill (để các tổng khác 0).
    const { rows: acct } = await env.pool.query<{ id: string }>(
      "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, $2, $3, 'mainnet', 'connected') returning id",
      [me.id, ADDRESS, Math.floor(Math.random() * 1e9)],
    );
    const { rows: sb } = await env.pool.query<{ id: string }>(
      "insert into bots (id, user_id, sodex_account_id, strategy, market, engine, name, state, mode) values (gen_random_uuid(), $1, $2, 'volume_maker', 'BTC-USD', 'perps', 'S', 'running', 'live') returning id",
      [me.id, acct[0]?.id ?? ""],
    );
    const { rows: so } = await env.pool.query<{ id: string }>(
      "insert into orders (id, bot_id, sodex_account_id, cl_ord_id, market, engine, side, type, time_in_force, size, filled_size, status, tag, epoch) values (gen_random_uuid(), $1, $2, 'vm:s1', 'BTC-USD', 'perps', 'buy', 'limit', 'GTX', '1', '1', 'filled', 'vm:q', 1) returning id",
      [sb[0]?.id ?? "", acct[0]?.id ?? ""],
    );
    await env.pool.query(
      "insert into fills (id, order_id, sodex_trade_id, price, size, fee, builder_fee, is_maker, filled_at) values (gen_random_uuid(), $1, $2, '100', '1', '0.01', '0.003', true, $3)",
      [so[0]?.id ?? "", Math.floor(Math.random() * 1e12), new Date(now - DAY)],
    );

    const read = async () => ({
      admin: (await client.request("GET", "/api/v1/admin/stats?period=7")).json<unknown>(),
      pub: (await client.request("GET", "/api/v1/public/stats")).json<unknown>(),
    });
    const before = await read();

    // Bot Ondo của team: account, bot, lệnh, fill lớn. `builder_fee` đặt khác null có chủ đích để chứng minh các bộ cộng
    // SoDEX không đọc `ondo_fills` (thực tế Ondo không có builder fee, DEC-421).
    const { rows: oa } = await env.pool.query<{ id: string }>(
      `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, scopes, status)
       values (gen_random_uuid(), $1, 'sandbox', 'ondoKeyId_TESTONLY679', 'vault:v1:test', 'vault-transit:drift-ondo', 'ONLY', '{trade}', 'active')
       returning id`,
      [me.id],
    );
    const { rows: ob } = await env.pool.query<{ id: string }>(
      "insert into bots (id, user_id, venue, ondo_account_id, strategy, market, engine, name, state, mode) values (gen_random_uuid(), $1, 'ondo', $2, 'volume_maker', 'NVDA-USD.P', 'perps', 'O', 'running', 'live') returning id",
      [me.id, oa[0]?.id ?? ""],
    );
    const ondoBot = ob[0]?.id ?? "";
    const { rows: oo } = await env.pool.query<{ id: string }>(
      "insert into orders (id, bot_id, ondo_account_id, cl_ord_id, venue_order_id, market, engine, side, type, time_in_force, size, filled_size, status, tag, epoch) values (gen_random_uuid(), $1, $2, 'vm:o1', 'ab12', 'NVDA-USD.P', 'perps', 'sell', 'limit', 'GTX', '10', '10', 'filled', 'vm:q', 1) returning id",
      [ondoBot, oa[0]?.id ?? ""],
    );
    await env.pool.query(
      "insert into ondo_fills (id, order_id, venue_trade_id, price, size, fee, builder_fee, is_maker, filled_at) values (gen_random_uuid(), $1, 'f00d', '180', '10', '0.342', '5', true, $2)",
      [oo[0]?.id ?? "", new Date(now - DAY)],
    );

    // Trang bot Ondo: fill đọc qua `venue_fills`.
    const page = (await client.request("GET", `/api/v1/bots/${ondoBot}/fills`)).json<{
      total: number;
      items: { price: string; size: string; fee: string; liquidity: string | null }[];
    }>();
    expect(page.total).toBe(1);
    const item = page.items[0];
    expect(item?.liquidity).toBe("maker");
    expect([item?.price, item?.size, item?.fee].map(Number)).toEqual([180, 10, 0.342]);

    // Số SoDEX (Platform Stats, builder fee, số công khai) không đổi.
    expect(await read()).toEqual(before);

    // Đổi builder fee: chỉ bot SoDEX nhận dòng "Builder fee changed"; bot Ondo không có builder fee (DEC-421).
    const admin = new TestClient(env.app);
    const am = meSchema.parse((await signIn(env, admin, "ondo-shared-admin@example.com")).json());
    await env.pool.query("update users set role = 'team' where id = $1", [am.id]);
    const put = await admin.request("PUT", `/api/v1/admin/users/${me.id}/builder-fees`, {
      body: { strategy: "volume_maker", rate: 10 },
    });
    expect(put.statusCode).toBe(200);
    const { rows: ev } = await env.pool.query<{ bot_id: string }>(
      "select bot_id from bot_events where decision = 'Builder fee changed' and bot_id = any($1::uuid[])",
      [[sb[0]?.id ?? "", ondoBot]],
    );
    expect(ev.map((e) => e.bot_id)).toEqual([sb[0]?.id]);
  });

  it("Emergency halt also stops the user's own Ondo bots, same reason code (DEC-424)", async () => {
    const ondoBotOf = async (userId: string, key: string) => {
      const { rows: oa } = await env.pool.query<{ id: string }>(
        `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, scopes, status)
         values (gen_random_uuid(), $1, 'sandbox', $2, 'vault:v1:test', 'vault-transit:drift-ondo', 'ONLY', '{trade}', 'active')
         returning id`,
        [userId, key],
      );
      const { rows } = await env.pool.query<{ id: string }>(
        "insert into bots (id, user_id, venue, ondo_account_id, strategy, market, engine, name, state, mode) values (gen_random_uuid(), $1, 'ondo', $2, 'volume_farm', 'NVDA-USD.P', 'perps', 'O', 'running', 'live') returning id",
        [userId, oa[0]?.id ?? ""],
      );
      return { botId: rows[0]?.id ?? "", accountId: oa[0]?.id ?? "" };
    };
    const client = new TestClient(env.app);
    const me = meSchema.parse((await signIn(env, client, "ondo-halt@example.com")).json());
    await env.pool.query("update users set role = 'team' where id = $1", [me.id]);
    const { rows: acct } = await env.pool.query<{ id: string }>(
      "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, $2, $3, 'mainnet', 'connected') returning id",
      [me.id, ADDRESS, Math.floor(Math.random() * 1e9)],
    );
    const { rows: sb } = await env.pool.query<{ id: string }>(
      "insert into bots (id, user_id, sodex_account_id, strategy, market, engine, name, state, mode) values (gen_random_uuid(), $1, $2, 'volume_maker', 'BTC-USD', 'perps', 'S', 'running', 'live') returning id",
      [me.id, acct[0]?.id ?? ""],
    );
    const mine = await ondoBotOf(me.id, "ondoKeyId_TESTONLYhalt1");
    const other = meSchema.parse(
      (await signIn(env, new TestClient(env.app), "ondo-halt-other@example.com")).json(),
    );
    const theirs = await ondoBotOf(other.id, "ondoKeyId_TESTONLYhalt2");

    const res = await client.request("POST", "/api/v1/risk/halt", {
      body: {},
      idempotencyKey: randomUUID(),
    });
    expect(res.json()).toEqual({ stopping: 2 });
    const state = async (id: string) =>
      (
        await env.pool.query<{ state: string; reason_code: string | null }>(
          "select state, reason_code from bots where id = $1",
          [id],
        )
      ).rows[0];
    for (const id of [sb[0]?.id ?? "", mine.botId])
      expect(await state(id)).toEqual({ state: "stopping", reason_code: "EMERGENCY_HALT" });
    expect(await state(theirs.botId)).toEqual({ state: "running", reason_code: null });
    const { rows: ob } = await env.pool.query<{ topic: string }>(
      "select topic from outbox where payload->>'botId' = $1",
      [mine.botId],
    );
    expect(ob.map((r) => r.topic)).toEqual([`user.${mine.accountId}.bot`]);
  });
  it("Emergency halt stops a two-exchange Hedge bot pinned to an older SoDEX account (DEC-439)", async () => {
    const client = new TestClient(env.app);
    const me = meSchema.parse((await signIn(env, client, "hedge-multi-halt@example.com")).json());
    await env.pool.query("update users set role = 'team' where id = $1", [me.id]);
    const sodex = async (createdAt: string) =>
      (
        await env.pool.query<{ id: string }>(
          "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status, created_at) values (gen_random_uuid(), $1, $2, $3, 'mainnet', 'connected', $4) returning id",
          [me.id, ADDRESS, Math.floor(Math.random() * 1e9), createdAt],
        )
      ).rows[0]?.id ?? "";
    const older = await sodex("2026-01-01T00:00:00Z");
    await sodex("2026-06-01T00:00:00Z");
    const { rows: oa } = await env.pool.query<{ id: string }>(
      `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, scopes, status, shard_sodex_account_id)
       values (gen_random_uuid(), $1, 'mainnet', 'ondoKeyId_TESTONLYmulti1', 'vault:v1:test', 'vault-transit:drift-ondo', 'ONLY', '{}', 'active', $2)
       returning id`,
      [me.id, older],
    );
    const { rows: hb } = await env.pool.query<{ id: string }>(
      "insert into bots (id, user_id, venue, sodex_account_id, ondo_account_id, strategy, market, engine, name, state, mode) values (gen_random_uuid(), $1, 'multi', $2, $3, 'hedge', 'ETH-USD', 'perps', 'Hedge two', 'running', 'live') returning id",
      [me.id, older, oa[0]?.id ?? ""],
    );
    const res = await client.request("POST", "/api/v1/risk/halt", {
      body: {},
      idempotencyKey: randomUUID(),
    });
    expect(res.json()).toEqual({ stopping: 1 });
    const { rows } = await env.pool.query<{ state: string; reason_code: string | null }>(
      "select state, reason_code from bots where id = $1",
      [hb[0]?.id ?? ""],
    );
    expect(rows[0]).toEqual({ state: "stopping", reason_code: "EMERGENCY_HALT" });
  });
});
