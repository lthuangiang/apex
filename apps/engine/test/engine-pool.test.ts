import {
  botEvents,
  botRuntime,
  botVersions,
  bots,
  createDb,
  ondoAccounts,
  orders,
  poolBandHours,
  runMigrations,
  users,
  type Db,
} from "@drift/db";
import { ReasonCode } from "@drift/shared";
import type { OrderIntent, PoolMakerState } from "@drift/strategies";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { Engine, POOL_SAMPLE_MS, type OndoMarketReader } from "../src/engine";
import type {
  AccountRef,
  AmendResult,
  CancelMarketResult,
  CancelResult,
  Gateway,
  LeverageResult,
  LeverageSetting,
  LookupResult,
  ModifyStopResult,
  OndoAccountRef,
  OndoGatewayApi,
  OrderTrade,
  SubmitResult,
} from "../src/gateway";

// Pool Bot (`pool_maker`, DEC-446, DEC-447, P2 #758) trên Ondo: Postgres + Redis thật, Ondo giả (không gọi mạng, không key
// thật). Số market là số tròn tự đặt.

const SHARDS = 4;
const MARKET = "TEST-USD.P";
const rules = { tickSize: "0.01", stepSize: "0.01", minQuantity: "0.01", minNotional: "1" };
const logged: string[] = [];
const keep = (_obj: unknown, msg?: string) => {
  if (typeof msg === "string") logged.push(msg);
};
const log = { info: keep, warn: keep, error: () => undefined };

