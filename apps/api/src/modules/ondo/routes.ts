import {
  AppError,
  ErrorCode,
  ondoKeyConnectBodySchema,
  ondoKeyDeleteBodySchema,
} from "@drift/shared";
import type { FastifyInstance } from "fastify";

import { parseOrThrow } from "../../lib/http";
import { idempotent } from "../../lib/idempotency";
import { requireAuth } from "../../plugins/session";
import { requireTeam } from "../account/team";

import { connectOndoKey, deleteOndoKey, getOndoKeyState, type OndoKeyDeps } from "./service";

// Routes key Ondo Perps cho role team (DEC-421, issue #674). Cờ `ONDO_ENABLED` tắt (mặc định) thì mọi route trả 404 như
// chưa tồn tại; bật thì người không thuộc role `team` nhận 403. Không bao giờ trả secret.

export interface OndoKeyRouteOptions {
  enabled: () => boolean;
  deps: OndoKeyDeps;
}

const TEAM_ONLY = "Ondo Perps is for the DeskLabs team only.";
const PATH = "/api/v1/team/venues/ondo/key";

export function registerOndoKeyRoutes(app: FastifyInstance, options: OndoKeyRouteOptions): void {
  const { deps } = options;
  const ensureEnabled = () => {
    if (!options.enabled()) throw new AppError(ErrorCode.notFound, "Not found.");
  };

  app.get(PATH, async (request) => {
    ensureEnabled();
    const auth = requireAuth(request);
    await requireTeam(deps.db, auth.userId, TEAM_ONLY);
    return getOndoKeyState(deps.db, auth.userId);
  });

  app.post(PATH, async (request, reply) => {
    ensureEnabled();
    const auth = requireAuth(request);
    await requireTeam(deps.db, auth.userId, TEAM_ONLY);
    const body = parseOrThrow(ondoKeyConnectBodySchema, request.body);
    return idempotent(
      deps.db,
      request,
      reply,
      auth.userId,
      deps.now(),
      async () => {
        try {
          return {
            status: 200,
            body: await connectOndoKey(deps, auth.userId, body, request.ip),
          };
        } catch (error) {
          // Error handler chỉ log 5xx: mỗi lần kết nối hỏng có một dòng log. `details` không chứa secret.
          if (error instanceof AppError)
            request.log.warn(
              { code: error.code, details: error.details, environment: body.environment },
              "ondo key: connect failed",
            );
          throw error;
        }
      },
      // Fingerprint không băm secret: `idempotency_keys` không giữ dẫn xuất nào của secret.
      { fingerprintBody: { environment: body.environment, keyId: body.keyId } },
    );
  });

  // Xoá chỉ giảm quyền: không hỏi 2FA (như tắt rewards watch).
  app.delete(PATH, async (request, reply) => {
    ensureEnabled();
    const auth = requireAuth(request);
    await requireTeam(deps.db, auth.userId, TEAM_ONLY);
    const body = parseOrThrow(ondoKeyDeleteBodySchema, request.body ?? {});
    return idempotent(deps.db, request, reply, auth.userId, deps.now(), async () => {
      await deleteOndoKey(deps, auth.userId, body.environment, request.ip);
      return { status: 204, body: null };
    });
  });
}
