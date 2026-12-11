import {
  apiKeys,
  botRuntime,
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
import { clOrdPrefix, type OrderIntent } from "@drift/strategies";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { Engine, ondoShardKey, shardOf, type OndoMarketReader } from "../src/engine";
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
/** Câu log của engine (chỉ `msg`), để test kiểm đường xử lý. */
const logged: string[] = [];
const keep = (_obj: unknown, msg?: string) => {
  if (typeof msg === "string") logged.push(msg);
};
const log = { info: keep, warn: keep, error: () => undefined };
const MARKET = "NVDA-USD.P";
/** Leg B của bot Hedge trên Ondo (#715). */
const MARKET_B = "AAPL-USD.P";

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
  /** Kết quả huỷ theo clOrdID (mặc định `ok`), như sàn trả. */
  cancelResult: (clOrdID: string) => CancelResult = (clOrdID) => ({ clOrdID, outcome: "ok" });
  /** Vị thế thật theo market; `positionsFail` = đọc lỗi. */
  positions = new Map<string, { size: string; entryPrice: string }>();
  positionsFail = false;
  positionReads = 0;
  /** Lệnh đang mở trên sàn theo market (lần quét cuối khi Stop, DEC-432); `openFail` = đọc lỗi. */
  open = new Map<string, { clOrdID: string | null; market: string }[]>();
  openFail = false;
  openReads = 0;
  /** Trade gần đây của account (đọc theo market). */
  trades: (OrderTrade & { clOrdID: string })[] = [];
  constructor() {
    super((n) => n.toString(16).padStart(32, "0"));
  }
  override cancel(
    a: OndoAccountRef,
    list: readonly { clOrdID: string }[],
  ): Promise<CancelResult[]> {
    this.accounts.push(`${a.venue}:${a.id}`);
    this.cancelled.push(...list.map((o) => o.clOrdID));
    return Promise.resolve(list.map((o) => this.cancelResult(o.clOrdID)));
  }
  override readPositions(
    a: OndoAccountRef,
  ): Promise<Map<string, { size: string; entryPrice: string }>> {
    this.accounts.push(`${a.venue}:${a.id}`);
    this.positionReads += 1;
    if (this.positionsFail) return Promise.reject(new Error("ondo positions read failed"));
    return Promise.resolve(new Map(this.positions));
  }
  override recentTrades(a: OndoAccountRef): Promise<(OrderTrade & { clOrdID: string })[]> {
    this.accounts.push(`${a.venue}:${a.id}`);
    return Promise.resolve([...this.trades]);
  }
  openOrders(
    a: OndoAccountRef,
    market: string,
  ): Promise<{ clOrdID: string | null; market: string }[]> {
    this.accounts.push(`${a.venue}:${a.id}`);
    this.openReads += 1;
    if (this.openFail) return Promise.reject(new Error("ondo open orders read failed"));
    return Promise.resolve([...(this.open.get(market) ?? [])]);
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
    return Promise.resolve(market === MARKET || market === MARKET_B ? rules : undefined);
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
    rules: (m) => Promise.resolve(m === MARKET || m === MARKET_B ? undefined : rules),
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
  strategy: "futures_grid" | "volume_maker" | "hedge" = "futures_grid",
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

  const ledgerOf = async (botId: string) => {
    const [rt] = await db
      .select({ state: botRuntime.state })
      .from(botRuntime)
      .where(eq(botRuntime.botId, botId));
    return (rt?.state as { ledger?: { position: string; fees: string } } | undefined)?.ledger;
  };

  /** Bot Market Making Ondo đã báo giá (hai lệnh GTX đang nằm sổ giả). */
  async function quotingMaker() {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const md = new FakeOndoMarket();
    const { botId, accountId } = await seedOndoMaker();
    const e = makeEngine(sodex, ondo, true, "w1", md);
    md.lastPrice = { price: "100.00", at: clock };
    md.top = { bid: "99.98", ask: "100.02", at: clock };
    await seconds(e, md, 6);
    const bid = ondo.received.find((o) => o.tag.startsWith("vm:") && o.side === "buy");
    if (bid === undefined) throw new Error("no bid quoted");
    expect((await botOf(botId))?.state).toBe("running");
    return { sodex, ondo, md, e, botId, accountId, bid };
  }

  async function stopUntilDone(e: Engine, botId: string, ticks = 6) {
    for (let i = 0; i < ticks && (await botOf(botId))?.state !== "stopped"; i += 1) {
      clock += 6_000;
      await e.tick();
    }
  }

  it("books the fill when Ondo answers a cancel with order_already_fully_filled (DEC-432)", async () => {
    const { ondo, e, botId, bid } = await quotingMaker();
    const orderId = (ondo.book.get(bid.clOrdID) as { orderId: string }).orderId;
    // Lệnh mua đã khớp hết trên Ondo trước khi bot xin huỷ; tin khớp qua WS chưa tới.
    ondo.book.set(bid.clOrdID, {
      status: "filled",
      filledQty: bid.quantity,
      avgPrice: bid.price ?? "99.99",
      orderId,
    });
    // Lịch sử khớp chưa có trade này (lưới an toàn fill của Market Making không thấy): chỉ lần tra `client:<id>` biết.
    ondo.trades = [];
    ondo.cancelResult = (clOrdID) =>
      clOrdID === bid.clOrdID
        ? { clOrdID, outcome: "ended", final: "filled", code: "order_already_fully_filled" }
        : { clOrdID, outcome: "ok" };
    // Lệnh vừa được nhận (< CANCEL_NOT_BOOKED.windowMs): trước đây câu trả lời bị hiểu là "chưa vào sổ", huỷ lại sau,
    // và Stop quyết định lệnh đóng theo sổ cái chưa có fill này.
    await db
      .update(orders)
      .set({ ackedAt: new Date(clock) })
      .where(eq(orders.clOrdId, bid.clOrdID));
    await db.update(bots).set({ state: "stopping" }).where(eq(bots.id, botId));
    logged.length = 0;
    clock += 1_000;
    await e.tick();
    expect(logged).toContain("cancel: order already ended on the exchange; reading its fills");
    expect(logged).not.toContain(
      "cancel: order not on the SoDEX book yet; cancelling again shortly",
    );
    const row = (await ordersOf(botId)).find((o) => o.clOrdId === bid.clOrdID);
    expect(row?.status).toBe("filled");
    expect(Number(row?.filledSize)).toBe(Number(bid.quantity));
    // Fill vào sổ cái của chiến lược (trước đây: "not on the book yet", huỷ lại, sổ cái lệch vị thế thật).
    expect(Number((await ledgerOf(botId))?.position)).toBe(Number(bid.quantity));
    await stopUntilDone(e, botId);
    expect((await botOf(botId))?.state).toBe("stopped");
    // Không huỷ lại lệnh đã khớp.
    expect(ondo.cancelled.filter((id) => id === bid.clOrdID)).toHaveLength(1);
    await e.stop();
  });

  it("closes the real Ondo position on Stop with close, and waits when it cannot read it (DEC-432)", async () => {
    const { ondo, e, botId } = await quotingMaker();
    expect(Number((await ledgerOf(botId))?.position ?? "0")).toBe(0);
    // Sổ cái nói phẳng, Ondo còn short 0.5 (sự cố 2026-12-09).
    ondo.positions.set(MARKET, { size: "-0.5", entryPrice: "100" });
    ondo.positionsFail = true;
    await db.update(bots).set({ state: "stopping", closeOnStop: true }).where(eq(bots.id, botId));
    clock += 6_000;
    await e.tick();
    // Không đọc được vị thế: không đóng mù, bot giữ `stopping`.
    expect((await botOf(botId))?.state).toBe("stopping");
    expect(ondo.received.filter((o) => o.tag === "close")).toEqual([]);
    ondo.positionsFail = false;
    await stopUntilDone(e, botId);
    const closes = ondo.received.filter((o) => o.tag === "close");
    expect(closes.map((o) => [o.side, o.type, o.quantity, o.reduceOnly, o.timeInForce])).toEqual([
      ["buy", "market", "0.5", true, "IOC"],
    ]);
    expect((await botOf(botId))?.state).toBe("stopped");
    await e.stop();
  });

  it("sweeps the bot's own resting Ondo orders before Stop ends and keeps the dead man's switch armed (DEC-432)", async () => {
    const { ondo, e, botId, accountId } = await quotingMaker();
    const orphan = `${clOrdPrefix(botId)}9-zzzz-0`;
    ondo.open.set(MARKET, [
      { clOrdID: orphan, market: MARKET },
      // Lệnh không phải của bot (không cùng tiền tố / không có client id): không đụng tới.
      { clOrdID: "dzzzzzz-1-abc-0", market: MARKET },
      { clOrdID: null, market: MARKET },
    ]);
    await db.update(bots).set({ state: "stopping" }).where(eq(bots.id, botId));
    clock += 6_000;
    await e.tick();
    expect(ondo.marketsCancelled).toContainEqual([MARKET]);
    expect(ondo.cancelled).toContain(orphan);
    expect(ondo.cancelled).not.toContain("dzzzzzz-1-abc-0");
    expect((await botOf(botId))?.state).toBe("stopping");
    expect(e.activeOndoAccounts().find((x) => x.account.id === accountId)?.deadMan).toBe(true);
    // Đọc lỗi: vẫn chờ.
    ondo.openFail = true;
    clock += 6_000;
    await e.tick();
    expect((await botOf(botId))?.state).toBe("stopping");
    // Sổ sạch ở lần đọc sau: Stop kết thúc.
    ondo.openFail = false;
    ondo.open.set(MARKET, [{ clOrdID: "dzzzzzz-1-abc-0", market: MARKET }]);
    await stopUntilDone(e, botId);
    expect((await botOf(botId))?.state).toBe("stopped");
    expect(e.activeOndoAccounts().find((x) => x.account.id === accountId)?.deadMan).toBe(false);
    await e.stop();
  });

  it("feeds the real Ondo position to Market Making on the position check (DEC-306, DEC-432)", async () => {
    const { ondo, md, e, botId } = await quotingMaker();
    ondo.positions.set(MARKET, { size: "0.3", entryPrice: "100" });
    const before = ondo.positionReads;
    await seconds(e, md, 31);
    expect(ondo.positionReads).toBeGreaterThan(before);
    const [rt] = await db
      .select({ state: botRuntime.state })
      .from(botRuntime)
      .where(eq(botRuntime.botId, botId));
    expect((rt?.state as { sodexPosition?: { size: string } }).sodexPosition?.size).toBe("0.3");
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

describe("Hedge one_exchange on Ondo (#715)", () => {
  afterEach(async () => {
    await db.execute(
      sql`update orders set status = 'cancelled' where status in ('open', 'unknown', 'partially_filled')`,
    );
  });

  const must = <T>(v: T | undefined): T => {
    if (v === undefined) throw new Error("missing");
    return v;
  };

  /**
   * Ondo giả cho Hedge: lệnh bị huỷ (từng lệnh hoặc cancel-all theo market) thành `cancelled` khi tra lại, như sàn; lệnh
   * đóng của Stop đưa vị thế của market về `closeLeaves` (mặc định 0 = khớp hết).
   */
  class HedgeOndo extends FakeOndo {
    readonly closeLeaves = new Map<string, string>();
    #end(clOrdID: string) {
      const cur = this.book.get(clOrdID);
      if (cur?.status === "open") this.book.set(clOrdID, { ...cur, status: "cancelled" });
    }
    override submit(a: OndoAccountRef, list: readonly OrderIntent[]): Promise<SubmitResult[]> {
      for (const o of list)
        if (o.tag === "close")
          this.positions.set(o.market, {
            size: this.closeLeaves.get(o.market) ?? "0",
            entryPrice: "100",
          });
      return super.submit(a, list);
    }
    override cancel(
      a: OndoAccountRef,
      list: readonly { clOrdID: string }[],
    ): Promise<CancelResult[]> {
      for (const o of list) this.#end(o.clOrdID);
      return super.cancel(a, list);
    }
    override cancelMarkets(
      a: OndoAccountRef,
      markets: readonly string[],
    ): Promise<CancelMarketResult[]> {
      for (const o of this.received) if (markets.includes(o.market)) this.#end(o.clOrdID);
      return super.cancelMarkets(a, markets);
    }
  }

  const hedgeConfig = () => ({
    mode: "one_exchange",
    venue: "ondo",
    marketA: MARKET,
    marketB: MARKET_B,
    sides: "fixed",
    sizeUsdc: "200",
    sliceUsdc: "200",
    leverage: 3,
    fillRetries: 3,
    retryWaitSec: 10,
    maxGapPct: "0.30",
    slPct: "3",
    tpPct: "3",
    holdMinMin: 60,
    holdMaxMin: 60,
    maxLossUsdc: "50",
    marginGuardPct: "40",
  });

  const mine = (ondo: FakeOndo, botId: string) =>
    ondo.received.filter((o) => o.clOrdID.startsWith(clOrdPrefix(botId)));

  async function seconds(e: Engine, md: FakeOndoMarket, n: number) {
    for (let i = 0; i < n; i += 1) {
      clock += 1_000;
      if (md.top !== null) md.top = { ...md.top, at: clock };
      if (md.lastPrice !== null) md.lastPrice = { ...md.lastPrice, at: clock };
      await e.pollOndoMarkets();
      await e.tick();
    }
  }

  /** Bot Hedge Ondo đang chạy, đã gửi phần đầu ở cả hai leg; `fill` = khớp hết phần đó. */
  async function entered(fill = true) {
    const sodex = new FakeSodex();
    const ondo = new HedgeOndo();
    const md = new FakeOndoMarket();
    const { accountId, userId } = await seedOndoBot("active", "stopped");
    const botId = await insertBot(
      userId,
      { venue: "ondo", ondoAccountId: accountId },
      MARKET,
      "starting",
      "hedge",
      hedgeConfig(),
    );
    const e = makeEngine(sodex, ondo, true, "w1", md);
    md.lastPrice = { price: "100.00", at: clock };
    md.top = { bid: "99.98", ask: "100.02", at: clock };
    for (let i = 0; i < 8 && mine(ondo, botId).length < 2; i += 1) await seconds(e, md, 1);
    const slices = mine(ondo, botId).filter((o) => o.tag.includes(":in1:"));
    if (fill)
      for (const o of slices) {
        clock += 1;
        await e.onFill(accountId, o.clOrdID, o.quantity, o.price ?? "100", "0", clock);
      }
    return { sodex, ondo, md, e, botId, accountId, slices };
  }

  async function stopUntilDone(e: Engine, botId: string, ticks = 12) {
    for (let i = 0; i < ticks && (await botOf(botId))?.state !== "stopped"; i += 1) {
      clock += 6_000;
      await e.tick();
    }
  }

  it("starts on both Ondo markets: cross leverage on each leg, passive slices from the Ondo book, nothing to SoDEX", async () => {
    const { sodex, ondo, e, botId, slices } = await entered(false);
    expect(slices.map((o) => o.market).sort()).toEqual([MARKET_B, MARKET].sort());
    expect(
      slices.map((o) => [o.side, o.type, o.price, o.timeInForce, o.reduceOnly]).sort(),
    ).toEqual(
      [
        ["buy", "limit", "99.98", "GTX", false],
        ["sell", "limit", "100.02", "GTX", false],
      ].sort(),
    );
    // Ondo chỉ có cross: cả hai leg 3× cross trước lệnh đầu.
    expect(ondo.settings.get(MARKET)).toEqual({ leverage: 3, marginMode: "cross" });
    expect(ondo.settings.get(MARKET_B)).toEqual({ leverage: 3, marginMode: "cross" });
    expect(sodex.received).toEqual([]);
    expect((await botOf(botId))?.state).toBe("running");
    await e.stop();
  });

  it("after the slice fills: stop loss and take profit on each leg as Ondo stop orders, ledger per leg", async () => {
    const { ondo, e, botId, slices } = await entered();
    const prot = mine(ondo, botId).filter((o) => o.stop !== undefined);
    expect(
      prot.map((o) => [o.market, o.stop?.kind ?? "sl", o.type, o.reduceOnly, o.quantity]).sort(),
    ).toEqual(
      [
        [MARKET, "sl", "market", true, must(slices[0]).quantity],
        [MARKET, "tp", "market", true, must(slices[0]).quantity],
        [MARKET_B, "sl", "market", true, must(slices[1]).quantity],
        [MARKET_B, "tp", "market", true, must(slices[1]).quantity],
      ].sort(),
    );
    // Không có TP limit nằm sổ.
    expect(mine(ondo, botId).filter((o) => o.tag.endsWith(":tp"))).toEqual([]);
    const [rt] = await db
      .select({ state: botRuntime.state })
      .from(botRuntime)
      .where(eq(botRuntime.botId, botId));
    const st = rt?.state as { ledgers: Record<string, { position: string }> };
    const long = must(slices.find((o) => o.side === "buy"));
    const short = must(slices.find((o) => o.side === "sell"));
    const legOf = (m: string) => (m === MARKET ? "A" : "B");
    expect(st.ledgers[legOf(long.market)]?.position).toBe(long.quantity);
    expect(st.ledgers[legOf(short.market)]?.position).toBe(`-${short.quantity}`);
    await e.stop();
  });

  it("closes only the other leg when an Ondo take profit fires on one leg", async () => {
    const { ondo, e, botId, accountId, slices } = await entered();
    const long = must(slices.find((o) => o.side === "buy"));
    const short = must(slices.find((o) => o.side === "sell"));
    const tp = must(
      mine(ondo, botId).find((o) => o.stop?.kind === "tp" && o.market === long.market),
    );
    clock += 1_000;
    await e.onFill(accountId, tp.clOrdID, long.quantity, "103", "0", clock);
    const closes = mine(ondo, botId).filter((o) => o.tag.includes(":close:"));
    expect(closes.map((o) => [o.market, o.side, o.type, o.quantity, o.reduceOnly])).toEqual([
      [short.market, "buy", "market", short.quantity, true],
    ]);
    await e.stop();
  });

  it("Stop sweeps Ondo, waits for a readable position, then closes each leg's ledger clamped by the real position (DEC-436)", async () => {
    const { sodex, ondo, e, botId, slices } = await entered();
    const long = must(slices.find((o) => o.side === "buy"));
    const short = must(slices.find((o) => o.side === "sell"));
    // Leg long: thêm 0.5 vị thế tay trên cùng market (Keep) → chỉ đóng phần của bot. Leg short khớp sổ cái.
    ondo.positions.set(long.market, {
      size: (Number(long.quantity) + 0.5).toString(),
      entryPrice: "100",
    });
    ondo.positions.set(short.market, { size: `-${short.quantity}`, entryPrice: "100" });
    ondo.closeLeaves.set(long.market, "0.5");
    ondo.positionsFail = true;
    await db.update(bots).set({ state: "stopping", closeOnStop: true }).where(eq(bots.id, botId));
    for (let i = 0; i < 4; i += 1) {
      clock += 6_000;
      await e.tick();
    }
    // Đọc lỗi: không đóng mù, giữ `stopping`. Cancel-all chạy trên cả hai market.
    expect((await botOf(botId))?.state).toBe("stopping");
    expect(mine(ondo, botId).filter((o) => o.tag === "close")).toEqual([]);
    expect(ondo.marketsCancelled).toContainEqual([MARKET, MARKET_B]);
    ondo.positionsFail = false;
    await stopUntilDone(e, botId);
    const closes = mine(ondo, botId).filter((o) => o.tag === "close");
    expect(closes.map((o) => [o.market, o.side, o.quantity, o.reduceOnly, o.type]).sort()).toEqual(
      [
        [long.market, "sell", long.quantity, true, "market"],
        [short.market, "buy", short.quantity, true, "market"],
      ].sort(),
    );
    const b = await botOf(botId);
    expect(b?.state).toBe("stopped");
    // Sổ cái khác vị thế thật ở leg long (0.5 của người dùng): Needs attention, không đóng phần đó.
    expect(b?.needsAttention).toBe(true);
    expect(sodex.received).toEqual([]);
    await e.stop();
  });

  it("skips a leg whose real Ondo position is flat and flags it, closing only the other leg", async () => {
    const { ondo, e, botId, slices } = await entered();
    const long = must(slices.find((o) => o.side === "buy"));
    const short = must(slices.find((o) => o.side === "sell"));
    ondo.positions.set(long.market, { size: long.quantity, entryPrice: "100" });
    ondo.positions.delete(short.market);
    await db.update(bots).set({ state: "stopping", closeOnStop: true }).where(eq(bots.id, botId));
    await stopUntilDone(e, botId);
    const closes = mine(ondo, botId).filter((o) => o.tag === "close");
    expect(closes.map((o) => [o.market, o.side, o.quantity])).toEqual([
      [long.market, "sell", long.quantity],
    ]);
    const b = await botOf(botId);
    expect(b?.state).toBe("stopped");
    expect(b?.needsAttention).toBe(true);
    await e.stop();
  });

  it("pauses with HEDGE_LEGS_MISMATCH when Ondo shows a leg missing on two position checks, keeping SL and TP", async () => {
    const { ondo, md, e, botId, slices } = await entered();
    const long = must(slices.find((o) => o.side === "buy"));
    ondo.positions.set(long.market, { size: long.quantity, entryPrice: "100" });
    for (let i = 0; i < 4 && (await botOf(botId))?.state !== "paused"; i += 1) {
      clock += 30_000;
      await seconds(e, md, 1);
    }
    const b = await botOf(botId);
    expect(b?.state).toBe("paused");
    expect(b?.reasonCode).toBe(ReasonCode.hedgeLegsMismatch);
    const prot = new Set(
      mine(ondo, botId)
        .filter((o) => o.stop !== undefined)
        .map((o) => o.clOrdID),
    );
    expect(prot.size).toBe(4);
    expect(ondo.cancelled.filter((id) => prot.has(id))).toEqual([]);
    expect(ondo.marketsCancelled).toEqual([]);
    await e.stop();
  });
});

describe("Ondo shard pin (S2, DEC-439, #728)", () => {
  it("uses the pinned SoDEX account as the shard key, else the Ondo account id", () => {
    expect(ondoShardKey({ id: "ondo-1", shardSodexAccountId: "sodex-1" })).toBe("sodex-1");
    expect(ondoShardKey({ id: "ondo-1", shardSodexAccountId: null })).toBe("ondo-1");
  });

  it("fences a pinned Ondo account and its bot's orders on the SoDEX account's shard", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const s = await seedSodexBot("stopped");
    const [acc] = await db
      .insert(ondoAccounts)
      .values({
        userId: s.userId,
        environment: "sandbox",
        keyId: `ondoKeyId_TESTONLY${String(Math.random()).slice(2, 8)}`,
        secretCiphertext: "vault:v1:test",
        kmsKeyRef: "vault-transit:drift-ondo",
        last4: "ONLY",
        scopes: ["trade"],
        status: "active",
        shardSodexAccountId: s.accountId,
      })
      .returning();
    const pinned = acc?.id ?? "";
    const botId = await insertBot(
      s.userId,
      { venue: "ondo", ondoAccountId: pinned },
      MARKET,
      "starting",
    );
    const free = await seedOndoBot();
    const e = makeEngine(sodex, ondo, true);
    await e.tick();
    expect(e.fenceOfAccount(pinned)?.shard).toBe(shardOf(s.accountId, SHARDS));
    expect(e.fenceOfAccount(free.accountId)?.shard).toBe(shardOf(free.accountId, SHARDS));
    await e.onPrice(MARKET, "100", clock);
    expect(ondo.accounts).toContain(`ondo:${pinned}`);
    expect((await ordersOf(botId)).length).toBeGreaterThan(0);
    expect((await botOf(botId))?.state).toBe("running");
    await e.stop();
  });
});
