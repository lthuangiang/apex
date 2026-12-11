import {
  dec,
  DECIMAL_STRING_PATTERN,
  feeRateToPercent,
  HEDGE_FUNDING_TIE_PCT,
  HEDGE_LIMITS,
  hedgeConfigSchema,
  hedgeSliceCount,
  type HedgeConfig,
  type HedgeMarket,
  type HedgeSides,
} from "@drift/shared";

import { isRawZodMessage } from "../bots/field-errors";

// Logic thuần của form Hedge (S14, DEC-433; bản phác docs/mockups/hedge màn B, C): giá trị form ↔ config, kiểm tra theo
// `hedgeConfigSchema` của packages/shared, bảng "One round" và chiều của vòng tới. Không I/O.

/** Giá trị form: mọi ô là chuỗi người dùng gõ (tiền có thể có dấu phẩy nhóm nghìn). */
export interface HedgeFormValues {
  mode: "one_exchange" | "two_exchanges";
  venue: "sodex" | "ondo";
  marketA: string;
  marketB: string;
  /** Chỉ `two_exchanges`: market Ondo của cùng tài sản với `marketA` (DEC-439). */
  marketOndo: string;
  sides: HedgeSides;
  sizeUsdc: string;
  sliceUsdc: string;
  leverage: string;
  fillRetries: string;
  retryWaitSec: string;
  slPct: string;
  tpPct: string;
  holdMinMin: string;
  holdMaxMin: string;
  maxLossUsdc: string;
  targetVolumeUsdc: string;
  /** Tuỳ chọn (DEC-441): đóng vòng sớm khi hai leg cộng lại lãi ngần này USDC sau phí; trống = tắt. */
  earlyCloseUsdc: string;
  marginGuardPct: string;
  /** Chỉ `two_exchanges`: lệch giá tối đa giữa hai sàn (%) trước phần sau. */
  maxGapPct: string;
}

/** Ô người dùng gõ (thứ tự để kể tên ô còn thiếu). */
export const HEDGE_INPUT_KEYS = [
  "marketA",
  "marketB",
  "sizeUsdc",
  "sliceUsdc",
  "leverage",
  "fillRetries",
  "retryWaitSec",
  "maxGapPct",
  "slPct",
  "tpPct",
  "holdMinMin",
  "holdMaxMin",
  "maxLossUsdc",
  "targetVolumeUsdc",
  "marginGuardPct",
  "earlyCloseUsdc",
] as const;
export type HedgeInputKey = (typeof HEDGE_INPUT_KEYS)[number];

/** Mặc định của S14. Size, slice và max loss không có mặc định (người dùng tự nhập). */
export function emptyHedgeValues(): HedgeFormValues {
  return {
    mode: "one_exchange",
    venue: "sodex",
    marketA: "",
    marketB: "",
    marketOndo: "",
    sides: "funding",
    sizeUsdc: "",
    sliceUsdc: "",
    leverage: String(HEDGE_LIMITS.leverage.default),
    fillRetries: String(HEDGE_LIMITS.fillRetries.default),
    retryWaitSec: String(HEDGE_LIMITS.retryWaitSec.default),
    slPct: HEDGE_LIMITS.slPct.default,
    tpPct: HEDGE_LIMITS.tpPct.default,
    holdMinMin: String(HEDGE_LIMITS.holdMin.default),
    holdMaxMin: String(HEDGE_LIMITS.holdMax.default),
    maxLossUsdc: "",
    targetVolumeUsdc: "",
    earlyCloseUsdc: "",
    marginGuardPct: HEDGE_LIMITS.marginGuardPct.default,
    maxGapPct: HEDGE_LIMITS.maxGapPct.default,
  };
}

const clean = (v: string) => v.replace(/,/g, "").trim();
/** Số nguyên từ ô ("5" hay "5.0" đều là 5); không phải số nguyên thì trả NaN để schema báo lỗi đúng ô. */
const int = (v: string) => {
  const c = clean(v);
  if (!DECIMAL_STRING_PATTERN.test(c)) return Number.NaN;
  const d = dec(c);
  return d.isInteger() ? d.toNumber() : Number.NaN;
};

