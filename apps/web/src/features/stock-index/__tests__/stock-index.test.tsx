// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { StocksResponse } from "@drift/shared";
import { rebalancingSchema } from "@drift/strategies/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { NewIndexPage } from "../components/new-index";
import { StockIndexHome } from "../components/stock-index-home";

// Stock Index (#613): template chỉ gồm mã đang giao dịch, Auto / Equal / My own, Undo, mã HALT không thêm được, chặn khi
// dưới min notional, không hiện tính năng S6 chưa có, payload tạo bot Rebalancing đúng schema, axe.

const state = vi.hoisted<{
  stocks: unknown;
  calls: { method: string; path: string; body: unknown }[];
  push: string[];
}>(() => ({ stocks: null, calls: [], push: [] }));

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({
    push: (href: string) => {
      state.push.push(href);
    },
  }),
}));
vi.mock("@/components/workspace", () => ({
  Workspace: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  PageHead: ({ title, action }: { title: string; action?: ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {action}
    </header>
  ),
}));
vi.mock("@/lib/queries", () => ({
  useFeatures: () => ({ data: { usMarket: true } }),
  useMe: () => ({ data: { timezone: "Asia/Ho_Chi_Minh" } }),
  useBuilderFeeRate: () => 10,
  useTwoFactorNeeded: () => false,
}));
vi.mock("@/features/bots", () => ({
  CheckList: ({ checks }: { checks: { checks: { key: string; ok: boolean }[] } }) => (
    <ul aria-label="checks">
      {checks.checks.map((c) => (
        <li key={c.key}>{`${c.key}:${c.ok ? "ok" : "fail"}`}</li>
      ))}
    </ul>
  ),
  useBotErrorText: () => () => "error",
}));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: (method: string, path: string, _schema: unknown, opts?: { body?: unknown }) => {
    state.calls.push({ method, path, body: opts?.body });
    if (path === "/api/v1/markets/stocks") return Promise.resolve(state.stocks);
    if (path === "/api/v1/bots/checks")
      return Promise.resolve({
        allOk: true,
        checks: [
          { key: "api_key", ok: true, detail: null },
          { key: "balance", ok: true, detail: null, data: { available: "250", needed: "100" } },
        ],
      });
    if (path === "/api/v1/bots") return Promise.resolve({ id: "bot-1" });
    if (path === "/api/v1/bots/bot-1/actions/start") return Promise.resolve({ id: "bot-1" });
    return new Promise(() => undefined);
  },
}));

const depth = (bids: string, asks: string) => ({
  bidsNotional: bids,
  asksNotional: asks,
  bidLevels: 10,
  askLevels: 10,
  label: "thin" as const,
  maxPositionUsd: Number(bids) < Number(asks) ? bids : asks,
});
const stock = (
  ticker: string,
  name: string,
  status: "trading" | "halted" | "empty",
  d: ReturnType<typeof depth> | null,
) => ({
  symbol: `v${ticker}_vUSDC`,
  ticker,
  name,
  displayName: `${ticker}/USDC`,
  lastPrice: "100",
  volume24h: null,
  lastTradeAt: null,
  bookStatus: status,
  addable: status === "trading",
  depth: d,
  book: null,
  rules: { minNotional: "5", stepSize: "0.01", minQuantity: "0.01", tickSize: "0.01" },
});
const STOCKS: StocksResponse = {
  readAt: "2026-11-29T00:00:00.000Z",
  stocks: {
    status: "ok",
    items: [
      stock("NVDA", "NVIDIA", "trading", depth("7900", "8100")),
      stock("MSFT", "Microsoft", "trading", depth("5400", "5900")),
      stock("GOOGL", "Alphabet", "trading", depth("4800", "4300")),
      stock("ANT", "Anthropic", "trading", depth("3100", "3600")),
      stock("AAPL", "Apple", "trading", depth("3100", "2700")),
      stock("AMD", "AMD", "halted", null),
      stock("META", "Meta", "empty", null),
    ],
  },
  perpsOnly: [{ ticker: "INTC", name: "Intel" }],
};

const AXE = {
  runOnly: {
    type: "tag" as const,
    values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
  },
  rules: { "color-contrast": { enabled: false } },
};

function show(node: ReactNode) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        {node}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

