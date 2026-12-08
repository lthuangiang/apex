import {
  apiKeys,
  botVersions,
  bots,
  createDb,
  fills,
  ondoAccounts,
  ondoFills,
  orders,
  runMigrations,
  sodexAccounts,
  users,
  venueFills,
  type Db,
} from "@drift/db";
import { ReasonCode } from "@drift/shared";
import type { OrderIntent } from "@drift/strategies";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { Engine, type OndoMarketReader } from "../src/engine";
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

// Engine với bot Ondo (#675, DEC-422): Postgres + Redis thật, cả hai sàn là gateway giả (không gọi mạng, không có key
// thật). Kiểm định tuyến theo sàn, công tắc `ONDO_ENABLED`, đối soát lệnh `unknown`, dừng bot khi mất key, migration 0071.

const SHARDS = 4;
const rules = { tickSize: "0.01", stepSize: "0.01", minQuantity: "0.01", minNotional: "1" };
const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
const MARKET = "NVDA-USD.P";

/** Gateway giả chung cho hai sàn: nhớ lệnh nhận được và account của mỗi lời gọi. */
class Recorder<A extends { id: string; venue: string }> {
  readonly received: OrderIntent[] = [];
  readonly accounts: string[] = [];
  readonly book = new Map<string, LookupResult>();
  readonly cancelled: string[] = [];
  readonly settings = new Map<string, LeverageSetting>();
  timeoutNext = false;
  #n = 0;
  constructor(readonly idOf: (n: number) => bigint | string) {}

  #touch(a: A) {
    this.accounts.push(`${a.venue}:${a.id}`);
  }
  submit(a: A, list: readonly OrderIntent[]): Promise<SubmitResult[]> {
    this.#touch(a);
    return Promise.resolve(
      list.map((o): SubmitResult => {
        this.received.push(o);
        if (this.timeoutNext) {
          this.timeoutNext = false;
          return { clOrdID: o.clOrdID, outcome: "unknown" };
        }
        this.#n += 1;
        const orderId = this.idOf(this.#n);
        this.book.set(o.clOrdID, { status: "open", filledQty: "0", avgPrice: null, orderId });
        return { clOrdID: o.clOrdID, outcome: "ok", orderId };
      }),
    );
  }
  cancel(a: A, list: readonly { clOrdID: string }[]): Promise<CancelResult[]> {
    this.#touch(a);
    this.cancelled.push(...list.map((o) => o.clOrdID));
    return Promise.resolve(list.map((o): CancelResult => ({ clOrdID: o.clOrdID, outcome: "ok" })));
  }
  modifyStop(a: A): Promise<ModifyStopResult> {
    this.#touch(a);
    return Promise.resolve({ outcome: "ok" });
  }
  lookup(a: A, o: { clOrdID: string }): Promise<LookupResult> {
    this.#touch(a);
    return Promise.resolve(this.book.get(o.clOrdID) ?? { status: "not_found" });
  }
  tradesOf(a: A): Promise<OrderTrade[]> {
    this.#touch(a);
    return Promise.resolve([]);
  }
  recentTrades(a: A): Promise<(OrderTrade & { clOrdID: string })[]> {
    this.#touch(a);
    return Promise.resolve([]);
  }
  readPositions(a: A): Promise<Map<string, { size: string; entryPrice: string }>> {
    this.#touch(a);
    return Promise.resolve(new Map<string, { size: string; entryPrice: string }>());
  }
  setLeverage(
    a: A,
    input: { market: string; leverage: number; marginMode: "cross" | "isolated" },
  ): Promise<LeverageResult> {
    this.#touch(a);
    this.settings.set(input.market, { leverage: input.leverage, marginMode: input.marginMode });
    return Promise.resolve({ outcome: "ok" });
  }
  readLeverage(
    a: A,
    market: string,
  ): Promise<{ setting: LeverageSetting | null; position: LeverageSetting | null }> {
    this.#touch(a);
    return Promise.resolve({ setting: this.settings.get(market) ?? null, position: null });
  }
  builderApproved(a: A): Promise<boolean> {
    this.#touch(a);
    return Promise.resolve(true);
  }
}

class FakeSodex extends Recorder<AccountRef> implements Gateway {
  constructor() {
    super((n) => BigInt(n));
  }
}