/** Config gửi api. Ô tuỳ chọn để trống thì bỏ khỏi config (Target volume trống = chạy tới khi dừng). */
export function hedgeToConfig(v: HedgeFormValues): Record<string, unknown> {
  const target = clean(v.targetVolumeUsdc);
  const early = clean(v.earlyCloseUsdc);
  const two = v.mode === "two_exchanges";
  return {
    mode: v.mode,
    // `two_exchanges` luôn SoDEX × Ondo: `venue` của config là sàn của leg A (SoDEX), không có market B; chiều theo giá.
    venue: two ? "sodex" : v.venue,
    marketA: v.marketA,
    ...(two ? { marketOndo: v.marketOndo, maxGapPct: clean(v.maxGapPct) } : { marketB: v.marketB }),
    sides: v.sides,
    sizeUsdc: clean(v.sizeUsdc),
    sliceUsdc: clean(v.sliceUsdc),
    leverage: int(v.leverage),
    fillRetries: int(v.fillRetries),
    retryWaitSec: int(v.retryWaitSec),
    slPct: clean(v.slPct),
    tpPct: clean(v.tpPct),
    holdMinMin: int(v.holdMinMin),
    holdMaxMin: int(v.holdMaxMin),
    maxLossUsdc: clean(v.maxLossUsdc),
    ...(target === "" ? {} : { targetVolumeUsdc: target }),
    ...(early === "" ? {} : { earlyCloseUsdc: early }),
    marginGuardPct: clean(v.marginGuardPct),
  };
}

/** Giá trị form từ config đã lưu (sửa bot / mở lại draft). */
export function hedgeFromConfig(config: Record<string, unknown>): HedgeFormValues {
  const base = emptyHedgeValues();
  const str = (k: keyof HedgeFormValues): string => {
    const x = config[k];
    return typeof x === "string" ? x : typeof x === "number" ? String(x) : base[k];
  };
  return {
    mode: config.mode === "two_exchanges" ? "two_exchanges" : "one_exchange",
    venue: config.venue === "ondo" ? "ondo" : "sodex",
    marketA: str("marketA"),
    marketB: str("marketB"),
    marketOndo: str("marketOndo"),
    sides:
      config.sides === "random" || config.sides === "fixed" || config.sides === "funding"
        ? config.sides
        : base.sides,
    sizeUsdc: str("sizeUsdc"),
    sliceUsdc: str("sliceUsdc"),
    leverage: str("leverage"),
    fillRetries: str("fillRetries"),
    retryWaitSec: str("retryWaitSec"),
    slPct: str("slPct"),
    tpPct: str("tpPct"),
    holdMinMin: str("holdMinMin"),
    holdMaxMin: str("holdMaxMin"),
    maxLossUsdc: str("maxLossUsdc"),
    targetVolumeUsdc: typeof config.targetVolumeUsdc === "string" ? config.targetVolumeUsdc : "",
    earlyCloseUsdc: typeof config.earlyCloseUsdc === "string" ? config.earlyCloseUsdc : "",
    marginGuardPct: str("marginGuardPct"),
    maxGapPct: str("maxGapPct"),
  };
}

export type HedgeParse =
  { ok: true; config: HedgeConfig } | { ok: false; errors: Partial<Record<string, string>> };

export interface HedgeParseText {
  /** Câu "Required." (i18n). */
  required: string;
  /** Câu khi ô có chữ nhưng không phải số hợp lệ ("Enter a valid value.", i18n). */
  invalid: string;
  /** Câu lỗi khi đòn bẩy vượt mức tối đa của một market (i18n). */
  leverageMax: (max: number, market: string) => string;
}

/**
 * Kiểm tra form bằng schema chung; lỗi theo field (key đầu của path), câu đầu tiên của mỗi field. `markets` (danh sách của
 * sàn) để kiểm đòn bẩy ≤ mức tối đa thấp hơn của hai leg ngay ở client; thiếu danh sách thì để api kiểm.
 */
