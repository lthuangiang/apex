import type { MinuteCandle, VbMomentumMeasure, VbSignalVariant } from "../core/types";

import { atr, counterTrendBlocked, validCandles, type FarmRegime } from "./signal";

// Biến thể chọn LONG/SHORT của Volume Builder, CHỈ cho công cụ nghiên cứu (#655, tầng 1 của kế hoạch tín hiệu #650).
// Hàm thuần trên nến 1 phút ĐÃ ĐÓNG (`validCandles`): gọi K[n−1] là nến đóng gần nhất, tức C[i−1] khi C[i] là nến đang chạy
// lúc quyết định. Ngưỡng cố định theo kế hoạch đã chốt, không tune. Engine thật không bao giờ gọi (không có
// `ctx.vbResearch`).

/** Số nến 1 phút đã đóng của range (H60 / L60). */
export const VB_RANGE_CANDLES = 60;
/** Vùng trung tính của đà 15 phút: |đà| < 0.25 × ATR14(1m) × √15. */
export const VB_NEUTRAL_ATR = 0.25;
/** Cửa sổ breakout của MR (phút) và hệ số volume so với SMA20. */
export const VB_MR_BREAKOUT_MINS = 15;
export const VB_MR_BREAKOUT_VOLUME = 2;

interface K {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export type VbMomentumClass = "with" | "counter" | "neutral";

export interface VbVariantFeatures {
  /** Vị trí giá trong range 60 nến: 0 = đáy, 1 = đỉnh (có thể ra ngoài [0, 1]). */
  pos: number;
  /** pos với short, 1 − pos với long: càng lớn càng "vào ở phía có lợi" của range. */
  x: number;
  momentum: number;
  band: number;
  momentumClass: VbMomentumClass;
}

export type VbVariantOutcome =
  | { action: "keep"; features: VbVariantFeatures | null; m1Fallback: boolean }
  | { action: "flip"; direction: "long" | "short"; features: VbVariantFeatures }
  | { action: "skip"; code: string; why: string; features: VbVariantFeatures | null };

export interface VbVariantInput {
  variant: VbSignalVariant;
  measure: VbMomentumMeasure;
  candles: readonly MinuteCandle[];
  at: number;
  /** Giá lúc quyết định (mid của sổ, hoặc giá gần nhất). */
  price: number | null;
  direction: "long" | "short";
  score: number;
  regime: FarmRegime;
}

/** Đà 15 phút theo ba cách đo; null khi thiếu nến. */
export function momentum15(
  ks: readonly K[],
  price: number,
  measure: VbMomentumMeasure,
): number | null {
  const n = ks.length;
  const close = (back: number) => ks[n - back]?.c;
  if (measure === "r16") {
    const c = close(16);
    return c === undefined ? null : price - c;
  }
  if (measure === "r15") {
    const c = close(15);
    return c === undefined ? null : price - c;
  }
  // t15: trung bình close của 5 nến C[i−17..i−13] = K[n−17..n−13].
  let sum = 0;
  for (let back = 17; back >= 13; back -= 1) {
    const c = close(back);
    if (c === undefined) return null;
    sum += c;
  }
  return price - sum / 5;
}

/** Đặc trưng range + đà; null khi thiếu nến (cần đủ 60 nến đóng). */
export function variantFeatures(
  ks: readonly K[],
  price: number,
  direction: "long" | "short",
  measure: VbMomentumMeasure,
): VbVariantFeatures | null {
  if (ks.length < VB_RANGE_CANDLES) return null;
  const w = ks.slice(-VB_RANGE_CANDLES);
  const H = Math.max(...w.map((k) => k.h));
  const L = Math.min(...w.map((k) => k.l));
  const pos = H > L ? (price - L) / (H - L) : 0.5;
  const x = direction === "short" ? pos : 1 - pos;
  const mo = momentum15(ks, price, measure);
  if (mo === null) return null;
  const a = atr(ks.slice(-15), 14);
  const band = VB_NEUTRAL_ATR * a * Math.sqrt(15);
  const momentumClass: VbMomentumClass =
    Math.abs(mo) < band ? "neutral" : (direction === "long") === mo < 0 ? "counter" : "with";
  return { pos, x, momentum: mo, band, momentumClass };
}

/** Nến xác nhận đảo chiều của MR trên nến đóng gần nhất (râu ≥ 40% + closePos) hoặc ret 3 nến đổi dấu. */
export function mrConfirmed(ks: readonly K[], direction: "long" | "short"): boolean {
  const n = ks.length;
  const lc = ks[n - 1];
  const r3 = (end: number) => {
    const a = ks[end];
    const b = ks[end - 3];
    return a === undefined || b === undefined ? null : a.c - b.c;
  };
  const now3 = r3(n - 1);
  const prev3 = r3(n - 2);
  if (lc === undefined) return false;
  const rng = lc.h - lc.l;
  const closePos = rng > 0 ? (lc.c - lc.l) / rng : 0;
  if (direction === "long") {
    const wick = rng > 0 && (Math.min(lc.o, lc.c) - lc.l) / rng >= 0.4 && closePos >= 0.6;
    return wick || (now3 !== null && prev3 !== null && now3 > 0 && prev3 < 0);
  }
  const wick = rng > 0 && (lc.h - Math.max(lc.o, lc.c)) / rng >= 0.4 && closePos <= 0.4;
  return wick || (now3 !== null && prev3 !== null && now3 < 0 && prev3 > 0);
}

/** Có nến đóng ngoài H/L60 (của 60 nến trước nó) với volume ≥ 2 × SMA20 trong 15 nến đóng gần nhất. */
export function mrBreakout(ks: readonly K[]): boolean {
  const n = ks.length;
  for (let k = n - VB_MR_BREAKOUT_MINS; k < n; k += 1) {
    if (k < VB_RANGE_CANDLES) continue;
    const cur = ks[k];
    if (cur === undefined) continue;
    const w = ks.slice(k - VB_RANGE_CANDLES, k);
    const h = Math.max(...w.map((q) => q.h));
    const l = Math.min(...w.map((q) => q.l));
    const sma = ks.slice(k - 20, k).reduce((s, q) => s + q.v, 0) / 20;
    if ((cur.c > h || cur.c < l) && sma > 0 && cur.v >= VB_MR_BREAKOUT_VOLUME * sma) return true;
  }
  return false;
}

const m1Skips = (f: VbVariantFeatures) =>
  f.momentumClass === "counter" && f.x >= 0.45 && f.x <= 0.75;
const pct = (v: number) => v.toFixed(2);

/**
 * Cổng của biến thể trên hướng cuối cùng (sau Reverse) của một lượt KHÔNG phải lượt cân (DEC-323 được miễn; tầng gọi
 * tự bỏ qua lượt cân). `flip` chỉ có ở MTF-D.
 */
export function signalVariantGate(i: VbVariantInput): VbVariantOutcome {
  const { variant, direction } = i;
  const label = variant === "MTF_D" ? "MTF-D" : variant === "DZ_M1" ? "DZ+M1" : variant;
  const skip = (why: string, features: VbVariantFeatures | null): VbVariantOutcome => ({
    action: "skip",
    code: `RESEARCH_${variant}`,
    why: `Research ${label}: ${why}, so the bot waits.`,
    features,
  });
  if ((variant === "DZ" || variant === "DZ_M1") && Math.abs(i.score - 0.5) < 0.05)
    return skip(`score ${i.score.toFixed(2)} is in the dead zone`, null);
  const ks = validCandles(i.candles, i.at);
  const f =
    i.price === null || !(i.price > 0) ? null : variantFeatures(ks, i.price, direction, i.measure);
  if (variant === "DZ") return { action: "keep", features: f, m1Fallback: false };
  if (f === null) return skip("not enough candles for the range", null);
  switch (variant) {
    case "M1":
    case "DZ_M1":
      return m1Skips(f)
        ? skip(`${direction} against the 15 min move mid-range (x ${pct(f.x)})`, f)
        : { action: "keep", features: f, m1Fallback: false };
    case "M2":
      return f.momentumClass === "counter" && f.x < 0.75
        ? skip(`${direction} against the 15 min move (x ${pct(f.x)})`, f)
        : { action: "keep", features: f, m1Fallback: false };
    case "MTF_D": {
      if (f.momentumClass === "neutral")
        return m1Skips(f)
          ? skip(`neutral 15 min move, M1 rule (x ${pct(f.x)})`, f)
          : { action: "keep", features: f, m1Fallback: true };
      if (f.momentumClass === "with")
        return f.x >= 0.25
          ? { action: "keep", features: f, m1Fallback: false }
          : skip(
              `${direction} with the 15 min move but at the wrong end of the range (x ${pct(f.x)})`,
              f,
            );
      const nd = direction === "long" ? "short" : "long";
      if (1 - f.x >= 0.25 && !counterTrendBlocked(i.regime, nd, i.score))
        return { action: "flip", direction: nd, features: f };
      return skip(
        `${direction} against the 15 min move and ${nd} is not allowed (x ${pct(f.x)})`,
        f,
      );
    }
    case "MR": {
      const a = atr(ks.slice(-15), 14);
      const w = ks.slice(-VB_RANGE_CANDLES);
      const width = Math.max(...w.map((k) => k.h)) - Math.min(...w.map((k) => k.l));
      const healthy = a > 0 && 3 * a <= width && width <= 12 * a;
      if (f.x < 0.75)
        return skip(`${direction} is not at the edge of the range (x ${pct(f.x)})`, f);
      if (!healthy) return skip("the range is not 3–12 × ATR", f);
      if (!mrConfirmed(ks, direction)) return skip("no reversal candle", f);
      if (mrBreakout(ks)) return skip("a breakout with volume in the last 15 min", f);
      return { action: "keep", features: f, m1Fallback: false };
    }
  }
}
