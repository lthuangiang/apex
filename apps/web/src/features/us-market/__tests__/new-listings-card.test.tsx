// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { NewListingRow, NewListingsResponse } from "@drift/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import messages from "../../../../messages/en.json";
import { NewListingsCard } from "../components/new-listings-card";

// Bảng "New on SoDEX" (#618, bản phác wealth-v2 màn 06): dữ liệu từ `GET /api/v1/markets/new`, "Listed" = Today / N days
// ago, nút theo loại tài sản, sổ lệnh thiếu → "Not provided" / "–", không có gì mới → empty state.

const NOW = Date.parse("2026-11-29T12:00:00Z");
const state = vi.hoisted<{ data: unknown; error: boolean }>(() => ({ data: null, error: false }));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  api: (_m: string, path: string) => {
    if (path !== "/api/v1/markets/new") return new Promise(() => undefined);
    return state.error
      ? Promise.reject(new Error("SODEX_UNAVAILABLE"))
      : Promise.resolve(state.data);
  },
}));
vi.mock("@/lib/queries", () => ({ useFeatures: () => ({ data: { usMarket: true } }) }));

const AXE = {
  runOnly: {
    type: "tag" as const,
    values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
  },
  rules: { "color-contrast": { enabled: false } },
};

const day = (n: number) => new Date(NOW - n * 86_400_000 - 60_000).toISOString();
const depth = {
  bidsNotional: "4200",
  asksNotional: "3900",
  bidLevels: 10,
  askLevels: 10,
  label: "thin" as const,
  maxPositionUsd: "3900",
};
const rows: NewListingRow[] = [
  {
    kind: "spot",
    what: "spot_stock",
    symbol: "vAVGO_vUSDC",
    name: "Broadcom",
    maxLeverage: null,
    listedAt: new Date(NOW - 3_600_000).toISOString(),
    action: "add_to_index",
    bookStatus: "trading",
    depth,
  },
  {
    kind: "fund",
    what: "fund",
    symbol: "fund-ant",
    name: "ANT Believers Index",
    maxLeverage: null,
    listedAt: day(4),
    action: "invest",
    bookStatus: null,
    depth: null,
  },
  {
    kind: "perps",
    what: "perps",
    symbol: "ANT-USD",
    name: "Anthropic",
    maxLeverage: 10,
    listedAt: day(5),
    action: "start_bot",
    bookStatus: null,
    depth: null,
  },
];
const response = (items: NewListingRow[]): NewListingsResponse => ({
  readAt: new Date(NOW).toISOString(),
  windowDays: 30,
  items,
});

function show() {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <main>
          <NewListingsCard now={NOW} />
        </main>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}
const rowOf = async (name: string) => {
  const row = (await screen.findByText(name)).closest("tr");
  if (row === null) throw new Error(`row ${name} not found`);
  return within(row);
};

beforeEach(() => {
  state.data = response(rows);
  state.error = false;
});
afterEach(() => {
  cleanup();
});

describe("New on SoDEX", () => {
  it("shows each new asset with its kind, Listed, order book and action", async () => {
    show();
    expect(screen.getByRole("heading", { name: "New on SoDEX" })).toBeInTheDocument();
    const avgo = await rowOf("vAVGO / vUSDC");
    expect(avgo.getByText("Broadcom")).toBeInTheDocument();
    expect(avgo.getByText("Spot stock")).toBeInTheDocument();
    expect(avgo.getByText("Today")).toBeInTheDocument();
    expect(avgo.getByText("Trading")).toBeInTheDocument();
    expect(avgo.getByText("$4,200.00 / $3,900.00")).toBeInTheDocument();
    expect(avgo.getByRole("link", { name: "Add vAVGO / vUSDC to an index" })).toHaveAttribute(
      "href",
      "/stock-index",
    );

    const fund = await rowOf("ANT Believers Index");
    expect(fund.getByText("SoDEX Wealth fund")).toBeInTheDocument();
    expect(fund.getByText("4 days ago")).toBeInTheDocument();
    expect(fund.getByText("–")).toBeInTheDocument();
    const invest = fund.getByRole("link", {
      name: "Invest in ANT Believers Index on SoDEX (opens in a new tab)",
    });
    expect(invest).toHaveAttribute("href", "https://sodex.com/wealth");
    expect(invest).toHaveAttribute("rel", "noopener noreferrer");

    const ant = await rowOf("ANT-USD");
    expect(ant.getByText("Anthropic · max 10x")).toBeInTheDocument();
    expect(ant.getByText("5 days ago")).toBeInTheDocument();
    // Không đọc được sổ: "Not provided", không bao giờ 0.
    expect(ant.getByText("Not provided")).toBeInTheDocument();
    expect(ant.getByRole("link", { name: "Start a bot on ANT-USD" })).toHaveAttribute(
      "href",
      "/bots?tab=catalog&market=ANT-USD&engine=perps",
    );
    expect(
      screen.getByText('"Listed" is when DeskLabs first saw the market trading on SoDEX.'),
    ).toBeInTheDocument();
    expect(document.getElementById("new-on-sodex")).not.toBeNull();
  });

  it("nothing new: empty state, no rows", async () => {
    state.data = response([]);
    show();
    expect(
      await screen.findByText("No new assets on SoDEX in the last 30 days."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /to an index/ })).toBeNull();
  });

  it("API error: a short message, no numbers", async () => {
    state.error = true;
    show();
    expect(
      await screen.findByText("Couldn’t read new SoDEX listings. Try again in a moment."),
    ).toBeInTheDocument();
  });

  it("has no axe violations (rows and empty)", async () => {
    const { container, unmount } = show();
    await rowOf("ANT-USD");
    expect((await axe.run(container, AXE)).violations).toEqual([]);
    unmount();
    state.data = response([]);
    const empty = show();
    await screen.findByText("No new assets on SoDEX in the last 30 days.");
    expect((await axe.run(empty.container, AXE)).violations).toEqual([]);
  });
});
