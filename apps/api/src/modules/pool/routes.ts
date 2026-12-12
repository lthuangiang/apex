import { botRuntime, botVersions, poolBandHours, type Db } from "@drift/db";
import {
  AppError,
  dec,
  ErrorCode,
  isMarketDataStale,
  poolMakerConfigSchema,
  Strategy,
  type MdDepthValue,
  type MdInstrumentValue,
  type OndoOrderBook,
  type PoolStatusResponse,
} from "@drift/shared";
import {
  poolBookShare,
  poolLevelsView,
  poolCostUsed,
  type PoolMakerState,
} from "@drift/strategies";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { parseOrThrow } from "../../lib/http";
import { requireAuth } from "../../plugins/session";
import { requireTeam } from "../account/team";
import { isTeamUser, ownBot } from "../bots/service";

// Pool Bot (`pool_maker`, DEC-446, DEC-447, P2 #758), hai route chỉ đọc cho role team:
// - `GET /api/v1/team/venues/ondo/markets/:market/orderbook`: sổ nhiều mức Ondo (`md:depth`) cho sổ xem trước của form tạo
//   bot và "Live quotes" của trang Agent. Cùng công tắc / role với danh sách market Ondo (`ONDO_ENABLED`, team).
// - `GET /api/v1/bots/:id/pool`: bậc × phía, lệnh con, USD đang nằm, "In band (24 h)", refills, phần của sổ theo band.
//   Chỉ chủ bot thuộc role team khi `POOL_BOT_ENABLED` + `ONDO_ENABLED` bật; ngoài ra 404 (như `/bots/:id/hedge`).
// Không gọi Ondo: sổ đọc từ Redis marketdata ghi, số của bot từ state engine (`bot_runtime`) và `pool_band_hours`.

export interface PoolRoutesDeps {
  db: Db;
  /** `POOL_BOT_ENABLED` và `ONDO_ENABLED`. */
  enabled: () => boolean;
  /** `ONDO_ENABLED` (route sổ lệnh). */
  ondoEnabled: () => boolean;
  now: () => Date;
  instrument: (market: string) => Promise<MdInstrumentValue | null>;
  depth: (market: string) => Promise<MdDepthValue | null>;
}

/** Sổ cũ hơn mức này không dùng (không hiện số cũ như số mới; Ondo gửi sổ nhiều lần mỗi giây). */
export const POOL_BOOK_FRESH_MS = 10_000;

const notFound = () => new AppError(ErrorCode.notFound, "Not found.");
const TEAM_ONLY = "Ondo Perps is for the DeskLabs team only.";

const marketParams = z.object({ market: z.string().min(1).max(64) });
const idParams = z.object({ id: z.uuid() });

/** Sổ còn mới hay không (null = không dùng được). */
function freshDepth(depth: MdDepthValue | null, now: number): MdDepthValue | null {
  return depth === null || isMarketDataStale(depth.at, now, POOL_BOOK_FRESH_MS) ? null : depth;
}

function midOf(depth: MdDepthValue | null): string | null {
  const bid = depth?.bids[0];
  const ask = depth?.asks[0];
  if (bid === undefined || ask === undefined || !dec(bid[0]).lt(ask[0])) return null;
  return dec(bid[0]).add(ask[0]).div(2).toString();
}

/** "In band (24 h)" theo bậc × phía: % mẫu trong band của 24 giờ gần nhất (24 ô giờ kể cả giờ hiện tại). */
async function inBand24h(
  db: Db,
  botId: string,
  now: number,
): Promise<Map<string, { pct: string | null; hours: number }>> {
  const from = new Date(Math.floor(now / 3_600_000) * 3_600_000 - 23 * 3_600_000);
  const rows = await db
    .select({
      level: poolBandHours.level,
      side: poolBandHours.side,
      samples: sql<string>`sum(${poolBandHours.samples})::text`,
      inBand: sql<string>`sum(${poolBandHours.inBand})::text`,
      hours: sql<number>`count(*)::int`,
    })
    .from(poolBandHours)
    .where(and(eq(poolBandHours.botId, botId), gte(poolBandHours.hour, from)))
    .groupBy(poolBandHours.level, poolBandHours.side);
  return new Map(
    rows.map((r) => [
      `${String(r.level)}:${r.side}`,
      {
        pct: dec(r.samples).gt(0)
          ? dec(r.inBand).div(r.samples).mul(100).toDecimalPlaces(1).toString()
          : null,
        hours: r.hours,
      },
    ]),
  );
}

