import type { Db } from "@drift/db";

import {
  ensureConcurrentIndexes,
  type ConcurrentIndex,
  type ConcurrentIndexStatus,
} from "./concurrent-indexes";

// Index một phần trên `orders` cho các truy vấn chạy mỗi vòng engine / mỗi lần web hỏi lại (#668). Trước đây các truy
// vấn "theo bot + trạng thái" và "lệnh huỷ / unknown gần đây" đi qua `orders_bot_idx` và đọc toàn bộ lịch sử lệnh của
// bot rồi lọc (prod 2026-12-07: khoảng 115k dòng / giây để trả về gần như không dòng nào). Không có migration: scheduler
// tự tạo bằng CREATE INDEX CONCURRENTLY như tiền lệ #229 (`concurrent-indexes.ts`). Không khai báo trong
// `packages/db/src/schema.ts`. Điều kiện `WHERE` của mỗi index phải được điều kiện của truy vấn suy ra thì planner mới
// dùng: đổi truy vấn thì xem lại index ở đây (test `hot-indexes.test.ts` kiểm bằng EXPLAIN).

export const HOT_INDEXES: readonly ConcurrentIndex[] = [
  {
    // Engine `#tickSnapshot` mỗi vòng: lệnh Volume Farm đã huỷ chưa xác nhận trong 10 phút (`status = 'cancelled' AND
    // reconciled_at IS NULL AND submitted_at > …`); engine `#backfillCandidates` mỗi 10 s: lệnh `unknown` / `cancelled`
    // gửi trong 2 phút. Quét theo `submitted_at` chỉ chạm lệnh gần đây.
    name: "orders_cancelled_unknown_submitted_idx",
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_cancelled_unknown_submitted_idx" ON "orders" USING btree ("submitted_at") WHERE "orders"."status" IN ('cancelled', 'unknown')`,
  },
  {
    // Lệnh đang mở của một bot: engine `#pendingReducing`, huỷ khi áp version, `#newsHasOpen`, `exists` của bot
    // `news_signal` ở chế độ quản lý (mỗi vòng), API chi tiết bot / `newsBotHasOpen`, invariants của scheduler.
    name: "orders_bot_open_idx",
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_bot_open_idx" ON "orders" USING btree ("bot_id") WHERE "orders"."status" IN ('open', 'partially_filled', 'unknown')`,
  },
  {
    // Đếm / đọc lệnh đã khớp của một bot: API danh sách bot (`fills`, web hỏi lại mỗi 5 s), chi tiết bot (mỗi 5 s),
    // jobs `stopped-run` (bản tóm tắt sau khi dừng).
    name: "orders_bot_filled_status_idx",
    create: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_bot_filled_status_idx" ON "orders" USING btree ("bot_id") WHERE "orders"."status" IN ('filled', 'partially_filled')`,
  },
  {
    // Lệnh Ondo Perps (#675, DEC-422): khoá duy nhất `(ondo_account_id, cl_ord_id)` như `orders_account_cl_ord_key` của
    // lệnh SoDEX. Engine tra / cập nhật lệnh Ondo theo cặp này và `insert … on conflict do nothing` dựa vào nó để không
    // ghi trùng clOrdID. Lúc tạo chưa có dòng Ondo nào nên build chỉ quét bảng, không chặn ghi.
    name: "orders_ondo_account_cl_ord_key",
    create: `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "orders_ondo_account_cl_ord_key" ON "orders" USING btree ("ondo_account_id", "cl_ord_id") WHERE "orders"."ondo_account_id" IS NOT NULL`,
  },
];

/** Tạo các index của #668 nếu thiếu (xem `ensureConcurrentIndexes`). Thiếu index chỉ chậm hơn, không sai kết quả. */
export async function ensureHotIndexes(db: Db): Promise<ConcurrentIndexStatus> {
  return ensureConcurrentIndexes(db, HOT_INDEXES);
}
