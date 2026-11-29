import type { Db } from "@drift/db";
import { AppError, ErrorCode, WEALTH_BUSY_REASON } from "@drift/shared";
import {
  ipBucket,
  MemoryRateLimitStore,
  WealthReadClient,
  type WealthReadResult,
  type WealthUsage,
} from "@drift/sodex";
import { describe, expect, it } from "vitest";

import { loadApiConfig } from "../src/config";
import {
  createUsMarketService,
  WEALTH_FUNDS_CACHE_MS,
  WEALTH_MARKETS_CACHE_MS,
  WEALTH_ME_CACHE_MS,
  WEALTH_STALE_MAX_MS,
  WEALTH_TRADING_STATUS_CACHE_MS,
  type UsMarketRest,
  type WealthReader,
} from "../src/modules/us-market/service";

// #608: ngân sách đọc SoDEX Wealth. Không cần DB (master wallet qua `addressOf`), đồng hồ giả, client Wealth thật trên
// store bộ nhớ (cùng trần + bucket IP như prod), `fetch` giả đếm lời gọi. Địa chỉ ví là địa chỉ giả.

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
/** Như PM đọc trên prod: 4 quỹ vault + 2 token quỹ trên sổ spot. */
const VAULTS = ["V1", "V2", "V3", "V4"];
const TOKENS = ["T1", "T2"];

function clock(startMs = Date.parse("2026-11-28T00:00:00Z")) {
  const state = { ms: startMs };
  return {
    state,
    now: () => new Date(state.ms),
    ms: () => state.ms,
    advance: (ms: number) => {
      state.ms += ms;
    },
  };
}

const rest: UsMarketRest = {
  getSpotSymbols: () => Promise.resolve([]),
  getPerpsSymbols: () => Promise.resolve([]),
  getTickers: () => Promise.resolve([]),
  getOrderbook: () => Promise.resolve({ bids: [["90", "1"]], asks: [["91", "1"]] }),
};

const fundsPayload = [
  ...VAULTS.map((id) => ({ fundId: id, name: id, fundType: "escrow_vault", fundStatus: "live" })),
  ...TOKENS.map((id) => ({
    fundId: id,
    name: id,
    fundType: "clob",
    fundStatus: "live",
    spot: { symbol: `v${id}_vUSDC` },
  })),
];

/** `fetch` giả của gateway Wealth: trả envelope hợp lệ theo đường dẫn, đếm theo loại route. */
function fakeGateway() {
  const counts = new Map<string, number>();
  const fn = (input: string): Promise<Response> => {
    const path = new URL(input).pathname.replace("/api/v1/wealth/", "");
    const kind = path.startsWith("users/")
      ? path.split("/").slice(2).join("/")
      : path.endsWith("/trading-status")
        ? "trading-status"
        : path;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    const data =
      kind === "funds"
        ? fundsPayload
        : kind === "trading-status"
          ? { fundId: path.split("/")[1], channel: "batch" }
          : {};
    return Promise.resolve(new Response(JSON.stringify({ code: 0, data }), { status: 200 }));
  };
  return { fn, counts, total: () => [...counts.values()].reduce((a, b) => a + b, 0) };
}

const noopDb = {} as unknown as Db;
const silentLog = { warn: () => undefined };

function setup(cap: number) {
  const c = clock();
  const gateway = fakeGateway();
  const store = new MemoryRateLimitStore(c.ms);
  const client = new WealthReadClient({
    rateLimit: store,
    egressKey: "test",
    ipBucket: ipBucket(1200),
    maxWeightPerMinute: cap,
    fetch: (input) => gateway.fn(input),
  });
  const addresses = new Map<string, string>([
    ["user-a", WALLET_A],
    ["user-b", WALLET_B],
  ]);
  const service = createUsMarketService({
    db: noopDb,
    now: c.now,
    rest,
    wealth: client,
    log: silentLog,
    addressOf: (userId) => Promise.resolve(addresses.get(userId) ?? null),
  });
  return { c, gateway, client, service };
}

