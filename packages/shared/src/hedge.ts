import { z } from "zod";

import { dec } from "./money";
import { decimalStringSchema } from "./schemas";

// S14 Hedge (`hedge`, DEC-433, chỉ role team). Mở một Long và một Short cùng giá trị USDC, vào / ra theo từng phần. Schema
// gồm mọi field của S14, kể cả field chỉ dùng ở `two_exchanges` (giai đoạn 3), để sau không phải đổi schema. Kiểm tra cần dữ
// liệu ngoài (min notional của slice, đòn bẩy tối đa của market, số dư) nằm ở API checks, không ở đây.

export const HedgeMode = { oneExchange: "one_exchange", twoExchanges: "two_exchanges" } as const;
export type HedgeMode = (typeof HedgeMode)[keyof typeof HedgeMode];

export const HedgeVenue = { sodex: "sodex", ondo: "ondo" } as const;
export type HedgeVenue = (typeof HedgeVenue)[keyof typeof HedgeVenue];

/** Cách chọn chiều mỗi vòng (`one_exchange`). */
export const HedgeSides = { funding: "funding", random: "random", fixed: "fixed" } as const;
export type HedgeSides = (typeof HedgeSides)[keyof typeof HedgeSides];

/** Giới hạn field theo S14. Số nguyên là number, tiền / phần trăm là chuỗi thập phân. */
export const HEDGE_LIMITS = {
  leverage: { min: 1, default: 5 },
  fillRetries: { min: 1, max: 10, default: 3 },
  retryWaitSec: { min: 2, max: 120, default: 10 },
  maxGapPct: { min: "0.05", max: "5", default: "0.30" },
  slPct: { default: "3" },
  tpPct: { default: "3" },
  holdMin: { min: 1, max: 1440, default: 5 },
  holdMax: { min: 1, max: 1440, default: 30 },
  marginGuardPct: { min: "5", max: "90", default: "40" },
} as const;

/** "Follow funding": hai funding chênh dưới ngần này (% mỗi kỳ) thì chọn chiều ngẫu nhiên (DEC-433). */
export const HEDGE_FUNDING_TIE_PCT = "0.001";

const positive = (message = "Must be above 0.") =>
  decimalStringSchema.refine((v) => dec(v).gt(0), { message });

const pctBetween = (min: string, max: string, message: string) =>
  decimalStringSchema.refine((v) => dec(v).gte(min) && dec(v).lte(max), { message });

const intBetween = (min: number, max: number) =>
  z
    .number()
    .int()
    .min(min, { message: `Allowed ${String(min)}–${String(max)}.` })
    .max(max, { message: `Allowed ${String(min)}–${String(max)}.` });

export const hedgeConfigSchema = z
  .object({
    mode: z.enum([HedgeMode.oneExchange, HedgeMode.twoExchanges]).default(HedgeMode.oneExchange),
    /** Chỉ `one_exchange`. `two_exchanges` luôn là SoDEX × Ondo. */
    venue: z.enum([HedgeVenue.sodex, HedgeVenue.ondo]).default(HedgeVenue.sodex),
    marketA: z.string().min(1, { message: "Required." }),
    /** `one_exchange`: market thứ hai, khác `marketA`. `two_exchanges`: bỏ trống. */
    marketB: z.string().optional(),
    /**
     * Chỉ `two_exchanges` (DEC-439): market Ondo của cùng tài sản với `marketA` (market SoDEX), ghép theo base asset
     * (`hedgePairMarkets`). `one_exchange`: bỏ trống.
     */
    marketOndo: z.string().optional(),
    /** Chỉ `one_exchange`. `two_exchanges` luôn theo giá (Short ở sàn giá cao). */
    sides: z
      .enum([HedgeSides.funding, HedgeSides.random, HedgeSides.fixed])
      .default(HedgeSides.funding),
    /** Giá trị mỗi leg (USDC). */
    sizeUsdc: positive(),
    sliceUsdc: positive(),
    leverage: z
      .number()
      .int()
      .min(HEDGE_LIMITS.leverage.min, { message: "Must be at least 1×." })
      .default(HEDGE_LIMITS.leverage.default),
    fillRetries: intBetween(HEDGE_LIMITS.fillRetries.min, HEDGE_LIMITS.fillRetries.max).default(
      HEDGE_LIMITS.fillRetries.default,
    ),
    retryWaitSec: intBetween(HEDGE_LIMITS.retryWaitSec.min, HEDGE_LIMITS.retryWaitSec.max).default(
      HEDGE_LIMITS.retryWaitSec.default,
    ),
    /** Chỉ `two_exchanges`: giá hai sàn lệch quá mức này (%) thì chờ trước phần sau. */
    maxGapPct: pctBetween(
      HEDGE_LIMITS.maxGapPct.min,
      HEDGE_LIMITS.maxGapPct.max,
      "Allowed 0.05–5%.",
    ).default(HEDGE_LIMITS.maxGapPct.default),
    slPct: positive().default(HEDGE_LIMITS.slPct.default),
    tpPct: positive().default(HEDGE_LIMITS.tpPct.default),
    holdMinMin: intBetween(HEDGE_LIMITS.holdMin.min, HEDGE_LIMITS.holdMin.max).default(
      HEDGE_LIMITS.holdMin.default,
    ),
    holdMaxMin: intBetween(HEDGE_LIMITS.holdMax.min, HEDGE_LIMITS.holdMax.max).default(
      HEDGE_LIMITS.holdMax.default,
    ),
    maxLossUsdc: positive(),
    /** Tuỳ chọn: đạt thì dừng sau vòng hiện tại; thiếu = chạy tới khi dừng. */
    targetVolumeUsdc: positive().optional(),
    marginGuardPct: pctBetween(
      HEDGE_LIMITS.marginGuardPct.min,
      HEDGE_LIMITS.marginGuardPct.max,
      "Allowed 5–90%.",
    ).default(HEDGE_LIMITS.marginGuardPct.default),
  })
  .superRefine((c, ctx) => {
    // Giai đoạn 3 (DEC-433) mới mở `two_exchanges`: tới lúc đó schema chặn luôn, không để bot được tạo rồi mới pause. Gỡ ở
    // H6d (#729) cùng lúc API mở; các kiểm tra `marketOndo` bên dưới đã chạy từ H6a (#726).
    if (c.mode === HedgeMode.twoExchanges)
      ctx.addIssue({
        code: "custom",
        path: ["mode"],
        message: "Two exchanges is not available yet.",
      });
    if (c.mode === HedgeMode.oneExchange) {
      if (c.marketB === undefined || c.marketB.length === 0)
        ctx.addIssue({ code: "custom", path: ["marketB"], message: "Required." });
      else if (c.marketB === c.marketA)
        ctx.addIssue({
          code: "custom",
          path: ["marketB"],
          message: "Pick two different markets.",
        });
      if (c.marketOndo !== undefined && c.marketOndo.length > 0)
        ctx.addIssue({
          code: "custom",
          path: ["marketOndo"],
          message: "Only for Two exchanges.",
        });
    } else if (c.marketOndo === undefined || c.marketOndo.length === 0) {
      ctx.addIssue({ code: "custom", path: ["marketOndo"], message: "Required." });
    } else if (
      hedgeMarketBase(c.marketOndo) === null ||
      hedgeMarketBase(c.marketOndo) !== hedgeMarketBase(c.marketA)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["marketOndo"],
        message: "Pick the same asset on both exchanges.",
      });
    }
    if (c.mode === HedgeMode.twoExchanges && c.marketB !== undefined && c.marketB.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["marketB"],
        message: "Leave empty: both exchanges use the same market.",
      });
    }
    if (dec(c.sliceUsdc).gt(c.sizeUsdc))
      ctx.addIssue({
        code: "custom",
        path: ["sliceUsdc"],
        message: "Must be at most the size per leg.",
      });
    if (c.holdMinMin > c.holdMaxMin)
      ctx.addIssue({
        code: "custom",
        path: ["holdMaxMin"],
        message: "Must be at least the minimum hold.",
      });
  });
