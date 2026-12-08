import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb, MIGRATIONS_FOLDER } from "@drift/db";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { POSTGRES_IMAGE } from "./helpers";

// #681 (DEC-421): migration thêm cột `venue` cho `sodex_accounts` và `bots`. Account và bot có trước migration phải đọc
// ra `sodex` (không đổi hành vi). Chạy migration tới ngay trước nó, chèn dòng cũ, rồi chạy hết.

let container: StartedPostgreSqlContainer;
let dir: string;

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  dir = mkdtempSync(join(tmpdir(), "mig-venue-"));
}, 120_000);

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await container.stop();
});

describe("migration venue on existing accounts and bots", () => {
  it("existing accounts and bots become sodex; a new row defaults to sodex", async () => {
    cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
    const journalPath = join(dir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
    const tag = journal.entries.find((e) => e.tag.endsWith("_venue"))?.tag;
    expect(tag).toBeDefined();
    const cut = tag ?? "";
    // Bỏ migration này VÀ mọi migration sau nó (migrator chỉ chạy migration mới hơn migration cuối đã chạy).
    const later = journal.entries.filter((e) => e.tag >= cut);
    journal.entries = journal.entries.filter((e) => e.tag < cut);
    writeFileSync(journalPath, JSON.stringify(journal));
    for (const e of later) rmSync(join(dir, `${e.tag}.sql`));

    const p = createDb(container.getConnectionUri());
    try {
      await migrate(p.db, { migrationsFolder: dir });
      await p.pool.query(`
        insert into users (id, email) values ('00000000-0000-7000-8000-0000000000a1', 'mig-venue@drift.test');
        insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values
          ('00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000a1',
           '0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db', 7, 'mainnet', 'connected');
        insert into bots (id, user_id, sodex_account_id, strategy, market, engine, name, state) values
          ('00000000-0000-7000-8000-0000000000d1', '00000000-0000-7000-8000-0000000000a1',
           '00000000-0000-7000-8000-0000000000c1', 'spot_grid', 'vBTC_vUSDC', 'spot', 'Grid', 'running');
      `);
      await migrate(p.db, { migrationsFolder: MIGRATIONS_FOLDER });

      const accounts = await p.pool.query<{ venue: string }>("select venue from sodex_accounts");
      expect(accounts.rows).toEqual([{ venue: "sodex" }]);
      const oldBots = await p.pool.query<{ venue: string; state: string }>(
        "select venue, state from bots",
      );
      expect(oldBots.rows).toEqual([{ venue: "sodex", state: "running" }]);

      await p.pool.query(`
        insert into bots (id, user_id, sodex_account_id, strategy, market, engine, name, state) values
          ('00000000-0000-7000-8000-0000000000d2', '00000000-0000-7000-8000-0000000000a1',
           '00000000-0000-7000-8000-0000000000c1', 'spot_grid', 'vBTC_vUSDC', 'spot', 'Grid 2', 'draft');
      `);
      const fresh = await p.pool.query<{ venue: string }>(
        "select venue from bots where id = '00000000-0000-7000-8000-0000000000d2'",
      );
      expect(fresh.rows[0]?.venue).toBe("sodex");
      await expect(
        p.pool.query(
          "update bots set venue = null where id = '00000000-0000-7000-8000-0000000000d2'",
        ),
      ).rejects.toThrow(/null value/);
    } finally {
      await p.pool.end();
    }
  });
});
