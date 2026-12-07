import { botVersions, bots, createDb, orders, runMigrations, type Db } from "@drift/db";
import { Strategy } from "@drift/shared";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { and, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ensureHotIndexes, HOT_INDEXES } from "../src/hot-indexes";

// Index một phần cho các truy vấn `orders` chạy mỗi vòng (#668). Dữ liệu giống prod (nhiều bot Volume Farm, lịch sử lệnh
// dài, phần lớn là cancelled / rejected, gần như không lệnh mở), đã ANALYZE, không ép planner: kiểm planner thật sự chọn
// index mới cho đúng các truy vấn engine / API (dựng bằng cùng builder drizzle, tham số gửi như node-postgres).

const NOW = Date.now();
const BOTS = 50;
const PER_BOT = 2_000;

let container: StartedPostgreSqlContainer;
let db: Db;
let pool: ReturnType<typeof createDb>["pool"];
let botIds: string[] = [];
let recentCancelled = "";
let recentUnknown = "";

beforeAll(async () => {
  container = await new PostgreSqlContainer("timescale/timescaledb:2.16.1-pg16").start();
  await runMigrations(container.getConnectionUri());
  ({ db, pool } = createDb(container.getConnectionUri()));
  const user = (
    await pool.query<{ id: string }>(
      "insert into users (id, email) values (gen_random_uuid(), 'hot@x.test') returning id",
    )
  ).rows[0]?.id;
  const account = (
    await pool.query<{ id: string }>(
      "insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values (gen_random_uuid(), $1, '0xabc', 1, 'mainnet', 'connected') returning id",
      [user],
    )
  ).rows[0]?.id;
  botIds = (
    await pool.query<{ id: string }>(
      `insert into bots (id, user_id, sodex_account_id, strategy, market, engine, name, state, mode)
       select gen_random_uuid(), $1, $2, 'volume_farm', 'BTC-USD', 'perps', 'Farm ' || g, 'running', 'live'
         from generate_series(1, $3::int) g returning id`,
      [user, account, BOTS],
    )
  ).rows.map((r) => r.id);
  // Lịch sử: 1 giờ tới 30 ngày trước. ~45% rejected, ~40% cancelled (đã đối soát trừ 1/4 lệnh cũ), ~15% filled.
  await pool.query(
    `insert into orders (id, bot_id, sodex_account_id, cl_ord_id, market, engine, side, type, time_in_force, size, status,
                         tag, epoch, submitted_at, reconciled_at, done_fed_at)
     select gen_random_uuid(), b.id, $1, 'drift-' || b.n || '-' || g, 'BTC-USD', 'perps', 'buy', 'limit', 'GTX', '1',
            s.status, 'quote', 1, s.at,
            case when s.status = 'cancelled' and g % 4 <> 0 then s.at end,
            case when s.status in ('cancelled', 'filled') then s.at end
       from (select id, row_number() over () as n from bots) b
      cross join generate_series(1, $2::int) g
      cross join lateral (
        select case when g % 20 < 9 then 'rejected' when g % 20 < 17 then 'cancelled' else 'filled' end as status,
               to_timestamp($3::double precision / 1000) - make_interval(secs => 3600 + (g * 1297 % 2592000)) as at
      ) s`,
    [account, PER_BOT, NOW],
  );
  const one = async (status: string, agoMs: number) =>
    (
      await pool.query<{ id: string }>(
        `insert into orders (id, bot_id, sodex_account_id, cl_ord_id, market, engine, side, type, time_in_force, size,
                             status, tag, epoch, submitted_at)
         values (gen_random_uuid(), $1, $2, 'drift-recent-' || $3 || '-' || $4, 'BTC-USD', 'perps', 'buy', 'limit',
                 'GTX', '1', $3, 'quote', 1, $5) returning id`,
        [botIds[0], account, status, String(agoMs), new Date(NOW - agoMs)],
      )
    ).rows[0]?.id ?? "";
  recentCancelled = await one("cancelled", 30_000);
  recentUnknown = await one("unknown", 20_000);
  await one("open", 60_000);
  await one("partially_filled", 90_000);
  await pool.query("analyze orders");
  await pool.query("analyze bots");
}, 180_000);
afterAll(async () => {
  await pool.end();
  await container.stop();
});

/** Tên mọi index trong plan của một truy vấn drizzle (EXPLAIN, tham số gửi như lúc chạy thật). */
async function indexesUsed(query: { toSQL: () => { sql: string; params: unknown[] } }) {
  const q = query.toSQL();
  const { rows } = await pool.query<{ "QUERY PLAN": unknown }>(
    `explain (format json) ${q.sql}`,
    q.params,
  );
  const names = new Set<string>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node)) {
      if (k === "Index Name" && typeof v === "string") names.add(v);
      else walk(v);
    }
  };
  walk(rows[0]?.["QUERY PLAN"]);
  return names;
}

