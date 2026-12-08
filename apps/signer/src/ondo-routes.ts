import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";

import {
  isFreshOndoTimestamp,
  ondoRestSignInputSchema,
  ondoWsLoginSignInputSchema,
  signOndoRest,
  signOndoWsLogin,
} from "./ondo-sign";
import { KeyUnusableError, type VaultTransit } from "./vault";

// Endpoint Ondo Perps của signer (DEC-421, issue #674). Secret Ondo chỉ nằm ở đây và ở Vault (transit `drift-ondo`): nhận
// một lần từ api lúc team dán key, mã hoá, lưu `ondo_accounts.secret_ciphertext`; không bao giờ trả lại, không log.
// Chỉ ký chuỗi dựng từ input có cấu trúc (xem ondo-sign.ts). Quyền theo CN (least privilege, giống SoDEX):
//   - api: lưu key (`pending`), ký đúng `GET /v1/account` cho key `pending` để kiểm key (DEC-427), xoá key;
//   - engine: ký REST / WS login cho key `active`, kèm fencing `epoch` như `/v1/sign`.

/** CN được gọi từng endpoint Ondo. */
export const ONDO_SIGNER_CALLERS = {
  store: ["api"],
  verifySign: ["api"],
  remove: ["api"],
  sign: ["engine"],
} as const;

export interface OndoRouteDeps {
  pool: pg.Pool;
  /** Vault transit `drift-ondo`. Thiếu thì mọi endpoint Ondo trả 503. */
  ondoVault?: VaultTransit | undefined;
  now: () => number;
  callerAllowed: (request: FastifyRequest, allowed: readonly string[]) => boolean;
}

const storeBodySchema = z
  .object({
    userId: z.uuid(),
    environment: z.enum(["mainnet", "sandbox"]),
    keyId: z.string().regex(/^ondoKeyId_[A-Za-z0-9_-]{1,200}$/),
    secret: z.string().regex(/^ondoApiSecret_[A-Za-z0-9_-]{1,500}$/),
  })
  .strict();

const idParamsSchema = z.object({ id: z.uuid() });

const fenceSchema = {
  ondoAccountId: z.uuid(),
  shard: z.number().int().nonnegative(),
  epoch: z.number().int().positive(),
};

const signRestBodySchema = ondoRestSignInputSchema.extend(fenceSchema).strict();
const signWsBodySchema = ondoWsLoginSignInputSchema.extend(fenceSchema).strict();
const verifySignBodySchema = z.object({ timestamp: z.string().regex(/^\d{13}$/) }).strict();

/** Request duy nhất api được ký: đọc scope của key vừa dán. */
const VERIFY_REQUEST = { method: "GET", path: "/v1/account", body: "" } as const;

/** Postgres `unique_violation`. */
const UNIQUE_VIOLATION = "23505";