class FakeOndo extends Recorder<OndoAccountRef> implements OndoGatewayApi {
  readonly marketsCancelled: string[][] = [];
  constructor() {
    super((n) => n.toString(16).padStart(32, "0"));
  }
  cancelMarkets(a: OndoAccountRef, markets: readonly string[]): Promise<CancelMarketResult[]> {
    this.accounts.push(`${a.venue}:${a.id}`);
    this.marketsCancelled.push([...markets]);
    return Promise.resolve(markets.map((market) => ({ market, outcome: "ok" as const })));
  }
  readonly amends: { clOrdID: string; price?: string; version: number; postOnly: boolean }[] = [];
  amendResult: (clOrdID: string) => AmendResult = (clOrdID) => ({
    clOrdID,
    outcome: "ok",
    version: this.amends.filter((x) => x.clOrdID === clOrdID).length,
  });
  // Method của class đọc `this` (như OndoGateway.amend): engine gọi tách khỏi gateway thì test "amends a small move" vỡ.
  amend(
    a: OndoAccountRef,
    o: { clOrdID: string; price?: string; version: number; postOnly: boolean },
  ): Promise<AmendResult> {
    this.accounts.push(`${a.venue}:${a.id}`);
    this.amends.push({
      clOrdID: o.clOrdID,
      ...(o.price === undefined ? {} : { price: o.price }),
      version: o.version,
      postOnly: o.postOnly,
    });
    return Promise.resolve(this.amendResult(o.clOrdID));
  }
}

/** Dữ liệu thị trường Ondo giả (thay Redis của marketdata, DEC-423). */
class FakeOndoMarket implements OndoMarketReader {
  feedState: "open" | "closed" | "unknown" = "open";
  lastPrice: { price: string; at: number } | null = null;
  top: { bid: string; ask: string; at: number } | null = null;
  rules(market: string) {
    return Promise.resolve(market === MARKET ? rules : undefined);
  }
  last() {
    return Promise.resolve(this.lastPrice);
  }
  book() {
    return Promise.resolve(this.top);
  }
  depthTop() {
    const t = this.top;
    return Promise.resolve(
      t === null ? null : { bid: t.bid, ask: t.ask, bidNotional: "50000", askNotional: "50000" },
    );
  }
  candles() {
    return Promise.resolve([]);
  }
  feed() {
    return Promise.resolve(this.feedState);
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
  // Mỗi test bắt đầu không có bot nào đang chạy từ test trước.
  await db.execute(
    sql`update bots set state = 'stopped' where state not in ('stopped', 'archived')`,
  );
});
afterEach(() => {
  for (const e of engines.splice(0)) e.kill();
});

function newRedis() {
  const r = new Redis(`redis://${redisC.getHost()}:${String(redisC.getMappedPort(6379))}`);
  redises.push(r);
  return r;
}

function makeEngine(
  sodex: FakeSodex,
  ondo: FakeOndo,
  ondoEnabled: boolean,
  workerId = "w1",
  market: OndoMarketReader = new FakeOndoMarket(),
) {
  const e = new Engine({
    db,
    redis: newRedis(),
    gateway: sodex,
    workerId,
    log,
    now: () => clock,
    leaseTtlMs: 30_000,
    shards: SHARDS,
    // SoDEX không có market Ondo: rules của bot Ondo chỉ đến từ `md:instr:ondo` (DEC-423).
    rules: (m) => Promise.resolve(m === MARKET ? undefined : rules),
    feeCheckMs: 0,
    ondoEnabled,
    ondo: { gateway: ondo, market },
  });
  engines.push(e);
  return e;
}

const gridConfig = (market: string) => ({
  market,
  leverage: 2,
  marginMode: "cross",
  direction: "long",
  lowerPrice: "90",
  upperPrice: "110",
  gridLevels: 4,
  spacing: "arithmetic",
  margin: "20",
  stopBelow: "80",
  maxLoss: "2",
  onStop: "close_at_market",
});

async function newUser() {
  const [u] = await db
    .insert(users)
    .values({ email: `${String(Math.random())}@x.test` })
    .returning();
  return u?.id ?? "";
}

