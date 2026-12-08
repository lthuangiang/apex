// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { CreateBot } from "../components/create-bot";
import { FIELDS } from "../fields";

// #678 (bản phác docs/mockups/ondo-team 03): ô chọn Exchange chỉ cho team có `ondoTeam`, bảng market Ondo với market đã
// có bot team bị khoá, Before it starts không builder fee (không ô trần tuần, DEC-426). Người dùng thường: không
// có gì mới. API giả; không key thật.

const page = vi.hoisted(() => ({
  ondoTeam: false,
  keys: [] as unknown[],
  calls: [] as { method: string; path: string; body?: unknown }[],
}));

vi.mock("@/lib/markets", () => ({
  useMarketNames: () => ({ asset: (a: string) => a, market: (m: string) => m }),
  useMarkets: () => ({ data: { items: [] } }),
  useMarketLast: () => ({ data: undefined }),
}));
vi.mock("../components/market-picker", () => ({
  MarketPicker: ({ value }: { value: string }) => <span>{value}</span>,
}));
vi.mock("../components/amount-lines", () => ({ AmountLines: () => null }));
vi.mock("@/components/workspace-shell", () => ({
  WorkspaceShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/not-connected", () => ({
  NotConnected: () => null,
  useSodexMissing: () => false,
}));
vi.mock("@/lib/queries", () => ({
  ME_KEY: ["me"],
  useMe: () => ({ data: { role: "team", timezone: "UTC", defaultMaxLossPct: null } }),
  useFeatures: () => ({ data: { mmFee: null, ondoTeam: page.ondoTeam } }),
  useBuilderFeeRate: () => 3,
  useTwoFactorNeeded: () => false,
}));
vi.mock("@/lib/use-media", () => ({
  BELOW_LG: "(max-width: 1023px)",
  useMediaQuery: () => false,
}));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: (method: string, path: string, _schema: unknown, opts?: { body?: unknown }) => {
    page.calls.push({ method, path, body: opts?.body });
    if (path === "/api/v1/team/venues/ondo/key") return Promise.resolve({ keys: page.keys });
    if (path === "/api/v1/team/venues/ondo/markets")
      return Promise.resolve({
        items: [
          {
            market: "DRAM-USD.P",
            disabled: false,
            maxLeverage: "10",
            spreadBps: "3.1",
            bidDepth: "84000",
            askDepth: "79000",
            takenBy: null,
          },
          {
            market: "MSTR-USD.P",
            disabled: false,
            maxLeverage: "10",
            spreadBps: null,
            bidDepth: null,
            askDepth: null,
            takenBy: { botId: "b1", mine: false, name: null },
          },
        ],
      });
    return new Promise(() => undefined);
  },
}));
vi.mock("../components/ai-params", () => ({
  AiPanel: () => <div data-testid="ai-panel" />,
  useAiParameters: () => ({
    enabled: true,
    state: {
      paramSource: "manual",
      mode: "manual",
      sources: {},
      placeholders: {},
      loading: false,
      needsCapital: false,
    },
  }),
}));
vi.mock("../components/start-checks", () => ({
  CheckList: () => null,
  leverageWarning: () => null,
  useDryRunChecks: () => ({
    query: { data: undefined, error: null },
    valid: false,
    invalidKeys: [],
  }),
}));
vi.mock("../components/visual-panel", () => ({
  VisualPanel: () => <div data-testid="visual" />,
}));
vi.mock("../components/market-chart", () => ({
  MarketChart: () => <div data-testid="market-chart" />,
}));
vi.mock("../components/mm-markets", () => ({
  MmSuggestions: () => <div data-testid="mm-suggestions" />,
}));

afterEach(() => {
  cleanup();
  page.ondoTeam = false;
  page.keys = [];
  page.calls = [];
});
Element.prototype.scrollIntoView = () => undefined;
vi.setConfig({ testTimeout: 20_000 });

