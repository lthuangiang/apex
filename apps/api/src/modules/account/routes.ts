import {
  adminUsersQuerySchema,
  adminAdaptiveDcaBodySchema,
  adminSignalResearchBodySchema,
  adminAiDeskBodySchema,
  adminBuilderFeeBodySchema,
  adminVolumeBotsBodySchema,
  notificationSettingsBodySchema,
  platformStatsQuerySchema,
  riskLimitsBodySchema,
  watchlistBodySchema,
} from "@drift/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { parseOrThrow } from "../../lib/http";
import { idempotent } from "../../lib/idempotency";
import { requireAuth } from "../../plugins/session";
import { stockIndexPortfolio } from "../portfolio/stock-indexes";

import { architectureMap } from "./architecture";
import { setBuilderFee } from "./builder-fees";
import { marketHours } from "./market-hours";
import { teamOps } from "./ops";
import {
  ackAlert,
  adminUserDetail,
  adminUsers,
  setAdaptiveDca,
  setSignalResearch,
  setAiDesk,
  setVolumeBots,
  analyst,
  builderRevenue,
  halt,
  listNotifications,
  markRead,
  notificationSettingsOf,
  overview,
  platformStats,
  portfolio,
  risk,
  setLimit,
  setNotification,
  type AccountDeps,
} from "./service";
import { getWatchlist, setWatchlist } from "./watchlist";