export function parseHedge(
  v: HedgeFormValues,
  text: HedgeParseText,
  markets?: readonly HedgeMarket[],
): HedgeParse {
  const r = hedgeConfigSchema.safeParse(hedgeToConfig(v));
  const errors: Partial<Record<string, string>> = {};
  // Đòn bẩy ≤ min(maxLeverage) của hai leg (market không trả mức tối đa thì bỏ qua market đó).
  const lev = int(v.leverage);
  if (Number.isFinite(lev)) {
    const caps = (v.mode === "two_exchanges" ? [v.marketA, v.marketOndo] : [v.marketA, v.marketB])
      .map((m) => markets?.find((x) => x.market === m))
      .filter((m): m is HedgeMarket => m?.maxLeverage != null)
      .sort((x, y) => (x.maxLeverage ?? 0) - (y.maxLeverage ?? 0));
    const low = caps[0];
    if (low?.maxLeverage != null && lev > low.maxLeverage)
      errors.leverage = text.leverageMax(low.maxLeverage, low.market);
  }
  if (r.success)
    return Object.keys(errors).length === 0 ? { ok: true, config: r.data } : { ok: false, errors };
  for (const i of r.error.issues) {
    const k = String(i.path[0] ?? "");
    if (k === "" || errors[k] !== undefined) continue;
    // Câu mặc định của zod ("Expected a decimal string", "Invalid input: expected number…") không phải câu cho người dùng
    // (C6): ô trống → "Required.", ô có chữ không phải số → câu chung. Câu của spec ("Allowed 1–20.") giữ nguyên.
    if (!isRawZodMessage(i.message)) errors[k] = i.message;
    else {
      const typed = k in v ? v[k as keyof HedgeFormValues] : "";
      errors[k] = clean(typed) === "" ? text.required : text.invalid;
    }
  }
  // `superRefine` của schema chỉ chạy khi các field khác hợp lệ: báo ngay market còn trống.
  if (v.mode === "one_exchange" && v.marketB === "" && errors.marketB === undefined)
    errors.marketB = text.required;
  // Two exchanges: một ô Market (tài sản chung); lỗi `marketOndo` của schema hiện ở ô đó.
  if (v.mode === "two_exchanges") {
    if (v.marketA === "") errors.marketA ??= text.required;
    else if (errors.marketOndo !== undefined) errors.marketA ??= errors.marketOndo;
    delete errors.marketOndo;
  }
  return { ok: false, errors };
}

/** Số phần của một lượt vào; null khi size / slice chưa hợp lệ. */
export function sliceCountOf(v: Pick<HedgeFormValues, "sizeUsdc" | "sliceUsdc">): number | null {
  const size = clean(v.sizeUsdc);
  const slice = clean(v.sliceUsdc);
  if (!DECIMAL_STRING_PATTERN.test(size) || !DECIMAL_STRING_PATTERN.test(slice)) return null;
  if (dec(slice).lte(0) || dec(size).lte(0) || dec(slice).gt(size)) return null;
  return hedgeSliceCount({ sizeUsdc: size, sliceUsdc: slice });
}

export interface OneRound {
  /** Volume một vòng = size × 2 leg × (vào + ra). */
  volume: string;
  /** Phí nếu mọi lần khớp là maker / taker (phí sàn + builder fee); null khi thiếu phí của một market. */
  makerFees: string | null;
  takerFees: string | null;
  /** Số vòng để đạt Target volume; null khi không có target. */
  roundsToTarget: number | null;
}

/**
 * Bảng "One round" (bản phác màn B): công thức ghi rõ trong ghi chú dưới bảng. Mỗi leg khớp 2 lần size (vào + ra); phí
 * mỗi leg = 2 × size × (phí market + builder fee). Phí market thiếu thì phí là null ("Not available", quy tắc 1.8).
 */