/** Chạy theo nhịp web thật (`queries.ts`): `/markets/us` mỗi 30 s, `/wealth/me` mỗi 90 s, mỗi tab một nhịp riêng. */
async function simulate(
  s: ReturnType<typeof setup>,
  tabs: readonly { user: string; markets: boolean; offsetS: number }[],
  minutes: number,
) {
  const perMinute: WealthUsage[] = [];
  let busy = 0;
  for (let t = 0; t < minutes * 60; t += 1) {
    for (const tab of tabs) {
      const local = t - tab.offsetS;
      if (local < 0) continue;
      if (tab.markets && local % 30 === 0) {
        const m = await s.service.markets();
        if (m.funds.status !== "ok") busy += 1;
      }
      if (local % 90 === 0) {
        try {
          await s.service.wealthMe(tab.user);
        } catch (error) {
          if (error instanceof AppError && error.code === ErrorCode.rateLimited) busy += 1;
          else throw error;
        }
      }
    }
    s.c.advance(1000);
    if ((t + 1) % 60 === 0) perMinute.push(s.client.drainUsage());
  }
  return { perMinute, busy };
}

const DEFAULT_CAP = loadApiConfig({
  DATABASE_URL: "postgres://x",
  API_TOTP_ENC_KEY: Buffer.alloc(32, 1).toString("base64"),
  SMTP_URL: "smtp://x",
  REDIS_URL: "redis://x",
  SIGNER_URL: "https://signer:8090",
  RECO_URL: "http://reco:8095",
  MAIL_FROM: "DeskLabs <no-reply@example.com>",
  SODEX_REST_URL: "https://mainnet-gw.sodex.dev",
  SODEX_WS_URL: "wss://mainnet-gw.sodex.dev/ws",
  SODEX_CHAIN: "mainnet",
  DRIFT_BUILDER_ID: "1645",
}).WEALTH_READ_MAX_WEIGHT_PER_MIN;

describe("Wealth weight budget (#608)", () => {
  it("one person with US Market + My Wealth open for 10 minutes stays under the default cap", async () => {
    const s = setup(DEFAULT_CAP);
    // Tab 1: US Market (sổ lệnh + dải "Your SoDEX Wealth"); tab 2: Portfolio › My Wealth, mở sau 7 s.
    const { perMinute, busy } = await simulate(
      s,
      [
        { user: "user-a", markets: true, offsetS: 0 },
        { user: "user-a", markets: false, offsetS: 7 },
      ],
      10,
    );
    expect(busy).toBe(0);
    expect(perMinute.every((u) => u.deniedCap === 0 && u.deniedIp === 0)).toBe(true);
    const total = perMinute.reduce((a, u) => a + u.weight, 0);
    // 10 phút: funds 2 lần (5 phút) + markets 2 lần (5 phút, #614) + trading-status 4 quỹ × 4 lần (3 phút) + wealth/me
    // 4 lời gọi × 7 lần (90 s).
    expect(s.gateway.counts.get("funds")).toBe(2);
    expect(s.gateway.counts.get("markets")).toBe(2);
    expect(s.gateway.counts.get("trading-status")).toBe(VAULTS.length * 4);
    expect(s.gateway.counts.get("pnl")).toBe(7);
    expect(total).toBe(s.gateway.total() * 20);
    expect(total / 10).toBeLessThan(100);
    expect(Math.max(...perMinute.map((u) => u.weight))).toBeLessThan(DEFAULT_CAP / 2);
  });

  it("two different wallets for 10 minutes also stay under the default cap", async () => {
    const s = setup(DEFAULT_CAP);
    const { perMinute, busy } = await simulate(
      s,
      [
        { user: "user-a", markets: true, offsetS: 0 },
        { user: "user-a", markets: false, offsetS: 7 },
        { user: "user-b", markets: true, offsetS: 13 },
        { user: "user-b", markets: false, offsetS: 41 },
      ],
      10,
    );
    expect(busy).toBe(0);
    expect(perMinute.every((u) => u.deniedCap === 0 && u.deniedIp === 0)).toBe(true);
    // Phần cố định (quỹ, bảng giá, trading-status) không nhân theo số người xem.
    expect(s.gateway.counts.get("funds")).toBe(2);
    expect(s.gateway.counts.get("markets")).toBe(2);
    expect(s.gateway.counts.get("trading-status")).toBe(VAULTS.length * 4);
    expect(Math.max(...perMinute.map((u) => u.weight))).toBeLessThan(DEFAULT_CAP);
  });

  it("keeps the Wealth cache TTLs and a default cap above the old 400", () => {
    expect(WEALTH_FUNDS_CACHE_MS).toBe(5 * 60_000);
    expect(WEALTH_MARKETS_CACHE_MS).toBe(5 * 60_000);
    expect(WEALTH_TRADING_STATUS_CACHE_MS).toBeGreaterThanOrEqual(2 * 60_000);
    expect(WEALTH_TRADING_STATUS_CACHE_MS).toBeLessThanOrEqual(5 * 60_000);
    expect(DEFAULT_CAP).toBeGreaterThan(400);
  });
});

