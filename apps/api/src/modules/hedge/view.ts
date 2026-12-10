import { botRuntime, botVersions, type Db } from "@drift/db";
import {
  AppError,
  ErrorCode,
  hedgeConfigSchema,
  HedgeVenue,
  Strategy,
  type HedgeViewResponse,
} from "@drift/shared";
import type { SodexRestClient } from "@drift/sodex";
import { hedgeView, type HedgeState, type MarketRules } from "@drift/strategies";
import { desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { parseOrThrow } from "../../lib/http";
import { requireAuth } from "../../plugins/session";
import { isTeamUser, ownBot } from "../bots/service";

// Trading Agent của bot Hedge `one_exchange` (#714, bản phác docs/mockups/hedge màn F): `GET /api/v1/bots/:id/hedge`.
// Chỉ chủ bot thuộc role team khi `HEDGE_ENABLED` bật; ngoài ra 404, như gợi ý cặp (#713). Số đọc từ state engine đã lưu
// (`bot_runtime.state`) và config của version đang chạy; route chỉ đọc, phần tính nằm ở `hedgeView` (packages/strategies).
// Bậc ký quỹ cho khoảng thanh lý lấy từ danh sách Perps SoDEX như engine; đọc lỗi thì khoảng thanh lý null.

export interface HedgeViewDeps {
  db: Db;
  enabled: () => boolean;
  rest: Pick<SodexRestClient, "getPerpsSymbols">;
}

const paramsSchema = z.object({ id: z.uuid() });

const notFound = () => new AppError(ErrorCode.notFound, "Not found.");

/** Config của version đang chạy; chưa có version active thì version mới nhất (như danh sách bot). */
async function hedgeConfigOf(db: Db, botId: string, activeVersionId: string | null) {
  const [v] =
    activeVersionId === null
      ? await db
          .select({ config: botVersions.config })
          .from(botVersions)
          .where(eq(botVersions.botId, botId))
          .orderBy(desc(botVersions.version))
          .limit(1)
      : await db
          .select({ config: botVersions.config })
          .from(botVersions)
          .where(eq(botVersions.id, activeVersionId))
          .limit(1);
  if (v === undefined) return null;
  return hedgeConfigSchema.parse(v.config);
}

export function registerHedgeViewRoutes(app: FastifyInstance, deps: HedgeViewDeps): void {
  app.get("/api/v1/bots/:id/hedge", async (request): Promise<HedgeViewResponse> => {
    if (!deps.enabled()) throw notFound();
    const auth = requireAuth(request);
    if (!(await isTeamUser(deps.db, auth.userId))) throw notFound();
    const { id } = parseOrThrow(paramsSchema, request.params);
    const bot = await ownBot(deps.db, auth.userId, id);
    if (bot.strategy !== Strategy.hedge)
      throw new AppError(ErrorCode.botNotFound, "Bot not found.");
    const [rt] = await deps.db
      .select({ state: botRuntime.state })
      .from(botRuntime)
      .where(eq(botRuntime.botId, id))
      .limit(1);
    if (rt === undefined) return { view: null };
    const config = await hedgeConfigOf(deps.db, id, bot.activeVersionId);
    if (config === null) return { view: null };
    let rules: Record<string, MarketRules> | null = null;
    if (config.venue === HedgeVenue.sodex) {
      try {
        rules = {};
        for (const p of await deps.rest.getPerpsSymbols())
          rules[p.name] = {
            tickSize: p.tickSize,
            stepSize: p.stepSize,
            minQuantity: p.minQuantity,
            minNotional: p.minNotional,
            ...(p.marginTiers === undefined ? {} : { marginTiers: p.marginTiers }),
          };
      } catch {
        // Danh sách Perps lỗi: khoảng thanh lý null, phần còn lại vẫn trả.
        rules = null;
      }
    }
    // State là jsonb engine ghi (`HedgeState`); engine là nguồn duy nhất ghi cột này.
    return { view: hedgeView(config, rt.state as HedgeState, rules) };
  });
}
