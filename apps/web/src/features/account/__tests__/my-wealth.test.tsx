// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { WealthMeResponse } from "@drift/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { ApiError } from "../../../lib/api";
import { formatDateTime } from "../../../lib/format";
import { quote, yieldQuote } from "../../us-market/__tests__/fixtures";
import { PortfolioPage } from "../components/portfolio-page";

// Portfolio › My Wealth (#592, DEC-402): chỉ đọc; trường null → "Not provided", không bao giờ "0"; ví trống → empty
// state; chưa kết nối → mời kết nối; hết ngân sách weight (429 `sodex_wealth_budget`) → câu busy; công tắc
// `features.usMarket` tắt → không có tab. Dữ liệu là dữ liệu giả, không có địa chỉ ví.

type Reply = { kind: "ok"; body: unknown } | { kind: "error"; error: Error } | { kind: "pending" };

interface State {
  usMarket: boolean;
  tab: string | null;
  wealth: Reply;
  indexes: Reply;
  calls: string[];
}

const state = vi.hoisted((): State => ({
  usMarket: true,
  tab: "wealth",
  wealth: { kind: "pending" },
  indexes: { kind: "pending" },
  calls: [],
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(state.tab === null ? "" : `tab=${state.tab}`),
}));
vi.mock("@/components/workspace", () => ({
  Workspace: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  PageHead: ({ title, subtitle }: { title: string; subtitle: ReactNode }) => (
    <header>
      <h1>{title}</h1>
      <p>{subtitle}</p>
    </header>
  ),
  Card: ({ title, children }: { title?: string; children: ReactNode }) => (
    <section aria-label={title}>
      {title === undefined ? null : <h2>{title}</h2>}
      {children}
    </section>
  ),
}));
vi.mock("@/components/not-connected", () => ({
  NotConnected: ({ message }: { message?: string }) => <p>{message}</p>,
  useSodexMissing: () => false,
}));
vi.mock("@/lib/queries", () => ({
  useFeatures: () => ({ data: { usMarket: state.usMarket } }),
}));
vi.mock("@/lib/markets", () => ({
  useMarketNames: () =>
    Object.assign((m: string) => m, {
      market: (m: string) => m,
      asset: (a: string) => a,
      info: () => undefined,
    }),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../lib/api")>();
  return {
    ...real,
    // Parse bằng schema như `api` thật (giá trị mặc định của zod, ví dụ `stopped: []`, có mặt như trên prod).
    api: (_method: string, path: string, schema: { parse: (v: unknown) => unknown }) => {
      state.calls.push(path);
      const r =
        path === "/api/v1/wealth/me"
          ? state.wealth
          : path === "/api/v1/portfolio/stock-indexes"
            ? state.indexes
            : ({ kind: "pending" } as const);
      if (r.kind === "pending") return new Promise(() => undefined);
      if (r.kind === "error") return Promise.reject(r.error);
      return Promise.resolve(schema.parse(r.body));
    },
  };
});
vi.mock("@/features/desk/components/ask-about-this", () => ({ AskAboutThis: () => null }));
vi.mock("../components/charts", () => ({ Meter: () => null, ShareBar: () => null }));
vi.mock("../components/accounts-row", () => ({
  AccountsRow: () => null,
  CollateralTable: () => null,
}));

/** DataTable có hai vùng cùng tên (khung DataRegion và khung cuộn), như các bảng Portfolio sẵn có: lấy khung ngoài. */
function table(name: string): HTMLElement {
  const [outer] = screen.getAllByRole("region", { name });
  if (outer === undefined) throw new Error(`no region ${name}`);
  return outer;
}

type Ok = Extract<WealthMeResponse, { status: "ok" }>;

const full = (): Ok => ({
  status: "ok",
  readAt: "2026-11-28T03:00:00.000Z",
  summary: {
    currency: "USD",
    totalValue: "2662.72",
    settledValue: "2612.72",
    totalCost: "2680",
    totalPnl: "201.39",
    totalRealizedPnl: "218.67",
    totalUnrealizedPnl: "-17.28",
    totalPnl24h: "12.05",
    inFlightValue: "50",
    complete: true,
  },
  holdings: [
    {
      fundId: "FUND-A",
      name: "Sample Vault Fund",
      fundType: "escrow_vault",
      shares: "1484.31",
      price: "1.01",
      marketValue: "1499.72",
      avgCost: "1",
      unrealizedPnl: "19.72",
      realizedPnl: "0",
      pnl24h: "0.18",
      pendingRedeemShares: "0",
      pendingDepositShares: "0",
      priced: true,
      quote: yieldQuote(),
    },
    {
      fundId: "FUND-B",
      name: "Sample Redeeming Fund",
      fundType: "bridged_vault",
      shares: "33.63",
      price: "4.94",
      marketValue: "166.05",
      avgCost: "5.95",
      unrealizedPnl: "-33.95",
      realizedPnl: "0",
      pnl24h: "-2.23",
      pendingRedeemShares: "10",
      pendingDepositShares: "0",
      priced: true,
      quote: quote(),
    },
  ],
  inFlight: {
    status: "ok",
    items: [
      {
        fundId: "FUND-B",
        name: "Sample Redeeming Fund",
        kind: "redeem",
        stage: null,
        direction: null,
        unit: "shares",
        amount: "10",
        count: 1,
      },
    ],
  },
  activity: {
    status: "ok",
    items: [
      {
        fundId: "FUND-B",
        name: "Sample Redeeming Fund",
        kind: "redeem",
        transactionType: "redeem",
        status: "processing",
        at: null,
        requestedAt: "2026-11-27T03:02:00.000Z",
        shares: "10",
        cost: null,
        proceeds: null,
      },
      {
        fundId: "FUND-A",
        name: "Sample Vault Fund",
        kind: "subscribe",
        transactionType: "recurring_buy",
        status: "failed",
        at: "2026-11-17T02:30:00.000Z",
        requestedAt: null,
        shares: null,
        cost: "25",
        proceeds: null,
      },
    ],
  },
});

const missing = (): Ok => ({
  status: "ok",
  readAt: "2026-11-28T03:00:00.000Z",
  summary: {
    currency: null,
    totalValue: null,
    settledValue: null,
    totalCost: null,
    totalPnl: null,
    totalRealizedPnl: null,
    totalUnrealizedPnl: null,
    totalPnl24h: null,
    inFlightValue: null,
    complete: null,
  },
  holdings: [
    {
      fundId: "FUND-C",
      name: null,
      fundType: null,
      shares: null,
      price: null,
      marketValue: null,
      avgCost: null,
      unrealizedPnl: null,
      realizedPnl: null,
      pnl24h: null,
      pendingRedeemShares: null,
      pendingDepositShares: null,
      priced: false,
    },
  ],
  inFlight: { status: "not_provided" },
  activity: { status: "not_provided" },
});

const empty = (): Ok => ({
  ...full(),
  summary: {
    ...full().summary,
    totalValue: "0",
    totalCost: "0",
    totalPnl: "0",
    inFlightValue: "0",
  },
  holdings: [],
  inFlight: { status: "ok", items: [] },
  activity: { status: "ok", items: [] },
});

// Stock Index trong My Wealth (#632, bản phác wealth-v2 màn 12). Dữ liệu giả.
const indexes = () => ({
  indexes: [
    {
      botId: "00000000-0000-4000-8000-000000000001",
      name: "GAFA",
      state: "running",
      stocks: [
        {
          ticker: "GOOGL",
          holding: "0.1",
          targetPct: 50,
          avgCost: "276.8",
          costHeld: "27.68",
          price: "275.37",
          value: "27.537",
        },
        {
          ticker: "AAPL",
          holding: "0.06",
          targetPct: 50,
          avgCost: null,
          costHeld: null,
          price: "358.52",
          value: "21.5112",
        },
      ],
      value: "49.71",
      cost: "50",
      feesTotal: "0.05",
      result: "-0.29",
      nextAction: { type: "rebalance", threshold: 5 },
    },
    {
      botId: "00000000-0000-4000-8000-000000000002",
      name: "AI leaders",
      state: "running",
      stocks: [
        {
          ticker: "NVDA",
          holding: "0.402",
          targetPct: 60,
          avgCost: "149.2",
          costHeld: "59.98",
          price: "148.12",
          value: "59.54",
        },
        {
          ticker: "GOOGL",
          holding: "0.1",
          targetPct: 40,
          avgCost: "276.8",
          costHeld: "27.68",
          price: "275.37",
          value: "27.537",
        },
      ],
      value: "198.6",
      cost: "200",
      feesTotal: "0.07",
      result: "-1.4",
      nextAction: {
        type: "buy",
        at: Date.UTC(2026, 11, 7, 2, 0),
        amount: "50",
        buyNumber: 3,
        buyCount: 5,
        frequency: "weekly",
      },
    },
  ],
  stocks: [
    {
      ticker: "NVDA",
      name: "NVIDIA",
      inIndexes: ["AI leaders"],
      quantity: "0.402",
      price: "148.12",
      value: "59.54",
      avgCost: "149.2",
      result: "-0.44",
      sharePct: 24,
    },
    {
      ticker: "GOOGL",
      name: "Alphabet",
      inIndexes: ["GAFA", "AI leaders"],
      quantity: "0.2",
      price: "275.37",
      value: "55.07",
      avgCost: "276.8",
      result: "-0.29",
      sharePct: 22.5,
    },
    {
      ticker: "AAPL",
      name: "Apple",
      inIndexes: ["GAFA"],
      quantity: "0.06",
      price: "358.52",
      value: "21.51",
      avgCost: null,
      result: null,
      sharePct: 5.1,
    },
  ],
  total: { value: "248.31", cost: "250", result: "-1.69", feesTotal: "0.12" },
});

/** Một index đang chạy, một đang "Sell and stop", hai đã dừng (một còn giữ, một đã bán hết). Dữ liệu giả. */
const mixedIndexes = () => {
  const base = indexes();
  const [gafa, ai] = base.indexes;
  if (gafa === undefined || ai === undefined) throw new Error("fixture");
  return {
    ...base,
    indexes: [gafa, { ...ai, state: "stopping", selling: true }],
    stopped: [
      {
        botId: "00000000-0000-4000-8000-000000000003",
        name: "Chips",
        tickers: ["NVDA", "AMD"],
        stoppedAt: "2026-11-30T05:00:00.000Z",
        holdingsAtStop: 2,
      },
      {
        botId: "00000000-0000-4000-8000-000000000004",
        name: "Old basket",
        tickers: ["MSFT"],
        stoppedAt: "2026-11-20T05:00:00.000Z",
        holdingsAtStop: 0,
      },
    ],
  };
};

const noIndexes = () => ({
  indexes: [],
  stocks: [],
  total: { value: null, cost: "0", result: null, feesTotal: "0" },
});

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <PortfolioPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.usMarket = true;
  state.tab = "wealth";
  state.wealth = { kind: "pending" };
  state.indexes = { kind: "ok", body: noIndexes() };
  state.calls = [];
});
afterEach(() => {
  cleanup();
});

