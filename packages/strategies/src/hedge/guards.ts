import { dec, Decimal, liquidationDistance, type DecimalInput } from "@drift/shared";

import type { MarketRules } from "../core/types";

// Chốt an toàn thuần của bot Hedge (S14): ước tính khoảng thanh lý cho `marginGuardPct`, so khối lượng hai leg.

/**
 * Tỷ lệ ký quỹ duy trì dự phòng khi sàn không trả `marginTiers` (như `NEWS_SIGNAL_FALLBACK_MMR`, #458). MMR cao hơn đưa giá
 * thanh lý ước tính lại gần, nên chốt kích hoạt sớm hơn chứ không muộn hơn.
 */
export const HEDGE_FALLBACK_MMR = "0.05";

/**
 * Lệch cho phép giữa hai leg khi không có phần nào đang vào / ra, theo % `sliceUsdc` (bù làm tròn theo lot của từng
 * market). Lệch cho phép không bao giờ dưới min notional lớn hơn của hai market, vì phần dư nhỏ hơn mức đó không đóng
 * được bằng lệnh.
 */
export const HEDGE_MATCH_TOLERANCE_PCT = "10";

/** Hai lần đọc vị thế liên tiếp đều lệch mới pause (một lần đọc có thể rơi giữa hai fill). */
export const HEDGE_MISMATCH_STRIKES = 2;

/** Hai lần đọc vị thế của hai market cách nhau quá mức này thì chưa so. */
export const HEDGE_SYNC_SKEW_MS = 30_000;

/**
 * Giá thanh lý ước tính của một leg isolated, từ giá vào, đòn bẩy và bậc ký quỹ của market (DEC-172). Bỏ qua phí và
 * funding. null khi không tính được (đòn bẩy quá cao so với MMR).
 */
export function hedgeLiquidationPrice(input: {
  side: "long" | "short";
  entry: DecimalInput;
  qty: DecimalInput;
  leverage: number;
  rules: MarketRules | undefined;
}): Decimal | null {
  const entry = dec(input.entry);
  if (!entry.gt(0) || input.leverage <= 0) return null;
  const notional = entry.mul(dec(input.qty).abs()).toString();
  const tiers = input.rules?.marginTiers;
  let d: Decimal | null;
  if (tiers !== undefined && tiers.length > 0) {
    d = liquidationDistance({ tiers, leverage: input.leverage, notional, side: input.side });
  } else {
    const mmr = dec(HEDGE_FALLBACK_MMR);
    const top = new Decimal(1).div(input.leverage).sub(mmr);
    d = input.side === "long" ? top.div(new Decimal(1).sub(mmr)) : top.div(new Decimal(1).add(mmr));
  }
  if (!d?.gt(0)) return null;
  return input.side === "long"
    ? entry.mul(new Decimal(1).sub(d))
    : entry.mul(new Decimal(1).add(d));
}

/**
 * Khoảng tới giá thanh lý còn lại, tính bằng % khoảng lúc vào: 100 = như lúc vào, 0 = chạm giá thanh lý. S14: "theo %
 * khoảng cách lúc vào". null khi không ước tính được.
 */
export function hedgeLiquidationRoomPct(input: {
  side: "long" | "short";
  entry: DecimalInput;
  qty: DecimalInput;
  leverage: number;
  rules: MarketRules | undefined;
  price: DecimalInput;
}): Decimal | null {
  const liq = hedgeLiquidationPrice(input);
  if (liq === null) return null;
  const full = dec(input.entry).sub(liq).abs();
  if (full.isZero()) return null;
  const now = input.side === "long" ? dec(input.price).sub(liq) : liq.sub(input.price);
  return Decimal.max(0, now).div(full).mul(100);
}

export interface RealLeg {
  /** Có dấu: âm là short. */
  size: string;
  entryPrice: string;
}

/**
 * Hai leg có lệch ngoài dự kiến không. So giá trị theo giá vào (`|size| × entryPrice`), không theo giá hiện tại, vì hai
 * market khác nhau đi khác nhau. Lệch cho phép = `allowanceUsdc` (phần đang vào / ra) + dung sai làm tròn. Hai leg cùng
 * chiều, hoặc một leg sai chiều so với vòng hiện tại, luôn là lệch.
 */
export function hedgeLegsMismatch(input: {
  a: RealLeg;
  b: RealLeg;
  /** Chiều đúng của leg A trong vòng hiện tại; null = bot không có vị thế, cả hai phải về 0. */
  expectALong: boolean | null;
  sliceUsdc: string;
  allowanceUsdc: string;
  minNotional: string;
}): boolean {
  const sa = dec(input.a.size);
  const sb = dec(input.b.size);
  const tol = Decimal.max(
    dec(input.sliceUsdc).mul(HEDGE_MATCH_TOLERANCE_PCT).div(100),
    input.minNotional,
  ).add(input.allowanceUsdc);
  const va = sa.abs().mul(input.a.entryPrice);
  const vb = sb.abs().mul(input.b.entryPrice);
  if (!sa.isZero() && !sb.isZero() && sa.isPositive() === sb.isPositive()) return true;
  // Bot không có vị thế: mỗi leg phải về (gần) 0.
  if (input.expectALong === null) return va.gt(tol) || vb.gt(tol);
  if (!sa.isZero() && sa.isPositive() !== input.expectALong) return true;
  if (!sb.isZero() && sb.isPositive() === input.expectALong) return true;
  return va.sub(vb).abs().gt(tol);
}
