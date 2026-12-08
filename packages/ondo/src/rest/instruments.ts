import { gt } from "@drift/shared";

import type { OndoPerpsTradingPair } from "./schemas";

// Thông số giao dịch của một market Ondo, rút từ PerpsTradingPair (`GET /v1/markets`). Không hard-code (mục 12):
// engine đọc lại theo cache có hạn.

export interface OndoInstrument {
  market: string;
  /** Bước giá (`quoteIncrement`). */
  tickSize: string;
  /** Bước khối lượng (`baseIncrement`, spec: "Minimum size increment"). */
  sizeStep: string;
  /**
   * Khối lượng tối thiểu: spec Perps không có field này (Spot thì `baseIncrement` vừa là bước vừa là mức nhỏ nhất).
   * `null` = Ondo không cung cấp; không suy ra (quy tắc 1.8). Xem câu hỏi mở trong PR #673.
   */
  minSize: string | null;
  /** Đòn bẩy tối đa: lớn nhất trong `marginInfo[].maxLeverage`; `null` khi Ondo không trả. */
  maxLeverage: string | null;
  defaultLeverage: string | null;
  makerFee: string | null;
  takerFee: string | null;
  /** `disabled` có thể vắng khi false (spec). */
  disabled: boolean;
}

export function toInstrument(pair: OndoPerpsTradingPair): OndoInstrument {
  let maxLeverage: string | null = null;
  for (const bracket of pair.marginInfo ?? []) {
    const lev = bracket.maxLeverage;
    if (lev !== undefined && (maxLeverage === null || gt(lev, maxLeverage))) maxLeverage = lev;
  }
  return {
    market: pair.market,
    tickSize: pair.quoteIncrement,
    sizeStep: pair.baseIncrement,
    minSize: null,
    maxLeverage,
    defaultLeverage: pair.defaultLeverage ?? null,
    makerFee: pair.makerFee ?? null,
    takerFee: pair.takerFee ?? null,
    disabled: pair.disabled === true,
  };
}
