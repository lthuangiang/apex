// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { HIDDEN_STRATEGIES, isHiddenStrategy } from "@drift/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import messages from "../../../../messages/en.json";
import Page from "../../../app/bots/new/[strategy]/page";
import { AgentPage } from "../components/agent-page";
import { FIELDS, isLaunched } from "../fields";

// DEC-434 (#708): 7 chiến lược ẩn khỏi giao diện tạo bot, chỉ ở UI. Route `/bots/new/<ẩn>` về danh
// mục; bot đã có của chiến lược ẩn vẫn mở được Trading Agent và màn sửa.

const BOT_ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-12-10T10:00:00.000Z";

const nav = vi.hoisted(() => ({
  redirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT ${to}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));
const state = vi.hoisted((): { bot: Record<string, unknown> } => ({ bot: {} }));

vi.mock("next/navigation", () => ({
  redirect: nav.redirect,
  notFound: nav.notFound,
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => `/agent/${BOT_ID}`,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMe: () => ({ data: { role: "user", timezone: "UTC" } }),
  useNotifications: () => ({ data: undefined }),
  useFeatures: () => ({ data: undefined }),
  useTwoFactorNeeded: () => false,
}));
vi.mock("@/components/workspace-shell", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  WorkspaceShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...real,
    api: (_method: string, path: string, schema: z.ZodType) => {
      const p = new URL(path, "http://x").pathname;
      if (p === "/api/v1/bots") return Promise.resolve(schema.parse({ items: [state.bot] }));
      if (p === `/api/v1/bots/${BOT_ID}`)
        return Promise.resolve(
          schema.parse({
            bot: state.bot,
            versions: [
              {
                id: "44444444-4444-4444-8444-444444444444",
                version: 1,
                config: GRID,
                paramSource: "manual",
                status: "active",
                appliedAt: NOW,
                createdAt: NOW,
              },
            ],
            events: [],
            openOrders: 0,
            serverTime: NOW,
            recentErrors: [],
          }),
        );
      return Promise.reject(new real.ApiError("NOT_FOUND", 404));
    },
  };
});

const GRID = {
  market: "BTC-USD",
  direction: "long",
  leverage: 2,
  marginMode: "cross",
  lowerPrice: "90",
  upperPrice: "110",
  gridLevels: 5,
  spacing: "arithmetic",
  margin: "200",
  maxLoss: "50",
  stopBelow: "80",
  onStop: "keep_position",
};

const open = (strategy: string) =>
  Page({ params: Promise.resolve({ strategy }), searchParams: Promise.resolve({}) });

beforeEach(() => {
  nav.redirect.mockClear();
  nav.notFound.mockClear();
  globalThis.ResizeObserver = class {
    observe = () => undefined;
    unobserve = () => undefined;
    disconnect = () => undefined;
  };
  window.matchMedia = (query: string) =>
    Object.assign(new EventTarget(), {
      matches: false,
      media: query,
      onchange: null,
    }) as unknown as MediaQueryList;
});
afterEach(() => {
  cleanup();
});

describe("hidden strategies list (#708)", () => {
  it("hides exactly the 7 strategies the user picked", () => {
    expect([...HIDDEN_STRATEGIES].sort()).toEqual([
      "funding_arb",
      "futures_dca",
      "futures_grid",
      "rebalancing",
      "recurring_buy",
      "spot_dca",
      "twap",
    ]);
    expect(isHiddenStrategy("spot_grid")).toBe(false);
    expect(isHiddenStrategy("volume_maker")).toBe(false);
  });
});

describe("/bots/new/<strategy> (#708)", () => {
  it.each([...HIDDEN_STRATEGIES])("sends %s back to the strategy catalog", async (s) => {
    await expect(open(s)).rejects.toThrow("REDIRECT /bots?tab=catalog");
    expect(nav.notFound).not.toHaveBeenCalled();
  });

  it("still opens the create screen of a visible strategy", async () => {
    await expect(open("spot_grid")).resolves.toBeTruthy();
    expect(nav.redirect).not.toHaveBeenCalled();
  });

  it("keeps 404 for a strategy that does not exist, and for team-only Hedge (no form yet)", async () => {
    await expect(open("nope")).rejects.toThrow("NOT_FOUND");
    await expect(open("hedge")).rejects.toThrow("NOT_FOUND");
    expect(nav.redirect).not.toHaveBeenCalled();
    expect(isHiddenStrategy("hedge")).toBe(false);
  });
});

describe("existing bots of a hidden strategy (#708)", () => {
  it("keep their edit form fields", () => {
    for (const s of HIDDEN_STRATEGIES) {
      expect(isLaunched(s)).toBe(true);
      expect(FIELDS[s as keyof typeof FIELDS].length).toBeGreaterThan(0);
    }
  });

  it("open on Trading Agent with Edit, Pause and Stop", async () => {
    state.bot = {
      id: BOT_ID,
      name: "Grid BTC",
      strategy: "futures_grid",
      market: "BTC-USD",
      engine: "perps",
      state: "running",
      reasonCode: null,
      needsAttention: false,
      activeVersion: 1,
      netPnl: null,
      venue: "sodex",
      createdAt: NOW,
      updatedAt: NOW,
    };
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          <AgentPage botId={BOT_ID} />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { name: /Grid BTC/ }, { timeout: 10_000 });
    expect(screen.getAllByRole("link", { name: "Edit bot" })[0]).toHaveAttribute(
      "href",
      `/bots/${BOT_ID}/edit`,
    );
    expect(screen.getAllByRole("button", { name: /^Pause/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /^Stop/ }).length).toBeGreaterThan(0);
  });
});
