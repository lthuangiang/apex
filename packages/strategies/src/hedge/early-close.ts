import { dec, Decimal, type DecimalInput } from "@drift/shared";

import { HEDGE_PRICE_FRESH_MS } from "./two-exchanges";

/** Đóng sớm chỉ xét khi đã giữ ít nhất ngần này kể từ lúc phần vào cuối khớp (DEC-441). */
export const HEDGE_EARLY_MIN_HOLD_MS = 60_000;

export interface HedgeEarlyLeg {
  /** Vị thế có dấu của leg theo sổ cái ("0" = leg chưa / không còn mở). */
  position: string;
  /** Giá của leg (giá giữa của sổ, thiếu sổ thì giá gần nhất). Thiếu = không có giá. */
  price: string | undefined;
  /** Mốc thật của giá đó (ms); thiếu = không biết, coi như giá cũ. */
  priceAt: number | undefined;
  /** Phí taker một chiều (tỷ lệ thô) của sàn leg này; leg SoDEX đã gồm builder fee, leg Ondo không có. */
  takerRate: DecimalInput;
}

export type HedgeEarlyCheck =
  | { close: true; net: Decimal }
  | { close: false; why: "off" | "busy" | "too_soon" | "legs" | "stale" | "below"; net?: Decimal };

/** Phí đóng ước tính của các leg bằng lệnh taker: Σ |vị thế| × giá × phí taker của sàn leg. */
export function hedgeCloseFeeEstimate(legs: readonly HedgeEarlyLeg[]): Decimal {
  return legs.reduce(
    (sum, l) =>
      sum.add(
        dec(l.position)
          .abs()
          .mul(l.price ?? "0")
          .mul(l.takerRate),
      ),
    new Decimal(0),
  );
}

/**
 * Hedge đóng sớm khi lãi gộp đủ trả phí (DEC-441). `roundNet` = PnL của vòng theo giá từng leg (đã chốt + chưa chốt) trừ
 * phí đã trả và funding đã trả kể từ lúc vòng bắt đầu. Đóng khi `roundNet − phí đóng ước tính ≥ targetUsdc`, và chỉ khi:
 * đã giữ ít nhất `HEDGE_EARLY_MIN_HOLD_MS`, không có lệnh vào / ra / đóng đang chờ (`busy`), cả hai leg đang mở, và giá cả
 * hai leg đều mới (≤ `HEDGE_PRICE_FRESH_MS`, mốc thật). Thứ tự kiểm cố định để lý do không đóng luôn tất định.
 */
export function hedgeEarlyClose(input: {
  targetUsdc: string | null | undefined;
  holdStartedAt: number | null;
  now: number;
  busy: boolean;
  roundNet: DecimalInput;
  legs: readonly HedgeEarlyLeg[];
}): HedgeEarlyCheck {
  if (input.targetUsdc === null || input.targetUsdc === undefined)
    return { close: false, why: "off" };
  if (input.busy) return { close: false, why: "busy" };
  if (input.holdStartedAt === null || input.now - input.holdStartedAt < HEDGE_EARLY_MIN_HOLD_MS)
    return { close: false, why: "too_soon" };
  if (input.legs.length !== 2 || input.legs.some((l) => dec(l.position).isZero()))
    return { close: false, why: "legs" };
  for (const l of input.legs) {
    if (l.price === undefined || !dec(l.price).gt(0) || l.priceAt === undefined)
      return { close: false, why: "stale" };
    if (input.now - l.priceAt > HEDGE_PRICE_FRESH_MS) return { close: false, why: "stale" };
  }
  const net = dec(input.roundNet).sub(hedgeCloseFeeEstimate(input.legs));
  return net.gte(input.targetUsdc) ? { close: true, net } : { close: false, why: "below", net };
}
