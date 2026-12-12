import { z } from "zod";

import { dec, Decimal, RoundMode, roundToStep, type DecimalInput } from "./money";
import { decimalStringSchema } from "./schemas";

// Pool Bot (`pool_maker`, DEC-446, chỉ role team, Ondo Perps). Treo lệnh post-only nhiều bậc gần giá giữa để nhận
// Liquidity Pool hằng tuần của Ondo; lệnh bị khớp là chi phí, không phải mục tiêu. Schema ở `@drift/shared` để API checks
// và web dùng chung (như Hedge). Kiểm tra cần dữ liệu market (tick, min notional, giá giữa) nằm ở `poolMarketIssues`, gọi
// với quy tắc market và giá giữa thật; schema chỉ kiểm phần không cần dữ liệu ngoài.

export const POOL_MAX_LEVELS = 3;
export const POOL_MAX_ORDERS_PER_LEVEL = 5;
/** Mỗi bậc đặt cùng số lệnh ở cả hai phía, nên số lệnh mỗi phía = tổng `orders` của các bậc. */
export const POOL_MAX_ORDERS_PER_SIDE = 10;
/** Lệnh con rải đều trong khoảng ± này (bps) quanh `bps` của bậc. */
export const POOL_CHILD_SPREAD_BPS = 1;
/** Ngoài khoảng này (bps từ giá giữa) Ondo không tính vào pool. */
export const POOL_MAX_BPS = 25;

export const POOL_LIMITS = {
  leverage: { min: 1, max: 20, default: 5 },
  orders: { min: 1, max: POOL_MAX_ORDERS_PER_LEVEL, default: 1 },
  refillsPerHour: { min: 1, max: 1000 },
  repriceBps: { max: "5", default: "1" },
  refreshSeconds: { min: 2, max: 60, default: 3 },
} as const;

export type PoolBandId = "b1" | "b2" | "b3";

/**
 * Dải thưởng của Ondo theo bps từ giá giữa, phần trăm pool của dải: 0–5 bps 85%, 6–10 bps 10%, 11–25 bps 5%. Biên tính
 * liên tục: b1 = [0, 5], b2 = (5, 10], b3 = (10, 25]. Ondo chưa nói cách tính phần lẻ giữa 5 và 6 bps [confirm].
 */
export const POOL_BANDS: readonly {
  band: PoolBandId;
  lo: number;
  hi: number;
  share: number;
  label: string;
}[] = [
  { band: "b1", lo: 0, hi: 5, share: 85, label: "0–5 bps" },
  { band: "b2", lo: 5, hi: 10, share: 10, label: "6–10 bps" },
  { band: "b3", lo: 10, hi: 25, share: 5, label: "11–25 bps" },
];

/** Dải chứa khoảng cách `bps` (từ giá giữa); null = ngoài pool (âm hoặc quá 25). */
export function poolBandOf(bps: DecimalInput): (typeof POOL_BANDS)[number] | null {
  const x = dec(bps);
  if (x.isNeg()) return null;
  return POOL_BANDS.find((b) => (b.lo === 0 ? x.gte(0) : x.gt(b.lo)) && x.lte(b.hi)) ?? null;
}

/** `bps` có nằm trong dải `band` không (cùng biên với `poolBandOf`). */
export function poolInBand(bps: DecimalInput, band: PoolBandId): boolean {
  return poolBandOf(bps)?.band === band;
}

/** bps danh nghĩa của từng lệnh con: 1 lệnh = đúng `bps`; n lệnh rải đều trên [bps − 1, bps + 1], từ trong ra ngoài. */
export function poolChildBps(bps: DecimalInput, orders: number): Decimal[] {
  const center = dec(bps);
  if (orders <= 1) return [center];
  const lo = center.sub(POOL_CHILD_SPREAD_BPS);
  const step = new Decimal(2 * POOL_CHILD_SPREAD_BPS).div(orders - 1);
  return Array.from({ length: orders }, (_, k) => lo.add(step.mul(k)));
}

/**
 * Giá của lệnh con ở `bps` từ giá giữa, làm tròn theo tick RA XA giá giữa (mua xuống, bán lên), luôn cách giá giữa ít nhất
 * một tick để không bao giờ đứng đúng giá giữa.
 */
export function poolChildPrice(
  mid: DecimalInput,
  bps: DecimalInput,
  side: "buy" | "sell",
  tickSize: DecimalInput,
): Decimal {
  const m = dec(mid);
  const off = m.mul(dec(bps)).div(10_000);
  const raw = side === "buy" ? m.sub(off) : m.add(off);
  const p = roundToStep(raw, tickSize, side === "buy" ? RoundMode.down : RoundMode.up);
  if (side === "buy" && p.gte(m)) return p.sub(tickSize);
  if (side === "sell" && p.lte(m)) return p.add(tickSize);
  return p;
}