class FakeSodex implements Gateway {
  readonly received: OrderIntent[] = [];
  submit(_a: AccountRef, list: readonly OrderIntent[]): Promise<SubmitResult[]> {
    this.received.push(...list);
    return Promise.resolve([]);
  }
  cancel(): Promise<CancelResult[]> {
    return Promise.resolve([]);
  }
  modifyStop(): Promise<ModifyStopResult> {
    return Promise.resolve({ outcome: "ok" });
  }
  lookup(): Promise<LookupResult> {
    return Promise.resolve({ status: "not_found" });
  }
  tradesOf(): Promise<OrderTrade[]> {
    return Promise.resolve([]);
  }
  recentTrades(): Promise<(OrderTrade & { clOrdID: string })[]> {
    return Promise.resolve([]);
  }
  readPositions(): Promise<Map<string, { size: string; entryPrice: string }>> {
    return Promise.resolve(new Map<string, { size: string; entryPrice: string }>());
  }
  setLeverage(): Promise<LeverageResult> {
    return Promise.resolve({ outcome: "ok" });
  }
  readLeverage(): Promise<{ setting: LeverageSetting | null; position: LeverageSetting | null }> {
    return Promise.resolve({ setting: null, position: null });
  }
  builderApproved(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

/** Ondo giả: nhớ lệnh, huỷ, sửa giá; vị thế và margin khả dụng đặt được từ test. */
class FakeOndo implements OndoGatewayApi {
  readonly received: OrderIntent[] = [];
  readonly cancelled: string[] = [];
  readonly amends: { clOrdID: string; price?: string }[] = [];
  readonly book = new Map<string, LookupResult>();
  readonly settings = new Map<string, LeverageSetting>();
  readonly marketsCancelled: string[][] = [];
  positions = new Map<string, { size: string; entryPrice: string }>();
  positionsFail = false;
  positionReads = 0;
  available: string | Error = "100000";
  marginReads = 0;
  #n = 0;
  submit(_a: OndoAccountRef, list: readonly OrderIntent[]): Promise<SubmitResult[]> {
    return Promise.resolve(
      list.map((o): SubmitResult => {
        this.received.push(o);
        this.#n += 1;
        const orderId = this.#n.toString(16).padStart(32, "0");
        this.book.set(o.clOrdID, { status: "open", filledQty: "0", avgPrice: null, orderId });
        return { clOrdID: o.clOrdID, outcome: "ok", orderId };
      }),
    );
  }
  cancel(_a: OndoAccountRef, list: readonly { clOrdID: string }[]): Promise<CancelResult[]> {
    this.cancelled.push(...list.map((o) => o.clOrdID));
    return Promise.resolve(list.map((o): CancelResult => ({ clOrdID: o.clOrdID, outcome: "ok" })));
  }
  amend(
    _a: OndoAccountRef,
    o: { clOrdID: string; price?: string; version: number; postOnly: boolean },
  ): Promise<AmendResult> {
    this.amends.push({ clOrdID: o.clOrdID, ...(o.price === undefined ? {} : { price: o.price }) });
    return Promise.resolve({ clOrdID: o.clOrdID, outcome: "ok", version: o.version + 1 });
  }
  modifyStop(): Promise<ModifyStopResult> {
    return Promise.resolve({ outcome: "ok" });
  }
  lookup(_a: OndoAccountRef, o: { clOrdID: string }): Promise<LookupResult> {
    return Promise.resolve(this.book.get(o.clOrdID) ?? { status: "not_found" });
  }
  tradesOf(): Promise<OrderTrade[]> {
    return Promise.resolve([]);
  }
  recentTrades(): Promise<(OrderTrade & { clOrdID: string })[]> {
    return Promise.resolve([]);
  }
  readPositions(): Promise<Map<string, { size: string; entryPrice: string }>> {
    this.positionReads += 1;
    if (this.positionsFail) return Promise.reject(new Error("ondo positions read failed"));
    return Promise.resolve(new Map(this.positions));
  }
  readAvailableMargin(): Promise<string> {
    this.marginReads += 1;
    return this.available instanceof Error
      ? Promise.reject(this.available)
      : Promise.resolve(this.available);
  }
  setLeverage(
    _a: OndoAccountRef,
    input: { market: string; leverage: number; marginMode: "cross" | "isolated" },
  ): Promise<LeverageResult> {
    this.settings.set(input.market, { leverage: input.leverage, marginMode: input.marginMode });
    return Promise.resolve({ outcome: "ok" });
  }
  readLeverage(
    _a: OndoAccountRef,
    market: string,
  ): Promise<{ setting: LeverageSetting | null; position: LeverageSetting | null }> {
    return Promise.resolve({ setting: this.settings.get(market) ?? null, position: null });
  }
  builderApproved(): Promise<boolean> {
    return Promise.resolve(true);
  }
  cancelMarkets(_a: OndoAccountRef, markets: readonly string[]): Promise<CancelMarketResult[]> {
    this.marketsCancelled.push([...markets]);
    return Promise.resolve(markets.map((market) => ({ market, outcome: "ok" as const })));
  }
  openOrders(): Promise<{ clOrdID: string | null; market: string }[]> {
    return Promise.resolve([]);
  }
}

class FakeOndoMarket implements OndoMarketReader {
  top: { bid: string; ask: string; at: number } | null = null;
  last: OndoMarketReader["last"] = () => Promise.resolve(null);
  rules(market: string) {
    return Promise.resolve(market === MARKET ? rules : undefined);
  }
  book() {
    return Promise.resolve(this.top);
  }
  depthTop() {
    return Promise.resolve(null);
  }
  candles() {
    return Promise.resolve([]);
  }
  feed() {
    return Promise.resolve("open" as const);
  }
}

let pg: StartedPostgreSqlContainer;
let redisC: StartedTestContainer;
let db: Db;
let pool: ReturnType<typeof createDb>["pool"];
const redises: Redis[] = [];
const engines: Engine[] = [];
let clock = 1_790_000_000_000;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("timescale/timescaledb:2.16.1-pg16").start();
  redisC = await new GenericContainer("redis:7.4-alpine").withExposedPorts(6379).start();
  await runMigrations(pg.getConnectionUri());
  ({ db, pool } = createDb(pg.getConnectionUri()));
});
afterAll(async () => {
  for (const r of redises) r.disconnect();
  await pool.end();
  await Promise.all([pg.stop(), redisC.stop()]);
});
beforeEach(async () => {
  const r = newRedis();
  await r.flushall();
  await db.execute(
    sql`update bots set state = 'stopped' where state not in ('stopped', 'archived')`,
  );
  await db.execute(
    sql`update orders set status = 'cancelled' where status in ('open', 'unknown', 'partially_filled')`,
  );
  logged.length = 0;
});
afterEach(() => {
  for (const e of engines.splice(0)) e.kill();
});

function newRedis() {
  const r = new Redis(`redis://${redisC.getHost()}:${String(redisC.getMappedPort(6379))}`);
  redises.push(r);
  return r;
}

