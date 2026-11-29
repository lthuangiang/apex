import { randomUUID } from "node:crypto";

import { newListingsResponseSchema, notificationSettingsSchema } from "@drift/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { NewListingsRest } from "../src/modules/us-market/new-listings";
import type { WealthReader } from "../src/modules/us-market/service";

import { signIn, startTestEnv, TestClient, type TestEnv } from "./helpers";

// #618 (DEC-411): `GET /api/v1/markets/new` (bảng "New on SoDEX") và nhóm thông báo `newListings` trong Settings. Bảng
// `new_listings` do scheduler ghi, ở đây seed bằng SQL; REST SoDEX là bản giả đếm lời gọi. Không gọi Wealth.

const np = () => Promise.resolve({ kind: "not_provided" as const, reason: "network" as const });
const wealth: WealthReader = {
  getFunds: np,
  getMarkets: np,
  getTradingStatus: np,
  getPositions: np,
  getPnl: np,
  getInFlight: np,
  getFundDetails: np,
  getRecurringBuys: np,
  getPnlHistory: np,
};

const calls: string[] = [];
const symbol = (name: string, status: "TRADING" | "HALT") => ({
  id: 1n,
  name,
  baseCoin: name,
  quoteCoin: "vUSDC",
  pricePrecision: 2,
  tickSize: "0.01",
  minPrice: "0.01",
  maxPrice: "0",
  quantityPrecision: 3,
  stepSize: "0.001",
  minQuantity: "0.001",
  maxQuantity: "0",
  marketMinQuantity: "0.001",
  marketMaxQuantity: "0",
  minNotional: "5",
  maxNotional: "0",
  status,
});
const rest: NewListingsRest = {
  getSpotSymbols: () => {
    calls.push("symbols:spot");
    return Promise.resolve([symbol("vAVGO_vUSDC", "TRADING"), symbol("vMU_vUSDC", "HALT")]);
  },
  getPerpsSymbols: () => {
    calls.push("symbols:perps");
    return Promise.resolve([
      { ...symbol("ANT-USD", "TRADING"), maxLeverage: 10, fundingInterval: 3600 },
    ]);
  },
  getOrderbook: (_engine, sym) => {
    calls.push(`orderbook:${sym}`);
    return Promise.resolve({
      bids: [
        ["100", "30"],
        ["99", "10"],
      ],
      asks: [["101", "20"]],
    });
  },
};

const state = { usMarket: true, enabled: true };
let env: TestEnv;
beforeAll(async () => {
  env = await startTestEnv({
    usMarket: { enabled: () => state.usMarket, wealth, rest: rest as never },
    newListingsEnabled: () => state.enabled,
  });
});
afterAll(async () => {
  await env.close();
});
beforeEach(async () => {
  state.usMarket = true;
  state.enabled = true;
  calls.length = 0;
  await env.pool.query("delete from new_listings");
  // Bỏ qua cache 30 s của lần gọi trước.
  env.clock.now = new Date(env.clock.now.getTime() + 60_000);
});

const DAY = 86_400_000;
async function seed(row: {
  kind: string;
  symbol: string;
  name?: string | null;
  maxLeverage?: number | null;
  baseline?: boolean;
  listedDaysAgo: number | null;
  present?: boolean;
}) {
  const at = env.clock.now.getTime();
  const listed = row.listedDaysAgo === null ? null : new Date(at - row.listedDaysAgo * DAY);
  await env.pool.query(
    `insert into new_listings (key, kind, symbol, name, status, max_leverage, baseline, first_seen_at,
       first_seen_trading_at, notified_at, last_seen_at, present)
     values ($1, $2, $3, $4, null, $5, $6, $7, $8, $8, $7, $9)`,
    [
      `${row.kind}:${row.symbol}`,
      row.kind,
      row.symbol,
      row.name ?? null,
      row.maxLeverage ?? null,
      row.baseline ?? false,
      new Date(at - 40 * DAY),
      listed,
      row.present ?? true,
    ],
  );
}

async function user(team = false) {
  const client = new TestClient(env.app);
  const email = `nl-${randomUUID()}@example.com`;
  await signIn(env, client, email);
  if (team) await env.pool.query("update users set role = 'team' where email = $1", [email]);
  return client;
}
const get = async (client: TestClient) => {
  const r = await client.request("GET", "/api/v1/markets/new");
  const body: unknown = r.statusCode === 200 ? r.json() : null;
  return { status: r.statusCode, body };
};

