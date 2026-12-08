import type { BucketSpec } from "@drift/sodex";

// Hạn mức Ondo Perps. Nguồn:
// - WS: ws-spec.json `info.description`: "rate limit of 25 requests/second (burst 50)". Ping cũng tính.
// - REST: Spot API guide mục 10 "Rate limits" (tra 2026-12-08; trang rate-limits.md trả 404). Bảng đó ghi các mức
//   "standard defaults", là trần chứ không phải mức nên gọi, có thể khác theo account / môi trường. Hạn mức theo account
//   cho thao tác lệnh (30/s, burst 60 cho mỗi loại thêm / huỷ, dùng chung Spot và Perps, mọi API key của account)
//   tính riêng. Batch N lệnh tốn N thao tác; amend tốn 1 thao tác thêm lệnh; cancel-all không tính vào ngân sách huỷ.
//
// REST bắt đầu bảo thủ (issue #673): dùng MỘT NỬA mức tài liệu cả tốc độ lẫn burst. Hạn mức đo thật ghi lại sau.

/** WS: 25 request/s, burst 50 (ws-spec.json). */
export const ONDO_WS_BUCKET: BucketSpec = { capacity: 50, refill: 25, intervalMs: 1_000 };

/** Mức tài liệu (request/s, burst). Chỉ để tham chiếu; bucket dùng `ONDO_REST_BUCKETS` (đã giảm một nửa). */
export const ONDO_REST_DOCUMENTED = {
  placeOrder: { perSecond: 30, burst: 60 },
  cancelOrder: { perSecond: 30, burst: 60 },
  amendOrder: { perSecond: 30, burst: 60 },
  batchPlace: { perSecond: 30, burst: 60 },
  batchCancel: { perSecond: 10, burst: 20 },
  /** Chỉ có mức cho Spot ("Cancel all Spot orders"); Perps cancel-all không ghi, dùng mức Spot cho chắc. */
  cancelAll: { perSecond: 2, burst: 5 },
  listOrders: { perSecond: 10, burst: 60 },
  /** Tài liệu ghi burst 15 thấp hơn tốc độ 30/s; giữ đúng số. */
  listFills: { perSecond: 30, burst: 15 },
  other: { perSecond: 10, burst: 60 },
  /** Ngân sách theo account: thêm lệnh (đặt, batch, amend). */
  orderAdd: { perSecond: 30, burst: 60 },
  /** Ngân sách theo account: huỷ lệnh (không gồm cancel-all). */
  orderCancel: { perSecond: 30, burst: 60 },
} as const;

export type OndoRestBucket = keyof typeof ONDO_REST_DOCUMENTED;

/** Hệ số bảo thủ áp lên mức tài liệu. */
export const ONDO_REST_SAFETY_FACTOR = 0.5;

function halved(doc: { perSecond: number; burst: number }): BucketSpec {
  return {
    capacity: Math.max(1, Math.floor(doc.burst * ONDO_REST_SAFETY_FACTOR)),
    refill: Math.max(1, Math.floor(doc.perSecond * ONDO_REST_SAFETY_FACTOR)),
    intervalMs: 1_000,
  };
}

export const ONDO_REST_BUCKETS: Readonly<Record<OndoRestBucket, BucketSpec>> = {
  placeOrder: halved(ONDO_REST_DOCUMENTED.placeOrder),
  cancelOrder: halved(ONDO_REST_DOCUMENTED.cancelOrder),
  amendOrder: halved(ONDO_REST_DOCUMENTED.amendOrder),
  batchPlace: halved(ONDO_REST_DOCUMENTED.batchPlace),
  batchCancel: halved(ONDO_REST_DOCUMENTED.batchCancel),
  cancelAll: halved(ONDO_REST_DOCUMENTED.cancelAll),
  listOrders: halved(ONDO_REST_DOCUMENTED.listOrders),
  listFills: halved(ONDO_REST_DOCUMENTED.listFills),
  other: halved(ONDO_REST_DOCUMENTED.other),
  orderAdd: halved(ONDO_REST_DOCUMENTED.orderAdd),
  orderCancel: halved(ONDO_REST_DOCUMENTED.orderCancel),
};

/** Một lần lấy token: bucket nào, bao nhiêu. */
export interface OndoRestCost {
  bucket: OndoRestBucket;
  cost: number;
}

/** Lùi khi gặp 429 mà không có `Retry-After`: 1 s, gấp đôi mỗi lần 429 liên tiếp, tối đa 30 s. */
export const ONDO_429_BASE_MS = 1_000;
export const ONDO_429_MAX_MS = 30_000;

export function backoffAfter429(consecutive: number): number {
  return Math.min(ONDO_429_BASE_MS * 2 ** Math.max(0, consecutive - 1), ONDO_429_MAX_MS);
}

/**
 * `Retry-After` (RFC 9110): số giây hoặc HTTP-date. Trả ms (≥ 0), `null` nếu không có / không đọc được.
 * Spot API guide mục 10: "Respect `Retry-After` if present".
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}
