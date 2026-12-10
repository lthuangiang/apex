// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";

import messages from "../../../../messages/en.json";
import { Answer } from "../components/desk-ai";

// DEC-TBD-hide-strategies (#708): câu trả lời "chiến lược nào" của AI Desk chỉ liệt kê chiến lược còn hiện.
// Đề xuất (engine reco) chưa đổi: chờ người dùng chốt.

afterEach(() => {
  cleanup();
});

describe("AI Desk and hidden strategies (#708)", () => {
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
