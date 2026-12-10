// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { PlanView, SuggestionView } from "@drift/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";

import messages from "../../../../messages/en.json";
import { Answer } from "../components/desk-ai";
import { visiblePlan } from "../visible";

// DEC-TBD-hide-strategies (#708): AI Desk không đưa chiến lược ẩn khỏi UI vào đề xuất hay câu "chiến lược nào".

const suggestion = (strategy: SuggestionView["strategy"]): SuggestionView => ({
  id: "00000000-0000-4000-8000-000000000001",
  strategy,
  market: "vBTC_vUSDC",
  capital: "1000",
  values: {},
  reasons: [],
  basis: "",
  computedAt: "2026-12-10T10:00:00.000Z",
  notSuggested: [],
  maxDrop: null,
  inputsVersion: null,
  notes: [],
});
const plan = (best: SuggestionView | null, addOns: SuggestionView[] = []): PlanView => ({
  best,
  addOns,
  notSuggested: [],
  notes: [],
  capital: "1000",
  empty: null,
});

afterEach(() => {
  cleanup();
});

describe("AI Desk and hidden strategies (#708)", () => {
  it("drops a hidden best suggestion so the empty state shows", () => {
    expect(visiblePlan(plan(suggestion("futures_grid"))).best).toBeNull();
    expect(visiblePlan(plan(suggestion("spot_dca"))).best).toBeNull();
  });

  it("keeps a visible suggestion and drops hidden add-ons", () => {
    const p = visiblePlan(plan(suggestion("spot_grid"), [suggestion("recurring_buy")]));
    expect(p.best?.strategy).toBe("spot_grid");
    expect(p.addOns).toEqual([]);
    const same = plan(suggestion("spot_grid"));
    expect(visiblePlan(same)).toBe(same);
    expect(visiblePlan(undefined)).toBeUndefined();
  });

  it("lists only visible strategies in the strategies answer", () => {
    render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <Answer answer={{ kind: "template", key: "strategies", params: {}, facts: [] }} />
      </NextIntlClientProvider>,
    );
    expect(screen.getByText(/^Spot Grid:/)).toBeInTheDocument();
    for (const name of ["Futures Grid", "Spot DCA", "Futures DCA", "Recurring Buy", "Rebalancing"])
      expect(screen.queryByText(new RegExp(`^${name}:`))).toBeNull();
    expect(screen.queryByText(/^Funding Arbitrage:/)).toBeNull();
  });
});
