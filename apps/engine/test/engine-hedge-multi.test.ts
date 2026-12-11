import {
  apiKeys,
  botEvents,
  botRuntime,
  botVersions,
  bots,
  createDb,
  ondoAccounts,
  orders,
  runMigrations,
  sodexAccounts,
  users,
  type Db,
} from "@drift/db";
import { AppError, ErrorCode, ReasonCode } from "@drift/shared";
import { clOrdPrefix, type OrderIntent } from "@drift/strategies";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { Engine, STOP_GIVE_UP_MS, type OndoMarketReader } from "../src/engine";
import type {
  AccountRef,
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

// Hedge `two_exchanges` (DEC-439, H6c #728): một bot `multi`, leg A trên SoDEX (`ETH-USD`, account SoDEX), leg B trên Ondo
// Perps (`ETH-USD.P`, account Ondo đã ghim). Postgres + Redis thật, hai sàn là gateway giả (không mạng, không key thật).
// Kiểm định tuyến lệnh theo leg, cột account của dòng lệnh, fill từ stream từng sàn, nhánh không nạp (account Ondo không
// ghim / không active / công tắc tắt), Stop từng leg trên sàn của leg, và sàn không phản hồi (HEDGE_VENUE_DOWN).

const SHARDS = 4;
const SODEX_M = "ETH-USD";
const ONDO_M = "ETH-USD.P";
const rules = { tickSize: "0.01", stepSize: "0.01", minQuantity: "0.01", minNotional: "1" };
/** Cảnh báo engine ghi (để kiểm sàn trong log, #746). */
const warns: { detail: Record<string, unknown>; msg: string }[] = [];
const log = {
  info: () => undefined,
  warn: (...args: unknown[]) => {
    const [detail, msg] = args;
    if (typeof detail === "object" && detail !== null && typeof msg === "string")
      warns.push({ detail: detail as Record<string, unknown>, msg });
  },
  error: () => undefined,
};

interface Pos {
  size: string;
  entryPrice: string;
}

/** Gateway giả chung: nhớ lệnh, account của mỗi lời gọi; lệnh huỷ thành `cancelled` khi tra lại; lệnh đóng đặt vị thế. */
class Recorder<A extends { id: string; venue: string }> {
  readonly received: OrderIntent[] = [];
  readonly accounts: string[] = [];
  readonly book = new Map<string, LookupResult>();
  readonly cancelled: string[] = [];
  readonly settings = new Map<string, LeverageSetting>();
  positions = new Map<string, Pos>();
  /** Lỗi khi đọc vị thế (null = đọc được). */
  positionsError: Error | null = null;
  /** Lỗi cho từng lần đọc vị thế kế tiếp, mỗi lỗi một lần (rồi về `positionsError`). */
  positionsErrorsOnce: Error[] = [];
  /** Số lần đọc vị thế (gồm lần thăm dò của DEC-442). */
  positionReads = 0;
  /** Lỗi khi huỷ (null = huỷ được). */
  cancelError: Error | null = null;
  /** Lỗi khi tra lệnh (null = tra được). */
  lookupError: Error | null = null;
  /** Approval builder fee mà sàn trả (chỉ SoDEX đọc). */
  approved = true;
  readonly closeLeaves = new Map<string, string>();
  /** Mã từ chối cho từng lệnh phần (`:in` / `:out`) kế tiếp, mỗi mã một lần (DEC-445). */
  rejectSlices: string[] = [];
  #n = 0;
  constructor(readonly idOf: (n: number) => bigint | string) {}

  protected touch(a: A) {
    this.accounts.push(`${a.venue}:${a.id}`);
  }
  #end(clOrdID: string) {
    const cur = this.book.get(clOrdID);
    if (cur?.status === "open") this.book.set(clOrdID, { ...cur, status: "cancelled" });
  }
  submit(a: A, list: readonly OrderIntent[]): Promise<SubmitResult[]> {
    this.touch(a);
    return Promise.resolve(
      list.map((o): SubmitResult => {
        this.received.push(o);
        if (/:(in|out)\d/.test(o.tag) && this.rejectSlices.length > 0) {
          const code = this.rejectSlices.shift() ?? "";
          return { clOrdID: o.clOrdID, outcome: "rejected", code, message: null };
        }
        if (o.tag === "close")
          this.positions.set(o.market, {
            size: this.closeLeaves.get(o.market) ?? "0",
            entryPrice: "100",
          });
        this.#n += 1;
        const orderId = this.idOf(this.#n);
        this.book.set(o.clOrdID, { status: "open", filledQty: "0", avgPrice: null, orderId });
        return { clOrdID: o.clOrdID, outcome: "ok", orderId };
      }),
    );
  }
  cancel(a: A, list: readonly { clOrdID: string }[]): Promise<CancelResult[]> {
    this.touch(a);
    if (this.cancelError !== null) return Promise.reject(this.cancelError);
    for (const o of list) this.#end(o.clOrdID);
    this.cancelled.push(...list.map((o) => o.clOrdID));
    return Promise.resolve(list.map((o): CancelResult => ({ clOrdID: o.clOrdID, outcome: "ok" })));
  }
  modifyStop(a: A): Promise<ModifyStopResult> {
    this.touch(a);
    return Promise.resolve({ outcome: "ok" });
  }
  lookup(a: A, o: { clOrdID: string }): Promise<LookupResult> {
    this.touch(a);
    if (this.lookupError !== null) return Promise.reject(this.lookupError);
    return Promise.resolve(this.book.get(o.clOrdID) ?? { status: "not_found" });
  }
  tradesOf(a: A): Promise<OrderTrade[]> {
    this.touch(a);
    return Promise.resolve([]);
  }
  recentTrades(a: A): Promise<(OrderTrade & { clOrdID: string })[]> {
    this.touch(a);
    return Promise.resolve([]);
  }
  readPositions(a: A): Promise<Map<string, Pos>> {
    this.touch(a);
    this.positionReads += 1;
    const once = this.positionsErrorsOnce.shift();
    if (once !== undefined) return Promise.reject(once);
    if (this.positionsError !== null) return Promise.reject(this.positionsError);
    return Promise.resolve(new Map(this.positions));
  }
  setLeverage(
    a: A,
    input: { market: string; leverage: number; marginMode: "cross" | "isolated" },
  ): Promise<LeverageResult> {
    this.touch(a);
    this.settings.set(input.market, { leverage: input.leverage, marginMode: input.marginMode });
    return Promise.resolve({ outcome: "ok" });
  }
  readLeverage(
    a: A,
    market: string,
  ): Promise<{ setting: LeverageSetting | null; position: LeverageSetting | null }> {
    this.touch(a);
    return Promise.resolve({ setting: this.settings.get(market) ?? null, position: null });
  }
  builderApproved(a: A): Promise<boolean> {
    this.touch(a);
    return Promise.resolve(this.approved);
  }
}

class FakeSodex extends Recorder<AccountRef> implements Gateway {
  constructor() {
    super((n) => BigInt(n));
  }
}

class FakeOndo extends Recorder<OndoAccountRef> implements OndoGatewayApi {
  readonly marketsCancelled: string[][] = [];
  readonly openReads: string[] = [];
  constructor() {
    super((n) => n.toString(16).padStart(32, "0"));
  }
  openOrders(
    a: OndoAccountRef,
    market: string,
  ): Promise<{ clOrdID: string | null; market: string }[]> {
    this.touch(a);
    this.openReads.push(market);
    return Promise.resolve([]);
  }
  cancelMarkets(a: OndoAccountRef, markets: readonly string[]): Promise<CancelMarketResult[]> {
    this.touch(a);
    this.marketsCancelled.push([...markets]);
    for (const o of this.received)
      if (markets.includes(o.market)) {
        const cur = this.book.get(o.clOrdID);
        if (cur?.status === "open") this.book.set(o.clOrdID, { ...cur, status: "cancelled" });
      }
    return Promise.resolve(markets.map((market) => ({ market, outcome: "ok" as const })));
  }
}

/** Dữ liệu thị trường Ondo giả (Redis của marketdata, DEC-423): chỉ market Ondo của bot. */
class FakeOndoMarket implements OndoMarketReader {
  lastPrice: { price: string; at: number } | null = null;
  top: { bid: string; ask: string; at: number } | null = null;
  rules(market: string) {
    return Promise.resolve(market === ONDO_M ? rules : undefined);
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
      t === null
        ? null
        : { bid: t.bid, ask: t.ask, bidNotional: "50000", askNotional: "50000", at: t.at },
    );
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
});
afterEach(() => {
  for (const e of engines.splice(0)) e.kill();
});

