import { randomUUID } from "node:crypto";

import { errorResponseSchema, startChecksSchema, type MdInstrumentValue } from "@drift/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { assertNoWeeklyCap } from "../src/modules/bots/ondo";
import { botMarks } from "../src/modules/bots/service";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #677 (DEC-421 mục 4, DEC-423): tạo / sửa / Start / Resume bot Ondo Perps của role team. Dữ liệu market Ondo giả
// (`md:instr|last:ondo`), dòng `ondo_accounts` chèn thẳng (key giả, không phải key thật). Không gọi Ondo hay SoDEX thật.

const NVDA = "NVDA-USD.P";
const state = {
  enabled: true,
  instruments: new Map<string, MdInstrumentValue>(),
  prices: new Map<string, { price: string; at: number }>(),
};

let env: TestEnv;

beforeAll(async () => {
  env = await startTestEnv({
    ondo: {
      enabled: () => state.enabled,
      signer: {
        store: () => Promise.reject(new Error("not used")),
        signVerify: () => Promise.reject(new Error("not used")),
        remove: () => Promise.reject(new Error("not used")),
      },
      reader: () => ({ getAccount: () => Promise.reject(new Error("not used")) }),
      market: {
        instrument: (m) => Promise.resolve(state.instruments.get(m) ?? null),
        lastPrice: (m) => Promise.resolve(state.prices.get(m) ?? null),
      },
    },
  });
});
afterAll(async () => {
  await env.close();
});
beforeEach(() => {
  state.enabled = true;
  state.instruments = new Map([
    [
      NVDA,
      {
        market: NVDA,
        tickSize: "0.01",
        sizeStep: "0.01",
        minSize: null,
        maxLeverage: "10",
        disabled: false,
        at: env.clock.now.getTime(),
      },
    ],
  ]);
  state.prices = new Map([[NVDA, { price: "180", at: env.clock.now.getTime() }]]);
});

const errorOf = (body: string) => errorResponseSchema.parse(JSON.parse(body)).error;

const vmConfig = {
  market: NVDA,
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
};
const farmConfig = {
  market: NVDA,
  leverage: 5,
  marginMode: "cross",
  orderSizeMinUsd: "100",
  orderSizeMaxUsd: "200",
  minHoldSecs: 120,
  maxHoldSecs: 180,
  tpUsd: "0.5",
  slPct: "5",
  earlyProfitUsd: "0.15",
  maxLoss: "20",
  weeklyCostCap: "25",
};

