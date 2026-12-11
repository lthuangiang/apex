import { AppError, ErrorCode, Venue } from "@drift/shared";
import type { OrderIntent } from "@drift/strategies";

import type {
  CancelResult,
  Fence,
  Gateway,
  LeverageResult,
  LookupResult,
  ModifyStopResult,
  OndoAccountRef,
  OndoGatewayApi,
  OrderTrade,
  ReadOptions,
  SodexAccountRef,
  SubmitResult,
  VenueAccountRef,
} from "./gateway";
import { NotSentError } from "./http-gateway";

// Cổng của bot Hedge `two_exchanges` (DEC-439, H6c #728): một runner, hai sàn. Leg SoDEX đi HttpGateway với account SoDEX,
// leg Ondo đi OndoGateway với account Ondo đã ghim. Định tuyến theo MARKET bằng bảng market → sàn lấy từ config (không đoán
// theo hậu tố `.P`), và bỏ qua tham số `account` của engine: mỗi lời gọi tới sàn luôn mang account của chính leg đó. Lệnh
// của cả hai leg trong một lô gửi song song, kết quả trả lại đúng thứ tự đầu vào (theo clOrdID).
//
// Sức khoẻ từng sàn (DEC-439 Q4): mỗi lời gọi báo `ok` (sàn trả lời) hoặc `fail` (lỗi sàn, timeout, lỗi mạng). Không báo gì
// (trung tính) khi request chưa rời DeskLabs (`NotSentError`, `not_sent`) hoặc bị hạn mức REST chặn (`RATE_LIMITED`: bucket
// Redis của DeskLabs, hoặc lùi sau 429), và khi kết quả ghi là `unknown` (HttpGateway trả `unknown` cả cho lần bucket
// của DeskLabs chặn lệnh, nên không phân biệt được với timeout; lần tra lại lệnh `unknown` sau đó mới tính).

export type MultiVenue = typeof Venue.sodex | typeof Venue.ondo;

export interface MultiVenueLegs {
  sodex: { gateway: Gateway<VenueAccountRef>; account: SodexAccountRef };
  ondo: { gateway: OndoGatewayApi; account: OndoAccountRef };
}

export type VenueHealthNote = (venue: MultiVenue, outcome: "ok" | "fail") => void;

/** Mã DeskLabs tự chặn vì hạn mức REST (OndoGateway trả `rejected` với mã này): không phải câu trả lời của sàn. */
const RATE_LIMITED = "RATE_LIMITED";

function isRateLimited(error: unknown): boolean {
  return error instanceof AppError && error.code === ErrorCode.rateLimited;
}

/**
 * Câu trả lời của sàn không khớp schema của DeskLabs (`schemaMismatch` của client SoDEX / Ondo): sàn đã trả lời, lỗi là
 * của DeskLabs (DEC-440, #746). Không bao giờ tính là sàn chết.
 */
export function isSchemaMismatch(error: unknown): boolean {
  return error instanceof AppError && error.details.schemaMismatch === true;
}

/**
 * Lỗi ném ra: chưa rời DeskLabs / hạn mức → trung tính; sàn trả lời nhưng DeskLabs đọc sai schema → sàn có trả lời
 * (`ok`); còn lại (timeout, 5xx, mất kết nối) → sàn không trả lời.
 */
function thrownOutcome(error: unknown): "ok" | "fail" | null {
  if (error instanceof NotSentError || isRateLimited(error)) return null;
  return isSchemaMismatch(error) ? "ok" : "fail";
}

/** Kết quả ghi theo từng lệnh: có ít nhất một câu trả lời thật của sàn → `ok`; không thì trung tính. */
function itemsOutcome(items: readonly { outcome: string; code?: string }[]): "ok" | null {
  return items.some(
    (x) =>
      x.outcome === "ok" ||
      x.outcome === "not_found" ||
      x.outcome === "ended" ||
      x.outcome === "version_mismatch" ||
      (x.outcome === "rejected" && x.code !== RATE_LIMITED),
  )
    ? "ok"
    : null;
}

/** Tiền tố `code` của kết quả huỷ khi phần của một sàn không rời DeskLabs (`NotSentError`), xem `cancelNotSentOf`. */
const NOT_SENT_PREFIX = "not_sent:";

/**
 * Lỗi `NotSentError` của một sàn trong lô huỷ một phần thành công (bot `multi`): engine ném lại / ghi key hỏng như khi cổng
 * một sàn ném. null khi không có.
 */