function makeEngine(ondo: FakeOndo, md: FakeOndoMarket) {
  const e = new Engine({
    db,
    redis: newRedis(),
    gateway: new FakeSodex(),
    workerId: "w1",
    log,
    now: () => clock,
    leaseTtlMs: 30_000,
    shards: SHARDS,
    rules: () => Promise.resolve(undefined),
    feeCheckMs: 0,
    ondoEnabled: true,
    ondo: { gateway: ondo, market: md },
  });
  engines.push(e);
  return e;
}

/** Một bậc 3 bps, 30 USD mỗi phía, 1 lệnh: ở giá giữa 100 là mua 0.30 @ 99.97 và bán 0.30 @ 100.03. */
const poolConfig = (over: Record<string, unknown> = {}) => ({
  market: MARKET,
  leverage: 2,
  levels: [{ bps: "3", bidUsd: "30", askUsd: "30", orders: 1 }],
  maxInventoryUsd: "100",
  costBudget: "50",
  refreshSeconds: 3,
  ...over,
});

async function seedPool(config: Record<string, unknown> = poolConfig()) {
  const [u] = await db
    .insert(users)
    .values({ email: `${String(Math.random())}@x.test`, role: "team" })
    .returning();
  const userId = u?.id ?? "";
  const [acc] = await db
    .insert(ondoAccounts)
    .values({
      userId,
      environment: "sandbox",
      keyId: `ondoKeyId_TESTONLY${String(Math.random()).slice(2, 8)}`,
      secretCiphertext: "vault:v1:test",
      kmsKeyRef: "vault-transit:drift-ondo",
      last4: "ONLY",
      scopes: ["trade"],
      status: "active",
    })
    .returning();
  const accountId = acc?.id ?? "";
  const [bot] = await db
    .insert(bots)
    .values({
      userId,
      venue: "ondo",
      ondoAccountId: accountId,
      strategy: "pool_maker",
      market: MARKET,
      engine: "perps",
      name: "Pool Bot",
      state: "starting",
    })
    .returning();
  const botId = bot?.id ?? "";
  const [version] = await db
    .insert(botVersions)
    .values({ botId, version: 1, paramSource: "manual", status: "active", config })
    .returning();
  await db
    .update(bots)
    .set({ activeVersionId: version?.id ?? "" })
    .where(eq(bots.id, botId));
  return { botId, accountId };
}

const botOf = async (botId: string) => (await db.select().from(bots).where(eq(bots.id, botId)))[0];
const stateOf = async (botId: string) => {
  const [rt] = await db
    .select({ state: botRuntime.state })
    .from(botRuntime)
    .where(eq(botRuntime.botId, botId));
  return rt?.state as PoolMakerState;
};
const decisions = async (botId: string) =>
  (await db.select().from(botEvents).where(eq(botEvents.botId, botId))).map((x) => x.decision);
const opens = (ondo: FakeOndo) => ondo.received.filter((o) => !o.reduceOnly);

/** Vòng main.ts: mỗi giây đọc dữ liệu Ondo (sổ giả mang giờ mới) rồi tick. */
async function seconds(e: Engine, md: FakeOndoMarket, n: number) {
  for (let i = 0; i < n; i += 1) {
    clock += 1_000;
    if (md.top !== null) md.top = { ...md.top, at: clock };
    await e.pollOndoMarkets();
    await e.tick();
  }
}

/** Bot Pool đang treo hai lệnh ở giá giữa 100. */
async function resting(config?: Record<string, unknown>) {
  const ondo = new FakeOndo();
  const md = new FakeOndoMarket();
  const { botId, accountId } = await seedPool(config);
  const e = makeEngine(ondo, md);
  md.top = { bid: "99.99", ask: "100.01", at: clock };
  await seconds(e, md, 5);
  return { ondo, md, e, botId, accountId };
}

