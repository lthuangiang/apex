import {
  dec,
  Decimal,
  poolBandOf,
  poolInBand,
  poolPriceBps,
  type DecimalInput,
  type PoolBandId,
  type PoolMakerConfig,
} from "@drift/shared";

import { remainingQty } from "../common/maker";

import { POOL_REFILL_WINDOW_MS, poolMid, type PoolMakerState, type PoolOrder } from "./index";

// Phần đọc thuần của Pool Bot (P2 #758): engine dùng để kiểm margin trước khi gửi và lấy mẫu "trong band"; api dùng để
// dựng `GET /api/v1/bots/:id/pool`. Chỉ số đo được từ state engine và sổ lệnh thật; thiếu dữ liệu thì null, không bịa số.

type Side = "buy" | "sell";
const SIDES: readonly Side[] = ["buy", "sell"];

const liveOpen = (s: PoolMakerState): [string, PoolOrder][] =>
  Object.entries(s.orders).filter(([, o]) => o.status === "live" && o.role === "open");

const notional = (o: PoolOrder): Decimal => dec(o.price).mul(remainingQty(o));

/**
 * Kiểm margin trước khi gửi lệnh mở (P2, DEC-447). Mức cần = max(Σ USD lệnh mở đang nằm phía mua, Σ phía bán) / đòn bẩy,
 * tính trên state SAU bước (gồm cả lệnh sắp gửi `newIds`), vì cùng lúc chỉ một phía làm tăng vị thế. Mức có = `available`
 * (margin khả dụng sàn báo). Ondo có giữ margin cho lệnh treo hay không chưa rõ [confirm]: nếu có, số khả dụng đã trừ phần
 * của lệnh đang nằm và phép kiểm này tính hai lần, tức chặt hơn cần thiết (an toàn). Không vừa thì bỏ lệnh mới ở phía
 * đang lớn hơn, từ lệnh xa giá giữa nhất (bậc cao, thứ tự cao) cho tới khi vừa; lệnh đang nằm không bao giờ bị huỷ ở đây.
 */
export function poolMarginPlan(
  c: Pick<PoolMakerConfig, "leverage">,
  s: PoolMakerState,
  newIds: readonly string[],
  available: DecimalInput,
): { drop: string[]; requiredUsd: Decimal; restingUsd: Record<Side, Decimal> } {
  const fresh = new Set(newIds);
  const sum: Record<Side, Decimal> = { buy: new Decimal(0), sell: new Decimal(0) };
  const candidates: Record<Side, [string, PoolOrder][]> = { buy: [], sell: [] };
  for (const [id, o] of liveOpen(s)) {
    sum[o.side] = sum[o.side].add(notional(o));
    if (fresh.has(id)) candidates[o.side].push([id, o]);
  }
  // Xa giá giữa nhất trước: bậc cao rồi thứ tự cao.
  for (const side of SIDES)
    candidates[side].sort(
      ([, a], [, b]) => (b.level ?? 0) - (a.level ?? 0) || (b.index ?? 0) - (a.index ?? 0),
    );
  const limit = Decimal.max(0, dec(available)).mul(c.leverage);
  const drop: string[] = [];
  const restingUsd = { ...sum };
  for (;;) {
    const side: Side = sum.buy.gte(sum.sell) ? "buy" : "sell";
    if (!sum[side].gt(limit)) break;
    const next = candidates[side].shift();
    if (next === undefined) {
      // Phía lớn hơn hết lệnh mới để bỏ: thử phía kia (nếu cũng quá trần).
      const other: Side = side === "buy" ? "sell" : "buy";
      const alt = sum[other].gt(limit) ? candidates[other].shift() : undefined;
      if (alt === undefined) break;
      drop.push(alt[0]);
      sum[other] = sum[other].sub(notional(alt[1]));
      continue;
    }
    drop.push(next[0]);
    sum[side] = sum[side].sub(notional(next[1]));
  }
  return {
    drop,
    requiredUsd: Decimal.max(restingUsd.buy, restingUsd.sell).div(c.leverage),
    restingUsd,
  };
}

/**
 * Một mẫu "trong band" (P2): với mỗi bậc × phía, đủ điều kiện khi có ít nhất một lệnh mở đang nằm và MỌI lệnh mở đang nằm
 * của bậc phía đó nằm trong band của bậc ở giá giữa hiện tại. Bậc nghỉ, phía bị trần tồn kho, rút lệnh vì giá chạy nhanh:
 * không trong band (đúng là lúc đó không nhận pool). Không có giá giữa mới (sổ cũ hơn 2 s) → null (không đo được, bỏ mẫu).
 */
