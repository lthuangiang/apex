import {
  ONDO_BATCH_MAX,
  ONDO_CLIENT_ORDER_ID_PATTERN,
  type OndoFill,
  type OndoOrder,
  type OndoPlaceOrder,
  type OndoRestClient,
  type OndoWriteOutcome,
} from "@drift/ondo";
import { AppError, ErrorCode, Venue, dec } from "@drift/shared";
import type { OrderIntent } from "@drift/strategies";

import type {
  AmendResult,
  CancelMarketResult,
  CancelResult,
  LeverageResult,
  LeverageSetting,
  LookupResult,
  ModifyStopResult,
  NotSentCode,
  OndoAccountRef,
  OndoGatewayApi,
  OrderTrade,
  SubmitResult,
} from "./gateway";
import { NotSentError } from "./http-gateway";

// Cổng Ondo Perps của engine (DEC-421, #675). Mọi lời gọi đi qua `@drift/ondo` (REST có rate limit, ký qua signer bằng
// `httpOndoSigner`, fencing theo lease của shard). Không bao giờ retry ghi (quy tắc 1.7): kết quả `unknown` của client
// thành `unknown` của engine và được đối soát theo `client:<clOrdID>` trước khi gửi gì thêm.
//
// - `clientOrderId` = clOrdID tất định của engine (`clOrdId` ở `@drift/strategies`: chữ thường, số, `-`, tối đa 36 ký tự),
//   vốn hợp lệ với pattern của Ondo. Giữ nguyên để fill / lệnh từ WS map ngược về clOrdID không cần bảng phụ; clOrdID
//   không hợp lệ thì từ chối tại DeskLabs, không gửi.
// - Không bao giờ gửi `builderCode` (DEC-421 mục 5). Không có code path rút / chuyển tiền / tạo key (quy tắc 1).
// - Chỉ nhận account Ondo: account SoDEX (định tuyến nhầm) bị từ chối lúc chạy, không ký, không gửi.

/** Account không phải Ondo bị từ chối (định tuyến nhầm), như `VenueRefusedError` của HttpGateway. */
export class OndoVenueRefusedError extends Error {
  constructor(readonly venue: string) {
    super(`OndoGateway refuses venue ${venue}`);
  }
}

/** Mã DeskLabs tự từ chối, không gửi gì tới Ondo. */
export const OndoLocalReject = {
  /** clOrdID không hợp lệ với pattern `clientOrderId` của Ondo. */
  clientOrderIdInvalid: "CLIENT_ORDER_ID_INVALID",
  /** Ondo Perps không có isolated margin trong API đang dùng. */
  marginModeUnsupported: "MARGIN_MODE_UNSUPPORTED",
  /** Request sai dạng theo schema của `@drift/ondo` (market, giá, khối lượng…). */
  invalidRequest: "INVALID_REQUEST",
  /** Hết hạn mức REST (bucket của DeskLabs hoặc Ondo vừa trả 429): chưa gửi. */
  rateLimited: "RATE_LIMITED",
} as const;

/** Mã lỗi Ondo dùng để phân nhánh (rest-spec error_code). */
const ORDER_NOT_FOUND = "order_not_found";
/**
 * Huỷ một lệnh đã kết thúc trên Ondo (mã thấy trong log engine 2026-12-09, DEC-432; rest-spec không liệt kê mã lỗi). Không
 * phải "chưa vào sổ": lệnh đã khớp hết / đã huỷ, engine đọc fill ngay thay vì huỷ lại.
 */
export const ONDO_CANCEL_ENDED: Readonly<Record<string, "filled" | "cancelled">> = {
  order_already_fully_filled: "filled",
  order_already_canceled: "cancelled",
};
export const AMEND_VERSION_MISMATCH = "amend_version_mismatch";

