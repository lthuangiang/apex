import { describe, expect, it } from "vitest";

import { runBacktest, type Candle } from "../backtest/run";
import type {
  MinuteCandle,
  StepContext,
  StrategyAction,
  StrategyEvent,
  VbResearchOptions,
} from "../core/types";
import { volumeFarm, type VolumeFarmState } from "../volume-farm";
import {
  momentum15,
  mrBreakout,
  mrConfirmed,
  signalVariantGate,
  variantFeatures,
  type VbVariantInput,
} from "../volume-farm/research";
import { volumeFarmSchema, type VolumeFarmConfig } from "../volume-farm/schema";
import { validCandles } from "../volume-farm/signal";

// #655: biến thể chọn LONG/SHORT chỉ cho công cụ nghiên cứu (tầng 1 của #650). Không có `ctx.vbResearch.signalVariant`
// thì chuỗi hành động phải y hệt bot thật.

const T0 = Date.parse("2026-12-01T03:00:00Z");

interface Bar {
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

/** Nến 1 phút đã đóng, nến cuối đóng đúng lúc T0. */
function bars(list: readonly Bar[]): MinuteCandle[] {
  return list.map((b, i) => ({
    t: T0 - (list.length - i) * 60_000,
    o: String(b.o),
    h: String(b.h),
    l: String(b.l),
    c: String(b.c),
    v: String(b.v ?? 10),
  }));
}

/** Nến từ chuỗi close: mở = close trước, râu ± 0.2. */
function fromCloses(closes: readonly number[]): Bar[] {
  return closes.map((c, i) => {
    const o = closes[i - 1] ?? c;
    return { o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c };
  });
}

const line = (from: number, to: number, n: number) =>
  Array.from({ length: n }, (_, i) => from + ((to - from) * (i + 1)) / n);

/** Lên 100 → 110 trong 45 nến, rồi rơi về 104 trong 15 nến: range ≈ 99.8–110.2, đà 15 phút âm rõ. */
const FALL = bars(fromCloses([100, ...line(100, 110, 44), ...line(110, 104, 15)]));
/** Đi ngang quanh 105 (đà trung tính). */
const FLAT = bars(
  fromCloses(Array.from({ length: 61 }, (_, i) => 105 + (i % 2 === 0 ? 0.05 : -0.05))),
);

const gate = (over: Partial<VbVariantInput>) =>
  signalVariantGate({
    variant: "M1",
    measure: "r16",
    candles: FALL,
    at: T0,
    price: 104,
    direction: "long",
    score: 0.6,
    regime: "SIDEWAY",
    ...over,
  });

describe("momentum15 measures", () => {
  it("r16, r15 and t15 use the closes 16, 15 and the mean of 17..13 candles back", () => {
    const ks = validCandles(
      bars(Array.from({ length: 40 }, (_, k) => ({ o: k, h: k + 1, l: k + 0.5, c: k + 1 }))),
      T0,
    );
    // close của K[j] = j + 1; n = 40.
    expect(momentum15(ks, 100, "r16")).toBe(100 - 25);
    expect(momentum15(ks, 100, "r15")).toBe(100 - 26);
    expect(momentum15(ks, 100, "t15")).toBe(100 - 26);
    expect(momentum15(ks.slice(0, 16), 100, "t15")).toBeNull();
  });
});

describe("variantFeatures", () => {
  it("measures pos in the 60-candle range and x per side", () => {
    const ks = validCandles(FALL, T0);
    const long = variantFeatures(ks, 104, "long", "r16");
    const short = variantFeatures(ks, 104, "short", "r16");
    expect(long?.pos).toBeCloseTo((104 - 99.8) / (110.2 - 99.8), 6);
    expect(long?.x).toBeCloseTo(1 - (long?.pos ?? 0), 9);
    expect(short?.x).toBeCloseTo(long?.pos ?? 0, 9);
    expect(long?.momentumClass).toBe("counter");
    expect(short?.momentumClass).toBe("with");
    expect(variantFeatures(validCandles(FLAT, T0), 105, "long", "r16")?.momentumClass).toBe(
      "neutral",
    );
    expect(variantFeatures(ks.slice(-59), 104, "long", "r16")).toBeNull();
  });
});

describe("signalVariantGate", () => {
  it("M1 skips a counter-move entry mid-range only", () => {
    expect(gate({}).action).toBe("skip");
    expect(gate({ direction: "short" }).action).toBe("keep");
    // Long gần đáy range (x > 0.75): ngoài vùng của M1.
    expect(gate({ price: 101 }).action).toBe("keep");
    expect(gate({ variant: "M1", candles: FLAT, price: 105 }).action).toBe("keep");
  });

  it("M2 skips every counter-move entry below x 0.75", () => {
    expect(gate({ variant: "M2" }).action).toBe("skip");
    expect(gate({ variant: "M2", price: 107 }).action).toBe("skip");
    expect(gate({ variant: "M2", price: 101 }).action).toBe("keep");
    expect(gate({ variant: "M2", direction: "short" }).action).toBe("keep");
  });

  it("DZ skips scores within 0.05 of 0.5; DZ_M1 adds the M1 rule", () => {
    expect(gate({ variant: "DZ", score: 0.52 })).toMatchObject({
      action: "skip",
      code: "RESEARCH_DZ",
    });
    expect(gate({ variant: "DZ", score: 0.47 }).action).toBe("skip");
    expect(gate({ variant: "DZ", score: 0.56 }).action).toBe("keep");
    expect(gate({ variant: "DZ_M1", score: 0.56 })).toMatchObject({
      action: "skip",
      code: "RESEARCH_DZ_M1",
    });
    expect(gate({ variant: "DZ_M1", score: 0.56, direction: "short" }).action).toBe("keep");
  });

  it("MTF-D flips a counter-move entry, keeps a with-move one, and falls back to M1 when neutral", () => {
    expect(gate({ variant: "MTF_D" })).toMatchObject({ action: "flip", direction: "short" });
    // Hướng mới bị bộ chặn ngược xu hướng cấm (short trong TREND_UP, score > 0.30): bỏ lượt.
    expect(gate({ variant: "MTF_D", regime: "TREND_UP" }).action).toBe("skip");
    expect(gate({ variant: "MTF_D", direction: "short" })).toMatchObject({
      action: "keep",
      m1Fallback: false,
    });
    // Short cùng đà nhưng ở đáy range (x < 0.25): bỏ lượt.
    expect(gate({ variant: "MTF_D", direction: "short", price: 100.5 }).action).toBe("skip");
    // Long ngược đà ở đáy range: short mới có x = pos < 0.25 → bỏ lượt.
    expect(gate({ variant: "MTF_D", price: 100.5 }).action).toBe("skip");
    expect(gate({ variant: "MTF_D", candles: FLAT, price: 105 })).toMatchObject({
      action: "keep",
      m1Fallback: true,
    });
  });

  it("MR needs the edge of a healthy range, a reversal candle and no breakout", () => {
    // Dao động 100–104 (range ≈ 8 × ATR), giá về đáy, nến cuối râu dưới dài đóng cao.
    const zig = Array.from({ length: 59 }, (_, i) => 102 + 2 * Math.sin(i / 3));
    const base = fromCloses(zig);
    const hammer: Bar = { o: 100.6, h: 100.9, l: 99.9, c: 100.8 };
    const ok = bars([...base, hammer]);
    const ks = validCandles(ok, T0);
    expect(mrConfirmed(ks, "long")).toBe(true);
    expect(mrBreakout(ks)).toBe(false);
    const mr = (candles: MinuteCandle[], direction: "long" | "short", price: number) =>
      gate({ variant: "MR", candles, direction, price });
    expect(mr(ok, "long", 100.8).action).toBe("keep");
    // Short ở đáy: không ở mép có lợi.
    expect(mr(ok, "short", 100.8).action).toBe("skip");
    // Không có nến xác nhận.
    const plain = bars([...base, { o: 100.9, h: 101, l: 100.6, c: 100.7 }]);
    expect(mr(plain, "long", 100.7)).toMatchObject({
      action: "skip",
      why: expect.stringMatching(/no reversal candle/) as unknown,
    });
    // Breakout có volume trong 15 phút: thêm 75 nến để đủ cửa sổ 60 nến trước nến breakout.
    const long = fromCloses(Array.from({ length: 80 }, (_, i) => 102 + 2 * Math.sin(i / 3)));
    const brk = long.map((b, i) => (i === 70 ? { o: b.o, h: 105, l: b.l, c: 104.8, v: 50 } : b));
    const withBrk = bars([...brk, hammer]);
    expect(mrBreakout(validCandles(withBrk, T0))).toBe(true);
    expect(mr(withBrk, "long", 100.8)).toMatchObject({
      action: "skip",
      why: expect.stringMatching(/breakout/) as unknown,
    });
    // Range quá hẹp so với ATR (đi ngang sát): không khoẻ.
    expect(mr(FLAT, "long", 104.76)).toMatchObject({
      action: "skip",
      why: expect.stringMatching(/3–12 × ATR/) as unknown,
    });
  });

  it("skips when the range cannot be measured", () => {
    expect(gate({ candles: FALL.slice(-30) }).action).toBe("skip");
    expect(gate({ price: null }).action).toBe("skip");
  });
});

// --- trong engine -------------------------------------------------------------------------------------------------

const ctx: StepContext = {
  botId: "vf-bot",
  version: 1,
  rules: {
    "BTC-USD": { tickSize: "0.1", stepSize: "0.0001", minQuantity: "0.0001", minNotional: "10" },
  },
  feeRate: "0.00012",
};
const withR = (r: VbResearchOptions): StepContext => ({ ...ctx, vbResearch: r });
const cfg = (over: Partial<Record<string, unknown>> = {}): VolumeFarmConfig =>
  volumeFarmSchema.parse({
    market: "BTC-USD",
    leverage: 20,
    marginMode: "cross",
    orderSizeMinUsd: "100",
    orderSizeMaxUsd: "200",
    minHoldSecs: 120,
    maxHoldSecs: 180,
    cooldownSecs: 30,
    maxLoss: "20",
    maxSpreadBps: "200",
    ...over,
  });

/** Giá lớn hơn để lệnh 100–200 USDC đạt tối thiểu; cùng hình dạng FALL. */
const BIG = FALL.map((k) => ({
  ...k,
  o: String(Number(k.o) * 1000),
  h: String(Number(k.h) * 1000),
  l: String(Number(k.l) * 1000),
  c: String(Number(k.c) * 1000),
}));
const timer = (cs: MinuteCandle[]): StrategyEvent => ({
  type: "timer",
  at: T0,
  market: {
    market: "BTC-USD",
    candles: cs,
    book: { bid: "104000", ask: "104000.1", bidNotional: "500000", askNotional: "500000" },
  },
});
const sideOf = (a: readonly StrategyAction[]) =>
  a.find((x): x is Extract<StrategyAction, { type: "place" }> => x.type === "place")?.order.side ??
  null;

describe("volume farm with a signal variant (#655)", () => {
  const c = cfg();
  const plain = volumeFarm.step(c, volumeFarm.initialState(c), timer(BIG), ctx);
  const signal = sideOf(plain.actions);

  it("no variant, or a momentum measure alone, is exactly the live behaviour", () => {
    expect(volumeFarm.step(c, volumeFarm.initialState(c), timer(BIG), withR({}))).toEqual(plain);
    expect(
      volumeFarm.step(c, volumeFarm.initialState(c), timer(BIG), withR({ momentum: "t15" })),
    ).toEqual(plain);
  });

  it("applies the variant on the final direction and exempts balancing entries", () => {
    expect(signal).not.toBeNull();
    const dir = signal === "buy" ? "long" : "short";
    const expected = gate({ variant: "MTF_D", candles: BIG, price: 104000.05, direction: dir });
    const r = volumeFarm.step(
      c,
      volumeFarm.initialState(c),
      timer(BIG),
      withR({ signalVariant: "MTF_D" }),
    );
    if (expected.action === "flip") {
      expect(sideOf(r.actions)).toBe(expected.direction === "long" ? "buy" : "sell");
      const log = r.actions.find((a) => a.type === "log");
      expect(log?.type === "log" ? log.why : "").toMatch(/Research MTF-D: flipped/);
    } else if (expected.action === "skip") {
      expect(sideOf(r.actions)).toBeNull();
      expect(r.state.lastSkip).toBe("RESEARCH_MTF_D");
    } else expect(sideOf(r.actions)).toBe(signal);

    // Lượt cân: không qua cổng của biến thể.
    const start: VolumeFarmState = { ...volumeFarm.initialState(c), netExposure: "-300" };
    const bal = volumeFarm.step(c, start, timer(BIG), withR({ signalVariant: "M2" }));
    expect(sideOf(bal.actions)).toBe("buy");
  });
});

describe("full backtest (#655)", () => {
  const ks: Candle[] = [];
  let p = 80_000;
  const start = Date.parse("2026-11-01T00:00:00Z");
  for (let i = 0; i < 600; i += 1) {
    const drift = i < 200 ? 0.0002 : i < 400 ? -0.0002 : 0;
    const wave = Math.sin(i / 7) * 0.0006;
    const o = p;
    const cl = p * (1 + drift + wave);
    ks.push({
      t: start + i * 60_000,
      o: o.toFixed(1),
      h: (Math.max(o, cl) * 1.0004).toFixed(1),
      l: (Math.min(o, cl) * 0.9996).toFixed(1),
      c: cl.toFixed(1),
      v: String(5 + (i % 11)),
    });
    p = cl;
  }
  const base = {
    module: volumeFarm,
    markets: {
      "BTC-USD": {
        engine: "perps" as const,
        candles: ks,
        rules: { tickSize: "0.1", stepSize: "0.0001", minQuantity: "0.0001", minNotional: "10" },
      },
    },
    funding: {},
    fees: {
      spot: { maker: "0.00035", taker: "0.00065" },
      perps: { maker: "0.00012", taker: "0.0004" },
      builder: "0.00005",
    },
    slippage: "0.0005",
    intervalMs: 60_000,
    capital: "10000",
    snapshotCandles: 120,
  };

  it("is unchanged without a variant and changes with each variant", () => {
    const config = cfg({ maxLoss: "100000", maxSpreadBps: "10" });
    const live = runBacktest({ ...base, config });
    expect(live.fills.length).toBeGreaterThan(10);
    const none = runBacktest({ ...base, config, vbResearch: { momentum: "r15" } });
    expect(none.actions).toEqual(live.actions);
    expect(none.fills).toEqual(live.fills);
    for (const v of ["M1", "M2", "DZ", "MTF_D", "MR"] as const) {
      const r = runBacktest({ ...base, config, vbResearch: { signalVariant: v } });
      expect([v, r.fills]).not.toEqual([v, live.fills]);
    }
  }, 60_000);
});
