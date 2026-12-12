-- #758 (DEC-447): Pool Bot, mẫu "trong band" gộp theo giờ cho "In band (24 h)". Bảng mới, additive: image cũ không đọc /
-- ghi bảng này. Engine chỉ ghi khi có bot `pool_maker` đang chạy (chỉ team, sau `POOL_BOT_ENABLED`).
CREATE TABLE "pool_band_hours" (
	"bot_id" uuid NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"level" smallint NOT NULL,
	"side" text NOT NULL,
	"samples" integer NOT NULL,
	"in_band" integer NOT NULL,
	CONSTRAINT "pool_band_hours_bot_id_hour_level_side_pk" PRIMARY KEY("bot_id","hour","level","side")
);
--> statement-breakpoint
ALTER TABLE "pool_band_hours" ADD CONSTRAINT "pool_band_hours_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE no action ON UPDATE no action;