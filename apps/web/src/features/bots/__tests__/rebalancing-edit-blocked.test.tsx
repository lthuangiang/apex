// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { BotSummary } from "@drift/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import { ApiError } from "@/lib/api";

import messages from "../../../../messages/en.json";
import { BotEdit } from "../components/bot-edit";
import { useBotErrorText } from "../components/bot-errors";
import { ConfigEdit } from "../components/config-edit";
import { StartAgainButton } from "../components/start-again";

// DEC-408: bot Rebalancing (gồm Stock Index) đã chạy chưa sửa được. Trading Agent khoá "Edit bot" kèm lý do; mở thẳng
// `/bots/:id/edit` thấy câu thay cho form; lỗi 409 từ API hiện đúng câu đó. Chiến lược khác giữ Edit như cũ.

const SENTENCE =
  "Editing this bot isn't available yet. Stop it and create a new one to change its settings.";
const START_AGAIN =
  "Start again isn't available for this bot yet. Your stocks are still in your SoDEX Spot account. To invest more, create a new index.";
const BOT_ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-29T10:00:00.000Z";
const state = vi.hoisted((): { bot: Record<string, unknown> } => ({ bot: {} }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
}));
vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMe: () => ({ data: { role: "user", timezone: "UTC" } }),
  useNotifications: () => ({ data: undefined }),
  useFeatures: () => ({ data: undefined }),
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
      if (p === `/api/v1/bots/${BOT_ID}`)
        return Promise.resolve(
          schema.parse({
            bot: state.bot,
            versions: [
              {
                id: "44444444-4444-4444-8444-444444444444",
                version: 1,
                config: {
                  quoteAsset: "USDC",
                  assets: [
                    { asset: "BTC", market: "vBTC_vUSDC", weightPct: "60" },
                    { asset: "USDC", weightPct: "40" },
                  ],
                  rebalanceWhen: "threshold",
                  thresholdPct: "5",
                  investment: "300",
                  maxTradePct: "25",
                },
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

const summary = (strategy: string, s: string) =>
  ({
    id: BOT_ID,
    name: "Basket",
    strategy,
    market: "vBTC_vUSDC",
    engine: "spot",
    state: s,
    reasonCode: null,
    needsAttention: false,
    activeVersion: 1,
    netPnl: null,
    createdAt: NOW,
    updatedAt: NOW,
  }) as BotSummary;

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <main>{ui}</main>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.bot = summary("rebalancing", "running");
});
afterEach(() => {
  cleanup();
});

describe("Rebalancing edit blocked (DEC-408)", () => {
  it("Trading Agent: Edit bot is disabled with the reason as its description", async () => {
    for (const s of ["running", "paused"]) {
      wrap(<ConfigEdit bot={summary("rebalancing", s)} version={1} />);
      const btn = screen.getByRole("button", { name: "Edit bot" });
      expect(btn).toBeDisabled();
      expect(btn).toHaveAccessibleDescription(SENTENCE);
      expect(screen.queryByRole("link", { name: "Edit bot" })).toBeNull();
      const r = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
      expect(r.violations.map((v) => v.id)).toEqual([]);
      cleanup();
    }
  });

  it("Trading Agent: other strategies keep the Edit bot link", () => {
    for (const s of ["spot_grid", "futures_grid"]) {
      wrap(<ConfigEdit bot={summary(s, "running")} version={1} />);
      expect(screen.getByRole("link", { name: "Edit bot" })).toHaveAttribute(
        "href",
        `/bots/${BOT_ID}/edit`,
      );
      expect(screen.queryByText(SENTENCE)).toBeNull();
      cleanup();
    }
  });

  it("/bots/:id/edit shows the sentence instead of the form", async () => {
    wrap(<BotEdit botId={BOT_ID} />);
    expect(await screen.findByText(SENTENCE)).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { name: "Edit Basket" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Review/ })).toBeNull();
    const r = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations.map((v) => v.id)).toEqual([]);
  }, 20_000);

  it("maps the API's 409 to the sentence", () => {
    const { result } = renderHook(() => useBotErrorText(), {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </NextIntlClientProvider>
      ),
    });
    expect(
      result.current(
        new ApiError("FEATURE_NOT_READY", 409, { reason: "rebalancing_edit_unavailable" }),
      ),
    ).toBe(SENTENCE);
  });

  it("Start again: disabled for a stopped Rebalancing bot, with the reason as its description", async () => {
    const onStart = vi.fn();
    wrap(<StartAgainButton bot={summary("rebalancing", "stopped")} onStart={onStart} />);
    const btn = screen.getByRole("button", { name: "Start again" });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAccessibleDescription(START_AGAIN);
    const r = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations.map((v) => v.id)).toEqual([]);
  });

  it("Start again: other strategies keep it", async () => {
    const onStart = vi.fn();
    wrap(<StartAgainButton bot={summary("spot_grid", "stopped")} onStart={onStart} />);
    const btn = screen.getByRole("button", { name: "Start again" });
    expect(btn).toBeEnabled();
    expect(screen.queryByText(START_AGAIN)).toBeNull();
    await userEvent.click(btn);
    expect(onStart).toHaveBeenCalledOnce();
  });

  it("maps the Start again 409 to its sentence", () => {
    const { result } = renderHook(() => useBotErrorText(), {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </NextIntlClientProvider>
      ),
    });
    expect(
      result.current(
        new ApiError("FEATURE_NOT_READY", 409, { reason: "rebalancing_start_again_unavailable" }),
      ),
    ).toBe(START_AGAIN);
  });
});
