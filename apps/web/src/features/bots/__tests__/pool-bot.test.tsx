// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { poolMakerConfigSchema, type PoolStatus } from "@drift/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import {
  PoolAgentCard,
  planOf,
  poolLevelIssue,
  poolOrdersPerSide,
  poolTagOf,
  withPlan,
} from "../components/pool";
import { PoolCard } from "../components/pool-card";
import { PoolGate } from "../components/pool-gate";
import { emptyValues, fromConfig, keptConfig, toConfig } from "../fields";

// Pool Bot web (P3 #759, DEC-446 / DEC-447): quy tắc bậc theo shared, nhãn YOU · L1·2, thẻ Levels now, gating theo
// `features.poolTeam`. API giả, số tròn bịa.

const page = vi.hoisted((): { poolTeam: boolean; pool: unknown } => ({
  poolTeam: true,
  pool: null,
}));

vi.mock("@/features/public/components/not-found-page", () => ({
  NotFoundPage: () => <p>Not found</p>,
}));
vi.mock("@/lib/queries", () => ({
  ME_KEY: ["me"],
  useMe: () => ({ data: { role: "team", timezone: "UTC" } }),
  useFeatures: () => ({ isPending: false, data: { poolTeam: page.poolTeam, ondoTeam: true } }),
}));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: (_m: string, path: string) =>
    path.endsWith("/pool")
      ? Promise.resolve({ pool: page.pool })
      : Promise.reject(new Error(`unexpected ${path}`)),
}));

afterEach(() => {
  cleanup();
});

function wrap(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages}>
        {node}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

/** Bậc đầu của form (test luôn có ít nhất một bậc). */
const first = (v: Record<string, string>) => {
  const l = planOf(v)[0];
  if (l === undefined) throw new Error("no level");
  return l;
};

const values = (extra: Record<string, string> = {}) => ({
  levelCount: "2",
  l1Bps: "3",
  l1Bid: "3000",
  l1Ask: "5000",
  l1Orders: "3",
  l1Refills: "20",
  l2Bps: "8",
  l2Bid: "1000",
  l2Ask: "1000",
  l2Orders: "2",
  l2Refills: "",
  ...extra,
});

