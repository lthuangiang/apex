import { Decimal } from "@drift/shared";
import type {
  Candle,
  FeeSchedule,
  MarketRules,
  VbResearchOptions,
  VolumeFarmConfig,
} from "@drift/strategies";
import { z } from "zod";

import { simulate, simulateSeeds, WARMUP_MS } from "../vb-counter-trend/study";

// Tầng 1 nghiên cứu tín hiệu chọn LONG/SHORT của Volume Builder (#655, kế hoạch #650). Chạy ĐÚNG code `volumeFarm` qua
// `simulate` của #282 trên file nến JSON có sẵn (không DB, không REST, không lệnh thật), mỗi biến thể qua
// `VbResearchOptions.signalVariant` (engine thật không bao giờ đặt). Ngưỡng cố định theo kế hoạch, không tune.
//
// Đơn vị thống kê là NGÀY: khối 24 giờ tính lùi từ nến cuối của file (khối cũ nhất có thể ngắn hơn vì bỏ 3 giờ khởi động).
// cost/1M = −Σ net ÷ Σ volume hai chiều × 1e6 (DEC-318). Δcost/1M = biến thể − A, khoảng 95% bằng bootstrap theo ngày GHÉP
// CẶP (cùng tập ngày cho hai nhóm), sign test theo ngày. Thống kê dùng số thực (seed cố định); tiền gốc tính bằng Decimal.

export const DAY_MS = 86_400_000;
/** Số khối ngày tối đa của tầng 1 (dữ liệu công khai chỉ giữ ≈ 7 ngày). */
export const TIER1_DAYS = 7;
/** Tiêu chí loại (kế hoạch, mục "Chạy hai tầng" (a)). */
export const ELIM_COST_DAYS = 5;
export const ELIM_VOLUME_DROP = 0.3;
/** MTF-D rơi về luật M1 ở hơn tỷ lệ này: coi như chưa được kiểm tra. */
export const MTF_UNTESTED_FALLBACK = 0.8;
const BOOT_REPS = 2000;
const BOOT_SEED = 655;

export interface Tier1Variant {
  key: string;
  label: string;
  research: VbResearchOptions;
  /** Baseline ngẫu nhiên: số đồng xu (muối) gộp lại. */
  seeds?: number;
  /** Biến thể chính (tính tiêu chí loại) hay chỉ để báo độ nhạy / tham chiếu. */
  role: "main" | "baseline" | "sensitivity";
}

export const TIER1_VARIANTS: readonly Tier1Variant[] = [
  { key: "A", label: "A current", research: {}, role: "baseline" },
  { key: "M1", label: "M1", research: { signalVariant: "M1" }, role: "main" },
  { key: "M2", label: "M2", research: { signalVariant: "M2" }, role: "main" },
  { key: "DZ", label: "DZ", research: { signalVariant: "DZ" }, role: "main" },
  { key: "DZ+M1", label: "DZ + M1", research: { signalVariant: "DZ_M1" }, role: "main" },
  { key: "MTF-D", label: "MTF-D", research: { signalVariant: "MTF_D" }, role: "main" },
  { key: "MR", label: "MR", research: { signalVariant: "MR" }, role: "main" },
  {
    key: "R",
    label: "Random direction (3 seeds)",
    research: { randomDirection: true },
    seeds: 3,
    role: "baseline",
  },
  {
    key: "M1·r15",
    label: "M1, momentum r15",
    research: { signalVariant: "M1", momentum: "r15" },
    role: "sensitivity",
  },
  {
    key: "M1·t15",
    label: "M1, momentum t15",
    research: { signalVariant: "M1", momentum: "t15" },
    role: "sensitivity",
  },
  {
    key: "MTF-D·r15",
    label: "MTF-D, momentum r15",
    research: { signalVariant: "MTF_D", momentum: "r15" },
    role: "sensitivity",
  },
  {
    key: "MTF-D·t15",
    label: "MTF-D, momentum t15",
    research: { signalVariant: "MTF_D", momentum: "t15" },
    role: "sensitivity",
  },
];

// ── File vào ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const num = z.union([z.string(), z.number()]).transform(String);
const candleRow = z.tuple([z.number().int(), num, num, num, num, num]);
export const candleFileSchema = z.array(candleRow).min(1);

export function parseCandles(raw: unknown): Candle[] {
  return candleFileSchema
    .parse(raw)
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }))
    .sort((a, b) => a.t - b.t);
}

