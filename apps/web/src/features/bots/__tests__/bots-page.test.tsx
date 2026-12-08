// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { BotsPage } from "../components/bots-page";

// Strategy Lab (báo cáo test E21, E22; DEC-210): phí builder trên mọi thẻ, giải thích SoPoints ở thẻ
// khối lượng, khối rỗng có nút sang catalog.

const tab = vi.hoisted(() => ({ value: "catalog" }));
const flags = vi.hoisted<{
  adaptiveDca: boolean;
  usMarket: boolean;
  builderFees: Record<string, number>;
  mmFee: unknown;
  ondoTeam?: boolean;
}>(() => ({
  adaptiveDca: false,
  usMarket: false,
  builderFees: {},
  mmFee: null,
}));
const list = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(`tab=${tab.value}`),
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
}));
vi.mock("@/components/workspace-shell", () => ({
  WorkspaceShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/workspace", () => ({
  PageHead: ({ title, action }: { title: string; action?: ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {action}
    </header>
  ),
}));
vi.mock("@/lib/queries", () => ({
  useMe: () => ({ data: { role: "user" } }),
  useSodexConnection: () => ({ data: undefined, isSuccess: false, isPending: true }),
  useFeatures: () => ({ data: undefined }),
}));
vi.mock("@/lib/markets", () => ({
  useMarketNames: () =>
    Object.assign((m: string) => m, {
      market: (m: string) => m,
      asset: (a: string) => a,
      info: () => undefined,
    }),
}));
vi.mock("@/lib/use-media", () => ({ useMediaQuery: () => false }));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: (_m: string, path: string) => {
    if (path === "/api/v1/features")
      return Promise.resolve({
        volumeMaker: true,
        volumeFarm: true,
        aiDesk: false,
        adaptiveDca: flags.adaptiveDca,
        usMarket: flags.usMarket,
        builderFees: flags.builderFees,
        mmFee: flags.mmFee,
        ondoTeam: flags.ondoTeam === true,
      });
    if (path.startsWith("/api/v1/bots")) return Promise.resolve({ items: list.items });
    return new Promise(() => undefined);
  },
}));

const show = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <BotsPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

afterEach(() => {
  flags.adaptiveDca = false;
  flags.usMarket = false;
  flags.builderFees = {};
  flags.mmFee = null;
  flags.ondoTeam = false;
  list.items = [];
  cleanup();
});

describe("Strategy Lab", () => {
  it("shows the builder fee on every catalog card and explains SoPoints on volume cards", async () => {
    tab.value = "catalog";
    show();
    // Thẻ khối lượng hiện sau khi cờ tính năng tải xong.
    const sopoints = await screen.findAllByText(/^SoPoints are SoDEX’s rewards/);
    expect(sopoints).toHaveLength(2);
    const cards = screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.closest("li") as HTMLElement);
    expect(cards.length).toBe(10);
    for (const c of cards) expect(within(c).getByText(/^Builder fee /)).toBeInTheDocument();
    // Market Making: mặc định 0.003% kèm bảng 3 bậc (docs/mockups/mm-fee-tiers 2a).
    const [mmCard] = cards;
    if (mmCard === undefined) throw new Error("no Market Making card");
    expect(within(mmCard).getByText("Builder fee 0.003%")).toBeInTheDocument();
    expect(within(mmCard).getAllByRole("row")).toHaveLength(4);
  });

  it("Market Making card shows a team-set rate (0.01%) as the user's own rate, with the ladder", async () => {
    // Báo cáo "Builder fee 0.01%" trên thẻ Market Making: mức team đặt tay cho tài khoản (DEC-159), không phải lỗi.
    flags.builderFees = { volume_maker: 10 };
    flags.mmFee = { rate: 10, source: "custom", volume30d: null, nextVolume: null, nextRate: null };
    tab.value = "catalog";
    show();
    expect(
      await screen.findByText(
        "Set for your account by DeskLabs. Volume tiers don’t apply while this rate is set.",
      ),
    ).toBeInTheDocument();
    const mmCard = screen
      .getByRole("heading", { level: 2, name: "Market Making" })
      .closest("li") as HTMLElement;
    expect(within(mmCard).getByText("Your builder fee")).toBeInTheDocument();
    expect(within(mmCard).getByText("0.01%")).toBeInTheDocument();
    expect(within(mmCard).getAllByRole("row")).toHaveLength(4);
    expect(within(mmCard).queryByText("You")).not.toBeInTheDocument();
  });

  it("offers a way to the catalog when there are no bots yet", async () => {
    tab.value = "mine";
    show();
    expect(await screen.findByText("No bots yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Browse strategies" })).toHaveAttribute(
      "href",
      "/bots?tab=catalog",
    );
  });
});

