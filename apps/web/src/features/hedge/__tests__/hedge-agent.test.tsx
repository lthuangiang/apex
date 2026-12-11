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
  mode: "one_exchange",
  phase: "holding",
  round: 12,
  sides: "funding",
  sidesWhy: "funding_lower",
  longMarket: "ETH-USD",
  slice: null,
  slicesPlanned: 10,
  sizeUsdc: "2000",
  gap: null,
  venueDown: null,
  holdStartedAt: "2026-12-10T10:00:00.000Z",
  holdUntil: "2026-12-10T10:13:00.000Z",
  holdMinMin: 13,
  holdMaxMin: 25,
  marginGuardPct: "40",
  stateAt: "2026-12-10T10:03:30.000Z",
  legs: [
    {
      market: "BTC-USD",
      venue: "sodex",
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
      venue: "sodex",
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
    // Bot đang chạy: không ghi "as of". Không có Close early at: không hiện mục tiêu.
    expect(screen.queryByText(/as of/)).toBeNull();
    expect(screen.queryByText(/Close early at/)).toBeNull();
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

  it("shows the close-early target next to the hold status when set (DEC-441)", async () => {
    page.view = { ...VIEW, earlyCloseUsdc: "5" };
    wrap(<HedgeAgent bot={bot()} serverTime="2026-12-10T10:04:00.000Z" />);
    const legs = await screen.findByRole("region", { name: "Round 12 · open legs" });
    expect(
      within(legs).getByText("All 10 slices filled · held 4 min · Close early at +5.00 USDC"),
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

// H6e (#730, bản phác màn D, E): bot `two_exchanges` (SoDEX × Ondo Perps), hai leg cùng tài sản gọi theo sàn.
const ETH_LEG = (() => {
  const l = VIEW.legs[1];
  if (l === undefined) throw new Error("fixture");
  return l;
})();
const TWO: HedgeView = {
  ...VIEW,
  mode: "two_exchanges",
  phase: "entering",
  round: 7,
  sidesWhy: "price_higher",
  longMarket: "ETH-USD.P",
  slice: { dir: "in", index: 7, of: 10, tries: 2, maxTries: 3 },
  holdStartedAt: null,
  holdUntil: null,
  gap: { pct: "0.12", limitPct: "0.30", waiting: false },
  legs: [
    {
      ...ETH_LEG,
      market: "ETH-USD",
      venue: "sodex",
      side: "short",
      sizeUsdc: "1400",
      entry: "1467.8",
      fundingRate: null,
    },
    {
      ...ETH_LEG,
      market: "ETH-USD.P",
      venue: "ondo",
      side: "long",
      sizeUsdc: "1200",
      entry: "1467.65",
      fundingRate: null,
      liquidationRoomPct: null,
    },
  ],
  rounds: [
    { ...VIEW.rounds[0], round: 6, long: "ETH-USD.P", short: "ETH-USD", why: "price_higher" },
  ] as HedgeView["rounds"],
};

describe("Hedge Trading Agent, Two exchanges (screen D)", () => {
  it("names legs by exchange, shows slice progress, filled / size and which exchange a slice waits for", async () => {
    page.view = TWO;
    wrap(
      <>
        <HedgeSubline bot={bot()} serverTime="2026-12-10T10:04:00.000Z" />
        <HedgeAgent bot={bot()} serverTime="2026-12-10T10:04:00.000Z" />
      </>,
    );
    expect(await screen.findByTestId("hedge-subline")).toHaveTextContent(
      "Round 7 · entering slices · sides follow price",
    );
    expect(screen.getByText("USDC, both exchanges")).toBeInTheDocument();
    const legs = screen.getByRole("region", { name: "Round 7 · slices" });
    expect(within(legs).getByText("Slice 7 of 10 · try 2 of 3")).toBeInTheDocument();
    const strip = within(legs).getByRole("list", { name: "6 of 10 slices filled on both legs" });
    expect(within(strip).getAllByRole("listitem")).toHaveLength(10);
    const sodex = within(legs).getByRole("row", { name: /SoDEX/ });
    expect(sodex).toHaveTextContent("Short");
    expect(sodex).toHaveTextContent("1,400 / 2,000");
    const ondo = within(legs).getByRole("row", { name: /Ondo Perps/ });
    expect(ondo).toHaveTextContent("Long");
    expect(ondo).toHaveTextContent("1,200 / 2,000");
    expect(ondo).toHaveTextContent("Not available");
    expect(
      within(legs).getByText("Both legs: 1,200 USDC. Slice 7 is waiting for Ondo Perps to fill."),
    ).toBeInTheDocument();
    // Không có cột funding: Two exchanges chọn chiều theo giá.
    expect(within(legs).queryByText("Funding now")).toBeNull();
    const rounds = screen.getByRole("region", { name: "Rounds" });
    expect(within(rounds).getByText("Short where price was higher")).toBeInTheDocument();
    expect(within(rounds).getByText("Ondo Perps")).toBeInTheDocument();
  });

  it("waits while prices are too far apart, still running (screen E)", async () => {
    page.view = { ...TWO, gap: { pct: "0.42", limitPct: "0.30", waiting: true } };
    wrap(<HedgeAgent bot={bot()} serverTime="2026-12-10T10:04:00.000Z" />);
    const status = await screen.findByText("Waiting: prices too far apart.");
    expect(status.parentElement).toHaveTextContent(
      "SoDEX and Ondo Perps are 0.42% apart (limit 0.30%). Usually a stale price on one exchange.",
    );
  });

  it("waits for an exchange that is not responding, still running, with the time waited (DEC-444)", async () => {
    page.view = {
      ...TWO,
      gap: { pct: "0.42", limitPct: "0.30", waiting: true },
      venueWaiting: { venue: "ondo", cause: "rest", since: "2026-12-10T10:01:30.000Z" },
    };
    wrap(<HedgeAgent bot={bot()} serverTime="2026-12-10T10:04:00.000Z" />);
    const status = await screen.findByText("Waiting: Ondo Perps is not responding.");
    expect(status.parentElement).toHaveTextContent(
      "(2 min). No new slices; stop loss and take profit stay on each exchange. The bot continues by itself when Ondo Perps is back, or pauses after 15 min.",
    );
    // Một banner chờ: chờ sàn đứng trước chờ lệch giá.
    expect(screen.queryByText("Waiting: prices too far apart.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows no exchange wait once the bot is paused", async () => {
    page.view = {
      ...TWO,
      venueWaiting: { venue: "ondo", cause: "rest", since: "2026-12-10T10:01:30.000Z" },
    };
    wrap(
      <HedgeAgent
        bot={bot({ state: "paused", reasonCode: "HEDGE_VENUE_DOWN" })}
        serverTime="2026-12-10T10:04:00.000Z"
      />,
    );
    await screen.findByRole("alert");
    expect(screen.queryByText("Waiting: Ondo Perps is not responding.")).toBeNull();
  });

  it("one exchange not responding explains what stays on the books (screen E)", async () => {
    page.view = TWO;
    wrap(
      <HedgeAgent
        bot={bot({ state: "paused", reasonCode: "HEDGE_VENUE_DOWN" })}
        serverTime="2026-12-10T10:04:00.000Z"
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "One exchange didn’t answer for 15 min. No new slices. Open legs keep their stop loss and take profit on each exchange. The bot resumes when you press Resume.",
    );
  });

  it("names the exchange that stopped answering when the engine recorded it (screen E)", async () => {
    page.view = { ...TWO, venueDown: { venue: "ondo", cause: "rest" } };
    wrap(
      <HedgeAgent
        bot={bot({ state: "paused", reasonCode: "HEDGE_VENUE_DOWN" })}
        serverTime="2026-12-10T10:04:00.000Z"
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Ondo Perps didn’t answer for 15 min. No new slices.",
    );
  });

  it("says which kind of silence paused the bot: no fresh price, or the live connection dropped (#746)", async () => {
    for (const [venueDown, text] of [
      [{ venue: "sodex", cause: "price" }, "No fresh SoDEX price for 15 min. No new slices."],
      [
        { venue: "ondo", cause: "ws" },
        "Ondo Perps dropped the live order connection for 15 min. No new slices.",
      ],
    ] as const) {
      page.view = { ...TWO, venueDown };
      const { unmount } = wrap(
        <HedgeAgent
          bot={bot({ state: "paused", reasonCode: "HEDGE_VENUE_DOWN" })}
          serverTime="2026-12-10T10:04:00.000Z"
        />,
      );
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(text);
      expect(alert).not.toHaveTextContent("didn’t answer");
      unmount();
    }
  });

  it("legs don’t match names each exchange (screen E)", async () => {
    page.view = {
      ...TWO,
      legs: [
        {
          ...TWO.legs[0],
          real: { side: "short", sizeUsdc: "1400", at: "2026-12-10T10:03:10.000Z" },
        },
        {
          ...TWO.legs[1],
          real: { side: "long", sizeUsdc: "1200", at: "2026-12-10T10:03:12.000Z" },
        },
      ] as HedgeView["legs"],
    };
    wrap(
      <HedgeAgent
        bot={bot({ state: "paused", reasonCode: "HEDGE_LEGS_MISMATCH" })}
        serverTime="2026-12-10T10:04:00.000Z"
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "SoDEX shows 1,400 short, Ondo Perps 1,200 long.",
    );
  });
});
