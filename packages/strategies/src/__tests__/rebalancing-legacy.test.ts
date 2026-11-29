import { describe, expect, it } from "vitest";

import type { StepContext, StrategyAction, StrategyEvent } from "../core/types";
import { rebalancing, type RebalancingState } from "../rebalancing";
import { rebalancingSchema, type RebalancingConfig } from "../rebalancing/schema";

// #615 PR1: config S6 cũ (bot tạo từ #613, v2.24.0, không có `buyPlan` / `dipWait`, chế độ threshold / schedule) phải chạy
// Y HỆT như trước. Snapshot được tạo trên code TRƯỚC khi mở rộng S6; code mới phải ra đúng các lệnh, câu Decisions và
// số dư từng bước. Mỗi kịch bản là một chuỗi sự kiện tất định; lệnh đặt ra được khớp theo luật `fillPlan` của kịch bản.

const rules = { tickSize: "0.01", stepSize: "0.0001", minQuantity: "0.0001", minNotional: "5" };
const ctx: StepContext = {
  botId: "bot-legacy",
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

/** `full`: khớp đủ ở giá đặt; `half`: khớp một nửa rồi `orderDone`; `none`: chỉ `orderDone`; `reject`. */
type FillMode = "full" | "half" | "none" | "reject" | "silent";

/** Chỉ giữ phần state có từ trước #615 (field mới thêm sau không nằm trong snapshot). */
function pick(s: RebalancingState) {
  return {
    phase: s.phase,
    holdings: s.holdings,
    cash: s.cash,
    fees: s.fees,
    pending: s.pending,
    pendingSince: s.pendingSince ?? null,
    rebalances: s.rebalances,
    lastRebalanceAt: s.lastRebalanceAt,
    round: s.round,
    building: s.building ?? null,
    resumes: s.resumes ?? 0,
  };
}

function run(
  c: RebalancingConfig,
  events: StrategyEvent[],
  fillPlan: (n: number) => FillMode,
): { trace: unknown[]; state: RebalancingState } {
  let s = rebalancing.initialState(c);
  const trace: unknown[] = [];
  const queue = [...events];
  let placed = 0;
  while (queue.length > 0) {
    const e = queue.shift();
    if (e === undefined) break;
    const out = rebalancing.step(c, s, e, ctx);
    s = out.state;
    trace.push({ event: e.type, at: e.at, actions: out.actions, state: pick(s) });
    const follow: StrategyEvent[] = [];
    for (const a of out.actions as StrategyAction[]) {
      if (a.type !== "place") continue;
      const mode = fillPlan(placed);
      placed += 1;
      const o = a.order;
      const price = o.price ?? "0";
      const fee = (q: string) => String(Number(price) * Number(q) * 0.0005);
      if (mode === "reject") {
        follow.push({ type: "orderReject", at: e.at, clOrdID: o.clOrdID, code: "-1" });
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
  return { trace, state: s };
}

const assets = [
  { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "60" },
  { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "30" },
  { asset: "USDC", weightPct: "10" },
];

const threshold = rebalancingSchema.parse({
  quoteAsset: "USDC",
  assets,
  rebalanceWhen: "threshold",
  thresholdPct: "5",
  investment: "1000",
  maxTradePct: "50",
  stopBelow: "500",
  takeProfitPct: "80",
});

const scheduled = rebalancingSchema.parse({
  quoteAsset: "USDC",
  assets,
  rebalanceWhen: "schedule",
  schedule: "weekly",
  timeZone: "Asia/Ho_Chi_Minh",
  investment: "1000",
  maxTradePct: "100",
});

const hourly = rebalancingSchema.parse({
  quoteAsset: "USDC",
  assets,
  rebalanceWhen: "schedule",
  scheduleHours: 6,
  investment: "800",
  maxTradePct: "100",
  initialBuy: "over_hours",
  initialBuyHours: 3,
});

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 30, 1, 0); // Thứ Hai 2026-11-30 08:00 Asia/Ho_Chi_Minh

function prices(at: number, nvda: string, aapl: string): StrategyEvent[] {
  return [tick(at, "vNVDA_vUSDC", nvda), tick(at + 1, "vAAPL_vUSDC", aapl)];
}

describe("S6 config cũ chạy y hệt trước #615", () => {
  it("threshold: All now, partial fills, drift rebalance, timeout, reject pause, resume, stop loss", () => {
    const events: StrategyEvent[] = [
      timer(T0, ["180", "181"], ["220", "221"]),
      ...prices(T0 + 10, "180.5", "220.5"),
      // Lần rebalance theo ngưỡng: NVDA tăng mạnh.
      ...prices(T0 + H, "260", "221"),
      timer(T0 + H + 60_000, ["259", "260"], ["220", "221"]),
      // Lệnh im lặng (không fill, không orderDone) rồi quá hạn 60 s.
      ...prices(T0 + 2 * H, "120", "300"),
      timer(T0 + 2 * H + 60_000, ["119", "120"], ["299", "300"]),
      timer(T0 + 2 * H + 120_000, ["119", "120"], ["299", "300"]),
      timer(T0 + 2 * H + 200_000, ["119", "120"], ["299", "300"]),
      // Lệnh bị từ chối → pause; resume rồi rebalance tiếp.
      ...prices(T0 + 3 * H, "200", "150"),
      timer(T0 + 3 * H + 60_000, ["199", "200"], ["149", "150"]),
      { type: "resumed", at: T0 + 4 * H, prices: { vNVDA_vUSDC: "205", vAAPL_vUSDC: "151" } },
      timer(T0 + 4 * H + 60_000, ["204", "205"], ["150", "151"]),
      // Giá sập: dưới stopBelow.
      ...prices(T0 + 5 * H, "40", "30"),
    ];
    const modes: FillMode[] = ["full", "half", "full", "full", "silent", "silent", "reject"];
    const { trace } = run(threshold, events, (n) => modes[n] ?? "full");
    expect(trace).toMatchSnapshot();
  });

  it("schedule weekly at 00:00 in the user's time zone", () => {
    const events: StrategyEvent[] = [
      ...prices(T0, "180", "220"),
      timer(T0 + 60_000, ["179", "180"], ["219", "220"]),
      ...prices(T0 + 24 * H, "200", "200"),
      timer(T0 + 24 * H + 60_000, ["199", "200"], ["199", "200"]),
      ...prices(T0 + 7 * 24 * H, "210", "190"),
      timer(T0 + 7 * 24 * H + 60_000, ["209", "210"], ["189", "190"]),
      timer(T0 + 7 * 24 * H + 180_000, ["209", "210"], ["189", "190"]),
    ];
    const { trace } = run(scheduled, events, () => "full");
    expect(trace).toMatchSnapshot();
  });

  it("Over N hours, then every-N-hours schedule, with a stale order book", () => {
    const events: StrategyEvent[] = [
      ...prices(T0, "180", "220"),
      timer(T0 + 60_000, ["179", "180"], ["219", "220"]),
      timer(T0 + H + 60_000, ["179", "180"], ["219", "220"]),
      // Sổ lệnh cũ (> 3 phút): phần 3 chờ.
      { type: "timer", at: T0 + 2 * H + 400_000 },
      timer(T0 + 2 * H + 460_000, ["185", "186"], ["210", "211"]),
      ...prices(T0 + 9 * H, "190", "200"),
      timer(T0 + 9 * H + 60_000, ["189", "190"], ["199", "200"]),
    ];
    const { trace, state } = run(hourly, events, (n) => (n === 1 ? "half" : "full"));
    expect(trace).toMatchSnapshot();
    expect(state.phase).toBe("running");
  });
});