async function user(opts: { role?: "team" | "user"; ondoKey?: boolean } = {}) {
  const client = new TestClient(env.app);
  const email = `ondo-bot-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  const r = await env.pool.query<{ id: string }>("select id from users where email = $1", [email]);
  const userId = r.rows[0]?.id ?? "";
  if ((opts.role ?? "team") === "team")
    await env.pool.query("update users set role = 'team' where id = $1", [userId]);
  let ondoAccountId: string | null = null;
  if (opts.ondoKey !== false) {
    const a = await env.pool.query<{ id: string }>(
      `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, scopes, status)
       values ($3, $1, 'mainnet', $2, 'vault:v1:test', 'vault-transit:drift-ondo', 'ab12', '{trade}', 'active') returning id`,
      [userId, `ondoKeyId_test${randomUUID().slice(0, 8)}`, randomUUID()],
    );
    ondoAccountId = a.rows[0]?.id ?? null;
  }
  return { client, userId, ondoAccountId };
}

function create(client: TestClient, body: Record<string, unknown>) {
  return client.request("POST", "/api/v1/bots", {
    body: { name: "Ondo", paramSource: "manual", venue: "ondo", ...body },
  });
}

async function botRow(id: string) {
  const r = await env.pool.query<{
    venue: string;
    sodex_account_id: string | null;
    ondo_account_id: string | null;
    state: string;
    mode: string;
  }>("select venue, sodex_account_id, ondo_account_id, state, mode from bots where id = $1", [id]);
  return r.rows[0];
}

async function start(client: TestClient, id: string) {
  return client.request("POST", `/api/v1/bots/${id}/actions/start`, {
    body: { acknowledged: true },
  });
}

/** Giả lập engine: bot đang chạy thành `running`, rồi pause với lý do. */
async function setState(id: string, s: string, reason: string | null = null) {
  await env.pool.query("update bots set state = $2, reason_code = $3 where id = $1", [
    id,
    s,
    reason,
  ]);
}

describe("Ondo bots (#677)", () => {
  it("creates a team Market Making bot on Ondo with the Ondo account and no SoDEX account", async () => {
    const { client, ondoAccountId } = await user();
    const res = await create(client, { strategy: "volume_maker", config: vmConfig });
    expect(res.statusCode).toBe(201);
    const id = res.json<{ id: string }>().id;
    expect(await botRow(id)).toEqual({
      venue: "ondo",
      sodex_account_id: null,
      ondo_account_id: ondoAccountId,
      state: "draft",
      mode: "live",
    });
  });

  it("is not available to non-team users or when ONDO_ENABLED is off", async () => {
    const plain = await user({ role: "user" });
    expect(
      errorOf((await create(plain.client, { strategy: "volume_maker", config: vmConfig })).body)
        .code,
    ).toBe("NOT_FOUND");
    const team = await user();
    state.enabled = false;
    expect(
      errorOf((await create(team.client, { strategy: "volume_maker", config: vmConfig })).body)
        .code,
    ).toBe("NOT_FOUND");
  });

  it("needs an active Ondo key", async () => {
    const { client } = await user({ ondoKey: false });
    expect(
      errorOf((await create(client, { strategy: "volume_maker", config: vmConfig })).body).code,
    ).toBe("ONDO_NOT_CONNECTED");
  });

  it("runs only Market Making and Volume Builder, on a listed market, under its max leverage", async () => {
    const { client } = await user();
    const grid = await create(client, {
      strategy: "spot_grid",
      config: { market: NVDA, lower: "100", upper: "200", grids: 10, investment: "500" },
    });
    expect(errorOf(grid.body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { venue: [expect.any(String)] } },
    });
    expect(
      errorOf(
        (
          await create(client, {
            strategy: "volume_maker",
            config: { ...vmConfig, market: "TSLA-USD.P" },
          })
        ).body,
      ),
    ).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { market: ["Market not found on Ondo Perps."] } },
    });
    const lev = await create(client, {
      strategy: "volume_maker",
      config: { ...vmConfig, leverage: 20 },
    });
    expect(errorOf(lev.body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { leverage: [expect.any(String)] } },
    });
  });

  it("accepts Volume Builder on Ondo with or without a weekly cost cap and rejects it on SoDEX (DEC-426)", async () => {
    const { client } = await user();
    const noCap: Partial<typeof farmConfig> = { ...farmConfig };
    delete noCap.weeklyCostCap;
    expect((await create(client, { strategy: "volume_farm", config: noCap })).statusCode).toBe(201);
    expect((await create(client, { strategy: "volume_farm", config: farmConfig })).statusCode).toBe(
      201,
    );
    // Bot SoDEX không nhận trần tuần (chưa kết nối SoDEX thì báo thiếu account trước; kiểm hàm riêng ở dưới).
    const sodex = await client.request("POST", "/api/v1/bots", {
      body: {
        strategy: "volume_farm",
        name: "VB",
        paramSource: "manual",
        config: { ...farmConfig, market: "BTC-USD" },
      },
    });
    expect(errorOf(sodex.body).code).toBe("NOT_FOUND");
  });

  it("allows one running team bot per Ondo market, checked at create, start and resume", async () => {
    const a = await user();
    const b = await user();
    const market = "AAPL-USD.P";
    state.instruments.set(market, {
      market,
      tickSize: "0.01",
      sizeStep: "0.01",
      minSize: null,
      maxLeverage: "10",
      disabled: false,
      at: env.clock.now.getTime(),
    });
    state.prices.set(market, { price: "230", at: env.clock.now.getTime() });
    const cfg = { ...vmConfig, market };
    const first = (await create(a.client, { strategy: "volume_maker", config: cfg })).json<{
      id: string;
    }>().id;
    // Hai draft cùng market được: chưa chạy thì chưa giữ market.
    const second = (await create(b.client, { strategy: "volume_maker", config: cfg })).json<{
      id: string;
    }>().id;

    const checks = startChecksSchema.parse(
      (await a.client.request("GET", `/api/v1/bots/${first}/checks`)).json(),
    );
    expect(checks.allOk).toBe(true);
    expect(checks.checks.map((c) => c.key)).not.toContain("builder_fee");
    expect((await start(a.client, first)).statusCode).toBe(202);

    // Market đã có bot team đang chạy: tạo mới và Start đều bị chặn với mã rõ ràng.
    const taken = await create(b.client, { strategy: "volume_maker", config: cfg });
    expect(errorOf(taken.body)).toMatchObject({
      code: "ONDO_MARKET_TAKEN",
      details: { market, botId: first },
    });
    expect(taken.statusCode).toBe(409);
    expect(errorOf((await start(b.client, second)).body).code).toBe("ONDO_MARKET_TAKEN");

    // Bot đầu pause vẫn giữ market; dừng hẳn thì bot kia Start được.
    await setState(first, "paused");
    expect(errorOf((await start(b.client, second)).body).code).toBe("ONDO_MARKET_TAKEN");
    await setState(first, "stopped");
    expect((await start(b.client, second)).statusCode).toBe(202);

    // Bot đầu Start lại / Resume khi bot kia đang giữ market: bị chặn.
    expect(errorOf((await start(a.client, first)).body).code).toBe("ONDO_MARKET_TAKEN");
    await setState(first, "paused");
    const resumed = await a.client.request("POST", `/api/v1/bots/${first}/actions/resume`);
    expect(errorOf(resumed.body).code).toBe("ONDO_MARKET_TAKEN");
  });

  it("blocks Start when the Ondo key is gone, and Resume after API_KEY_DELETED", async () => {
    const { client, ondoAccountId } = await user();
    const market = "MSFT-USD.P";
    state.instruments.set(market, {
      market,
      tickSize: "0.01",
      sizeStep: "0.01",
      minSize: null,
      maxLeverage: "10",
      disabled: false,
      at: env.clock.now.getTime(),
    });
    state.prices.set(market, { price: "420", at: env.clock.now.getTime() });
    const id = (
      await create(client, { strategy: "volume_maker", config: { ...vmConfig, market } })
    ).json<{ id: string }>().id;
    await env.pool.query(
      "update ondo_accounts set status = 'deleted', secret_ciphertext = null where id = $1",
      [ondoAccountId],
    );
    const checks = startChecksSchema.parse(
      (await client.request("GET", `/api/v1/bots/${id}/checks`)).json(),
    );
    expect(checks.checks.find((c) => c.key === "api_key")?.ok).toBe(false);
    expect(errorOf((await start(client, id)).body).code).toBe("VALIDATION_FAILED");
    await setState(id, "paused", "API_KEY_DELETED");
    const resumed = await client.request("POST", `/api/v1/bots/${id}/actions/resume`);
    expect(errorOf(resumed.body).code).toBe("ONDO_NOT_CONNECTED");
  });

  it("keeps a Volume Builder paused by WEEKLY_COST_CAP until the week resets or the cap is raised", async () => {
    const { client } = await user();
    const market = "AMZN-USD.P";
    state.instruments.set(market, {
      market,
      tickSize: "0.01",
      sizeStep: "0.01",
      minSize: null,
      maxLeverage: "10",
      disabled: false,
      at: env.clock.now.getTime(),
    });
    const id = (
      await create(client, { strategy: "volume_farm", config: { ...farmConfig, market } })
    ).json<{ id: string }>().id;
    // Tuần thưởng Ondo bắt đầu thứ Ba 00:00 UTC; đồng hồ test 2026-10-27 là thứ Ba.
    const weekStart = Date.UTC(2026, 9, 27);
    const v = await env.pool.query<{ id: string }>(
      "select active_version_id as id from bots where id = $1",
      [id],
    );
    await env.pool.query(
      "insert into bot_runtime (bot_id, version_id, state, epoch) values ($1, $2, $3, 1)",
      [id, v.rows[0]?.id, { week: { start: weekStart, fees: "25.5" } }],
    );
    await setState(id, "paused", "WEEKLY_COST_CAP");
    const blocked = await client.request("POST", `/api/v1/bots/${id}/actions/resume`);
    expect(errorOf(blocked.body)).toMatchObject({
      code: "BOT_STATE_CONFLICT",
      details: { reasonCode: "WEEKLY_COST_CAP" },
    });
    // Nâng trần bằng Edit (bot đang pause: version pending), rồi kích hoạt như engine áp.
    const edit = await client.request("POST", `/api/v1/bots/${id}/versions`, {
      body: { config: { ...farmConfig, market, weeklyCostCap: "40" }, paramSource: "manual" },
    });
    expect(edit.statusCode).toBe(202);
    await env.pool.query(
      "update bots set active_version_id = (select id from bot_versions where bot_id = $1 order by version desc limit 1) where id = $1",
      [id],
    );
    const ok = await client.request("POST", `/api/v1/bots/${id}/actions/resume`);
    expect(ok.statusCode).toBe(202);
  });

  it("edits an Ondo bot with Ondo rules, not SoDEX ones", async () => {
    const { client, ondoAccountId } = await user();
    const market = "META-USD.P";
    state.instruments.set(market, {
      market,
      tickSize: "0.01",
      sizeStep: "0.01",
      minSize: null,
      maxLeverage: "3",
      disabled: false,
      at: env.clock.now.getTime(),
    });
    const id = (
      await create(client, { strategy: "volume_maker", config: { ...vmConfig, market } })
    ).json<{ id: string }>().id;
    const over = await client.request("POST", `/api/v1/bots/${id}/versions`, {
      body: { config: { ...vmConfig, market, leverage: 5 }, paramSource: "manual" },
    });
    expect(errorOf(over.body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { leverage: [expect.any(String)] } },
    });
    const fine = await client.request("POST", `/api/v1/bots/${id}/versions`, {
      body: { config: { ...vmConfig, market, orderSize: "300" }, paramSource: "manual" },
    });
    expect(fine.statusCode).toBe(202);
    const saved = await env.pool.query<{ version: number; config: { orderSize: string } }>(
      "select version, config from bot_versions where bot_id = $1 order by version desc limit 1",
      [id],
    );
    expect(saved.rows[0]).toMatchObject({ version: 2, config: { orderSize: "300" } });
    // Key Ondo đã xoá: không sửa được (cùng đường với MCP draft_bot_change và AI Desk Apply).
    await env.pool.query(
      "update ondo_accounts set status = 'deleted', secret_ciphertext = null where id = $1",
      [ondoAccountId],
    );
    const noKey = await client.request("POST", `/api/v1/bots/${id}/versions`, {
      body: { config: { ...vmConfig, market, orderSize: "250" }, paramSource: "manual" },
    });
    expect(errorOf(noKey.body).code).toBe("ONDO_NOT_CONNECTED");
  });
});

describe("assertNoWeeklyCap (#677)", () => {
  it("rejects weeklyCostCap on a SoDEX Volume Builder and ignores other strategies", () => {
    expect(() => {
      assertNoWeeklyCap("volume_farm", { weeklyCostCap: "10" });
    }).toThrow("Invalid bot settings.");
    expect(() => {
      assertNoWeeklyCap("volume_farm", {});
    }).not.toThrow();
    expect(() => {
      assertNoWeeklyCap("volume_maker", { weeklyCostCap: "10" });
    }).not.toThrow();
  });
});

describe("botMarks (#678)", () => {
  it("reads an Ondo bot's price from the Ondo key and a SoDEX bot's from the SoDEX key", async () => {
    const asked: string[][] = [];
    const store: Record<string, string> = { "ondo:SOXL-USD.P": "31.2", "BTC-USD": "90000" };
    const prices = (ms: readonly string[]) => {
      asked.push([...ms]);
      return Promise.resolve(
        Object.fromEntries(ms.flatMap((m) => (store[m] === undefined ? [] : [[m, store[m]]]))),
      );
    };
    const marks = await botMarks(prices, [
      { venue: "ondo", markets: ["SOXL-USD.P"] },
      { venue: "sodex", markets: ["BTC-USD"] },
    ]);
    expect(asked).toEqual([["ondo:SOXL-USD.P", "BTC-USD"]]);
    expect(marks).toEqual({ "SOXL-USD.P": "31.2", "BTC-USD": "90000" });
  });
});