function newRedis() {
  const r = new Redis(`redis://${redisC.getHost()}:${String(redisC.getMappedPort(6379))}`);
  redises.push(r);
  return r;
}

/** Đỉnh sổ SoDEX giả (REST orderbook) cho nhịp `books` của Hedge. */
let sodexTop = { bid: "99.98", ask: "100.02" };

function makeEngine(sodex: FakeSodex, ondo: FakeOndo, md: FakeOndoMarket, ondoEnabled = true) {
  const e = new Engine({
    db,
    redis: newRedis(),
    gateway: sodex,
    workerId: "w1",
    log,
    now: () => clock,
    leaseTtlMs: 30_000,
    shards: SHARDS,
    // SoDEX không có market Ondo: rules của leg Ondo chỉ đến từ `md:instr:ondo` (DEC-423).
    rules: (m) => Promise.resolve(m === ONDO_M ? undefined : rules),
    orderbook: (m) =>
      Promise.resolve(
        m === SODEX_M ? { ...sodexTop, bidNotional: "50000", askNotional: "50000" } : null,
      ),
    depthCapMarkets: { all: false, markets: [] },
    feeCheckMs: 0,
    ondoEnabled,
    ondo: { gateway: ondo, market: md },
  });
  engines.push(e);
  return e;
}

const hedgeConfig = () => ({
  mode: "two_exchanges",
  marketA: SODEX_M,
  marketOndo: ONDO_M,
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

async function newUser() {
  const [u] = await db
    .insert(users)
    .values({ email: `${String(Math.random())}@x.test` })
    .returning();
  return u?.id ?? "";
}

/**
 * Bot `multi`: account SoDEX (key active) + account Ondo, mặc định `active` và ghim vào account SoDEX đó (S2). `pin: false`
 * = account Ondo không ghim (Q3).
 */
async function seedMulti(
  opts: {
    ondoStatus?: "active" | "deleted";
    pin?: boolean;
    state?: string;
    config?: Record<string, unknown>;
  } = {},
) {
  const userId = await newUser();
  const [s] = await db
    .insert(sodexAccounts)
    .values({
      userId,
      address: "0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db",
      sodexAccountId: BigInt(Math.floor(Math.random() * 1e9)),
      network: "mainnet",
      status: "connected",
    })
    .returning();
  const sodexId = s?.id ?? "";
  await db.insert(apiKeys).values({
    sodexAccountId: sodexId,
    name: "DRIFT",
    publicKey: "0x1563915e194D8CfBA1943570603F7606A3115508",
    ciphertext: "vault:v1:test",
    kmsKeyRef: "test",
    last4: "5508",
    permissionsMask: 14,
    expiresAt: new Date(clock + 1e10),
    status: "active",
  });
  const status = opts.ondoStatus ?? "active";
  const [o] = await db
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
      shardSodexAccountId: opts.pin === false ? null : sodexId,
    })
    .returning();
  const ondoId = o?.id ?? "";
  const [bot] = await db
    .insert(bots)
    .values({
      userId,
      venue: "multi",
      sodexAccountId: sodexId,
      ondoAccountId: ondoId,
      strategy: "hedge",
      market: SODEX_M,
      engine: "perps",
      name: "Hedge",
      state: (opts.state ?? "starting") as "starting",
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
      config: { ...hedgeConfig(), ...opts.config },
    })
    .returning();
  await db
    .update(bots)
    .set({ activeVersionId: version?.id ?? "" })
    .where(eq(bots.id, botId));
  return { botId, sodexId, ondoId, userId };
}