async function seedOndoBot(status: "active" | "deleted" = "active", state = "starting") {
  const userId = await newUser();
  const [acc] = await db
    .insert(ondoAccounts)
    .values({
      userId,
      environment: "sandbox",
      keyId: `ondoKeyId_TESTONLY${String(Math.random()).slice(2, 8)}`,
      secretCiphertext: status === "active" ? "vault:v1:test" : null,
      kmsKeyRef: "vault-transit:drift-ondo",
      last4: "ONLY",
      scopes: ["trade"],
      status,
    })
    .returning();
  const accountId = acc?.id ?? "";
  const botId = await insertBot(userId, { venue: "ondo", ondoAccountId: accountId }, MARKET, state);
  return { botId, accountId, userId };
}

async function seedSodexBot(state = "starting") {
  const userId = await newUser();
  const [acc] = await db
    .insert(sodexAccounts)
    .values({
      userId,
      address: "0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db",
      sodexAccountId: BigInt(Math.floor(Math.random() * 1e9)),
      network: "mainnet",
      status: "connected",
    })
    .returning();
  const accountId = acc?.id ?? "";
  await db.insert(apiKeys).values({
    sodexAccountId: accountId,
    name: "DRIFT",
    publicKey: "0x1563915e194D8CfBA1943570603F7606A3115508",
    ciphertext: "vault:v1:test",
    kmsKeyRef: "test",
    last4: "5508",
    permissionsMask: 14,
    expiresAt: new Date(clock + 1e10),
    status: "active",
  });
  const botId = await insertBot(userId, { sodexAccountId: accountId }, "BTC-USD", state);
  return { botId, accountId, userId };
}

async function insertBot(
  userId: string,
  account: { venue?: "ondo"; ondoAccountId?: string; sodexAccountId?: string },
  market: string,
  state: string,
  strategy: "futures_grid" | "volume_maker" = "futures_grid",
  config: Record<string, unknown> = gridConfig(market),
) {
  const [bot] = await db
    .insert(bots)
    .values({
      userId,
      ...account,
      strategy,
      market,
      engine: "perps",
      name: "Grid",
      state: state as "starting",
    })
    .returning();
  const botId = bot?.id ?? "";
  const [version] = await db
    .insert(botVersions)
    .values({
      botId,
      version: 1,
      paramSource: "manual",
      status: "active",
      config,
    })
    .returning();
  await db
    .update(bots)
    .set({ activeVersionId: version?.id ?? "" })
    .where(eq(bots.id, botId));
  return botId;
}

const botOf = async (botId: string) => (await db.select().from(bots).where(eq(bots.id, botId)))[0];
const ordersOf = (botId: string) => db.select().from(orders).where(eq(orders.botId, botId));

