import {
  bots,
  createDb,
  notifications,
  notificationSettings,
  ondoAccounts,
  runMigrations,
  sodexAccounts,
  users,
  type Db,
} from "@drift/db";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { emailText, handleNotify } from "../src/notify";

let container: StartedPostgreSqlContainer;
let db: Db;
let pool: ReturnType<typeof createDb>["pool"];

beforeAll(async () => {
  container = await new PostgreSqlContainer("timescale/timescaledb:2.16.1-pg16").start();
  await runMigrations(container.getConnectionUri());
  ({ db, pool } = createDb(container.getConnectionUri()));
});
afterAll(async () => {
  await pool.end();
  await container.stop();
});

async function seed() {
  const [u] = await db
    .insert(users)
    .values({ email: `${String(Math.random())}@x.test` })
    .returning();
  const [a] = await db
    .insert(sodexAccounts)
    .values({
      userId: u?.id ?? "",
      address: "0x4E1e4796c10C637EDAB56461450BD8D02EFb29Db",
      sodexAccountId: BigInt(Math.floor(Math.random() * 1e9)),
      network: "mainnet",
      status: "connected",
    })
    .returning();
  const [b] = await db
    .insert(bots)
    .values({
      userId: u?.id ?? "",
      sodexAccountId: a?.id ?? "",
      strategy: "spot_grid",
      market: "vBTC_vUSDC",
      engine: "spot",
      name: "Grid · BTC",
      state: "paused",
    })
    .returning();
  return { userId: u?.id ?? "", email: u?.email ?? "", accountId: a?.id ?? "", botId: b?.id ?? "" };
}

