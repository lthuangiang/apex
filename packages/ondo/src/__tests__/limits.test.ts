import { describe, expect, it } from "vitest";

import {
  backoffAfter429,
  ONDO_REST_BUCKETS,
  ONDO_WS_BUCKET,
  parseRetryAfter,
} from "../rate-limit/limits";

describe("Ondo rate limits", () => {
  it("uses the documented WS limit of 25 req/s with burst 50", () => {
    expect(ONDO_WS_BUCKET).toEqual({ capacity: 50, refill: 25, intervalMs: 1000 });
  });

  it("halves the documented REST limits", () => {
    expect(ONDO_REST_BUCKETS.placeOrder).toEqual({ capacity: 30, refill: 15, intervalMs: 1000 });
    expect(ONDO_REST_BUCKETS.batchCancel).toEqual({ capacity: 10, refill: 5, intervalMs: 1000 });
    expect(ONDO_REST_BUCKETS.cancelAll).toEqual({ capacity: 2, refill: 1, intervalMs: 1000 });
    expect(ONDO_REST_BUCKETS.other).toEqual({ capacity: 30, refill: 5, intervalMs: 1000 });
    // Một batch 20 lệnh vẫn vừa ngân sách thao tác của account.
    expect(ONDO_REST_BUCKETS.orderAdd.capacity).toBeGreaterThanOrEqual(20);
    expect(ONDO_REST_BUCKETS.orderCancel.capacity).toBeGreaterThanOrEqual(20);
  });

  it("reads Retry-After as seconds or as an HTTP date", () => {
    const now = Date.parse("2026-12-08T08:00:00Z");
    expect(parseRetryAfter("3", now)).toBe(3000);
    expect(parseRetryAfter("Tue, 08 Dec 2026 08:00:05 GMT", now)).toBe(5000);
    expect(parseRetryAfter("Tue, 08 Dec 2026 07:59:00 GMT", now)).toBe(0);
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter("soon", now)).toBeNull();
  });

  it("doubles the 429 backoff without Retry-After, capped at 30 s", () => {
    expect(backoffAfter429(1)).toBe(1000);
    expect(backoffAfter429(2)).toBe(2000);
    expect(backoffAfter429(10)).toBe(30_000);
  });
});
