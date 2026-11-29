import {
  createDb,
  newListings,
  notificationSettings,
  outbox,
  runMigrations,
  users,
  type Db,
} from "@drift/db";
import { AppError, ErrorCode, type WealthFund } from "@drift/shared";
import type { Orderbook, PerpsSymbol, SpotSymbol, WealthReadResult } from "@drift/sodex";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runNewListingsTick, type NewListingsJobDeps } from "../src/new-listings/job";

// #618 (DEC-411): job radar tài sản mới trên Postgres thật (Testcontainers, CI). SoDEX REST và Wealth là bản giả đếm
// lời gọi. Không địa chỉ ví nào.

let container: StartedPostgreSqlContainer;
let db: Db;
let pool: ReturnType<typeof createDb>["pool"];

const base = {
  id: 1n,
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
};
const spot = (name: string, status: "TRADING" | "HALT" = "TRADING"): SpotSymbol => ({
  ...base,
  name,
  baseCoin: name.split("_")[0] ?? name,
  quoteCoin: "vUSDC",
  status,
});
const perp = (name: string, status: "TRADING" | "HALT" = "TRADING"): PerpsSymbol => ({
  ...base,
  name,
  status,
  maxLeverage: 10,
  fundingInterval: 3600,
});
const fund = (fundId: string, name: string, spotSymbol?: string): WealthFund => ({
  fundId,
  name,
  fundType: spotSymbol === undefined ? "escrow_vault" : "clob",
  fundStatus: "live",
  iconUrl: null,
  tagline: null,
  nav: null,
  aum: null,
  asOf: null,
  ...(spotSymbol === undefined ? {} : { spot: { symbol: spotSymbol } }),
});

const BOOK: Orderbook = { bids: [["100", "42"]], asks: [["100", "39"]] };
const state = {
  now: new Date("2026-11-29T08:00:00Z"),
  spot: [] as SpotSymbol[],
  perps: [] as PerpsSymbol[],
  funds: { kind: "ok", data: [] } as WealthReadResult<WealthFund[]>,
  spotError: null as Error | null,
  book: BOOK,
  calls: [] as string[],
  warns: [] as string[],
};

const rest: NewListingsJobDeps["rest"] = {
  getSpotSymbols: () => {
    state.calls.push("symbols:spot");
    return state.spotError === null ? Promise.resolve(state.spot) : Promise.reject(state.spotError);
  },
  getPerpsSymbols: () => {
    state.calls.push("symbols:perps");
    return Promise.resolve(state.perps);
  },
  getOrderbook: (_engine, symbol) => {
    state.calls.push(`orderbook:${symbol}`);
    return Promise.resolve(state.book);
  },
};
const wealth: NewListingsJobDeps["wealth"] = {
  getFunds: () => {
    state.calls.push("funds");
    return Promise.resolve(state.funds);
  },
};
const tick = (enabled = true) =>
  runNewListingsTick({
    db,
    now: () => state.now,
    rest,
    wealth,
    enabled,
    log: { warn: (_o, msg) => state.warns.push(msg) },
  });

interface Notify {
  userId: string;
  type: string;
  data: Record<string, unknown>;
  dedupeKey: string;
}
const queued = async (): Promise<Notify[]> =>
  (await db.select().from(outbox).where(eq(outbox.topic, "jobs.notify"))).map(
    (o) => o.payload as Notify,
  );
const row = async (key: string) =>
  (await db.select().from(newListings).where(eq(newListings.key, key)))[0];

let n = 0;
async function person(role: "user" | "team" = "user") {
  n += 1;
  const [u] = await db
    .insert(users)
    .values({ email: `nl${String(n)}@x.test`, role })
    .returning();
  return u?.id ?? "";
}
const later = (minutes: number) => {
  state.now = new Date(state.now.getTime() + minutes * 60_000);
};

beforeAll(async () => {
  container = await new PostgreSqlContainer("timescale/timescaledb:2.16.1-pg16").start();
  await runMigrations(container.getConnectionUri());
  ({ db, pool } = createDb(container.getConnectionUri()));
});
afterAll(async () => {
  await pool.end();
  await container.stop();
});
beforeEach(async () => {
  await db.delete(outbox);
  await db.delete(newListings);
  await db.delete(notificationSettings);
  await db.delete(users);
  state.now = new Date("2026-11-29T08:00:00Z");
  state.spot = [spot("vNVDA_vUSDC"), spot("vLTC_vUSDC")];
  state.perps = [perp("BTC-USD")];
  state.funds = { kind: "ok", data: [fund("fund-a", "Sample Fund A")] };
  state.spotError = null;
  state.calls = [];
  state.warns = [];
});

