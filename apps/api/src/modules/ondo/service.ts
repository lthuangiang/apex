import { bots, ondoAccounts, outbox, type Db } from "@drift/db";
import type { OndoApiKey, OndoRestSignInput, OndoSigner } from "@drift/ondo";
import {
  AppError,
  applyReason,
  ErrorCode,
  ReasonCode,
  Venue,
  type OndoEnvironment,
  type OndoKeyConnectBody,
  type OndoKeyScopeRejectReason,
  type OndoKeyState,
  type OndoKeyView,
} from "@drift/shared";
import { and, asc, eq, inArray } from "drizzle-orm";

import { audit, AuditAction } from "../../lib/audit";
import { markSideEffect } from "../../lib/idempotency";

// Key Ondo Perps của role team (DEC-421, issue #674). Api không bao giờ lưu secret: chuyển thẳng cho signer (Vault
// transit `drift-ondo`), rồi nhờ signer ký đúng `GET /v1/api_keys` để đọc scope của chính key đó bằng `@drift/ondo`.
// Có `transfer`, thiếu `trade` hoặc Ondo không liệt kê key → xoá ngay ở signer và trả `ONDO_KEY_SCOPE_INVALID`.

/** Phía api của signer cho Ondo (CN `api`: lưu, ký đọc scope, xoá; không ký lệnh). */
export interface OndoKeySigner {
  /** Lưu key `pending`. Ném `AppError` nếu signer từ chối hoặc lỗi; secret không bao giờ nằm trong lỗi. */
  store(input: {
    userId: string;
    environment: OndoEnvironment;
    keyId: string;
    secret: string;
  }): Promise<{ id: string; last4: string }>;
  /** Chữ ký hex cho `GET /v1/api_keys` của key `pending`. */
  signVerify(id: string, timestamp: string): Promise<string>;
  /** Bỏ ciphertext, dòng thành `deleted`. */
  remove(id: string): Promise<void>;
}

/** Client Ondo chỉ đọc danh sách key (bản thật: `OndoRestClient` của `@drift/ondo`). */
export interface OndoKeyReader {
  getApiKeys(): Promise<OndoApiKey[]>;
}

export interface OndoKeyDeps {
  db: Db;
  now: () => Date;
  signer: OndoKeySigner;
  /** Tạo client Ondo cho môi trường + signer chỉ ký được `GET /v1/api_keys`. `accountRowId` dùng làm khoá bucket. */
  reader: (environment: OndoEnvironment, signer: OndoSigner, accountRowId: string) => OndoKeyReader;
}

const LIVE = ["pending", "active"] as const;

type Row = typeof ondoAccounts.$inferSelect;

function view(row: Row): OndoKeyView {
  return {
    environment: row.environment,
    last4: row.last4,
    scopes: row.scopes.filter((s): s is "trade" | "transfer" => s === "trade" || s === "transfer"),
    whitelistedIps: row.whitelistedIps ?? null,
    connectedAt: row.updatedAt.toISOString(),
  };
}

export async function getOndoKeyState(db: Db, userId: string): Promise<OndoKeyState> {
  const rows = await db
    .select()
    .from(ondoAccounts)
    .where(and(eq(ondoAccounts.userId, userId), eq(ondoAccounts.status, "active")))
    .orderBy(asc(ondoAccounts.environment));
  return { keys: rows.map(view) };
}

/** Signer chỉ ký được đúng request đọc scope; mọi request khác bị từ chối trước khi tới signer. */
function verifyOnlySigner(deps: OndoKeyDeps, id: string, keyId: string): OndoSigner {
  return {
    keyId,
    signRest(input: OndoRestSignInput) {
      if (input.method !== "GET" || input.path !== "/v1/api_keys" || input.body !== "")
        return Promise.reject(new Error("only GET /v1/api_keys may be signed while verifying"));
      return deps.signer.signVerify(id, input.timestamp);
    },
    signWsLogin() {
      return Promise.reject(new Error("WS login is not used while verifying"));
    },
  };
}

function scopeProblem(
  keys: readonly OndoApiKey[],
  keyId: string,
): { reason: OndoKeyScopeRejectReason } | { key: OndoApiKey } {
  const key = keys.find((k) => k.keyId === keyId);
  if (key === undefined) return { reason: "key_not_listed" };
  if (key.scopes.includes("transfer")) return { reason: "transfer_scope" };
  if (!key.scopes.includes("trade")) return { reason: "missing_trade" };
  return { key };
}