export interface OndoGatewayDeps {
  /**
   * REST client của account (một client cho mỗi account, dùng lại giữa các lời gọi để giữ đồng hồ, cache market và rate
   * limit). Signer của client là `httpOndoSigner` với fencing theo lease shard của account (main.ts).
   */
  clientFor(account: OndoAccountRef): OndoRestClient;
  /** Log cảnh báo khi kết quả ghi không rõ (lý do, số lệnh; không bao giờ có giá trị của response hay payload ký). */
  warn?: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * Ondo có thể trả `addedOrders` không kèm `clientOrderId` (ví dụ trong spec BatchAddOrderRes). Khi đó khớp lệnh đã thêm
 * với lệnh đã gửi theo market + chiều + giá + khối lượng; chỉ nhận khi đúng một lệnh gửi (chưa khớp) trùng và đúng một
 * lệnh trả về trùng, mơ hồ thì để `unknown` cho đối soát (quy tắc 1.7, không đoán).
 */
export function matchAddedOrders(
  chunk: readonly OrderIntent[],
  added: readonly {
    orderId: string;
    clientOrderId?: string | undefined;
    market: string;
    side: string;
    price: string;
    size: string;
  }[],
): Map<string, string> {
  const out = new Map<string, string>();
  const same = (o: OrderIntent, x: (typeof added)[number]) =>
    o.market === x.market &&
    o.side === x.side &&
    o.price !== undefined &&
    dec(o.price).eq(dec(x.price)) &&
    dec(o.quantity).eq(dec(x.size));
  for (const x of added) if (x.clientOrderId !== undefined) out.set(x.clientOrderId, x.orderId);
  const loose = added.filter((x) => x.clientOrderId === undefined);
  for (const x of loose) {
    const sent = chunk.filter((o) => !out.has(o.clOrdID) && same(o, x));
    const twins = loose.filter((y) => sent[0] !== undefined && same(sent[0], y));
    const only = sent[0];
    if (sent.length === 1 && twins.length === 1 && only !== undefined)
      out.set(only.clOrdID, x.orderId);
  }
  return out;
}

function refuse(account: { venue: string }): void {
  if (account.venue !== Venue.ondo) throw new OndoVenueRefusedError(account.venue);
}

/** Lỗi ném ra trước khi request rời DeskLabs (signer, hạn mức, input sai). */
type PreSend = { kind: "not_sent"; code: NotSentCode } | { kind: "rejected"; code: string };

function preSend(error: unknown): PreSend {
  if (error instanceof NotSentError) return { kind: "not_sent", code: error.code };
  if (error instanceof AppError) {
    if (error.code === ErrorCode.rateLimited)
      return { kind: "rejected", code: OndoLocalReject.rateLimited };
    if (error.code === ErrorCode.validationFailed)
      return { kind: "rejected", code: OndoLocalReject.invalidRequest };
  }
  // Lỗi khác trước khi gửi (đo đồng hồ server, signer trả sai dạng): request chưa rời DeskLabs.
  return { kind: "not_sent", code: "signer_unavailable" };
}

/** Mã từ chối của Ondo để lưu (`orders.reject_code`); 429 không có mã thì `too_many_requests`. */
function rejectCode(o: Extract<OndoWriteOutcome<unknown>, { outcome: "rejected" }>): string {
  return o.errorCode === "" ? `HTTP_${String(o.status)}` : o.errorCode;
}

/**
 * Trạng thái tra lệnh. Không đọc `size`: lệnh stop (TP / SL) đóng cả vị thế không có `size` (#746), vẫn là lệnh hợp lệ
 * (`untriggered` = còn sống trên sàn, chưa khớp).
 */
function lookupOf(
  o: Pick<OndoOrder, "status" | "filledSize" | "filledCost" | "orderId">,
): Extract<LookupResult, { filledQty: string }> {
  const filled = dec(o.filledSize);
  const status =
    o.status === "fullyfilled"
      ? "filled"
      : o.status === "canceled"
        ? "cancelled"
        : // `open` / `pending` / `untriggered` (stop chưa kích hoạt): còn sống trên sàn.
          filled.gt(0)
          ? "partially_filled"
          : "open";
  return {
    status,
    filledQty: o.filledSize,
    avgPrice: filled.gt(0) ? dec(o.filledCost).div(filled).toString() : null,
    orderId: o.orderId,
  };
}

function tradeOf(f: OndoFill): OrderTrade {
  return {
    tradeId: f.id,
    price: f.price,
    quantity: f.size,
    // Phí gộp Ondo báo cho lần khớp (rebate maker, nếu có, nằm ở `feeRebate`, chưa trừ: xem câu hỏi sandbox của #675).
    fee: f.fee,
    builderFee: null,
    isMaker: f.isMaker,
    at: Date.parse(f.time),
  };
}

/**
 * Lệnh thường → AddOrderReq. GTX = post-only (GTC + `postOnly`). Không bao giờ có `builderCode`.
 * Ondo chỉ nhận `reduceOnly` trên lệnh không nằm sổ (`reduce_only_invalid_tif`): lệnh limit GTC và GTX (post-only, DEC-430)
 * luôn gửi `reduceOnly: false` (#750: phần ra của Hedge là limit GTC reduce-only, Ondo từ chối mọi lần thử). Chiến lược đã
 * đặt khối lượng lệnh đóng không quá vị thế; lệnh market / IOC vẫn giữ `reduceOnly`.
 */
export function toOndoOrder(o: OrderIntent): OndoPlaceOrder {
  if (o.type === "market")
    return {
      market: o.market,
      side: o.side,
      type: "market",
      size: o.quantity,
      reduceOnly: o.reduceOnly,
      clientOrderId: o.clOrdID,
    };
  return {
    market: o.market,
    side: o.side,
    type: "limit",
    ...(o.price === undefined ? {} : { price: o.price }),
    size: o.quantity,
    timeInForce: o.timeInForce === "IOC" ? "IOC" : "GTC",
    ...(o.timeInForce === "GTX" ? { postOnly: true } : {}),
    reduceOnly: o.timeInForce === "IOC" ? o.reduceOnly : false,
    clientOrderId: o.clOrdID,
  };
}

export class OndoGateway implements OndoGatewayApi {
  constructor(private readonly deps: OndoGatewayDeps) {}

