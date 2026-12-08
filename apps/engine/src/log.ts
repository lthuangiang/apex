import { ONDO_REDACT_PATHS } from "@drift/ondo";

// Redact cho logger của engine (CODING_STANDARDS C11): danh sách cố định + Ondo (#674, DEC-421: header `ONDO-SIGN`,
// `args.sign` của WS login, secret). Engine chỉ nhận chữ ký hex từ signer, không bao giờ cầm secret; đây là lớp chặn
// thứ hai nếu một object có các field này lỡ bị log.
export const ENGINE_REDACT_PATHS: readonly string[] = [
  ...new Set<string>([
    "*.privateKey",
    "*.secret",
    "*.signature",
    "*.apiKey",
    "*.seed",
    "*.mnemonic",
    "req.headers.authorization",
    "req.headers.cookie",
    ...ONDO_REDACT_PATHS,
  ]),
];

export const ENGINE_LOG_REDACT = { paths: [...ENGINE_REDACT_PATHS], censor: "[redacted]" };