describe("migration 0071 (#675)", () => {
  it("keeps old SoDEX rows valid and rejects bots / orders with the wrong account columns", async () => {
    const { botId, accountId } = await seedSodexBot();
    expect((await botOf(botId))?.venue).toBe("sodex");
    const ondo = await seedOndoBot();
    const bad = async (q: ReturnType<typeof sql>) => {
      const err = await db.execute(q).then(
        () => null,
        (e: unknown) => e as { cause?: { message?: string } },
      );
      // drizzle bọc lỗi Postgres trong `cause`.
      expect(err?.cause?.message ?? "").toMatch(/violates check constraint/);
    };
    // Bot Ondo mang account SoDEX, bot SoDEX thiếu account, bot có cả hai.
    await bad(
      sql`insert into bots (id, user_id, venue, sodex_account_id, strategy, market, engine, name, state) values (gen_random_uuid(), ${ondo.userId}, 'ondo', ${accountId}, 'futures_grid', ${MARKET}, 'perps', 'x', 'draft')`,
    );
    await bad(
      sql`insert into bots (id, user_id, strategy, market, engine, name, state) values (gen_random_uuid(), ${ondo.userId}, 'futures_grid', ${MARKET}, 'perps', 'x', 'draft')`,
    );
    await bad(
      sql`insert into bots (id, user_id, venue, sodex_account_id, ondo_account_id, strategy, market, engine, name, state) values (gen_random_uuid(), ${ondo.userId}, 'ondo', ${accountId}, ${ondo.accountId}, 'futures_grid', ${MARKET}, 'perps', 'x', 'draft')`,
    );
    // Lệnh phải có đúng một account.
    await bad(
      sql`insert into orders (id, bot_id, time_in_force, tag, epoch, sodex_account_id, ondo_account_id, cl_ord_id, market, engine, side, type, size, status) select gen_random_uuid(), id, 'GTC', 't', 1, ${accountId}, ${ondo.accountId}, 'c-both', ${MARKET}, 'perps', 'buy', 'limit', 1, 'open' from bots where id = ${ondo.botId}`,
    );
    await bad(
      sql`insert into orders (id, bot_id, time_in_force, tag, epoch, cl_ord_id, market, engine, side, type, size, status) select gen_random_uuid(), id, 'GTC', 't', 1, 'c-none', ${MARKET}, 'perps', 'buy', 'limit', 1, 'open' from bots where id = ${ondo.botId}`,
    );
    await db.execute(
      sql`insert into orders (id, bot_id, time_in_force, tag, epoch, ondo_account_id, venue_order_id, cl_ord_id, market, engine, side, type, size, status) select gen_random_uuid(), id, 'GTC', 't', 1, ${ondo.accountId}, 'abc', 'c-ondo', ${MARKET}, 'perps', 'buy', 'limit', 1, 'open' from bots where id = ${ondo.botId}`,
    );
  });

  it("shows a fill from either table in venue_fills exactly once", async () => {
    const s = await seedSodexBot();
    const o = await seedOndoBot();
    const [so] = await db
      .insert(orders)
      .values({
        botId: s.botId,
        timeInForce: "GTC",
        tag: "t",
        epoch: 1,
        sodexAccountId: s.accountId,
        clOrdId: "vf-sodex",
        market: "BTC-USD",
        engine: "perps",
        side: "buy",
        type: "limit",
        size: "1",
        status: "filled",
      })
      .returning();
    const [oo] = await db
      .insert(orders)
      .values({
        botId: o.botId,
        timeInForce: "GTC",
        tag: "t",
        epoch: 1,
        ondoAccountId: o.accountId,
        clOrdId: "vf-ondo",
        market: MARKET,
        engine: "perps",
        side: "buy",
        type: "limit",
        size: "1",
        status: "filled",
      })
      .returning();
    await db.insert(fills).values({
      orderId: so?.id ?? "",
      sodexTradeId: 987654321n,
      price: "100",
      size: "1",
      fee: "0.01",
      builderFee: "0.001",
      isMaker: true,
      filledAt: new Date(clock),
    });
    await db.insert(ondoFills).values({
      orderId: oo?.id ?? "",
      venueTradeId: "70a37d8f972f2494837f9dba8364cbb4",
      price: "130",
      size: "1",
      fee: "0.02",
      builderFee: null,
      isMaker: false,
      filledAt: new Date(clock),
    });
    const rows = await db
      .select()
      .from(venueFills)
      .where(sql`${venueFills.orderId} in (${so?.id ?? ""}, ${oo?.id ?? ""})`);
    expect(
      rows
        .map((r) => [r.venue, r.tradeId, r.builderFee === null ? null : Number(r.builderFee)])
        .sort(),
    ).toEqual([
      ["ondo", "70a37d8f972f2494837f9dba8364cbb4", null],
      ["sodex", "987654321", 0.001],
    ]);
    // Fill Ondo không bao giờ vào `fills` (builder revenue SoDEX).
    expect(
      await db
        .select()
        .from(fills)
        .where(eq(fills.orderId, oo?.id ?? "")),
    ).toEqual([]);
  });
});