export function cancelNotSentOf(results: readonly CancelResult[]): NotSentError | null {
  for (const x of results)
    if (x.outcome === "rejected" && x.scope === "request" && x.code.startsWith(NOT_SENT_PREFIX))
      return new NotSentError(x.code.slice(NOT_SENT_PREFIX.length) as NotSentError["code"]);
  return null;
}

export class MultiVenueGateway implements Gateway<VenueAccountRef> {
  readonly #legs: () => MultiVenueLegs;
  readonly #venues: ReadonlyMap<string, MultiVenue>;
  readonly #note: VenueHealthNote;

  /**
   * `legs`: hàm (không phải giá trị) để key mới (Renew key) có hiệu lực ngay. `venues`: market → sàn, đủ mọi market của
   * bot. `note`: nhận tín hiệu sức khoẻ của từng sàn.
   */
  constructor(
    legs: () => MultiVenueLegs,
    venues: ReadonlyMap<string, MultiVenue>,
    note: VenueHealthNote = () => undefined,
  ) {
    this.#legs = legs;
    this.#venues = venues;
    this.#note = note;
  }

  /** Sàn của market; market lạ (không có trong config) là lỗi lập trình, không bao giờ đoán sàn. */
  venueOf(market: string): MultiVenue {
    const v = this.#venues.get(market);
    if (v === undefined) throw new Error(`market ${market} has no venue on this multi-venue bot`);
    return v;
  }