// Các truy vấn như trong engine / API (giữ đúng điều kiện; đổi truy vấn gốc thì đổi ở đây).
const unconfirmed = () =>
  db
    .select({ order: orders })
    .from(orders)
    .innerJoin(bots, eq(bots.id, orders.botId))
    .where(
      and(
        eq(orders.status, "cancelled"),
        eq(bots.mode, "live"),
        eq(bots.strategy, Strategy.volumeFarm),
        isNull(orders.reconciledAt),
        gt(orders.submittedAt, new Date(NOW - 600_000)),
      ),
    );
const backfill = () =>
  db
    .select()
    .from(orders)
    .where(
      and(
        inArray(orders.botId, botIds),
        or(
          and(
            gt(orders.submittedAt, new Date(NOW - 120_000)),
            or(
              eq(orders.status, "unknown"),
              and(eq(orders.status, "cancelled"), isNull(orders.doneFedAt)),
            ),
          ),
          undefined,
        ),
      ),
    );
const openOfBot = (where?: SQL) =>
  db
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.botId, botIds[0] ?? ""),
        inArray(orders.status, ["open", "partially_filled", "unknown"]),
        where,
      ),
    );

describe("orders hot-path indexes (#668)", () => {
  it("are created by the scheduler, concurrently and once; migrations do not create them", async () => {
    const names = HOT_INDEXES.map((i) => i.name);
    const indexes = async () =>
      (
        await pool.query<{ name: string; valid: boolean }>(
          "select c.relname as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = any($1) order by 1",
          [names],
        )
      ).rows;
    expect(await indexes()).toEqual([]);
    // Trước khi có index: truy vấn mỗi vòng đi qua lịch sử lệnh của từng bot.
    expect([...(await indexesUsed(unconfirmed()))]).not.toContain(
      "orders_cancelled_unknown_submitted_idx",
    );
    // CREATE INDEX CONCURRENTLY không chạy được trong transaction: thành công nghĩa là đã chạy ngoài transaction.
    expect(await ensureHotIndexes(db)).toEqual({ ready: true, created: names, dropped: [] });
    expect(await indexes()).toEqual([...names].sort().map((name) => ({ name, valid: true })));
    expect(await ensureHotIndexes(db)).toEqual({ ready: true, created: [], dropped: [] });
    await pool.query("analyze orders");
  });

  it("drops an INVALID index and rebuilds it on the next run", async () => {
    await pool.query(
      "update pg_index set indisvalid = false where indexrelid = 'orders_bot_open_idx'::regclass",
    );
    expect(await ensureHotIndexes(db)).toEqual({
      ready: false,
      created: [],
      dropped: ["orders_bot_open_idx"],
    });
    expect(await ensureHotIndexes(db)).toEqual({
      ready: true,
      created: ["orders_bot_open_idx"],
      dropped: [],
    });
    await pool.query("analyze orders");
  });

  it("the engine's unconfirmed-cancel query reads only recent cancelled orders", async () => {
    const used = await indexesUsed(unconfirmed());
    expect(used).toContain("orders_cancelled_unknown_submitted_idx");
    expect(used).not.toContain("orders_bot_idx");
    expect((await unconfirmed()).map((r) => r.order.id)).toEqual([recentCancelled]);
  });

  it("the engine's fill backfill candidates read only recent unknown / cancelled orders", async () => {
    const used = await indexesUsed(backfill());
    expect(used).toContain("orders_cancelled_unknown_submitted_idx");
    expect(used).not.toContain("orders_bot_idx");
    expect((await backfill()).map((o) => o.id).sort()).toEqual(
      [recentCancelled, recentUnknown].sort(),
    );
  });

  it("open orders of one bot are read through the open-order index", async () => {
    expect(await indexesUsed(openOfBot())).toContain("orders_bot_open_idx");
    expect(
      await indexesUsed(
        db
          .select({ clOrdId: orders.clOrdId })
          .from(orders)
          .where(
            and(
              eq(orders.botId, botIds[0] ?? ""),
              inArray(orders.status, ["open", "partially_filled"]),
            ),
          ),
      ),
    ).toContain("orders_bot_open_idx");
    expect((await openOfBot()).map((o) => o.status).sort()).toEqual([
      "open",
      "partially_filled",
      "unknown",
    ]);
  });

  it("the bot list fill count is read through the filled-status index", async () => {
    const q = db
      .select({
        id: bots.id,
        fills: sql<number>`(select count(*)::int from orders o where o.bot_id = ${bots.id} and o.status in ('filled', 'partially_filled'))`,
      })
      .from(bots)
      // Như `listBots`: có join thì drizzle viết `"bots"."id"` trong truy vấn con.
      .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
      .where(eq(bots.id, botIds[1] ?? ""));
    expect(await indexesUsed(q)).toContain("orders_bot_filled_status_idx");
    expect((await q)[0]?.fills).toBe(PER_BOT * 0.15);
    const detail = db
      .select({ n: sql<number>`count(*)::int` })
      .from(orders)
      .where(
        and(
          eq(orders.botId, botIds[1] ?? ""),
          inArray(orders.status, ["filled", "partially_filled"]),
        ),
      );
    expect(await indexesUsed(detail)).toContain("orders_bot_filled_status_idx");
  });
});
