// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { StockIndexPortfolioView } from "../components/stock-index-portfolio";

// Tests cho Stock Index Portfolio view (#632, DEC-413).

const mockData = {
  indexes: [
    {
      botId: "00000000-0000-0000-0000-000000000001",
      name: "My NVDA Index",
      state: "running",
      stocks: [
        {
          ticker: "NVDA",
          holding: "5",
          targetPct: 60,
          avgCost: null,
          price: "140",
          value: "700",
        },
        {
          ticker: "AAPL",
          holding: "2",
          targetPct: 40,
          avgCost: null,
          price: "220",
          value: "440",
        },
      ],
      value: "1140",
      cost: "1000",
      feesTotal: "0.5",
      result: "140",
      nextAction: { type: "rebalance" as const, threshold: 5 },
    },
  ],
  stocks: [
    {
      ticker: "NVDA",
      name: "NVIDIA",
      inIndexes: ["My NVDA Index"],
      quantity: "5",
      price: "140",
      value: "700",
      avgCost: null,
      result: null,
      sharePct: 61.4,
    },
    {
      ticker: "AAPL",
      name: "Apple",
      inIndexes: ["My NVDA Index"],
      quantity: "2",
      price: "220",
      value: "440",
      avgCost: null,
      result: null,
      sharePct: 38.6,
    },
  ],
  total: { value: "1140", cost: "1000", result: "140", feesTotal: "0.5" },
};

const emptyData = {
  indexes: [],
  stocks: [],
  total: { value: null, cost: "0", result: null, feesTotal: "0" },
};

const errorMock = new Error("network error");

vi.mock("@/features/account/stock-index-portfolio", () => ({
  useStockIndexPortfolio: () => mockQueryState,
}));

vi.mock("@/components/workspace", () => ({
  Card: ({ title, children }: { title?: string; children: ReactNode }) => (
    <section aria-label={title}>
      {title !== undefined && <h2>{title}</h2>}
      {children}
    </section>
  ),
}));

interface MockQueryState {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
  refetch: () => void;
}

let mockQueryState: MockQueryState = {
  isPending: false,
  isError: false,
  error: null,
  data: mockData,
  refetch: () => undefined,
};

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages}>
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  mockQueryState = {
    isPending: false,
    isError: false,
    error: null,
    data: mockData,
    refetch: () => undefined,
  };
});

describe("StockIndexPortfolioView", () => {
  it("renders tile with index count and total value", () => {
    render(<StockIndexPortfolioView />, { wrapper });
    expect(screen.getByText("STOCK INDEXES")).toBeInTheDocument();
    // $1,140.00 appears in both the summary tile and the index card; check at least one exists
    expect(screen.getAllByText("$1,140.00").length).toBeGreaterThan(0);
  });

  it("renders index card with bot name and state chip", () => {
    render(<StockIndexPortfolioView />, { wrapper });
    // Bot name appears in the card heading and in the stocks table "IN" column
    expect(screen.getAllByText("My NVDA Index").length).toBeGreaterThan(0);
    expect(screen.getByText("Running")).toBeInTheDocument();
  });

  it("renders stocks table with tickers", () => {
    render(<StockIndexPortfolioView />, { wrapper });
    expect(screen.getByText("NVDA")).toBeInTheDocument();
    expect(screen.getByText("AAPL")).toBeInTheDocument();
    expect(screen.getByText("NVIDIA")).toBeInTheDocument();
  });

  it("renders loading skeleton when isPending", () => {
    mockQueryState = { ...mockQueryState, isPending: true, data: undefined };
    render(<StockIndexPortfolioView />, { wrapper });
    // Loading state has aria-busy
    const busy = document.querySelector("[aria-busy='true']");
    expect(busy).not.toBeNull();
  });

  it("renders error state when isError", () => {
    mockQueryState = { ...mockQueryState, isError: true, error: errorMock, data: undefined };
    render(<StockIndexPortfolioView />, { wrapper });
    const alert = screen.getByRole("alert");
    expect(alert).toBeInTheDocument();
  });

  it("renders empty state when no indexes", () => {
    mockQueryState = { ...mockQueryState, data: emptyData };
    render(<StockIndexPortfolioView />, { wrapper });
    expect(screen.getByText("No stock indexes yet")).toBeInTheDocument();
  });

  it("null value renders Not available", () => {
    const dataWithNull = {
      ...mockData,
      total: { ...mockData.total, value: null, result: null },
      indexes: mockData.indexes.map((i) => ({ ...i, value: null, result: null })),
    };
    mockQueryState = { ...mockQueryState, data: dataWithNull };
    render(<StockIndexPortfolioView />, { wrapper });
    const notAvailables = screen.getAllByText("Not available");
    expect(notAvailables.length).toBeGreaterThan(0);
  });

  it("passes axe accessibility check", async () => {
    render(<StockIndexPortfolioView />, { wrapper });
    await waitFor(() => {
      expect(screen.getByRole("article", { name: "My NVDA Index" })).toBeInTheDocument();
    });
    const results = await axe.run(document.body);
    const critical = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );
    expect(critical).toHaveLength(0);
  });
});
