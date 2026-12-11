/** Câu mặc định của zod ("Expected a decimal string", "Invalid input: …"): không phải câu chữ cho người dùng. */
const RAW_ZOD =
  /^(Invalid input|Invalid string|Invalid option|Expected |Required$|Too (small|big))/;

/** Câu mặc định của zod (không phải câu của spec chiến lược). */
export function isRawZodMessage(msg: string): boolean {
  return RAW_ZOD.test(msg);
}

/** Đổi câu mặc định của zod thành `fallback`, giữ câu của spec chiến lược; bỏ câu trùng (C6). */
export function friendlyFieldErrors(
  fe: Record<string, string[]>,
  fallback: string,
): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(fe).map(([k, msgs]) => [
      k,
      [...new Set(msgs.map((msg) => (isRawZodMessage(msg) ? fallback : msg)))],
    ]),
  );
}