describe("Pool Bot levels (rules from shared)", () => {
  it("reads levels from the form and counts orders per side", () => {
    const plan = planOf(values());
    expect(plan.map((l) => [l.i, l.bps, l.orders, l.refills])).toEqual([
      [1, "3", 3, 20],
      [2, "8", 2, null],
    ]);
    expect(poolOrdersPerSide(plan)).toBe(5);
  });

  it("flags orders outside 1–5 and Mid ± bps outside the pool", () => {
    expect(poolLevelIssue(first(values({ l1Orders: "6" })), null, null)?.message).toBe(
      "Orders must be a whole number from 1 to 5.",
    );
    expect(poolLevelIssue(first(values({ l1Bps: "30" })), null, null)).toEqual({
      field: "Bps",
      message: "Mid ± bps must be above 0 and at most 25 to be in the pool.",
    });
  });

  it("checks child orders against the band after rounding to the tick", () => {
    // 5 bps with 3 orders: the outer order sits at 6 bps, outside 0–5 bps even before rounding.
    expect(poolLevelIssue(first(values({ l1Bps: "5" })), null, null)?.message).toMatch(
      /^Order 3 would sit at 6 bps, outside 0–5 bps\./,
    );
    // 4 bps, 1 order, mid 1000, tick 1: price rounds out to 999 / 1001 = 10 bps, outside 0–5 bps.
    const one = first(values({ l1Bps: "4", l1Orders: "1" }));
    expect(poolLevelIssue(one, null, null)).toBeNull();
    expect(poolLevelIssue(one, "1000", "1")?.message).toMatch(/would sit at 10 bps/);
  });

  it("adds planned child orders to the book with YOU tags", () => {
    const book = {
      bids: [{ price: "999.9", size: "10" }],
      asks: [{ price: "1000.1", size: "10" }],
    };
    const { mine } = withPlan(book, planOf(values({ levelCount: "1", l1Orders: "1" })), "0.1");
    expect(mine.map((m) => [m.side, m.price, m.tag])).toEqual([
      ["buy", "999.7", "L1·1"],
      ["sell", "1000.3", "L1·1"],
    ]);
  });

  it("prefills distances and orders only: Bid / Ask USD and Refills / hour start empty and are required", () => {
    const v = emptyValues("pool_maker");
    expect([v.l1Bps, v.l2Bps, v.l3Bps]).toEqual(["3", "8", "18"]);
    expect([v.l1Orders, v.l2Orders, v.l3Orders]).toEqual(["3", "2", "1"]);
    for (const i of [1, 2, 3])
      for (const f of ["Bid", "Ask", "Refills"]) expect(v[`l${String(i)}${f}`] ?? "").toBe("");
    const parsed = poolMakerConfigSchema.safeParse(
      toConfig("pool_maker", { ...v, market: "US500-USD.P" }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues.map((i) => i.path.join("."))).toEqual(
        expect.arrayContaining(["levels.0.bidUsd", "levels.0.askUsd", "levels.2.askUsd"]),
      );
  });

  it("builds a config the shared schema accepts and reads it back for Edit", () => {
    const v = {
      ...emptyValues("pool_maker"),
      market: "US500-USD.P",
      l1Bid: "300",
      l1Ask: "500",
      l2Bid: "100",
      l2Ask: "100",
      l3Bid: "50",
      l3Ask: "50",
      l1Refills: "20",
    };
    const config = toConfig("pool_maker", v);
    const parsed = poolMakerConfigSchema.safeParse(config);
    expect(parsed.success).toBe(true);
    expect(config).not.toHaveProperty("l1Bps");
    expect(config).not.toHaveProperty("levelCount");
    const back = fromConfig("pool_maker", config);
    expect(back.levelCount).toBe("3");
    expect(back.l2Orders).toBe("2");
    expect(back.l1Refills).toBe("20");
    expect(back.l2Refills).toBe("");
    expect(keptConfig("pool_maker", { ...config, repriceBps: "2" })).toEqual({ repriceBps: "2" });
  });
});

const level = (over: Partial<PoolStatus["levels"][number]> = {}): PoolStatus["levels"][number] => ({
  level: 1,
  side: "buy",
  status: "resting",
  resumesAt: null,
  orders: 2,
  ordersSet: 2,
  priceNear: "999.7",
  priceFar: "999.5",
  bpsNear: "3",
  bpsFar: "5",
  sizeUsd: "2000",
  refillsLastHour: 1,
  refillCap: 10,
  inBand24hPct: "90",
  inBandHours: 24,
  children: [
    { index: 1, price: "999.7", qty: "1", filled: "0", bps: "3", inBand: true },
    { index: 2, price: "999.5", qty: "1", filled: "0", bps: "5", inBand: true },
  ],
  ...over,
});

const status = (over: Partial<PoolStatus> = {}): PoolStatus => ({
  at: "2026-12-12T03:00:00.000Z",
  mid: "1000",
  bookAt: "2026-12-12T03:00:00.000Z",
  stateAt: "2026-12-12T03:00:00.000Z",
  levels: [level()],
  closing: [],
  share: [],
  inventory: "0",
  inventoryUsd: null,
  maxInventoryUsd: "5000",
  volume: "0",
  cost: "0",
  costBudget: "100",
  ...over,
});

describe("Pool Bot tags on Live quotes", () => {
  it("tags orders by side and price from the pool status", () => {
    const tagOf = poolTagOf(status());
    expect(tagOf("buy", "999.50")).toBe("L1·2");
    expect(tagOf("sell", "999.5")).toBeUndefined();
    expect(poolTagOf(null)("buy", "999.5")).toBeUndefined();
  });
});

describe("PoolAgentCard", () => {
  it("shows status, resume time, the measured window and Not available, never 0", async () => {
    page.pool = status({
      levels: [
        level({ inBandHours: 6 }),
        level({
          level: 2,
          side: "sell",
          status: "paused_refill_cap",
          resumesAt: "2026-12-12T03:40:00.000Z",
          orders: 0,
          priceNear: null,
          priceFar: null,
          bpsNear: null,
          bpsFar: null,
          sizeUsd: "0",
          inBand24hPct: null,
          inBandHours: 0,
          children: [],
        }),
      ],
      share: [
        { band: "b1", side: "buy", yourUsd: "2000", bookUsd: "100000", sharePct: "2" },
        { band: "b1", side: "sell", yourUsd: "0", bookUsd: null, sharePct: null },
      ],
    });
    wrap(<PoolAgentCard botId="b" market="US500-USD.P" />);
    expect(await screen.findByText("last 6 h")).toBeInTheDocument();
    expect(screen.getAllByText("90%").length).toBeGreaterThan(0);
    expect(screen.getByText("Paused · refill cap")).toBeInTheDocument();
    expect(screen.getByText("Resumes 03:40")).toBeInTheDocument();
    expect(screen.getByText("2%")).toBeInTheDocument();
    expect(screen.getByText("0 USD · book not available")).toBeInTheDocument();
    expect(screen.getAllByText("Not available").length).toBeGreaterThan(0);
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.getByText(/not a reward estimate/)).toBeInTheDocument();
  });

  it("says there is no data yet when the engine has not written state", async () => {
    page.pool = null;
    wrap(<PoolAgentCard botId="b" market="US500-USD.P" />);
    expect(
      await screen.findByText("No pool data yet. It shows once the bot is running."),
    ).toBeInTheDocument();
  });
});

describe("Pool Bot gating", () => {
  it("shows the page and the Strategy Lab card only with features.poolTeam", () => {
    page.poolTeam = true;
    wrap(
      <PoolGate>
        <p>Pool form</p>
      </PoolGate>,
    );
    expect(screen.getByText("Pool form")).toBeInTheDocument();
    cleanup();
    page.poolTeam = false;
    wrap(
      <PoolGate>
        <p>Pool form</p>
      </PoolGate>,
    );
    expect(screen.queryByText("Pool form")).toBeNull();
    expect(screen.getByText("Not found")).toBeInTheDocument();
  });

  it("links the team card to the create form", () => {
    wrap(
      <ul>
        <PoolCard />
      </ul>,
    );
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "/bots/new/pool_maker");
    expect(within(link).getByText("Team")).toBeInTheDocument();
  });
});
