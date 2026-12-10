-- #727 (DEC-439): Hedge `two_exchanges`, một bot gắn hai account. Chỉ nới / thêm: mọi dòng `bots` cũ thoả hai nhánh cũ của
-- CHECK (giữ nguyên chữ), nên CHECK mới validate ngay (bảng `bots` nhỏ). `ondo_accounts.shard_sodex_account_id`: ghim account
-- Ondo vào một account SoDEX cùng user để cùng shard engine (S2). Bản engine / api trước #728 không đọc cột này và không tạo
-- bot `multi`, nên migrate trước image mới an toàn. Backfill chỉ khi user có đúng một account SoDEX `connected` mainnet; dòng
-- khác để null (shard theo `id` như trước). Lúc engine bắt đầu đọc cột (release có #728) phải dừng hết engine trước
-- (docs/DEPLOY.md 2.34).
ALTER TABLE "bots" DROP CONSTRAINT "bots_venue_account_ck";--> statement-breakpoint
ALTER TABLE "ondo_accounts" ADD COLUMN "shard_sodex_account_id" uuid;--> statement-breakpoint
ALTER TABLE "ondo_accounts" ADD CONSTRAINT "ondo_accounts_shard_sodex_account_id_sodex_accounts_id_fk" FOREIGN KEY ("shard_sodex_account_id") REFERENCES "public"."sodex_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_venue_account_ck" CHECK (("bots"."venue" = 'sodex' and "bots"."sodex_account_id" is not null and "bots"."ondo_account_id" is null) or ("bots"."venue" = 'ondo' and "bots"."ondo_account_id" is not null and "bots"."sodex_account_id" is null) or ("bots"."venue" = 'multi' and "bots"."sodex_account_id" is not null and "bots"."ondo_account_id" is not null and "bots"."strategy" = 'hedge'));--> statement-breakpoint
UPDATE "ondo_accounts" AS o
   SET "shard_sodex_account_id" = s."id"
  FROM (
    SELECT "user_id", (array_agg("id"))[1] AS "id"
      FROM "sodex_accounts"
     WHERE "status" = 'connected' AND "network" = 'mainnet' AND "venue" = 'sodex'
     GROUP BY "user_id"
    HAVING count(*) = 1
  ) AS s
 WHERE s."user_id" = o."user_id"
   AND o."environment" = 'mainnet'
   AND o."status" IN ('pending', 'active')
   AND o."shard_sodex_account_id" IS NULL;
