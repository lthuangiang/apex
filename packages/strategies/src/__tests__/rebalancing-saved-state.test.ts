import { describe, expect, it } from "vitest";

import { rebalancing, type RebalancingState } from "../rebalancing";
import { rebalancingSchema } from "../rebalancing/schema";

import golden from "./fixtures/rebalancing-v2.24.1-saved-state.json";
import { ctx, drive, scenarios } from "./rebalancing-saved-state-scenarios";

// #615 / DEC-410: bot S6 đang chạy trên prod có state do v2.24.x lưu (jsonb, KHÔNG có khoá mới như reserve / buysDone /
// cost…). Sau khi deploy code mới, runner nạp đúng state đó rồi chạy tiếp. Fixture được sinh bằng chính code v2.24.1
// (tag `v2.24.1`): chạy kịch bản tới giữa vòng đời, lưu state qua JSON (như engine lưu), rồi chạy tiếp và ghi lại từng
// bước. Code hiện tại nạp state đã lưu đó phải ra đúng từng lệnh và số dư.
//
// Khác biệt cho phép duy nhất (đã duyệt, DEC-410 mục 9): lệnh bán kẹp về số token đang giữ. Các kịch bản dưới đây không
// có lệnh bán vượt holdings, nên phải khớp tuyệt đối.

interface GoldenScenario {
  name: string;
  saved: unknown;
  placed: number;
  golden: unknown[];
  end: unknown;
}

/** Chỉ so phần state có từ v2.24.x. */
const pick = (x: unknown) => {
  const s = x as RebalancingState;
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
};

const NEW_KEYS = [
  "reserve",
  "buysDone",
  "nextBuyAt",
  "dip",
  "buyRound",
  "followBuys",
  "emptyBooks",
  "cost",
  "realized",
];

describe("S6: state saved by v2.24.1, loaded mid-life by the current code", () => {
  const data = golden as GoldenScenario[];

  it("fixture covers pending orders, paused, resumed and a weekly schedule, with no new state keys", () => {
    expect(data.map((d) => d.name)).toEqual(scenarios.map((s) => s.name));
    for (const d of data) {
      const keys = Object.keys(d.saved as Record<string, unknown>);
      expect(keys.filter((k) => NEW_KEYS.includes(k))).toEqual([]);
    }
    const byName = Object.fromEntries(data.map((d) => [d.name, d.saved as RebalancingState]));
    expect(Object.keys(byName["threshold-pending-orders"]?.pending ?? {}).length).toBeGreaterThan(
      0,
    );
    expect(byName["threshold-paused"]?.phase).toBe("halted");
    expect(byName["threshold-resumed"]?.resumes).toBeGreaterThan(0);
  });

  for (const sc of scenarios) {
    it(`${sc.name}: every order, Decision and balance matches v2.24.1`, () => {
      const d = data.find((x) => x.name === sc.name);
      expect(d).toBeDefined();
      if (d === undefined) return;
      const c = rebalancingSchema.parse(sc.config);
      const step = (s: unknown, e: Parameters<typeof rebalancing.step>[2]) =>
        rebalancing.step(c, s as RebalancingState, e, ctx) as never;
      const saved: unknown = JSON.parse(JSON.stringify(d.saved));
      const tail = drive(step, saved, sc.events.slice(sc.splitAt), sc.modes, pick, d.placed);
      expect(tail.trace).toEqual(d.golden);
      expect(pick(tail.state)).toEqual(d.end);
    });
  }
});
