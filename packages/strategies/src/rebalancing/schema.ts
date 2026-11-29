import { dec, sum } from "@drift/shared";
import { z } from "zod";

import { optionalPositive, percent, positiveDecimal } from "../common/schema";

/**
 * Kế hoạch mua theo lịch của Stock Index bản đầy đủ (#615, DEC-410): `buyCount` lần, mỗi lần `amountPerBuy`, lịch như
 * Recurring Buy (`nextRun`, múi giờ người dùng, DEC-61 / DEC-67). `investment` phải bằng `amountPerBuy × buyCount` để giới
 * hạn theo sổ lệnh (`maxPositionsOf`) và kiểm số dư không đổi.
 */
export const rebalancingBuyPlanSchema = z.object({
  amountPerBuy: positiveDecimal(),
  frequency: z.enum(["daily", "weekly", "monthly"]),
  /** 0 = Chủ nhật … 6 = Thứ bảy (weekly); thiếu = thứ Hai như `nextRun`. */
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  /** 1–28 (monthly); thiếu = ngày 1. */
  dayOfMonth: z.number().int().min(1).max(28).optional(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().min(1),
  buyCount: z.number().int().min(1, { message: "Must be 1 or more." }),
});
export type RebalancingBuyPlan = z.infer<typeof rebalancingBuyPlanSchema>;

// S6 Rebalancing (STRATEGIES.md). Danh sách tài sản gồm cả quote asset (ví dụ BTC 50 · ETH 30 · USDC 20).
// Mọi field của #615 đều tuỳ chọn: config cũ (không `buyPlan`, chế độ threshold / schedule) chạy y hệt trước.
export const rebalancingSchema = z
  .object({
    quoteAsset: z.enum(["USDC", "USDT"]),
    assets: z
      .array(
        z.object({
          asset: z.string().min(1),
          /** Market Spot của tài sản so với quote; bỏ trống với chính quote asset. */
          market: z.string().min(1).optional(),
          weightPct: percent(0, 100, "Weights must add up to 100%."),
        }),
      )
      .min(2, { message: "Allowed 2–10 assets." })
      .max(10, { message: "Allowed 2–10 assets." }),
    /**
     * `threshold` / `schedule` như cũ. `new_money` (chỉ cân bằng bằng tiền của các lần mua) và `never` (mỗi lần mua chia
     * theo tỷ trọng mục tiêu, không bao giờ bán) chỉ hợp lệ khi có `buyPlan` (#615).
     */
    rebalanceWhen: z.enum(["threshold", "schedule", "new_money", "never"]),
    /** Bắt buộc khi `rebalanceWhen = threshold`; form ẩn ô này ở chế độ schedule (UI_REVIEW G4). */
    thresholdPct: percent(1, 50, "Allowed 1–50%.").optional(),
    /** Chế độ schedule: chu kỳ lịch, chạy 00:00 theo `timeZone` (DEC-67). Weekly = thứ Hai, Monthly = ngày 1. */
    schedule: z.enum(["daily", "weekly", "monthly"]).optional(),
    timeZone: z.string().min(1).optional(),
    /** Chế độ schedule cũ: mỗi N giờ (DEC-36); chỉ dùng khi config không có `schedule`. */
    scheduleHours: z.number().int().min(1).max(720).default(24),
    investment: positiveDecimal(),
    maxTradePct: percent(1, 100, "Allowed 1–100%."),
    stopBelow: optionalPositive(),
    takeProfitPct: optionalPositive(),
    /** Initial buy (IMP-04, DEC-222): thiếu là All now (hành vi cũ). Over N hours: N phần bằng nhau, mỗi giờ một phần. */
    initialBuy: z.enum(["all_now", "over_hours"]).optional(),
    initialBuyHours: z
      .number()
      .int()
      .min(2, { message: "Allowed 2–72 hours." })
      .max(72, { message: "Allowed 2–72 hours." })
      .optional(),
    /** Mua theo lịch (#615). Thiếu = mua một lần lúc start như trước (All now / Over N hours). */
    buyPlan: rebalancingBuyPlanSchema.optional(),
    /** "Wait for a dip before each buy" (#615): chỉ khi có `buyPlan`; thiếu = tắt. */
    dipWait: z.boolean().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.buyPlan !== undefined) {
      if (!dec(c.buyPlan.amountPerBuy).mul(c.buyPlan.buyCount).eq(c.investment)) {
        ctx.addIssue({
          code: "custom",
          path: ["investment"],
          message: "Must equal amount per buy × number of buys.",
        });
      }
      if (c.initialBuy === "over_hours") {
        ctx.addIssue({
          code: "custom",
          path: ["initialBuy"],
          message: "Not available with a buy plan.",
        });
      }
    } else {
      if (c.rebalanceWhen === "new_money" || c.rebalanceWhen === "never") {
        ctx.addIssue({ code: "custom", path: ["rebalanceWhen"], message: "Needs a buy plan." });
      }
      if (c.dipWait === true) {
        ctx.addIssue({ code: "custom", path: ["dipWait"], message: "Needs a buy plan." });
      }
    }
    if (c.initialBuy === "over_hours" && c.initialBuyHours === undefined) {
      ctx.addIssue({ code: "custom", path: ["initialBuyHours"], message: "Required." });
    }
    if (c.rebalanceWhen === "threshold" && c.thresholdPct === undefined) {
      ctx.addIssue({ code: "custom", path: ["thresholdPct"], message: "Allowed 1–50%." });
    }
    if (!sum(c.assets.map((a) => a.weightPct)).eq(100)) {
      ctx.addIssue({ code: "custom", path: ["assets"], message: "Weights must add up to 100%." });
    }
    if (c.stopBelow !== undefined && dec(c.stopBelow).gte(c.investment)) {
      ctx.addIssue({
        code: "custom",
        path: ["stopBelow"],
        message: "Must be below the investment.",
      });
    }
    c.assets.forEach((a, i) => {
      if (a.asset !== c.quoteAsset && a.market === undefined) {
        ctx.addIssue({ code: "custom", path: ["assets", i, "market"], message: "Required." });
      }
    });
  });
export type RebalancingConfig = z.infer<typeof rebalancingSchema>;