  async submit(account: OndoAccountRef, list: readonly OrderIntent[]): Promise<SubmitResult[]> {
    refuse(account);
    const client = this.deps.clientFor(account);
    const out: SubmitResult[] = [];
    const plain: OrderIntent[] = [];
    for (const o of list) {
      if (!ONDO_CLIENT_ORDER_ID_PATTERN.test(o.clOrdID)) {
        out.push({
          clOrdID: o.clOrdID,
          outcome: "rejected",
          code: OndoLocalReject.clientOrderIdInvalid,
          message: null,
        });
        continue;
      }
      if (o.stop !== undefined) out.push(await this.#submitStop(client, o));
      else plain.push(o);
    }
    for (let i = 0; i < plain.length; i += ONDO_BATCH_MAX) {
      const chunk = plain.slice(i, i + ONDO_BATCH_MAX);
      const [only] = chunk;
      out.push(
        ...(chunk.length === 1 && only !== undefined
          ? [await this.#placeOne(client, only)]
          : await this.#placeBatch(client, chunk)),
      );
    }
    return out;
  }

  async #placeOne(client: OndoRestClient, o: OrderIntent): Promise<SubmitResult> {
    let res;
    try {
      res = await client.placeOrder(toOndoOrder(o));
    } catch (error) {
      const p = preSend(error);
      return p.kind === "not_sent"
        ? { clOrdID: o.clOrdID, outcome: "not_sent", code: p.code }
        : { clOrdID: o.clOrdID, outcome: "rejected", code: p.code, message: null };
    }
    if (res.outcome === "ok")
      return { clOrdID: o.clOrdID, outcome: "ok", orderId: res.result.orderId };
    if (res.outcome === "rejected")
      return { clOrdID: o.clOrdID, outcome: "rejected", code: rejectCode(res), message: null };
    this.deps.warn?.(
      {
        clOrdID: o.clOrdID,
        reason: res.reason,
        status: res.status ?? null,
        issues: res.issues ?? null,
      },
      "ondo place result unknown",
    );
    return { clOrdID: o.clOrdID, outcome: "unknown" };
  }

  /** Batch tối đa 20 lệnh, mỗi lệnh có `clientOrderId`; kết quả khớp theo `clientOrderId`, thiếu thì `unknown`. */
  async #placeBatch(
    client: OndoRestClient,
    chunk: readonly OrderIntent[],
  ): Promise<SubmitResult[]> {
    let res;
    try {
      res = await client.batchPlaceOrders(chunk.map(toOndoOrder));
    } catch (error) {
      const p = preSend(error);
      return chunk.map((o): SubmitResult =>
        p.kind === "not_sent"
          ? { clOrdID: o.clOrdID, outcome: "not_sent", code: p.code }
          : { clOrdID: o.clOrdID, outcome: "rejected", code: p.code, message: null },
      );
    }
    if (res.outcome === "unknown") {
      this.deps.warn?.(
        {
          reason: res.reason,
          status: res.status ?? null,
          orders: chunk.length,
          issues: res.issues ?? null,
        },
        "ondo batch place result unknown",
      );
      return chunk.map((o): SubmitResult => ({ clOrdID: o.clOrdID, outcome: "unknown" }));
    }
    if (res.outcome === "rejected") {
      const code = rejectCode(res);
      return chunk.map((o): SubmitResult => ({
        clOrdID: o.clOrdID,
        outcome: "rejected",
        code,
        message: null,
      }));
    }
    const added = matchAddedOrders(chunk, res.result.addedOrders ?? []);
    const failed = new Map(
      (res.result.failedOrders ?? []).flatMap((x) => {
        const id = x.order?.clientOrderId;
        return id == null ? [] : [[id, x.errorCode ?? x.error ?? ""] as const];
      }),
    );
    return chunk.map((o): SubmitResult => {
      const orderId = added.get(o.clOrdID);
      if (orderId !== undefined) return { clOrdID: o.clOrdID, outcome: "ok", orderId };
      const code = failed.get(o.clOrdID);
      if (code !== undefined)
        return {
          clOrdID: o.clOrdID,
          outcome: "rejected",
          code: code === "" ? "REJECTED" : code,
          message: null,
        };
      // Ondo không nói gì về lệnh này: không đoán, đối soát theo `client:<id>`.
      this.deps.warn?.(
        {
          clOrdID: o.clOrdID,
          added: res.result.addedOrders?.length ?? 0,
          addedWithClientId: (res.result.addedOrders ?? []).filter(
            (x) => x.clientOrderId !== undefined,
          ).length,
          failed: res.result.failedOrders?.length ?? 0,
        },
        "ondo batch place: order not in the result",
      );
      return { clOrdID: o.clOrdID, outcome: "unknown" };
    });
  }

  /**
   * Stop loss gốc (DEC-118) → Set Stop Order: lệnh bán đóng vị thế long, lệnh mua đóng vị thế short. `stop.kind: "tp"`
   * (Hedge trên Ondo, #715) → Set Stop Order `takeProfit`, cùng cách gửi.
   */
  async #submitStop(client: OndoRestClient, o: OrderIntent): Promise<SubmitResult> {
    const stop = o.stop;
    if (stop === undefined) return { clOrdID: o.clOrdID, outcome: "unknown" };
    let res;
    try {
      res = await client.setStopOrder({
        market: o.market,
        positionDirection: o.side === "sell" ? "long" : "short",
        type: stop.kind === "tp" ? "takeProfit" : "stopLoss",
        triggerPrice: stop.price,
        clientOrderId: o.clOrdID,
      });
    } catch (error) {
      const p = preSend(error);
      return p.kind === "not_sent"
        ? { clOrdID: o.clOrdID, outcome: "not_sent", code: p.code }
        : { clOrdID: o.clOrdID, outcome: "rejected", code: p.code, message: null };
    }
    if (res.outcome === "rejected")
      return { clOrdID: o.clOrdID, outcome: "rejected", code: rejectCode(res), message: null };
    // Ondo nhận mà không trả order ID: không đoán, đối soát theo `client:<id>`.
    if (res.outcome === "unknown" || res.result.orderId === undefined)
      return { clOrdID: o.clOrdID, outcome: "unknown" };
    return { clOrdID: o.clOrdID, outcome: "ok", orderId: res.result.orderId };
  }