describe("engine with Ondo bots (#675)", () => {
  it("does not load Ondo bots or send anything to Ondo while ONDO_ENABLED is off", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const { botId } = await seedOndoBot();
    const e = makeEngine(sodex, ondo, false);
    await e.tick();
    await e.onPrice(MARKET, "100", clock);
    await e.tick();
    expect(ondo.accounts).toEqual([]);
    expect(sodex.received).toEqual([]);
    expect((await botOf(botId))?.state).toBe("starting");
    expect(e.activeOndoAccounts()).toEqual([]);
    await e.stop();
  });

  it("routes an Ondo bot only to OndoGateway and a SoDEX bot only to the SoDEX gateway", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const o = await seedOndoBot();
    const s = await seedSodexBot();
    const e = makeEngine(sodex, ondo, true);
    await e.tick();
    await e.onPrice(MARKET, "100", clock);
    await e.onPrice("BTC-USD", "100", clock);
    expect(ondo.received.length).toBeGreaterThan(0);
    expect(sodex.received.length).toBeGreaterThan(0);
    expect(new Set(ondo.accounts)).toEqual(new Set([`ondo:${o.accountId}`]));
    expect(new Set(sodex.accounts)).toEqual(new Set([`sodex:${s.accountId}`]));
    expect(ondo.received.every((x) => x.market === MARKET)).toBe(true);
    expect(sodex.received.every((x) => x.market === "BTC-USD")).toBe(true);
    // Lệnh Ondo ghi theo `ondo_account_id`, id lệnh Ondo (chuỗi) ở `venue_order_id`.
    const rows = await ordersOf(o.botId);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.sodexAccountId).toBeNull();
      expect(r.ondoAccountId).toBe(o.accountId);
      expect(r.sodexOrderId).toBeNull();
      expect(r.venueOrderId).toMatch(/^[0-9a-f]{32}$/);
    }
    for (const r of await ordersOf(s.botId)) {
      expect(r.ondoAccountId).toBeNull();
      expect(r.venueOrderId).toBeNull();
    }
    expect((await botOf(o.botId))?.state).toBe("running");
    expect(e.activeOndoAccounts().map((x) => [x.account.venue, x.account.id, x.deadMan])).toEqual([
      ["ondo", o.accountId, true],
    ]);
    await e.stop();
  });

  it("reconciles an unknown Ondo order by client id: one miss is not proof, the next tick decides", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    ondo.timeoutNext = true;
    const { botId } = await seedOndoBot();
    const e = makeEngine(sodex, ondo, true);
    await e.tick();
    await e.onPrice(MARKET, "100", clock);
    const lost = (await ordersOf(botId)).find((x) => x.status === "unknown");
    expect(lost).toBeDefined();
    clock += 31_000;
    await e.tick();
    // Lần không thấy đầu tiên sau 30 s: vẫn `unknown`.
    expect((await ordersOf(botId)).find((x) => x.id === lost?.id)?.status).toBe("unknown");
    clock += 6_000;
    await e.tick();
    expect((await ordersOf(botId)).find((x) => x.id === lost?.id)?.status).toBe("not_placed");
    // Bot Ondo không bao giờ chạm gateway SoDEX (gateway SoDEX chỉ thấy account SoDEX của test khác).
    expect(sodex.received).toEqual([]);
    expect(sodex.accounts.every((a) => a.startsWith("sodex:"))).toBe(true);
    await e.stop();
  });

  it("adopts an unknown Ondo order that shows up on the next lookup", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    ondo.timeoutNext = true;
    const { botId } = await seedOndoBot();
    const e = makeEngine(sodex, ondo, true);
    await e.tick();
    await e.onPrice(MARKET, "100", clock);
    const lost = (await ordersOf(botId)).find((x) => x.status === "unknown");
    expect(lost).toBeDefined();
    clock += 31_000;
    await e.tick();
    expect((await ordersOf(botId)).find((x) => x.id === lost?.id)?.status).toBe("unknown");
    // Ondo đã nhận lệnh (tra `client:<id>` thấy ở vòng sau).
    const venueId = "f".repeat(32);
    ondo.book.set(lost?.clOrdId ?? "", {
      status: "open",
      filledQty: "0",
      avgPrice: null,
      orderId: venueId,
    });
    clock += 6_000;
    await e.tick();
    const after = (await ordersOf(botId)).find((x) => x.id === lost?.id);
    expect(after?.status).toBe("open");
    expect(after?.venueOrderId).toBe(venueId);
    await e.stop();
  });

  it("cancels the bot's own markets on Ondo when it stops", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const { botId } = await seedOndoBot();
    const e = makeEngine(sodex, ondo, true);
    await e.tick();
    await e.onPrice(MARKET, "100", clock);
    expect((await botOf(botId))?.state).toBe("running");
    await db.update(bots).set({ state: "stopping" }).where(eq(bots.id, botId));
    for (let i = 0; i < 4 && (await botOf(botId))?.state !== "stopped"; i += 1) {
      clock += 6_000;
      await e.tick();
    }
    expect(ondo.marketsCancelled).toContainEqual([MARKET]);
    expect(sodex.received).toEqual([]);
    await e.stop();
  });

  it("pauses an Ondo bot whose key is gone with API_KEY_DELETED instead of leaving it starting", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const { botId, accountId } = await seedOndoBot("deleted", "running");
    const e = makeEngine(sodex, ondo, true);
    await e.tick();
    const b = await botOf(botId);
    expect(b?.state).toBe("paused");
    expect(b?.reasonCode).toBe(ReasonCode.apiKeyDeleted);
    // Account đã xoá key không được nạp: không có lời gọi Ondo nào cho account đó.
    expect(ondo.accounts).not.toContain(`ondo:${accountId}`);
    await e.stop();
  });
});