describe("new listings job", () => {
  it("first pass only records a baseline, no notification", async () => {
    await person();
    const r = await tick();
    expect(r.baselined.sort()).toEqual(["fund", "perps", "spot"]);
    expect(r.queued).toBe(0);
    expect(await queued()).toEqual([]);
    expect(await row("spot:vNVDA_vUSDC")).toMatchObject({
      baseline: true,
      firstSeenTradingAt: null,
    });
    // Lượt sau không có gì mới: vẫn không báo.
    later(15);
    expect((await tick()).queued).toBe(0);
  });

  it("a new market sends exactly one notification per recipient, with the order book", async () => {
    const a = await person();
    const b = await person();
    await tick();
    later(15);
    state.spot = [...state.spot, spot("vAVGO_vUSDC")];
    const r = await tick();
    expect(r.notices).toBe(1);
    const q = await queued();
    expect(q.map((x) => x.userId).sort()).toEqual([a, b].sort());
    expect(q[0]).toMatchObject({
      type: "new_listing",
      dedupeKey: "nl:spot:vAVGO_vUSDC",
      data: {
        kind: "spot",
        symbol: "vAVGO_vUSDC",
        name: "Broadcom",
        maxLeverage: null,
        depth: { bidsNotional: "4200", asksNotional: "3900" },
        listedAt: state.now.toISOString(),
      },
    });
    expect(await row("spot:vAVGO_vUSDC")).toMatchObject({
      baseline: false,
      firstSeenTradingAt: state.now,
      notifiedAt: state.now,
    });
    // Dedupe: lượt sau cùng danh sách không báo lại.
    later(15);
    expect((await tick()).queued).toBe(0);
    expect(await queued()).toHaveLength(2);
  });

  it("HALT then TRADING: Listed is when it starts trading; one notification then", async () => {
    await person();
    await tick();
    later(15);
    state.perps = [...state.perps, perp("ANT-USD", "HALT")];
    expect((await tick()).notices).toBe(0);
    expect(await row("perps:ANT-USD")).toMatchObject({ firstSeenTradingAt: null, status: "HALT" });
    expect(state.calls).not.toContain("orderbook:ANT-USD");
    later(60);
    const listedAt = state.now;
    state.perps = [perp("BTC-USD"), perp("ANT-USD")];
    expect((await tick()).notices).toBe(1);
    expect(await row("perps:ANT-USD")).toMatchObject({ firstSeenTradingAt: listedAt });
    const [n0] = await queued();
    expect(n0?.data).toMatchObject({ kind: "perps", name: "Anthropic", maxLeverage: 10 });
    expect(n0?.data.listedAt).toBe(listedAt.toISOString());
    // HALT rồi TRADING lại: không báo lại.
    later(15);
    state.perps = [perp("BTC-USD"), perp("ANT-USD", "HALT")];
    await tick();
    later(15);
    state.perps = [perp("BTC-USD"), perp("ANT-USD")];
    await tick();
    expect(await queued()).toHaveLength(1);
  });

  it("a new Wealth fund is reported without an order book; its spot pair is not reported twice", async () => {
    await person();
    await tick();
    later(15);
    state.funds = {
      kind: "ok",
      data: [fund("fund-a", "Sample Fund A"), fund("fund-b", "New Fund B", "vNFB_vUSDC")],
    };
    state.spot = [...state.spot, spot("vNFB_vUSDC")];
    const r = await tick();
    expect(r.notices).toBe(1);
    const [x] = await queued();
    expect(x?.data).toMatchObject({
      kind: "fund",
      symbol: "fund-b",
      name: "New Fund B",
      depth: null,
    });
    expect(await row("spot:vNFB_vUSDC")).toBeUndefined();
  });

  it("funds unreadable: a new non-stock spot pair waits for the next pass (could be a fund token)", async () => {
    await person();
    await tick();
    later(15);
    state.funds = { kind: "not_provided", reason: "budget" };
    state.spot = [...state.spot, spot("vNEW_vUSDC"), spot("vAVGO_vUSDC")];
    const r = await tick();
    expect(r.skipped).toContainEqual({ kind: "fund", reason: "budget" });
    // Cổ phiếu đã biết thì báo; cặp lạ đợi.
    expect((await queued()).map((q) => q.data.symbol)).toEqual(["vAVGO_vUSDC"]);
    expect(await row("spot:vNEW_vUSDC")).toBeUndefined();
    later(15);
    state.funds = { kind: "ok", data: [fund("fund-a", "Sample Fund A")] };
    await tick();
    expect((await queued()).map((q) => q.data.symbol).sort()).toEqual([
      "vAVGO_vUSDC",
      "vNEW_vUSDC",
    ]);
  });

  it("a user who turned the group off on every channel gets nothing", async () => {
    const on = await person();
    const off = await person();
    await db.insert(notificationSettings).values([
      { userId: off, type: "newListings", channel: "in_app", enabled: false },
      { userId: off, type: "newListings", channel: "telegram", enabled: false },
    ]);
    await tick();
    later(15);
    state.perps = [...state.perps, perp("NEW-USD")];
    await tick();
    expect((await queued()).map((q) => q.userId)).toEqual([on]);
  });

  it("switch off: only team members are notified", async () => {
    await person();
    const team = await person("team");
    await tick(false);
    later(15);
    state.perps = [...state.perps, perp("NEW-USD")];
    await tick(false);
    expect((await queued()).map((q) => q.userId)).toEqual([team]);
  });

  it("rate limited: the kind is skipped, no rows touched, no error", async () => {
    await person();
    await tick();
    later(15);
    state.spotError = new AppError(ErrorCode.rateLimited, "SoDEX rate limit reached", {
      retryAfterMs: 1000,
    });
    state.perps = [...state.perps, perp("NEW-USD")];
    const r = await tick();
    expect(r.skipped).toContainEqual({ kind: "spot", reason: "budget" });
    expect(r.notices).toBe(1);
    expect(await row("spot:vNVDA_vUSDC")).toMatchObject({ present: true });
  });

  it("flood guard: too many new assets at once are recorded without notifications", async () => {
    await person();
    await tick();
    later(15);
    state.perps = [
      ...state.perps,
      ...Array.from({ length: 11 }, (_, i) => perp(`N${String(i)}-USD`)),
    ];
    const r = await tick();
    expect(r.flood).toBe(true);
    expect(await queued()).toEqual([]);
    expect(state.calls.filter((c) => c.startsWith("orderbook:"))).toEqual([]);
    expect(await row("perps:N0-USD")).toMatchObject({ notifiedAt: state.now, baseline: false });
    expect(state.warns).toHaveLength(1);
  });
});
