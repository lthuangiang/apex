import { createHmac } from "node:crypto";

import {
  ondoRestSignPayload,
  ondoWsLoginPayload,
  type OndoRestSignInput,
  type OndoWsLoginSignInput,
} from "@drift/ondo";
import { z } from "zod";

// Ký HMAC-SHA256 cho Ondo Perps (DEC-421, issue #674). Signer chỉ nhận input có cấu trúc (timestamp, method, path,
// body / time) rồi dựng chuỗi bằng đúng helper của `@drift/ondo`; không bao giờ ký một chuỗi tuỳ ý do người gọi gửi.
// Phần này thuần (không I/O): endpoint, đọc secret từ Vault và kiểm tra epoch nằm ở app.ts.

/** Unix ms dạng chuỗi thập phân 13 chữ số (khớp header `ONDO-TIMESTAMP` / `args.time`). */
const unixMs = z.string().regex(/^\d{13}$/);

/**
 * Path Ondo: bắt đầu bằng `/v1/`, chỉ ký tự ASCII in được, không khoảng trắng, không xuống dòng, không `#`. Query đã
 * được mã hoá sẵn (ví dụ `%2C`), signer ký đúng byte nhận được, không tự mã hoá lại.
 */
const ondoPath = z
  .string()
  .max(2048)
  .regex(/^\/v1\/[\x21-\x22\x24-\x7e]*$/);

/** Body đúng byte đã gửi: rỗng, hoặc một JSON object / array (Ondo chỉ nhận JSON). Tối đa 8 KB. */
const ondoBody = z
  .string()
  .max(8 * 1024)
  .refine((body) => body === "" || isJsonContainer(body), {
    message: "body must be empty or JSON",
  });

export const ondoRestSignInputSchema = z
  .object({
    timestamp: unixMs,
    method: z.enum(["GET", "POST", "PATCH", "DELETE", "PUT"]),
    path: ondoPath,
    body: ondoBody,
  })
  .strict();

export const ondoWsLoginSignInputSchema = z.object({ time: unixMs }).strict();

/**
 * Lệch tối đa giữa timestamp xin ký và đồng hồ signer. Chặn việc xin ký trước một request cho tương lai xa hoặc ký lại
 * request cũ. Ondo tự có cửa sổ nhận riêng; giá trị này chỉ là chốt phía DeskLabs.
 */
export const ONDO_SIGN_MAX_SKEW_MS = 60_000;

export function isFreshOndoTimestamp(timestamp: string, nowMs: number): boolean {
  return Math.abs(Number(timestamp) - nowMs) <= ONDO_SIGN_MAX_SKEW_MS;
}

/** hex(HMAC_SHA256(secret, payload)). `secret` là byte UTF-8 của secret đã dán. */
export function ondoHmacHex(secret: Buffer, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

export function signOndoRest(secret: Buffer, input: OndoRestSignInput): string {
  return ondoHmacHex(secret, ondoRestSignPayload(input));
}

export function signOndoWsLogin(secret: Buffer, input: OndoWsLoginSignInput): string {
  return ondoHmacHex(secret, ondoWsLoginPayload(input));
}

function isJsonContainer(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
}