  async cancel(
    account: OndoAccountRef,
    list: readonly { clOrdID: string; market: string; engine: "spot" | "perps" }[],
  ): Promise<CancelResult[]> {
    refuse(account);
    const client = this.deps.clientFor(account);
    const out: CancelResult[] = [];
    for (const o of list) {
      let res;
      try {
        res = await client.cancelOrder({ clientOrderId: o.clOrdID });
      } catch (error) {
        // Như HttpGateway: chưa rời DeskLabs vì signer thì ném NotSentError, caller không đặt lệnh mới.
        if (error instanceof NotSentError) throw error;
        const p = preSend(error);
        if (p.kind === "not_sent") throw new NotSentError(p.code);
        // Hết hạn mức / input sai: cả request chưa được xử lý, không nói gì về lệnh.
        out.push({ clOrdID: o.clOrdID, outcome: "rejected", code: p.code, scope: "request" });
        continue;
      }
      if (res.outcome === "ok") out.push({ clOrdID: o.clOrdID, outcome: "ok" });
      else if (res.outcome === "unknown")
        out.push({
          clOrdID: o.clOrdID,
          outcome: "unknown",
          detail: res.issues === undefined ? res.reason : `${res.reason} ${res.issues.join(",")}`,
        });
      else if (res.errorCode === ORDER_NOT_FOUND)
        out.push({ clOrdID: o.clOrdID, outcome: "not_found" });
      else if (ONDO_CANCEL_ENDED[res.errorCode] !== undefined)
        out.push({
          clOrdID: o.clOrdID,
          outcome: "ended",
          final: ONDO_CANCEL_ENDED[res.errorCode] ?? "cancelled",
          code: res.errorCode,
        });
      else if (res.status === 429 || res.status === 401 || res.status === 403)
        out.push({
          clOrdID: o.clOrdID,
          outcome: "rejected",
          code: rejectCode(res),
          scope: "request",
        });
      else out.push({ clOrdID: o.clOrdID, outcome: "rejected", code: rejectCode(res) });
    }
    return out;
  }