// Reader giả có điều khiển (không qua bucket) cho cache / single-flight / hết ngân sách.
function controlledReader() {
  const calls: string[] = [];
  const budget = new Set<string>();
  const gates: (() => void)[] = [];
  let gated = false;
  const wait = () =>
    gated ? new Promise<void>((resolve) => gates.push(resolve)) : Promise.resolve();
  const answer = async <T>(part: string, data: T): Promise<WealthReadResult<T>> => {
    calls.push(part);
    await wait();
    if (budget.has(part.split(":")[0] ?? part))
      return { kind: "not_provided", reason: "budget", retryAfterMs: 4000, limit: "cap" };
    return { kind: "ok", data };
  };
  const pnl = {
    currency: "USD",
    settledValue: "1",
    totalCost: "1",
    totalPnl: "0",
    totalRealizedPnl: "0",
    totalUnrealizedPnl: "0",
    totalPnl24h: "0",
    inFlightValue: "0",
    totalValue: "1",
    complete: true,
    incompleteFunds: null,
    bridgeStatus: null,
    positions: [],
  };
  const reader: WealthReader = {
    getFunds: () =>
      answer(
        "funds",
        fundsPayload.map((f) => ({
          fundId: f.fundId,
          name: f.name,
          fundType: f.fundType,
          fundStatus: f.fundStatus,
          iconUrl: null,
          tagline: null,
          nav: "1",
          aum: null,
          asOf: null,
          share: null,
          spot: TOKENS.includes(f.fundId)
            ? { symbol: `v${f.fundId}_vUSDC`, symbolId: null, displayName: null, quote: null }
            : null,
        })),
      ),
    getMarkets: () =>
      answer("markets", {
        quotes: [
          {
            fundId: "V1",
            symbol: null,
            fundType: null,
            currency: "USD",
            price: "10",
            prevClose: null,
            changePct: null,
            roi24h: null,
            roi1M: "1.5",
            roi1Y: "12",
            roi3Y: null,
            roiYtd: null,
            roiInception: null,
            dividendYield: "2.95",
            apy24h: null,
            apy7d: "999",
            apy1M: null,
            apy1Y: null,
            marketStatus: "CLOSED",
            asOf: "2026-11-28T00:00:00Z",
            priceSource: "coin_price_1m",
            priceStatus: "ready",
            yieldBasis: null,
            yieldSource: null,
            yieldAsOf: null,
            yieldStatus: null,
          },
        ],
      }),
    getTradingStatus: (fundId) =>
      answer(`trading-status:${fundId}`, {
        fundId,
        channel: "batch",
        closedReason: null,
        nextChannel: null,
        nextChannelAt: null,
        sessionMode: null,
        rfq: null,
        batch: null,
      }),
    getPnl: (a) => answer(`pnl:${a}`, pnl),
    getPositions: (a) =>
      answer(`positions:${a}`, { summary: null, positions: [], bridgeStatus: null }),
    getInFlight: (a) => answer(`in-flight:${a}`, { funds: [], bridgeStatus: null }),
    getFundDetails: (a) =>
      answer(`fund-details:${a}`, { totals: [], entries: [], bridgeStatus: null }),
    getRecurringBuys: (a) => answer(`recurring-buys:${a}`, { availableAssets: null, plans: [] }),
    getPnlHistory: (a) =>
      answer(`pnl-history:${a}`, {
        currency: "USD",
        interval: "1d" as const,
        range: "1M" as const,
        points: [],
        accountingFrom: null,
      }),
  };
  return {
    reader,
    calls,
    budget,
    gate: () => {
      gated = true;
    },
    release: () => {
      gated = false;
      for (const g of gates.splice(0)) g();
    },
  };
}