describe("AI Adaptive DCA (Beta, DEC-218)", () => {
  it("shows the Beta chip, with the short note for screen readers, on its catalog card", async () => {
    flags.adaptiveDca = true;
    tab.value = "catalog";
    show();
    const heading = await screen.findByRole("heading", { level: 2, name: /^AI Adaptive DCA/ });
    expect(within(heading).getByText("Beta")).toHaveAttribute(
      "title",
      "Still being tested. Use small amounts.",
    );
    expect(heading).toHaveTextContent("Beta: Still being tested. Use small amounts.");
    // Thẻ khác không có Beta.
    const others = screen
      .getAllByRole("heading", { level: 2 })
      .filter((h) => h !== heading && within(h).queryByText("Beta") !== null);
    expect(others).toEqual([]);
  });
});

describe("paper bots in the bot list (SL-01, PB-01)", () => {
  it("shows Paper as the mode and names the rejected order as simulated", async () => {
    tab.value = "mine";
    list.items = [
      {
        id: "01a1ab7e-2236-76d7-b9a7-37aa8624c581",
        name: "Futures Grid · BTC",
        strategy: "futures_grid",
        market: "BTC-USD",
        engine: "perps",
        state: "paused",
        reasonCode: "ORDER_REJECTED",
        needsAttention: false,
        activeVersion: 1,
        netPnl: "-0.02",
        capital: "100",
        capitalUnit: "quote",
        marketLabel: null,
        fills: 1,
        waiting: null,
        mode: "paper",
        createdAt: "2026-11-05T11:35:00.000Z",
        updatedAt: "2026-11-05T11:35:36.000Z",
      },
    ];
    show();
    const row = (await screen.findByText("Futures Grid · BTC")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Paper")).toBeInTheDocument();
    expect(within(row).queryByText("Mainnet")).toBeNull();
    expect(within(row).getByText("Paused: a simulated order was rejected")).toBeInTheDocument();
    expect(within(row).queryByText(/SoDEX rejected/)).toBeNull();
  });
});

describe("Signal Research news bots in the bot list (#472)", () => {
  it("shows the strategy name and Multi-market, never a raw key or an empty market", async () => {
    tab.value = "mine";
    list.items = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Stock Monitor",
        strategy: "news_signal",
        market: "",
        engine: "perps",
        state: "running",
        reasonCode: null,
        needsAttention: false,
        activeVersion: 1,
        netPnl: null,
        capital: null,
        capitalUnit: "quote",
        marketLabel: null,
        fills: 0,
        waiting: null,
        mode: "live",
        createdAt: "2026-11-22T10:00:00.000Z",
        updatedAt: "2026-11-22T10:00:00.000Z",
      },
    ];
    show();
    const row = (await screen.findByText("Stock Monitor")).closest("tr") as HTMLElement;
    expect(within(row).getAllByText("Multi-market").length).toBeGreaterThan(0);
    expect(row).toHaveTextContent("Signal Research");
    expect(row).not.toHaveTextContent("createBot.strategies");
    expect(row).not.toHaveTextContent(/(^|\s)· Signal Research/);
  });
});

