// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import messages from "../../../../messages/en.json";
import { AgentPage } from "../components/agent-page";

// DEC-409: hộp Stop của Trading Agent cho bot Stock Index có hai lựa chọn: Stop (giữ cổ phiếu) và Sell and stop (gửi
// `closePosition: true`). "Selling…" chỉ hiện khi backend báo (`selling`), không theo nút bấm (quy tắc 6).

const BOT_ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-29T10:00:00.000Z";
const STOCKS = {
  quoteAsset: "USDC",
  assets: [
    { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "60" },
    { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "40" },
  ],
  rebalanceWhen: "threshold",
  thresholdPct: "5",
  investment: "300",
  maxTradePct: "25",
};
const CRYPTO = {
  ...STOCKS,
  assets: [
    { asset: "BTC", market: "vBTC_vUSDC", weightPct: "60" },
    { asset: "USDC", weightPct: "40" },
  ],
};

const state = vi.hoisted(
  (): {
    bot: Record<string, unknown>;
    config: Record<string, unknown>;
    posts: { path: string; body: unknown }[];
  } => ({ bot: {}, config: {}, posts: [] }),
);

vi.mock("next/navigation", () => ({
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
vi.mock("@/components/not-connected", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSodexMissing: () => false,
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...real,
    api: (
      method: string,
      path: string,
      schema: z.ZodType,
      opts?: { body?: unknown; idempotencyKey?: string },
    ) => {
      const p = new URL(path, "http://x").pathname;
      if (method === "POST" && p === `/api/v1/bots/${BOT_ID}/actions/stop`) {
        state.posts.push({ path: p, body: opts?.body });
        return Promise.resolve(schema.parse({ ...state.bot, state: "stopping" }));
      }
      if (p === "/api/v1/bots") return Promise.resolve(schema.parse({ items: [state.bot] }));
      if (p === `/api/v1/bots/${BOT_ID}`)
        return Promise.resolve(
          schema.parse({
            bot: state.bot,
            versions: [
              {
                id: "44444444-4444-4444-8444-444444444444",
                version: 1,
                config: state.config,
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

const bot = (s: string, selling = false) => ({
  id: BOT_ID,
  name: "AI leaders",
  strategy: "rebalancing",
  market: "vNVDA_vUSDC",
  engine: "spot",
  state: s,
  reasonCode: null,
  needsAttention: false,
  activeVersion: 1,
  netPnl: null,
  selling,
  createdAt: NOW,
  updatedAt: NOW,
});

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        {ui}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

const AXE = { rules: { "color-contrast": { enabled: false } } };

beforeEach(() => {
  window.matchMedia = (query: string) =>
    Object.assign(new EventTarget(), {
      matches: false,
      media: query,
      onchange: null,
    }) as unknown as MediaQueryList;
  state.bot = bot("running");
  state.config = STOCKS;
  state.posts = [];
});
afterEach(() => {
  cleanup();
});

async function openStop() {
  wrap(<AgentPage botId={BOT_ID} />);
  const section = await screen.findByRole("region", { name: "Stop this bot" }, { timeout: 10_000 });
  await userEvent.click(within(section).getByRole("button", { name: "Stop bot" }));
  return screen.findByRole("dialog");
}

describe("Trading Agent Stop dialog for a Stock Index (DEC-409)", () => {
  it("offers Stop (keep stocks) and Sell and stop, and needs a choice", async () => {
    const dialog = within(await openStop());
    expect(
      dialog.getByText("Open orders are cancelled. Choose what happens to your stocks."),
    ).toBeInTheDocument();
    const keep = dialog.getByRole("radio", { name: "Stop" });
    const sell = dialog.getByRole("radio", { name: "Sell and stop" });
    expect(keep).toHaveAccessibleDescription(/Stop keeps your stocks/);
    expect(sell).toHaveAccessibleDescription(
      "The bot sells your stocks in parts so it doesn’t push the price: once a minute, at most 25% of the buy side of each order book. It can take up to 24 hours. vUSDC from the sales stays in your SoDEX Spot account. Amounts below SoDEX’s minimum order size stay as stock.",
    );
    const confirm = dialog.getByRole("button", { name: /Stop and cancel/ });
    expect(confirm).toBeDisabled();
    const r = await axe.run(document.body, AXE);
    expect(r.violations.map((v) => v.id)).toEqual([]);
  }, 20_000);

  it("Sell and stop sends closePosition: true", async () => {
    const dialog = within(await openStop());
    await userEvent.click(dialog.getByRole("radio", { name: "Sell and stop" }));
    const confirm = dialog.getByRole("button", { name: "Sell and stop" });
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => {
      expect(state.posts).toEqual([
        { path: `/api/v1/bots/${BOT_ID}/actions/stop`, body: { closePosition: true } },
      ]);
    });
  }, 20_000);

  it("Stop keeps the stocks: closePosition false", async () => {
    const dialog = within(await openStop());
    await userEvent.click(dialog.getByRole("radio", { name: "Stop" }));
    await userEvent.click(dialog.getByRole("button", { name: /Stop and cancel/ }));
    await waitFor(() => {
      expect(state.posts).toEqual([
        { path: `/api/v1/bots/${BOT_ID}/actions/stop`, body: { closePosition: false } },
      ]);
    });
  }, 20_000);

  it("other Rebalancing bots keep the one-step Stop without the choice", async () => {
    state.config = CRYPTO;
    state.bot = { ...bot("running"), market: "vBTC_vUSDC" };
    const dialog = within(await openStop());
    expect(dialog.queryByRole("radio")).toBeNull();
    expect(
      dialog.getByText("Your assets stay in your account. Nothing is sold."),
    ).toBeInTheDocument();
  }, 20_000);

  it("shows Selling… only when the backend says the bot is selling", async () => {
    state.bot = bot("stopping", true);
    wrap(<AgentPage botId={BOT_ID} />);
    expect(
      (await screen.findAllByText("Selling…", {}, { timeout: 10_000 })).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/selling in parts, up to 24 hours/)).toBeInTheDocument();
    cleanup();
    state.bot = bot("stopping", false);
    wrap(<AgentPage botId={BOT_ID} />);
    expect(
      (await screen.findAllByText("Stopping…", {}, { timeout: 10_000 })).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("Selling…")).toBeNull();
  }, 30_000);
});
