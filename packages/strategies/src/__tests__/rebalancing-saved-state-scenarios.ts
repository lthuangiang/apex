// Shared by the generator (run on v2.24.1 code) and the test (run on current code). Pure data + a deterministic driver.
import type { StepContext, StrategyEvent } from "../core/types";

export const rules = {
  tickSize: "0.01",
  stepSize: "0.0001",
  minQuantity: "0.0001",
  minNotional: "5",
};
export const ctx: StepContext = {
  botId: "bot-legacy-saved",
  version: 1,
  feeRate: "0.0005",
  rules: { vNVDA_vUSDC: rules, vAAPL_vUSDC: rules },
};

const book = (bid: string, ask: string) => ({
  bid,
  ask,
  bidNotional: "50000",
  askNotional: "50000",
});
const timer = (at: number, nvda: [string, string], aapl: [string, string]): StrategyEvent => ({
  type: "timer",
  at,
  books: { vNVDA_vUSDC: book(...nvda), vAAPL_vUSDC: book(...aapl) },
});
const tick = (at: number, market: string, price: string): StrategyEvent => ({
  type: "tick",
  at,
  market,
  price,
});
const prices = (at: number, nvda: string, aapl: string): StrategyEvent[] => [
  tick(at, "vNVDA_vUSDC", nvda),
  tick(at + 1, "vAAPL_vUSDC", aapl),
];

export type FillMode = "full" | "half" | "none" | "reject" | "silent";

const assets = [
  { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "60" },
  { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "30" },
  { asset: "USDC", weightPct: "10" },
];

export const thresholdConfig = {
  quoteAsset: "USDC",
  assets,
  rebalanceWhen: "threshold",
  thresholdPct: "5",
  investment: "1000",
  maxTradePct: "50",
  stopBelow: "500",
  takeProfitPct: "80",
};
export const scheduleConfig = {
  quoteAsset: "USDC",
  assets,
  rebalanceWhen: "schedule",
  schedule: "weekly",
  timeZone: "Asia/Ho_Chi_Minh",
  investment: "1000",
  maxTradePct: "100",
};

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 30, 1, 0);

export interface Scenario {
  name: string;
  config: Record<string, unknown>;
  events: StrategyEvent[];
  modes: FillMode[];
  /** Index (exclusive) in `events` where the bot state is "saved" (as v2.24 persisted it) and the new code takes over. */
  splitAt: number;
}

const thresholdEvents: StrategyEvent[] = [
  timer(T0, ["180", "181"], ["220", "221"]),
  ...prices(T0 + 10, "180.5", "220.5"),
  ...prices(T0 + H, "260", "221"),
  timer(T0 + H + 60_000, ["259", "260"], ["220", "221"]),
  ...prices(T0 + 2 * H, "120", "300"),
  timer(T0 + 2 * H + 60_000, ["119", "120"], ["299", "300"]), // index 8: silent orders now pending
  timer(T0 + 2 * H + 120_000, ["119", "120"], ["299", "300"]),
  timer(T0 + 2 * H + 200_000, ["119", "120"], ["299", "300"]),
  ...prices(T0 + 3 * H, "200", "150"),
  timer(T0 + 3 * H + 60_000, ["199", "200"], ["149", "150"]), // reject -> paused
  { type: "resumed", at: T0 + 4 * H, prices: { vNVDA_vUSDC: "205", vAAPL_vUSDC: "151" } }, // index 14
  timer(T0 + 4 * H + 60_000, ["204", "205"], ["150", "151"]),
  ...prices(T0 + 5 * H, "210", "140"),
  timer(T0 + 5 * H + 60_000, ["209", "210"], ["139", "140"]),
  ...prices(T0 + 6 * H, "40", "30"),
];
const thresholdModes: FillMode[] = ["full", "half", "full", "full", "silent", "silent", "reject"];

const scheduleEvents: StrategyEvent[] = [
  ...prices(T0, "180", "220"),
  timer(T0 + 60_000, ["179", "180"], ["219", "220"]),
  ...prices(T0 + 24 * H, "200", "200"),
  timer(T0 + 24 * H + 60_000, ["199", "200"], ["199", "200"]), // index 5
  ...prices(T0 + 7 * 24 * H, "210", "190"),
  timer(T0 + 7 * 24 * H + 60_000, ["209", "210"], ["189", "190"]),
  timer(T0 + 7 * 24 * H + 180_000, ["209", "210"], ["189", "190"]),
  ...prices(T0 + 14 * 24 * H, "190", "215"),
  timer(T0 + 14 * 24 * H + 60_000, ["189", "190"], ["214", "215"]),
];

export const scenarios: Scenario[] = [
  // Saved while two orders are still pending (no fill, no orderDone yet), holdings already bought.
  {
    name: "threshold-pending-orders",
    config: thresholdConfig,
    events: thresholdEvents,
    modes: thresholdModes,
    splitAt: 9,
  },
  // Saved while paused after an order reject, before Resume.
  {
    name: "threshold-paused",
    config: thresholdConfig,
    events: thresholdEvents,
    modes: thresholdModes,
    splitAt: 14,
  },
  // Saved right after Resume.
  {
    name: "threshold-resumed",
    config: thresholdConfig,
    events: thresholdEvents,
    modes: thresholdModes,
    splitAt: 15,
  },
  // Weekly schedule saved mid-week, between two scheduled rebalances.
  {
    name: "schedule-mid-week",
    config: scheduleConfig,
    events: scheduleEvents,
    modes: [],
    splitAt: 6,
  },
];

type Step = (
  s: unknown,
  e: StrategyEvent,
) => { actions: { type: string; order?: Record<string, unknown> }[]; state: unknown };

/**
 * Deterministic driver: steps every event, turns each `place` into fill / orderDone / reject events per `modes`.
 * Returns the per-step trace from `from` on, the state at the end, and the fill counter (so a continuation keeps it).
 */
export function drive(
  step: Step,
  start: unknown,
  events: StrategyEvent[],
  modes: FillMode[],
  pick: (s: unknown) => unknown,
  placedStart = 0,
): { trace: unknown[]; state: unknown; placed: number } {
  let s = start;
  const trace: unknown[] = [];
  const queue = [...events];
  let placed = placedStart;
  while (queue.length > 0) {
    const e = queue.shift();
    if (e === undefined) break;
    const out = step(s, e);
    s = out.state;
    trace.push({ event: e.type, at: e.at, actions: out.actions, state: pick(s) });
    const follow: StrategyEvent[] = [];
    for (const a of out.actions) {
      if (a.type !== "place" || a.order === undefined) continue;
      const mode = modes[placed] ?? "full";
      placed += 1;
      const o = a.order as { clOrdID: string; price?: string; quantity: string };
      const price = o.price ?? "0";
      const fee = (q: string) => String(Number(price) * Number(q) * 0.0005);
      if (mode === "reject") {
        follow.push({
          type: "orderReject",
          at: e.at,
          clOrdID: o.clOrdID,
          code: "-1",
        });
        continue;
      }
      if (mode === "silent") continue;
      if (mode === "full" || mode === "half") {
        const q = mode === "full" ? o.quantity : String(Number(o.quantity) / 2);
        follow.push({
          type: "fill",
          at: e.at,
          clOrdID: o.clOrdID,
          price,
          quantity: q,
          fee: fee(q),
        });
      }
      if (mode !== "full") follow.push({ type: "orderDone", at: e.at, clOrdID: o.clOrdID });
    }
    queue.unshift(...follow);
  }
  return { trace, state: s, placed };
}
