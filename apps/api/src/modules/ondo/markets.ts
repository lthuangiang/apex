import { bots, botVersions, type Db } from "@drift/db";
import {
  AppError,
  BotState,
  BotVenue,
  ErrorCode,
  dec,
  isMarketDataStale,
  type MdDepthValue,
  type MdInstrumentValue,
  type MdPriceValue,
  type OndoMarket,
  type OndoMarketList,
} from "@drift/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

import { requireAuth } from "../../plugins/session";
import { requireTeam } from "../account/team";
import { ondoMarketsOf } from "../bots/ondo";

// Danh sách market Ondo Perps cho ô chọn market khi tạo bot (#678, bản phác docs/mockups/ondo-team 03). Chỉ đọc: market
// marketdata đang ghi (`md:instr:ondo:*`), sổ lệnh (`md:depth:ondo:<SYM>`) và bot team đang giữ market (DEC-421 mục 4).
// Cùng công tắc / role với route key Ondo: `ONDO_ENABLED` tắt thì 404, không thuộc role team thì 403. Không gọi Ondo.

export interface OndoMarketsDeps {
  db: Db;
  enabled: () => boolean;
  now: () => Date;
  /** Symbol có khoá `md:instr:ondo:<SYM>`. */
  markets: () => Promise<string[]>;
  instrument: (market: string) => Promise<MdInstrumentValue | null>;
  depth: (market: string) => Promise<MdDepthValue | null>;
  /** Giá khớp gần nhất (`md:last:ondo:<SYM>`), cho chữ phụ của ô chọn market. */
  lastPrice: (market: string) => Promise<MdPriceValue | null>;
}

/** Sổ lệnh cũ hơn mức này coi như không có (không hiện số cũ như số mới). */
const DEPTH_FRESH_MS = 60_000;
/** Số mức đầu mỗi phía cộng vào độ sâu (bản phác: "Depth (10 levels)"). */
const DEPTH_LEVELS = 10;
/** Cùng tập state giữ market với `assertOndoMarketFree` (bots/ondo.ts). */
const HOLDING_STATES = [
  BotState.starting,
  BotState.running,
  BotState.pausing,
  BotState.paused,
  BotState.resuming,
  BotState.stopping,
];

const TEAM_ONLY = "Ondo Perps is for the DeskLabs team only.";

/** Spread (bp của giá giữa) và độ sâu USD 10 mức mỗi phía; sổ thiếu một phía / hết hạn thì null cả ba. */
export function bookStats(
  depth: MdDepthValue | null,
  now: number,
): Pick<OndoMarket, "spreadBps" | "bidDepth" | "askDepth"> {
  const none = { spreadBps: null, bidDepth: null, askDepth: null };
  if (depth === null || isMarketDataStale(depth.at, now, DEPTH_FRESH_MS)) return none;
  const bid = depth.bids[0];
  const ask = depth.asks[0];
  if (bid === undefined || ask === undefined) return none;
  const mid = dec(bid[0]).plus(ask[0]).div(2);
  if (mid.lte(0)) return none;
  const usd = (levels: MdDepthValue["bids"]) =>
    levels
      .slice(0, DEPTH_LEVELS)
      .reduce((sum, [p, q]) => sum.plus(dec(p).mul(q)), dec("0"))
      .toDecimalPlaces(2)
      .toString();
  return {
    spreadBps: dec(ask[0]).minus(bid[0]).div(mid).mul("10000").toDecimalPlaces(1).toString(),
    bidDepth: usd(depth.bids),
    askDepth: usd(depth.asks),
  };
}

export async function listOndoMarkets(
  deps: OndoMarketsDeps,
  userId: string,
): Promise<OndoMarketList> {
  const symbols = [...new Set(await deps.markets())].sort();
  const now = deps.now().getTime();
  // Market Ondo mỗi bot giữ: bot `ondo` (Hedge: cả hai leg) và leg Ondo của bot `multi` (`marketOndo`, DEC-439 mục 6).
  // `bots.market` của bot `multi` là market SoDEX, nên đọc market từ config như `assertOndoMarketFree`.
  const holders =
    symbols.length === 0
      ? []
      : (
          await deps.db
            .select({
              id: bots.id,
              market: bots.market,
              strategy: bots.strategy,
              userId: bots.userId,
              name: bots.name,
              config: botVersions.config,
            })
            .from(bots)
            .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
            .where(
              and(
                inArray(bots.venue, [BotVenue.ondo, BotVenue.multi]),
                inArray(bots.state, HOLDING_STATES),
              ),
            )
        ).flatMap((b) =>
          ondoMarketsOf(b.strategy, b.market, b.config).map((market) => ({ ...b, market })),
        );
  const rows = await Promise.all(
    symbols.map(async (market): Promise<OndoMarket | null> => {
      const [instr, depth, last] = await Promise.all([
        deps.instrument(market).catch(() => null),
        deps.depth(market).catch(() => null),
        deps.lastPrice(market).catch(() => null),
      ]);
      if (instr === null) return null;
      const h = holders.find((x) => x.market === market);
      const mine = h?.userId === userId;
      return {
        market,
        disabled: instr.disabled,
        maxLeverage: instr.maxLeverage,
        tickSize: instr.tickSize,
        last: last === null || isMarketDataStale(last.at, now, DEPTH_FRESH_MS) ? null : last.price,
        ...bookStats(depth, now),
        takenBy: h === undefined ? null : { botId: h.id, mine, name: mine ? h.name : null },
      };
    }),
  );
  return { items: rows.filter((r): r is OndoMarket => r !== null) };
}

export function registerOndoMarketRoutes(app: FastifyInstance, deps: OndoMarketsDeps): void {
  app.get("/api/v1/team/venues/ondo/markets", async (request) => {
    if (!deps.enabled()) throw new AppError(ErrorCode.notFound, "Not found.");
    const auth = requireAuth(request);
    await requireTeam(deps.db, auth.userId, TEAM_ONLY);
    return listOndoMarkets(deps, auth.userId);
  });
}
