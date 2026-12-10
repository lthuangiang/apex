// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { BotSummary, HedgeView } from "@drift/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { closesInRange, HedgeAgent, HedgeSubline } from "../components/hedge-agent";

// #714 (bản phác docs/mockups/hedge màn F, E): số liệu, leg đang mở, bảng các vòng, pause "legs don’t match". API giả.

const page = vi.hoisted((): { view: unknown } => ({ view: null }));

vi.mock("@/lib/markets", () => ({
  useMarketNames: () => ({
    asset: (a: string) => a,
    market: (m: string) => m,
    priceDigits: (m: string) => (m === "BTC-USD" ? 1 : 2),
  }),
}));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: () => Promise.resolve({ view: page.view }),
}));

const VIEW: HedgeView = {
  phase: "holding",
  round: 12,
  sides: "funding",
  sidesWhy: "funding_lower",
  longMarket: "ETH-USD",
  slice: null,
  slicesPlanned: 10,
  holdStartedAt: "2026-12-10T10:00:00.000Z",
  holdUntil: "2026-12-10T10:13:00.000Z",
  holdMinMin: 13,
  holdMaxMin: 25,
  marginGuardPct: "40",
  stateAt: "2026-12-10T10:03:30.000Z",
  legs: [
    {
      market: "BTC-USD",
      side: "short",
      sizeUsdc: "2000",
      entry: "91240",
      stopLoss: "93977.2",
      takeProfit: "88502.8",
      fundingRate: "0.000013",
      liquidationRoomPct: "97.2",
      unrealizedPnl: "-0.85",
      real: null,
    },
    {
      market: "ETH-USD",
      side: "long",
      sizeUsdc: "2000",
      entry: "1467.65",
      stopLoss: "1423.62",
      takeProfit: "1511.68",
      fundingRate: "-0.000008",
      liquidationRoomPct: "98.6",
      unrealizedPnl: "1.2",
      real: null,
    },
  ],
  totals: {
    volume: "96000",
    fees: "25.1",
    net: "3.18",
    costPerMillion: "-33.13",
    targetVolume: null,
    maxLoss: "50",
  },
  rounds: [
    {
      round: 11,
      long: "BTC-USD",
      short: "ETH-USD",
      why: "funding_lower",
      heldMs: 18 * 60_000,
      volume: "8000",
      fees: "2.1",
      net: "0.62",
      ended: null,
    },
    {
      round: 10,
      long: "ETH-USD",
      short: "BTC-USD",
      why: "funding_tie",
      heldMs: 27 * 60_000,
      volume: "8000",
      fees: "2.08",
      net: "-1.4",
      ended: null,
    },
    {
      round: 9,
      long: "ETH-USD",
      short: "BTC-USD",
      why: "funding_lower",
      heldMs: 6 * 60_000,
      volume: "8000",
      fees: "2.12",
      net: "-4.95",
      ended: "stop loss filled on BTC-USD short; closed the other leg right away",
    },
  ],
};

const bot = (patch: Partial<BotSummary> = {}) =>
  ({ id: "b1", state: "running", reasonCode: null, strategy: "hedge", ...patch }) as BotSummary;

function wrap(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        {node}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
});

