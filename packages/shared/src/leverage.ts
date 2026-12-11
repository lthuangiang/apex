import { Strategy } from "./enums";

// Đòn bẩy trên SoDEX đặt theo account + symbol (DEC-51): bot Perps đổi đòn bẩy cho cả account trên symbol đó.
// Quy tắc chặn / cảnh báo do người dùng chốt 2026-10-29 (UI_REVIEW I3, DEC-58). Hàm thuần: api (check
// "Before it starts") và engine (ngay trước `updateLeverage`) dùng chung.

export interface LeverageSpec {
  market: string;
  leverage: number;
  marginMode: "cross" | "isolated";
}

/**
 * Đòn bẩy + margin mode bot Perps cần trên SoDEX. Funding Arb / Volume Maker không có field margin mode:
 * Cross (mặc định STRATEGIES.md). Bot Spot hoặc không đặt đòn bẩy (TWAP) trả null.
 */
export function leverageSpecOf(
  strategy: string,
  market: string,
  config: unknown,
): LeverageSpec | null {
  const c = (config ?? {}) as { leverage?: unknown; marginMode?: unknown; perpMarket?: unknown };
  if (typeof c.leverage !== "number") return null;
  const perpMarket =
    strategy === Strategy.fundingArb && typeof c.perpMarket === "string" ? c.perpMarket : market;
  return {
    market: perpMarket,
    leverage: c.leverage,
    marginMode: c.marginMode === "isolated" ? "isolated" : "cross",
  };
}

/**
 * Mọi symbol bot đặt đòn bẩy. Copy Trade (DEC-163) giao dịch nhiều market cùng margin mode, đòn bẩy theo
 * `leverageByMarket` nếu có (DEC-226); chiến lược khác có tối đa một symbol.
 */
export function leverageSpecsOf(strategy: string, market: string, config: unknown): LeverageSpec[] {
  const one = leverageSpecOf(strategy, market, config);
  if (one === null) return [];
  // Hedge (DEC-433): cùng đòn bẩy cho cả 2 leg, isolated (mỗi leg có giá thanh lý riêng cho `marginGuardPct`). Ondo chỉ có
  // cross (OndoGateway từ chối isolated): Hedge trên Ondo (#715) đặt cross; `marginGuardPct` vẫn ước tính theo isolated,
  // khoảng thanh lý nhỏ hơn thật nên chốt sớm hơn. `two_exchanges` (DEC-439): leg SoDEX `marketA` isolated, leg Ondo
  // `marketOndo` cross (đặt theo từng leg, mỗi leg trên sàn của nó).
  if (strategy === Strategy.hedge) {
    const h = (config ?? {}) as {
      marketA?: unknown;
      marketB?: unknown;
      marketOndo?: unknown;
      mode?: unknown;
      venue?: unknown;
    };
    const str = (m: unknown): m is string => typeof m === "string" && m.length > 0;
    if (h.mode === "two_exchanges")
      return [
        ...(str(h.marketA)
          ? [{ market: h.marketA, leverage: one.leverage, marginMode: "isolated" as const }]
          : []),
        ...(str(h.marketOndo)
          ? [{ market: h.marketOndo, leverage: one.leverage, marginMode: "cross" as const }]
          : []),
      ];
    const markets = [h.marketA, h.marketB].filter(str);
    const marginMode = h.venue === "ondo" ? "cross" : "isolated";
    return markets.map((m) => ({ market: m, leverage: one.leverage, marginMode }));
  }
  const c = (config ?? {}) as { markets?: unknown; leverageByMarket?: unknown };
  if (strategy === Strategy.copyTrade && Array.isArray(c.markets)) {
    // Đòn bẩy theo market (DEC-226); thiếu thì dùng `leverage` chung (config cũ).
    const per =
      typeof c.leverageByMarket === "object" && c.leverageByMarket !== null
        ? (c.leverageByMarket as Record<string, unknown>)
        : {};
    return c.markets
      .filter((m): m is string => typeof m === "string")
      .map((m) => {
        const l = per[m];
        return { ...one, market: m, leverage: typeof l === "number" ? l : one.leverage };
      });
  }
  return [one];
}

export interface SymbolSetting {
  leverage: number;
  marginMode: "cross" | "isolated";
}

export type LeverageConflict =
  /** Cùng đòn bẩy và margin mode, hoặc SoDEX chưa có thiết lập cho symbol. */
  | { kind: "none" }
  /** Không có vị thế, chỉ khác cài đặt: ✓ kèm cảnh báo + xác nhận riêng. */
  | { kind: "changes"; current: SymbolSetting }
  /** Có vị thế mở trên symbol với thiết lập khác: chặn. */
  | { kind: "position"; current: SymbolSetting }
  /** Bot DRIFT khác đang chạy cùng symbol với thiết lập khác: chặn. */
  | { kind: "bot"; botName: string; other: SymbolSetting };

const mode = (m: string): "cross" | "isolated" =>
  m.toUpperCase() === "ISOLATED" ? "isolated" : "cross";
const same = (a: SymbolSetting, b: SymbolSetting) =>
  a.leverage === b.leverage && a.marginMode === b.marginMode;

export function leverageConflict(
  spec: LeverageSpec,
  state: {
    S: readonly { s: string; l: number; m: string }[];
    P: readonly { s: string; sz: string; l: number; m: string }[];
  },
  others: readonly { name: string; spec: LeverageSpec }[],
): LeverageConflict {
  const want: SymbolSetting = { leverage: spec.leverage, marginMode: spec.marginMode };
  const pos = state.P.find((p) => p.s === spec.market && Number(p.sz) !== 0);
  const set = state.S.find((x) => x.s === spec.market);
  const current: SymbolSetting | null =
    set !== undefined
      ? { leverage: set.l, marginMode: mode(set.m) }
      : pos !== undefined
        ? { leverage: pos.l, marginMode: mode(pos.m) }
        : null;
  if (pos !== undefined && current !== null && !same(current, want))
    return { kind: "position", current };
  const bot = others.find((o) => o.spec.market === spec.market && !same(o.spec, want));
  if (bot !== undefined)
    return {
      kind: "bot",
      botName: bot.name,
      other: { leverage: bot.spec.leverage, marginMode: bot.spec.marginMode },
    };
  if (current !== null && !same(current, want)) return { kind: "changes", current };
  return { kind: "none" };
}