/** Khoảng cách (bps) của `price` tới giá giữa. */
export function poolPriceBps(price: DecimalInput, mid: DecimalInput): Decimal {
  const m = dec(mid);
  return dec(price).sub(m).abs().div(m).mul(10_000);
}

const positive = (message = "Must be above 0.") =>
  decimalStringSchema.refine((v) => dec(v).gt(0), { message });

const intBetween = (min: number, max: number, message: string) =>
  z.number().int({ message }).min(min, { message }).max(max, { message });

/** Câu lỗi (chép từ prototype đã duyệt 2026-12-12, khối `pool.levels.errors`). */
export const POOL_MESSAGES = {
  outsidePool: "Mid ± bps must be above 0 and at most 25 to be in the pool.",
  orders: `Orders must be a whole number from 1 to ${String(POOL_MAX_ORDERS_PER_LEVEL)}.`,
  childOutside: (k: number, bps: string, band: string) =>
    `Order ${String(k)} would sit at ${bps} bps, outside ${band}. Move Mid ± bps or use fewer orders.`,
  tooMany: (n: number) =>
    `${String(n)} orders per side. The most is ${String(POOL_MAX_ORDERS_PER_SIDE)}: lower Orders on a level.`,
  /** Câu mới (P1, chờ PM duyệt): lệnh con dưới mức tối thiểu của sàn sau khi chia và làm tròn. */
  belowMinimum: (venue: string) =>
    `Each order is below the ${venue} minimum. Raise the size or use fewer orders.`,
} as const;

export const poolLevelSchema = z.object({
  /** Khoảng cách tâm của bậc tới giá giữa (bps), (0, 25]. */
  bps: decimalStringSchema.refine((v) => dec(v).gt(0) && dec(v).lte(POOL_MAX_BPS), {
    message: POOL_MESSAGES.outsidePool,
  }),
  /** Tổng USD treo phía mua của bậc, chia đều cho `orders` lệnh. */
  bidUsd: positive(),
  /** Tổng USD treo phía bán của bậc, chia đều cho `orders` lệnh. */
  askUsd: positive(),
  orders: intBetween(POOL_LIMITS.orders.min, POOL_LIMITS.orders.max, POOL_MESSAGES.orders).default(
    POOL_LIMITS.orders.default,
  ),
  /** Bậc bị khớp đủ số lần này trong một giờ (cửa sổ trượt) thì tạm nghỉ. Thiếu = không giới hạn. */
  refillsPerHour: intBetween(
    POOL_LIMITS.refillsPerHour.min,
    POOL_LIMITS.refillsPerHour.max,
    "Allowed 1–1000.",
  ).optional(),
});
export type PoolLevel = z.infer<typeof poolLevelSchema>;

export const poolMakerConfigSchema = z
  .object({
    /** Market Ondo Perps (chỉ Ondo, DEC-446). */
    market: z.string().min(1, { message: "Required." }),
    leverage: z
      .number()
      .int()
      .min(POOL_LIMITS.leverage.min, { message: "Allowed 1–20×." })
      .max(POOL_LIMITS.leverage.max, { message: "Allowed 1–20×." })
      .default(POOL_LIMITS.leverage.default),
    levels: z
      .array(poolLevelSchema)
      .min(1, { message: "Required." })
      .max(POOL_MAX_LEVELS, {
        message: `${String(POOL_MAX_LEVELS)} levels max`,
      }),
    /** Vị thế tối đa (USD, |vị thế| × giá giữa) tính chung mọi bậc. */
    maxInventoryUsd: positive(),
    /** Chi phí = phí + lỗ đã chốt + lỗ chưa chốt; 80% cảnh báo, 100% dừng (như Market Making). */
    costBudget: positive(),
    /** Lỗ chưa chốt trên vị thế chạm mức này thì dừng. Thiếu = chỉ dừng theo `costBudget`. */
    inventoryLossStop: positive().optional(),
    /** Giá chạy nhanh thì rút mọi lệnh mở, giữ lệnh đóng (như `pauseOnFastMoves` của Market Making). */
    pullOnFastMoves: z.boolean().default(true),
    /** Lệnh con lệch giá đích quá ngần này (bps của giá giữa) thì sửa giá; trong band và lệch ít hơn thì giữ nguyên. */
    repriceBps: decimalStringSchema
      .refine((v) => dec(v).gt(0) && dec(v).lte(POOL_LIMITS.repriceBps.max), {
        message: "Allowed above 0 and up to 5 bps.",
      })
      .default(POOL_LIMITS.repriceBps.default),
    refreshSeconds: intBetween(
      POOL_LIMITS.refreshSeconds.min,
      POOL_LIMITS.refreshSeconds.max,
      "Allowed 2–60 s.",
    ).default(POOL_LIMITS.refreshSeconds.default),
    onStop: z.enum(["close_inventory", "keep_position"]).default("close_inventory"),
  })
  .superRefine((c, ctx) => {
    const total = c.levels.reduce((n, l) => n + l.orders, 0);
    if (total > POOL_MAX_ORDERS_PER_SIDE)
      ctx.addIssue({ code: "custom", path: ["levels"], message: POOL_MESSAGES.tooMany(total) });
    // Lệnh con theo bps danh nghĩa (chưa làm tròn tick) phải nằm trong band của bậc; bản có tick ở `poolMarketIssues`.
    c.levels.forEach((l, i) => {
      const band = poolBandOf(l.bps);
      if (band === null) return;
      const kids = poolChildBps(l.bps, l.orders);
      const k = kids.findIndex((b) => !poolInBand(b, band.band));
      const bad = kids[k];
      if (bad !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["levels", i, "orders"],
          message: POOL_MESSAGES.childOutside(k + 1, bpsText(bad), band.label),
        });
    });
    if (c.inventoryLossStop !== undefined && !dec(c.inventoryLossStop).lt(c.costBudget))
      ctx.addIssue({
        code: "custom",
        path: ["inventoryLossStop"],
        message: "Must be below the budget.",
      });
  });