describe("Pool Bot on Ondo (#758)", () => {
  it("rests post-only levels from the Ondo book with leverage set, margin read and the dead man's switch armed", async () => {
    const { ondo, e, botId, accountId } = await resting();
    expect(opens(ondo).map((o) => [o.side, o.price, o.quantity, o.timeInForce, o.type])).toEqual([
      ["buy", "99.97", "0.3", "GTX", "limit"],
      ["sell", "100.03", "0.29", "GTX", "limit"],
    ]);
    expect(ondo.settings.get(MARKET)).toEqual({ leverage: 2, marginMode: "cross" });
    expect(ondo.marginReads).toBeGreaterThan(0);
    expect((await botOf(botId))?.state).toBe("running");
    expect(e.activeOndoAccounts().find((x) => x.account.id === accountId)?.deadMan).toBe(true);
    await e.stop();
  });

  it("does not place while the Ondo book is older than 2 s", async () => {
    const ondo = new FakeOndo();
    const md = new FakeOndoMarket();
    await seedPool();
    const e = makeEngine(ondo, md);
    md.top = { bid: "99.99", ask: "100.01", at: clock - 5_000 };
    for (let i = 0; i < 5; i += 1) {
      clock += 1_000;
      await e.pollOndoMarkets();
      await e.tick();
    }
    expect(ondo.received).toEqual([]);
    await e.stop();
  });

  it("re-prices a resting level with amend when the mid moves past repriceBps", async () => {
    const { ondo, md, e } = await resting();
    md.top = { bid: "100.02", ask: "100.04", at: clock };
    await seconds(e, md, 4);
    // Giá giữa 100.03: mua 3 bps dưới làm tròn xuống tick, bán 3 bps trên làm tròn lên (không bao giờ vào trong band).
    expect(ondo.amends.map((a) => a.price).sort()).toEqual(["100.07", "99.99"]);
    expect(ondo.cancelled).toEqual([]);
    await e.stop();
  });

  it("pauses a level after its refills per hour and cancels both sides", async () => {
    const { ondo, md, e, botId, accountId } = await resting(
      poolConfig({
        levels: [{ bps: "3", bidUsd: "30", askUsd: "30", orders: 1, refillsPerHour: 1 }],
      }),
    );
    const bid = opens(ondo).find((o) => o.side === "buy");
    const ask = opens(ondo).find((o) => o.side === "sell");
    clock += 1;
    await e.onFill(accountId, bid?.clOrdID ?? "", "0.3", "99.97", "0.001", clock);
    expect(ondo.cancelled).toContain(ask?.clOrdID);
    await seconds(e, md, 4);
    expect(opens(ondo)).toHaveLength(2);
    expect((await stateOf(botId)).pausedUntil[0]).not.toBeNull();
    expect(await decisions(botId)).toContain("L1 paused");
    await e.stop();
  });

  it("pulls quotes on a fast move", async () => {
    const { ondo, md, e, botId } = await resting();
    await e.onPrice(MARKET, "100.00", clock);
    clock += 500;
    await e.onPrice(MARKET, "100.10", clock);
    expect(new Set(ondo.cancelled)).toEqual(new Set(opens(ondo).map((o) => o.clOrdID)));
    expect(await decisions(botId)).toContain("Pull quotes");
    const before = opens(ondo).length;
    md.top = { bid: "100.09", ask: "100.11", at: clock };
    await seconds(e, md, 5);
    expect(opens(ondo)).toHaveLength(before);
    await e.stop();
  });

  it("holds opening orders that do not fit the available margin, furthest first", async () => {
    const ondo = new FakeOndo();
    const md = new FakeOndoMarket();
    const { botId } = await seedPool(
      poolConfig({
        levels: [
          { bps: "3", bidUsd: "30", askUsd: "30", orders: 1 },
          { bps: "8", bidUsd: "30", askUsd: "30", orders: 1 },
        ],
        maxInventoryUsd: "1000",
      }),
    );
    // 2× đòn bẩy, 20 USD margin = 40 USD mỗi phía: chỉ L1 vừa.
    ondo.available = "20";
    const e = makeEngine(ondo, md);
    md.top = { bid: "99.99", ask: "100.01", at: clock };
    await seconds(e, md, 5);
    expect(opens(ondo).map((o) => o.price)).toEqual(["99.97", "100.03"]);
    expect(await decisions(botId)).toContain("Margin too low");
    // Đọc margin lỗi: không lệnh mở nào đi.
    ondo.available = new Error("balance read failed");
    const n = ondo.received.length;
    ondo.received.length = 0;
    clock += 31_000;
    md.top = { bid: "99.99", ask: "100.01", at: clock };
    await seconds(e, md, 4);
    expect(opens(ondo).filter((o) => o.price === "99.92" || o.price === "100.08")).toEqual([]);
    expect(n).toBeGreaterThan(0);
    await e.stop();
  });

  it("clamps the inventory close to the real Ondo position and holds it on 0, opposite or a failed read (DEC-443)", async () => {
    const { ondo, md, e, accountId } = await resting(poolConfig({ maxInventoryUsd: "30" }));
    const bid = opens(ondo).find((o) => o.side === "buy");
    // Ondo còn short: lệnh đóng (bán) không có vị thế đúng chiều → không gửi.
    ondo.positions.set(MARKET, { size: "-0.3", entryPrice: "100" });
    clock += 1;
    await e.onFill(accountId, bid?.clOrdID ?? "", "0.3", "99.97", "0.001", clock);
    await seconds(e, md, 3);
    const closes = () => ondo.received.filter((o) => o.reduceOnly && o.type === "limit");
    expect(closes()).toEqual([]);
    expect(logged).toContain("resting exit order on Ondo not sent: no open position to reduce");
    // Đọc lỗi: cũng không gửi.
    ondo.positionsFail = true;
    await seconds(e, md, 17);
    expect(closes()).toEqual([]);
    // Vị thế thật nhỏ hơn: kẹp khối lượng.
    ondo.positionsFail = false;
    ondo.positions.set(MARKET, { size: "0.2", entryPrice: "99.97" });
    await seconds(e, md, 17);
    expect(closes().map((o) => [o.side, o.quantity, o.timeInForce])).toEqual([
      ["sell", "0.2", "GTX"],
    ]);
    await e.stop();
  });

  it("re-syncs the ledger from the real position after it differs for 30 s", async () => {
    const { ondo, md, e, botId } = await resting();
    ondo.positions.set(MARKET, { size: "0.5", entryPrice: "100" });
    await seconds(e, md, 70);
    expect((await stateOf(botId)).ledger.position).toBe("0.5");
    expect(await decisions(botId)).toContain("Position re-synced from Ondo Perps");
    expect((await botOf(botId))?.needsAttention).toBe(true);
    await e.stop();
  });

  it("samples in-band minutes into pool_band_hours while running", async () => {
    const { md, e, botId } = await resting();
    await seconds(e, md, Math.ceil(POOL_SAMPLE_MS / 1000) + 2);
    const rows = await db.select().from(poolBandHours).where(eq(poolBandHours.botId, botId));
    expect(rows.map((r) => [r.level, r.side, r.inBand]).sort()).toEqual([
      [0, "buy", 2],
      [0, "sell", 2],
    ]);
    expect(rows.every((r) => r.samples === 2)).toBe(true);
    await e.stop();
  });

  it("stops at the cost budget and closes with a market IOC reduce-only order", async () => {
    const { ondo, md, e, botId, accountId } = await resting(poolConfig({ costBudget: "1" }));
    const bid = opens(ondo).find((o) => o.side === "buy");
    clock += 1;
    await e.onFill(accountId, bid?.clOrdID ?? "", "0.3", "99.97", "2", clock);
    await seconds(e, md, 2);
    const close = ondo.received.find((o) => o.type === "market");
    expect([close?.side, close?.quantity, close?.reduceOnly, close?.timeInForce]).toEqual([
      "sell",
      "0.3",
      true,
      "IOC",
    ]);
    expect(await decisions(botId)).toContain("Pool Bot stopped");
    for (let i = 0; i < 6 && (await botOf(botId))?.state !== "stopped"; i += 1) {
      clock += 6_000;
      await e.tick();
    }
    const b = await botOf(botId);
    expect(b?.state).toBe("stopped");
    expect(b?.reasonCode).toBe(ReasonCode.budgetDone);
    expect(ondo.marketsCancelled).toContainEqual([MARKET]);
    await e.stop();
  });

  it("user Stop cancels the bot's Ondo market and closes the real position", async () => {
    const { ondo, e, botId } = await resting();
    ondo.positions.set(MARKET, { size: "0.3", entryPrice: "100" });
    await db.update(bots).set({ state: "stopping", closeOnStop: true }).where(eq(bots.id, botId));
    for (let i = 0; i < 6 && (await botOf(botId))?.state !== "stopped"; i += 1) {
      clock += 6_000;
      await e.tick();
    }
    expect((await botOf(botId))?.state).toBe("stopped");
    expect(ondo.marketsCancelled).toContainEqual([MARKET]);
    const close = ondo.received.find((o) => o.tag === "close");
    expect([close?.side, close?.quantity, close?.reduceOnly]).toEqual(["sell", "0.3", true]);
    const rows = await db.select().from(orders).where(eq(orders.botId, botId));
    expect(rows.every((o) => o.ondoAccountId !== null)).toBe(true);
    await e.stop();
  });
});