export function oneRound(
  v: Pick<HedgeFormValues, "sizeUsdc" | "targetVolumeUsdc">,
  legs: readonly [
    Pick<HedgeMarket, "makerFee" | "takerFee"> | null,
    Pick<HedgeMarket, "makerFee" | "takerFee"> | null,
  ],
  /** Builder fee: một mức cho cả hai leg, hoặc theo leg (Two exchanges: chỉ leg SoDEX có builder fee, DEC-439 mục 5). */
  builderRate: number | readonly [number, number],
): OneRound | null {
  const size = clean(v.sizeUsdc);
  if (!DECIMAL_STRING_PATTERN.test(size) || dec(size).lte(0)) return null;
  const perLeg = dec(size).mul(2);
  const rates = typeof builderRate === "number" ? [builderRate, builderRate] : builderRate;
  const fees = (k: "makerFee" | "takerFee"): string | null => {
    let sum = dec("0");
    for (const [i, leg] of legs.entries()) {
      const rate = leg?.[k] ?? null;
      if (rate === null) return null;
      const builder = feeRateToPercent(rates[i] ?? 0).div(100);
      sum = sum.add(perLeg.mul(dec(rate).add(builder)));
    }
    return sum.toDecimalPlaces(2).toString();
  };
  const volume = perLeg.mul(2);
  const target = clean(v.targetVolumeUsdc);
  const roundsToTarget =
    DECIMAL_STRING_PATTERN.test(target) && dec(target).gt(0)
      ? dec(target).div(volume).ceil().toNumber()
      : null;
  return {
    volume: volume.toDecimalPlaces(2).toString(),
    makerFees: fees("makerFee"),
    takerFees: fees("takerFee"),
    roundsToTarget,
  };
}

/**
 * Leg Long của vòng tới, theo "Sides each round" (DEC-433). Follow funding: market funding thấp hơn; chênh dưới 0.001% hay
 * thiếu funding thì ngẫu nhiên lúc chạy (`undecided`). Random: ngẫu nhiên. Fixed: luôn Long A.
 */
export function nextLongLeg(
  sides: HedgeSides,
  fundingA: string | null,
  fundingB: string | null,
): { long: "A" | "B"; undecided: boolean } {
  if (sides === "fixed") return { long: "A", undecided: false };
  if (sides === "random" || fundingA === null || fundingB === null)
    return { long: "A", undecided: true };
  // Funding là tỷ lệ thô; ngưỡng hoà tính theo % (0.001% = 0.00001).
  const gapPct = dec(fundingA).minus(fundingB).abs().mul(100);
  if (gapPct.lt(HEDGE_FUNDING_TIE_PCT)) return { long: "A", undecided: true };
  return { long: dec(fundingA).lte(fundingB) ? "A" : "B", undecided: false };
}

/** Funding thô → "+0.0013%" / "−0.0009%" (4 chữ số lẻ như bản phác); null → null. */
export function fundingText(rate: string | null): string | null {
  if (rate === null) return null;
  const pct = dec(rate).mul(100).toDecimalPlaces(4);
  const body = pct.abs().toFixed(4);
  return pct.isZero() ? `${body}%` : `${pct.isNegative() ? "−" : "+"}${body}%`;
}

/** Phí thô → "0.012%" (bỏ số 0 thừa). */
export function feePctText(rate: string): string {
  return `${dec(rate).mul(100).toDecimalPlaces(4).toString()}%`;
}

/** Tỷ lệ "together" (0–1) → "91%". */
export function togetherText(together: string): string {
  return `${dec(together).mul(100).toDecimalPlaces(0).toString()}%`;
}

/** Lỗi theo field của api (`fieldErrors`: mảng câu) → câu đầu của mỗi field, cùng dạng với lỗi của form. */
export function firstErrors(fe: Record<string, string[]>): Partial<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(fe).flatMap(([k, v]) => (v[0] === undefined ? [] : [[k, v[0]]])),
  );
}

/**
 * Chiều của vòng tới ở Two exchanges (DEC-439): Short ở sàn có giá cao hơn, Long ở sàn kia; giá bằng nhau hoặc thiếu giá thì
 * chưa biết (engine bốc ngẫu nhiên lúc vào vòng). `bp` = chênh lệch theo giá thấp hơn, basis point, 1 chữ số lẻ.
 */
export function twoSides(
  sodex: string | null,
  ondo: string | null,
): { short: "sodex" | "ondo"; bp: string } | null {
  if (sodex === null || ondo === null) return null;
  const a = dec(sodex);
  const b = dec(ondo);
  if (!a.gt(0) || !b.gt(0) || a.eq(b)) return null;
  const low = a.lt(b) ? a : b;
  const bp = a.sub(b).abs().div(low).mul(10_000).toDecimalPlaces(1).toFixed(1);
  return { short: a.gt(b) ? "sodex" : "ondo", bp };
}