const botOf = async (botId: string) => (await db.select().from(bots).where(eq(bots.id, botId)))[0];
const ordersOf = (botId: string) => db.select().from(orders).where(eq(orders.botId, botId));
const mine = (g: { received: OrderIntent[] }, botId: string) =>
  g.received.filter((o) => o.clOrdID.startsWith(clOrdPrefix(botId)));
const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("missing");
  return v;
};

/** Một giây: giá SoDEX (NATS) và giá / sổ Ondo (Redis) mới, rồi một vòng engine. */
async function seconds(e: Engine, md: FakeOndoMarket, n: number) {
  for (let i = 0; i < n; i += 1) {
    clock += 1_000;
    md.top = { bid: "100.03", ask: "100.07", at: clock };
    md.lastPrice = { price: "100.05", at: clock };
    await e.onPrice(SODEX_M, "100.00", clock);
    await e.pollOndoMarkets();
    await e.tick();
  }
}

/** Bot `multi` đang chạy, đã gửi phần đầu ở cả hai leg; `fill` = khớp hết qua stream của từng sàn. */
async function entered(fill = true, config?: Record<string, unknown>) {
  const sodex = new FakeSodex();
  const ondo = new FakeOndo();
  const md = new FakeOndoMarket();
  sodexTop = { bid: "99.98", ask: "100.02" };
  const seeded = await seedMulti(config === undefined ? {} : { config });
  const e = makeEngine(sodex, ondo, md);
  for (
    let i = 0;
    i < 10 && mine(sodex, seeded.botId).length + mine(ondo, seeded.botId).length < 2;
    i += 1
  )
    await seconds(e, md, 1);
  const sliceA = must(mine(sodex, seeded.botId).find((o) => o.tag.includes(":in1:")));
  const sliceB = must(mine(ondo, seeded.botId).find((o) => o.tag.includes(":in1:")));
  if (fill) {
    clock += 1;
    await e.onFill(
      seeded.sodexId,
      sliceA.clOrdID,
      sliceA.quantity,
      sliceA.price ?? "100",
      "0",
      clock,
    );
    clock += 1;
    await e.onFill(
      seeded.ondoId,
      sliceB.clOrdID,
      sliceB.quantity,
      sliceB.price ?? "100",
      "0",
      clock,
    );
  }
  return { sodex, ondo, md, e, sliceA, sliceB, ...seeded };
}

async function ledgers(botId: string) {
  const [rt] = await db
    .select({ state: botRuntime.state })
    .from(botRuntime)
    .where(eq(botRuntime.botId, botId));
  return (rt?.state as { ledgers: Record<"A" | "B", { position: string }> }).ledgers;
}

/** DEC-444: trạng thái chờ sàn của bot (null = không chờ). */
async function waitingOf(botId: string) {
  const [rt] = await db
    .select({ state: botRuntime.state })
    .from(botRuntime)
    .where(eq(botRuntime.botId, botId));
  return (
    (rt?.state as { venueWaiting?: { venue: string; cause: string } | null }).venueWaiting ?? null
  );
}

/** DEC-444: nhảy qua 15 phút chờ (giá vẫn mới), rồi vài nhịp engine. */
async function waitOut(e: Engine, md: FakeOndoMarket) {
  clock += 15 * 60_000;
  await seconds(e, md, 3);
}

/** Decisions của bot (`decision | why`). */
async function decisions(botId: string) {
  return (
    await db
      .select({ decision: botEvents.decision, why: botEvents.why })
      .from(botEvents)
      .where(eq(botEvents.botId, botId))
  ).map((x) => `${x.decision ?? ""} | ${x.why ?? ""}`);
}

