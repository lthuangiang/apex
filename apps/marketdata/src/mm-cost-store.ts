import { bots, botVersions, candles1m, mid1s, mmMarketHourly, type Db } from "@drift/db";
import { Decimal, Strategy } from "@drift/shared";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";

import type { HourBucket, MmCostCollector } from "./mm-cost";

// Đọc / ghi DB cho dữ liệu chi phí làm market (DEC-227). Giới hạn số market nghe WS (PM chốt điều kiện 2: tài
// liệu SoDEX không nói rõ "2.000 tin / phút" có tính tin nhận về hay không): tối đa `MM_TOP_MARKETS` market Perps có
// volume 24h cao nhất (tính từ candles_1m) cộng mọi market đang có bot MM chạy. Market còn lại: "Not available".

export const MM_TOP_MARKETS = 30;
/**
 * `mm_market_hourly` giữ 90 ngày (DEC-278, thay phần "giữ 48 giờ" của DEC-227): team Ops cần đủ ngày để
 * so chi phí làm market theo giờ trong ngày. Mỗi market một dòng / giờ nên 90 ngày × ~30 market ≈ 65K dòng.
 */
export const MM_KEEP_MS = 90 * 24 * 3_600_000;
/** `mid_1s` (giá giữa mỗi giây, chỉ market có bot MM) vẫn giữ 48 giờ như DEC-227: bảng lớn, chỉ D2 cần. */
export const MID_KEEP_MS = 48 * 3_600_000;
const HOUR = 3_600_000;

/** Market có bot MM đang chạy (cần `mid_1s` cho D2 và ưu tiên fill thật ở D1). */
export async function mmBotMarkets(db: Db): Promise<string[]> {
  const rows = await db
    .selectDistinct({ market: bots.market })
    .from(bots)
    .where(
      and(
        // Chỉ market SoDEX: bot Ondo (DEC-421) có dữ liệu thị trường riêng (ondo-ingest), không vào mid_1s / book SoDEX (DEC-424).
        eq(bots.venue, "sodex"),
        sql`${bots.strategy} = ${Strategy.volumeMaker}`,
        inArray(bots.state, ["starting", "running", "resuming", "pausing", "paused"]),
      ),
    );
  return rows.map((r) => r.market);
}

/** Market có bot Volume Farm đang chạy hoặc đang pause (cần `md.<market>.book`, DEC-298). */
export async function farmBotMarkets(db: Db): Promise<string[]> {
  const rows = await db
    .selectDistinct({ market: bots.market })
    .from(bots)
    .where(
      and(
        // Chỉ market SoDEX: bot Ondo (DEC-421) có dữ liệu thị trường riêng (ondo-ingest), không vào mid_1s / book SoDEX (DEC-424).
        eq(bots.venue, "sodex"),
        sql`${bots.strategy} = ${Strategy.volumeFarm}`,
        inArray(bots.state, ["starting", "running", "resuming", "pausing", "paused"]),
      ),
    );
  return rows.map((r) => r.market);
}

/**
 * Market SoDEX của bot Hedge đang chạy hoặc đang pause (DEC-445): lệnh post-only của phần đặt theo sổ WS
 * (`md.<market>.book`) thay vì sổ REST cache tới 3 s. `one_exchange` trên SoDEX: cả hai market; `two_exchanges`
 * (`multi`): chỉ leg SoDEX (`bots.market` = `marketA`). Hedge trên Ondo có sổ riêng (ondo-ingest).
 */
export async function hedgeBotMarkets(db: Db): Promise<string[]> {
  const rows = await db
    .selectDistinct({
      market: bots.market,
      venue: bots.venue,
      marketB: sql<string | null>`${botVersions.config}->>'marketB'`,
    })
    .from(bots)
    .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
    .where(
      and(
        inArray(bots.venue, ["sodex", "multi"]),
        sql`${bots.strategy} = ${Strategy.hedge}`,
        inArray(bots.state, ["starting", "running", "resuming", "pausing", "paused"]),
      ),
    );
  return [
    ...new Set(
      rows.flatMap((r) =>
        r.venue === "sodex" && r.marketB !== null && r.marketB !== ""
          ? [r.market, r.marketB]
          : [r.market],
      ),
    ),
  ];
}