/** Hình dạng tối thiểu của state Pool Bot trước khi đọc (jsonb engine ghi; state hỏng → `{pool: null}`, không 500). */
const poolStateShape = z.looseObject({
  phase: z.string(),
  orders: z.record(z.string(), z.looseObject({ status: z.string(), price: z.string() })),
  ledger: z.looseObject({ position: z.string(), avgCost: z.string(), fees: z.string() }),
  refills: z.array(z.array(z.number())),
  pausedUntil: z.array(z.number().nullable()),
  volume: z.string(),
});

export function registerPoolRoutes(app: FastifyInstance, deps: PoolRoutesDeps): void {
  app.get(
    "/api/v1/team/venues/ondo/markets/:market/orderbook",
    async (request): Promise<OndoOrderBook> => {
      if (!deps.ondoEnabled()) throw notFound();
      const auth = requireAuth(request);
      await requireTeam(deps.db, auth.userId, TEAM_ONLY);
      const { market } = parseOrThrow(marketParams, request.params);
      const instr = await deps.instrument(market).catch(() => null);
      if (instr === null) throw new AppError(ErrorCode.notFound, "Market not found on Ondo Perps.");
      const depth = freshDepth(await deps.depth(market).catch(() => null), deps.now().getTime());
      if (depth === null) return { market, at: null, bids: [], asks: [] };
      const rows = (xs: MdDepthValue["bids"]) => xs.map(([price, size]) => ({ price, size }));
      return { market, at: depth.at, bids: rows(depth.bids), asks: rows(depth.asks) };
    },
  );

  app.get("/api/v1/bots/:id/pool", async (request): Promise<PoolStatusResponse> => {
    if (!deps.enabled()) throw notFound();
    const auth = requireAuth(request);
    if (!(await isTeamUser(deps.db, auth.userId))) throw notFound();
    const { id } = parseOrThrow(idParams, request.params);
    const bot = await ownBot(deps.db, auth.userId, id);
    if (bot.strategy !== Strategy.poolMaker)
      throw new AppError(ErrorCode.botNotFound, "Bot not found.");
    const [rt] = await deps.db
      .select({ state: botRuntime.state, updatedAt: botRuntime.updatedAt })
      .from(botRuntime)
      .where(eq(botRuntime.botId, id))
      .limit(1);
    if (rt === undefined || !poolStateShape.safeParse(rt.state).success) return { pool: null };
    const [v] = await deps.db
      .select({ config: botVersions.config })
      .from(botVersions)
      .where(
        bot.activeVersionId === null
          ? eq(botVersions.botId, id)
          : eq(botVersions.id, bot.activeVersionId),
      )
      .orderBy(desc(botVersions.version))
      .limit(1);
    const parsed = poolMakerConfigSchema.safeParse(v?.config);
    if (!parsed.success) return { pool: null };
    const config = parsed.data;
    const state = rt.state as PoolMakerState;
    const now = deps.now().getTime();
    const depth = freshDepth(await deps.depth(config.market).catch(() => null), now);
    const mid = midOf(depth);
    try {
      const view = poolLevelsView(config, state, mid, now);
      const band = await inBand24h(deps.db, id, now);
      const pos = dec(state.ledger.position);
      return {
        pool: {
          at: new Date(now).toISOString(),
          mid,
          bookAt: depth === null || mid === null ? null : new Date(depth.at).toISOString(),
          stateAt: rt.updatedAt.toISOString(),
          levels: view.levels.map((l) => {
            const b = band.get(`${String(l.level - 1)}:${l.side}`);
            return { ...l, inBand24hPct: b?.pct ?? null, inBandHours: b?.hours ?? 0 };
          }),
          closing: view.closing,
          share: depth === null || mid === null ? [] : poolBookShare(state, depth, mid),
          inventory: pos.toString(),
          inventoryUsd: mid === null ? null : pos.abs().mul(mid).toDecimalPlaces(2).toString(),
          maxInventoryUsd: config.maxInventoryUsd,
          volume: dec(state.volume).toDecimalPlaces(2).toString(),
          cost: poolCostUsed(state).toDecimalPlaces(4).toString(),
          costBudget: config.costBudget,
        },
      };
    } catch (err) {
      request.log.warn({ err, botId: id }, "pool view failed");
      return { pool: null };
    }
  });
}