export const rulesFileSchema = z.record(
  z.string(),
  z.object({
    tickSize: z.string(),
    stepSize: z.string(),
    minQuantity: z.string(),
    minNotional: z.string(),
    makerFee: z.string(),
    takerFee: z.string(),
  }),
);

// ── Một ô của ma trận ────────────────────────────────────────────────────────────────────────────────────────────────

export interface Setting {
  sideways: boolean;
  fill: "through" | "touch";
}

export const settingName = (s: Setting) => `Sideways ${s.sideways ? "on" : "off"} · ${s.fill}`;

export interface DayCell {
  n: number;
  net: number;
  volume: number;
}

export interface CellResult {
  market: string;
  setting: Setting;
  variant: string;
  runs: number;
  hours: number;
  n: number;
  net: string;
  volume: string;
  /** Khối ngày: 0 = cũ nhất … TIER1_DAYS − 1 = mới nhất. */
  days: DayCell[];
  entryOrders: number;
  signalEntryOrders: number;
  mtfFallback: number;
  mtfFlip: number;
}

export interface CellInput {
  market: string;
  candles: readonly Candle[];
  rules: MarketRules;
  config: VolumeFarmConfig;
  fees: FeeSchedule;
  setting: Setting;
  variant: Tier1Variant;
}

/** Cửa sổ đếm lượt: sau 3 giờ khởi động tới nến cuối; khối ngày tính lùi từ cuối. */
export function studyWindow(candles: readonly Candle[]): { from: number; to: number } {
  const first = candles[0];
  const last = candles.at(-1);
  if (first === undefined || last === undefined) throw new Error("no candles");
  return { from: first.t + WARMUP_MS, to: last.t + 60_000 };
}

export function dayOf(at: number, to: number): number {
  return TIER1_DAYS - 1 - Math.floor((to - 1 - at) / DAY_MS);
}

export function runCell(i: CellInput): CellResult {
  const { from, to } = studyWindow(i.candles);
  const sim = {
    market: i.market,
    candles: i.candles,
    rules: i.rules,
    config: { ...i.config, sidewaysOnly: i.setting.sideways },
    fees: i.fees,
    research: i.variant.research,
    from,
    to,
    limitFill: i.setting.fill,
  };
  const r = i.variant.seeds === undefined ? simulate(sim) : simulateSeeds(sim, i.variant.seeds);
  const days: DayCell[] = Array.from({ length: TIER1_DAYS }, () => ({ n: 0, net: 0, volume: 0 }));
  let net = new Decimal(0);
  let volume = new Decimal(0);
  for (const t of r.trades) {
    net = net.add(t.net);
    volume = volume.add(t.volume);
    const d = days[dayOf(t.at, to)];
    if (d === undefined) continue;
    d.n += 1;
    d.net += t.net.toNumber();
    d.volume += t.volume.toNumber();
  }
  return {
    market: i.market,
    setting: i.setting,
    variant: i.variant.key,
    runs: r.runs,
    hours: (to - from) / 3_600_000,
    n: r.trades.length,
    net: net.toString(),
    volume: volume.toString(),
    days,
    entryOrders: r.entryOrders,
    signalEntryOrders: r.signalEntryOrders ?? 0,
    mtfFallback: r.mtfFallback ?? 0,
    mtfFlip: r.mtfFlip ?? 0,
  };
}