describe("jobs.notify", () => {
  it("finds the owner of an Ondo bot from ondoAccountId (#679)", async () => {
    const [u] = await db
      .insert(users)
      .values({ email: `${String(Math.random())}@x.test` })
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
    const [b] = await db
      .insert(bots)
      .values({
        userId,
        venue: "ondo",
        ondoAccountId: acc?.id ?? "",
        strategy: "volume_maker",
        market: "NVDA-USD.P",
        engine: "perps",
        name: "MM · NVDA",
        state: "paused",
      })
      .returning();
    const sent: string[] = [];
    await handleNotify(
      { db, sendEmail: (to) => Promise.resolve(void sent.push(to)) },
      {
        ondoAccountId: acc?.id ?? "",
        type: "bot_paused",
        data: { botId: b?.id ?? "", reasonCode: "API_KEY_DELETED" },
      },
    );
    const rows = await db.select().from(notifications).where(eq(notifications.userId, userId));
    expect(rows.map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
    expect(sent).toEqual([u?.email]);
  });

  it("always delivers bot errors in-app and by email, even if the user tried to turn them off", async () => {
    const { userId, email, accountId, botId } = await seed();
    await db
      .insert(notificationSettings)
      .values({ userId, type: "botErrors", channel: "email", enabled: false });
    const sent: string[] = [];
    await handleNotify(
      {
        db,
        sendEmail: (to, subject, text) =>
          Promise.resolve(void sent.push(`${to}|${subject}|${text}`)),
      },
      {
        sodexAccountId: accountId,
        type: "bot_paused",
        data: { botId, reasonCode: "RISK_DAILY_LOSS" },
      },
    );
    const rows = await db.select().from(notifications).where(eq(notifications.userId, userId));
    expect(rows.map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
    expect(sent).toEqual([
      `${email}|DeskLabs: Grid · BTC paused|Grid · BTC was paused: daily loss limit reached. Open orders were kept. Open DeskLabs to review it.`,
    ]);
  });

  it("respects the user's settings for optional groups", async () => {
    const { userId } = await seed();
    const sent: string[] = [];
    const send = (to: string) => Promise.resolve(void sent.push(to));
    await handleNotify({ db, sendEmail: send }, { userId, type: "fill", data: {} });
    expect(
      await db.select().from(notifications).where(eq(notifications.userId, userId)),
    ).toHaveLength(0);
    await db
      .insert(notificationSettings)
      .values({ userId, type: "fills", channel: "in_app", enabled: true });
    await handleNotify({ db, sendEmail: send }, { userId, type: "fill", data: {} });
    expect(
      (await db.select().from(notifications).where(eq(notifications.userId, userId))).map(
        (r) => r.channel,
      ),
    ).toEqual(["in_app"]);
    expect(sent).toEqual([]);
  });

  it("drops a repeated copy bot alert with the same dedupe key, in-app only (DEC-212)", async () => {
    const { userId, accountId, botId } = await seed();
    const sent: string[] = [];
    const send = (to: string) => Promise.resolve(void sent.push(to));
    const msg = {
      sodexAccountId: accountId,
      type: "copy_bot_opened",
      data: { botId, clOrdID: "c1", market: "BTC-USD", move: "opened", side: "long" },
      dedupeKey: `copy_bot_opened:${botId}:c1`,
    };
    await handleNotify({ db, sendEmail: send }, msg);
    await handleNotify({ db, sendEmail: send }, msg);
    const other = {
      ...msg,
      data: { ...msg.data, clOrdID: "c2" },
      dedupeKey: `copy_bot_opened:${botId}:c2`,
    };
    await handleNotify({ db, sendEmail: send }, other);
    const rows = await db.select().from(notifications).where(eq(notifications.userId, userId));
    expect(rows.map((r) => `${r.channel}|${r.dedupeKey ?? ""}`).sort()).toEqual([
      `in_app|copy_bot_opened:${botId}:c1`,
      `in_app|copy_bot_opened:${botId}:c2`,
    ]);
    // Nhóm copyTrading không gửi email.
    expect(sent).toEqual([]);
  });

  it("sends one email for a repeated message with the same dedupe key (fee_tier_changed)", async () => {
    const { userId } = await seed();
    const sent: string[] = [];
    const send = (to: string) => Promise.resolve(void sent.push(to));
    const msg = {
      userId,
      type: "fee_tier_changed",
      data: {
        strategy: "volume_maker",
        rate: 2,
        previousRate: 3,
        volume: "250000",
        droppedBelow: null,
      },
      dedupeKey: "fee_tier_changed:volume_maker:2:2026-11-16",
    };
    await handleNotify({ db, sendEmail: send }, msg);
    await handleNotify({ db, sendEmail: send }, msg);
    expect(sent).toHaveLength(1);
    const rows = await db.select().from(notifications).where(eq(notifications.userId, userId));
    expect(rows.map((r) => r.channel).sort()).toEqual(["email", "in_app"]);
  });

  it("keeps no email row when sending fails, so a retry still sends", async () => {
    const { userId } = await seed();
    const msg = {
      userId,
      type: "fee_tier_changed",
      data: { strategy: "volume_maker", rate: 2, previousRate: 3, volume: "1", droppedBelow: null },
      dedupeKey: "fee_tier_changed:volume_maker:2:2026-11-17",
    };
    await expect(
      handleNotify({ db, sendEmail: () => Promise.reject(new Error("smtp down")) }, msg),
    ).rejects.toThrow("smtp down");
    const sent: string[] = [];
    await handleNotify({ db, sendEmail: (to) => Promise.resolve(void sent.push(to)) }, msg);
    expect(sent).toHaveLength(1);
  });

  it("says a stopped paper bot was a fake-money test (DEC-105)", () => {
    const m = emailText(
      "bot_stopped",
      { reasonCode: "BOT_MAX_LOSS", paper: true },
      "Spot Grid · BTC",
    );
    expect(m.subject).toContain("fake-money test");
    expect(m.text).toContain("No real money was used.");
    expect(emailText("bot_stopped", { reasonCode: "BOT_MAX_LOSS" }, "Grid").text).not.toContain(
      "fake",
    );
  });

  it("names the exchange that rejected the order by venue (#679, DEC-424)", () => {
    const data = { reasonCode: "ORDER_REJECTED" };
    expect(emailText("bot_paused", data, "MM").text).toContain(": SoDEX rejected an order.");
    expect(emailText("bot_paused", data, "MM", "sodex").text).toBe(
      emailText("bot_paused", data, "MM").text,
    );
    const ondo = emailText("bot_paused", data, "MM", "ondo").text;
    expect(ondo).toContain(": Ondo Perps rejected an order.");
    expect(ondo).not.toContain("SoDEX");
    // WEEKLY_COST_CAP (P6, bot Ondo Volume Builder) dùng câu chung.
    expect(emailText("bot_paused", { reasonCode: "WEEKLY_COST_CAP" }, "VB", "ondo").text).toContain(
      ": weekly cost cap reached.",
    );
    // Lý do khác không đổi theo sàn.
    expect(emailText("bot_paused", { reasonCode: "STOP_LOSS" }, "MM", "ondo").text).toBe(
      emailText("bot_paused", { reasonCode: "STOP_LOSS" }, "MM").text,
    );
  });
});