export function registerAccountRoutes(app: FastifyInstance, deps: AccountDeps): void {
  const ok = (body: unknown) => () => Promise.resolve({ status: 200, body });
  app.get("/api/v1/portfolio", async (request) => ({
    portfolio: await portfolio(deps, requireAuth(request).userId),
  }));
  // Stock Index portfolio summary (#632, DEC-413).
  app.get("/api/v1/portfolio/stock-indexes", async (request) =>
    stockIndexPortfolio(
      { db: deps.db, prices: deps.prices, rest: deps.rest, log: request.log },
      requireAuth(request).userId,
    ),
  );
  app.get("/api/v1/overview", async (request) => {
    const { period } = parseOrThrow(
      z.object({ period: z.enum(["1", "7", "30", "all"]).default("30") }),
      request.query,
    );
    return overview(deps, requireAuth(request).userId, period === "all" ? null : Number(period));
  });
  app.get("/api/v1/watchlist", async (request) => ({
    items: await getWatchlist(deps, requireAuth(request).userId),
  }));
  app.put("/api/v1/watchlist", async (request, reply) => {
    const auth = requireAuth(request);
    const body = parseOrThrow(watchlistBodySchema, request.body);
    return idempotent(deps.db, request, reply, auth.userId, deps.now(), async () =>
      ok({ items: await setWatchlist(deps, auth.userId, body.items) })(),
    );
  });
  app.get("/api/v1/analyst", async (request) => analyst(deps, requireAuth(request).userId));

  app.get("/api/v1/risk", async (request) => ({
    risk: await risk(deps, requireAuth(request).userId),
  }));
  app.put("/api/v1/risk/limits", async (request, reply) => {
    const auth = requireAuth(request);
    const body = parseOrThrow(riskLimitsBodySchema, request.body);
    return idempotent(deps.db, request, reply, auth.userId, deps.now(), async () => {
      await setLimit(deps, auth.userId, body.key, body.value, request.ip);
      return ok({ risk: await risk(deps, auth.userId) })();
    });
  });
  app.post("/api/v1/risk/alerts/:id/ack", async (request, reply) => {
    const auth = requireAuth(request);
    const { id } = parseOrThrow(z.object({ id: z.uuid() }), request.params);
    return idempotent(deps.db, request, reply, auth.userId, deps.now(), async () => {
      await ackAlert(deps, auth.userId, id);
      return { status: 204, body: null };
    });
  });
  app.post("/api/v1/risk/halt", async (request, reply) => {
    const auth = requireAuth(request);
    return idempotent(deps.db, request, reply, auth.userId, deps.now(), async () => ({
      status: 202,
      body: await halt(deps, auth.userId, request.ip),
    }));
  });

  app.get("/api/v1/notifications", async (request) =>
    listNotifications(deps, requireAuth(request).userId),
  );
  app.post("/api/v1/notifications/:id/read", async (request, reply) => {
    const auth = requireAuth(request);
    const { id } = parseOrThrow(
      z.object({ id: z.union([z.uuid(), z.literal("all")]) }),
      request.params,
    );
    return idempotent(deps.db, request, reply, auth.userId, deps.now(), async () => {
      await markRead(deps, auth.userId, id);
      return { status: 204, body: null };
    });
  });
  app.get("/api/v1/notifications/settings", async (request) =>
    notificationSettingsOf(deps, requireAuth(request).userId),
  );
  app.put("/api/v1/notifications/settings", async (request, reply) => {
    const auth = requireAuth(request);
    const body = parseOrThrow(notificationSettingsBodySchema, request.body);
    return idempotent(deps.db, request, reply, auth.userId, deps.now(), async () => {
      await setNotification(deps, auth.userId, body.group, body.channel, body.enabled);
      return ok(await notificationSettingsOf(deps, auth.userId))();
    });
  });

  app.get("/api/v1/admin/builder-revenue", async (request) => {
    const { period } = parseOrThrow(
      z.object({
        period: z
          .union([z.string().regex(/^\d{4}-\d{2}$/), z.literal("all")])
          .default(new Date().toISOString().slice(0, 7)),
      }),
      request.query,
    );
    return builderRevenue(deps, requireAuth(request).userId, period);
  });

  app.post("/api/v1/admin/users/:id/volume-bots", async (request) => {
    const auth = requireAuth(request);
    const { id } = parseOrThrow(z.object({ id: z.uuid() }), request.params);
    const body = parseOrThrow(adminVolumeBotsBodySchema, request.body);
    return setVolumeBots(deps, auth.userId, id, body.enabled, request.ip);
  });

  app.post("/api/v1/admin/users/:id/ai-desk", async (request) => {
    const auth = requireAuth(request);
    const { id } = parseOrThrow(z.object({ id: z.uuid() }), request.params);
    const body = parseOrThrow(adminAiDeskBodySchema, request.body);
    return setAiDesk(deps, auth.userId, id, body.enabled, request.ip);
  });

  app.post("/api/v1/admin/users/:id/adaptive-dca", async (request) => {
    const auth = requireAuth(request);
    const { id } = parseOrThrow(z.object({ id: z.uuid() }), request.params);
    const body = parseOrThrow(adminAdaptiveDcaBodySchema, request.body);
    return setAdaptiveDca(deps, auth.userId, id, body.enabled, request.ip);
  });

  app.post("/api/v1/admin/users/:id/signal-research", async (request) => {
    const auth = requireAuth(request);
    const { id } = parseOrThrow(z.object({ id: z.uuid() }), request.params);
    const body = parseOrThrow(adminSignalResearchBodySchema, request.body);
    return setSignalResearch(deps, auth.userId, id, body.enabled, request.ip);
  });

  app.put("/api/v1/admin/users/:id/builder-fees", async (request) => {
    const auth = requireAuth(request);
    const { id } = parseOrThrow(z.object({ id: z.uuid() }), request.params);
    const body = parseOrThrow(adminBuilderFeeBodySchema, request.body);
    return setBuilderFee(deps, auth.userId, id, body.strategy, body.rate, request.ip);
  });

  app.get("/api/v1/admin/users/:id", async (request) => {
    const auth = requireAuth(request);
    const { id } = parseOrThrow(z.object({ id: z.uuid() }), request.params);
    return adminUserDetail(deps, auth.userId, id, request.ip);
  });

  app.get("/api/v1/admin/users", async (request) =>
    adminUsers(
      deps,
      requireAuth(request).userId,
      parseOrThrow(adminUsersQuerySchema, request.query),
    ),
  );

  // Trang Bot Monitor của team (tên cũ Ops; DEC-288): chỉ role team. `?show=active|all&strategy=&q=&page=`.
  app.get("/api/v1/admin/ops", async (request) =>
    teamOps(
      { db: deps.db, now: deps.now, log: request.log },
      requireAuth(request).userId,
      request.query,
    ),
  );

  // Market hours cho team Ops (DEC-283): tz là tên IANA, kiểm bằng zod sau bước kiểm quyền; sai → lỗi C6.
  app.get("/api/v1/admin/market-hours", async (request) =>
    marketHours(deps, requireAuth(request).userId, request.query),
  );
  // System Architecture Diagram: chỉ team (403 cho người khác), nội dung không nằm trong bundle web.
  // no-store: không để proxy / cache dùng chung giữ bản đồ hạ tầng (review PR #211).
  app.get("/api/v1/admin/architecture", async (request, reply) => {
    void reply.header("cache-control", "no-store");
    return architectureMap(deps.db, requireAuth(request).userId);
  });
  app.get("/api/v1/admin/stats", async (request) => {
    const { period } = parseOrThrow(platformStatsQuerySchema, request.query);
    return platformStats(deps, requireAuth(request).userId, period);
  });
}
