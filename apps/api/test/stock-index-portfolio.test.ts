import { randomUUID } from "node:crypto";

import { stockIndexPortfolioResponseSchema } from "@drift/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// Tests cho GET /api/v1/portfolio/stock-indexes (#632, DEC-413).

let env: TestEnv;

const STOCK_CONFIG = {
  quoteAsset: "USDC",
  assets: [
    { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "50" },
    { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "50" },
  ],
  rebalanceWhen: "threshold",
  thresholdPct: "5",
  investment: "1000",
  maxTradePct: "100",
  scheduleHours: 24,
};

const CRYPTO_REBALANCING_CONFIG = {
  quoteAsset: "USDC",
  assets: [
    { asset: "BTC", market: "vBTC_vUSDC", weightPct: "70" },
    { asset: "ETH", market: "vETH_vUSDC", weightPct: "30" },
  ],
  rebalanceWhen: "threshold",
  thresholdPct: "5",
  investment: "500",
  maxTradePct: "100",
  scheduleHours: 24,
};

const ADDRESS = "0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db";

beforeAll(async () => {
  env = await startTestEnv();
});
afterAll(async () => {
  await env.close();
});

async function signedInUser(email: string) {
  const client = new TestClient(env.app);
  await signIn(env, client, email);
  const accountID = Math.floor(Math.random() * 1e9);
  env.sodex.addUser(ADDRESS, accountID);
  const { rows } = await env.pool.query<{ id: string }>(
    "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), (select id from users where email = $1), $2, $3, 'mainnet', 'connected') returning id",
    [email, ADDRESS, accountID],
  );
  const sodexAccountId = rows[0]?.id;
  return { client, sodexAccountId };
}

