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
    ondoTeam: boolean;
    pairs: unknown;
    ondoPairs: unknown;
    calls: { method: string; path: string; body?: unknown }[];
    /** Trả lời dry-run Start checks; null = chưa trả lời (mặc định). */
    checks: unknown;
    /** `/team/venues/ondo/markets` (market đã có bot team giữ). */
    ondoMarkets: unknown;
  } => ({
    hedgeTeam: true,
    ondoTeam: false,
    pairs: null,
    ondoPairs: null,
    calls: [] as { method: string; path: string; body?: unknown }[],
    checks: null,
    ondoMarkets: { items: [] },
  }),
);

vi.mock("@/lib/markets", () => ({
  useMarketNames: () => ({
    asset: (a: string) => a,
    market: (m: string) => m,
    priceDigits: () => 2,
    info: (m: string) => (m === "BTC-USD" ? { last: "91234.5" } : undefined),
  }),
}));
vi.mock("@/lib/use-media", () => ({
  BELOW_LG: "(max-width: 1023px)",
  useMediaQuery: () => false,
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
  useFeatures: () => ({
    isPending: false,
    data: { hedgeTeam: page.hedgeTeam, ondoTeam: page.ondoTeam },
  }),
  useBuilderFeeRate: () => 10,
  useTwoFactorNeeded: () => false,
}));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: (method: string, path: string, _schema: unknown, opts?: { body?: unknown }) => {
    page.calls.push({ method, path, body: opts?.body });
    if (path === "/api/v1/team/hedge/pairs?venue=ondo") return Promise.resolve(page.ondoPairs);
    if (path === "/api/v1/team/hedge/two-markets") return Promise.resolve(TWO_MARKETS);
    if (path === "/api/v1/bots/checks" && page.checks !== null) return Promise.resolve(page.checks);
    if (path.startsWith("/api/v1/team/hedge/pairs")) return Promise.resolve(page.pairs);
    if (path === "/api/v1/team/venues/ondo/markets") return Promise.resolve(page.ondoMarkets);
    if (path === "/api/v1/team/venues/ondo/key")
      return Promise.resolve({
        keys: [{ environment: "mainnet", last4: "ab12", status: "active" }],
      });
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

// H6e (#730): market Two exchanges; giá SoDEX cao hơn Ondo 0.6 bp → Short SoDEX, Long Ondo Perps.
const TWO_MARKETS = {
  asOf: "2026-12-10T00:00:00.000Z",
  markets: [
    {
      asset: "ETH-USD",
      sodex: {
        market: "ETH-USD",
        fundingRate: null,
        makerFee: "0.00012",
        takerFee: "0.0004",
        maxLeverage: 50,
      },
      ondo: {
        market: "ETH-USD.P",
        fundingRate: null,
        makerFee: "0.00019",
        takerFee: "0.000475",
        maxLeverage: 10,
      },
      sodexLast: { price: "1467.35", at: "2026-12-10T00:00:00.000Z" },
      ondoLast: { price: "1467.26", at: "2026-12-10T00:00:00.000Z" },
    },
    // #744: thiếu giá Ondo → chữ phụ "on both exchanges"; SOL đã có bot team giữ ở Ondo.
    {
      asset: "XAU-USD",
      sodex: {
        market: "XAU-USD",
        fundingRate: null,
        makerFee: null,
        takerFee: null,
        maxLeverage: 10,
      },
      ondo: {
        market: "XAU-USD.P",
        fundingRate: null,
        makerFee: null,
        takerFee: null,
        maxLeverage: 10,
      },
      sodexLast: { price: "4200.1", at: "2026-12-10T00:00:00.000Z" },
      ondoLast: null,
    },
    {
      asset: "SOL-USD",
      sodex: {
        market: "SOL-USD",
        fundingRate: null,
        makerFee: null,
        takerFee: null,
        maxLeverage: 10,
      },
      ondo: {
        market: "SOL-USD.P",
        fundingRate: null,
        makerFee: null,
        takerFee: null,
        maxLeverage: 10,
      },
      sodexLast: null,
      ondoLast: null,
    },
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

// jsdom không có scrollIntoView (Picker cuộn tới dòng đang active).
Element.prototype.scrollIntoView = () => undefined;

afterEach(() => {
  cleanup();
  page.hedgeTeam = true;
  page.ondoTeam = false;
  page.calls = [];
  page.checks = null;
  page.ondoMarkets = { items: [] };
});

/** Chọn trong ô tìm market dùng chung (`Picker`): gõ để lọc rồi bấm dòng. */
async function choose(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
  query: string,
  option: RegExp,
) {
  const input = await screen.findByRole("combobox", { name: label });
  await user.click(input);
  await user.type(input, query);
  await user.click(screen.getByRole("option", { name: option }));
}

const ondoMarket = (market: string, takenBy: unknown = null) => ({
  market,
  disabled: false,
  maxLeverage: "10",
  last: null,
  tickSize: null,
  spreadBps: null,
  bidDepth: null,
  askDepth: null,
  takenBy,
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
    // Two exchanges is locked; Ondo Perps too while Ondo is off for the team.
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

  it("Exits has an optional Close early at in USDC with a one-line explanation (DEC-441)", async () => {
    page.pairs = PAIRS;
    wrap(<HedgeCreate />);
    const exits = await screen.findByRole("region", { name: "Exits" });
    const early = within(exits).getByRole("textbox", { name: /Close early at/ });
    expect(early).toHaveValue("");
    expect(
      within(exits).getByText(
        "When both legs together are up this much after all fees, the bot closes the round and starts the next one. Empty = hold for the full time.",
      ),
    ).toBeInTheDocument();
  });
});

describe("Hedge on Ondo Perps (#734)", () => {
  const ONDO_PAIRS = {
    venue: "ondo",
    windowDays: 30,
    asOf: "2026-12-10T00:00:00.000Z",
    markets: [
      {
        market: "AAPL-USD.P",
        fundingRate: null,
        makerFee: "0.0002",
        takerFee: "0.0005",
        maxLeverage: 10,
      },
      {
        market: "NVDA-USD.P",
        fundingRate: null,
        makerFee: "0.0002",
        takerFee: "0.0005",
        maxLeverage: 10,
      },
    ],
    pairs: [],
  };

  it("lets the team pick Ondo Perps: Ondo markets, key, no builder fee, venue sent to checks", async () => {
    page.ondoTeam = true;
    page.pairs = PAIRS;
    page.ondoPairs = ONDO_PAIRS;
    const user = userEvent.setup();
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    await user.click(screen.getByRole("radio", { name: "Ondo Perps" }));
    expect(await screen.findByText(/Ondo Perps has no pair suggestions/)).toBeInTheDocument();
    // No Ondo funding yet (rule 1.8): Follow funding is locked and the default switches to Random.
    expect(screen.getByRole("radio", { name: "Follow funding" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Random" })).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByText("Follow funding: not available on Ondo Perps yet."),
    ).toBeInTheDocument();
    expect(await screen.findByText("••ab12")).toBeInTheDocument();
    expect(screen.getByText(/No suggestions yet/)).toBeInTheDocument();
    expect(screen.queryByText("Ondo Perps: coming soon")).toBeNull();
    await choose(user, "Market A", "NVDA", /^NVDA-USD\.P/);
    await choose(user, "Market B", "AAPL", /^AAPL-USD\.P/);
    await user.type(screen.getByRole("textbox", { name: /Size per leg/ }), "400");
    await user.type(screen.getByRole("textbox", { name: /Slice size/ }), "200");
    await user.type(screen.getByRole("textbox", { name: /Max loss/ }), "50");
    const round = screen.getByRole("region", { name: "One round" });
    expect(within(round).getByText(/DeskLabs builder fee: none/)).toBeInTheDocument();
    expect(screen.getByText(/Ondo Perps trading fee per fill/)).toBeInTheDocument();
    expect(screen.getByText(/positions on my Ondo Perps mainnet account/)).toBeInTheDocument();
    expect(screen.queryByText(/my SoDEX mainnet account/)).toBeNull();
    await vi.waitFor(
      () => {
        const dry = page.calls.find((c) => c.path === "/api/v1/bots/checks");
        expect(dry?.body).toMatchObject({
          strategy: "hedge",
          venue: "ondo",
          config: {
            venue: "ondo",
            marketA: "NVDA-USD.P",
            marketB: "AAPL-USD.P",
            sides: "random",
          },
        });
      },
      { timeout: 3000 },
    );
  });

  it("back on SoDEX, Follow funding is offered again", async () => {
    page.ondoTeam = true;
    page.pairs = PAIRS;
    page.ondoPairs = ONDO_PAIRS;
    const user = userEvent.setup();
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    await user.click(screen.getByRole("radio", { name: "Ondo Perps" }));
    await user.click(screen.getByRole("radio", { name: "SoDEX" }));
    expect(screen.getByRole("radio", { name: "Follow funding" })).toBeEnabled();
    expect(screen.queryByText("Follow funding: not available on Ondo Perps yet.")).toBeNull();
  });

  it("keeps Ondo Perps locked when Ondo is off for the team", async () => {
    page.pairs = PAIRS;
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    expect(screen.getByRole("radio", { name: "Ondo Perps" })).toBeDisabled();
    expect(screen.getByText("Ondo Perps: coming soon")).toBeInTheDocument();
  });

  it("Two exchanges: one market on both exchanges, sides by price, builder fee on the SoDEX leg only", async () => {
    page.ondoTeam = true;
    page.pairs = PAIRS;
    const user = userEvent.setup();
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    await user.click(screen.getByRole("radio", { name: /Two exchanges/ }));
    expect(screen.getByRole("radio", { name: /Two exchanges/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // No pair suggestions, exchange choice or sides in this mode.
    expect(screen.queryByText("Suggested pairs")).toBeNull();
    expect(screen.queryByRole("radio", { name: "Follow funding" })).toBeNull();
    await choose(user, "Market", "ETH", /^ETH-USD/);
    const sodex = screen.getByText("SoDEX", { selector: "span" }).closest("[data-venue]");
    expect(sodex).toHaveAttribute("data-side", "short");
    expect(sodex).toHaveTextContent("Last 1,467.35 · higher by 0.6 bp");
    expect(
      screen.getByText("Ondo Perps", { selector: "span" }).closest("[data-venue]"),
    ).toHaveAttribute("data-side", "long");
    expect(await screen.findByText("••ab12")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /Max price gap/ })).toHaveValue("0.30");
    await user.type(screen.getByRole("textbox", { name: /Size per leg/ }), "2000");
    await user.type(screen.getByRole("textbox", { name: /Slice size/ }), "200");
    await user.type(screen.getByRole("textbox", { name: /Max loss/ }), "50");
    const round = screen.getByRole("region", { name: "One round" });
    // 2,000 × 2 × (0.012% + 0.01%) + 2,000 × 2 × 0.019% = 0.88 + 0.76.
    expect(within(round).getByText("1.64 USDC")).toBeInTheDocument();
    expect(
      within(round).getByText(
        /SoDEX 0\.012% \/ 0\.04% \+ builder fee 0\.01%, Ondo Perps 0\.019% \/ 0\.0475%/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/never moves money between them/)).toBeInTheDocument();
    await vi.waitFor(
      () => {
        const dry = page.calls.find((c) => c.path === "/api/v1/bots/checks");
        expect(dry?.body).toEqual({
          strategy: "hedge",
          config: expect.objectContaining({
            mode: "two_exchanges",
            venue: "sodex",
            marketA: "ETH-USD",
            marketOndo: "ETH-USD.P",
            maxGapPct: "0.30",
          }) as unknown,
        });
        expect((dry?.body as { config: object }).config).not.toHaveProperty("marketB");
      },
      { timeout: 3000 },
    );
  });

  it("Two exchanges: risk limits read bot limits only (no account limits for multi bots)", async () => {
    page.ondoTeam = true;
    page.pairs = PAIRS;
    page.checks = {
      allOk: true,
      checks: [
        { key: "api_key", ok: true, detail: null },
        { key: "risk_limits", ok: true, detail: "bot_only" },
      ],
    };
    const user = userEvent.setup();
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    await user.click(screen.getByRole("radio", { name: /Two exchanges/ }));
    await choose(user, "Market", "ETH", /^ETH-USD/);
    await user.type(screen.getByRole("textbox", { name: /Size per leg/ }), "2000");
    await user.type(screen.getByRole("textbox", { name: /Slice size/ }), "200");
    await user.type(screen.getByRole("textbox", { name: /Max loss/ }), "50");
    expect(
      await screen.findByText("Bot limits only (max loss, low margin guard)", undefined, {
        timeout: 3000,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Fits account limits")).toBeNull();
  });

  it("Two exchanges: the shared market picker shows both prices, and a market a team bot holds can't be picked (#744)", async () => {
    page.ondoTeam = true;
    page.pairs = PAIRS;
    page.ondoMarkets = {
      items: [
        ondoMarket("ETH-USD.P"),
        ondoMarket("SOL-USD.P", { botId: "b1", mine: false, name: null }),
      ],
    };
    const user = userEvent.setup();
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    await user.click(screen.getByRole("radio", { name: /Two exchanges/ }));
    // Không còn <select> gốc: ô tìm có nhóm Popular rồi A→Z.
    expect(screen.queryByRole("option", { name: /Pick a market/ })).toBeNull();
    const input = await screen.findByRole("combobox", { name: "Market" });
    expect(input.tagName).toBe("INPUT");
    await user.click(input);
    const list = screen.getByRole("listbox");
    expect(within(list).getByRole("group", { name: "Popular" })).toBeInTheDocument();
    expect(within(list).getByRole("group", { name: "USD markets" })).toBeInTheDocument();
    expect(within(list).getByRole("option", { name: /^ETH-USD/ })).toHaveTextContent(
      "SoDEX 1,467.35 · Ondo 1,467.26",
    );
    // Thiếu giá một sàn: "on both exchanges", không hiện số thiếu.
    expect(within(list).getByRole("option", { name: /^XAU-USD/ })).toHaveTextContent(
      "on both exchanges",
    );
    const sol = within(list).getByRole("option", { name: /^SOL-USD/ });
    expect(sol).toHaveAttribute("aria-disabled", "true");
    expect(sol).toHaveTextContent("Taken by a teammate");
    await user.click(sol);
    expect(input).toHaveValue("");
    await user.type(input, "eth");
    await user.click(screen.getByRole("option", { name: /^ETH-USD/ }));
    expect(input).toHaveValue("ETH-USD");
  });

  it("Two exchanges: empty fields say Required. and To start names the one Market field (#744)", async () => {
    page.ondoTeam = true;
    page.pairs = PAIRS;
    const user = userEvent.setup();
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    await user.click(screen.getByRole("radio", { name: /Two exchanges/ }));
    const size = screen.getByRole("textbox", { name: /Size per leg/ });
    await user.type(size, "1");
    await user.clear(size);
    expect(screen.queryByText("Expected a decimal string")).toBeNull();
    expect(screen.queryByText(/Invalid input/)).toBeNull();
    expect(size).toHaveAccessibleDescription(/Required\./);
    expect(screen.getByRole("textbox", { name: /Slice size/ })).toHaveAccessibleDescription(
      /Required\./,
    );
    expect(screen.getByRole("link", { name: "fill in Market" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "fill in Market A" })).toBeNull();
    expect(screen.getByText(/Fill in Market, Size per leg/)).toBeInTheDocument();
  });

  it("One exchange: Market A / B use the shared picker with prices; taken and same-leg markets are locked (#744)", async () => {
    page.ondoTeam = true;
    page.pairs = PAIRS;
    page.ondoPairs = ONDO_PAIRS;
    page.ondoMarkets = {
      items: [
        { ...ondoMarket("NVDA-USD.P"), last: "180.5", tickSize: "0.01" },
        ondoMarket("AAPL-USD.P", { botId: "b2", mine: true, name: "Apple MM" }),
      ],
    };
    const user = userEvent.setup();
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    // SoDEX: chữ phụ là giá gần nhất của market.
    await user.click(screen.getByRole("combobox", { name: "Market A" }));
    expect(screen.getByRole("option", { name: /^BTC-USD/ })).toHaveTextContent("91,234.50");
    await user.click(screen.getByRole("option", { name: /^BTC-USD/ }));
    await user.click(screen.getByRole("combobox", { name: "Market B" }));
    const btc = screen.getByRole("option", { name: /^BTC-USD/ });
    expect(btc).toHaveAttribute("aria-disabled", "true");
    expect(btc).toHaveTextContent("Market A");
    await user.keyboard("{Escape}");
    // Ondo Perps: market đã có bot team giữ thì khoá kèm lý do.
    await user.click(screen.getByRole("radio", { name: "Ondo Perps" }));
    await user.click(await screen.findByRole("combobox", { name: "Market A" }));
    expect(await screen.findByRole("option", { name: /^NVDA-USD\.P/ })).toHaveTextContent("180.50");
    const aapl = screen.getByRole("option", { name: /^AAPL-USD\.P/ });
    expect(aapl).toHaveAttribute("aria-disabled", "true");
    expect(aapl).toHaveTextContent("Your bot Apple MM");
  });

  it("keeps Two exchanges locked when Ondo is off for the team", async () => {
    page.pairs = PAIRS;
    wrap(<HedgeCreate />);
    await screen.findByText("Moved together 91% of the time · last 30 days, 1h candles");
    expect(screen.getByRole("radio", { name: /Two exchanges/ })).toBeDisabled();
  });
});