function controlledSetup() {
  const c = clock();
  const r = controlledReader();
  const service = createUsMarketService({
    db: noopDb,
    now: c.now,
    rest,
    wealth: r.reader,
    log: silentLog,
    addressOf: (userId) => Promise.resolve(userId === "user-a" ? WALLET_A : null),
  });
  const count = (prefix: string) => r.calls.filter((x) => x.startsWith(prefix)).length;
  return { c, r, service, count };
}

describe("Wealth caches (#608)", () => {
  it("fund list cached 5 min and trading-status 3 min, apart from the 30 s order book cycle", async () => {
    const { c, service, count } = controlledSetup();
    const first = await service.markets();
    expect(first.wealthReadAt).toBe(first.readAt);
    expect(first.wealthStale).toBe(false);
    expect(count("funds")).toBe(1);
    expect(count("trading-status")).toBe(VAULTS.length);

    // Chu kỳ sổ lệnh mới (31 s): không đọc lại Wealth; `wealthReadAt` giữ lúc đọc thật.
    c.advance(31_000);
    const second = await service.markets();
    expect(second.readAt).not.toBe(first.readAt);
    expect(second.wealthReadAt).toBe(first.readAt);
    expect(count("funds")).toBe(1);
    expect(count("trading-status")).toBe(VAULTS.length);

    // Qua 3 phút: chỉ trading-status đọc lại.
    c.advance(WEALTH_TRADING_STATUS_CACHE_MS);
    await service.markets();
    expect(count("funds")).toBe(1);
    expect(count("trading-status")).toBe(VAULTS.length * 2);

    // Qua 5 phút: danh sách quỹ đọc lại.
    c.advance(WEALTH_FUNDS_CACHE_MS);
    await service.markets();
    expect(count("funds")).toBe(2);
  });

  it("/wealth/me reuses the cached fund list", async () => {
    const { service, count } = controlledSetup();
    await service.markets();
    const me = await service.wealthMe("user-a");
    expect(me.status).toBe("ok");
    expect(count("funds")).toBe(1);
    expect(count("pnl:")).toBe(1);
  });

  it("concurrent reads of the same key call SoDEX once (single-flight)", async () => {
    const { r, service, count } = controlledSetup();
    r.gate();
    const pending = Promise.all([
      service.markets(),
      service.markets(),
      service.wealthMe("user-a"),
      service.wealthMe("user-a"),
    ]);
    // Cho các lời gọi xếp hàng rồi mới thả.
    await new Promise((resolve) => setTimeout(resolve, 10));
    r.release();
    await pending;
    expect(count("funds")).toBe(1);
    expect(count("trading-status")).toBe(VAULTS.length);
    expect(count("pnl:")).toBe(1);
    expect(count("positions:")).toBe(1);
  });

  it("out of budget: /markets/us keeps the last fund data with its real read time; Anthropic block still there", async () => {
    const { c, r, service } = controlledSetup();
    const first = await service.markets();
    if (first.funds.status !== "ok") throw new Error("expected funds");

    r.budget.add("funds");
    r.budget.add("trading-status");
    c.advance(WEALTH_FUNDS_CACHE_MS + 1000);
    const stale = await service.markets();
    expect(stale.anthropic).toHaveLength(first.anthropic.length);
    expect(stale.anthropic[0]?.depth).not.toBeNull();
    expect(stale.funds).toEqual(first.funds);
    expect(stale.fundTokens.status).toBe("ok");
    expect(stale.wealthReadAt).toBe(first.readAt);
    expect(stale.wealthStale).toBe(true);

    // Bản cũ quá `WEALTH_STALE_MAX_MS`: không dùng nữa → not_provided, khối Anthropic vẫn trả.
    c.advance(WEALTH_STALE_MAX_MS);
    const gone = await service.markets();
    expect(gone.funds).toEqual({ status: "not_provided" });
    expect(gone.fundTokens).toEqual({ status: "not_provided" });
    expect(gone.wealthReadAt).toBeUndefined();
    expect(gone.anthropic).toHaveLength(first.anthropic.length);
  });

  it("out of budget with no cache: Wealth parts not_provided, Anthropic block intact", async () => {
    const { r, service } = controlledSetup();
    r.budget.add("funds");
    const body = await service.markets();
    expect(body.funds).toEqual({ status: "not_provided" });
    expect(body.fundTokens).toEqual({ status: "not_provided" });
    expect(body.wealthReadAt).toBeUndefined();
    expect(body.anthropic.length).toBeGreaterThan(0);
    expect(body.anthropic[0]?.depth).not.toBeNull();
  });

  it("trading-status out of budget with no cache: that column is null, fund list still shown", async () => {
    const { r, service } = controlledSetup();
    r.budget.add("trading-status");
    const body = await service.markets();
    if (body.funds.status !== "ok") throw new Error("expected funds");
    expect(body.funds.items.every((f) => f.requests === null)).toBe(true);
    expect(body.wealthReadAt).toBe(body.readAt);
  });

  it("/wealth/me out of budget after a good read: last result with its real readAt; none yet: 429 busy", async () => {
    const { c, r, service } = controlledSetup();
    const first = await service.wealthMe("user-a");
    if (first.status !== "ok") throw new Error("expected ok");

    r.budget.add("pnl");
    c.advance(WEALTH_ME_CACHE_MS + 1000);
    const stale = await service.wealthMe("user-a");
    if (stale.status !== "ok") throw new Error("expected ok");
    expect(stale.readAt).toBe(first.readAt);

    c.advance(WEALTH_STALE_MAX_MS);
    await expect(service.wealthMe("user-a")).rejects.toMatchObject({
      code: ErrorCode.rateLimited,
      details: { reason: WEALTH_BUSY_REASON },
    });
  });
});