export function registerOndoRoutes(app: FastifyInstance, deps: OndoRouteDeps): void {
  const vaultOr503 = (reply: FastifyReply): VaultTransit | null => {
    if (deps.ondoVault !== undefined) return deps.ondoVault;
    void reply.status(503).send({ error: "ondo_disabled" });
    return null;
  };

  /**
   * Giải mã secret của một dòng rồi gọi `fn`; buffer bị xoá ngay sau đó. 404 dòng không ở `status` cần ·
   * 422 không giải mã được · 503 Vault lỗi.
   */
  const withSecret = async (
    request: FastifyRequest,
    reply: FastifyReply,
    vault: VaultTransit,
    id: string,
    status: "pending" | "active",
    fn: (secret: Buffer) => string,
  ): Promise<FastifyReply> => {
    const { rows } = await deps.pool.query<{ secret_ciphertext: string | null; status: string }>(
      "select secret_ciphertext, status from ondo_accounts where id = $1",
      [id],
    );
    const row = rows[0];
    if (row?.status !== status || row.secret_ciphertext === null)
      return reply.status(404).send({ error: "key_not_active" });
    let secret: Buffer;
    try {
      secret = await vault.decrypt(row.secret_ciphertext);
    } catch (error) {
      if (error instanceof KeyUnusableError)
        return reply.status(422).send({ error: "key_unusable" });
      request.log.error({ err: error }, "vault decrypt failed (ondo)");
      return reply.status(503).send({ error: "vault_unavailable" });
    }
    try {
      return await reply.send({ signature: fn(secret) });
    } finally {
      secret.fill(0);
    }
  };

  /** Fencing như `/v1/sign`: chỉ ký khi `epoch` đúng là epoch hiện tại của shard (ARCHITECTURE.md 3.3.2). */
  const epochCurrent = async (shard: number, epoch: number): Promise<boolean> => {
    const { rows } = await deps.pool.query<{ epoch: string }>(
      "select epoch from shard_epochs where shard = $1",
      [shard],
    );
    return rows[0] !== undefined && Number(rows[0].epoch) === epoch;
  };

  /** Lưu key team vừa dán: mã hoá secret, dòng `pending`. 409 khi user đã có key `pending` / `active` ở môi trường này. */
  app.post("/v1/ondo/keys", async (request, reply) => {
    if (!deps.callerAllowed(request, ONDO_SIGNER_CALLERS.store))
      return reply.status(403).send({ error: "caller not allowed" });
    const vault = vaultOr503(reply);
    if (vault === null) return reply;
    const parsed = storeBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "invalid_body" });
    const body = parsed.data;
    const raw = Buffer.from(body.secret, "utf8");
    let ciphertext: string;
    try {
      ciphertext = await vault.encrypt(raw);
    } catch (error) {
      request.log.error({ err: error }, "vault encrypt failed (ondo)");
      return await reply.status(503).send({ error: "vault_unavailable" });
    } finally {
      raw.fill(0);
    }
    const id = uuidv7();
    const last4 = body.keyId.slice(-4);
    try {
      await deps.pool.query(
        `insert into ondo_accounts (id, user_id, environment, key_id, secret_ciphertext, kms_key_ref, last4, status)
         values ($1, $2, $3, $4, $5, $6, $7, 'pending')`,
        [id, body.userId, body.environment, body.keyId, ciphertext, vault.keyRef, last4],
      );
    } catch (error) {
      if ((error as { code?: unknown }).code === UNIQUE_VIOLATION)
        return await reply.status(409).send({ error: "key_exists" });
      throw error;
    }
    request.log.info({ ondoAccountId: id, environment: body.environment }, "ondo key stored");
    return reply.status(201).send({ id, last4 });
  });

  /** api kiểm key `pending` (DEC-427): chỉ ký đúng `GET /v1/account`, body rỗng. */
  app.post("/v1/ondo/keys/:id/verify-sign", async (request, reply) => {
    if (!deps.callerAllowed(request, ONDO_SIGNER_CALLERS.verifySign))
      return reply.status(403).send({ error: "caller not allowed" });
    const vault = vaultOr503(reply);
    if (vault === null) return reply;
    const params = idParamsSchema.safeParse(request.params);
    const parsed = verifySignBodySchema.safeParse(request.body);
    if (!params.success || !parsed.success)
      return reply.status(400).send({ error: "invalid_body" });
    if (!isFreshOndoTimestamp(parsed.data.timestamp, deps.now()))
      return reply.status(400).send({ error: "stale_timestamp" });
    const input = { timestamp: parsed.data.timestamp, ...VERIFY_REQUEST };
    return withSecret(request, reply, vault, params.data.id, "pending", (secret) =>
      signOndoRest(secret, input),
    );
  });

  /** Xoá key: bỏ ciphertext, dòng thành `deleted`. Gọi lại trên dòng đã xoá vẫn 204. */
  app.post("/v1/ondo/keys/:id/delete", async (request, reply) => {
    if (!deps.callerAllowed(request, ONDO_SIGNER_CALLERS.remove))
      return reply.status(403).send({ error: "caller not allowed" });
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: "invalid_body" });
    const { rowCount } = await deps.pool.query(
      `update ondo_accounts set secret_ciphertext = null, status = 'deleted', updated_at = now()
       where id = $1`,
      [params.data.id],
    );
    if (rowCount === 0) return reply.status(404).send({ error: "not_found" });
    request.log.info({ ondoAccountId: params.data.id }, "ondo key deleted");
    return reply.status(204).send();
  });

  /** Engine ký một request REST Ondo cho key `active`. */
  app.post("/v1/ondo/sign/rest", async (request, reply) => {
    if (!deps.callerAllowed(request, ONDO_SIGNER_CALLERS.sign))
      return reply.status(403).send({ error: "caller not allowed" });
    const vault = vaultOr503(reply);
    if (vault === null) return reply;
    const parsed = signRestBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "invalid_body" });
    const { ondoAccountId, shard, epoch, ...input } = parsed.data;
    if (!isFreshOndoTimestamp(input.timestamp, deps.now()))
      return reply.status(400).send({ error: "stale_timestamp" });
    if (!(await epochCurrent(shard, epoch))) {
      request.log.warn({ shard, epoch }, "stale epoch (ondo)");
      return reply.status(409).send({ error: "stale_epoch" });
    }
    return withSecret(request, reply, vault, ondoAccountId, "active", (secret) =>
      signOndoRest(secret, input),
    );
  });

  /** Engine ký message login WS Ondo cho key `active`. */
  app.post("/v1/ondo/sign/ws-login", async (request, reply) => {
    if (!deps.callerAllowed(request, ONDO_SIGNER_CALLERS.sign))
      return reply.status(403).send({ error: "caller not allowed" });
    const vault = vaultOr503(reply);
    if (vault === null) return reply;
    const parsed = signWsBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "invalid_body" });
    const { ondoAccountId, shard, epoch, time } = parsed.data;
    if (!isFreshOndoTimestamp(time, deps.now()))
      return reply.status(400).send({ error: "stale_timestamp" });
    if (!(await epochCurrent(shard, epoch))) {
      request.log.warn({ shard, epoch }, "stale epoch (ondo)");
      return reply.status(409).send({ error: "stale_epoch" });
    }
    return withSecret(request, reply, vault, ondoAccountId, "active", (secret) =>
      signOndoWsLogin(secret, { time }),
    );
  });
}