describe("Hedge Trading Agent (screen F)", () => {
  it("shows subline, KPIs, open legs and rounds with reasons", async () => {
    page.view = VIEW;
    wrap(
      <>
        <HedgeSubline bot={bot()} serverTime="2026-12-10T10:04:00.000Z" />
        <HedgeAgent bot={bot()} serverTime="2026-12-10T10:04:00.000Z" />
      </>,
    );
    // Giữ 4 phút trong khoảng 13–25 phút: còn 9–21 phút (như bản phác).
    expect(await screen.findByTestId("hedge-subline")).toHaveTextContent(
      "Round 12 · holding · closes in 9–21 min · sides follow funding",
    );
    expect(await screen.findByText("96,000")).toBeInTheDocument();
    expect(screen.getByText("no target · runs until you stop it")).toBeInTheDocument();
    expect(screen.getByText("+3.18")).toBeInTheDocument();
    expect(screen.getByText("−33")).toBeInTheDocument();
    expect(screen.getByText("USDC, measured (gain)")).toBeInTheDocument();
    const legs = screen.getByRole("region", { name: "Round 12 · open legs" });
    expect(within(legs).getByText("All 10 slices filled · held 4 min")).toBeInTheDocument();
    expect(within(legs).getByText("+0.0013%")).toBeInTheDocument();
    expect(within(legs).getByText("99% left")).toBeInTheDocument();
    expect(
      within(legs).getByText(/The low margin guard closes both legs at 40%\./),
    ).toBeInTheDocument();
    // Bot đang chạy: không ghi "as of".
    expect(screen.queryByText(/as of/)).toBeNull();
    expect(
      within(legs).getByText(
        "This round: long ETH, short BTC, because ETH funding was lower. Combined uPnL +0.35.",
      ),
    ).toBeInTheDocument();
    const rounds = screen.getByRole("region", { name: "Rounds" });
    expect(within(rounds).getByText("BTC funding lower")).toBeInTheDocument();
    expect(within(rounds).getByText("Funding within 0.001%, random")).toBeInTheDocument();
    expect(within(rounds).getByText("18 min")).toBeInTheDocument();
    expect(
      within(rounds).getByText(
        "Round 9: stop loss filled on BTC-USD short; closed the other leg right away",
      ),
    ).toBeInTheDocument();
  });

  it("missing numbers say Not available, never 0", async () => {
    page.view = {
      ...VIEW,
      legs: VIEW.legs.map((l) => ({
        ...l,
        fundingRate: null,
        liquidationRoomPct: null,
        unrealizedPnl: null,
      })),
      totals: { ...VIEW.totals, net: null, costPerMillion: null },
    };
    wrap(<HedgeAgent bot={bot()} serverTime="2026-12-10T10:04:00.000Z" />);
    await screen.findByText("96,000");
    expect(screen.getAllByText("Not available").length).toBeGreaterThanOrEqual(8);
    expect(screen.queryByText("0.00")).toBeNull();
  });

  it("no runtime yet: explains instead of showing zeros", async () => {
    page.view = null;
    wrap(<HedgeAgent bot={bot({ state: "draft" })} serverTime="2026-12-10T10:04:00.000Z" />);
    expect(
      await screen.findByText("No rounds yet. Numbers show here once the bot starts."),
    ).toBeInTheDocument();
  });
});

describe("closesInRange", () => {
  it("is the rest of the hold window, never below 0", () => {
    const v = { holdStartedAt: "2026-12-10T10:00:00.000Z", holdMinMin: 13, holdMaxMin: 25 };
    expect(closesInRange(v, Date.parse("2026-12-10T10:04:00.000Z"))).toEqual({ low: 9, high: 21 });
    expect(closesInRange(v, Date.parse("2026-12-10T10:20:00.000Z"))).toEqual({ low: 0, high: 5 });
    expect(closesInRange({ ...v, holdStartedAt: null }, 0)).toBeNull();
  });
});

describe("pause states (screen E)", () => {
  const paused = bot({ state: "paused", reasonCode: "HEDGE_LEGS_MISMATCH" });

  it("legs don’t match shows the exchange positions, not the ledger, and never offers to move money", async () => {
    page.view = {
      ...VIEW,
      legs: [
        {
          ...VIEW.legs[0],
          real: { side: "short", sizeUsdc: "1400", at: "2026-12-10T10:03:10.000Z" },
        },
        {
          ...VIEW.legs[1],
          real: { side: "long", sizeUsdc: "1200", at: "2026-12-10T10:03:12.000Z" },
        },
      ],
    };
    wrap(<HedgeAgent bot={paused} serverTime="2026-12-10T10:04:00.000Z" />);
    const alert = await screen.findByRole("alert");
    // Tiêu đề đã ở hero (lý do pause): không lặp.
    expect(alert).not.toHaveTextContent("Paused: legs don’t match.");
    expect(alert).toHaveTextContent(
      "BTC-USD shows 1,400 short, ETH-USD 1,200 long. The bot stopped new slices and needs you to check. Withdraw or transfer: never.",
    );
    // Giờ theo múi giờ hiển thị của app (Asia/Ho_Chi_Minh).
    expect(alert).toHaveTextContent(/Exchange positions read at 17:03/);
    // Sổ cái (2,000) không xuất hiện trong cảnh báo.
    expect(alert).not.toHaveTextContent("2,000");
  });

  it("says Not available when a leg has never been read on the exchange", async () => {
    page.view = VIEW;
    wrap(<HedgeAgent bot={paused} serverTime="2026-12-10T10:04:00.000Z" />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("BTC-USD shows Not available, ETH-USD Not available.");
    expect(alert).not.toHaveTextContent("read at");
  });

  it("stamps stale numbers with the last engine write while paused", async () => {
    page.view = VIEW;
    wrap(<HedgeAgent bot={paused} serverTime="2026-12-10T10:04:00.000Z" />);
    await screen.findByRole("alert");
    expect(screen.getAllByText(/as of 17:03/).length).toBeGreaterThanOrEqual(2);
  });
});
