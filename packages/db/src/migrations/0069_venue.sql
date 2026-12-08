-- #681 (DEC-421): cột venue cho sodex_accounts và bots, nền cho sàn thứ hai (Ondo Perps, chỉ role team). Chỉ thêm cột với
-- default hằng số: Postgres 11+ không viết lại bảng, mọi dòng cũ đọc ra 'sodex'. Bản api / engine trước PR này không đọc
-- cột này, nên migrate trước hoặc rollback không cần làm gì. Không thêm index: engine lọc account theo venue cùng status.
ALTER TABLE "bots" ADD COLUMN "venue" text DEFAULT 'sodex' NOT NULL;--> statement-breakpoint
ALTER TABLE "sodex_accounts" ADD COLUMN "venue" text DEFAULT 'sodex' NOT NULL;
