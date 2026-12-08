import { randomUUID } from "node:crypto";

import {
  botListSchema,
  errorResponseSchema,
  ondoMarketListSchema,
  startChecksSchema,
  type MdDepthValue,
  type MdInstrumentValue,
} from "@drift/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { quotesPausedOf } from "../src/modules/bots/ondo";
import { bookStats } from "../src/modules/ondo/markets";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #678 (P7b): phần api cho giao diện bot Ondo của team: danh sách market Ondo (`/team/venues/ondo/markets`), `venue` /
// `quotesPaused` trong bot summary, Before it starts chạy thử cho Ondo. Dữ liệu market Ondo giả; dòng `ondo_accounts`
// chèn thẳng (key giả). Không gọi Ondo hay SoDEX thật.

const NVDA = "NVDA-USD.P";
const MSTR = "MSTR-USD.P";
const state = {
  enabled: true,
  instruments: new Map<string, MdInstrumentValue>(),
  depth: new Map<string, MdDepthValue>(),
};

let env: TestEnv;

const instr = (market: string): MdInstrumentValue => ({
  market,
  tickSize: "0.01",
  sizeStep: "0.01",
  minSize: null,
  maxLeverage: "10",
  disabled: false,
  at: env.clock.now.getTime(),
});

beforeAll(async () => {
  env = await startTestEnv({
    ondo: {
      enabled: () => state.enabled,
      signer: {
        store: () => Promise.reject(new Error("not used")),
        signVerify: () => Promise.reject(new Error("not used")),
        remove: () => Promise.reject(new Error("not used")),
      },
      reader: () => ({ getApiKeys: () => Promise.reject(new Error("not used")) }),
      market: {
        instrument: (m) => Promise.resolve(state.instruments.get(m) ?? null),
        lastPrice: (m) =>
          Promise.resolve(
            state.instruments.has(m) ? { price: "180", at: env.clock.now.getTime() } : null,
          ),
        markets: () => Promise.resolve([...state.instruments.keys()]),
        depth: (m) => Promise.resolve(state.depth.get(m) ?? null),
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
    [NVDA, instr(NVDA)],
    [MSTR, instr(MSTR)],
  ]);
  state.depth = new Map([
    [
      NVDA,
      {
        s: NVDA,
        bids: [
          ["99.99", "10"],
          ["99.98", "5"],
        ],
        asks: [["100.01", "20"]],
        E: env.clock.now.getTime(),
        at: env.clock.now.getTime(),
      },
    ],
  ]);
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

async function user(opts: { role?: "team" | "user"; ondoKey?: boolean } = {}) {
  const client = new TestClient(env.app);
  const email = `ondo-ui-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  const r = await env.pool.query<{ id: string }>("select id from users where email = $1", [email]);
  const userId = r.rows[0]?.id ?? "";
  if ((opts.role ?? "team") === "team")
    await env.pool.query("update users set role = 'team' where id = $1", [userId]);
  if (opts.ondoKey !== false)
    await env.pool.query(
      `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, scopes, status)
       values ($3, $1, 'mainnet', $2, 'vault:v1:test', 'vault-transit:drift-ondo', 'ab12', '{trade}', 'active')`,
      [userId, `ondoKeyId_test${randomUUID().slice(0, 8)}`, randomUUID()],
    );
  return { client, userId };
}

async function createVm(client: TestClient, market: string, name = "Ondo MM") {
  const res = await client.request("POST", "/api/v1/bots", {
    body: {
      strategy: "volume_maker",
      name,
      paramSource: "manual",
      venue: "ondo",
      config: { ...vmConfig, market },
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json<{ id: string }>().id;
}

async function setRunning(id: string, runtimeState: unknown) {
  await env.pool.query("update bots set state = 'running' where id = $1", [id]);
  await env.pool.query(
    `insert into bot_runtime (bot_id, version_id, state, epoch)
     select id, (select bv.id from bot_versions bv where bv.bot_id = bots.id limit 1), $2, 1 from bots where id = $1
     on conflict (bot_id) do update set state = excluded.state`,
    [id, JSON.stringify(runtimeState)],
  );
}

describe("GET /api/v1/team/venues/ondo/markets (#678)", () => {
  it("is 404 when ONDO_ENABLED is off and 403 for non-team users", async () => {
    const plain = await user({ role: "user", ondoKey: false });
    expect(
      errorOf((await plain.client.request("GET", "/api/v1/team/venues/ondo/markets")).body).code,
    ).toBe("FORBIDDEN");
    state.enabled = false;
    const team = await user();
    expect(
      errorOf((await team.client.request("GET", "/api/v1/team/venues/ondo/markets")).body).code,
    ).toBe("NOT_FOUND");
  });

  it("lists Ondo markets with book stats and which team bot holds a market", async () => {
    const owner = await user();
    const other = await user();
    const id = await createVm(owner.client, MSTR, "My MSTR bot");
    await env.pool.query("update bots set state = 'running' where id = $1", [id]);

    const mine = ondoMarketListSchema.parse(
      (await owner.client.request("GET", "/api/v1/team/venues/ondo/markets")).json(),
    );
    expect(mine.items.map((m) => m.market)).toEqual([MSTR, NVDA]);
    expect(mine.items.find((m) => m.market === MSTR)?.takenBy).toEqual({
      botId: id,
      mine: true,
      name: "My MSTR bot",
    });
    expect(mine.items.find((m) => m.market === NVDA)).toMatchObject({
      takenBy: null,
      spreadBps: "2",
      bidDepth: "1499.8",
      askDepth: "2000.2",
    });
    // Sổ lệnh chưa có: không hiện số (quy tắc 1.8).
    expect(mine.items.find((m) => m.market === MSTR)).toMatchObject({
      spreadBps: null,
      bidDepth: null,
      askDepth: null,
    });

    // Bot của đồng nghiệp: không lộ tên.
    const theirs = ondoMarketListSchema.parse(
      (await other.client.request("GET", "/api/v1/team/venues/ondo/markets")).json(),
    );
    expect(theirs.items.find((m) => m.market === MSTR)?.takenBy).toEqual({
      botId: id,
      mine: false,
      name: null,
    });
    await env.pool.query("update bots set state = 'stopped' where id = $1", [id]);
  });
});

describe("Ondo bot summary (#678)", () => {
  it("returns venue and quotesPaused for a running Ondo Market Making bot", async () => {
    const { client } = await user();
    const market = `Q${randomUUID().slice(0, 6).toUpperCase()}-USD.P`;
    state.instruments.set(market, instr(market));
    const id = await createVm(client, market);
    let list = botListSchema.parse((await client.request("GET", "/api/v1/bots")).json());
    expect(list.items.find((b) => b.id === id)).toMatchObject({
      venue: "ondo",
      quotesPaused: false,
    });
    await setRunning(id, { quotesPaused: { since: env.clock.now.getTime() } });
    list = botListSchema.parse((await client.request("GET", "/api/v1/bots")).json());
    expect(list.items.find((b) => b.id === id)?.quotesPaused).toBe(true);
    await env.pool.query("update bots set state = 'stopped' where id = $1", [id]);
  });
});

describe("POST /api/v1/bots/checks with venue ondo (#678)", () => {
  it("runs the Ondo start checks, and marks the key missing when none is connected", async () => {
    const withKey = await user();
    const ok = startChecksSchema.parse(
      (
        await withKey.client.request("POST", "/api/v1/bots/checks", {
          body: { strategy: "volume_maker", venue: "ondo", config: vmConfig },
        })
      ).json(),
    );
    expect(ok.checks.find((c) => c.key === "api_key")?.ok).toBe(true);
    expect(ok.checks.some((c) => c.key === "builder_fee")).toBe(false);

    const noKey = await user({ ondoKey: false });
    const missing = startChecksSchema.parse(
      (
        await noKey.client.request("POST", "/api/v1/bots/checks", {
          body: { strategy: "volume_maker", venue: "ondo", config: vmConfig },
        })
      ).json(),
    );
    expect(missing.checks.find((c) => c.key === "api_key")?.ok).toBe(false);
  });

  it("asks for weeklyCostCap on an Ondo Volume Builder and is 404 for non-team users", async () => {
    const team = await user();
    const farm = {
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
    };
    expect(
      errorOf(
        (
          await team.client.request("POST", "/api/v1/bots/checks", {
            body: { strategy: "volume_farm", venue: "ondo", config: farm },
          })
        ).body,
      ),
    ).toMatchObject({ details: { fieldErrors: { weeklyCostCap: ["Required."] } } });
    const plain = await user({ role: "user", ondoKey: false });
    expect(
      errorOf(
        (
          await plain.client.request("POST", "/api/v1/bots/checks", {
            body: { strategy: "volume_maker", venue: "ondo", config: vmConfig },
          })
        ).body,
      ).code,
    ).toBe("NOT_FOUND");
  });
});

describe("bookStats / quotesPausedOf (#678)", () => {
  it("is null for a stale or one-sided book", () => {
    const now = 1_000_000;
    const book = (at: number, asks: [string, string][]): MdDepthValue => ({
      s: "X",
      bids: [["10", "1"]],
      asks,
      E: at,
      at,
    });
    expect(bookStats(book(now - 120_000, [["10.1", "1"]]), now).spreadBps).toBeNull();
    expect(bookStats(book(now, []), now).bidDepth).toBeNull();
    expect(bookStats(null, now).askDepth).toBeNull();
  });

  it("is true only for a running Ondo Market Making bot with quotes paused", () => {
    const paused = { quotesPaused: { since: 1 } };
    const b = { venue: "ondo", strategy: "volume_maker", state: "running" } as const;
    expect(quotesPausedOf(b, paused)).toBe(true);
    expect(quotesPausedOf({ ...b, venue: "sodex" }, paused)).toBe(false);
    expect(quotesPausedOf({ ...b, state: "paused" }, paused)).toBe(false);
    expect(quotesPausedOf({ ...b, strategy: "volume_farm" }, paused)).toBe(false);
    expect(quotesPausedOf(b, {})).toBe(false);
  });
});