  /**
   * Kill switch / Stop: huỷ mọi lệnh của từng market (`cancelAllOrders({market})`). Mỗi market Ondo chỉ một bot team đang
   * chạy (DEC-421), nên huỷ theo market của một bot chỉ chạm lệnh của chính bot đó.
   */
  async cancelMarkets(
    account: OndoAccountRef,
    markets: readonly string[],
  ): Promise<CancelMarketResult[]> {
    refuse(account);
    const client = this.deps.clientFor(account);
    const out: CancelMarketResult[] = [];
    for (const market of new Set(markets)) {
      let res;
      try {
        res = await client.cancelAllOrders({ market });
      } catch (error) {
        const p = preSend(error);
        out.push(
          p.kind === "not_sent"
            ? { market, outcome: "not_sent", code: p.code }
            : { market, outcome: "rejected", code: p.code },
        );
        continue;
      }
      out.push(
        res.outcome === "ok"
          ? { market, outcome: "ok" }
          : res.outcome === "rejected"
            ? { market, outcome: "rejected", code: rejectCode(res) }
            : { market, outcome: "unknown" },
      );
    }
    return out;
  }

  /** Lệnh đang mở của account trên market (đọc hết trang, chỉ đọc). Lỗi đọc ném lên: caller không đoán (DEC-432). */
  async openOrders(
    account: OndoAccountRef,
    market: string,
  ): Promise<{ clOrdID: string | null; market: string }[]> {
    refuse(account);
    const list = await this.deps.clientFor(account).getOpenOrders(market);
    return list.map((o) => ({ clOrdID: o.clientOrderId ?? null, market: o.market }));
  }

