// Ký request Ondo Perps qua signer được tiêm vào (DEC-421, issue #673). Package này KHÔNG BAO GIỜ cầm API secret:
// nó chỉ dựng chuỗi cần ký và nhận lại chữ ký hex. Bản thật là signer service ở task P3 (#674), secret chỉ ở Vault
// và signer. Test dùng bản giả trong `__tests__/`.
//
// Nguồn: api-reference/api_key_authentication.md và Spot API guide mục 1 "REST signature", mục 11 (tra 2026-12-08).
//   REST: hex(HMAC_SHA256(secret, timestamp + METHOD + path_with_query + body))
//   WS:   hex(HMAC_SHA256(secret, time + "ondo_perps_ws_login"))

export const ONDO_WS_LOGIN_SUFFIX = "ondo_perps_ws_login";

/** Header xác thực REST (api_key_authentication.md). */
export const OndoAuthHeader = {
  keyId: "ONDO-KEY-ID",
  timestamp: "ONDO-TIMESTAMP",
  sign: "ONDO-SIGN",
} as const;

export type OndoHttpMethod = "GET" | "POST" | "PATCH" | "DELETE" | "PUT";

export interface OndoRestSignInput {
  /** Unix ms dạng chuỗi thập phân, trùng đúng header `ONDO-TIMESTAMP`. */
  timestamp: string;
  /** Viết hoa. */
  method: OndoHttpMethod;
  /** Đường dẫn đầy đủ kèm query (`/v1/perps/orders?market=NVDA-USD.P`), không có scheme / host, đúng byte đã gửi. */
  path: string;
  /** Đúng byte body đã gửi; request không có body thì là chuỗi rỗng (không phải `null` hay `{}`). */
  body: string;
}

export interface OndoWsLoginSignInput {
  /** Unix ms dạng chuỗi thập phân, trùng `args.time` của message login. */
  time: string;
}

/**
 * Signer cho MỘT API key Ondo. `keyId` là định danh (header `ONDO-KEY-ID`, có prefix `ondoKeyId_`), không phải secret,
 * nhưng log vẫn chỉ giữ 4 ký tự cuối (quy tắc 1.9). Hai hàm trả chữ ký hex; lỗi thì ném (request chưa được gửi).
 */
export interface OndoSigner {
  readonly keyId: string;
  signRest(input: OndoRestSignInput): Promise<string>;
  signWsLogin(input: OndoWsLoginSignInput): Promise<string>;
}

/** Chuỗi cần ký cho REST. Signer (P3) ký đúng chuỗi này, không tự dựng lại. */
export function ondoRestSignPayload(input: OndoRestSignInput): string {
  return `${input.timestamp}${input.method}${input.path}${input.body}`;
}

/** Chuỗi cần ký cho WS login. */
export function ondoWsLoginPayload(input: OndoWsLoginSignInput): string {
  return `${input.time}${ONDO_WS_LOGIN_SUFFIX}`;
}

/** Chữ ký HMAC-SHA256 dạng hex: 64 ký tự. Signer trả sai dạng thì không gửi request. */
export const ONDO_SIGNATURE_PATTERN = /^[0-9a-fA-F]{64}$/;