export function poolBandSample(
  c: Pick<PoolMakerConfig, "levels">,
  s: PoolMakerState,
  at: number,
): { level: number; side: Side; inBand: boolean }[] | null {
  const mid = poolMid(s, at);
  if (mid === null) return null;
  const live = liveOpen(s);
  return c.levels.flatMap((level, i) => {
    const band = poolBandOf(level.bps);
    return SIDES.map((side) => {
      const mine = live.filter(([, o]) => o.level === i && o.side === side);
      const ok =
        band !== null && mine.length > 0 && mine.every(([, o]) => orderInBand(o, mid, band.band));
      return { level: i, side, inBand: ok };
    });
  });
}

function orderInBand(o: PoolOrder, mid: Decimal, band: PoolBandId): boolean {
  const onSide = o.side === "buy" ? dec(o.price).lt(mid) : dec(o.price).gt(mid);
  return onSide && poolInBand(poolPriceBps(o.price, mid), band);
}

/** Trạng thái một bậc × phía trên trang Agent (P3 đổi sang câu chữ). */
export type PoolLevelStatus =
  /** Có lệnh đang nằm sổ. */
  | "resting"
  /** Bậc nghỉ vì đủ Refills / hour (`resumesAt`). */
  | "paused_refill_cap"
  /** Rút lệnh vì giá chạy nhanh (`resumesAt` = sớm nhất báo giá lại). */
  | "pulled_fast_move"
  /** Phía này làm tăng vị thế đã chạm Max inventory: chỉ đóng. */
  | "inventory_cap"
  /** Engine báo không đủ margin: chưa đặt lệnh mới (`resumesAt` = lần thử lại). */
  | "margin_wait"
  /** Chưa có lệnh nằm sổ (chờ sổ mới, đang đặt / huỷ, dưới mức tối thiểu…). */
  | "waiting"
  /** Bot đã tự dừng (cost budget / position loss limit). */
  | "stopped";

export interface PoolLevelView {
  /** Bậc đánh số từ 1 (L1, L2, L3). */
  level: number;
  side: Side;
  status: PoolLevelStatus;
  /** ISO; chỉ có khi trạng thái có giờ kết thúc. */
  resumesAt: string | null;
  /** Số lệnh con đang nằm sổ. */
  orders: number;
  /** Số lệnh con theo cấu hình. */
  ordersSet: number;
  priceNear: string | null;
  priceFar: string | null;
  /** bps thật tới giá giữa hiện tại (2 chữ số); null khi không có giá giữa mới. */
  bpsNear: string | null;
  bpsFar: string | null;
  /** USD đang nằm sổ của bậc phía này (giá × phần chưa khớp). */
  sizeUsd: string;
  /** Số lần refill (lần khớp đầu của một lệnh con) trong một giờ trượt, tính chung hai phía của bậc. */
  refillsLastHour: number;
  refillCap: number | null;
  children: {
    index: number;
    price: string;
    qty: string;
    filled: string;
    bps: string | null;
    inBand: boolean | null;
  }[];
}

