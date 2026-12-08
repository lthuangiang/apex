// Giờ server Ondo cho timestamp ký (api_key_authentication.md): timestamp được trễ tối đa 10 s, sớm tối đa 1 s so với
// giờ server. Giữ độ lệch (offset) so với giờ máy, và cố ý lệch về phía TRỄ một chút: trễ 10 s vẫn hợp lệ, sớm hơn
// 1 s thì bị `timestamp_too_far`.

/** Một lần đo giờ server. */
export interface OndoServerTimeSample {
  serverTimeMs: number;
  /** Giờ máy lúc gửi và lúc nhận response (ms). */
  sentAtMs: number;
  receivedAtMs: number;
  /**
   * `status`: trường `serverTime` (ms) của `GET /status`. `date_header`: header HTTP `Date`, chỉ chính xác tới giây
   * (giờ thật nằm trong [Date, Date + 1 s)).
   */
  source: "status" | "date_header";
}

export interface OndoClockOptions {
  /** Đo giờ server (REST client cung cấp). */
  sample: () => Promise<OndoServerTimeSample>;
  now?: () => number;
  /** Lùi thêm chừng này ms để không bao giờ sớm hơn server (mặc định 500 ms, vẫn rất xa giới hạn trễ 10 s). */
  safetyMarginMs?: number;
  /** Đồng bộ lại sau chừng này ms (mặc định 5 phút). */
  maxAgeMs?: number;
}

export const ONDO_CLOCK_SAFETY_MARGIN_MS = 500;
export const ONDO_CLOCK_MAX_AGE_MS = 5 * 60_000;

export class OndoClock {
  readonly #sample: () => Promise<OndoServerTimeSample>;
  readonly #now: () => number;
  readonly #margin: number;
  readonly #maxAge: number;
  #offsetMs: number | null = null;
  #syncedAt = 0;
  #inflight: Promise<void> | null = null;

  constructor(options: OndoClockOptions) {
    this.#sample = options.sample;
    this.#now = options.now ?? Date.now;
    this.#margin = options.safetyMarginMs ?? ONDO_CLOCK_SAFETY_MARGIN_MS;
    this.#maxAge = options.maxAgeMs ?? ONDO_CLOCK_MAX_AGE_MS;
  }

  /** Độ lệch hiện tại (ms, server − máy, đã trừ biên an toàn); `null` khi chưa đồng bộ. */
  get offsetMs(): number | null {
    return this.#offsetMs;
  }

  /** Đánh dấu cần đồng bộ lại (ví dụ sau `timestamp_too_far`). */
  invalidate(): void {
    this.#offsetMs = null;
  }

  /** Đo lại giờ server. Nhiều lời gọi cùng lúc dùng chung một lần đo. */
  sync(): Promise<void> {
    this.#inflight ??= this.#doSync().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  async #doSync(): Promise<void> {
    const s = await this.#sample();
    // `status`: server đọc giờ ở đâu đó giữa lúc gửi và lúc nhận → lấy điểm giữa.
    // `date_header`: giờ thật ≥ Date → so với lúc NHẬN để chắc chắn lệch về phía trễ.
    const localRef =
      s.source === "status" ? Math.round((s.sentAtMs + s.receivedAtMs) / 2) : s.receivedAtMs;
    this.#offsetMs = s.serverTimeMs - localRef - this.#margin;
    this.#syncedAt = this.#now();
  }

  /** Giờ server ước tính (ms). Đồng bộ trước nếu chưa có hoặc đã cũ. */
  async nowMs(): Promise<number> {
    if (this.#offsetMs === null || this.#now() - this.#syncedAt > this.#maxAge) await this.sync();
    const offset = this.#offsetMs;
    if (offset === null) throw new Error("Ondo clock is not synchronised");
    return this.#now() + offset;
  }

  /** Timestamp cho header `ONDO-TIMESTAMP` / `args.time`: Unix ms, chuỗi thập phân. */
  async timestamp(): Promise<string> {
    return String(Math.floor(await this.nowMs()));
  }
}