// ── Thống kê ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** cost/1M; volume 0 → null. */
export function costPerM(net: number, volume: number): number | null {
  return volume > 0 ? (-net / volume) * 1e6 : null;
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const quantile = (sorted: readonly number[], q: number) => {
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const a = sorted[lo] ?? Number.NaN;
  const b = sorted[hi] ?? Number.NaN;
  return a + (b - a) * (idx - lo);
};

export interface DeltaStats {
  /** cost/1M(biến thể) − cost/1M(A) trên cả kỳ (gộp lượt, không phải trung bình các ngày). */
  delta: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  /** Số ngày Δ ngày < 0 / > 0 trên số ngày cả hai nhóm đều có volume. */
  daysNeg: number;
  daysPos: number;
  daysBoth: number;
  /** Sign test hai phía (binomial p = 0.5) trên số ngày Δ ≠ 0. */
  signP: number | null;
}

/** p hai phía của sign test: k lần "âm" trên n ngày. */
export function signTestP(k: number, n: number): number | null {
  if (n === 0) return null;
  const choose = (a: number, b: number) => {
    let r = 1;
    for (let i = 1; i <= b; i += 1) r = (r * (a - b + i)) / i;
    return r;
  };
  const tail = (m: number) => {
    let s = 0;
    for (let i = 0; i <= m; i += 1) s += choose(n, i);
    return s / 2 ** n;
  };
  return Math.min(1, 2 * tail(Math.min(k, n - k)));
}

/** Δcost/1M (b − a) với khoảng 95% bootstrap ngày ghép cặp và sign test theo ngày. */
export function deltaCost(a: readonly DayCell[], b: readonly DayCell[]): DeltaStats {
  const sum = (xs: readonly DayCell[], f: (d: DayCell) => number) =>
    xs.reduce((s, d) => s + f(d), 0);
  const ca = costPerM(
    sum(a, (d) => d.net),
    sum(a, (d) => d.volume),
  );
  const cb = costPerM(
    sum(b, (d) => d.net),
    sum(b, (d) => d.volume),
  );
  const delta = ca === null || cb === null ? null : cb - ca;
  let daysNeg = 0;
  let daysPos = 0;
  let daysBoth = 0;
  const used: number[] = [];
  for (let d = 0; d < Math.max(a.length, b.length); d += 1) {
    const x = a[d];
    const y = b[d];
    if ((x?.volume ?? 0) > 0 || (y?.volume ?? 0) > 0) used.push(d);
    if (x === undefined || y === undefined || !(x.volume > 0) || !(y.volume > 0)) continue;
    daysBoth += 1;
    const dd = (costPerM(y.net, y.volume) ?? 0) - (costPerM(x.net, x.volume) ?? 0);
    if (dd < 0) daysNeg += 1;
    else if (dd > 0) daysPos += 1;
  }
  const signP = signTestP(daysNeg, daysNeg + daysPos);
  if (delta === null || used.length < 2)
    return { delta, ciLow: null, ciHigh: null, daysNeg, daysPos, daysBoth, signP };
  const next = rng(BOOT_SEED);
  const reps: number[] = [];
  for (let r = 0; r < BOOT_REPS; r += 1) {
    let na = 0;
    let va = 0;
    let nb = 0;
    let vb = 0;
    for (let k = used.length; k > 0; k -= 1) {
      const d = used[Math.floor(next() * used.length)] ?? 0;
      na += a[d]?.net ?? 0;
      va += a[d]?.volume ?? 0;
      nb += b[d]?.net ?? 0;
      vb += b[d]?.volume ?? 0;
    }
    const x = costPerM(na, va);
    const y = costPerM(nb, vb);
    if (x !== null && y !== null) reps.push(y - x);
  }
  reps.sort((p, q) => p - q);
  return {
    delta,
    ciLow: reps.length === 0 ? null : quantile(reps, 0.025),
    ciHigh: reps.length === 0 ? null : quantile(reps, 0.975),
    daysNeg,
    daysPos,
    daysBoth,
    signP,
  };
}

export const volumePerHour = (c: CellResult) =>
  c.hours > 0 && c.runs > 0 ? Number(c.volume) / c.runs / c.hours : null;

export interface MarketVerdict {
  costFail: boolean;
  volumeFail: boolean;
  volumeDrop: number | null;
  delta: DeltaStats;
}

/** Tiêu chí loại của một market: Δcost/1M > 0 ở ≥ 5 ngày, hoặc volume / giờ giảm > 30% so với A. */
export function marketVerdict(v: CellResult, a: CellResult): MarketVerdict {
  const delta = deltaCost(a.days, v.days);
  const va = volumePerHour(a);
  const vv = volumePerHour(v);
  const volumeDrop = va === null || vv === null || va === 0 ? null : 1 - vv / va;
  return {
    costFail: delta.daysPos >= ELIM_COST_DAYS,
    volumeFail: volumeDrop !== null && volumeDrop > ELIM_VOLUME_DROP,
    volumeDrop,
    delta,
  };
}

/** Loại trong một setting khi đa số market (> nửa) trượt tiêu chí phí, hoặc đa số market trượt tiêu chí volume. */
export function settingEliminated(vs: readonly MarketVerdict[]): {
  eliminated: boolean;
  costFails: number;
  volumeFails: number;
} {
  const costFails = vs.filter((v) => v.costFail).length;
  const volumeFails = vs.filter((v) => v.volumeFail).length;
  const majority = (k: number) => k * 2 > vs.length;
  return { eliminated: majority(costFails) || majority(volumeFails), costFails, volumeFails };
}
