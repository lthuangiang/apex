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
  // Config hỏng (không nên xảy ra) thì không có view, không 500.
  const parsed = hedgeConfigSchema.safeParse(v.config);
  return parsed.success ? parsed.data : null;
}

/**
 * Kiểm hình dạng tối thiểu của `bot_runtime.state` trước khi `hedgeView` đọc (jsonb engine ghi; state của version cũ hoặc
 * hỏng thì trả `{view:null}` thay vì 500). Chỉ các field `hedgeView` dùng; field khác giữ nguyên.
 */
const ledgerShape = z.looseObject({ position: z.string(), avgCost: z.string(), fees: z.string() });
const protShape = z.looseObject({ slPrice: z.string().nullable(), tpPrice: z.string().nullable() });
const hedgeStateShape = z.looseObject({
  phase: z.string(),
  round: z.number(),
  ledgers: z.object({ A: ledgerShape, B: ledgerShape }),
  prot: z.object({ A: protShape, B: protShape }),
  prices: z.record(z.string(), z.string()),
  funding: z.record(z.string(), z.string()),
  real: z.record(
    z.string(),
    z.looseObject({ size: z.string(), entryPrice: z.string(), at: z.number() }),
  ),
  volume: z.string(),
  rounds: z.array(z.looseObject({ round: z.number() })),
  slicesPlanned: z.number(),
});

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
      .select({ state: botRuntime.state, updatedAt: botRuntime.updatedAt })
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
    // State là jsonb engine ghi (`HedgeState`); engine là nguồn duy nhất ghi cột này. Hình dạng sai → không có view.
    if (!hedgeStateShape.safeParse(rt.state).success) return { view: null };
    try {
      return {
        view: hedgeView(config, rt.state as HedgeState, rules, rt.updatedAt.getTime()),
      };
    } catch (err) {
      request.log.warn({ err, botId: id }, "hedge view failed");
      return { view: null };
    }
  });
}
