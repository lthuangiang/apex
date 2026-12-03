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
  useTwoFactorNeeded: () => false,
  ME_KEY: ["me"],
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
      cash: "0.66",
      rules: {
        rebalanceWhen: "threshold",
        thresholdPct: 5,
        schedule: null,
        buyPlan: null,
        reserve: null,
      },
      lastRebalanceAt: null,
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
      cash: "1.2",
      rules: {
        rebalanceWhen: "threshold",
        thresholdPct: 5,
        schedule: null,
        buyPlan: {
          amount: "50",
          frequency: "weekly",
          dayOfWeek: 1,
          dayOfMonth: null,
          time: "09:00",
          timeZone: "Asia/Ho_Chi_Minh",
          buyCount: 5,
          buysDone: 2,
        },
        reserve: "150",
      },
      lastRebalanceAt: null,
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
        stocks: [
          {
            ticker: "NVDA",
            holding: "0.4",
            targetPct: 50,
            avgCost: "149",
            costHeld: "59.6",
            price: "148.12",
            value: "59.248",
            spotNow: "0.3",
          },
          {
            ticker: "AMD",
            holding: "0.1",
            targetPct: 50,
            avgCost: null,
            costHeld: null,
            price: null,
            value: null,
            spotNow: null,
          },
        ],
        cash: "1",
        rules: null,
        lastRebalanceAt: null,
      },
      {
        botId: "00000000-0000-4000-8000-000000000004",
        name: "Old basket",
        tickers: ["MSFT"],
        stoppedAt: "2026-11-20T05:00:00.000Z",
        holdingsAtStop: 0,
        stocks: [
          {
            ticker: "MSFT",
            holding: "0",
            targetPct: 100,
            avgCost: null,
            costHeld: null,
            price: "493.34",
            value: "0",
            spotNow: "0",
          },
        ],
        cash: "0",
        rules: null,
        lastRebalanceAt: null,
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
    // Không có index: tổng = quỹ; không có ô Fees paid, không có dòng "Indexes · Funds".
    expect(within(screen.getByRole("region", { name: "Total value" })).getByText("$2,662.72"));
    expect(within(screen.getByRole("region", { name: "Put in" })).getByText("$2,680.00"));
    const result = screen.getByRole("region", { name: "Result" });
    expect(within(result).getByText("+$201.39")).toBeInTheDocument();
    expect(within(result).getByText("after fees")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Fees paid" })).toBeNull();
    // Có yêu cầu đang chờ → ô "Being processed".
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

    // "What DeskLabs can do here" gộp thành một câu (Alerts tắt với user này → ô nhỏ chỉ có câu đó).
    const can = screen.getByRole("region", { name: "What DeskLabs can do here" });
    expect(
      within(can).getByText(
        "DeskLabs sees your funds and results and sends alerts. It never invests, redeems or moves funds.",
      ),
    ).toBeInTheDocument();

    // Quy tắc 1: không có nút / link nạp, rút, chuyển.
    const actions = [...screen.queryAllByRole("button"), ...screen.queryAllByRole("link")].map(
      (el) => el.textContent,
    );
    for (const text of actions)
      expect(text).not.toMatch(/deposit|withdraw|transfer|invest|redeem|move/i);
  });

  it("no requests waiting: no Being processed tile", async () => {
    const w = full();
    state.wealth = {
      kind: "ok",
      body: {
        ...w,
        summary: { ...w.summary, inFlightValue: "0" },
        inFlight: { status: "ok", items: [] },
      },
    };
    show();
    await screen.findByRole("region", { name: "Total value" });
    expect(screen.queryByRole("region", { name: "Being processed" })).toBeNull();
  });

  it("missing fields show Not provided, never 0", async () => {
    state.wealth = { kind: "ok", body: missing() };
    show();
    const total = await screen.findByRole("region", { name: "Total value" });
    expect(within(total).getByText("Not provided")).toBeInTheDocument();
    for (const label of ["Put in", "Result"]) {
      const tile = screen.getByRole("region", { name: label });
      expect(within(tile).getByText("Not provided")).toBeInTheDocument();
      expect(tile.textContent).not.toMatch(/\$0|(^|\D)0(\.0+)?(\D|$)/);
    }
    const funds = table("Funds you hold");
    // Tên thiếu → mã quỹ SoDEX trả; 6 ô số + 3 cột số liệu thị trường + Market dưới tên quỹ (#614, không có `quote`) →
    // "Not provided" (review PM #644: Market / Source nằm trong ô Fund; không có `quote` thì không có dòng Source).
    expect(within(funds).getByText("FUND-C")).toBeInTheDocument();
    expect(within(funds).getAllByText("Not provided")).toHaveLength(10);
    expect(within(funds).queryByText(/(^|\D)0\.00%/)).toBeNull();
    expect(within(funds).queryByText(/\$0/)).toBeNull();
    expect(screen.getByText("SoDEX Wealth activity: Not provided")).toBeInTheDocument();
  });

  it("#614: holdings show returns, dividend, APY only for the yield fund, session, source and time", async () => {
    state.wealth = { kind: "ok", body: full() };
    show();
    await screen.findByRole("heading", { name: "Funds you hold" });
    const funds = table("Funds you hold");
    for (const h of ["1M return", "1Y return", "Dividend yield", "APY, 7 days"])
      expect(within(funds).getByRole("columnheader", { name: h })).toBeInTheDocument();
    // Review PM #644: Market và Source nằm dưới tên quỹ trong ô Fund (không còn cột riêng) để bảng không bị cắt cột.
    expect(within(funds).queryByRole("columnheader", { name: "Market session" })).toBeNull();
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

  describe("Stock Index (#641, My Wealth v3 mockup A)", () => {
    it("totals add running indexes and funds; index cards with rules, strip and constituents table", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "ok", body: indexes() };
      show();
      const hero = await screen.findByRole("region", { name: "Total value" });
      // 248.31 (index) + 2662.72 (quỹ).
      expect(within(hero).getByText("$2,911.03")).toBeVisible();
      expect(within(hero).getByText("Indexes $248.31 · Funds $2,662.72")).toBeVisible();
      expect(
        within(screen.getByRole("region", { name: "Put in" })).getByText("$2,930.00"),
      ).toBeVisible();
      const result = screen.getByRole("region", { name: "Result" });
      expect(within(result).getByText("+$199.70")).toBeVisible();
      expect(within(result).getByText("after fees · indexes + funds")).toBeVisible();
      expect(
        within(screen.getByRole("region", { name: "Fees paid" })).getByText("$0.12"),
      ).toBeVisible();

      expect(screen.getByRole("heading", { name: "Your stock indexes" })).toBeVisible();
      expect(screen.getByRole("link", { name: "Create an index" })).toHaveAttribute(
        "href",
        "/stock-index/new",
      );
      const gafa = screen.getByRole("article", { name: "GAFA" });
      expect(within(gafa).getByText("Rebalances when a stock drifts 5% from target")).toBeVisible();
      expect(within(gafa).getByText("Rebalance at 5% drift")).toBeVisible();
      expect(within(gafa).getByText("−$0.29 · −0.6%")).toBeVisible();
      expect(within(gafa).getByRole("link", { name: "Open bot GAFA" })).toHaveAttribute(
        "href",
        "/agent/00000000-0000-4000-8000-000000000001",
      );
      expect(within(gafa).getByRole("link", { name: "Edit" })).toHaveAttribute(
        "href",
        "/bots/00000000-0000-4000-8000-000000000001/edit",
      );
      const ai = screen.getByRole("article", { name: "AI leaders" });
      expect(
        within(ai).getByText("Buy plan $50.00 weekly, buy 3 of 5 next Mon 09:00", { exact: false }),
      ).toBeVisible();
      expect(within(ai).getByText("Buy $50.00 · Mon 09:00")).toBeVisible();

      const stocks = table("Stocks in GAFA");
      for (const h of [
        "#",
        "Stock",
        "Price",
        "Target",
        "Now",
        "Shares",
        "Value",
        "Avg cost",
        "Result",
      ])
        expect(within(stocks).getByRole("columnheader", { name: h })).toBeInTheDocument();
      expect(within(stocks).queryByRole("columnheader", { name: "In your Spot now" })).toBeNull();
      expect(within(stocks).getByText("Alphabet")).toBeVisible();
      // Now = 27.537 / (27.537 + 21.5112) = 56.1%.
      expect(within(stocks).getByText("56.1%")).toBeVisible();
      // Result = value − giá vốn đang giữ (27.537 − 27.68); AAPL không có giá vốn → Not available.
      expect(within(stocks).getByText("−$0.14")).toBeVisible();
      expect(within(stocks).getAllByText("Not available").length).toBe(2);
      expect(within(stocks).getByText("Cash in the bot")).toBeVisible();
      expect(within(stocks).getByText("$0.66")).toBeVisible();
      // Không còn bảng look-through / Where / Share của bản cũ.
      expect(
        screen.queryByRole("region", { name: "All stocks you hold through indexes" }),
      ).toBeNull();
      expect(screen.getByRole("heading", { name: "Funds you hold" })).toBeVisible();
    });

    it("shows indexes even when nothing is on SoDEX Wealth", async () => {
      state.wealth = { kind: "ok", body: empty() };
      state.indexes = { kind: "ok", body: indexes() };
      show();
      expect(await screen.findByRole("heading", { name: "Your stock indexes" })).toBeVisible();
      expect(screen.getByRole("heading", { name: "Nothing on SoDEX Wealth yet" })).toBeVisible();
      expect(
        within(screen.getByRole("region", { name: "Total value" })).getByText("$248.31"),
      ).toBeVisible();
    });

    it("Wealth read fails: indexes show, totals are Not provided (no partial sum)", async () => {
      state.wealth = { kind: "error", error: new Error("boom") };
      state.indexes = { kind: "ok", body: indexes() };
      show();
      // Wealth thử lại một lần (~1 s) trước khi báo lỗi.
      expect(
        await screen.findByRole("heading", { name: "Your stock indexes" }, { timeout: 4000 }),
      ).toBeVisible();
      await screen.findByRole("alert", {}, { timeout: 4000 });
      const hero = screen.getByRole("region", { name: "Total value" });
      expect(within(hero).getByText("Not provided")).toBeVisible();
      expect(within(hero).getByText("Indexes $248.31 · Funds Not provided")).toBeVisible();
    });

    it("no indexes: Wealth tiles stay and a card invites to create one", async () => {
      state.wealth = { kind: "ok", body: full() };
      show();
      expect(await screen.findByRole("heading", { name: "No stock indexes yet" })).toBeVisible();
      expect(screen.getByRole("region", { name: "Total value" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Your stock indexes" })).toBeNull();
    });

    it("stock index read fails: retry alert, Wealth still shows, total Not provided", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "error", error: new Error("boom") };
      show();
      expect(await screen.findByText("Couldn't load stock indexes. Try again.")).toBeVisible();
      expect(screen.getByRole("heading", { name: "Funds you hold" })).toBeVisible();
      expect(
        within(screen.getByRole("region", { name: "Total value" })).getByText("Not provided"),
      ).toBeVisible();
    });

    it("missing index values show Not available / Not provided, never 0", async () => {
      const base = indexes();
      const body = {
        ...base,
        indexes: base.indexes.map((i) => ({
          ...i,
          value: null,
          result: null,
          cash: null,
          stocks: i.stocks.map((s) => ({ ...s, price: null, value: null })),
        })),
        total: { value: null, cost: "250", result: null, feesTotal: "0.12" },
      };
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "ok", body };
      show();
      const hero = await screen.findByRole("region", { name: "Total value" });
      expect(within(hero).getByText("Not provided")).toBeVisible();
      const gafa = screen.getByRole("article", { name: "GAFA" });
      expect(within(gafa).queryByText("$0.00")).toBeNull();
      expect(within(gafa).queryByText("0.0%")).toBeNull();
      expect(within(gafa).getAllByText("Not available").length).toBeGreaterThan(4);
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
        // Edit chỉ ở trạng thái sửa được (không ở trạng thái chuyển tiếp).
        const editable = st === "running" || st === "paused";
        expect(within(card).queryByRole("link", { name: "Edit" }) !== null).toBe(editable);
        cleanup();
      }
    });

    it("stopped indexes: own card with stocks at stop and In your Spot now, not in totals", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "ok", body: mixedIndexes() };
      show();
      const chips = await screen.findByRole("article", { name: "Chips" });
      expect(within(chips).getByText("Stopped Nov 30, 2026")).toBeVisible();
      expect(
        within(chips).getByText(
          "DeskLabs no longer trades these stocks. They stay in your SoDEX Spot account.",
        ),
      ).toBeVisible();
      expect(within(chips).getByRole("button", { name: "Start again" })).toBeVisible();
      expect(within(chips).getByRole("link", { name: "Open bot Chips" })).toHaveAttribute(
        "href",
        "/agent/00000000-0000-4000-8000-000000000003",
      );
      expect(within(chips).queryByRole("link", { name: "Edit" })).toBeNull();
      const t = table("Stocks in Chips");
      expect(within(t).getByRole("columnheader", { name: "In your Spot now" })).toBeVisible();
      const row = (tk: string) => {
        const tr = within(t).getAllByText(tk)[0]?.closest("tr") ?? null;
        if (tr === null) throw new Error(tk);
        return within(tr);
      };
      expect(row("NVDA").getByText("0.40")).toBeVisible();
      expect(row("NVDA").getByText("0.30")).toBeVisible();
      // Không đọc được số dư thật → Not available, không phải 0.
      expect(row("AMD").getAllByText("Not available").length).toBeGreaterThan(0);
      expect(
        within(chips).getByText(
          "Shares are what the bot held when it stopped. “In your Spot now” is your whole SoDEX Spot balance of that stock, read from SoDEX, not only what this index bought. It can differ if you bought or sold that stock on SoDEX.",
        ),
      ).toBeVisible();
      const old = screen.getByRole("article", { name: "Old basket" });
      expect(within(old).getByText("Stopped Nov 20, 2026 · Sold")).toBeVisible();
      // Tổng chỉ gồm index đang chạy (DEC-414): 248.31 + 2662.72.
      expect(
        within(screen.getByRole("region", { name: "Total value" })).getByText("$2,911.03"),
      ).toBeVisible();
      expect(
        within(screen.getByRole("article", { name: "AI leaders" })).getByText("Selling…"),
      ).toBeVisible();
    });

    it("#647: below-minimum Spot remainder gets a note; Start again explains it continues", async () => {
      const base = mixedIndexes();
      const [chipsIdx, ...rest] = base.stopped;
      if (chipsIdx === undefined) throw new Error("fixture");
      const [nvda, ...others] = chipsIdx.stocks;
      const body = {
        ...base,
        stopped: [
          { ...chipsIdx, stocks: [{ ...nvda, spotNow: "0.001", belowMinOrder: true }, ...others] },
          ...rest,
        ],
      };
      state.wealth = { kind: "ok", body: full() };
      state.indexes = { kind: "ok", body };
      show();
      const chips = await screen.findByRole("article", { name: "Chips" });
      const t = table("Stocks in Chips");
      const rowOf = (tk: string) => {
        const tr = within(t).getAllByText(tk)[0]?.closest("tr") ?? null;
        if (tr === null) throw new Error(tk);
        return within(tr);
      };
      const note = "Below SoDEX's minimum order, can't be sold";
      expect(rowOf("NVDA").getByText(note)).toBeVisible();
      expect(rowOf("AMD").queryByText(note)).toBeNull();
      fireEvent.click(within(chips).getByRole("button", { name: "Start again" }));
      const dialog = await screen.findByRole("dialog");
      expect(
        within(dialog).getByText(
          "It continues from the stocks this bot holds and doesn't buy the basket again. Cost basis and buy plan progress carry over. DeskLabs checks your SoDEX Spot balance first.",
        ),
      ).toBeVisible();
      expect(within(dialog).queryByText(/fresh session/)).toBeNull();
    });

    it("only stopped indexes: stopped cards, funds-only totals, no invite card", async () => {
      state.wealth = { kind: "ok", body: full() };
      state.indexes = {
        kind: "ok",
        body: { ...noIndexes(), stopped: mixedIndexes().stopped },
      };
      show();
      expect(await screen.findByRole("article", { name: "Chips" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "No stock indexes yet" })).toBeNull();
      expect(
        within(screen.getByRole("region", { name: "Total value" })).getByText("$2,662.72"),
      ).toBeVisible();
      expect(screen.queryByRole("region", { name: "Fees paid" })).toBeNull();
    });

    it("activity: 6 newest rows across funds and indexes, filters, Show more", async () => {
      const w = full();
      const fundItems = Array.from({ length: 5 }, (_, i) => ({
        fundId: "FUND-A",
        name: "Sample Vault Fund",
        kind: "redeem",
        transactionType: "redeem",
        status: "completed",
        at: `2026-11-${String(10 + i)}T03:00:00.000Z`,
        requestedAt: null,
        shares: "1",
        cost: null,
        proceeds: null,
      }));
      state.wealth = { kind: "ok", body: { ...w, activity: { status: "ok", items: fundItems } } };
      state.indexes = {
        kind: "ok",
        body: {
          ...indexes(),
          activity: [
            {
              botId: "00000000-0000-4000-8000-000000000001",
              name: "GAFA",
              at: "2026-12-01T02:00:00.000Z",
              kind: "buy",
              amount: "5",
            },
            {
              botId: "00000000-0000-4000-8000-000000000001",
              name: "GAFA",
              at: "2026-11-30T11:22:00.000Z",
              kind: "stopped",
              amount: null,
            },
          ],
        },
      };
      show();
      await screen.findByRole("heading", { name: "Activity" });
      const rows = () => within(table("Activity")).getAllByRole("row").slice(1);
      expect(rows()).toHaveLength(6);
      // Mới nhất trước: lần mua của index.
      expect(within(rows()[0] ?? document.body).getByText("Buy (index)")).toBeVisible();
      expect(within(rows()[0] ?? document.body).getByText("$5.00")).toBeVisible();
      expect(within(rows()[1] ?? document.body).getByText("Stopped")).toBeVisible();
      expect(within(rows()[1] ?? document.body).getByText("—")).toBeVisible();
      expect(screen.getByText("Showing 6 of 7")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Show more" }));
      expect(rows()).toHaveLength(7);
      expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Indexes" }));
      expect(screen.getByRole("button", { name: "Indexes" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(rows()).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: "Funds" }));
      expect(rows()).toHaveLength(5);
      expect(within(table("Activity")).queryByText("GAFA")).toBeNull();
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
      const [gafa, ...rest] = base.indexes;
      if (gafa === undefined) throw new Error("fixture");
      state.wealth = { kind: "ok", body: tiny };
      state.indexes = {
        kind: "ok",
        body: {
          ...base,
          indexes: [
            {
              ...gafa,
              stocks: gafa.stocks.map((s) => ({
                ...s,
                holding: "0.004042",
                value: "1.0000",
                costHeld: "1.0004",
              })),
            },
            ...rest,
          ],
        },
      };
      show();
      await screen.findByRole("heading", { name: "Funds you hold" });
      const funds = table("Funds you hold");
      expect(within(funds).getByText("0.004042")).toBeVisible();
      expect(within(funds).queryByText("−$0.00")).toBeNull();
      expect(within(table("Activity")).getByText("0.004042 shares")).toBeVisible();
      const stocks = table("Stocks in GAFA");
      expect(within(stocks).getAllByText("0.004042").length).toBe(2);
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