export async function connectOndoKey(
  deps: OndoKeyDeps,
  userId: string,
  body: OndoKeyConnectBody,
  ip: string | null,
): Promise<OndoKeyView> {
  const live = await deps.db
    .select({ id: ondoAccounts.id, status: ondoAccounts.status })
    .from(ondoAccounts)
    .where(
      and(
        eq(ondoAccounts.userId, userId),
        eq(ondoAccounts.environment, body.environment),
        inArray(ondoAccounts.status, [...LIVE]),
      ),
    );
  if (live.some((r) => r.status === "active"))
    throw new AppError(
      ErrorCode.stateConflict,
      "An Ondo key is already connected for this environment. Delete it first.",
      { reason: "key_exists" },
    );
  // Dòng `pending` sót lại (lần trước dừng giữa chừng): xoá secret trước khi lưu key mới.
  for (const r of live) await deps.signer.remove(r.id);

  const stored = await deps.signer.store({
    userId,
    environment: body.environment,
    keyId: body.keyId,
    secret: body.secret,
  });

  let keys: OndoApiKey[];
  try {
    keys = await deps
      .reader(body.environment, verifyOnlySigner(deps, stored.id, body.keyId), stored.id)
      .getApiKeys();
  } catch (error) {
    // Ondo từ chối (chữ ký / IP whitelist / key sai) hoặc lỗi mạng: không giữ secret của key chưa kiểm được.
    await deps.signer.remove(stored.id);
    throw error;
  }
  const checked = scopeProblem(keys, body.keyId);
  if ("reason" in checked) {
    await deps.signer.remove(stored.id);
    throw new AppError(
      ErrorCode.ondoKeyScopeInvalid,
      checked.reason === "key_not_listed"
        ? "Ondo did not list this key. Check the Key ID."
        : "This key can move funds or cannot trade. Create a key with the trade scope only.",
      { reason: checked.reason },
    );
  }

  markSideEffect();
  const [row] = await deps.db
    .update(ondoAccounts)
    .set({
      status: "active",
      scopes: checked.key.scopes,
      whitelistedIps: checked.key.whitelistedIPs ?? null,
    })
    .where(and(eq(ondoAccounts.id, stored.id), eq(ondoAccounts.status, "pending")))
    .returning();
  if (row === undefined) throw new AppError(ErrorCode.internal, "Ondo key could not be saved.");
  await audit(deps.db, {
    userId,
    action: AuditAction.ondoKeyConnected,
    target: row.id,
    metadata: { environment: row.environment, last4: row.last4, scopes: row.scopes },
    ip,
  });
  return view(row);
}

export async function deleteOndoKey(
  deps: Pick<OndoKeyDeps, "db" | "signer">,
  userId: string,
  environment: OndoEnvironment,
  ip: string | null,
): Promise<void> {
  const live = await deps.db
    .select({ id: ondoAccounts.id, last4: ondoAccounts.last4 })
    .from(ondoAccounts)
    .where(
      and(
        eq(ondoAccounts.userId, userId),
        eq(ondoAccounts.environment, environment),
        inArray(ondoAccounts.status, [...LIVE]),
      ),
    );
  if (live.length === 0) throw new AppError(ErrorCode.notFound, "No Ondo key is connected.");
  markSideEffect();
  for (const r of live) {
    // Tạm dừng bot Ondo của account trước khi xoá key (#675, DEC-422): engine thôi gửi lệnh, lệnh đang mở giữ nguyên.
    // Engine cũng tự dừng bot có account mất key (đường dự phòng nếu bước xoá ở signer lỗi giữa chừng).
    await pauseOndoBots(deps.db, r.id);
    await deps.signer.remove(r.id);
    await audit(deps.db, {
      userId,
      action: AuditAction.ondoKeyDeleted,
      target: r.id,
      metadata: { environment, last4: r.last4 },
      ip,
    });
  }
}

/** Bot `venue = 'ondo'` của account → trạng thái theo `API_KEY_DELETED` (running → paused…); trả số bot đã đổi. */
export async function pauseOndoBots(db: Db, ondoAccountId: string): Promise<number> {
  const reason = ReasonCode.apiKeyDeleted;
  return db.transaction(async (tx) => {
    const list = await tx
      .select({ id: bots.id, state: bots.state })
      .from(bots)
      .where(and(eq(bots.venue, Venue.ondo), eq(bots.ondoAccountId, ondoAccountId)))
      .for("update");
    let count = 0;
    for (const b of list) {
      const next = applyReason(b.state, reason);
      if (next === null) continue;
      await tx.update(bots).set({ state: next, reasonCode: reason }).where(eq(bots.id, b.id));
      await tx.insert(outbox).values({
        topic: `user.${ondoAccountId}.bot`,
        payload: { botId: b.id, state: next, reasonCode: reason },
      });
      count += 1;
    }
    return count;
  });
}
