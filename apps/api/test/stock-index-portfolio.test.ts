import { randomUUID } from "node:crypto";

import { stockIndexPortfolioResponseSchema } from "@drift/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { belowMinOrderOf } from "../src/modules/portfolio/stock-indexes";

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
  // Market spot của các mã trong test (DEC-417: `spotNow` map market → baseCoin qua /spot/markets/symbols, có cache).
  env.sodex.addSpotSymbol("vNVDA_vUSDC", "vNVDA");
  env.sodex.addSpotSymbol("vAAPL_vUSDC", "vAAPL");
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

  it("#634: paper bots are left out; stopped bots go to their own list, not the totals or look-through", async () => {
    env.prices.clear();
    const email = "si-modes@example.com";
    const { client, sodexAccountId } = await signedInUser(email);
    const userId = (
      await env.pool.query<{ id: string }>("select id from users where email = $1", [email])
    ).rows[0]?.id;
    async function bot(
      name: string,
      botState: string,
      opts: { mode?: string; closeOnStop?: boolean; holdings?: Record<string, string> } = {},
    ): Promise<string> {
      const botId = randomUUID();
      const versionId = randomUUID();
      await env.pool.query(
        "insert into bots (id, user_id, sodex_account_id, strategy, name, market, engine, state, mode, close_on_stop) values ($1, $2, $3, 'rebalancing', $4, '', 'spot', $5, $6, $7)",
        [
          botId,
          userId,
          sodexAccountId,
          name,
          botState,
          opts.mode ?? "live",
          opts.closeOnStop ?? false,
        ],
      );
      await env.pool.query(
        "insert into bot_versions (id, bot_id, version, config, param_source, status) values ($1, $2, 1, $3, 'manual', 'active')",
        [versionId, botId, JSON.stringify({ ...STOCK_CONFIG, investment: "100" })],
      );
      await env.pool.query("update bots set active_version_id = $1 where id = $2", [
        versionId,
        botId,
      ]);
      const state = { holdings: opts.holdings ?? { NVDA: "0.5", AAPL: "0" }, cash: "10" };
      await env.pool.query(
        "insert into bot_runtime (bot_id, version_id, state, epoch) values ($1, $2, $3, 1)",
        [botId, versionId, JSON.stringify(state)],
      );
      return botId;
    }
    await bot("Live running", "running");
    await bot("Selling", "stopping", { closeOnStop: true });
    await bot("Paper", "running", { mode: "paper" });
    const stoppedId = await bot("Stopped holding", "stopped", {
      holdings: { NVDA: "0.5", AAPL: "0.1" },
    });
    await bot("Stopped sold", "stopped", { holdings: { NVDA: "0", AAPL: "0" } });
    await env.pool.query(
      "insert into bot_events (id, bot_id, type, decision, why, occurred_at) values (gen_random_uuid(), $1, 'state', 'Stopped', 'STOPPED_BY_USER', $2::timestamptz)",
      [stoppedId, "2026-11-30T05:00:00.000Z"],
    );
    env.prices.set("vNVDA_vUSDC", { price: "100", at: Date.now() });
    env.prices.set("vAAPL_vUSDC", { price: "200", at: Date.now() });

    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    // Paper không bao giờ xuất hiện (quy tắc 2); stopped không nằm trong `indexes`.
    expect(data.indexes.map((i) => i.name).sort()).toEqual(["Live running", "Selling"]);
    expect(data.indexes.find((i) => i.name === "Selling")?.selling).toBe(true);
    expect(data.indexes.find((i) => i.name === "Live running")?.selling).toBe(false);
    // Tổng chỉ gồm hai bot đang theo dõi: mỗi bot 0.5 × 100 + 10 cash = 60; put in 100 mỗi bot.
    expect(data.total.value).toBe("120");
    expect(data.total.cost).toBe("200");
    expect(data.total.result).toBe("-80");
    // Look-through: NVDA 0.5 + 0.5 (không gồm 0.5 của bot đã dừng), AAPL không gồm 0.1 của bot đã dừng.
    expect(data.stocks.find((x) => x.ticker === "NVDA")?.quantity).toBe("1");
    expect(data.stocks.find((x) => x.ticker === "AAPL")?.quantity).toBe("0");
    expect(data.stocks.flatMap((x) => x.inIndexes)).not.toContain("Stopped holding");
    const stopped = [...data.stopped].sort((a, b) => a.name.localeCompare(b.name));
    expect(stopped).toEqual([
      expect.objectContaining({
        botId: stoppedId,
        name: "Stopped holding",
        tickers: ["NVDA", "AAPL"],
        stoppedAt: "2026-11-30T05:00:00.000Z",
        holdingsAtStop: 2,
      }),
      expect.objectContaining({ name: "Stopped sold", stoppedAt: null, holdingsAtStop: 0 }),
    ]);
  });

  it("#634: only stopped bots → no indexes, stopped list filled", async () => {
    env.prices.clear();
    const email = "si-only-stopped@example.com";
    const { client, sodexAccountId } = await signedInUser(email);
    const userId = (
      await env.pool.query<{ id: string }>("select id from users where email = $1", [email])
    ).rows[0]?.id;
    const botId = randomUUID();
    const versionId = randomUUID();
    await env.pool.query(
      "insert into bots (id, user_id, sodex_account_id, strategy, name, market, engine, state) values ($1, $2, $3, 'rebalancing', 'Done', '', 'spot', 'stopped')",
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
    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    expect(data.indexes).toHaveLength(0);
    expect(data.stocks).toHaveLength(0);
    expect(data.total.value).toBeNull();
    expect(data.stopped.map((x) => x.name)).toEqual(["Done"]);
    expect(data.stopped[0]?.holdingsAtStop).toBe(0);
  });

  /** Bot Stock Index với config / state tuỳ chọn; trả id. */
  async function insertBot(
    userId: string | undefined,
    sodexAccountId: string | undefined,
    name: string,
    botState: string,
    config: Record<string, unknown>,
    state: Record<string, unknown> | null,
  ): Promise<string> {
    const botId = randomUUID();
    const versionId = randomUUID();
    await env.pool.query(
      "insert into bots (id, user_id, sodex_account_id, strategy, name, market, engine, state) values ($1, $2, $3, 'rebalancing', $4, '', 'spot', $5)",
      [botId, userId, sodexAccountId, name, botState],
    );
    await env.pool.query(
      "insert into bot_versions (id, bot_id, version, config, param_source, status) values ($1, $2, 1, $3, 'manual', 'active')",
      [versionId, botId, JSON.stringify(config)],
    );
    await env.pool.query("update bots set active_version_id = $1 where id = $2", [
      versionId,
      botId,
    ]);
    if (state !== null) {
      await env.pool.query(
        "insert into bot_runtime (bot_id, version_id, state, epoch) values ($1, $2, $3, 1)",
        [botId, versionId, JSON.stringify(state)],
      );
    }
    return botId;
  }
  const userIdOf = async (email: string) =>
    (await env.pool.query<{ id: string }>("select id from users where email = $1", [email])).rows[0]
      ?.id;

  it("DEC-417: stopped index lists its stocks at stop with the real Spot balance, still not in totals", async () => {
    env.prices.clear();
    const email = "si-stopped-spot@example.com";
    const { client, sodexAccountId } = await signedInUser(email);
    const userId = await userIdOf(email);
    await insertBot(userId, sodexAccountId, "Running", "running", STOCK_CONFIG, {
      holdings: { NVDA: "1", AAPL: "1" },
      cash: "5",
      fees: "0.5",
    });
    await insertBot(
      userId,
      sodexAccountId,
      "Tech Core",
      "stopped",
      { ...STOCK_CONFIG, investment: "100" },
      {
        holdings: { NVDA: "0.5", AAPL: "0.1" },
        cash: "0.42",
        fees: "0.2",
        cost: { NVDA: "48", AAPL: "21" },
        rebalances: 2,
        lastRebalanceAt: Date.UTC(2026, 10, 28, 14, 0),
      },
    );
    // Người dùng đã bán một phần NVDA trên SoDEX; không còn dòng vAAPL = số dư thật 0.
    env.sodex.setHistory(ADDRESS, {
      spotBalances: [
        { coin: "vUSDC", total: "10", locked: "0" },
        { coin: "vNVDA", total: "0.3", locked: "0" },
      ],
    });
    env.prices.set("vNVDA_vUSDC", { price: "100", at: Date.now() });
    env.prices.set("vAAPL_vUSDC", { price: "200", at: Date.now() });

    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    // Tổng chỉ gồm bot đang chạy: 100 + 200 + 5 cash (DEC-414 giữ phần này).
    expect(data.total.value).toBe("305");
    expect(data.stocks.find((x) => x.ticker === "NVDA")?.quantity).toBe("1");
    const stopped = data.stopped[0];
    expect(stopped?.name).toBe("Tech Core");
    expect(stopped?.stocks).toEqual([
      {
        ticker: "NVDA",
        holding: "0.5",
        targetPct: 50,
        avgCost: "96",
        costHeld: "48",
        price: "100",
        value: "50",
        spotNow: "0.3",
        belowMinOrder: false,
      },
      {
        ticker: "AAPL",
        holding: "0.1",
        targetPct: 50,
        avgCost: "210",
        costHeld: "21",
        price: "200",
        value: "20",
        spotNow: "0",
        belowMinOrder: null,
      },
    ]);
    expect(stopped?.cash).toBe("0.42");
    expect(stopped?.lastRebalanceAt).toBe("2026-11-28T14:00:00.000Z");
    expect(stopped?.rules).toEqual({
      rebalanceWhen: "threshold",
      thresholdPct: 5,
      schedule: null,
      buyPlan: null,
      reserve: null,
    });
  });

  it("#647: a Spot remainder below SoDEX's minimum order is flagged belowMinOrder", async () => {
    env.prices.clear();
    const email = "si-stopped-dust@example.com";
    const { client, sodexAccountId } = await signedInUser(email);
    await insertBot(await userIdOf(email), sodexAccountId, "Dust", "stopped", STOCK_CONFIG, {
      holdings: { NVDA: "0.5", AAPL: "0.1" },
      cash: "0.1",
    });
    // Mock: minQuantity 0.0001, minNotional 5. NVDA 0.001 × 100 = 0.1 < 5 → không bán được; AAPL có số dư nhưng chưa
    // có giá → không biết (null).
    env.sodex.setHistory(ADDRESS, {
      spotBalances: [
        { coin: "vNVDA", total: "0.001", locked: "0" },
        { coin: "vAAPL", total: "0.1", locked: "0" },
      ],
    });
    env.prices.set("vNVDA_vUSDC", { price: "100", at: Date.now() });
    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    const stocks = data.stopped[0]?.stocks ?? [];
    expect(stocks.map((x) => [x.ticker, x.spotNow, x.belowMinOrder])).toEqual([
      ["NVDA", "0.001", true],
      ["AAPL", "0.1", null],
    ]);
  });

  it("DEC-417: Spot balance read failure → spotNow null (Not available), never 0", async () => {
    env.prices.clear();
    const email = "si-stopped-fail@example.com";
    const client = new TestClient(env.app);
    await signIn(env, client, email);
    // Địa chỉ không có trên SoDEX mock → đọc số dư lỗi.
    const { rows } = await env.pool.query<{ id: string }>(
      "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), (select id from users where email = $1), $2, $3, 'mainnet', 'connected') returning id",
      [email, "0x000000000000000000000000000000000000dEaD", 7],
    );
    await insertBot(await userIdOf(email), rows[0]?.id, "Gone", "stopped", STOCK_CONFIG, {
      holdings: { NVDA: "0.5", AAPL: "0" },
      cash: "1",
    });
    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(200);
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    const stocks = data.stopped[0]?.stocks ?? [];
    expect(stocks.map((x) => [x.ticker, x.holding, x.spotNow, x.belowMinOrder])).toEqual([
      ["NVDA", "0.5", null, null],
      ["AAPL", "0", null, null],
    ]);
    // Không có giá → value null, không phải 0.
    expect(stocks[0]?.value).toBeNull();
  });

  it("DEC-417: running index returns cash, rules with buy plan progress, and lastRebalanceAt only after a real rebalance", async () => {
    env.prices.clear();
    const email = "si-rules@example.com";
    const { client, sodexAccountId } = await signedInUser(email);
    const userId = await userIdOf(email);
    const plan = {
      ...STOCK_CONFIG,
      investment: "50",
      buyPlan: {
        amountPerBuy: "5",
        frequency: "weekly",
        dayOfWeek: 1,
        time: "09:00",
        timeZone: "Asia/Ho_Chi_Minh",
        buyCount: 10,
      },
    };
    // Mới phân bổ lần đầu: state có lastRebalanceAt nhưng rebalances = 0 → không phải "Last rebalance".
    await insertBot(userId, sodexAccountId, "Big Tech", "running", plan, {
      holdings: { NVDA: "0.01", AAPL: "0.01" },
      cash: "0.42",
      fees: "0.03",
      reserve: "40",
      buysDone: 2,
      rebalances: 0,
      lastRebalanceAt: Date.UTC(2026, 10, 28, 14, 0),
    });
    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    const idx = data.indexes[0];
    expect(idx?.cash).toBe("0.42");
    expect(idx?.lastRebalanceAt).toBeNull();
    expect(idx?.rules).toEqual({
      rebalanceWhen: "threshold",
      thresholdPct: 5,
      schedule: null,
      buyPlan: {
        amount: "5",
        frequency: "weekly",
        dayOfWeek: 1,
        dayOfMonth: null,
        time: "09:00",
        timeZone: "Asia/Ho_Chi_Minh",
        buyCount: 10,
        buysDone: 2,
      },
      reserve: "40",
    });
  });

  it("DEC-417: activity lists index lifecycle and buy lines from the bot log, newest first, with the buy amount", async () => {
    env.prices.clear();
    const email = "si-activity@example.com";
    const { client, sodexAccountId } = await signedInUser(email);
    const userId = await userIdOf(email);
    const botId = await insertBot(userId, sodexAccountId, "Big Tech", "stopped", STOCK_CONFIG, {
      holdings: { NVDA: "0", AAPL: "0" },
    });
    const ev = (type: string, decision: string, why: string | null, at: string) =>
      env.pool.query(
        "insert into bot_events (id, bot_id, type, decision, why, occurred_at) values (gen_random_uuid(), $1, $2, $3, $4, $5::timestamptz)",
        [botId, type, decision, why, at],
      );
    await ev("state", "Running", null, "2026-11-20T01:00:00.000Z");
    await ev(
      "decision",
      "Initial allocation",
      "Bought each target weight.",
      "2026-11-20T01:01:00.000Z",
    );
    await ev(
      "decision",
      "Buy 2 of 10 done",
      "4.98 vUSDC across 2 stocks.",
      "2026-11-27T02:00:00.000Z",
    );
    // Không phải dòng Activity: chờ lệnh, cảnh báo.
    await ev("decision", "Waiting: earlier order", "x", "2026-11-28T00:00:00.000Z");
    await ev("state", "Stopped", "STOPPED_BY_USER", "2026-11-30T18:22:00.000Z");

    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    const data = stockIndexPortfolioResponseSchema.parse(res.json());
    expect(data.activity.map((a) => [a.kind, a.at, a.amount, a.name])).toEqual([
      ["stopped", "2026-11-30T18:22:00.000Z", null, "Big Tech"],
      ["buy", "2026-11-27T02:00:00.000Z", "4.98", "Big Tech"],
      ["initial", "2026-11-20T01:01:00.000Z", null, "Big Tech"],
      ["running", "2026-11-20T01:00:00.000Z", null, "Big Tech"],
    ]);
  });

  it("DEC-417: old clients' payload (no new fields) still parses with null defaults", () => {
    const parsed = stockIndexPortfolioResponseSchema.parse({
      indexes: [
        {
          botId: randomUUID(),
          name: "Old",
          state: "running",
          stocks: [],
          value: null,
          cost: "0",
          feesTotal: "0",
          result: null,
          nextAction: null,
        },
      ],
      stopped: [
        { botId: randomUUID(), name: "S", tickers: [], stoppedAt: null, holdingsAtStop: 0 },
      ],
      stocks: [],
      total: { value: null, cost: "0", result: null, feesTotal: "0" },
    });
    expect(parsed.indexes[0]).toMatchObject({ cash: null, rules: null, lastRebalanceAt: null });
    expect(parsed.stopped[0]).toMatchObject({ stocks: [], cash: null, rules: null });
    expect(parsed.activity).toEqual([]);
  });

  it("requires authentication", async () => {
    const client = new TestClient(env.app);
    const res = await client.request("GET", "/api/v1/portfolio/stock-indexes");
    expect(res.statusCode).toBe(401);
  });
});

describe("belowMinOrderOf (#647)", () => {
  const rules = { minQuantity: "0.001", minNotional: "5" };
  it("true below minQuantity or minNotional, false when sellable", () => {
    expect(belowMinOrderOf("0.0005", "100000", rules)).toBe(true);
    expect(belowMinOrderOf("0.01", "100", rules)).toBe(true);
    expect(belowMinOrderOf("0.05", "100", rules)).toBe(false);
    expect(belowMinOrderOf("0.001", "5000", rules)).toBe(false);
  });
  it("null when the balance is 0 or the balance, price or rules are unknown", () => {
    expect(belowMinOrderOf("0", "100", rules)).toBeNull();
    expect(belowMinOrderOf(null, "100", rules)).toBeNull();
    expect(belowMinOrderOf("0.01", null, rules)).toBeNull();
    expect(belowMinOrderOf("0.01", "100", undefined)).toBeNull();
  });
});
