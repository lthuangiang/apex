// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

import messages from "../../../../messages/en.json";
import { useBotErrorText } from "../components/bot-errors";
import { BotForm } from "../components/bot-form";
import { fromConfig, keptAssets, keptConfig } from "../fields";

// DEC-415 (#635): khoá hẹp khi sửa bot S6 đã chạy. Màn Edit: Investment khoá, mã đang giữ không xoá / đổi được; draft
// (màn Create) sửa tự do.

vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return { ...real, api: () => Promise.reject(new real.ApiError("NOT_FOUND", 404)) };
});

const config = {
  quoteAsset: "USDC",
  assets: [
    { asset: "BTC", market: "vBTC_vUSDC", weightPct: "40" },
    { asset: "ETH", market: "vETH_vUSDC", weightPct: "20" },
    { asset: "USDC", weightPct: "40" },
  ],
  rebalanceWhen: "threshold",
  thresholdPct: "5",
  investment: "300",
  maxTradePct: "25",
};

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

describe("S6 edit locks in the web form (DEC-415)", () => {
  it("Edit of a bot that has run: Investment is locked, held assets can't be removed or swapped", () => {
    wrap(
      <BotForm
        strategy="rebalancing"
        values={fromConfig("rebalancing", config)}
        errors={{}}
        onChange={() => undefined}
        lockedReason="locked"
        keepAssets={keptAssets(config)}
      />,
    );
    expect(screen.queryByRole("textbox", { name: "Investment" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Asset 1" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Asset 2" })).toBeDisabled();
    // Quote asset không phải mã đang giữ: vẫn đổi được.
    expect(screen.getByRole("combobox", { name: "Asset 3" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Remove asset 1" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove asset 2" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove asset 3" })).toBeInTheDocument();
    // Tỷ trọng vẫn sửa được.
    expect(screen.getByRole("textbox", { name: "Weight 1" })).toBeEnabled();
    expect(screen.getByText(messages.createBot.assetPicker.keptHint)).toBeInTheDocument();
  });

  it("Draft (Create screen): everything stays editable", () => {
    wrap(
      <BotForm
        strategy="rebalancing"
        values={fromConfig("rebalancing", config)}
        errors={{}}
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole("textbox", { name: "Investment" })).toBeEnabled();
    expect(screen.getByRole("combobox", { name: "Asset 1" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Remove asset 1" })).toBeInTheDocument();
    expect(screen.queryByText(messages.createBot.assetPicker.keptHint)).toBeNull();
  });

  it("keeps the buy plan the form doesn't show, and lists held assets without the quote asset", () => {
    const buyPlan = {
      amountPerBuy: "100",
      frequency: "weekly",
      time: "09:00",
      timeZone: "UTC",
      buyCount: 3,
    };
    expect(keptConfig("rebalancing", { ...config, buyPlan, dipWait: true })).toEqual({
      buyPlan,
      dipWait: true,
    });
    expect(keptConfig("rebalancing", config)).toEqual({});
    expect(keptConfig("spot_grid", { buyPlan })).toEqual({});
    expect(keptAssets(config)).toEqual(["BTC", "ETH"]);
  });

  it("maps the API refusals to their sentences", () => {
    const { result } = renderHook(() => useBotErrorText(), {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </NextIntlClientProvider>
      ),
    });
    const text = result.current;
    const conflict = (reason: string) => new ApiError("STATE_CONFLICT", 409, { reason });
    expect(text(conflict("rebalancing_investment_locked"))).toBe(
      messages.createBot.errors.rebalancingInvestmentLocked,
    );
    expect(text(conflict("rebalancing_buy_plan_locked"))).toBe(
      messages.createBot.errors.rebalancingBuyPlanLocked,
    );
    expect(text(conflict("rebalancing_asset_removed"))).toBe(
      messages.createBot.errors.rebalancingAssetRemoved,
    );
    expect(
      text(new ApiError("FEATURE_NOT_READY", 409, { reason: "rebalancing_stopped_by_rule" })),
    ).toBe(messages.agent.finished.rebalancingStoppedByRule);
  });
});
