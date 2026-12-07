import type { Db } from "@drift/db";
import { sql } from "drizzle-orm";

// Index do scheduler tự tạo bằng CREATE INDEX CONCURRENTLY (#229, #668). Migrator của drizzle chạy mọi migration trong một
// transaction nên chỉ tạo được bằng CREATE INDEX thường, giữ khoá SHARE (chặn ghi của engine) suốt lúc build. Các index
// ở đây KHÔNG khai báo trong `packages/db/src/schema.ts` (drizzle-kit sẽ sinh CREATE INDEX thường trong migration kế
// tiếp). Tạo một lần, ngoài transaction; trước mỗi lượt kiểm `pg_index.indisvalid`, index INVALID (build bị huỷ / lỗi)
// thì DROP INDEX CONCURRENTLY và lượt sau tạo lại.

export interface ConcurrentIndex {
  readonly name: string;
  /** `CREATE INDEX CONCURRENTLY IF NOT EXISTS …` đầy đủ. */
  readonly create: string;
}

export interface ConcurrentIndexStatus {
  /** Mọi index tồn tại và hợp lệ. */
  ready: boolean;
  /** Index vừa tạo trong lượt này. */
  created: string[];
  /** Index INVALID vừa bị bỏ (lượt sau tạo lại). */
  dropped: string[];
}

/** `indisvalid` của các index trong schema hiện tại; thiếu index thì không có trong map. */
async function indexValidity(
  db: Db,
  list: readonly ConcurrentIndex[],
): Promise<Map<string, boolean>> {
  const res = await db.execute<{ name: string; valid: boolean }>(sql`
    SELECT c.relname AS name, i.indisvalid AS valid
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relnamespace = current_schema()::regnamespace
       AND c.relname IN (${sql.join(
         list.map((i) => sql`${i.name}`),
         sql`, `,
       )})`);
  return new Map(res.rows.map((r) => [r.name, r.valid]));
}

/**
 * Tạo các index nếu thiếu, bằng CREATE INDEX CONCURRENTLY (ngoài transaction: không chặn ghi, chỉ khoá
 * SHARE UPDATE EXCLUSIVE). Index INVALID (một lần build trước bị huỷ hoặc lỗi) bị DROP INDEX CONCURRENTLY và chỉ được
 * tạo lại ở lượt sau. Lỗi lúc build ném ra; index dở dang để lại là INVALID và được dọn ở lượt sau.
 */
export async function ensureConcurrentIndexes(
  db: Db,
  list: readonly ConcurrentIndex[],
): Promise<ConcurrentIndexStatus> {
  const validity = await indexValidity(db, list);
  const created: string[] = [];
  const dropped: string[] = [];
  for (const idx of list) {
    const valid = validity.get(idx.name);
    if (valid === false) {
      await db.execute(sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${idx.name}"`));
      dropped.push(idx.name);
    } else if (valid === undefined) {
      await db.execute(sql.raw(idx.create));
      created.push(idx.name);
    }
  }
  if (dropped.length > 0) return { ready: false, created, dropped };
  if (created.length === 0) return { ready: true, created, dropped };
  const after = await indexValidity(db, list);
  const ready = list.every((i) => after.get(i.name) === true);
  return { ready, created, dropped };
}