describe("GET /api/v1/markets/new", () => {
  it("lists new assets of the last 30 days, newest first, with the live order book", async () => {
    await seed({ kind: "spot", symbol: "vAVGO_vUSDC", listedDaysAgo: 0 });
    await seed({ kind: "fund", symbol: "fund-ant", name: "ANT Believers Index", listedDaysAgo: 4 });
    await seed({ kind: "perps", symbol: "ANT-USD", maxLeverage: 10, listedDaysAgo: 5 });
    await seed({ kind: "spot", symbol: "vMU_vUSDC", listedDaysAgo: 6 });
    // Không hiện: dòng mốc, quá 30 ngày, không còn trên SoDEX, chưa từng giao dịch.
    await seed({ kind: "spot", symbol: "vNVDA_vUSDC", baseline: true, listedDaysAgo: 1 });
    await seed({ kind: "perps", symbol: "OLD-USD", listedDaysAgo: 31 });
    await seed({ kind: "perps", symbol: "GONE-USD", listedDaysAgo: 2, present: false });
    await seed({ kind: "perps", symbol: "WAIT-USD", listedDaysAgo: null });

    const r = await get(await user());
    expect(r.status).toBe(200);
    const body = newListingsResponseSchema.parse(r.body);
    expect(body.windowDays).toBe(30);
    expect(body.items.map((i) => i.symbol)).toEqual([
      "vAVGO_vUSDC",
      "fund-ant",
      "ANT-USD",
      "vMU_vUSDC",
    ]);
    const [avgo, fund, ant, mu] = body.items;
    expect(avgo).toMatchObject({
      kind: "spot",
      what: "spot_stock",
      name: "Broadcom",
      action: "add_to_index",
      bookStatus: "trading",
    });
    expect(avgo?.depth).toMatchObject({ bidsNotional: "3990", asksNotional: "2020" });
    expect(fund).toMatchObject({
      what: "fund",
      name: "ANT Believers Index",
      action: "invest",
      bookStatus: null,
      depth: null,
    });
    expect(ant).toMatchObject({
      what: "perps",
      name: "Anthropic",
      maxLeverage: 10,
      action: "start_bot",
      bookStatus: "trading",
    });
    // HALT: trạng thái từ symbol, không đọc sổ.
    expect(mu).toMatchObject({ bookStatus: "halted", depth: null });
    expect(calls).not.toContain("orderbook:vMU_vUSDC");
    expect(calls.filter((c) => c.startsWith("orderbook:")).sort()).toEqual([
      "orderbook:ANT-USD",
      "orderbook:vAVGO_vUSDC",
    ]);
  });

  it("nothing new: empty list, no SoDEX read", async () => {
    await seed({ kind: "spot", symbol: "vNVDA_vUSDC", baseline: true, listedDaysAgo: 1 });
    const body = newListingsResponseSchema.parse((await get(await user())).body);
    expect(body.items).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("US Market off: 404", async () => {
    state.usMarket = false;
    expect((await get(await user())).status).toBe(404);
  });

  it("needs sign-in", async () => {
    const r = await new TestClient(env.app).request("GET", "/api/v1/markets/new");
    expect(r.statusCode).toBe(401);
  });
});

describe("newListings notification group", () => {
  const groups = async (client: TestClient) =>
    notificationSettingsSchema.parse(
      (await client.request("GET", "/api/v1/notifications/settings")).json(),
    ).groups;

  it("switch on: in-app and Telegram on, email off; can be turned off", async () => {
    const c = await user();
    expect((await groups(c)).find((g) => g.group === "newListings")).toMatchObject({
      in_app: true,
      email: false,
      telegram: true,
    });
    const put = await c.request("PUT", "/api/v1/notifications/settings", {
      body: { group: "newListings", channel: "telegram", enabled: false },
    });
    expect(put.statusCode).toBeLessThan(300);
    expect((await groups(c)).find((g) => g.group === "newListings")?.telegram).toBe(false);
  });

  it("switch off: hidden for regular users, the team still sees it", async () => {
    state.enabled = false;
    const c = await user();
    expect((await groups(c)).map((g) => g.group)).not.toContain("newListings");
    const put = await c.request("PUT", "/api/v1/notifications/settings", {
      body: { group: "newListings", channel: "in_app", enabled: false },
    });
    expect(put.statusCode).toBe(403);
    expect((await groups(await user(true))).map((g) => g.group)).toContain("newListings");
  });
});