describe("GET /api/v1/portfolio/stock-indexes", () => {
  it("returns empty when user has no rebalancing bots", async () => {
    const { client } = await signedInUser("si-empty@example.com");
    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    expect(data.indexes).toHaveLength(0);
    expect(data.stocks).toHaveLength(0);
    expect(data.total.cost).toBe("0");
    expect(data.total.value).toBeNull();
  });

  it("returns empty when user has only crypto rebalancing bots", async () => {
    const { client, sodexAccountId } = await signedInUser("si-crypto@example.com");
    const userId = (
      await env.pool.query<{ id: string }>("select id from users where email = $1", [
        "si-crypto@example.com",
      ])
    ).rows[0]?.id;
    expect(userId).toBeDefined();
    expect(sodexAccountId).toBeDefined();
    // Tạo bot rebalancing crypto (không phải stock index).
    await env.pool.query(
      "insert into bots (id, user_id, sodex_account_id, strategy, name, market, engine, state) values ($1, $2, $3, 'rebalancing', 'Crypto Rebal', '', 'spot', 'draft')",
      [randomUUID(), userId, sodexAccountId],
    );
    const versionId = randomUUID();
    const botId = (
      await env.pool.query<{ id: string }>(
        "select id from bots where user_id = $1 and strategy = 'rebalancing'",
        [userId],
      )
    ).rows[0]?.id;
    await env.pool.query(
      "insert into bot_versions (id, bot_id, version, config, param_source, status) values ($1, $2, 1, $3, 'manual', 'active')",
      [versionId, botId, JSON.stringify(CRYPTO_REBALANCING_CONFIG)],
    );
    await env.pool.query("update bots set active_version_id = $1 where id = $2", [
      versionId,
      botId,
    ]);

    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    expect(data.indexes).toHaveLength(0);
    expect(data.stocks).toHaveLength(0);
  });

  it("returns stock index bot with correct structure", async () => {
    const { client, sodexAccountId } = await signedInUser("si-stock@example.com");
    const userId = (
      await env.pool.query<{ id: string }>("select id from users where email = $1", [
        "si-stock@example.com",
      ])
    ).rows[0]?.id;
    expect(userId).toBeDefined();
    expect(sodexAccountId).toBeDefined();

    const botId = randomUUID();
    const versionId = randomUUID();
    await env.pool.query(
      "insert into bots (id, user_id, sodex_account_id, strategy, name, market, engine, state) values ($1, $2, $3, 'rebalancing', 'My Stock Index', '', 'spot', 'running')",
      [botId, userId, sodexAccountId],
    );
    await env.pool.query(
      "insert into bot_versions (id, bot_id, version, config, param_source, status) values ($1, $2, 1, $3, 'manual', 'active')",
      [versionId, botId, JSON.stringify(STOCK_CONFIG)],
    );
    await env.pool.query("update bots set active_version_id = $1 where id = $2", [
      versionId,
      botId,
    ]);

    // Giá NVDA và AAPL.
    env.prices.set("vNVDA_vUSDC", { price: "140", at: Date.now() });
    env.prices.set("vAAPL_vUSDC", { price: "220", at: Date.now() });

    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    expect(data.indexes).toHaveLength(1);
    expect(data.indexes[0]?.name).toBe("My Stock Index");
    expect(data.indexes[0]?.state).toBe("running");
    expect(data.indexes[0]?.cost).toBe("1000");
    expect(data.indexes[0]?.stocks).toHaveLength(2);
    expect(data.stocks).toHaveLength(2);
  });

  it("returns null for value when price is missing", async () => {
    // Reset giá từ test trước để đảm bảo không có giá nào được cache.
    env.prices.clear();
    const { client, sodexAccountId } = await signedInUser("si-noprice@example.com");
    const userId = (
      await env.pool.query<{ id: string }>("select id from users where email = $1", [
        "si-noprice@example.com",
      ])
    ).rows[0]?.id;
    expect(userId).toBeDefined();
    expect(sodexAccountId).toBeDefined();

    const botId = randomUUID();
    const versionId = randomUUID();
    await env.pool.query(
      "insert into bots (id, user_id, sodex_account_id, strategy, name, market, engine, state) values ($1, $2, $3, 'rebalancing', 'No Price Index', '', 'spot', 'running')",
      [botId, userId, sodexAccountId],
    );
    await env.pool.query(
      "insert into bot_versions (id, bot_id, version, config, param_source, status) values ($1, $2, 1, $3, 'manual', 'active')",
      [versionId, botId, JSON.stringify(STOCK_CONFIG)],
    );
    await env.pool.query("update bots set active_version_id = $1 where id = $2", [
      versionId,
      botId,
    ]);
    // Không set giá.

    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    expect(data.indexes).toHaveLength(1);
    // Không có giá → holdings null price → value null.
    expect(data.indexes[0]?.stocks[0]?.price).toBeNull();
    expect(data.total.value).toBeNull();
    expect(data.total.result).toBeNull();
  });

  it("#632: avg cost from the bot's cost book, put in excludes the unspent buy-plan reserve, next buy from nextBuyAt", async () => {
    env.prices.clear();
    const email = "si-plan@example.com";
    const { client, sodexAccountId } = await signedInUser(email);
    const userId = (
      await env.pool.query<{ id: string }>("select id from users where email = $1", [email])
    ).rows[0]?.id;
    const botId = randomUUID();
    const versionId = randomUUID();
    await env.pool.query(
      "insert into bots (id, user_id, sodex_account_id, strategy, name, market, engine, state) values ($1, $2, $3, 'rebalancing', 'AI leaders', '', 'spot', 'running')",
      [botId, userId, sodexAccountId],
    );
    const config = {
      ...STOCK_CONFIG,
      investment: "250",
      buyPlan: {
        amountPerBuy: "50",
        frequency: "weekly",
        time: "09:00",
        timeZone: "Asia/Ho_Chi_Minh",
        buyCount: 5,
      },
    };
    await env.pool.query(
      "insert into bot_versions (id, bot_id, version, config, param_source, status) values ($1, $2, 1, $3, 'manual', 'active')",
      [versionId, botId, JSON.stringify(config)],
    );
    await env.pool.query("update bots set active_version_id = $1 where id = $2", [
      versionId,
      botId,
    ]);
    const nextBuyAt = Date.UTC(2026, 11, 7, 2, 0);
    // Hai lần mua xong (100 put in), còn 150 reserve; NVDA có sổ giá vốn, AAPL đã bán hết.
    const state = {
      holdings: { NVDA: "0.5", AAPL: "0" },
      cash: "29",
      fees: "0.1",
      cost: { NVDA: "71", AAPL: "0" },
      realized: { NVDA: "0", AAPL: "0" },
      reserve: "150",
      buysDone: 2,
      nextBuyAt,
    };
    await env.pool.query(
      "insert into bot_runtime (bot_id, version_id, state, epoch) values ($1, $2, $3, 1)",
      [botId, versionId, JSON.stringify(state)],
    );
    env.prices.set("vNVDA_vUSDC", { price: "140", at: Date.now() });
    env.prices.set("vAAPL_vUSDC", { price: "220", at: Date.now() });

    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    const idx = data.indexes[0];
    // value = 0.5 × 140 + 29 cash = 99; put in = 250 − 150 = 100.
    expect(idx?.value).toBe("99");
    expect(idx?.cost).toBe("100");
    expect(idx?.result).toBe("-1");
    expect(idx?.nextAction).toEqual({
      type: "buy",
      at: nextBuyAt,
      amount: "50",
      buyNumber: 3,
      buyCount: 5,
      frequency: "weekly",
    });
    const nvda = data.stocks.find((x) => x.ticker === "NVDA");
    expect(nvda?.avgCost).toBe("142");
    expect(nvda?.result).toBe("-1");
    // Không giữ gì → không có giá vốn (Not available), không phải 0.
    expect(data.stocks.find((x) => x.ticker === "AAPL")?.avgCost).toBeNull();
    // Share chỉ tính trên giá trị cổ phiếu (không gồm tiền mặt của bot).
    expect(nvda?.sharePct).toBe(100);
  });

  it("requires authentication", async () => {
    const client = new TestClient(env.app);
    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(401);
  });
});