  /** Chạy một lời gọi tới sàn, báo sức khoẻ theo kết quả (`judge`) hoặc lỗi ném ra. */
  async #call<T>(
    venue: MultiVenue,
    run: () => Promise<T>,
    judge: (v: T) => "ok" | null = () => "ok",
  ): Promise<T> {
    let value: T;
    try {
      value = await run();
    } catch (error) {
      const o = thrownOutcome(error);
      if (o !== null) this.#note(venue, o);
      throw error;
    }
    const o = judge(value);
    if (o !== null) this.#note(venue, o);
    return value;
  }

  /** Tách danh sách theo sàn, giữ thứ tự trong từng nhóm. */
  #split<T extends { market: string }>(list: readonly T[]): Map<MultiVenue, T[]> {
    const out = new Map<MultiVenue, T[]>();
    for (const x of list) {
      const v = this.venueOf(x.market);
      const g = out.get(v);
      if (g === undefined) out.set(v, [x]);
      else g.push(x);
    }
    return out;
  }

  async submit(
    _account: VenueAccountRef,
    orders: readonly OrderIntent[],
    fence: Fence,
    builderFeeRate?: number,
  ): Promise<SubmitResult[]> {
    const legs = this.#legs();
    const groups = [...this.#split(orders)];
    const settled = await Promise.allSettled(
      groups.map(([venue, list]) =>
        this.#call(
          venue,
          () =>
            venue === Venue.ondo
              ? legs.ondo.gateway.submit(legs.ondo.account, list, fence)
              : legs.sodex.gateway.submit(legs.sodex.account, list, fence, builderFeeRate),
          itemsOutcome,
        ),
      ),
    );
    const byId = new Map<string, SubmitResult>();
    settled.forEach((res, i) => {
      const list = groups[i]?.[1] ?? [];
      if (res.status === "fulfilled") {
        for (const x of res.value) byId.set(x.clOrdID, x);
        return;
      }
      // Cổng ném lỗi giữa chừng: chưa rời DeskLabs thì `not_sent`, còn lại không rõ (quy tắc 1.7, đối soát sau). Không ném
      // lên, để kết quả của sàn kia vẫn được ghi.
      const e: unknown = res.reason;
      for (const o of list)
        byId.set(
          o.clOrdID,
          e instanceof NotSentError
            ? { clOrdID: o.clOrdID, outcome: "not_sent", code: e.code }
            : { clOrdID: o.clOrdID, outcome: "unknown" },
        );
    });
    return orders.map(
      (o): SubmitResult => byId.get(o.clOrdID) ?? { clOrdID: o.clOrdID, outcome: "unknown" },
    );
  }

  async cancel(
    _account: VenueAccountRef,
    orders: readonly { clOrdID: string; market: string; engine: "spot" | "perps" }[],
    fence: Fence,
  ): Promise<CancelResult[]> {
    const legs = this.#legs();
    const groups = [...this.#split(orders)];
    const settled = await Promise.allSettled(
      groups.map(([venue, list]) =>
        this.#call(
          venue,
          () =>
            venue === Venue.ondo
              ? legs.ondo.gateway.cancel(legs.ondo.account, list, fence)
              : legs.sodex.gateway.cancel(legs.sodex.account, list, fence),
          itemsOutcome,
        ),
      ),
    );
    // Mọi sàn đều lỗi: ném lên như cổng một sàn (engine xử lý key hỏng, thử lại). Chỉ một sàn lỗi (review #738 S2): trả
    // kết quả của sàn còn sống, phần của sàn lỗi ghi `rejected` + `scope: "request"` (lệnh chưa được xử lý, vẫn `open`; nấc
    // chờ huỷ tăng riêng cho account của sàn đó). `NotSentError` giữ mã trong `code` (`not_sent:<mã>`) để engine vẫn đi đường
    // key hỏng (`cancelNotSentOf`).
    const firstFail = settled.find((x) => x.status === "rejected");
    if (firstFail !== undefined && settled.every((x) => x.status === "rejected"))
      throw firstFail.reason;
    const byId = new Map<string, CancelResult>();
    settled.forEach((res, i) => {
      if (res.status === "fulfilled") {
        for (const x of res.value) byId.set(x.clOrdID, x);
        return;
      }
      const e: unknown = res.reason;
      const code = e instanceof NotSentError ? `${NOT_SENT_PREFIX}${e.code}` : "venue_error";
      for (const o of groups[i]?.[1] ?? [])
        byId.set(o.clOrdID, { clOrdID: o.clOrdID, outcome: "rejected", code, scope: "request" });
    });
    return orders.map(
      (o): CancelResult => byId.get(o.clOrdID) ?? { clOrdID: o.clOrdID, outcome: "unknown" },
    );
  }

  modifyStop(
    _account: VenueAccountRef,
    order: { clOrdID: string; market: string; stopPrice: string },
    fence: Fence,
  ): Promise<ModifyStopResult> {
    const legs = this.#legs();
    const venue = this.venueOf(order.market);
    return this.#call(
      venue,
      () =>
        venue === Venue.ondo
          ? legs.ondo.gateway.modifyStop(legs.ondo.account, order, fence)
          : legs.sodex.gateway.modifyStop(legs.sodex.account, order, fence),
      (r) => itemsOutcome([r]),
    );
  }

  lookup(
    _account: VenueAccountRef,
    order: { clOrdID: string; market: string; engine: "spot" | "perps" },
    opts?: ReadOptions,
  ): Promise<LookupResult> {
    const legs = this.#legs();
    const venue = this.venueOf(order.market);
    return this.#call(venue, () =>
      venue === Venue.ondo
        ? legs.ondo.gateway.lookup(legs.ondo.account, order, opts)
        : legs.sodex.gateway.lookup(legs.sodex.account, order, opts),
    );
  }

  tradesOf(
    _account: VenueAccountRef,
    order: { clOrdID: string; market: string; engine: "spot" | "perps" },
    opts?: ReadOptions,
  ): Promise<OrderTrade[]> {
    const legs = this.#legs();
    const venue = this.venueOf(order.market);
    return this.#call(venue, () =>
      venue === Venue.ondo
        ? legs.ondo.gateway.tradesOf(legs.ondo.account, order, opts)
        : legs.sodex.gateway.tradesOf(legs.sodex.account, order, opts),
    );
  }

  recentTrades(
    _account: VenueAccountRef,
    q: { market: string; engine: "spot" | "perps" },
    opts?: ReadOptions,
  ): Promise<(OrderTrade & { clOrdID: string })[]> {
    const legs = this.#legs();
    const venue = this.venueOf(q.market);
    return this.#call(venue, () =>
      venue === Venue.ondo
        ? legs.ondo.gateway.recentTrades(legs.ondo.account, q, opts)
        : legs.sodex.gateway.recentTrades(legs.sodex.account, q, opts),
    );
  }

  /**
   * Thăm dò một sàn đang có lỗi REST (DEC-442): một lần đọc vị thế của chính account leg đó (không dùng ngân sách đọc gấp,
   * không đụng bot khác). Kết quả chỉ để báo sức khoẻ (`note`); lỗi được nuốt ở caller.
   */
  async probe(venue: MultiVenue): Promise<void> {
    await this.readVenuePositions(venue);
  }

  /** Vị thế của MỘT sàn (account leg đó), báo sức khoẻ như mọi lời gọi. Kẹp lệnh ra Ondo trước khi gửi (DEC-443). */
  readVenuePositions(
    venue: MultiVenue,
  ): Promise<Map<string, { size: string; entryPrice: string }>> {
    const legs = this.#legs();
    return this.#call(venue, () =>
      venue === Venue.ondo
        ? legs.ondo.gateway.readPositions(legs.ondo.account)
        : legs.sodex.gateway.readPositions(legs.sodex.account),
    );
  }

  /**
   * Vị thế của cả hai sàn trong một map (market hai sàn luôn khác nhau). Một sàn đọc lỗi thì ném lỗi: caller (Stop, kiểm
   * tra vị thế) không bao giờ thấy một nửa (DEC-439 mục 3: một sàn đọc lỗi → cả bot giữ `stopping`).
   */
  async readPositions(
    _account: VenueAccountRef,
    opts?: ReadOptions,
  ): Promise<Map<string, { size: string; entryPrice: string }>> {
    const legs = this.#legs();
    const [sodex, ondo] = await Promise.allSettled([
      this.#call(Venue.sodex, () => legs.sodex.gateway.readPositions(legs.sodex.account, opts)),
      this.#call(Venue.ondo, () => legs.ondo.gateway.readPositions(legs.ondo.account, opts)),
    ]);
    if (sodex.status === "rejected") throw sodex.reason;
    if (ondo.status === "rejected") throw ondo.reason;
    const out = new Map<string, { size: string; entryPrice: string }>();
    for (const [m, p] of sodex.value) if (this.#venues.get(m) !== Venue.ondo) out.set(m, p);
    for (const [m, p] of ondo.value) if (this.#venues.get(m) !== Venue.sodex) out.set(m, p);
    return out;
  }

  setLeverage(
    _account: VenueAccountRef,
    input: { market: string; leverage: number; marginMode: "cross" | "isolated" },
    fence: Fence,
  ): Promise<LeverageResult> {
    const legs = this.#legs();
    const venue = this.venueOf(input.market);
    return this.#call(
      venue,
      () =>
        venue === Venue.ondo
          ? legs.ondo.gateway.setLeverage(legs.ondo.account, input, fence)
          : legs.sodex.gateway.setLeverage(legs.sodex.account, input, fence),
      (r) => itemsOutcome([r]),
    );
  }

  readLeverage(
    _account: VenueAccountRef,
    market: string,
  ): ReturnType<Gateway<VenueAccountRef>["readLeverage"]> {
    const legs = this.#legs();
    const venue = this.venueOf(market);
    return this.#call(venue, () =>
      venue === Venue.ondo
        ? legs.ondo.gateway.readLeverage(legs.ondo.account, market)
        : legs.sodex.gateway.readLeverage(legs.sodex.account, market),
    );
  }

  /**
   * Lệnh đang mở của leg trên market đó (Stop, DEC-435 / DEC-432): SoDEX qua `openOrdersOf` của cổng SoDEX (không có thì
   * rỗng, như cổng một sàn), Ondo qua `openOrders` (bỏ lệnh không có `clientOrderId`: không phải lệnh DeskLabs gửi).
   */
  async openOrdersOf(
    _account: VenueAccountRef,
    q: { market: string; engine: "spot" | "perps" },
    opts?: ReadOptions,
  ): Promise<{ clOrdID: string; market: string; engine: "spot" | "perps" }[]> {
    const legs = this.#legs();
    if (this.venueOf(q.market) === Venue.ondo) {
      const list = await this.#call(Venue.ondo, () =>
        legs.ondo.gateway.openOrders(legs.ondo.account, q.market),
      );
      return list.flatMap((o) =>
        o.clOrdID === null ? [] : [{ clOrdID: o.clOrdID, market: o.market, engine: "perps" }],
      );
    }
    const read = legs.sodex.gateway.openOrdersOf?.bind(legs.sodex.gateway);
    if (read === undefined) return [];
    return this.#call(Venue.sodex, () => read(legs.sodex.account, q, opts));
  }

  /** Builder fee chỉ ở leg SoDEX (DEC-439 mục 5). */
  builderApproved(): Promise<boolean> {
    const legs = this.#legs();
    return this.#call(Venue.sodex, () => legs.sodex.gateway.builderApproved(legs.sodex.account));
  }
}
