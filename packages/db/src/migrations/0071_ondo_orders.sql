-- #675 (DEC-421, DEC-422): bot và lệnh Ondo Perps. Chỉ thêm / nới: mọi dòng cũ là SoDEX nên CHECK đúng với mọi dòng cũ.
-- `bots`: bảng nhỏ, CHECK kiểm luôn. `orders`: bảng nóng, FK và CHECK thêm bằng NOT VALID để không quét cả bảng lúc deploy
-- (chỉ kiểm dòng mới). VALIDATE sau, ngoài giờ cao điểm, theo docs/DEPLOY.md 2.31. Index duy nhất
-- `(ondo_account_id, cl_ord_id)` của lệnh Ondo do scheduler tạo bằng CREATE INDEX CONCURRENTLY (hot-indexes.ts, DEC-420).
-- `ondo_fills` là bảng riêng (builder revenue / phí SoDEX không bao giờ thấy số Ondo); view chỉ đọc `venue_fills` gộp hai bảng
-- cho trang bot (P8). Bản api / engine trước PR này không đọc cột / bảng mới; rollback ứng dụng không cần làm gì.
CREATE TABLE "ondo_fills" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"venue_trade_id" text NOT NULL,
	"price" numeric(38, 18) NOT NULL,
	"size" numeric(38, 18) NOT NULL,
	"fee" numeric(38, 18) NOT NULL,
	"builder_fee" numeric(38, 18),
	"fee_coin" text,
	"is_maker" boolean,
	"filled_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bots" ALTER COLUMN "sodex_account_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "sodex_account_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "ondo_account_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "ondo_account_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "venue_order_id" text;--> statement-breakpoint
ALTER TABLE "ondo_fills" ADD CONSTRAINT "ondo_fills_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ondo_fills_trade_key" ON "ondo_fills" USING btree ("venue_trade_id");--> statement-breakpoint
CREATE INDEX "ondo_fills_order_idx" ON "ondo_fills" USING btree ("order_id");--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_ondo_account_id_ondo_accounts_id_fk" FOREIGN KEY ("ondo_account_id") REFERENCES "public"."ondo_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_ondo_account_id_ondo_accounts_id_fk" FOREIGN KEY ("ondo_account_id") REFERENCES "public"."ondo_accounts"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
CREATE INDEX "bots_ondo_account_state_idx" ON "bots" USING btree ("ondo_account_id","state");--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_venue_account_ck" CHECK (("bots"."venue" = 'sodex' and "bots"."sodex_account_id" is not null and "bots"."ondo_account_id" is null) or ("bots"."venue" = 'ondo' and "bots"."ondo_account_id" is not null and "bots"."sodex_account_id" is null));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_venue_account_ck" CHECK (("orders"."sodex_account_id" is not null) <> ("orders"."ondo_account_id" is not null)) NOT VALID;--> statement-breakpoint
CREATE VIEW "venue_fills" AS
SELECT "id", "order_id", 'sodex'::text AS "venue", "sodex_trade_id"::text AS "trade_id", "price", "size", "fee",
       "builder_fee", "fee_coin", "is_maker", "filled_at", "created_at", "updated_at"
  FROM "fills"
UNION ALL
SELECT "id", "order_id", 'ondo'::text AS "venue", "venue_trade_id" AS "trade_id", "price", "size", "fee",
       "builder_fee", "fee_coin", "is_maker", "filled_at", "created_at", "updated_at"
  FROM "ondo_fills";