describe("US Market (DEC-402, #591)", () => {
  const cardOf = (name: string) => {
    const card = screen.getByRole("heading", { level: 2, name }).closest("li");
    if (card === null) throw new Error(`no ${name} card`);
    return within(card);
  };

  it("shows the banner to /markets/us and Trades chips when the switch is on; tabs unchanged", async () => {
    flags.usMarket = true;
    tab.value = "catalog";
    show();
    const banner = await screen.findByRole("region", {
      name: "Anthropic markets: vANT and ANT-USD",
    });
    expect(within(banner).getByText("NEW ON SODEX")).toBeInTheDocument();
    expect(within(banner).getByRole("link", { name: "See US Market" })).toHaveAttribute(
      "href",
      "/markets/us",
    );
    expect(screen.getAllByRole("tab").map((t) => t.textContent.replace(/\d+$/, ""))).toEqual([
      "My bots",
      "Strategy catalog",
    ]);
    expect(cardOf("Futures Grid").getByText("Trades ANT-USD")).toBeInTheDocument();
    expect(cardOf("Futures DCA").getByText("Trades ANT-USD")).toBeInTheDocument();
    expect(cardOf("Spot DCA").getByText("Trades vANT")).toBeInTheDocument();
    expect(cardOf("Spot Grid").getByText("Trades vANT")).toBeInTheDocument();
    expect(cardOf("Funding Arbitrage").queryByText(/^Trades /)).not.toBeInTheDocument();
  });

  it("hides the banner and the Trades chips when the switch is off", async () => {
    tab.value = "catalog";
    show();
    await screen.findAllByText(/^SoPoints are SoDEX’s rewards/);
    expect(screen.queryByRole("link", { name: "See US Market" })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Trades /)).not.toBeInTheDocument();
  });

  it("writes the spot builder fee as on sells, perps without it", async () => {
    tab.value = "catalog";
    show();
    await screen.findAllByText(/^SoPoints are SoDEX’s rewards/);
    expect(cardOf("Spot Grid").getByText("Builder fee 0.01% on sells")).toBeInTheDocument();
    expect(cardOf("Futures Grid").getByText("Builder fee 0.01%")).toBeInTheDocument();
  });
});

describe("exchange badge and filter (#678, mockup ondo-team 04)", () => {
  const bot = (id: string, name: string, venue?: "sodex" | "ondo") => ({
    id,
    name,
    strategy: "volume_maker",
    market: venue === "ondo" ? "DRAM-USD.P" : "ETH-USD",
    engine: "perps",
    state: "running",
    reasonCode: null,
    needsAttention: false,
    activeVersion: 1,
    netPnl: null,
    capital: null,
    capitalUnit: "quote",
    marketLabel: null,
    fills: 0,
    waiting: null,
    mode: "live",
    ...(venue === undefined ? {} : { venue }),
    createdAt: "2026-12-08T03:00:00.000Z",
    updatedAt: "2026-12-08T03:00:00.000Z",
  });

  it("regular users: no Exchange column, filter or badge", async () => {
    tab.value = "mine";
    list.items = [bot("21111111-1111-4111-8111-111111111111", "MM ETH")];
    show();
    const row = (await screen.findByText("MM ETH")).closest("tr") as HTMLElement;
    expect(within(row).queryByText("SoDEX")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Exchange" })).toBeNull();
    expect(screen.queryByText("Exchange")).toBeNull();
  });

  it("team with Ondo: Exchange column with badges and an exchange filter", async () => {
    flags.ondoTeam = true;
    tab.value = "mine";
    list.items = [
      bot("21111111-1111-4111-8111-111111111111", "MM ETH", "sodex"),
      bot("31111111-1111-4111-8111-111111111111", "MM DRAM", "ondo"),
    ];
    show();
    expect(await screen.findByRole("columnheader", { name: "Exchange" })).toBeInTheDocument();
    const ondoRow = (await screen.findByText("MM DRAM")).closest("tr") as HTMLElement;
    expect(within(ondoRow).getByText("Ondo Perps")).toBeInTheDocument();
    const filter = screen.getByRole("combobox", { name: /Exchange/ });
    await userEvent.selectOptions(filter, "ondo");
    expect(screen.queryByText("MM ETH")).toBeNull();
    expect(screen.getByText("MM DRAM")).toBeInTheDocument();
  });
});
