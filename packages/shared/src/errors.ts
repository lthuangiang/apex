import { z } from "zod";

// Mã lỗi API (CODING_STANDARDS C6). Mã nghiệp vụ lấy từ tài liệu; mã chung theo DEC-20.
export const ErrorCode = {
  validationFailed: "VALIDATION_FAILED",
  unauthenticated: "UNAUTHENTICATED",
  forbidden: "FORBIDDEN",
  twoFactorRequired: "TWO_FACTOR_REQUIRED",
  twoFactorInvalid: "TWO_FACTOR_INVALID",
  otpInvalid: "OTP_INVALID",
  invalidCredentials: "INVALID_CREDENTIALS",
  emailTaken: "EMAIL_TAKEN",
  notFound: "NOT_FOUND",
  botNotFound: "BOT_NOT_FOUND",
  botStateConflict: "BOT_STATE_CONFLICT",
  stateConflict: "STATE_CONFLICT",
  idempotencyKeyConflict: "IDEMPOTENCY_KEY_CONFLICT",
  orderBelowMinSize: "ORDER_BELOW_MIN_SIZE",
  builderFeeNotApproved: "BUILDER_FEE_NOT_APPROVED",
  rateLimited: "RATE_LIMITED",
  internal: "INTERNAL_ERROR",
  sodexUnavailable: "SODEX_UNAVAILABLE",
  sodexTimeout: "SODEX_TIMEOUT",
  sodexRejected: "SODEX_REJECTED",
  sodexAccountNotFound: "SODEX_ACCOUNT_NOT_FOUND",
  sodexAccountInUse: "SODEX_ACCOUNT_IN_USE",
  signatureInvalid: "SIGNATURE_INVALID",
  recoUnavailable: "RECO_UNAVAILABLE",
  /** #305: danh sách market SoDEX của Signal research (Redis `sr:markets`, scheduler ghi) chưa có / không đọc được. */
  marketListUnavailable: "MARKET_LIST_UNAVAILABLE",
  /** Truy vấn phân tích của trang team (Signal Analysis) quá thời gian cho phép (#233). */
  analysisTimeout: "ANALYSIS_TIMEOUT",
  /** docs/NOTIFICATIONS.md mục 9 (DEC-170). */
  telegramNotConnected: "TELEGRAM_NOT_CONNECTED",
  telegramLinkExpired: "TELEGRAM_LINK_EXPIRED",
  /** Tính năng có code nhưng chưa bật (cờ env tắt), ví dụ bot `news_signal` mainnet (#420, `SIGNAL_NEWS_BOTS_ENABLED`). */
  featureNotReady: "FEATURE_NOT_READY",
  /** SoDEX rewards watch (#558, DEC-398): token rewards thuộc ví khác master wallet của tài khoản; không lưu gì. */
  rewardsWalletMismatch: "REWARDS_WALLET_MISMATCH",
  /** Token rewards sai dạng, đã / sắp hết hạn, hạn dài bất thường hoặc `aud` / `iss` ngoài danh sách cho phép. */
  rewardsTokenInvalid: "REWARDS_TOKEN_INVALID",
  /** Không bật được báo box mới (signer / Vault / gateway lỗi); chưa lưu gì, token vẫn chỉ ở trình duyệt. */
  rewardsWatchUnavailable: "REWARDS_WATCH_UNAVAILABLE",
  /** Ondo Perps (DEC-421, `@drift/ondo`): lỗi mạng / 5xx / response sai schema. `details.ondoErrorCode` nếu Ondo trả. */
  ondoUnavailable: "ONDO_UNAVAILABLE",
  ondoTimeout: "ONDO_TIMEOUT",
  /** Ondo trả `success: false` (4xx): giữ nguyên `error_code` của Ondo ở `details.ondoErrorCode`. */
  ondoRejected: "ONDO_REJECTED",
  /**
   * #674 (DEC-421): key Ondo team dán vào có scope `transfer`, thiếu `trade`, hoặc Ondo không liệt kê key đó. Secret đã bị
   * xoá trước khi trả lỗi. `details.reason`: `transfer_scope` | `missing_trade` | `key_not_listed` (cũ, trước DEC-427) |
   * `account_disabled` (DEC-427: account không mở / tắt perps / tắt API key).
   */
  ondoKeyScopeInvalid: "ONDO_KEY_SCOPE_INVALID",
  /** #677 (DEC-423): tạo / chạy bot Ondo khi user chưa có key Ondo mainnet `active` (Settings › Ondo Perps). */
  ondoNotConnected: "ONDO_NOT_CONNECTED",
  /**
   * #677 (DEC-421 mục 4, DEC-423): market Ondo đã có một bot team khác đang chạy / pause (Ondo cấm self-trading giữa các
   * tài khoản team). `details.market`, `details.botId`.
   */
  ondoMarketTaken: "ONDO_MARKET_TAKEN",
  /**
   * H6d (#729, DEC-439 S2): bot Hedge `two_exchanges` cần key Ondo đã ghim vào đúng account SoDEX của bot
   * (`ondo_accounts.shard_sodex_account_id`). Key chưa ghim (user có nhiều account SoDEX lúc dán key) hoặc ghim account khác.
   */
  ondoNotLinked: "ONDO_NOT_LINKED",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  TWO_FACTOR_REQUIRED: 403,
  TWO_FACTOR_INVALID: 403,
  OTP_INVALID: 400,
  INVALID_CREDENTIALS: 401,
  EMAIL_TAKEN: 409,
  NOT_FOUND: 404,
  BOT_NOT_FOUND: 404,
  BOT_STATE_CONFLICT: 409,
  STATE_CONFLICT: 409,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  ORDER_BELOW_MIN_SIZE: 422,
  BUILDER_FEE_NOT_APPROVED: 422,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  SODEX_UNAVAILABLE: 502,
  SODEX_TIMEOUT: 504,
  SODEX_REJECTED: 422,
  SODEX_ACCOUNT_NOT_FOUND: 422,
  SODEX_ACCOUNT_IN_USE: 409,
  SIGNATURE_INVALID: 422,
  RECO_UNAVAILABLE: 503,
  MARKET_LIST_UNAVAILABLE: 503,
  ANALYSIS_TIMEOUT: 503,
  TELEGRAM_NOT_CONNECTED: 409,
  TELEGRAM_LINK_EXPIRED: 410,
  FEATURE_NOT_READY: 409,
  REWARDS_WALLET_MISMATCH: 422,
  REWARDS_TOKEN_INVALID: 422,
  REWARDS_WATCH_UNAVAILABLE: 503,
  ONDO_UNAVAILABLE: 502,
  ONDO_TIMEOUT: 504,
  ONDO_REJECTED: 422,
  ONDO_KEY_SCOPE_INVALID: 422,
  ONDO_NOT_CONNECTED: 409,
  ONDO_MARKET_TAKEN: 409,
  ONDO_NOT_LINKED: 409,
};

export type ErrorDetails = Record<string, unknown>;

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: ErrorDetails;

  constructor(code: ErrorCode, message: string, details: ErrorDetails = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }

  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }
}

export const errorCodeSchema = z.enum(ErrorCode);

/** `{ error: { code, message, details, traceId } }` (CODING_STANDARDS C6). */
export const errorResponseSchema = z.object({
  error: z.object({
    code: errorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()),
    traceId: z.string(),
  }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

export function toErrorResponse(error: AppError, traceId: string): ErrorResponse {
  return {
    error: { code: error.code, message: error.message, details: error.details, traceId },
  };
}