describe("Hedge two_exchanges on SoDEX and Ondo (#728)", () => {
  it("routes leg A only to SoDEX and leg B only to Ondo, each with its own account and leverage", async () => {
    const { sodex, ondo, e, botId, sodexId, ondoId, sliceA, sliceB } = await entered(false);
    // Short ở sàn giá cao hơn (Ondo 100.05 > SoDEX 100.00), lệnh passive theo sổ của từng sàn.
    expect([sliceA.market, sliceA.side, sliceA.price, sliceA.reduceOnly]).toEqual([
      SODEX_M,
      "buy",
      "99.98",
      false,
    ]);
    expect([sliceB.market, sliceB.side, sliceB.price, sliceB.reduceOnly]).toEqual([
      ONDO_M,
      "sell",
      "100.07",
      false,
    ]);
    expect(mine(sodex, botId).every((o) => o.market === SODEX_M)).toBe(true);
    expect(mine(ondo, botId).every((o) => o.market === ONDO_M)).toBe(true);
    expect(new Set(sodex.accounts)).toEqual(new Set([`sodex:${sodexId}`]));
    expect(new Set(ondo.accounts)).toEqual(new Set([`ondo:${ondoId}`]));
    // Leg SoDEX isolated, leg Ondo cross (Ondo chỉ có cross), mỗi leg trên sàn của nó.
    expect(sodex.settings.get(SODEX_M)).toEqual({ leverage: 3, marginMode: "isolated" });
    expect(sodex.settings.has(ONDO_M)).toBe(false);
    expect(ondo.settings.get(ONDO_M)).toEqual({ leverage: 3, marginMode: "cross" });
    expect(ondo.settings.has(SODEX_M)).toBe(false);
    // Dòng lệnh mang account của leg (CHECK `orders_venue_account_ck`).
    for (const o of await ordersOf(botId))
      expect([o.market, o.sodexAccountId, o.ondoAccountId]).toEqual(
        o.market === SODEX_M ? [SODEX_M, sodexId, null] : [ONDO_M, null, ondoId],
      );
    expect((await botOf(botId))?.state).toBe("running");
    await e.stop();
  });

  it("books fills from each venue's stream and protects each leg on its own venue", async () => {
    const { sodex, ondo, e, botId, sliceA, sliceB } = await entered();
    const l = await ledgers(botId);
    expect(l.A.position).toBe(sliceA.quantity);
    expect(l.B.position).toBe(`-${sliceB.quantity}`);
    const protA = mine(sodex, botId).filter((o) => o.reduceOnly);
    const protB = mine(ondo, botId).filter((o) => o.reduceOnly);
    expect(protA.length).toBeGreaterThan(0);
    expect(protB.length).toBeGreaterThan(0);
    expect(protA.every((o) => o.market === SODEX_M)).toBe(true);
    // Leg Ondo: TP là lệnh stop `takeProfit` của Ondo (nativeTakeProfit chỉ cho leg Ondo).
    expect(protB.map((o) => o.stop?.kind ?? "sl").sort()).toEqual(["sl", "tp"]);
    expect(protB.every((o) => o.market === ONDO_M)).toBe(true);
    expect(protA.some((o) => o.stop?.kind === "tp")).toBe(false);
    await e.stop();
  });

  it("does not load a multi bot whose Ondo account is not pinned, not active, or when Ondo is off", async () => {
    const cases = [
      { seed: { pin: false }, enabled: true, linked: true },
      { seed: { ondoStatus: "deleted" as const }, enabled: true, linked: false },
      { seed: {}, enabled: false, linked: false },
    ];
    for (const c of cases) {
      const sodex = new FakeSodex();
      const ondo = new FakeOndo();
      const md = new FakeOndoMarket();
      const { botId } = await seedMulti(c.seed);
      const e = makeEngine(sodex, ondo, md, c.enabled);
      await seconds(e, md, 3);
      const b = await botOf(botId);
      expect(b?.state).toBe("paused");
      expect(b?.reasonCode).toBe(ReasonCode.apiKeyDeleted);
      expect(mine(sodex, botId)).toEqual([]);
      expect(mine(ondo, botId)).toEqual([]);
      const events = await db
        .select({ decision: botEvents.decision })
        .from(botEvents)
        .where(eq(botEvents.botId, botId));
      expect(
        events.some((x) => x.decision === "Ondo Perps key not linked to this SoDEX account"),
      ).toBe(c.linked);
      await e.stop();
      await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
    }
  });

  it("Stop closes each leg on its own venue clamped by that venue's position; a failed read on one venue keeps stopping", async () => {
    const { sodex, ondo, e, botId, sliceA, sliceB } = await entered();
    // Leg SoDEX: sàn chỉ còn một nửa (sổ cái lệch) → đóng phần thật, Needs attention. Leg Ondo khớp sổ cái.
    const half = (Number(sliceA.quantity) / 2).toString();
    sodex.positions.set(SODEX_M, { size: half, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    // Vị thế tay của account Ondo trên market khác: không thuộc bot, không đóng.
    ondo.positions.set("BTC-USD.P", { size: "1", entryPrice: "100" });
    ondo.positionsError = new Error("ondo positions read failed");
    await db.update(bots).set({ state: "stopping", closeOnStop: true }).where(eq(bots.id, botId));
    for (let i = 0; i < 4; i += 1) {
      clock += 6_000;
      await e.tick();
    }
    expect((await botOf(botId))?.state).toBe("stopping");
    expect(mine(sodex, botId).filter((o) => o.tag === "close")).toEqual([]);
    expect(mine(ondo, botId).filter((o) => o.tag === "close")).toEqual([]);
    // Quét Ondo chỉ trên market của leg Ondo, với account Ondo.
    expect(ondo.marketsCancelled).toEqual([[ONDO_M]]);
    ondo.positionsError = null;
    for (let i = 0; i < 12 && (await botOf(botId))?.state !== "stopped"; i += 1) {
      clock += 6_000;
      await e.tick();
    }
    const closeA = mine(sodex, botId).filter((o) => o.tag === "close");
    const closeB = mine(ondo, botId).filter((o) => o.tag === "close");
    expect(closeA.map((o) => [o.market, o.side, o.quantity, o.reduceOnly, o.type])).toEqual([
      [SODEX_M, "sell", half, true, "market"],
    ]);
    expect(closeB.map((o) => [o.market, o.side, o.quantity, o.reduceOnly, o.type])).toEqual([
      [ONDO_M, "buy", sliceB.quantity, true, "market"],
    ]);
    const rows = await ordersOf(botId);
    const rowOf = (id: string) => must(rows.find((o) => o.clOrdId === id));
    expect(rowOf(must(closeA[0]).clOrdID).sodexAccountId).not.toBeNull();
    expect(rowOf(must(closeB[0]).clOrdID).ondoAccountId).not.toBeNull();
    const b = await botOf(botId);
    expect(b?.state).toBe("stopped");
    expect(b?.needsAttention).toBe(true);
    await e.stop();
  });

  it("waits (still running) after Ondo REST fails for 30 s and pauses HEDGE_VENUE_DOWN only after 15 min; RATE_LIMITED never counts (DEC-444)", async () => {
    for (const rateLimited of [true, false]) {
      const { sodex, ondo, md, e, botId, sliceA, sliceB } = await entered();
      sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
      ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
      await seconds(e, md, 35);
      expect((await botOf(botId))?.state).toBe("running");
      ondo.positionsError = rateLimited
        ? new AppError(ErrorCode.rateLimited, "Ondo rate limit reached")
        : new Error("ETIMEDOUT");
      for (let i = 0; i < 80 && (await waitingOf(botId)) === null; i += 1) await seconds(e, md, 1);
      expect((await botOf(botId))?.state).toBe("running");
      if (rateLimited) {
        expect(await waitingOf(botId)).toBeNull();
      } else {
        expect(await waitingOf(botId)).toMatchObject({ venue: "ondo", cause: "rest" });
        expect((await botOf(botId))?.needsAttention).toBe(false);
        await waitOut(e, md);
        const b = await botOf(botId);
        expect(b?.state).toBe("paused");
        expect(b?.reasonCode).toBe(ReasonCode.hedgeVenueDown);
        expect(b?.needsAttention).toBe(true);
      }
      await e.stop();
      await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
    }
  });
  it("one slow SoDEX request that times out is one try: never pauses, the probe clears it (DEC-442)", async () => {
    const { sodex, ondo, md, e, botId, sliceA, sliceB } = await entered();
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    await seconds(e, md, 35);
    // Bot 01a26363: một request duy nhất treo tới timeout, trả lỗi khi mốc 30 s đã qua.
    sodex.positionsErrorsOnce = [new Error("SoDEX request timed out")];
    const reads = sodex.positionReads;
    await seconds(e, md, 60);
    expect((await botOf(botId))?.state).toBe("running");
    expect(sodex.positionsErrorsOnce).toEqual([]);
    // Có thăm dò sau lần lỗi, và nó thành công.
    expect(sodex.positionReads).toBeGreaterThan(reads + 1);
    expect(await decisions(botId)).not.toContainEqual(expect.stringContaining("didn't answer"));
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("SoDEX failing 30 s with at least 3 separate tries starts the wait; a success in between starts over (DEC-442, DEC-444)", async () => {
    const { sodex, ondo, md, e, botId, sliceA, sliceB } = await entered();
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    await seconds(e, md, 35);
    // Lỗi 25 s, một lần thành công, lại lỗi 25 s: không lúc nào đủ 30 s không có thành công.
    sodex.positionsError = new Error("ETIMEDOUT");
    await seconds(e, md, 25);
    sodex.positionsError = null;
    await seconds(e, md, 6);
    sodex.positionsError = new Error("ETIMEDOUT");
    await seconds(e, md, 25);
    expect((await botOf(botId))?.state).toBe("running");
    expect(await waitingOf(botId)).toBeNull();
    // Còn lỗi: engine thăm dò mỗi 5 s nên đủ 3 lần thử riêng biệt, chờ khi qua 30 s (vẫn running).
    const reads = sodex.positionReads;
    for (let i = 0; i < 40 && (await waitingOf(botId)) === null; i += 1) await seconds(e, md, 1);
    expect((await botOf(botId))?.state).toBe("running");
    expect(await waitingOf(botId)).toMatchObject({ venue: "sodex", cause: "rest" });
    expect(sodex.positionReads - reads).toBeGreaterThanOrEqual(1);
    expect(await decisions(botId)).toContainEqual(
      "Waiting: SoDEX is not responding. | No new slices; stop loss and take profit stay on each exchange.",
    );
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("slices go post-only at the newest WS book, not the older REST read (DEC-445)", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const md = new FakeOndoMarket();
    // Sổ REST SoDEX (cache tới 3 s) đứng ở 99.98 / 100.02; sổ WS `md.<market>.book` đã chạy xuống 99.90 / 99.93.
    sodexTop = { bid: "99.98", ask: "100.02" };
    const { botId } = await seedMulti({});
    const e = makeEngine(sodex, ondo, md);
    for (let i = 0; i < 10 && mine(sodex, botId).length === 0; i += 1) {
      clock += 1_000;
      md.top = { bid: "100.03", ask: "100.07", at: clock };
      md.lastPrice = { price: "100.05", at: clock };
      e.onFarmBook({ s: SODEX_M, b: "99.90", a: "99.93", E: clock, at: clock }, clock);
      await e.onPrice(SODEX_M, "99.91", clock);
      await e.pollOndoMarkets();
      await e.tick();
    }
    const a = must(mine(sodex, botId).find((o) => o.tag.includes(":in1:")));
    const b = must(mine(ondo, botId).find((o) => o.tag.includes(":in1:")));
    // SoDEX rẻ hơn: Long SoDEX ở bid WS, Short Ondo ở ask Ondo. Cả hai post-only.
    expect([a.side, a.type, a.price, a.timeInForce]).toEqual(["buy", "limit", "99.9", "GTX"]);
    expect([b.side, b.type, b.price, b.timeInForce]).toEqual(["sell", "limit", "100.07", "GTX"]);
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("a slice refused as PostOnly is placed again at the new book: no pause, no error line (DEC-445)", async () => {
    const sodex = new FakeSodex();
    const ondo = new FakeOndo();
    const md = new FakeOndoMarket();
    sodexTop = { bid: "99.98", ask: "100.02" };
    sodex.rejectSlices = ["PostOnly"];
    const { botId } = await seedMulti({});
    const e = makeEngine(sodex, ondo, md);
    const slices = () => mine(sodex, botId).filter((o) => o.tag.includes(":in1:A"));
    for (let i = 0; i < 10 && slices().length < 2; i += 1) await seconds(e, md, 1);
    const [first, again] = slices();
    expect(must(first).tag).toContain(":t1");
    expect(must(again).tag).toContain(":t2");
    expect(must(again).timeInForce).toBe("GTX");
    // Lệnh Ondo của lần thử 1 vẫn nằm sổ: không huỷ, không đặt lại.
    expect(mine(ondo, botId).filter((o) => o.tag.includes(":in1:"))).toHaveLength(1);
    const [bot] = await db.select({ state: bots.state }).from(bots).where(eq(bots.id, botId));
    expect(bot?.state).toBe("running");
    const events = await db
      .select({ type: botEvents.type, decision: botEvents.decision })
      .from(botEvents)
      .where(eq(botEvents.botId, botId));
    expect(events.filter((x) => x.type === "error")).toEqual([]);
    expect(events.some((x) => x.decision?.startsWith("Order refused") === true)).toBe(false);
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("Ondo exit limits: the engine reads the Ondo position before each send, clamps the size and sends nothing on a flat leg (DEC-443)", async () => {
    const { sodex, ondo, md, e, botId, sodexId, ondoId, sliceA, sliceB } = await entered(true, {
      holdMinMin: 1,
      holdMaxMin: 1,
    });
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    // Giữ 1 phút; ngay trước khi ra, người dùng đóng tay một nửa leg Ondo.
    await seconds(e, md, 55);
    const half = (Number(sliceB.quantity) / 2).toString();
    ondo.positions.set(ONDO_M, { size: `-${half}`, entryPrice: "100" });
    const exits = () => mine(ondo, botId).filter((o) => o.tag.includes(":out1:"));
    for (let i = 0; i < 30 && exits().length === 0; i += 1) await seconds(e, md, 1);
    const first = must(exits()[0]);
    expect([first.side, first.type, first.timeInForce, first.quantity]).toEqual([
      "buy",
      "limit",
      "GTX",
      half,
    ]);
    // Leg Ondo đã về 0 (TP / người dùng đóng): lần thử sau không gửi gì tới Ondo, chiến lược nhận lần từ chối.
    ondo.positions.set(ONDO_M, { size: "0", entryPrice: "0" });
    const sent = exits().length;
    // Hết `retryWaitSec`: bot huỷ lần thử 1 (sàn xác nhận qua stream) rồi thử lại; engine đọc vị thế Ondo = 0, không gửi.
    const closed = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      await seconds(e, md, 1);
      for (const [g, acc] of [
        [sodex, sodexId],
        [ondo, ondoId],
      ] as const)
        for (const id of g.cancelled)
          if (!closed.has(id)) {
            closed.add(id);
            await e.onOrderClosed(acc, id, "cancelled", clock);
          }
    }
    expect(exits().length).toBe(sent);
    expect(await decisions(botId)).toContainEqual(expect.stringContaining("NO_OPEN_POSITION"));
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("keeps the Ondo dead man's switch off for a multi bot's Ondo account (DEC-440)", async () => {
    const { e, ondoId, botId } = await entered();
    const acc = e.activeOndoAccounts().find((x) => x.account.id === ondoId);
    expect(acc?.deadMan).toBe(false);
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("still cancels the SoDEX slice when the Ondo cancel fails (review #738 S2)", async () => {
    const { sodex, ondo, md, e, botId, sliceA } = await entered(false);
    ondo.cancelError = new Error("ETIMEDOUT");
    for (let i = 0; i < 90 && !sodex.cancelled.includes(sliceA.clOrdID); i += 1)
      await seconds(e, md, 1);
    expect(sodex.cancelled).toContain(sliceA.clOrdID);
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("an Ondo answer that doesn't match our schema never pauses the bot and is never blamed on SoDEX (#746)", async () => {
    // Bot 01a26363: mỗi lần tra SL / TP của leg Ondo (không có `size`) ném lỗi schema của client Ondo.
    const { sodex, ondo, md, e, botId, sliceA, sliceB, ondoId } = await entered();
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    await seconds(e, md, 35);
    expect((await botOf(botId))?.state).toBe("running");
    const mismatch = () =>
      new AppError(ErrorCode.ondoUnavailable, "Ondo response did not match schema", {
        path: "/v1/perps/orders/client:dkdy766-1-8q7tqcq2zww4-0",
        issues: ["size"],
        schemaMismatch: true,
      });
    ondo.lookupError = mismatch();
    ondo.positionsError = mismatch();
    warns.length = 0;
    await seconds(e, md, 90);
    const b = await botOf(botId);
    expect(b?.state).toBe("running");
    expect(b?.reasonCode).toBeNull();
    // Lỗi đối soát của account Ondo ghi đúng sàn Ondo, không ghi "SoDEX step failed".
    const steps = warns.filter((w) =>
      w.msg.endsWith("step failed for one account; retrying next tick"),
    );
    expect(steps.length).toBeGreaterThan(0);
    for (const w of steps) {
      expect(w.detail.accountId).toBe(ondoId);
      expect(w.detail.venue).toBe("ondo");
      expect(w.msg.startsWith("Ondo ")).toBe(true);
    }
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("no fresh SoDEX price for 30 s waits with cause price; after 15 min pauses and says no fresh price, not didn't answer (#746, DEC-444)", async () => {
    const { sodex, ondo, md, e, botId, sliceA, sliceB } = await entered();
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    await seconds(e, md, 35);
    expect((await botOf(botId))?.state).toBe("running");
    // Bot 01a26363: marketdata mất leader, giá SoDEX ngừng; REST SoDEX vẫn trả lời, Ondo vẫn có giá.
    const noSodexPrice = async (n: number) => {
      for (let i = 0; i < n; i += 1) {
        clock += 1_000;
        md.top = { bid: "100.03", ask: "100.07", at: clock };
        md.lastPrice = { price: "100.05", at: clock };
        await e.pollOndoMarkets();
        await e.tick();
      }
    };
    for (let i = 0; i < 60 && (await waitingOf(botId)) === null; i += 1) await noSodexPrice(1);
    expect((await botOf(botId))?.state).toBe("running");
    expect(await waitingOf(botId)).toMatchObject({ venue: "sodex", cause: "price" });
    clock += 15 * 60_000;
    await noSodexPrice(3);
    const b = await botOf(botId);
    expect(b?.state).toBe("paused");
    expect(b?.reasonCode).toBe(ReasonCode.hedgeVenueDown);
    const [rt] = await db
      .select({ state: botRuntime.state })
      .from(botRuntime)
      .where(eq(botRuntime.botId, botId));
    expect((rt?.state as { venueDown?: unknown }).venueDown).toEqual({
      venue: "sodex",
      cause: "price",
    });
    const why = await decisions(botId);
    expect(why).toContainEqual(expect.stringContaining("No fresh SoDEX price for"));
    expect(why.some((x) => x.includes("didn't answer"))).toBe(false);
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("waits when SoDEX REST fails for 30 s, pauses HEDGE_VENUE_DOWN after 15 min (DEC-444)", async () => {
    const { sodex, ondo, md, e, botId, sliceA, sliceB } = await entered();
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    await seconds(e, md, 35);
    expect((await botOf(botId))?.state).toBe("running");
    sodex.positionsError = new Error("ETIMEDOUT");
    for (let i = 0; i < 120 && (await waitingOf(botId)) === null; i += 1) await seconds(e, md, 1);
    expect((await botOf(botId))?.state).toBe("running");
    await waitOut(e, md);
    const b = await botOf(botId);
    expect(b?.state).toBe("paused");
    expect(b?.reasonCode).toBe(ReasonCode.hedgeVenueDown);
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });
});

/**
 * H6f (#731): ba kịch bản đầu cuối của S14.1 với hai sàn giả, Postgres + Redis thật: sàn không phản hồi giữa vị thế, Stop
 * khi account Ondo có vị thế tay trên cùng market, revoke builder fee SoDEX.
 */
describe("Hedge two_exchanges scenarios (#731)", () => {
  it("closes the round early once both legs together are up the target after fees, then starts the next round (DEC-441)", async () => {
    const { sodex, ondo, md, e, botId, sodexId, ondoId, sliceA, sliceB } = await entered(true, {
      earlyCloseUsdc: "1",
    });
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    const heldFrom = clock;
    // SoDEX lên khoảng 1%: leg long SoDEX lãi khoảng 2 USDC, leg short Ondo gần như đứng yên; phí đóng taker ước tính dưới 0.2.
    sodexTop = { bid: "100.98", ask: "101.02" };
    const closes = () =>
      [...mine(sodex, botId), ...mine(ondo, botId)].filter((o) => o.tag.includes(":close:"));
    for (let i = 0; i < 90 && closes().length === 0; i += 1) {
      clock += 1_000;
      md.top = { bid: "100.03", ask: "100.07", at: clock };
      md.lastPrice = { price: "100.05", at: clock };
      await e.onPrice(SODEX_M, "101.00", clock);
      await e.pollOndoMarkets();
      await e.tick();
    }
    // Không bao giờ trước một phút giữ.
    expect(clock - heldFrom).toBeGreaterThanOrEqual(60_000);
    const [closeA, closeB] = [
      must(mine(sodex, botId).find((o) => o.tag.includes(":close:"))),
      must(mine(ondo, botId).find((o) => o.tag.includes(":close:"))),
    ];
    expect([
      closeA.market,
      closeA.side,
      closeA.type,
      closeA.timeInForce,
      closeA.reduceOnly,
    ]).toEqual([SODEX_M, "sell", "market", "IOC", true]);
    expect(closeA.quantity).toBe(sliceA.quantity);
    expect([
      closeB.market,
      closeB.side,
      closeB.type,
      closeB.timeInForce,
      closeB.reduceOnly,
    ]).toEqual([ONDO_M, "buy", "market", "IOC", true]);
    expect(closeB.quantity).toBe(sliceB.quantity);
    const why = await decisions(botId);
    expect(why).toContainEqual(
      expect.stringMatching(
        /^Round 1: closing early \| Both legs together are up [\d.]+ USDC after fees \(target 1\)\.$/,
      ),
    );

    // Hai lệnh đóng khớp: vòng 1 kết thúc "closed early", vòng 2 bắt đầu theo luật thường.
    clock += 1;
    await e.onFill(sodexId, closeA.clOrdID, closeA.quantity, "100.98", "0", clock);
    clock += 1;
    await e.onFill(ondoId, closeB.clOrdID, closeB.quantity, "100.07", "0", clock);
    // Sàn báo kết thúc qua stream: hai lệnh đóng đã khớp, SL / TP của vòng đã huỷ.
    await e.onOrderClosed(sodexId, closeA.clOrdID, "filled", clock);
    await e.onOrderClosed(ondoId, closeB.clOrdID, "filled", clock);
    for (const id of sodex.cancelled) await e.onOrderClosed(sodexId, id, "cancelled", clock);
    for (const id of ondo.cancelled) await e.onOrderClosed(ondoId, id, "cancelled", clock);
    sodex.positions.set(SODEX_M, { size: "0", entryPrice: "0" });
    ondo.positions.set(ONDO_M, { size: "0", entryPrice: "0" });
    sodexTop = { bid: "99.98", ask: "100.02" };
    for (
      let i = 0;
      i < 40 && !(await decisions(botId)).some((x) => x.startsWith("Round 2 started"));
      i += 1
    )
      await seconds(e, md, 1);
    const after = await decisions(botId);
    expect(after).toContainEqual(expect.stringMatching(/^Round 1 closed after 1 min hold \| /));
    expect(after).toContainEqual(expect.stringMatching(/^Round 2 started \| /));
    expect((await botOf(botId))?.state).toBe("running");
    const [rt] = await db
      .select({ state: botRuntime.state })
      .from(botRuntime)
      .where(eq(botRuntime.botId, botId));
    expect(
      (rt?.state as { rounds: { round: number; ended: string | null }[] }).rounds[0],
    ).toMatchObject({
      round: 1,
      ended: "closed early",
    });
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("Ondo answers 521 for 47 s mid-position: never pauses, keeps SL / TP on both venues, sends no new order while waiting, continues by itself (DEC-444)", async () => {
    const { sodex, ondo, md, e, botId, sliceA, sliceB } = await entered(true, {
      holdMinMin: 30,
      holdMaxMin: 30,
    });
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    await seconds(e, md, 35);
    expect((await botOf(botId))?.state).toBe("running");
    const protA = mine(sodex, botId).filter((o) => o.reduceOnly);
    const protB = mine(ondo, botId).filter((o) => o.reduceOnly);
    expect(protA.length).toBeGreaterThan(0);
    expect(protB.length).toBeGreaterThan(0);
    const sentA = mine(sodex, botId).length;
    const sentB = mine(ondo, botId).length;

    // Ondo trả 521 trong 47 s.
    ondo.positionsError = new AppError(ErrorCode.ondoUnavailable, "Ondo answered 521");
    await seconds(e, md, 47);
    expect((await botOf(botId))?.state).toBe("running");
    expect(await waitingOf(botId)).toMatchObject({ venue: "ondo", cause: "rest" });
    expect(await decisions(botId)).toContainEqual(
      "Waiting: Ondo Perps is not responding. | No new slices; stop loss and take profit stay on each exchange.",
    );
    // Không lệnh mới nào ở cả hai sàn, SL / TP của cả hai leg không bị huỷ.
    expect(mine(sodex, botId).length).toBe(sentA);
    expect(mine(ondo, botId).length).toBe(sentB);
    for (const o of protA) expect(sodex.cancelled).not.toContain(o.clOrdID);
    for (const o of protB) expect(ondo.cancelled).not.toContain(o.clOrdID);

    // Ondo trả lời lại: ổn liên tục 30 s, đọc vị thế hai sàn khớp sổ cái → tự chạy tiếp.
    ondo.positionsError = null;
    for (let i = 0; i < 90 && (await waitingOf(botId)) !== null; i += 1) await seconds(e, md, 1);
    expect(await waitingOf(botId)).toBeNull();
    const b = await botOf(botId);
    expect(b?.state).toBe("running");
    expect(b?.needsAttention).toBe(false);
    const why = await decisions(botId);
    expect(why).toContainEqual(expect.stringMatching(/^Ondo Perps is back\. Continuing\./));
    expect(why.some((x) => x.startsWith("Paused"))).toBe(false);
    expect(mine(sodex, botId).filter((o) => o.tag.includes(":close:"))).toEqual([]);
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });

  it("Stop with a manual position on the same Ondo market closes only the bot's part; an opposite manual position leaves the Ondo leg open", async () => {
    for (const manual of ["same", "opposite"] as const) {
      const { sodex, ondo, e, botId, sliceA, sliceB } = await entered();
      sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
      // Leg Ondo của bot là Short `sliceB.quantity`. Vị thế tay cùng market: Short thêm 5 (cùng chiều) hoặc Long 5 lớn hơn
      // phần của bot (vị thế thật đảo chiều).
      ondo.positions.set(ONDO_M, {
        size:
          manual === "same"
            ? `-${(Number(sliceB.quantity) + 5).toString()}`
            : (5 - Number(sliceB.quantity)).toString(),
        entryPrice: "100",
      });
      await db.update(bots).set({ state: "stopping", closeOnStop: true }).where(eq(bots.id, botId));
      for (let i = 0; i < 16 && (await botOf(botId))?.state !== "stopped"; i += 1) {
        clock += 6_000;
        await e.tick();
      }
      const closeA = mine(sodex, botId).filter((o) => o.tag === "close");
      const closeB = mine(ondo, botId).filter((o) => o.tag === "close");
      expect(closeA.map((o) => [o.market, o.side, o.quantity, o.reduceOnly])).toEqual([
        [SODEX_M, "sell", sliceA.quantity, true],
      ]);
      const b = await botOf(botId);
      expect(b?.state).toBe("stopped");
      if (manual === "same") {
        // Chỉ đóng phần của bot (sổ cái), không đụng 5 của người dùng.
        expect(closeB.map((o) => [o.market, o.side, o.quantity, o.reduceOnly])).toEqual([
          [ONDO_M, "buy", sliceB.quantity, true],
        ]);
      } else {
        // Vị thế thật ngược chiều sổ cái: không đóng leg Ondo, Needs attention + Decisions nêu tên sàn của leg (câu của
        // Stop Hedge, DEC-436 / #712).
        expect(closeB).toEqual([]);
        expect(b?.needsAttention).toBe(true);
        expect(await decisions(botId)).toContainEqual(
          expect.stringMatching(
            /^Couldn't close your position \| ETH-USD\.P: the bot's records show -[\d.]+, Ondo Perps shows [\d.]+\./,
          ),
        );
      }
      await e.stop();
    }
  });

  it("Stop that can't read Ondo gives up after STOP_GIVE_UP_MS without closing either leg and names both exchanges", async () => {
    const { sodex, ondo, e, botId, sliceA } = await entered();
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positionsError = new Error("ETIMEDOUT");
    await db.update(bots).set({ state: "stopping", closeOnStop: true }).where(eq(bots.id, botId));
    for (let i = 0; i < 4; i += 1) {
      clock += 6_000;
      await e.tick();
    }
    expect((await botOf(botId))?.state).toBe("stopping");
    clock += STOP_GIVE_UP_MS;
    for (let i = 0; i < 4 && (await botOf(botId))?.state === "stopping"; i += 1) {
      clock += 6_000;
      await e.tick();
    }
    const b = await botOf(botId);
    expect(b?.state).toBe("stopped");
    expect(b?.needsAttention).toBe(true);
    // Không đóng mù một leg khi leg kia không đọc được (S14.1 mục 3.3).
    expect(mine(sodex, botId).filter((o) => o.tag === "close")).toEqual([]);
    expect(mine(ondo, botId).filter((o) => o.tag === "close")).toEqual([]);
    expect(await decisions(botId)).toContainEqual(
      `Couldn't confirm the stop | DeskLabs couldn't confirm that this bot's orders and position on SoDEX and Ondo Perps are settled (could not read the position). Check your open orders and ${SODEX_M} position on SoDEX and ${ONDO_M} position on Ondo Perps.`,
    );
    await e.stop();
  });

  it("records which exchange's key broke when it pauses with API_KEY_UNUSABLE", async () => {
    for (const leg of ["ondo", "sodex"] as const) {
      const { e, botId, sodexId, ondoId } = await entered();
      await e.pauseAccount(leg === "ondo" ? ondoId : sodexId, ReasonCode.apiKeyUnusable);
      expect((await botOf(botId))?.reasonCode).toBe(ReasonCode.apiKeyUnusable);
      const [rt] = await db
        .select({ state: botRuntime.state })
        .from(botRuntime)
        .where(eq(botRuntime.botId, botId));
      expect((rt?.state as { keyUnusable?: unknown }).keyUnusable).toEqual({ venue: leg });
      await e.stop();
      await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
    }
  });

  it("revoking the SoDEX builder fee pauses the whole multi bot and keeps orders on both venues", async () => {
    const { sodex, ondo, md, e, botId, sliceA, sliceB } = await entered();
    sodex.positions.set(SODEX_M, { size: sliceA.quantity, entryPrice: "100" });
    ondo.positions.set(ONDO_M, { size: `-${sliceB.quantity}`, entryPrice: "100" });
    await seconds(e, md, 5);
    expect((await botOf(botId))?.state).toBe("running");
    const cancelledA = sodex.cancelled.length;
    const cancelledB = ondo.cancelled.length + ondo.marketsCancelled.length;
    const sentB = mine(ondo, botId).length;
    sodex.approved = false;
    for (let i = 0; i < 10 && (await botOf(botId))?.state === "running"; i += 1)
      await seconds(e, md, 1);
    const b = await botOf(botId);
    expect(b?.state).toBe("paused");
    expect(b?.reasonCode).toBe(ReasonCode.builderFeeRevoked);
    // Lệnh đang mở (SL / TP) giữ nguyên ở cả hai sàn; leg Ondo không chạy một mình.
    await seconds(e, md, 30);
    expect(sodex.cancelled.length).toBe(cancelledA);
    expect(ondo.cancelled.length + ondo.marketsCancelled.length).toBe(cancelledB);
    expect(mine(ondo, botId).length).toBe(sentB);
    await e.stop();
    await db.update(bots).set({ state: "stopped" }).where(eq(bots.id, botId));
  });
});