/**
 * Số market Volume Farm tối đa được thêm vào kết nối WS ngoài top `MM_TOP_MARKETS` ∪ market có bot MM (giới hạn của
 * DEC-227, DEC-298). Market Volume Farm vượt mức này không có giá WS: bot dùng sổ REST như DEC-82.
 */
export const VF_EXTRA_LIVE_MARKETS = 5;

/**
 * Danh sách market nghe WS (`watched`) và market gửi `md.<market>.book` (`relay`): top ∪ MM trước, rồi market Volume
 * Farm chưa có trong đó tới tối đa `cap` market thêm (thứ tự tên để ổn định). `dropped`: market Volume Farm bị bỏ.
 */
export function liveBookPlan(
  top: readonly string[],
  mm: readonly string[],
  farm: readonly string[],
  cap = VF_EXTRA_LIVE_MARKETS,
): { watched: string[]; relay: string[]; dropped: string[] } {
  const base = new Set([...top, ...mm]);
  const extra = [...new Set(farm)].filter((m) => !base.has(m)).sort();
  const added = extra.slice(0, cap);
  const watched = [...base, ...added];
  const live = new Set(watched);
  const relay = [...new Set([...mm, ...farm])].filter((m) => live.has(m));
  return { watched, relay, dropped: extra.slice(cap) };
}

/** Top market Perps theo volume quote 24h từ candles_1m (chỉ trong `perps`). */
export async function topVolumeMarkets(
  db: Db,
  perps: readonly string[],
  now: number,
): Promise<string[]> {
  if (perps.length === 0) return [];
  const vol = sql<string>`sum(${candles1m.close} * ${candles1m.volume})`;
  const rows = await db
    .select({ market: candles1m.market, vol })
    .from(candles1m)
    .where(and(gte(candles1m.ts, new Date(now - 24 * HOUR)), inArray(candles1m.market, [...perps])))
    .groupBy(candles1m.market)
    .orderBy(desc(vol))
    .limit(MM_TOP_MARKETS);
  return rows.map((r) => r.market);
}

/** Nạp lại tổng của giờ đang chạy (khởi động lại giữa giờ thì cộng tiếp). */
export async function seedCurrentHour(db: Db, c: MmCostCollector, now: number): Promise<void> {
  const hour = Math.floor(now / HOUR) * HOUR;
  const rows = await db
    .select()
    .from(mmMarketHourly)
    .where(gte(mmMarketHourly.hour, new Date(hour)));
  for (const r of rows)
    c.seed({
      market: r.market,
      hour: r.hour.getTime(),
      notional: new Decimal(r.notional),
      markoutNotional: new Decimal(r.markoutNotional),
      trades: r.trades,
      spreadTicks: r.spreadTicks as Record<string, number>,
    });
}

export async function saveFlush(
  db: Db,
  f: { buckets: HourBucket[]; mids: { market: string; ts: number; mid: { toString(): string } }[] },
): Promise<void> {
  if (f.buckets.length > 0)
    await db
      .insert(mmMarketHourly)
      .values(
        f.buckets.map((b) => ({
          market: b.market,
          hour: new Date(b.hour),
          notional: b.notional.toString(),
          markoutNotional: b.markoutNotional.toString(),
          trades: b.trades,
          spreadTicks: b.spreadTicks,
        })),
      )
      .onConflictDoUpdate({
        target: [mmMarketHourly.market, mmMarketHourly.hour],
        set: {
          notional: sql`excluded.notional`,
          markoutNotional: sql`excluded.markout_notional`,
          trades: sql`excluded.trades`,
          spreadTicks: sql`excluded.spread_ticks`,
          updatedAt: sql`now()`,
        },
      });
  for (let i = 0; i < f.mids.length; i += 1000)
    await db
      .insert(mid1s)
      .values(
        f.mids.slice(i, i + 1000).map((m) => ({
          market: m.market,
          ts: new Date(m.ts),
          mid: m.mid.toString(),
        })),
      )
      .onConflictDoNothing();
}

export async function purgeMmCost(db: Db, now: number): Promise<void> {
  await db.delete(mmMarketHourly).where(lt(mmMarketHourly.hour, new Date(now - MM_KEEP_MS)));
  await db.delete(mid1s).where(lt(mid1s.ts, new Date(now - MID_KEEP_MS)));
}
