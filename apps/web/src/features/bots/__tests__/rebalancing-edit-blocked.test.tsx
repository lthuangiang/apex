// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { BotSummary } from "@drift/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

import messages from "../../../../messages/en.json";
import { useBotErrorText } from "../components/bot-errors";
import { ConfigEdit } from "../components/config-edit";
import { StartAgainButton } from "../components/start-again";

// DEC-412 (#615): DEC-408 gỡ — Edit và Start again bot Rebalancing hoạt động bình thường.
// 409 từ API (sold / unknown / budget done) vẫn hiện câu chữ đúng qua useBotErrorText.

const BOT_ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-11-30T10:00:00.000Z";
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
    api: () => Promise.reject(new real.ApiError("NOT_FOUND", 404)),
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

describe("Rebalancing edit and start-again (DEC-412 — DEC-408 lifted)", () => {
  it("Trading Agent: Edit bot is a link for running Rebalancing bots", () => {
    wrap(<ConfigEdit bot={summary("rebalancing", "running")} version={1} />);
    expect(screen.getByRole("link", { name: "Edit bot" })).toHaveAttribute(
      "href",
      `/bots/${BOT_ID}/edit`,
    );
    expect(screen.queryByRole("button", { name: "Edit bot" })).toBeNull();
  });

  it("Trading Agent: Edit bot is a link for paused Rebalancing bots", () => {
    wrap(<ConfigEdit bot={summary("rebalancing", "paused")} version={1} />);
    expect(screen.getByRole("link", { name: "Edit bot" })).toBeInTheDocument();
  });

  it("Start again: enabled for stopped Rebalancing bot (API gate handles refusal)", async () => {
    const onStart = vi.fn();
    wrap(<StartAgainButton onStart={onStart} />);
    const btn = screen.getByRole("button", { name: "Start again" });
    expect(btn).toBeEnabled();
    await userEvent.click(btn);
    expect(onStart).toHaveBeenCalledOnce();
  });

  it("maps API 409 sold to its sentence", () => {
    const { result } = renderHook(() => useBotErrorText(), {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </NextIntlClientProvider>
      ),
    });
    const text = result.current(
      new ApiError("FEATURE_NOT_READY", 409, { reason: "rebalancing_sold" }),
    );
    expect(text).toContain("sold");
  });

  it("maps API 409 unknown to its sentence", () => {
    const { result } = renderHook(() => useBotErrorText(), {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </NextIntlClientProvider>
      ),
    });
    const text = result.current(
      new ApiError("FEATURE_NOT_READY", 409, { reason: "rebalancing_unknown" }),
    );
    expect(text).toContain("settling");
  });

  it("maps API 409 spot short to its own sentence (#647)", () => {
    const { result } = renderHook(() => useBotErrorText(), {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </NextIntlClientProvider>
      ),
    });
    const text = result.current(
      new ApiError("FEATURE_NOT_READY", 409, { reason: "rebalancing_spot_short" }),
    );
    expect(text).toBe(
      "Your SoDEX Spot account holds fewer shares than this bot's record, so it can't continue. To invest again, create a new index.",
    );
  });

  it("maps API 409 budget done to its sentence", () => {
    const { result } = renderHook(() => useBotErrorText(), {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </NextIntlClientProvider>
      ),
    });
    const text = result.current(
      new ApiError("FEATURE_NOT_READY", 409, { reason: "rebalancing_budget_done" }),
    );
    expect(text).toContain("buys are done");
  });
});
