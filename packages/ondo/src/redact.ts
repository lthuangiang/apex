import { maskLast4, REDACTED, redactBody, replaceLongHex, sanitizeText } from "@drift/sodex";

import { OndoAuthHeader } from "./signer";

// Che dữ liệu nhạy cảm của Ondo trước khi log (CODING_STANDARDS C11, quy tắc 1.9), cùng cách với
// `packages/sodex/src/debug/redact.ts`: header chữ ký bỏ hẳn giá trị, key ID chỉ giữ 4 ký tự cuối, chuỗi hex dài
// (chữ ký HMAC 64 ký tự) bị che ở bất kỳ đâu. Client trong package này không tự log; app ghép các danh sách dưới
// vào logger của mình (pino `redact`) khi dùng `@drift/ondo` (P3 / P4).

/** Header chứa chữ ký: không bao giờ log giá trị. */
const SIGNATURE_HEADERS = new Set([OndoAuthHeader.sign.toLowerCase(), "authorization", "cookie"]);
/** Header định danh key: chỉ giữ 4 ký tự cuối. */
const MASKED_HEADERS = new Set([OndoAuthHeader.keyId.toLowerCase()]);

/**
 * Đường dẫn pino cần che khi log request / message Ondo. Bổ sung cho danh sách cố định ở C11 (`*.secret`,
 * `*.signature`, `*.apiKey`…): header `ONDO-SIGN` / `ONDO-KEY-ID`, `args.sign` của WS login và các tên thường gặp.
 */
export const ONDO_REDACT_PATHS = [
  'req.headers["ondo-sign"]',
  'req.headers["ondo-key-id"]',
  'headers["ONDO-SIGN"]',
  'headers["ONDO-KEY-ID"]',
  "*.sign",
  "*.signature",
  "*.secret",
  "*.apiSecret",
  "*.keyId",
  "args.sign",
  "args.key",
  "*.args.sign",
  "*.args.key",
] as const;

/** Prefix của key ID / secret Ondo (api_key_authentication.md). */
const KEY_ID_RE = /ondoKeyId_[A-Za-z0-9_-]+/g;
const SECRET_RE = /ondoApiSecret_[A-Za-z0-9_-]+/g;

export interface RedactedHeader {
  name: string;
  value: string | null;
  redaction: "none" | "masked" | "signature";
}

export function redactOndoHeaders(headers: Record<string, string>): RedactedHeader[] {
  return Object.entries(headers).map(([name, raw]): RedactedHeader => {
    const lower = name.toLowerCase();
    if (SIGNATURE_HEADERS.has(lower)) return { name, value: null, redaction: "signature" };
    const value = sanitizeText(raw);
    if (MASKED_HEADERS.has(lower)) return { name, value: maskLast4(value), redaction: "masked" };
    return { name, value: scrubOndoText(value), redaction: "none" };
  });
}

/**
 * Chuỗi tự do (lỗi Ondo, lỗi mạng): che secret, key ID (giữ 4 ký tự cuối) và mọi chuỗi hex dài. Ondo có trả key ID
 * trong lỗi, ví dụ `IP addr x.x.x.x is not allowed for key ondoKeyId_yyyyyyyy` (api_key_authentication.md).
 */
export function scrubOndoText(text: string): string {
  const out = sanitizeText(text)
    .replace(SECRET_RE, REDACTED)
    .replace(KEY_ID_RE, (id) => maskLast4(id));
  return replaceLongHex(out);
}

/** Body / message WS (JSON hoặc JSON bị cắt): che `sign`, `secret`, `key`… và chuỗi hex dài, rồi che key ID. */
export function redactOndoBody(text: string | null): string | null {
  if (text === null || text === "") return text;
  const body = redactBody(text) ?? "";
  // `args.key` của WS login là key ID: giữ 4 ký tự cuối.
  return scrubOndoText(
    body.replace(
      /"key"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g,
      (_whole, colon: string, value: string) => `"key"${colon}"${maskLast4(value)}"`,
    ),
  );
}
