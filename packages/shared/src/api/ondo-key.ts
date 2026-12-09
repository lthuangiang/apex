import { z } from "zod";

import { isoDateTimeSchema } from "../schemas";

// Kết nối Ondo Perps cho role team (DEC-421, issue #674). Team dán Key ID + Secret của một key Ondo tạo thủ công; api
// chuyển thẳng secret cho signer (Vault transit `drift-ondo`), rồi nhờ signer ký `GET /v1/account` để kiểm key (DEC-427) của
// chính key đó. Có `transfer` hoặc thiếu `trade` thì xoá ngay và trả `ONDO_KEY_SCOPE_INVALID`. Sau công tắc
// `ONDO_ENABLED` (mặc định tắt: mọi route trả 404). Response không bao giờ chứa secret: chỉ `••` + 4 ký tự cuối của key ID.

export const OndoEnvironment = { mainnet: "mainnet", sandbox: "sandbox" } as const;
export type OndoEnvironment = (typeof OndoEnvironment)[keyof typeof OndoEnvironment];
export const ondoEnvironmentSchema = z.enum(OndoEnvironment);

/** Scope key Ondo (rest-spec ApiKeyInfo.scopes). Chỉ `trade` được chấp nhận. */
export const ONDO_KEY_SCOPES = ["trade", "transfer"] as const;
export type OndoKeyScope = (typeof ONDO_KEY_SCOPES)[number];

/** Prefix theo api_key_authentication.md của Ondo. */
const ondoKeyIdSchema = z.string().regex(/^ondoKeyId_[A-Za-z0-9_-]{1,200}$/);
const ondoSecretSchema = z.string().regex(/^ondoApiSecret_[A-Za-z0-9_-]{1,500}$/);

/** `POST /api/v1/team/venues/ondo/key`. */
export const ondoKeyConnectBodySchema = z
  .object({
    environment: ondoEnvironmentSchema,
    keyId: ondoKeyIdSchema,
    secret: ondoSecretSchema,
  })
  .strict();
export type OndoKeyConnectBody = z.infer<typeof ondoKeyConnectBodySchema>;

/** `DELETE /api/v1/team/venues/ondo/key`: môi trường cần xoá key. */
export const ondoKeyDeleteBodySchema = z.object({ environment: ondoEnvironmentSchema }).strict();
export type OndoKeyDeleteBody = z.infer<typeof ondoKeyDeleteBodySchema>;

/** Một key Ondo đã kết nối. */
export const ondoKeyViewSchema = z.object({
  environment: ondoEnvironmentSchema,
  /** 4 ký tự cuối của key ID; UI hiện `••` + last4. */
  last4: z.string().length(4),
  scopes: z.array(z.enum(ONDO_KEY_SCOPES)),
  /** IP whitelist Ondo trả về; `null` = Ondo không trả (UI "Not available"), `[]` = Ondo trả danh sách rỗng. */
  whitelistedIps: z.array(z.string()).nullable(),
  connectedAt: isoDateTimeSchema,
});
export type OndoKeyView = z.infer<typeof ondoKeyViewSchema>;

/** `GET /api/v1/team/venues/ondo/key`: mỗi môi trường tối đa một key đang hoạt động. */
export const ondoKeyStateSchema = z.object({ keys: z.array(ondoKeyViewSchema) });
export type OndoKeyState = z.infer<typeof ondoKeyStateSchema>;

/** `details.reason` của `ONDO_KEY_SCOPE_INVALID`. */
export const ONDO_KEY_SCOPE_REJECT_REASONS = [
  "transfer_scope",
  "missing_trade",
  "key_not_listed",
  // DEC-427: account Ondo không mở / bị tắt perps hoặc API key (`GET /v1/account`).
  "account_disabled",
] as const;
export type OndoKeyScopeRejectReason = (typeof ONDO_KEY_SCOPE_REJECT_REASONS)[number];

/**
 * Một market Ondo Perps cho ô chọn market khi tạo bot (#678, bản phác docs/mockups/ondo-team 03). Chỉ market marketdata
 * đang ghi (`md:instr:ondo:<SYM>`). `spreadBps` / `bidDepth` / `askDepth` tính từ `md:depth:ondo:<SYM>` (10 mức đầu, USD =
 * giá × khối lượng); null khi chưa có sổ lệnh (không hiện 0, quy tắc 1.8). `takenBy`: bot team đang giữ market (DEC-421 mục
 * 4); `name` chỉ có khi là bot của chính user, bot của người khác không lộ tên.
 */
export const ondoMarketSchema = z.object({
  market: z.string(),
  disabled: z.boolean(),
  maxLeverage: z.string().nullable(),
  /** Giá khớp gần nhất (`md:last`, null khi chưa có / cũ hơn 60 s); bản cũ của API không có field này. */
  last: z.string().nullable().optional(),
  /** Tick của market, để định dạng giá. */
  tickSize: z.string().nullable().optional(),
  spreadBps: z.string().nullable(),
  bidDepth: z.string().nullable(),
  askDepth: z.string().nullable(),
  takenBy: z
    .object({ botId: z.string(), mine: z.boolean(), name: z.string().nullable() })
    .nullable(),
});
export type OndoMarket = z.infer<typeof ondoMarketSchema>;

/** `GET /api/v1/team/venues/ondo/markets`. */
export const ondoMarketListSchema = z.object({ items: z.array(ondoMarketSchema) });
export type OndoMarketList = z.infer<typeof ondoMarketListSchema>;
