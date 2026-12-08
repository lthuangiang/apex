-- #674 (DEC-421): key Ondo Perps của role team. Chỉ thêm bảng mới; không đụng sodex_accounts / bots. Bản api / signer
-- trước PR này không đọc bảng này, nên migrate trước hoặc rollback không cần làm gì. secret_ciphertext là secret đã mã
-- hoá bằng Vault transit drift-ondo (chỉ signer giải mã), null sau khi xoá.
CREATE TABLE "ondo_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"key_id" text NOT NULL,
	"secret_ciphertext" text,
	"kms_key_ref" text NOT NULL,
	"last4" text NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"whitelisted_ips" text[],
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ondo_accounts_environment_ck" CHECK ("ondo_accounts"."environment" in ('mainnet', 'sandbox')),
	CONSTRAINT "ondo_accounts_status_ck" CHECK ("ondo_accounts"."status" in ('pending', 'active', 'deleted')),
	CONSTRAINT "ondo_accounts_secret_ck" CHECK ("ondo_accounts"."status" = 'deleted' or "ondo_accounts"."secret_ciphertext" is not null)
);
--> statement-breakpoint
ALTER TABLE "ondo_accounts" ADD CONSTRAINT "ondo_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ondo_accounts_user_id_idx" ON "ondo_accounts" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ondo_accounts_user_env_live_key" ON "ondo_accounts" USING btree ("user_id","environment") WHERE "ondo_accounts"."status" in ('pending', 'active');