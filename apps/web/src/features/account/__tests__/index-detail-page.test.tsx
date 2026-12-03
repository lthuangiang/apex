// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { IndexDetailPage } from "../components/index-detail-page";

// Trang chi tiết index (#642, DEC-417; bản phác `docs/mockups/my-wealth-v3/` màn B): cùng dữ liệu với My Wealth, không
// có biểu đồ, thiếu dữ liệu → "Not available" (không bao giờ 0), nút Edit / Pause / Stop theo trạng thái từ backend.
// Dữ liệu giả, không có địa chỉ ví.

type Reply = { kind: "ok"; body: unknown } | { kind: "error"; error: Error } | { kind: "pending" };

const state = vi.hoisted((): { indexes: Reply; calls: string[] } => ({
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
vi.mock("@/components/workspace", () => ({
  Workspace: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/lib/queries", () => ({
  useTwoFactorNeeded: () => false,
  ME_KEY: ["me"],
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../lib/api")>();
  return {
    ...real,
    api: (_method: string, path: string, schema: { parse: (v: unknown) => unknown }) => {
      state.calls.push(path);
      const r =
        path === "/api/v1/portfolio/stock-indexes" ? state.indexes : ({ kind: "pending" } as const);
      if (r.kind === "pending") return new Promise(() => undefined);
      if (r.kind === "error") return Promise.reject(r.error);
      return Promise.resolve(schema.parse(r.body));
    },
  };
});

const RUN = "00000000-0000-4000-8000-000000000001";
const STOP = "00000000-0000-4000-8000-000000000003";

const stock = (ticker: string, targetPct: number, value: string | null) => ({
  ticker,
  holding: "0.02",
  targetPct,
  avgCost: value === null ? null : "300",
  costHeld: value === null ? null : "6",
  price: value === null ? null : "305",
  value,
});

const body = () => ({
  indexes: [
    {
      botId: RUN,
      name: "Big Tech",
      state: "running",
      stocks: [stock("AAPL", 50, "6.11"), stock("GOOGL", 50, "6.65")],
      value: "12.76",
      cost: "12.5",
      feesTotal: "0.03",
      result: "0.23",
      nextAction: null,
      cash: "0.42",
      rules: {
        rebalanceWhen: "threshold",
        thresholdPct: 5,
        schedule: null,
        buyPlan: {
          amount: "5",
          frequency: "weekly",
          dayOfWeek: 1,
          dayOfMonth: null,
          time: "09:00",
          timeZone: "Asia/Ho_Chi_Minh",
          buyCount: 10,
          buysDone: 2,
        },
        reserve: "40",
      },
      lastRebalanceAt: null,
    },
  ],
  stopped: [
    {
      botId: STOP,
      name: "Chips",
      tickers: ["NVDA", "AMD"],
      stoppedAt: "2026-11-30T05:00:00.000Z",
      holdingsAtStop: 2,
      stocks: [
        { ...stock("NVDA", 60, "59.2"), spotNow: "0.3" },
        { ...stock("AMD", 40, null), spotNow: null },
      ],
      cash: "1",
      rules: null,
      lastRebalanceAt: null,
    },
  ],
  stocks: [],
  total: { value: "12.76", cost: "12.5", result: "0.23", feesTotal: "0.03" },
});

function show(botId: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <IndexDetailPage botId={botId} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.indexes = { kind: "ok", body: body() };
  state.calls = [];
});
afterEach(() => {
  cleanup();
});

describe("Stock Index detail page (#642)", () => {
  it("running index: breadcrumb, header, strip, stocks, weights and rules from the API", async () => {
    show(RUN);
    expect(await screen.findByRole("heading", { level: 1, name: "Big Tech" })).toBeInTheDocument();
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(crumbs).getByRole("link", { name: "Portfolio" })).toHaveAttribute(
      "href",
      "/portfolio",
    );
    expect(within(crumbs).getByRole("link", { name: "My Wealth" })).toHaveAttribute(
      "href",
      "/portfolio?tab=wealth",
    );
    expect(screen.getByText("Apple and Alphabet, equal weights.")).toBeInTheDocument();
    expect(screen.getByText("since start")).toBeInTheDocument();
    expect(screen.getByText("Buys done")).toBeInTheDocument();
    expect(screen.getByText("2 of 10")).toBeInTheDocument();
    // Chưa rebalance lần nào → không có ô Last rebalance (không bịa ngày).
    expect(screen.queryByText("Last rebalance")).toBeNull();
    expect(screen.getByRole("table", { name: "Stocks in Big Tech" })).toBeInTheDocument();
    expect(screen.getByText("Cash in the bot")).toBeInTheDocument();
    const weights = screen.getByRole("region", { name: "Weights" });
    expect(within(weights).getByText("Now / target")).toBeInTheDocument();
    const rules = screen.getByRole("region", { name: "Rules" });
    expect(
      within(rules).getByText(
        "When a stock is 5% away from its target, the bot sells some of it and buys the others.",
      ),
    ).toBeInTheDocument();
    expect(
      within(rules).getByText("$5.00 every Monday 09:00, 10 buys · $40.00 not invested yet"),
    ).toBeInTheDocument();
    expect(within(rules).getByText("2 stocks · weights you set")).toBeInTheDocument();
    expect(within(rules).getByRole("link", { name: "Edit" })).toHaveAttribute(
      "href",
      `/bots/${RUN}/edit`,
    );
    expect(within(rules).getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(within(rules).getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(within(rules).queryByRole("button", { name: "Resume" })).toBeNull();
    // Không có biểu đồ "Value over time" (ngoài phạm vi #639).
    expect(screen.queryByText("Value over time")).toBeNull();
  });

  it("stopped index: Start again, In your Spot now, missing values never 0", async () => {
    show(STOP);
    expect(await screen.findByRole("heading", { level: 1, name: "Chips" })).toBeInTheDocument();
    const t = screen.getByRole("table", { name: "Stocks in Chips" });
    expect(within(t).getByRole("columnheader", { name: "In your Spot now" })).toBeInTheDocument();
    expect(within(t).getAllByText("Not available").length).toBeGreaterThan(0);
    const rules = screen.getByRole("region", { name: "Rules" });
    expect(within(rules).getByRole("button", { name: "Start again" })).toBeInTheDocument();
    expect(within(rules).queryByRole("button", { name: "Pause" })).toBeNull();
    // Không có quy tắc → "Not available", không đoán.
    expect(within(rules).getAllByText("Not available").length).toBe(2);
    expect(screen.queryByText("Buys done")).toBeNull();
  });

  it("unknown bot: a way back to My Wealth", async () => {
    show("00000000-0000-4000-8000-000000000009");
    expect(
      await screen.findByText("This index isn’t in My Wealth. It may have been archived."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to My Wealth" })).toHaveAttribute(
      "href",
      "/portfolio?tab=wealth",
    );
  });

  it("has no axe violations", async () => {
    show(RUN);
    await screen.findByRole("heading", { level: 1, name: "Big Tech" });
    const r = await axe.run(document.body, {
      rules: { region: { enabled: false }, "landmark-unique": { enabled: false } },
    });
    expect(r.violations.map((v) => v.id)).toEqual([]);
  });
});
