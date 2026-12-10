import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb, MIGRATIONS_FOLDER } from "@drift/db";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { POSTGRES_IMAGE } from "./helpers";

// #727 (DEC-439): migration 0073 cho Hedge `two_exchanges`. Chạy migration tới ngay trước nó, chèn dòng cũ, rồi chạy hết:
// bot một account cũ giữ nguyên; CHECK nhận bot `multi` (Hedge, đủ hai account) và từ chối mọi dạng khác; account Ondo chỉ
// được ghim khi user có đúng một account SoDEX `connected` mainnet.

let container: StartedPostgreSqlContainer;
let dir: string;

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  dir = mkdtempSync(join(tmpdir(), "mig-hedge-multi-"));
}, 120_000);

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await container.stop();
});

const U = (n: string) => `00000000-0000-7000-8000-0000000000${n}`;

describe("migration 0073 hedge multi venue", () => {
  it("keeps old bots, accepts only hedge multi bots, pins Ondo accounts with exactly one SoDEX account", async () => {
    cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
    const journalPath = join(dir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
    const tag = journal.entries.find((e) => e.tag.endsWith("_hedge_multi_venue"))?.tag;
    expect(tag).toBeDefined();
    const cut = tag ?? "";
    const later = journal.entries.filter((e) => e.tag >= cut);
    journal.entries = journal.entries.filter((e) => e.tag < cut);
    writeFileSync(journalPath, JSON.stringify(journal));
    for (const e of later) rmSync(join(dir, `${e.tag}.sql`));

    const p = createDb(container.getConnectionUri());
    try {
      await migrate(p.db, { migrationsFolder: dir });
      // a1: một account SoDEX connected mainnet → ghim. a2: hai account → không ghim. a3: key Ondo sandbox → không ghim.
      // a4: account SoDEX disconnected → không ghim.
      await p.pool.query(`
        insert into users (id, email) values
          ('${U("a1")}', 'mig-multi-1@drift.test'), ('${U("a2")}', 'mig-multi-2@drift.test'),
          ('${U("a3")}', 'mig-multi-3@drift.test'), ('${U("a4")}', 'mig-multi-4@drift.test');
        insert into sodex_accounts (id, user_id, address, sodex_account_id, network, status) values
          ('${U("c1")}', '${U("a1")}', '0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db', 11, 'mainnet', 'connected'),
          ('${U("c2")}', '${U("a2")}', '0x4E1e4796c10C637EDAB56461450BD8D02EFb29Dc', 12, 'mainnet', 'connected'),
          ('${U("c3")}', '${U("a2")}', '0x4E1e4796c10C637EDAB56461450BD8D02EFb29Dd', 13, 'mainnet', 'connected'),
          ('${U("c4")}', '${U("a3")}', '0x4E1e4796c10C637EDAB56461450BD8D02EFb29De', 14, 'mainnet', 'connected'),
          ('${U("c5")}', '${U("a4")}', '0x4E1e4796c10C637EDAB56461450BD8D02EFb29Df', 15, 'mainnet', 'disconnected');
        insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, status) values
          ('${U("e1")}', '${U("a1")}', 'mainnet', 'ondoKeyId_1', 'vault:v1:x', 'drift-ondo', '0001', 'active'),
          ('${U("e2")}', '${U("a2")}', 'mainnet', 'ondoKeyId_2', 'vault:v1:x', 'drift-ondo', '0002', 'active'),
          ('${U("e3")}', '${U("a3")}', 'sandbox', 'ondoKeyId_3', 'vault:v1:x', 'drift-ondo', '0003', 'active'),
          ('${U("e4")}', '${U("a4")}', 'mainnet', 'ondoKeyId_4', 'vault:v1:x', 'drift-ondo', '0004', 'active');
        insert into bots (id, user_id, sodex_account_id, strategy, market, engine, name, state) values
          ('${U("d1")}', '${U("a1")}', '${U("c1")}', 'hedge', 'BTC-USD', 'perps', 'Hedge', 'running');
        insert into bots (id, user_id, ondo_account_id, venue, strategy, market, engine, name, state) values
          ('${U("d2")}', '${U("a1")}', '${U("e1")}', 'ondo', 'volume_farm', 'NVDA-USD.P', 'perps', 'VB', 'paused');
      `);
      await migrate(p.db, { migrationsFolder: MIGRATIONS_FOLDER });

      const old = await p.pool.query<{ id: string; venue: string; state: string }>(
        "select id, venue, state from bots order by id",
      );
      expect(old.rows).toEqual([
        { id: U("d1"), venue: "sodex", state: "running" },
        { id: U("d2"), venue: "ondo", state: "paused" },
      ]);

      const pins = await p.pool.query<{ id: string; pin: string | null }>(
        "select id, shard_sodex_account_id as pin from ondo_accounts order by id",
      );
      expect(pins.rows).toEqual([
        { id: U("e1"), pin: U("c1") },
        { id: U("e2"), pin: null },
        { id: U("e3"), pin: null },
        { id: U("e4"), pin: null },
      ]);

      const insert = (id: string, venue: string, strategy: string, sodex: string, ondo: string) =>
        p.pool.query(
          `insert into bots (id, user_id, sodex_account_id, ondo_account_id, venue, strategy, market, engine, name, state)
           values ($1, $2, $3, $4, $5, $6, 'ETH-USD', 'perps', 'Hedge two', 'draft')`,
          [id, U("a1"), sodex === "" ? null : sodex, ondo === "" ? null : ondo, venue, strategy],
        );
      await insert(U("f1"), "multi", "hedge", U("c1"), U("e1"));
      await expect(insert(U("f2"), "multi", "volume_farm", U("c1"), U("e1"))).rejects.toThrow(
        /bots_venue_account_ck/,
      );
      await expect(insert(U("f3"), "multi", "hedge", U("c1"), "")).rejects.toThrow(
        /bots_venue_account_ck/,
      );
      await expect(insert(U("f4"), "sodex", "hedge", U("c1"), U("e1"))).rejects.toThrow(
        /bots_venue_account_ck/,
      );
      await expect(insert(U("f5"), "ondo", "hedge", U("c1"), U("e1"))).rejects.toThrow(
        /bots_venue_account_ck/,
      );
    } finally {
      await p.pool.end();
    }
  });
});
