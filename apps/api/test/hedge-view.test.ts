import { randomUUID } from "node:crypto";

import { hedgeViewResponseSchema } from "@drift/shared";
import { SodexRestClient, type PerpsSymbol } from "@drift/sodex";
import { emptyLedger, initialHedgeState, type HedgeState } from "@drift/strategies";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #714: Trading Agent của bot Hedge. Bot + version + `bot_runtime` chèn thẳng vào DB; danh sách Perps SoDEX giả bằng spy
// trên `SodexRestClient` (bậc ký quỹ cho khoảng thanh lý).

const state = { enabled: true, symbolsFail: false };
let env: TestEnv;

const CONFIG = {
  mode: "one_exchange",
  venue: "sodex",
  marketA: "BTC-USD",
  marketB: "ETH-USD",
  sides: "funding",
  sizeUsdc: "400",
  sliceUsdc: "200",
  leverage: 5,
  fillRetries: 3,
  maxLossUsdc: "50",
  targetVolumeUsdc: "100000",
};

function perps(name: string): PerpsSymbol {
  return {
    id: 1n,
    name,
    pricePrecision: 2,
    tickSize: "0.01",
    minPrice: "0.01",
    maxPrice: "1000000",
    quantityPrecision: 4,
    stepSize: "0.0001",
    minQuantity: "0.0001",
    maxQuantity: "100000",
    marketMinQuantity: "0.0001",
    marketMaxQuantity: "100000",
    minNotional: "5",
    maxNotional: "100000000",
    status: "TRADING",
    maxLeverage: 20,
    fundingInterval: 3600,
  };
}

/** Vòng 2 đang giữ: Short BTC (A) 0.004 @ 50000, Long ETH (B) 0.1 @ 2000. */
function holding(): HedgeState {
  const s = initialHedgeState();
  return {
    ...s,
    phase: "holding",
    round: 2,
    longLeg: "B",
    sidesWhy: "funding_lower",
    slicesPlanned: 2,
    holdStartedAt: Date.UTC(2026, 11, 10, 8, 0, 0),
    holdUntil: Date.UTC(2026, 11, 10, 8, 20, 0),
    ledgers: {
      A: {
        ...emptyLedger(),
        position: "-0.004",
        avgCost: "50000",
        realized: "1.5",
        fees: "0.2",
        funding: "0.05",
      },
      B: { ...emptyLedger(), position: "0.1", avgCost: "2000", realized: "-1", fees: "0.3" },
    },
    prot: {
      A: { ...s.prot.A, slPrice: "51500", tpPrice: "48500" },
      B: { ...s.prot.B, slPrice: "1940", tpPrice: "2060" },
    },
    prices: { "BTC-USD": "49900", "ETH-USD": "2010" },
    funding: { "BTC-USD": "0.0001", "ETH-USD": "-0.00002" },
    volume: "2000",
    rounds: [
      {
        round: 1,
        long: "BTC-USD",
        short: "ETH-USD",
        why: "funding_tie",
        heldMs: 600_000,
        volume: "800",
        fees: "0.32",
        net: "-0.4",
        ended: null,
      },
    ],
  };
}

beforeAll(async () => {
  env = await startTestEnv({ hedgeEnabled: () => state.enabled });
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await env.close();
});

beforeEach(() => {
  state.enabled = true;
  state.symbolsFail = false;
  vi.spyOn(SodexRestClient.prototype, "getPerpsSymbols").mockImplementation(() =>
    state.symbolsFail
      ? Promise.reject(new Error("symbols down"))
      : Promise.resolve([perps("BTC-USD"), perps("ETH-USD")]),
  );
});

async function user(role: "team" | "user") {
  const client = new TestClient(env.app);
  const email = `hedge-view-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  if (role === "team")
    await env.pool.query("update users set role = 'team' where email = $1", [email]);
  const { rows } = await env.pool.query<{ id: string }>("select id from users where email = $1", [
    email,
  ]);
  const userId = rows[0]?.id ?? "";
  const acc = await env.pool.query<{ id: string }>(
    "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, $2, $3, 'mainnet', 'connected') returning id",
    [
      userId,
      `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
      Math.floor(Math.random() * 1e9),
    ],
  );
  return { client, userId, accountId: acc.rows[0]?.id ?? "" };
}

async function insertBot(
  u: { userId: string; accountId: string },
  opts: {
    strategy?: string;
    config?: unknown;
    runtime?: HedgeState | Record<string, unknown> | null;
  } = {},
) {
  const botId = randomUUID();
  const versionId = randomUUID();
  await env.pool.query(
    "insert into bots (id, user_id, sodex_account_id, strategy, name, market, engine, state) values ($1, $2, $3, $4, 'Hedge test', 'BTC-USD', 'perps', 'running')",
    [botId, u.userId, u.accountId, opts.strategy ?? "hedge"],
  );
  await env.pool.query(
    "insert into bot_versions (id, bot_id, version, config, param_source, status) values ($1, $2, 1, $3, 'manual', 'active')",
    [versionId, botId, JSON.stringify(opts.config ?? CONFIG)],
  );
  await env.pool.query("update bots set active_version_id = $1 where id = $2", [versionId, botId]);
  if (opts.runtime !== null)
    await env.pool.query(
      "insert into bot_runtime (bot_id, version_id, state, epoch) values ($1, $2, $3, 1)",
      [botId, versionId, JSON.stringify(opts.runtime ?? holding())],
    );
  return botId;
}