  /**
   * Sửa giá / khối lượng lệnh limit kèm `version` (`PATCH /v1/perps/orders/client:<id>`). Lệnh post-only luôn gửi
   * `postOnly: true`. Sai version: đọc lại lệnh và trả cho caller, KHÔNG tự gửi lại (quy tắc 1.7).
   */
  async amend(
    account: OndoAccountRef,
    o: {
      clOrdID: string;
      market: string;
      price?: string;
      quantity?: string;
      version: number;
      postOnly: boolean;
    },
  ): Promise<AmendResult> {
    refuse(account);
    const client = this.deps.clientFor(account);
    let res;
    try {
      res = await client.amendOrder(
        { clientOrderId: o.clOrdID },
        {
          version: o.version,
          ...(o.price === undefined ? {} : { price: o.price }),
          ...(o.quantity === undefined ? {} : { size: o.quantity }),
          ...(o.postOnly ? { postOnly: true } : {}),
        },
      );
    } catch (error) {
      const p = preSend(error);
      return p.kind === "not_sent"
        ? { clOrdID: o.clOrdID, outcome: "not_sent", code: p.code }
        : { clOrdID: o.clOrdID, outcome: "rejected", code: p.code, message: null };
    }
    if (res.outcome === "ok")
      return { clOrdID: o.clOrdID, outcome: "ok", version: res.result.version ?? 0 };
    if (res.outcome === "unknown") return { clOrdID: o.clOrdID, outcome: "unknown" };
    if (res.errorCode !== AMEND_VERSION_MISMATCH)
      return { clOrdID: o.clOrdID, outcome: "rejected", code: rejectCode(res), message: null };
    // Lệnh đã đổi từ lần đọc trước (sửa / khớp ở nơi khác): đọc lại để caller quyết định.
    let fresh: Awaited<ReturnType<typeof client.getOrder>>;
    try {
      fresh = await client.getOrder({ clientOrderId: o.clOrdID });
    } catch {
      fresh = null;
    }
    return {
      clOrdID: o.clOrdID,
      outcome: "version_mismatch",
      order: fresh === null ? null : { ...lookupOf(fresh), version: fresh.version ?? 0 },
    };
  }

  /** Dời giá kích hoạt của stop loss gốc: đọc `version` hiện tại rồi Amend Stop Order. */
  async modifyStop(
    account: OndoAccountRef,
    o: { clOrdID: string; market: string; stopPrice: string },
  ): Promise<ModifyStopResult> {
    refuse(account);
    const client = this.deps.clientFor(account);
    let res;
    try {
      const cur = await client.getOrder({ clientOrderId: o.clOrdID });
      if (cur === null) return { outcome: "rejected", code: ORDER_NOT_FOUND };
      res = await client.amendStopOrder(
        { clientOrderId: o.clOrdID },
        { triggerPrice: o.stopPrice, version: cur.version ?? 0 },
      );
    } catch (error) {
      const p = preSend(error);
      // Đọc version lỗi (Ondo / mạng): chưa gửi sửa → coi như chưa gửi, lần sau thử lại.
      return p.kind === "not_sent"
        ? { outcome: "not_sent", code: p.code }
        : { outcome: "rejected", code: p.code };
    }
    if (res.outcome === "ok") return { outcome: "ok" };
    if (res.outcome === "unknown") return { outcome: "unknown" };
    // Sai version: stop vừa bị sửa / kích hoạt ở nơi khác; báo từ chối, lần sau đọc version mới (không tự gửi lại).
    return { outcome: "rejected", code: rejectCode(res) };
  }