describe("Wealth market board cache (#614)", () => {
  it("one read per 5 min, shared by /markets/us and /wealth/me", async () => {
    const { c, service, count } = controlledSetup();
    const m = await service.markets();
    if (m.funds.status !== "ok") throw new Error("expected funds");
    expect(m.funds.items.find((f) => f.fundId === "V1")?.quote).toMatchObject({
      roi1M: "1.5",
      dividendYield: "2.95",
      yield: null,
    });
    const me = await service.wealthMe("user-a");
    expect(me.status).toBe("ok");
    expect(count("markets")).toBe(1);
    c.advance(WEALTH_MARKETS_CACHE_MS - 1000);
    await service.markets();
    await service.wealthMe("user-a");
    expect(count("markets")).toBe(1);
    // Qua 5 phút (và qua chu kỳ 30 s của sổ lệnh): đọc lại.
    c.advance(31_000);
    await service.markets();
    expect(count("markets")).toBe(2);
  });

  it("concurrent reads call /markets once (single-flight)", async () => {
    const { r, service, count } = controlledSetup();
    r.gate();
    const pending = Promise.all([
      service.markets(),
      service.wealthMe("user-a"),
      service.wealthMe("user-a"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    r.release();
    await pending;
    expect(count("markets")).toBe(1);
  });

  it("out of budget: keeps the last board with its real read time and marks it stale", async () => {
    const { c, r, service } = controlledSetup();
    const first = await service.markets();
    r.budget.add("markets");
    // Danh sách quỹ / trading-status vẫn đọc được; chỉ bảng giá hết ngân sách.
    c.advance(WEALTH_MARKETS_CACHE_MS + 1000);
    const stale = await service.markets();
    if (stale.funds.status !== "ok") throw new Error("expected funds");
    expect(stale.funds.items.find((f) => f.fundId === "V1")?.quote?.roi1M).toBe("1.5");
    expect(stale.wealthStale).toBe(true);
    expect(stale.wealthReadAt).toBe(first.readAt);

    // Quá 30 phút: bỏ bản cũ, `quote` null ("Not provided").
    c.advance(WEALTH_STALE_MAX_MS);
    const gone = await service.markets();
    if (gone.funds.status !== "ok") throw new Error("expected funds");
    expect(gone.funds.items.every((f) => f.quote === null)).toBe(true);
  });
});