const weightOf = (ticker: string) =>
  screen.getByRole<HTMLInputElement>("textbox", { name: `${ticker} weight, percent` }).value;
const shownWeights = (tickers: string[]) => tickers.map((t) => Number(weightOf(t)));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

beforeEach(() => {
  state.stocks = STOCKS;
  state.calls = [];
  state.push = [];
});
afterEach(() => {
  cleanup();
});

describe("Stock Index home", () => {
  it("shows templates with only stocks that trade on spot, and no new-listing block", async () => {
    show(<StockIndexHome />);
    expect(await screen.findByText("Big Tech 7")).toBeInTheDocument();
    // AMZN, TSLA không có; META sổ trống: Big Tech 7 còn 4 mã.
    expect(screen.getByText("AAPL, MSFT, GOOGL, NVDA")).toBeInTheDocument();
    expect(screen.getByText("NVDA, ANT, MSFT, GOOGL")).toBeInTheDocument();
    expect(screen.getByText("2–5 stocks")).toBeInTheDocument();
    expect(screen.getByText(/5 stocks trade on SoDEX spot today/)).toBeInTheDocument();
    expect(screen.queryByText("New on SoDEX")).not.toBeInTheDocument();
    expect(screen.queryByText(/Alert me on new listings/)).not.toBeInTheDocument();
    const results = await axe.run(document.body, AXE);
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe("New index · stocks", () => {
  it("Auto weights a template by depth, capped at 30 and summing to 100", async () => {
    show(<NewIndexPage template="ai_leaders" />);
    await screen.findByRole("textbox", { name: "NVDA weight, percent" });
    const w = shownWeights(["NVDA", "ANT", "MSFT", "GOOGL"]);
    expect(sum(w)).toBe(100);
    expect(Math.max(...w)).toBeLessThanOrEqual(30);
    expect(Math.min(...w)).toBeGreaterThanOrEqual(3);
    expect(w[0]).toBe(30);
    expect(screen.getByText("Total 100%")).toBeInTheDocument();
    const results = await axe.run(document.body, AXE);
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });

  it("keeps a typed weight and lets the others share the rest", async () => {
    show(<NewIndexPage template="ai_leaders" />);
    const ant = await screen.findByRole("textbox", { name: "ANT weight, percent" });
    fireEvent.change(ant, { target: { value: "40" } });
    expect(weightOf("ANT")).toBe("40");
    expect(
      screen.getByRole("button", { name: "Let ANT share the rest again" }),
    ).toBeInTheDocument();
    expect(sum(shownWeights(["NVDA", "ANT", "MSFT", "GOOGL"]))).toBe(100);
    // Equal giữ mã người dùng gõ: 40 + 20 × 3.
    fireEvent.click(screen.getByRole("radio", { name: "Equal" }));
    expect(shownWeights(["NVDA", "ANT", "MSFT", "GOOGL"])).toEqual([20, 40, 20, 20]);
  });

  it("My own leaves every number as typed and blocks Next until the total is 100", async () => {
    show(<NewIndexPage template="ai_leaders" />);
    await screen.findByRole("textbox", { name: "NVDA weight, percent" });
    fireEvent.click(screen.getByRole("radio", { name: "My own" }));
    fireEvent.change(screen.getByRole("textbox", { name: "NVDA weight, percent" }), {
      target: { value: "50" },
    });
    expect(weightOf("NVDA")).toBe("50");
    expect(screen.getByRole("alert")).toHaveTextContent("Weights must add up to 100%.");
    expect(screen.getByRole("button", { name: "Next: How to buy" })).toBeDisabled();
  });

  it("removes a stock with Undo", async () => {
    show(<NewIndexPage template="ai_leaders" />);
    await screen.findByRole("textbox", { name: "NVDA weight, percent" });
    fireEvent.click(screen.getByRole("button", { name: "Remove ANT" }));
    expect(screen.queryByRole("textbox", { name: "ANT weight, percent" })).not.toBeInTheDocument();
    expect(sum(shownWeights(["NVDA", "MSFT", "GOOGL"]))).toBe(100);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByRole("textbox", { name: "ANT weight, percent" })).toBeInTheDocument();
    expect(sum(shownWeights(["NVDA", "ANT", "MSFT", "GOOGL"]))).toBe(100);
  });

  it("shows halted and empty-book stocks without an Add button", async () => {
    show(<NewIndexPage template={null} />);
    const panel = within(await screen.findByRole("region", { name: "Add stocks" }));
    expect(panel.getByText("Halted on SoDEX")).toBeInTheDocument();
    expect(panel.getAllByText("Can’t add")).toHaveLength(2);
    expect(panel.queryByRole("button", { name: "Add AMD" })).not.toBeInTheDocument();
    expect(panel.queryByRole("button", { name: "Add META" })).not.toBeInTheDocument();
    fireEvent.click(panel.getByRole("button", { name: "Add NVDA" }));
    expect(panel.getByText("✓ Added")).toBeInTheDocument();
    expect(panel.getByText(/1 more stocks trade as perps only/)).toBeInTheDocument();
  });
});

async function toBuyStep() {
  show(<NewIndexPage template="ai_leaders" />);
  await screen.findByRole("textbox", { name: "NVDA weight, percent" });
  fireEvent.click(screen.getByRole("button", { name: "Next: How to buy" }));
  return screen.findByRole("textbox", { name: "Total to invest" });
}

describe("New index · how to buy", () => {
  it("shows only what Rebalancing does today", async () => {
    await toBuyStep();
    expect(screen.getByRole("radio", { name: "All at once" })).toBeChecked();
    expect(screen.getByText("Coming soon")).toBeInTheDocument();
    expect(screen.queryByText(/Wait for a dip/)).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Never" })).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "With new money only" })).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "When it drifts" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "On a schedule" })).toBeInTheDocument();
    expect(screen.queryByText("Sell and stop")).not.toBeInTheDocument();
    const results = await axe.run(document.body, AXE);
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });

  it("blocks when a stock would be below the $5 SoDEX minimum", async () => {
    const total = await toBuyStep();
    fireEvent.change(total, { target: { value: "20" } });
    expect(await screen.findByText(/Each stock needs at least \$5\.00/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next: Review and start" })).toBeDisabled();
    fireEvent.change(total, { target: { value: "100" } });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Next: Review and start" })).toBeEnabled();
    });
    expect(await screen.findByText("In your SoDEX Spot account: 250.00 vUSDC")).toBeInTheDocument();
  });

  it("blocks above the size the thinnest order book allows", async () => {
    const total = await toBuyStep();
    fireEvent.change(total, { target: { value: "50000" } });
    expect(await screen.findByText(/more than the order books can take/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next: Review and start" })).toBeDisabled();
  });
});

describe("New index · review and start", () => {
  it("creates a real Rebalancing bot with a valid config, starts it and opens Trading Agent", async () => {
    const total = await toBuyStep();
    fireEvent.change(total, { target: { value: "100" } });
    const next = screen.getByRole("button", { name: "Next: Review and start" });
    await waitFor(() => {
      expect(next).toBeEnabled();
    });
    fireEvent.click(next);
    expect(await screen.findByText(/Stop keeps your stocks/)).toBeInTheDocument();
    await screen.findByLabelText("checks");
    const start = screen.getByRole("button", { name: "Start on mainnet" });
    expect(start).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    await waitFor(() => {
      expect(start).toBeEnabled();
    });
    fireEvent.click(start);
    await waitFor(() => {
      expect(state.push).toEqual(["/agent/bot-1"]);
    });
    const create = state.calls.find((c) => c.method === "POST" && c.path === "/api/v1/bots");
    const body = create?.body as {
      strategy: string;
      name: string;
      config: Record<string, unknown>;
    };
    expect(body.strategy).toBe("rebalancing");
    expect(body.name).toBe("AI leaders");
    expect(rebalancingSchema.safeParse(body.config).success).toBe(true);
    expect(body.config).toMatchObject({
      quoteAsset: "USDC",
      rebalanceWhen: "threshold",
      thresholdPct: "5",
      investment: "100",
      maxTradePct: "100",
      initialBuy: "all_now",
    });
    expect(
      (body.config.assets as { asset: string; market: string }[]).map((a) => a.market),
    ).toEqual(["vNVDA_vUSDC", "vANT_vUSDC", "vMSFT_vUSDC", "vGOOGL_vUSDC"]);
    expect(state.calls.some((c) => c.path === "/api/v1/bots/bot-1/actions/start")).toBe(true);
  });
});
