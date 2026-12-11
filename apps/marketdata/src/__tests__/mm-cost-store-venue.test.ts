import type { Db } from "@drift/db";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it } from "vitest";

import { farmBotMarkets, hedgeBotMarkets, mmBotMarkets } from "../mm-cost-store";

// #679 (DEC-424): market của bot Ondo (team) không vào `mid_1s` / sổ lệnh SoDEX: hai truy vấn chỉ lấy bot SoDEX.

function capture(): { db: Db; sqls: string[]; params: unknown[][] } {
  const sqls: string[] = [];
  const params: unknown[][] = [];
  const db = drizzle((sql, ps) => {
    sqls.push(sql);
    params.push(ps);
    return Promise.resolve({ rows: [] });
  }) as unknown as Db;
  return { db, sqls, params };
}

describe("market lists of the SoDEX market data feed (#679)", () => {
  it("only SoDEX Market Making and Volume Builder bots", async () => {
    const c = capture();
    await mmBotMarkets(c.db);
    await farmBotMarkets(c.db);
    expect(c.sqls).toHaveLength(2);
    c.sqls.forEach((s, i) => {
      expect(s).toContain('"venue" = $');
      expect(c.params[i]).toContain("sodex");
    });
  });
});

// DEC-445: market SoDEX của bot Hedge (SoDEX `one_exchange` và leg SoDEX của `multi`) nhận `md.<market>.book`.
describe("Hedge markets on the SoDEX live book (DEC-445)", () => {
  it("reads running SoDEX and multi Hedge bots with marketB from the active version", async () => {
    const c = capture();
    await hedgeBotMarkets(c.db);
    const q = c.sqls[0] ?? "";
    expect(q).toContain('"venue" in ($');
    expect(q).toContain("->>'marketB'");
    expect(q).toContain('"active_version_id"');
    expect(c.params[0]).toEqual(expect.arrayContaining(["sodex", "multi", "hedge", "running"]));
    expect(c.params[0]).not.toContain("ondo");
  });
});
