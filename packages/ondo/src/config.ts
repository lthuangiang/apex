// Địa chỉ Ondo Perps (Spot API guide mục 1 và Builder Integration Guide "Sandbox vs Production", tra 2026-12-08).
// Base URL là cấu hình của người gọi; test và ví dụ luôn dùng sandbox (DEC-421: sandbox trước, mainnet sau).

export const ONDO_PROD = {
  restUrl: "https://api.ondoperps.xyz",
  wsUrl: "wss://api.ondoperps.xyz/ws",
} as const;

export const ONDO_SANDBOX = {
  restUrl: "https://api.ondoperps-sandbox.xyz",
  wsUrl: "wss://api.ondoperps-sandbox.xyz/ws",
} as const;

/** Timeout mặc định cho mọi lời gọi ra ngoài (CODING_STANDARDS C5). */
export const ONDO_DEFAULT_TIMEOUT_MS = 5_000;

/** Market Perps dạng `NVDA-USD.P` (rest-spec: "Market identifier (e.g. AAPL-USD.P)"). */
export const ONDO_PERPS_MARKET_PATTERN = /^[A-Z0-9]+-[A-Z0-9]+\.P$/;

/** `clientOrderId`: chữ, số, `_`, `-`, tối đa 64 ký tự (rest-spec AddOrderReq.clientOrderId). */
export const ONDO_CLIENT_ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Tối đa 20 lệnh mỗi batch đặt (rest-spec BatchAddOrderReq.orders.maxItems). Batch huỷ dùng cùng trần (xem PR #673). */
export const ONDO_BATCH_MAX = 20;