const KEY = {
  environment: "mainnet",
  last4: "4f2a",
  scopes: ["trade"],
  whitelistedIps: ["192.0.2.10"],
  connectedAt: "2026-12-08T03:00:00.000Z",
};

const show = (strategy: keyof typeof FIELDS = "volume_maker") =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <CreateBot strategy={strategy} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

const pickOndo = () => userEvent.click(screen.getByRole("radio", { name: "Ondo Perps · Team" }));

describe("Create bot for regular users (#678)", () => {
  it("shows no exchange picker, no Ondo copy and calls no Ondo endpoint", () => {
    show("volume_maker");
    expect(screen.queryByRole("region", { name: "Exchange" })).toBeNull();
    expect(screen.queryByText("New · team only")).toBeNull();
    expect(screen.getByTestId("market-chart")).toBeInTheDocument();
    expect(screen.getByTestId("ai-panel")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Weekly cost cap/)).toBeNull();
    expect(page.calls.some((c) => c.path.includes("/ondo/"))).toBe(false);
  });

  it("team users see no picker on strategies that don't run on Ondo", () => {
    page.ondoTeam = true;
    show("spot_grid");
    expect(screen.queryByRole("region", { name: "Exchange" })).toBeNull();
  });
});

describe("Create bot on Ondo Perps for team (#678)", () => {
  it("lists Ondo markets, locks a market a teammate holds, and drops SoDEX-only parts", async () => {
    page.ondoTeam = true;
    page.keys = [KEY];
    show("volume_maker");
    expect(screen.getByRole("region", { name: "Exchange" })).toBeInTheDocument();
    await pickOndo();
    expect(await screen.findByText("••4f2a")).toBeInTheDocument();
    const table = await screen.findByTestId("ondo-markets");
    expect(within(table).getAllByText("Taken by a teammate").length).toBeGreaterThan(0);
    expect(within(table).getAllByRole("button", { name: "Use MSTR-USD.P" })[0]).toBeDisabled();
    expect(within(table).getAllByText(messages.common.missing.notAvailable).length).toBeGreaterThan(
      0,
    );
    // Không có chart / AI / gợi ý market / bậc builder fee của SoDEX.
    expect(screen.queryByTestId("market-chart")).toBeNull();
    expect(screen.queryByTestId("ai-panel")).toBeNull();
    expect(screen.queryByTestId("mm-suggestions")).toBeNull();
    // Before it starts: không builder fee, thưởng "không đọc được".
    expect(screen.getByText(messages.createBot.beforeStart.ondo.fee)).toBeInTheDocument();
    expect(screen.getByText(messages.createBot.beforeStart.ondo.rewards)).toBeInTheDocument();
    expect(screen.queryByText(/DeskLabs builder fee 0\./)).toBeNull();

    const [dram] = within(table).getAllByRole("button", { name: "Use DRAM-USD.P" });
    if (dram === undefined) throw new Error("no DRAM-USD.P row");
    await userEvent.click(dram);
    const select = screen.getByRole("combobox", { name: /Contract|Market/ });
    expect(select).toHaveValue("DRAM-USD.P");
    const taken = within(select).getByRole("option", { name: /MSTR-USD\.P/ });
    expect(taken).toBeDisabled();
  });

  it("adds no extra field on an Ondo Volume Builder (DEC-426: no weekly cost cap input)", async () => {
    page.ondoTeam = true;
    page.keys = [KEY];
    show("volume_farm");
    await pickOndo();
    await screen.findByTestId("ondo-markets");
    expect(screen.queryByLabelText(/Weekly cost cap/)).toBeNull();
  });

  it("links to Settings › Ondo Perps when no mainnet key is connected", async () => {
    page.ondoTeam = true;
    show("volume_maker");
    await pickOndo();
    const link = await screen.findByRole("link", { name: /Open Settings › Ondo Perps/ });
    expect(link).toHaveAttribute("href", "/settings?tab=ondo");
  });
});
