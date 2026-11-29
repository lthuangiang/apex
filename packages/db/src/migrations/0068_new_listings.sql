-- #618 (DEC-411): bảng new_listings cho radar tài sản mới trên SoDEX. Chỉ thêm bảng mới; bản api / scheduler trước PR này
-- không đọc bảng này, nên migrate trước hoặc rollback không cần làm gì. Chỉ dữ liệu công khai (tên market / fundId, trạng
-- thái, thời điểm DeskLabs thấy); không user, không địa chỉ ví.
CREATE TABLE "new_listings" (
	"key" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"symbol" text NOT NULL,
	"name" text,
	"status" text,
	"max_leverage" integer,
	"baseline" boolean DEFAULT false NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"first_seen_trading_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone NOT NULL,
	"present" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "new_listings_first_trading_idx" ON "new_listings" USING btree ("first_seen_trading_at");