export type PoolMakerConfig = z.infer<typeof poolMakerConfigSchema>;

/** bps để hiện trong câu chữ: tối đa 2 chữ số thập phân. */
export function bpsText(bps: DecimalInput): string {
  return dec(bps).toDecimalPlaces(2).toString();
}

/** Quy tắc market tối thiểu cần để kiểm lệnh con (cùng field với `MarketRules` của `@drift/strategies`). */
export interface PoolMarketRules {
  tickSize: string;
  stepSize: string;
  minQuantity: string;
  minNotional: string;
}

/** Một lệnh con của một bậc, đã làm tròn giá theo tick và khối lượng theo bước size. */
export interface PoolChild {
  level: number;
  /** Thứ tự trong bậc, 0 = gần giá giữa nhất. */
  index: number;
  side: "buy" | "sell";
  /** bps danh nghĩa (trước khi làm tròn). */
  targetBps: Decimal;
  price: Decimal;
  /** bps thật sau khi làm tròn giá. */
  bps: Decimal;
  qty: Decimal;
  band: (typeof POOL_BANDS)[number];
  inBand: boolean;
  meetsMinimum: boolean;
}

/** Mọi lệnh con của một bậc ở giá giữa `mid`: giá làm tròn ra xa giá giữa, khối lượng = USD / số lệnh / giá, làm tròn xuống. */
export function poolLevelChildren(
  level: Pick<PoolLevel, "bps" | "bidUsd" | "askUsd" | "orders">,
  levelIndex: number,
  side: "buy" | "sell",
  mid: DecimalInput,
  rules: PoolMarketRules,
): PoolChild[] {
  const band = poolBandOf(level.bps);
  if (band === null) return [];
  const each = dec(side === "buy" ? level.bidUsd : level.askUsd).div(level.orders);
  return poolChildBps(level.bps, level.orders).map((targetBps, index) => {
    const price = poolChildPrice(mid, targetBps, side, rules.tickSize);
    const bps = poolPriceBps(price, mid);
    const qty = roundToStep(each.div(price), rules.stepSize, RoundMode.down);
    return {
      level: levelIndex,
      index,
      side,
      targetBps,
      price,
      bps,
      qty,
      band,
      inBand: poolInBand(bps, band.band),
      meetsMinimum:
        qty.gt(0) && qty.gte(rules.minQuantity) && price.mul(qty).gte(rules.minNotional),
    };
  });
}

export interface PoolIssue {
  path: (string | number)[];
  message: string;
}

/**
 * Kiểm cấu hình theo market thật (API checks, form): với tick và giá giữa hiện tại, mọi lệnh con cả hai phía phải nằm trong
 * band của bậc sau khi làm tròn ra xa giá giữa, và đạt mức tối thiểu của sàn. Rỗng = hợp lệ.
 */
export function poolMarketIssues(
  config: Pick<PoolMakerConfig, "levels">,
  rules: PoolMarketRules,
  mid: DecimalInput,
  venueName = "Ondo Perps",
): PoolIssue[] {
  const out: PoolIssue[] = [];
  config.levels.forEach((l, i) => {
    const kids = [
      ...poolLevelChildren(l, i, "buy", mid, rules),
      ...poolLevelChildren(l, i, "sell", mid, rules),
    ];
    const outside = kids.find((k) => !k.inBand);
    if (outside !== undefined)
      out.push({
        path: ["levels", i, "orders"],
        message: POOL_MESSAGES.childOutside(
          outside.index + 1,
          bpsText(outside.bps),
          outside.band.label,
        ),
      });
    for (const side of ["buy", "sell"] as const)
      if (kids.some((k) => k.side === side && !k.meetsMinimum))
        out.push({
          path: ["levels", i, side === "buy" ? "bidUsd" : "askUsd"],
          message: POOL_MESSAGES.belowMinimum(venueName),
        });
  });
  return out;
}