describe("Portfolio › My Wealth (#592)", () => {
  it("switch off: no tabs, the Trading view stays even with ?tab=wealth, Wealth is never read", () => {
    state.usMarket = false;
    show();
    expect(screen.queryByRole("tablist", { name: "Portfolio views" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Portfolio" })).toBeInTheDocument();
    expect(state.calls).not.toContain("/api/v1/wealth/me");
  });

  it("tabs switch between Trading and My Wealth; Wealth is read only on its tab", async () => {
    state.tab = null;
    state.wealth = { kind: "ok", body: full() };
    show();
    const tabs = screen.getByRole("tablist", { name: "Portfolio views" });
    expect(within(tabs).getByRole("tab", { name: "Trading" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(state.calls).not.toContain("/api/v1/wealth/me");
    fireEvent.click(within(tabs).getByRole("tab", { name: "My Wealth" }));
    expect(await screen.findByRole("heading", { name: "Funds you hold" })).toBeInTheDocument();
    expect(state.calls).toContain("/api/v1/wealth/me");
  });

  it("renders totals, funds and activity from the API; read-only (no invest / redeem / move buttons)", async () => {
    state.wealth = { kind: "ok", body: full() };
    show();
    await screen.findByRole("region", { name: "Total value" });
    expect(screen.getByRole("heading", { name: "My Wealth" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "Your stock indexes run by DeskLabs bots, and what you hold on SoDEX Wealth.",
      ),
    ).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Total value" })).getByText("$2,662.72"));
    expect(within(screen.getByRole("region", { name: "Total cost" })).getByText("$2,680.00"));
    const result = screen.getByRole("region", { name: "Total result" });
    expect(within(result).getByText("+$201.39")).toBeInTheDocument();
    expect(within(result).getByText("Realized +$218.67 · open −$17.28")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "24h" })).getByText("+$12.05"));
    const inFlight = screen.getByRole("region", { name: "Being processed" });
    expect(within(inFlight).getByText("$50.00")).toBeInTheDocument();
    expect(within(inFlight).getByText("1 request")).toBeInTheDocument();

    const funds = table("Funds you hold");
    expect(within(funds).getByText("Sample Vault Fund")).toBeInTheDocument();
    expect(within(funds).getByText("Vault · 10.00 shares redeeming")).toBeInTheDocument();
    expect(within(funds).getByText("−$33.95")).toBeInTheDocument();

    const activity = table("Activity");
    expect(within(activity).getByText("Redeem")).toBeInTheDocument();
    expect(within(activity).getByText("10.00 shares")).toBeInTheDocument();
    expect(within(activity).getByText("Processing")).toBeInTheDocument();
    expect(within(activity).getByText("Recurring buy")).toBeInTheDocument();
    expect(within(activity).getByText("$25.00")).toBeInTheDocument();
    expect(within(activity).getByText("Failed")).toBeInTheDocument();

    // Link ra ngoài, tab mới (DEC-402: chỉ đọc trong DeskLabs).
    const open = screen.getByRole("link", { name: "Open SoDEX Wealth ↗" });
    expect(open).toHaveAttribute("target", "_blank");
    expect(open).toHaveAttribute("rel", "noopener noreferrer");

    const can = screen.getByRole("region", { name: "What DeskLabs can do here" });
    expect(within(can).getByText("Invest, redeem or move funds")).toBeInTheDocument();
    expect(within(can).getByText("Never")).toBeInTheDocument();

    // Quy tắc 1: không có nút / link nạp, rút, chuyển.
    const actions = [...screen.queryAllByRole("button"), ...screen.queryAllByRole("link")].map(
      (el) => el.textContent,
    );
    for (const text of actions)
      expect(text).not.toMatch(/deposit|withdraw|transfer|invest|redeem|move/i);
  });

  it("missing fields show Not provided, never 0", async () => {
    state.wealth = { kind: "ok", body: missing() };
    show();
    const total = await screen.findByRole("region", { name: "Total value" });
    expect(within(total).getByText("Not provided")).toBeInTheDocument();
    for (const label of ["Total cost", "Total result", "24h", "Being processed"]) {
      const tile = screen.getByRole("region", { name: label });
      expect(within(tile).getByText("Not provided")).toBeInTheDocument();
      expect(tile.textContent).not.toMatch(/\$0|(^|\D)0(\.0+)?(\D|$)/);
    }
    const funds = table("Funds you hold");
    // Tên thiếu → mã quỹ SoDEX trả; 6 ô số + 5 ô số liệu thị trường (#614, không có `quote`) → "Not provided".
    expect(within(funds).getByText("FUND-C")).toBeInTheDocument();
    expect(within(funds).getAllByText("Not provided")).toHaveLength(11);
    expect(within(funds).queryByText(/(^|\D)0\.00%/)).toBeNull();
    expect(within(funds).queryByText(/\$0/)).toBeNull();
    const activity = screen.getByRole("region", { name: "Activity" });
    expect(within(activity).getByText("Not provided")).toBeInTheDocument();
  });

  it("#614: holdings show returns, dividend, APY only for the yield fund, session, source and time", async () => {
    state.wealth = { kind: "ok", body: full() };
    show();
    await screen.findByRole("heading", { name: "Funds you hold" });
    const funds = table("Funds you hold");
    for (const h of ["1M return", "1Y return", "Dividend yield", "APY, 7 days", "Market session"])
      expect(within(funds).getByRole("columnheader", { name: h })).toBeInTheDocument();
    expect(within(funds).queryByRole("columnheader", { name: /volume|liquidity/i })).toBeNull();
    const row = (name: string) => {
      const tr = within(funds).getByText(name).closest("tr");
      if (tr === null) throw new Error(name);
      return within(tr);
    };
    const vault = row("Sample Vault Fund");
    expect(vault.getByText("4.24%")).toBeInTheDocument();
    expect(
      vault.getByText(`Yield: morpho_graphql, ${formatDateTime("2026-11-28T11:28:03Z")}`),
    ).toBeInTheDocument();
    const other = row("Sample Redeeming Fund");
    expect(other.getByText("−13.98%")).toBeInTheDocument();
    expect(other.getByText("+24.12%")).toBeInTheDocument();
    expect(other.getByText("0.21%")).toBeInTheDocument();
    expect(other.getByText("Closed")).toBeInTheDocument();
    expect(
      other.getByText(`Price: coin_price_1m, ${formatDateTime("2026-11-28T11:31:58Z")}`),
    ).toBeInTheDocument();
    // Quỹ không có lợi suất `ready`: ô APY "Not provided".
    expect(other.getAllByText("Not provided")).toHaveLength(1);
    expect(
      screen.getByText(
        "Returns, dividend yield and APY as SoDEX reports them. Past results are not a forecast.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/no yield or return figures/)).toBeNull();
  });

  it("not connected: invites to connect SoDEX", async () => {
    state.wealth = { kind: "ok", body: { status: "not_connected" } };
    show();
    expect(
      await screen.findByText("Connect your SoDEX account to see what you hold on SoDEX Wealth."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Total value" })).toBeNull();
  });

  it("nothing on Wealth: empty state instead of zero tiles", async () => {
    state.wealth = { kind: "ok", body: empty() };
    show();
    expect(
      await screen.findByRole("heading", { name: "Nothing on SoDEX Wealth yet" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Total value" })).toBeNull();
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.getByRole("region", { name: "What DeskLabs can do here" })).toBeInTheDocument();
  });

  it("own weight budget (429 sodex_wealth_budget): busy message, not Not provided", async () => {
    state.wealth = {
      kind: "error",
      error: new ApiError("RATE_LIMITED", 429, {
        reason: "sodex_wealth_budget",
        retryAfterMs: 20_000,
      }),
    };
    show();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("SoDEX Wealth is busy. Try again in a minute.")).toBeVisible();
    expect(screen.queryByText("Not provided")).toBeNull();
  });

  it("has no axe violations", async () => {
    state.wealth = { kind: "ok", body: full() };
    show();
    await screen.findByRole("heading", { name: "Funds you hold" });
    // landmark-unique: DataTable dùng chung (packages/ui) đặt cùng tên cho khung và vùng cuộn, như mọi bảng Portfolio.
    const r = await axe.run(document.body, {
      rules: { region: { enabled: false }, "landmark-unique": { enabled: false } },
    });
    expect(r.violations.map((v) => v.id)).toEqual([]);
  });

  describe("Stock Index (#632, wealth-v2 mockup 12)", () => {
    it("shows without any build flag: tiles, cards, look-through table, Where and Share", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "ok", body: indexes() };
      show();
      const hero = await screen.findByRole("region", { name: "Stock indexes" });
      expect(within(hero).getByText("$248.31")).toBeVisible();
      expect(within(hero).getByText("2 indexes · held in your Spot account")).toBeVisible();
      expect(
        within(screen.getByRole("region", { name: "Put in" })).getByText("$250.00"),
      ).toBeVisible();
      const result = screen.getByRole("region", { name: "Result" });
      expect(within(result).getByText("−$1.69")).toBeVisible();
      expect(within(result).getByText("After fees paid: $0.12")).toBeVisible();
      const wealth = screen.getByRole("region", { name: "On SoDEX Wealth" });
      expect(within(wealth).getByText("$2,662.72")).toBeVisible();
      // Có index: hàng ô của bản phác 12 thay cho hàng ô Wealth cũ.
      expect(screen.queryByRole("region", { name: "Total value" })).toBeNull();

      expect(screen.getByRole("heading", { name: "Your stock indexes" })).toBeVisible();
      expect(screen.getByRole("link", { name: "Create an index" })).toHaveAttribute(
        "href",
        "/stock-index/new",
      );
      const gafa = screen.getByRole("article", { name: "GAFA" });
      expect(within(gafa).getByText("GOOGL · AAPL · rebalance at 5 points")).toBeVisible();
      expect(within(gafa).getByText("Next check at 5 points drift")).toBeVisible();
      expect(within(gafa).getByRole("link", { name: "Open GAFA" })).toHaveAttribute(
        "href",
        "/agent/00000000-0000-4000-8000-000000000001",
      );
      const ai = screen.getByRole("article", { name: "AI leaders" });
      expect(within(ai).getByText("NVDA · GOOGL · weekly buy 3 of 5")).toBeVisible();
      expect(within(ai).getByText(/^Next buy Mon, Dec 7 · 50\.00 vUSDC$/)).toBeVisible();

      const stocks = table("All stocks you hold through indexes");
      expect(within(stocks).getByText("GAFA, AI leaders")).toBeVisible();
      expect(within(stocks).getByText("24.0%")).toBeVisible();
      expect(within(stocks).getByText("$149.20")).toBeVisible();
      expect(within(stocks).getAllByText("Not available").length).toBe(2);
      expect(screen.getByRole("region", { name: "Where it also shows" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Make a share card" })).toBeDisabled();
      // Phần Wealth vẫn ở dưới.
      expect(screen.getByRole("heading", { name: "Funds you hold" })).toBeVisible();
    });

    it("shows indexes even when nothing is on SoDEX Wealth", async () => {
      state.wealth = { kind: "ok", body: empty() };
      state.indexes = { kind: "ok", body: indexes() };
      show();
      expect(await screen.findByRole("heading", { name: "Your stock indexes" })).toBeVisible();
      expect(screen.getByRole("heading", { name: "Nothing on SoDEX Wealth yet" })).toBeVisible();
    });

    it("shows indexes when the Wealth read fails", async () => {
      state.wealth = { kind: "error", error: new Error("boom") };
      state.indexes = { kind: "ok", body: indexes() };
      show();
      // Wealth thử lại một lần (~1 s) trước khi báo lỗi.
      expect(
        await screen.findByRole("heading", { name: "Your stock indexes" }, { timeout: 4000 }),
      ).toBeVisible();
      expect(screen.getByRole("alert")).toBeVisible();
      expect(screen.queryByRole("region", { name: "On SoDEX Wealth" })).toBeNull();
    });

    it("no indexes: Wealth tiles stay and a card invites to create one", async () => {
      state.wealth = { kind: "ok", body: full() };
      show();
      expect(await screen.findByRole("heading", { name: "No stock indexes yet" })).toBeVisible();
      expect(screen.getByRole("region", { name: "Total value" })).toBeVisible();
      expect(screen.queryByRole("region", { name: "Stock indexes" })).toBeNull();
    });

    it("stock index read fails: retry alert, Wealth still shows", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "error", error: new Error("boom") };
      show();
      expect(await screen.findByText("Couldn't load stock indexes. Try again.")).toBeVisible();
      expect(screen.getByRole("heading", { name: "Funds you hold" })).toBeVisible();
    });

    it("missing values show Not available, never 0", async () => {
      const body = {
        ...indexes(),
        total: { value: null, cost: "250", result: null, feesTotal: "0.12" },
      };
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "ok", body };
      show();
      const hero = await screen.findByRole("region", { name: "Stock indexes" });
      expect(within(hero).getByText("Not available")).toBeVisible();
      expect(within(hero).queryByText("$0.00")).toBeNull();
    });

    it("state labels come from the shared bot states; Sell and stop shows Selling…", async () => {
      const base = indexes();
      const [gafa, ai] = base.indexes;
      if (gafa === undefined || ai === undefined) throw new Error("fixture");
      for (const [st, selling, label] of [
        ["running", false, "Running"],
        ["paused", false, "Paused"],
        ["starting", false, "Starting…"],
        ["pausing", false, "Pausing…"],
        ["resuming", false, "Resuming…"],
        ["stopping", false, "Stopping…"],
        ["stopping", true, "Selling…"],
      ] as const) {
        state.wealth = { kind: "ok", body: full() };
        state.indexes = {
          kind: "ok",
          body: { ...base, indexes: [gafa, { ...ai, state: st, selling }] },
        };
        show();
        const card = await screen.findByRole("article", { name: "AI leaders" });
        expect(within(card).getByText(label)).toBeVisible();
        expect(within(card).queryByText("Draft")).toBeNull();
        cleanup();
      }
    });

    it("stopped indexes: own list, no live value, Sold when nothing is held", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "ok", body: mixedIndexes() };
      show();
      const list = await screen.findByRole("region", { name: "Stopped indexes" });
      const items = within(list).getAllByRole("listitem");
      expect(items).toHaveLength(2);
      const [chips, old] = items;
      if (chips === undefined || old === undefined) throw new Error("rows");
      expect(within(chips).getByText("Chips")).toBeVisible();
      expect(within(chips).getByText("NVDA · AMD")).toBeVisible();
      expect(
        within(chips).getByText("Stopped Nov 30, 2026 · Holdings at stop: 2 stocks"),
      ).toBeVisible();
      expect(within(chips).getByRole("link", { name: "Open Chips" })).toHaveAttribute(
        "href",
        "/agent/00000000-0000-4000-8000-000000000003",
      );
      expect(within(chips).queryByText(/\$/)).toBeNull();
      expect(within(old).getByText("Stopped Nov 20, 2026 · Sold")).toBeVisible();
      // Không có thẻ index cho bot đã dừng; hint đếm index đang theo dõi.
      expect(screen.queryByRole("article", { name: "Chips" })).toBeNull();
      expect(
        within(screen.getByRole("region", { name: "Stock indexes" })).getByText(
          "2 indexes · held in your Spot account",
        ),
      ).toBeVisible();
      expect(
        within(screen.getByRole("article", { name: "AI leaders" })).getByText("Selling…"),
      ).toBeVisible();
    });

    it("only stopped indexes: stopped list, no index tiles", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = {
        kind: "ok",
        body: { ...noIndexes(), stopped: mixedIndexes().stopped },
      };
      show();
      expect(await screen.findByRole("region", { name: "Stopped indexes" })).toBeVisible();
      expect(screen.queryByRole("region", { name: "Stock indexes" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "No stock indexes yet" })).toBeNull();
      expect(screen.getByRole("region", { name: "Total value" })).toBeVisible();
    });

    it("tiny amounts: no −$0.00, quantities keep up to 6 decimals", async () => {
      const w = full();
      const [fund] = w.holdings;
      if (fund === undefined) throw new Error("fixture");
      const activity = w.activity.status === "ok" ? w.activity.items : [];
      const tiny: Ok = {
        ...w,
        holdings: [
          {
            ...fund,
            name: "Tiny Fund",
            shares: "0.004042",
            unrealizedPnl: "-0.0004",
            pnl24h: "-0.0004",
          },
        ],
        activity: {
          status: "ok",
          items: activity.map((a) => (a.shares === null ? a : { ...a, shares: "0.004042" })),
        },
      };
      const base = indexes();
      const [nvda, ...rest] = base.stocks;
      if (nvda === undefined) throw new Error("fixture");
      state.wealth = { kind: "ok", body: tiny };
      state.indexes = {
        kind: "ok",
        body: { ...base, stocks: [{ ...nvda, quantity: "0.004042", result: "-0.0004" }, ...rest] },
      };
      show();
      await screen.findByRole("heading", { name: "Funds you hold" });
      const funds = table("Funds you hold");
      expect(within(funds).getByText("0.004042")).toBeVisible();
      expect(within(funds).queryByText("−$0.00")).toBeNull();
      expect(within(funds).getAllByText("$0.00").length).toBeGreaterThan(0);
      expect(within(table("Activity")).getByText("0.004042 shares")).toBeVisible();
      const stocks = table("All stocks you hold through indexes");
      expect(within(stocks).getByText("0.004042")).toBeVisible();
      expect(within(stocks).queryByText("−$0.00")).toBeNull();
      expect(document.body.textContent).not.toContain("−$0.00");
    });

    it("has no axe violations", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "ok", body: mixedIndexes() };
      show();
      await screen.findByRole("heading", { name: "Your stock indexes" });
      const r = await axe.run(document.body, {
        rules: { region: { enabled: false }, "landmark-unique": { enabled: false } },
      });
      expect(r.violations.map((v) => v.id)).toEqual([]);
    });
  });
});