const url = (id: string) => `/api/v1/bots/${id}/hedge`;

describe("GET /api/v1/bots/:id/hedge (#714)", () => {
  it("is 404 when HEDGE_ENABLED is off, even for the team owner", async () => {
    const u = await user("team");
    const id = await insertBot(u);
    state.enabled = false;
    expect((await u.client.request("GET", url(id))).statusCode).toBe(404);
  });

  it("is 404 for a non-team owner", async () => {
    const u = await user("user");
    const id = await insertBot(u);
    expect((await u.client.request("GET", url(id))).statusCode).toBe(404);
  });

  it("is 404 for another user's bot", async () => {
    const owner = await user("team");
    const other = await user("team");
    const id = await insertBot(owner);
    expect((await other.client.request("GET", url(id))).statusCode).toBe(404);
  });

  it("is 404 for a non-hedge bot", async () => {
    const u = await user("team");
    const id = await insertBot(u, {
      strategy: "spot_dca",
      config: { market: "BTC-USD" },
      runtime: null,
    });
    expect((await u.client.request("GET", url(id))).statusCode).toBe(404);
  });

  it("returns a null view before the engine has run", async () => {
    const u = await user("team");
    const id = await insertBot(u, { runtime: null });
    const res = await u.client.request("GET", url(id));
    expect(res.statusCode).toBe(200);
    expect(hedgeViewResponseSchema.parse(res.json())).toEqual({ view: null });
  });

  it("returns the view from the stored engine state", async () => {
    const u = await user("team");
    const id = await insertBot(u);
    const res = await u.client.request("GET", url(id));
    expect(res.statusCode).toBe(200);
    const { view } = hedgeViewResponseSchema.parse(res.json());
    expect(view).toMatchObject({
      phase: "holding",
      round: 2,
      sides: "funding",
      sidesWhy: "funding_lower",
      longMarket: "ETH-USD",
      slice: null,
      slicesPlanned: 2,
      holdStartedAt: "2026-12-10T08:00:00.000Z",
      holdUntil: "2026-12-10T08:20:00.000Z",
      totals: {
        volume: "2000",
        fees: "0.5",
        net: "1.35",
        costPerMillion: "-675",
        targetVolume: "100000",
        maxLoss: "50",
      },
    });
    expect(view?.legs[0]).toMatchObject({
      market: "BTC-USD",
      side: "short",
      sizeUsdc: "200",
      entry: "50000",
      stopLoss: "51500",
      takeProfit: "48500",
      fundingRate: "0.0001",
      unrealizedPnl: "0.4",
    });
    expect(view?.legs[1]).toMatchObject({
      market: "ETH-USD",
      side: "long",
      sizeUsdc: "200",
      entry: "2000",
      fundingRate: "-0.00002",
      unrealizedPnl: "1",
    });
    // "To liquidation" = % khoảng thanh lý lúc vào còn lại (cùng đơn vị guard); giá đi có lợi cho cả hai leg nên > 100%.
    for (const l of view?.legs ?? []) {
      expect(Number(l.liquidationRoomPct)).toBeGreaterThan(100);
      expect(Number(l.liquidationRoomPct)).toBeLessThan(110);
    }
    expect(view?.legs.map((l) => l.real)).toEqual([null, null]);
    expect(view?.holdMinMin).toBe(5);
    expect(view?.holdMaxMin).toBe(30);
    // Lúc engine ghi state (bot_runtime.updated_at).
    expect(Number.isNaN(Date.parse(view?.stateAt ?? ""))).toBe(false);
    expect(view?.rounds).toEqual([
      {
        round: 1,
        long: "BTC-USD",
        short: "ETH-USD",
        why: "funding_tie",
        heldMs: 600_000,
        volume: "800",
        fees: "0.32",
        net: "-0.4",
        ended: null,
      },
    ]);
  });

  it("returns a null view, not 500, for a stored state or config of the wrong shape", async () => {
    const u = await user("team");
    const bad = await insertBot(u, { runtime: { phase: "holding", round: "x" } });
    const res = await u.client.request("GET", url(bad));
    expect(res.statusCode).toBe(200);
    expect(hedgeViewResponseSchema.parse(res.json())).toEqual({ view: null });
    const badConfig = await insertBot(u, { config: { marketA: "BTC-USD" } });
    const res2 = await u.client.request("GET", url(badConfig));
    expect(res2.statusCode).toBe(200);
    expect(hedgeViewResponseSchema.parse(res2.json())).toEqual({ view: null });
  });

  it("keeps the view with null liquidation room when the SoDEX market list fails", async () => {
    state.symbolsFail = true;
    const u = await user("team");
    const id = await insertBot(u);
    const res = await u.client.request("GET", url(id));
    expect(res.statusCode).toBe(200);
    const { view } = hedgeViewResponseSchema.parse(res.json());
    expect(view?.legs.map((l) => l.liquidationRoomPct)).toEqual([null, null]);
    expect(view?.totals.net).toBe("1.35");
  });
});