export interface PoolCloseView {
  side: Side;
  price: string;
  qty: string;
  filled: string;
  bps: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();
const bps2 = (x: Decimal) => x.toDecimalPlaces(2).toString();

/**
 * Bậc × phía cho `GET /bots/:id/pool` (P2). `mid` = giá giữa sổ mới (api đọc `md:depth`; null = không có sổ mới: bps và
 * "trong band" của từng lệnh là null). Đếm refill trong giờ qua tại `at`.
 */
export function poolLevelsView(
  c: Pick<PoolMakerConfig, "levels" | "pullOnFastMoves">,
  s: PoolMakerState,
  mid: DecimalInput | null,
  at: number,
): { levels: PoolLevelView[]; closing: PoolCloseView[] } {
  const m = mid === null ? null : dec(mid);
  const live = liveOpen(s);
  const pulled = c.pullOnFastMoves && s.fastPauseUntil !== null && at < s.fastPauseUntil;
  const marginUntil = s.marginWaitUntil ?? null;
  const margin = marginUntil !== null && at < marginUntil;
  const growing = s.capped === "long" ? "buy" : s.capped === "short" ? "sell" : null;
  const levels = c.levels.flatMap((level, i): PoolLevelView[] => {
    const band = poolBandOf(level.bps);
    const hits = (s.refills[i] ?? []).filter((t) => at - t < POOL_REFILL_WINDOW_MS).length;
    const paused = s.pausedUntil[i] ?? null;
    return SIDES.map((side) => {
      const mine = live
        .filter(([, o]) => o.level === i && o.side === side)
        .map(([, o]) => o)
        .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const bpsOf = (price: string) => (m === null ? null : poolPriceBps(price, m));
      const near = mine[0];
      const far = mine.at(-1);
      const status: PoolLevelStatus =
        s.phase === "halted"
          ? "stopped"
          : paused !== null
            ? "paused_refill_cap"
            : pulled
              ? "pulled_fast_move"
              : side === growing
                ? "inventory_cap"
                : mine.length > 0
                  ? "resting"
                  : margin
                    ? "margin_wait"
                    : "waiting";
      const resumesAt =
        status === "paused_refill_cap" && paused !== null
          ? iso(paused)
          : status === "pulled_fast_move" && s.fastPauseUntil !== null
            ? iso(s.fastPauseUntil)
            : status === "margin_wait" && marginUntil !== null
              ? iso(marginUntil)
              : null;
      const nb = near === undefined ? null : bpsOf(near.price);
      const fb = far === undefined ? null : bpsOf(far.price);
      return {
        level: i + 1,
        side,
        status,
        resumesAt,
        orders: mine.length,
        ordersSet: level.orders,
        priceNear: near?.price ?? null,
        priceFar: far?.price ?? null,
        bpsNear: nb === null ? null : bps2(nb),
        bpsFar: fb === null ? null : bps2(fb),
        sizeUsd: mine
          .reduce((a, o) => a.add(notional(o)), new Decimal(0))
          .toDecimalPlaces(2)
          .toString(),
        refillsLastHour: hits,
        refillCap: level.refillsPerHour ?? null,
        children: mine.map((o) => {
          const b = bpsOf(o.price);
          return {
            index: (o.index ?? 0) + 1,
            price: o.price,
            qty: o.qty,
            filled: o.filled,
            bps: b === null ? null : bps2(b),
            inBand: m === null || band === null ? null : orderInBand(o, m, band.band),
          };
        }),
      };
    });
  });
  const closing = Object.values(s.orders)
    .filter((o) => o.status === "live" && o.role === "close" && o.price !== "0")
    .map((o) => {
      const b = m === null ? null : poolPriceBps(o.price, m);
      return {
        side: o.side,
        price: o.price,
        qty: o.qty,
        filled: o.filled,
        bps: b === null ? null : bps2(b),
      };
    });
  return { levels, closing };
}

export interface PoolShareView {
  band: PoolBandId;
  side: Side;
  /** USD lệnh của bot đang nằm trong band phía này (lệnh mở và lệnh đóng). */
  yourUsd: string;
  /** USD mọi lệnh trong band phía này theo sổ (gồm lệnh của bot); null khi sổ không phủ hết band. */
  bookUsd: string | null;
  /** yourUsd ÷ bookUsd × 100 (2 chữ số); null khi bookUsd null / 0, hoặc sổ chưa thấy lệnh của bot (chụp lệch giờ). */
  sharePct: string | null;
}

/**
 * Phần của sổ theo band × phía (P2): USD của bot ÷ USD mọi lệnh đang nằm trong band, đo trên sổ nhiều mức (`md:depth`,
 * 20 mức mỗi phía). Sổ dừng trước biên ngoài của band (mức cuối vẫn trong band) thì không biết hết USD của band → null.
 */
export function poolBookShare(
  s: PoolMakerState,
  depth: {
    bids: readonly (readonly [string, string])[];
    asks: readonly (readonly [string, string])[];
  },
  mid: DecimalInput,
): PoolShareView[] {
  const m = dec(mid);
  const resting = Object.values(s.orders).filter(
    (o) => o.status === "live" && o.price !== "0" && remainingQty(o).gt(0),
  );
  const out: PoolShareView[] = [];
  for (const band of ["b1", "b2", "b3"] as const)
    for (const side of SIDES) {
      const rows = side === "buy" ? depth.bids : depth.asks;
      const inBand = (price: string) => {
        const onSide = side === "buy" ? dec(price).lt(m) : dec(price).gt(m);
        return onSide && poolBandOf(poolPriceBps(price, m))?.band === band;
      };
      const last = rows.at(-1);
      // Mức cuối của sổ còn trong band hoặc trước band: chưa thấy biên ngoài.
      const covered =
        last !== undefined &&
        (() => {
          const b = poolPriceBps(last[0], m);
          const hi = band === "b1" ? 5 : band === "b2" ? 10 : 25;
          return b.gt(hi);
        })();
      const book = rows
        .filter(([p]) => inBand(p))
        .reduce((a, [p, q]) => a.add(dec(p).mul(q)), new Decimal(0));
      const yours = resting
        .filter((o) => o.side === side && inBand(o.price))
        .reduce((a, o) => a.add(notional(o)), new Decimal(0));
      const bookUsd = covered ? book : null;
      out.push({
        band,
        side,
        yourUsd: yours.toDecimalPlaces(2).toString(),
        bookUsd: bookUsd === null ? null : bookUsd.toDecimalPlaces(2).toString(),
        sharePct:
          bookUsd === null || !bookUsd.gt(0) || yours.gt(bookUsd)
            ? null
            : yours.div(bookUsd).mul(100).toDecimalPlaces(2).toString(),
      });
    }
  return out;
}
