import { botSummarySchema, errorResponseSchema, meSchema, startChecksSchema } from "@drift/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #712: bot Hedge one_exchange chỉ cho team và chỉ khi `HEDGE_ENABLED` bật (mặc định tắt). Tắt cờ hoặc không phải team →
// 404 "Strategy not available." (không lộ chiến lược); two_exchanges / Ondo chưa có → VALIDATION_FAILED; sửa không đổi được market.

const flag = { enabled: false };
let env: TestEnv;
const ADDRESS = "0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db";
const errOf = (r: { body: string }) => errorResponseSchema.parse(JSON.parse(r.body)).error;
const hedge = (over: Record<string, unknown> = {}) => ({
  mode: "one_exchange",
  venue: "sodex",
  marketA: "BTC-USD",
  marketB: "HGE-USD",
  sides: "funding",
  sizeUsdc: "400",
  sliceUsdc: "200",
  leverage: 3,
  maxLossUsdc: "50",
  ...over,
});
const body = (over: Record<string, unknown> = {}) => ({
  strategy: "hedge",
  name: "Hedge",
  paramSource: "manual",
  config: hedge(over),
});

beforeAll(async () => {
  env = await startTestEnv({ hedge: flag });
  env.sodex.addPerpSymbol("HGE-USD", { maxLeverage: 10 });
});
afterAll(async () => {
  await env.close();
});

async function user(email: string, team: boolean) {
  const client = new TestClient(env.app);
  const me = meSchema.parse((await signIn(env, client, email)).json());
  const accountID = Math.floor(Math.random() * 1e9);
  env.sodex.addUser(ADDRESS, accountID);
  const { rows } = await env.pool.query<{ id: string }>(
    "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, $2, $3, 'mainnet', 'connected') returning id",
    [me.id, ADDRESS, accountID],
  );
  await env.pool.query(
    "insert into api_keys (id, sodex_account_id, name, public_key, ciphertext, kms_key_ref, last4, permissions_mask, expires_at, status) values (gen_random_uuid(), $1, 'DRIFT', $2, 'x', 'x', '5508', 14, now() + interval '100 days', 'active')",
    [rows[0]?.id, ADDRESS],
  );
  if (team) await env.pool.query("update users set role = 'team' where id = $1", [me.id]);
  return client;
}

