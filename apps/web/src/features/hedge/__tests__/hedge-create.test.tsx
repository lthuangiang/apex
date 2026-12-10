// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { HedgeCard } from "../components/hedge-card";
import { HedgeCreate } from "../components/hedge-create";
import { HedgeGate } from "../components/hedge-gate";

// #713 (bản phác docs/mockups/hedge màn A, C): thẻ Hedge và form One exchange cho role team. API giả; không key thật.

const page = vi.hoisted(
  (): {
    hedgeTeam: boolean;
    pairs: unknown;
    calls: { method: string; path: string; body?: unknown }[];
  } => ({
    hedgeTeam: true,
    pairs: null,
    calls: [] as { method: string; path: string; body?: unknown }[],
  }),
);

vi.mock("@/lib/markets", () => ({
  useMarketNames: () => ({ asset: (a: string) => a, market: (m: string) => m }),
}));
vi.mock("@/components/workspace-shell", () => ({
  WorkspaceShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/not-connected", () => ({
  NotConnected: () => null,
  useSodexMissing: () => false,
}));
vi.mock("@/features/public/components/not-found-page", () => ({
  NotFoundPage: () => <p>Not found</p>,
}));
vi.mock("@/lib/queries", () => ({
  ME_KEY: ["me"],
  useMe: () => ({ data: { role: "team", timezone: "UTC" } }),
  useFeatures: () => ({ isPending: false, data: { hedgeTeam: page.hedgeTeam } }),
  useBuilderFeeRate: () => 10,
  useTwoFactorNeeded: () => false,
}));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: (method: string, path: string, _schema: unknown, opts?: { body?: unknown }) => {
    page.calls.push({ method, path, body: opts?.body });
    if (path.startsWith("/api/v1/team/hedge/pairs")) return Promise.resolve(page.pairs);
    return new Promise(() => undefined);
  },
}));

const PAIRS = {
  venue: "sodex",
  windowDays: 30,
  asOf: "2026-12-10T00:00:00.000Z",
  markets: [
    {
      market: "BTC-USD",
      fundingRate: "-0.000009",
      makerFee: "0.00012",
      takerFee: "0.0004",
      maxLeverage: 50,
    },
    {
      market: "ETH-USD",
      fundingRate: "0.000013",
      makerFee: "0.00012",
      takerFee: "0.0004",
      maxLeverage: 50,
    },
    { market: "XAU-USD", fundingRate: null, makerFee: null, takerFee: null, maxLeverage: 20 },
    { market: "XAG-USD", fundingRate: null, makerFee: null, takerFee: null, maxLeverage: 20 },
  ],
  pairs: [
    { marketA: "BTC-USD", marketB: "ETH-USD", together: "0.91", correlation: "0.88", hours: 700 },
    { marketA: "XAG-USD", marketB: "XAU-USD", together: "0.84", correlation: "0.8", hours: 700 },
  ],
};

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
  page.hedgeTeam = true;
  page.calls = [];
});

describe("Hedge card (screen A)", () => {
  it("shows name, Team label and both exchanges, linking to the form", () => {
    wrap(
      <ul>
        <HedgeCard />
      </ul>,
    );
    const link = screen.getByRole("link", { name: /Opens a long and a short of the same size/ });
    expect(link).toHaveAttribute("href", "/bots/new/hedge");
    expect(within(link).getByText("Team")).toBeInTheDocument();
    expect(within(link).getByText("SoDEX")).toBeInTheDocument();
    expect(within(link).getByText("Ondo Perps")).toBeInTheDocument();
  });
});

describe("Hedge create (screen C)", () => {
  it("is not found for non-team users", () => {
    page.hedgeTeam = false;
    wrap(
      <HedgeGate>
        <HedgeCreate />
      </HedgeGate>,
    );
    expect(screen.getByText("Not found")).toBeInTheDocument();
    expect(page.calls).toHaveLength(0);
  });

  it("lists suggested pairs; missing funding says Not available, never 0", async () => {
    page.pairs = PAIRS;
    wrap(<HedgeCreate />);
    expect(
      await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles"),
    ).toBeInTheDocument();
    expect(screen.getByText("BTC −0.0009% · ETH +0.0013%")).toBeInTheDocument();
    const xau = screen.getByText("Moved together 84% of the time · last 30 days").closest("button");
    expect(xau).not.toBeNull();
    expect(within(xau as HTMLElement).getByText("Not available")).toBeInTheDocument();
    // Two exchanges and Ondo Perps are locked in phase 1.
    expect(screen.getAllByText("Coming soon").length).toBeGreaterThan(0);
    expect(screen.getByRole("radio", { name: "Ondo Perps" })).toBeDisabled();
  });

  it("picking a pair fills the legs, sides follow funding and one round is computed", async () => {
    page.pairs = PAIRS;
    const user = userEvent.setup();
    wrap(<HedgeCreate />);
    await user.click(
      (
        await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles")
      ).closest("button") as HTMLElement,
    );
    await user.type(screen.getByRole("textbox", { name: /Size per leg/ }), "2000");
    await user.type(screen.getByRole("textbox", { name: /Slice size/ }), "200");
    const legs = screen.getByRole("region", { name: "Legs" });
    const long = legs.querySelector('[data-side="long"]');
    expect(long).toHaveTextContent("BTC-USD");
    expect(long).toHaveTextContent("2,000 USDC · 5×");
    expect(screen.getByText(/10 slices\./)).toBeInTheDocument();
    const round = screen.getByRole("region", { name: "One round" });
    expect(within(round).getByText("8,000.00 USDC")).toBeInTheDocument();
    expect(within(round).getByText("1.76 USDC")).toBeInTheDocument();
    expect(within(round).getByText("4.00 USDC")).toBeInTheDocument();
    // No target volume: Rounds to target hidden.
    expect(within(round).queryByText("Rounds to target")).toBeNull();
  });
});
