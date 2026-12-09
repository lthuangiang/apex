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
          {
            market: "NVDA-USD.P",
            disabled: false,
            maxLeverage: "3",
            spreadBps: "2",
            bidDepth: "50000",
            askDepth: "50000",
            takenBy: null,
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
    const input = screen.getByRole("combobox", { name: /Contract|Market/ });
    expect(input).toHaveValue("DRAM-USD.P");
    // Cùng ô tìm kiếm với SoDEX: market đã có bot team giữ thì không chọn được, chữ phụ ghi lý do.
    await userEvent.clear(input);
    await userEvent.type(input, "MSTR");
    const taken = screen.getByRole("option", { name: /MSTR-USD\.P/ });
    expect(taken).toHaveAttribute("aria-disabled", "true");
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

// DEC-431: chọn market ở ô Contract cũng hạ đòn bẩy về max của market, giống bấm dòng trong bảng.
describe("Ondo market pick clamps leverage (DEC-431)", () => {
  const leverageInput = () => screen.getByRole("textbox", { name: /Leverage/ });
  const setLeverage = async (v: string) => {
    await userEvent.clear(leverageInput());
    await userEvent.type(leverageInput(), v);
  };

  it("from the Contract search box", async () => {
    page.ondoTeam = true;
    page.keys = [KEY];
    show("volume_maker");
    await pickOndo();
    await screen.findByTestId("ondo-markets");
    await setLeverage("8");
    const input = screen.getByRole("combobox", { name: /Contract|Market/ });
    const choose = async (q: string, name: RegExp) => {
      await userEvent.clear(input);
      await userEvent.type(input, q);
      await userEvent.click(screen.getByRole("option", { name }));
    };
    await choose("NVDA", /^NVDA-USD\.P/);
    expect(input).toHaveValue("NVDA-USD.P");
    expect(leverageInput()).toHaveValue("3");
    // Đòn bẩy dưới max thì giữ nguyên.
    await setLeverage("2");
    await choose("DRAM", /^DRAM-USD\.P/);
    expect(leverageInput()).toHaveValue("2");
  });

  it("from the market table, inside a scroll box for long lists", async () => {
    page.ondoTeam = true;
    page.keys = [KEY];
    show("volume_maker");
    await pickOndo();
    const table = await screen.findByTestId("ondo-markets");
    expect(within(table).getByTestId("ondo-markets-scroll")).toHaveClass(
      "max-h-[420px]",
      "overflow-y-auto",
    );
    await setLeverage("8");
    const [nvda] = within(table).getAllByRole("button", { name: "Use NVDA-USD.P" });
    if (nvda === undefined) throw new Error("no NVDA-USD.P row");
    await userEvent.click(nvda);
    expect(leverageInput()).toHaveValue("3");
  });
});

// Follow-up #678: hint Contract / Leverage nói về Ondo Perps khi chọn Ondo; câu chữ SoDEX giữ nguyên từng byte.
const SODEX_COPY = {
  vmContract: "Any SoDEX perp. Thin markets fill less often and can move against your quotes.",
  vmLeverage:
    "1–40×. Lower leverage needs more balance but is safer. Your account cap and the SoDEX market max also apply.",
  contract: "Any SoDEX perp",
  vfLeverage: "Up to the SoDEX maximum for this market",
  fills: "Every fill of this bot as recorded from SoDEX, newest first.",
  stop: "Cancels its open orders on SoDEX. Your assets stay in your account; nothing is sold.",
};

describe("Contract and Leverage hints on Ondo Perps (#678 follow-up)", () => {
  it("SoDEX copy is unchanged byte for byte", () => {
    const f = messages.createBot.fields;
    expect(f.vmContract.hint).toBe(SODEX_COPY.vmContract);
    expect(f.vmLeverage.hint).toBe(SODEX_COPY.vmLeverage);
    expect(f.contract.hint).toBe(SODEX_COPY.contract);
    expect(f.vfLeverage.hint).toBe(SODEX_COPY.vfLeverage);
    expect(messages.agent.fills.subtitle).toBe(SODEX_COPY.fills);
    expect(messages.agent.stopBody).toBe(SODEX_COPY.stop);
  });

  it("every new Ondo key waits for PM review", () => {
    const pending: readonly string[] = messages._pendingReview;
    for (const k of [
      "createBot.venue.hints.vmMarket",
      "createBot.venue.hints.vfMarket",
      "createBot.venue.hints.vmLeverage",
      "createBot.venue.hints.vfLeverage",
      "agent.stopBodyOndo",
      "agent.fills.subtitleOndo",
    ])
      expect(pending).toContain(k);
  });

  it("Market Making: SoDEX hints for regular users, Ondo hints once Ondo is picked", async () => {
    show("volume_maker");
    expect(screen.getByText(SODEX_COPY.vmContract)).toBeInTheDocument();
    expect(screen.getByText(SODEX_COPY.vmLeverage)).toBeInTheDocument();
    cleanup();
    page.ondoTeam = true;
    page.keys = [KEY];
    show("volume_maker");
    await pickOndo();
    await screen.findByTestId("ondo-markets");
    const h = messages.createBot.venue.hints;
    expect(screen.getByText(h.vmMarket)).toBeInTheDocument();
    expect(screen.getByText(h.vmLeverage)).toBeInTheDocument();
    expect(screen.queryByText(/SoDEX perp|SoDEX market max/)).toBeNull();
  });

  it("Volume Builder: Ondo hints once Ondo is picked", async () => {
    page.ondoTeam = true;
    page.keys = [KEY];
    show("volume_farm");
    expect(screen.getByText(SODEX_COPY.contract)).toBeInTheDocument();
    await pickOndo();
    await screen.findByTestId("ondo-markets");
    const h = messages.createBot.venue.hints;
    expect(screen.getByText(h.vfMarket)).toBeInTheDocument();
    expect(screen.getByText(h.vfLeverage)).toBeInTheDocument();
    expect(screen.queryByText(/SoDEX perp|SoDEX maximum/)).toBeNull();
  });
});