describe("hedge bots API (#712)", () => {
  it("hides Hedge while HEDGE_ENABLED is off, even for the team, and writes nothing", async () => {
    flag.enabled = false;
    const team = await user("hedge-off@example.com", true);
    const res = await team.request("POST", "/api/v1/bots", { body: body() });
    expect(res.statusCode).toBe(404);
    expect(errOf(res).message).toBe("Strategy not available.");
    const checks = await team.request("POST", "/api/v1/bots/checks", {
      body: { strategy: "hedge", config: hedge() },
    });
    expect(checks.statusCode).toBe(404);
    expect(
      (await team.request("GET", "/api/v1/features")).json<{ hedgeTeam: boolean }>().hedgeTeam,
    ).toBe(false);
    const { rows } = await env.pool.query<{ n: string }>(
      "select count(*) as n from bots where strategy = 'hedge'",
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });

  it("hides Hedge from non-team users when the flag is on", async () => {
    flag.enabled = true;
    const plain = await user("hedge-plain@example.com", false);
    const res = await plain.request("POST", "/api/v1/bots", { body: body() });
    expect(res.statusCode).toBe(404);
    expect(errOf(res).message).toBe("Strategy not available.");
  });

  it("lets the team create a one_exchange Hedge bot on two SoDEX perps markets", async () => {
    flag.enabled = true;
    const team = await user("hedge-team@example.com", true);
    expect(
      (await team.request("GET", "/api/v1/features")).json<{ hedgeTeam: boolean }>().hedgeTeam,
    ).toBe(true);
    const res = await team.request("POST", "/api/v1/bots", { body: body() });
    expect(res.statusCode).toBe(201);
    const bot = botSummarySchema.parse(res.json());
    expect(bot.strategy).toBe("hedge");
    expect(bot.market).toBe("BTC-USD");
  });

  it("refuses two_exchanges, an Ondo config on a SoDEX bot, and the same market on both legs", async () => {
    flag.enabled = true;
    const team = await user("hedge-phase@example.com", true);
    const two = await team.request("POST", "/api/v1/bots", {
      // Schema nhận two_exchanges từ H6c (#728); API vẫn chặn ở `assertHedgePhase` tới H6d (#729).
      body: body({ mode: "two_exchanges", marketB: undefined, marketOndo: "BTC-USD.P" }),
    });
    expect(errOf(two)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { mode: ["Two exchanges is not available yet."] } },
    });
    const ondo = await team.request("POST", "/api/v1/bots", { body: body({ venue: "ondo" }) });
    expect(errOf(ondo)).toMatchObject({
      code: "VALIDATION_FAILED",
      // Bot SoDEX (không có `venue: "ondo"` ở body): config Ondo bị từ chối; Hedge trên Ondo đi đường key Ondo (#715).
      details: { fieldErrors: { venue: ["Pick SoDEX."] } },
    });
    const same = await team.request("POST", "/api/v1/bots", {
      body: body({ marketB: "BTC-USD" }),
    });
    expect(errOf(same)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { marketB: ["Pick two different markets."] } },
    });
  });

  it("checks leverage on both legs: above the second market's maximum is refused", async () => {
    flag.enabled = true;
    const team = await user("hedge-lev@example.com", true);
    // BTC-USD tối đa 20×, HGE-USD tối đa 10×: 15× vượt leg B.
    const res = await team.request("POST", "/api/v1/bots", { body: body({ leverage: 15 }) });
    expect(errOf(res).code).toBe("VALIDATION_FAILED");
  });

  it("runs Start checks for a Hedge config (dry run)", async () => {
    flag.enabled = true;
    const team = await user("hedge-checks@example.com", true);
    const res = await team.request("POST", "/api/v1/bots/checks", {
      body: { strategy: "hedge", config: hedge() },
    });
    expect(res.statusCode).toBe(200);
    const checks = startChecksSchema.parse(res.json()).checks;
    expect(checks.length).toBeGreaterThan(0);
  });

  it("refuses a Hedge whose market another live bot of the account trades, and the reverse (S3)", async () => {
    flag.enabled = true;
    const team = await user("hedge-shared@example.com", true);
    const hedgeBot = botSummarySchema.parse(
      (await team.request("POST", "/api/v1/bots", { body: body() })).json(),
    );
    await env.pool.query("update bots set state = 'running' where id = $1", [hedgeBot.id]);
    // Bot khác trên leg B của Hedge đang chạy.
    const grid = await team.request("POST", "/api/v1/bots", {
      body: {
        strategy: "futures_grid",
        name: "Grid",
        paramSource: "manual",
        config: {
          market: "HGE-USD",
          leverage: 2,
          marginMode: "cross",
          direction: "short",
          lowerPrice: "90",
          upperPrice: "110",
          gridLevels: 4,
          spacing: "arithmetic",
          margin: "20",
          stopBelow: "80",
          stopAbove: "120",
          maxLoss: "2",
          onStop: "close_at_market",
        },
      },
    });
    expect(grid.statusCode).toBe(409);
    expect(errOf(grid).message).toBe(
      "Hedge already trades HGE-USD. Hedge bots need both markets to themselves.",
    );
    // Hedge thứ hai trên cùng market.
    const second = await team.request("POST", "/api/v1/bots", { body: body() });
    expect(second.statusCode).toBe(409);
    await env.pool.query("update bots set state = 'stopped' where id = $1", [hedgeBot.id]);
    expect((await team.request("POST", "/api/v1/bots", { body: body() })).statusCode).toBe(201);
  });

  it("keeps mode, venue and both markets locked on edit", async () => {
    flag.enabled = true;
    const team = await user("hedge-edit@example.com", true);
    const created = botSummarySchema.parse(
      (await team.request("POST", "/api/v1/bots", { body: body() })).json(),
    );
    const ok = await team.request("POST", `/api/v1/bots/${created.id}/versions`, {
      body: { paramSource: "manual", config: hedge({ slPct: "4" }) },
    });
    expect(ok.statusCode).toBe(202);
    const locked = await team.request("POST", `/api/v1/bots/${created.id}/versions`, {
      body: { paramSource: "manual", config: hedge({ marketB: "BTC-USD", marketA: "HGE-USD" }) },
    });
    expect(errOf(locked)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { marketA: ["locked"], marketB: ["locked"] } },
    });
    // Tắt cờ: không sửa được nữa (không lộ chiến lược).
    flag.enabled = false;
    const off = await team.request("POST", `/api/v1/bots/${created.id}/versions`, {
      body: { paramSource: "manual", config: hedge({ slPct: "5" }) },
    });
    expect(off.statusCode).toBe(404);
  });
});
