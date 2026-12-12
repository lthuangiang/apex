import { randomUUID } from "node:crypto";

import {
  botSummarySchema,
  errorResponseSchema,
  featuresSchema,
  ondoOrderBookSchema,
  poolMakerConfigSchema,
  poolStatusResponseSchema,
  type MdDepthValue,
  type MdInstrumentValue,
} from "@drift/shared";
import { poolMaker } from "@drift/strategies";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// Pool Bot (`pool_maker`, DEC-446, DEC-447, P2 #758) ở api: chỉ role team, chỉ Ondo Perps, sau `POOL_BOT_ENABLED`. Kiểm band
// theo tick / giá giữa thật (`poolMarketIssues`), một bot team mỗi market Ondo, sổ lệnh Ondo và `GET /bots/:id/pool`. Dữ liệu
// market Ondo giả với số tròn tự đặt, key giả; không gọi Ondo hay SoDEX thật.

const M = "TEST-USD.P";
const OTHER = "ALT-USD.P";
const state = {
  instruments: new Map<string, MdInstrumentValue>(),
  prices: new Map<string, { price: string; at: number }>(),
  depth: new Map<string, MdDepthValue>(),
};
const poolFlag = { enabled: true };
let env: TestEnv;

beforeAll(async () => {
  env = await startTestEnv({
    pool: poolFlag,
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
        depth: (m) => Promise.resolve(state.depth.get(m) ?? null),
      },
    },
  });
});
afterAll(async () => {
  await env.close();
});

function depthAt(at: number): MdDepthValue {
  return {
    s: M,
    E: at,
    at,
    bids: [
      ["99.99", "5"],
      ["99.95", "10"],
      ["99.80", "20"],
      ["99.00", "50"],
    ],
    asks: [
      ["100.01", "5"],
      ["100.05", "10"],
      ["100.20", "20"],
      ["101.00", "50"],
    ],
  };
}

beforeEach(async () => {
  poolFlag.enabled = true;
  const at = env.clock.now.getTime();
  const instr = (market: string, minSize: string | null = null): MdInstrumentValue => ({
    market,
    tickSize: "0.01",
    sizeStep: "0.01",
    minSize,
    maxLeverage: "10",
    disabled: false,
    at,
  });
  state.instruments = new Map([
    [M, instr(M)],
    [OTHER, instr(OTHER, "100")],
  ]);
  state.prices = new Map([
    [M, { price: "100", at }],
    [OTHER, { price: "100", at }],
  ]);
  state.depth = new Map([[M, depthAt(at)]]);
  await env.pool.query("update bots set state = 'stopped' where venue = 'ondo'");
});

const errorOf = (body: string) => errorResponseSchema.parse(JSON.parse(body)).error;

const pool = (over: Record<string, unknown> = {}) => ({
  market: M,
  leverage: 2,
  levels: [{ bps: "3", bidUsd: "30", askUsd: "30", orders: 1 }],
  maxInventoryUsd: "100",
  costBudget: "50",
  ...over,
});