  async lookup(
    account: OndoAccountRef,
    o: { clOrdID: string; market: string; engine: "spot" | "perps" },
  ): Promise<LookupResult> {
    refuse(account);
    const found = await this.deps.clientFor(account).getOrder({ clientOrderId: o.clOrdID });
    return found === null ? { status: "not_found" } : lookupOf(found);
  }

  async tradesOf(
    account: OndoAccountRef,
    o: { clOrdID: string; market: string; engine: "spot" | "perps" },
  ): Promise<OrderTrade[]> {
    return (await this.recentTrades(account, { market: o.market, engine: o.engine }))
      .filter((t) => t.clOrdID === o.clOrdID)
      .map((t): OrderTrade => ({
        tradeId: t.tradeId,
        price: t.price,
        quantity: t.quantity,
        fee: t.fee,
        builderFee: t.builderFee,
        isMaker: t.isMaker,
        at: t.at,
      }));
  }

  /** Fill gần đây của account trên market (một trang, tối đa 500). Fill không có `clientOrderId` không map được về bot. */
  async recentTrades(
    account: OndoAccountRef,
    q: { market: string; engine: "spot" | "perps" },
  ): Promise<(OrderTrade & { clOrdID: string })[]> {
    refuse(account);
    const page = await this.deps.clientFor(account).getFills({ market: q.market, limit: 500 });
    return page.items.flatMap((f) =>
      f.clientOrderId === undefined ? [] : [{ ...tradeOf(f), clOrdID: f.clientOrderId }],
    );
  }

  async readPositions(
    account: OndoAccountRef,
  ): Promise<Map<string, { size: string; entryPrice: string }>> {
    refuse(account);
    const out = new Map<string, { size: string; entryPrice: string }>();
    for (const p of await this.deps.clientFor(account).getPositions()) {
      const qty = dec(p.netQuantity).abs();
      if (qty.isZero() || p.direction === "neutral") continue;
      out.set(p.market, {
        size: (p.direction === "short" ? qty.neg() : qty).toString(),
        entryPrice: p.averageEntryPrice,
      });
    }
    return out;
  }

  async readAvailableMargin(account: OndoAccountRef): Promise<string> {
    refuse(account);
    return (await this.deps.clientFor(account).getBalance()).availableMargin;
  }

  async setLeverage(
    account: OndoAccountRef,
    input: { market: string; leverage: number; marginMode: "cross" | "isolated" },
  ): Promise<LeverageResult> {
    refuse(account);
    if (input.marginMode !== "cross")
      return { outcome: "rejected", code: OndoLocalReject.marginModeUnsupported };
    let res;
    try {
      res = await this.deps
        .clientFor(account)
        .setLeverage({ market: input.market, leverage: String(input.leverage) });
    } catch (error) {
      const p = preSend(error);
      return p.kind === "not_sent"
        ? { outcome: "not_sent", code: p.code }
        : { outcome: "rejected", code: p.code };
    }
    if (res.outcome === "ok") return { outcome: "ok" };
    if (res.outcome === "rejected") return { outcome: "rejected", code: rejectCode(res) };
    return { outcome: "unknown" };
  }

  async readLeverage(
    account: OndoAccountRef,
    market: string,
  ): Promise<{ setting: LeverageSetting | null; position: LeverageSetting | null }> {
    refuse(account);
    const client = this.deps.clientFor(account);
    const [levs, positions] = await Promise.all([
      client.getLeverage(market),
      client.getPositions(),
    ]);
    const s = levs.find((x) => x.market === market);
    const p = positions.find((x) => x.market === market && !dec(x.netQuantity).isZero());
    return {
      setting: s === undefined ? null : { leverage: Number(s.leverage), marginMode: "cross" },
      position: p === undefined ? null : { leverage: Number(p.leverage), marginMode: "cross" },
    };
  }

  /** Không có builder code Ondo ở giai đoạn này (DEC-421 mục 5): quy tắc 4–5 chỉ áp cho SoDEX. */
  builderApproved(account: OndoAccountRef): Promise<boolean> {
    try {
      refuse(account);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return Promise.resolve(true);
  }
}