async function seedOndoMaker() {
  const { accountId, userId } = await seedOndoBot("active", "stopped");
  const botId = await insertBot(
    userId,
    { venue: "ondo", ondoAccountId: accountId },
    MARKET,
    "starting",
    "volume_maker",
    { market: MARKET, leverage: 2, orderSize: "20", quoteLevel: 0, costBudget: "50" },
  );
  return { botId, accountId };
}

describe("Market Making on Ondo (#677, DEC-423)", () => {
  // Lệnh mở của test này không làm các test sau (đối soát theo account) thấy account Ondo cũ.
  afterEach(async () => {
    await db.execute(
      sql`update orders set status = 'cancelled' where status in ('open', 'unknown')`,
    );
  });

  /** Vài giây của vòng main.ts: dữ liệu Ondo từ Redis rồi tick, mỗi giây một lần; sổ giả mang giờ mới mỗi giây. */
  async function seconds(e: Engine, md: FakeOndoMarket, n: number) {
    for (let i = 0; i < n; i += 1) {
      clock += 1_000;
      if (md.top !== null) md.top = { ...md.top, at: clock };
      await e.pollOndoMarkets();
      await e.tick();
    }
  }

  it("quotes with md:instr rules, amends a small move and falls back to cancel when amend fails", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const md = new FakeOndoMarket();
    const { botId } = await seedOndoMaker();
    const e = makeEngine(sodex, ondo, true, "w1", md);
    md.lastPrice = { price: "100.00", at: clock };
    md.top = { bid: "99.98", ask: "100.02", at: clock };
    await seconds(e, md, 6);
    const first = ondo.received.filter((o) => o.tag.startsWith("vm:"));
    expect(first.map((o) => [o.side, o.price, o.timeInForce])).toEqual([
      ["buy", "99.99", "GTX"],
      ["sell", "100.01", "GTX"],
    ]);
    // Giá chỉ đổi 2 tick (< 10 bp): sửa giá tại chỗ, không huỷ, không đặt mới.
    md.top = { bid: "100.00", ask: "100.04", at: clock };
    await seconds(e, md, 4);
    expect(ondo.amends.map((a) => [a.price, a.version, a.postOnly])).toEqual([
      ["100.01", 0, true],
      ["100.03", 0, true],
    ]);
    expect(ondo.cancelled).toEqual([]);
    const bid = (await ordersOf(botId)).find((o) => o.clOrdId === first[0]?.clOrdID);
    expect(Number(bid?.price)).toBe(100.01);
    // Lần sửa sau dùng version Ondo trả về; sàn từ chối thì huỷ lệnh đó.
    ondo.amendResult = (clOrdID) => ({
      clOrdID,
      outcome: "rejected",
      code: "post_only_has_match",
      message: null,
    });
    md.top = { bid: "100.01", ask: "100.05", at: clock };
    await seconds(e, md, 4);
    expect(ondo.amends.slice(2).map((a) => a.version)).toEqual([1, 1]);
    expect(new Set(ondo.cancelled)).toEqual(new Set(first.map((o) => o.clOrdID)));
    expect(sodex.received).toEqual([]);
    await e.stop();
  });

  it("keeps quoting while the price feed is closed (DEC-425)", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const md = new FakeOndoMarket();
    md.feedState = "closed";
    const { botId } = await seedOndoMaker();
    const e = makeEngine(sodex, ondo, true, "w1", md);
    md.lastPrice = { price: "100.00", at: clock };
    md.top = { bid: "99.98", ask: "100.02", at: clock };
    await seconds(e, md, 8);
    expect(ondo.received.length).toBeGreaterThan(0);
    expect((await botOf(botId))?.state).toBe("running");
    await e.stop();
  });
});