export type HedgeConfig = z.infer<typeof hedgeConfigSchema>;

/** Hai market của bot theo thứ tự A, B (`two_exchanges`: chỉ `marketA`). */
export function hedgeMarkets(c: Pick<HedgeConfig, "marketA" | "marketB">): string[] {
  return c.marketB === undefined || c.marketB.length === 0 ? [c.marketA] : [c.marketA, c.marketB];
}

/** Số phần của một lượt vào (phần cuối là phần dư nếu `sizeUsdc` không chia hết). */
export function hedgeSliceCount(c: Pick<HedgeConfig, "sizeUsdc" | "sliceUsdc">): number {
  return dec(c.sizeUsdc).div(c.sliceUsdc).ceil().toNumber();
}

/**
 * Base + quote của một market Perps, bỏ hậu tố `.P` của Ondo: SoDEX `ETH-USD` và Ondo `ETH-USD.P` đều ra `ETH-USD`. null khi
 * không đọc được dạng `BASE-QUOTE`.
 */
export function hedgeMarketBase(market: string): string | null {
  const m = /^([A-Z0-9]+)-([A-Z0-9]+)(\.P)?$/.exec(market);
  return m === null ? null : `${m[1] ?? ""}-${m[2] ?? ""}`;
}

/** Một market có trên cả hai sàn, cho Hedge `two_exchanges`. */
export interface HedgeMarketPair {
  /** `BASE-QUOTE` chung. */
  asset: string;
  sodex: string;
  ondo: string;
}

/**
 * Ghép market SoDEX với market Ondo theo base asset (DEC-439, Q1): chỉ tài sản niêm yết trên cả hai sàn, cùng base và cùng
 * quote; không danh sách giữ tay. Một tài sản khớp nhiều hơn một market ở một bên thì không ghép (mơ hồ). Xếp theo `asset`.
 */
export function hedgePairMarkets(
  sodexMarkets: readonly string[],
  ondoMarkets: readonly string[],
): HedgeMarketPair[] {
  const group = (list: readonly string[]) => {
    const out = new Map<string, Set<string>>();
    for (const m of list) {
      const asset = hedgeMarketBase(m);
      if (asset === null) continue;
      const set = out.get(asset) ?? new Set<string>();
      set.add(m);
      out.set(asset, set);
    }
    return out;
  };
  const sodex = group(sodexMarkets);
  const ondo = group(ondoMarkets);
  const pairs: HedgeMarketPair[] = [];
  for (const [asset, s] of sodex) {
    const o = ondo.get(asset);
    if (o === undefined || s.size !== 1 || o.size !== 1) continue;
    pairs.push({ asset, sodex: [...s][0] ?? "", ondo: [...o][0] ?? "" });
  }
  return pairs.sort((a, b) => a.asset.localeCompare(b.asset));
}