async function user(role: "team" | "user") {
  const client = new TestClient(env.app);
  const email = `pool-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  const r = await env.pool.query<{ id: string }>("select id from users where email = $1", [email]);
  const userId = r.rows[0]?.id ?? "";
  await env.pool.query("update users set role = $2 where id = $1", [userId, role]);
  await env.pool.query(
    `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, scopes, status)
     values ($3, $1, 'mainnet', $2, 'vault:v1:test', 'vault-transit:drift-ondo', 'ab12', '{trade}', 'active')`,
    [userId, `ondoKeyId_test${randomUUID().slice(0, 8)}`, randomUUID()],
  );
  return { client, userId };
}

function create(client: TestClient, config: Record<string, unknown>, venue = "ondo") {
  return client.request("POST", "/api/v1/bots", {
    body: { name: "Pool", paramSource: "manual", venue, strategy: "pool_maker", config },
  });
}

describe("Pool Bot API (#758)", () => {
  it("lets the team create a Pool Bot on Ondo and shows poolTeam in features", async () => {
    const { client } = await user("team");
    const res = await create(client, pool());
    expect(res.statusCode).toBe(201);
    const bot = botSummarySchema.parse(res.json());
    expect([bot.strategy, bot.market]).toEqual(["pool_maker", M]);
    const f = featuresSchema.parse((await client.request("GET", "/api/v1/features")).json());
    expect(f.poolTeam).toBe(true);
  });

  it("is 404 while POOL_BOT_ENABLED is off, and for users outside the team", async () => {
    const { client } = await user("team");
    poolFlag.enabled = false;
    expect((await create(client, pool())).statusCode).toBe(404);
    const f = featuresSchema.parse((await client.request("GET", "/api/v1/features")).json());
    expect(f.poolTeam).toBe(false);
    poolFlag.enabled = true;
    const other = await user("user");
    expect((await create(other.client, pool())).statusCode).toBe(404);
  });

  it("runs on Ondo Perps only", async () => {
    const { client } = await user("team");
    expect(errorOf((await create(client, pool(), "sodex")).body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { venue: ["Pick Ondo Perps."] } },
    });
  });

  it("checks every order against the real tick, minimum and mid", async () => {
    const { client } = await user("team");
    // Mức tối thiểu 100 base: 30 USD / 100 = 0.3 không đủ.
    expect(errorOf((await create(client, pool({ market: OTHER }))).body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { "levels.0.bidUsd": [expect.stringContaining("minimum")] } },
    });
    // Không có giá mới: không kiểm được, không cho tạo.
    state.prices.set(OTHER, { price: "100", at: env.clock.now.getTime() - 120_000 });
    expect(errorOf((await create(client, pool({ market: OTHER }))).body)).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { fieldErrors: { market: [expect.any(String)] } },
    });
    expect(errorOf((await create(client, pool({ market: "NOPE-USD.P" }))).body)).toMatchObject({
      details: { fieldErrors: { market: ["Market not found on Ondo Perps."] } },
    });
  });

  it("keeps one team bot per Ondo market across bot types", async () => {
    const a = await user("team");
    const b = await user("team");
    const first = await create(a.client, pool());
    expect(first.statusCode).toBe(201);
    await env.pool.query("update bots set state = 'running' where id = $1", [
      first.json<{ id: string }>().id,
    ]);
    const taken = await create(b.client, pool());
    expect(taken.statusCode).toBe(409);
    expect(errorOf(taken.body)).toMatchObject({
      code: "ONDO_MARKET_TAKEN",
      details: { market: M },
    });
    const vm = await b.client.request("POST", "/api/v1/bots", {
      body: {
        name: "MM",
        paramSource: "manual",
        venue: "ondo",
        strategy: "volume_maker",
        config: {
          market: M,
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
        },
      },
    });
    expect(errorOf(vm.body).code).toBe("ONDO_MARKET_TAKEN");
  });

  it("serves the Ondo order book to the team, empty when the book is old", async () => {
    const { client } = await user("team");
    const url = `/api/v1/team/venues/ondo/markets/${encodeURIComponent(M)}/orderbook`;
    const book = ondoOrderBookSchema.parse((await client.request("GET", url)).json());
    expect(book.bids[0]).toEqual({ price: "99.99", size: "5" });
    expect(book.asks).toHaveLength(4);
    state.depth.set(M, depthAt(env.clock.now.getTime() - 60_000));
    expect(ondoOrderBookSchema.parse((await client.request("GET", url)).json())).toEqual({
      market: M,
      at: null,
      bids: [],
      asks: [],
    });
    const other = await user("user");
    expect((await other.client.request("GET", url)).statusCode).toBe(403);
    const missing = await client.request(
      "GET",
      "/api/v1/team/venues/ondo/markets/NOPE-USD.P/orderbook",
    );
    expect(missing.statusCode).toBe(404);
  });

  it("returns measured pool status: levels, in-band share of 24 h, share of the book", async () => {
    const { client } = await user("team");
    const id = (await create(client, pool())).json<{ id: string }>().id;
    const url = `/api/v1/bots/${id}/pool`;
    expect(poolStatusResponseSchema.parse((await client.request("GET", url)).json())).toEqual({
      pool: null,
    });
    const now = env.clock.now.getTime();
    const order = (side: "buy" | "sell", price: string) => ({
      side,
      role: "open" as const,
      level: 0,
      index: 0,
      price,
      qty: "0.3",
      filled: "0",
      status: "live" as const,
      since: now - 60_000,
      counted: false,
    });
    const st = {
      ...poolMaker.initialState(poolMakerConfigSchema.parse(pool())),
      book: { bid: "99.99", ask: "100.01" },
      bookAt: now,
      last: "100",
      orders: { a: order("buy", "99.97"), b: order("sell", "100.03") },
      refills: [[now - 600_000]],
      volume: "120",
    };
    const { rows } = await env.pool.query<{ v: string }>(
      "select id as v from bot_versions where bot_id = $1 order by version desc limit 1",
      [id],
    );
    await env.pool.query(
      "insert into bot_runtime (bot_id, version_id, state, epoch) values ($1, $2, $3, 1)",
      [id, rows[0]?.v, JSON.stringify(st)],
    );
    const hour = new Date(Math.floor(now / 3_600_000) * 3_600_000);
    await env.pool.query(
      `insert into pool_band_hours (bot_id, hour, level, side, samples, in_band)
       values ($1, $2, 0, 'buy', 60, 45), ($1, $2, 0, 'sell', 60, 60),
              ($1, $3, 0, 'buy', 60, 0)`,
      [id, hour, new Date(hour.getTime() - 30 * 3_600_000)],
    );
    const res = poolStatusResponseSchema.parse((await client.request("GET", url)).json());
    const p = res.pool;
    expect(p?.mid).toBe("100");
    const buy = p?.levels.find((l) => l.side === "buy");
    expect([buy?.level, buy?.status, buy?.orders, buy?.priceNear, buy?.bpsNear]).toEqual([
      1,
      "resting",
      1,
      "99.97",
      "3",
    ]);
    // Ô 30 giờ trước nằm ngoài cửa sổ 24 giờ.
    expect([buy?.inBand24hPct, buy?.inBandHours]).toEqual(["75", 1]);
    expect(p?.levels.find((l) => l.side === "sell")?.inBand24hPct).toBe("100");
    expect(buy?.refillsLastHour).toBe(1);
    const b1 = p?.share.find((s) => s.band === "b1" && s.side === "buy");
    // Band 1 (≤ 5 bps) phía mua: 99.99 × 5 + 99.95 × 10 USD trong sổ.
    expect(b1?.yourUsd).toBe("29.99");
    expect(b1?.bookUsd).not.toBeNull();
    expect(p?.inventoryUsd).toBe("0");
    // Không có sổ mới: không bps, không phần của sổ (null / rỗng, không 0).
    state.depth.delete(M);
    const stale = poolStatusResponseSchema.parse((await client.request("GET", url)).json()).pool;
    expect([stale?.mid, stale?.share, stale?.levels[0]?.bpsNear]).toEqual([null, [], null]);
    poolFlag.enabled = false;
    expect((await client.request("GET", url)).statusCode).toBe(404);
  });
});
