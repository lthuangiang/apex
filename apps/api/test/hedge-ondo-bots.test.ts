import { randomUUID } from "node:crypto";

import {
  botSummarySchema,
  errorResponseSchema,
  hedgePairsSchema,
  startChecksSchema,
  type MdInstrumentValue,
} from "@drift/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #715: bot Hedge one_exchange trên Ondo Perps (role team, `HEDGE_ENABLED` + `ONDO_ENABLED`, key Ondo của team). Cả hai
// market phải có trong `md:instr:ondo`, đòn bẩy không quá mức nhỏ hơn của hai leg, mỗi leg giữ market Ondo của nó (một bot
// team mỗi market, DEC-421). Dữ liệu market Ondo giả, key giả; không gọi Ondo hay SoDEX thật.

const A = "NVDA-USD.P";
const B = "AAPL-USD.P";
const state = {
  instruments: new Map<string, MdInstrumentValue>(),
  prices: new Map<string, { price: string; at: number }>(),
};
const hedgeFlag = { enabled: true };
let env: TestEnv;

beforeAll(async () => {
  env = await startTestEnv({
    hedge: hedgeFlag,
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
  hedgeFlag.enabled = true;
  const instr = (market: string, maxLeverage: string): MdInstrumentValue => ({
    market,
    tickSize: "0.01",
    sizeStep: "0.01",
    minSize: null,
    maxLeverage,
    disabled: false,
    at: env.clock.now.getTime(),
  });
  state.instruments = new Map([
    [A, instr(A, "10")],
    [B, instr(B, "5")],
  ]);
  const at = env.clock.now.getTime();
  state.prices = new Map([
    [A, { price: "180", at }],
    [B, { price: "230", at }],
  ]);
  // Mỗi test bắt đầu không có bot Ondo nào giữ market.
  await env.pool.query("update bots set state = 'stopped' where venue = 'ondo'");
});

const errorOf = (body: string) => errorResponseSchema.parse(JSON.parse(body)).error;

const hedge = (over: Record<string, unknown> = {}) => ({
  mode: "one_exchange",
  venue: "ondo",
  marketA: A,
  marketB: B,
  sides: "random",
  sizeUsdc: "400",
  sliceUsdc: "200",
  leverage: 3,
  maxLossUsdc: "50",
  ...over,
});

async function teamUser() {
  const client = new TestClient(env.app);
  const email = `hedge-ondo-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  const r = await env.pool.query<{ id: string }>("select id from users where email = $1", [email]);
  const userId = r.rows[0]?.id ?? "";
  await env.pool.query("update users set role = 'team' where id = $1", [userId]);
  await env.pool.query(
    `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, scopes, status)
     values ($3, $1, 'mainnet', $2, 'vault:v1:test', 'vault-transit:drift-ondo', 'ab12', '{trade}', 'active')`,
    [userId, `ondoKeyId_test${randomUUID().slice(0, 8)}`, randomUUID()],
  );
  return client;
}

function create(client: TestClient, strategy: string, config: Record<string, unknown>) {
  return client.request("POST", "/api/v1/bots", {
    body: { name: "Hedge", paramSource: "manual", venue: "ondo", strategy, config },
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

describe("Hedge on Ondo bots API (#715)", () => {
  it("lets the team create a one_exchange Hedge on two Ondo markets, owned by the Ondo account", async () => {
    const team = await teamUser();
    const res = await create(team, "hedge", hedge());
    expect(res.statusCode).toBe(201);
    const bot = botSummarySchema.parse(res.json());
    expect(bot.strategy).toBe("hedge");
    expect(bot.market).toBe(A);
    const { rows } = await env.pool.query<{ venue: string; sodex: string | null }>(
      "select venue, sodex_account_id as sodex from bots where id = $1",
      [bot.id],
    );
    expect(rows[0]).toEqual({ venue: "ondo", sodex: null });
  });

  it("stays hidden while HEDGE_ENABLED is off", async () => {
    const team = await teamUser();
    hedgeFlag.enabled = false;
    const res = await create(team, "hedge", hedge());
    expect(res.statusCode).toBe(404);
  });

  it("needs both markets listed on Ondo and leverage under the smaller maximum", async () => {
    const team = await teamUser();
    expect(
      errorOf((await create(team, "hedge", hedge({ marketB: "TSLA-USD.P" }))).body),
    ).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { marketB: ["Market not found on Ondo Perps."] } },
    });
    // NVDA tối đa 10×, AAPL tối đa 5×: 8× vượt leg B.
    expect(errorOf((await create(team, "hedge", hedge({ leverage: 8 }))).body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { leverage: [expect.any(String)] } },
    });
  });

  it("keeps the config venue in step with the bot's exchange, and refuses two_exchanges", async () => {
    const team = await teamUser();
    expect(errorOf((await create(team, "hedge", hedge({ venue: "sodex" }))).body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { venue: ["Pick Ondo Perps."] } },
    });
    expect(
      errorOf(
        (await create(team, "hedge", hedge({ mode: "two_exchanges", marketB: undefined }))).body,
      ).code,
    ).toBe("VALIDATION_FAILED");
  });

  it("holds both legs: no other team bot on either Ondo market, and the reverse", async () => {
    const team = await teamUser();
    const other = await teamUser();
    // Bot Market Making của team khác đang chạy trên leg B.
    const vm = await create(other, "volume_maker", vmOn(B));
    expect(vm.statusCode).toBe(201);
    const vmId = vm.json<{ id: string }>().id;
    await env.pool.query("update bots set state = 'running' where id = $1", [vmId]);
    const taken = await create(team, "hedge", hedge());
    expect(taken.statusCode).toBe(409);
    expect(errorOf(taken.body)).toMatchObject({
      code: "ONDO_MARKET_TAKEN",
      details: { market: B },
    });
    await env.pool.query("update bots set state = 'stopped' where id = $1", [vmId]);
    // Hedge đang chạy: bot khác không vào được market của leg B.
    const h = await create(team, "hedge", hedge());
    expect(h.statusCode).toBe(201);
    await env.pool.query("update bots set state = 'running' where id = $1", [
      h.json<{ id: string }>().id,
    ]);
    const blocked = await create(other, "volume_maker", vmOn(B));
    expect(blocked.statusCode).toBe(409);
    expect(errorOf(blocked.body).code).toBe("ONDO_MARKET_TAKEN");
  });

  it("refuses Start when another team bot took a leg after the Hedge was saved", async () => {
    const team = await teamUser();
    const other = await teamUser();
    const h = await create(team, "hedge", hedge());
    expect(h.statusCode).toBe(201);
    const vm = await create(other, "volume_maker", vmOn(B));
    await env.pool.query("update bots set state = 'running' where id = $1", [
      vm.json<{ id: string }>().id,
    ]);
    const res = await team.request(
      "POST",
      `/api/v1/bots/${h.json<{ id: string }>().id}/actions/start`,
      {
        body: { acknowledged: true },
      },
    );
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe("ONDO_MARKET_TAKEN");
  });

  it("checks min size and a fresh price on both legs before it starts (dry run)", async () => {
    const team = await teamUser();
    const ok = await team.request("POST", "/api/v1/bots/checks", {
      body: { strategy: "hedge", venue: "ondo", config: hedge() },
    });
    expect(ok.statusCode).toBe(200);
    expect(startChecksSchema.parse(ok.json()).allOk).toBe(true);
    // Leg B: giá cũ và min size lớn hơn một phần.
    state.prices.set(B, { price: "230", at: env.clock.now.getTime() - 120_000 });
    const instrB = state.instruments.get(B);
    if (instrB !== undefined) state.instruments.set(B, { ...instrB, minSize: "5" });
    const bad = await team.request("POST", "/api/v1/bots/checks", {
      body: { strategy: "hedge", venue: "ondo", config: hedge() },
    });
    const checks = startChecksSchema.parse(bad.json()).checks;
    expect(checks.find((c) => c.key === "fresh_price")?.ok).toBe(false);
    const min = checks.find((c) => c.key === "min_size");
    expect(min?.ok).toBe(false);
    expect(min?.data).toMatchObject({ market: B });
  });
});

describe("GET /api/v1/team/hedge/pairs?venue=ondo (#734)", () => {
  const URL = "/api/v1/team/hedge/pairs?venue=ondo";

  it("lists open Ondo markets with fees and an integer max leverage, no pairs and no funding", async () => {
    const team = await teamUser();
    const instrA = state.instruments.get(A);
    if (instrA !== undefined)
      state.instruments.set(A, {
        ...instrA,
        maxLeverage: "12.5",
        makerFee: "0.0002",
        takerFee: "0.0005",
      });
    const halted = "TSLA-USD.P";
    state.instruments.set(halted, {
      market: halted,
      tickSize: "0.01",
      sizeStep: "0.01",
      minSize: null,
      maxLeverage: "10",
      disabled: true,
      at: env.clock.now.getTime(),
    });
    const res = await team.request("GET", URL);
    expect(res.statusCode).toBe(200);
    const body = hedgePairsSchema.parse(res.json());
    expect(body.venue).toBe("ondo");
    expect(body.pairs).toEqual([]);
    expect(body.markets).toEqual([
      { market: B, fundingRate: null, makerFee: null, takerFee: null, maxLeverage: 5 },
      { market: A, fundingRate: null, makerFee: "0.0002", takerFee: "0.0005", maxLeverage: 12 },
    ]);
  });

  it("is 404 when HEDGE_ENABLED is off", async () => {
    const team = await teamUser();
    hedgeFlag.enabled = false;
    expect((await team.request("GET", URL)).statusCode).toBe(404);
  });
});
