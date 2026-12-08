// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { StartChecks } from "@drift/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import messages from "../../../../messages/en.json";
import { ApiError } from "../../../lib/api";
import { useBotErrorText } from "../components/bot-errors";
import { CheckList } from "../components/start-checks";
import { VenueChip } from "../components/venue-chip";
import { emptyValues, toConfig, visible, FIELDS } from "../fields";
import { showsVenueChip, showsVenuePicker } from "../ondo";

// #678: phần thuần / nhỏ của giao diện bot Ondo: ai thấy ô chọn sàn và nhãn sàn, ô trần tuần chỉ cho bot Ondo, câu chữ
// Before it starts và lỗi API của Ondo.

afterEach(cleanup);

const intl = (node: ReactNode) =>
  render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {node}
    </NextIntlClientProvider>,
  );

describe("who sees the exchange picker and badge", () => {
  it("picker only for team with ondoTeam, only on Market Making / Volume Builder", () => {
    expect(showsVenuePicker(undefined, "volume_maker")).toBe(false);
    expect(showsVenuePicker({ ondoTeam: false }, "volume_maker")).toBe(false);
    expect(showsVenuePicker({ ondoTeam: true }, "volume_maker")).toBe(true);
    expect(showsVenuePicker({ ondoTeam: true }, "volume_farm")).toBe(true);
    expect(showsVenuePicker({ ondoTeam: true }, "spot_grid")).toBe(false);
  });

  it("badge on a SoDEX bot only for team with ondoTeam; always on an Ondo bot", () => {
    expect(showsVenueChip({ venue: "sodex" }, false)).toBe(false);
    expect(showsVenueChip({ venue: "sodex" }, true)).toBe(true);
    expect(showsVenueChip({ venue: "ondo" }, false)).toBe(true);
  });

  it("renders the exchange name", () => {
    intl(<VenueChip venue="ondo" />);
    expect(screen.getByText("Ondo Perps")).toHaveAttribute("data-venue", "ondo");
  });
});

describe("weeklyCostCap field (#678, DEC-423)", () => {
  const spec = FIELDS.volume_farm.find((f) => f.key === "weeklyCostCap");
  it("is shown and sent only for an Ondo Volume Builder", () => {
    if (spec === undefined) throw new Error("no weeklyCostCap field");
    const values = { ...emptyValues("volume_farm"), weeklyCostCap: "25" };
    expect(visible(spec, values)).toBe(false);
    expect(toConfig("volume_farm", values)).not.toHaveProperty("weeklyCostCap");
    expect(visible(spec, { ...values, venue: "ondo" })).toBe(true);
    expect(toConfig("volume_farm", { ...values, venue: "ondo" })).toMatchObject({
      weeklyCostCap: "25",
    });
    // `venue` là giá trị form, không bao giờ vào config.
    expect(toConfig("volume_farm", { ...values, venue: "ondo" })).not.toHaveProperty("venue");
  });

  it("is required when shown (empty value is sent, so the schema asks for it)", () => {
    const config = toConfig("volume_farm", { ...emptyValues("volume_farm"), venue: "ondo" });
    expect(config.weeklyCostCap).toBe("");
  });
});

describe("Before it starts on Ondo (#678)", () => {
  const checks: StartChecks = {
    allOk: false,
    checks: [
      { key: "api_key", ok: false, detail: null },
      { key: "min_size", ok: true, detail: null },
      { key: "fresh_price", ok: false, detail: null },
    ],
  };

  it("names Ondo Perps instead of SoDEX and links to Settings › Ondo Perps", () => {
    intl(<CheckList checks={checks} engine="Perps" venue="ondo" />);
    expect(screen.getByText("Ondo Perps API key")).toBeInTheDocument();
    expect(screen.getByText("Above Ondo Perps minimum")).toBeInTheDocument();
    expect(screen.getByText("Waiting for a live price from Ondo Perps…")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Settings › Ondo Perps/ })).toHaveAttribute(
      "href",
      "/settings?tab=ondo",
    );
    expect(screen.queryByText(/SoDEX/)).toBeNull();
  });

  it("keeps the SoDEX copy for SoDEX bots", () => {
    intl(<CheckList checks={checks} engine="Perps" />);
    expect(screen.getByText("DeskLabs API key")).toBeInTheDocument();
    expect(screen.getByText("Above SoDEX minimum")).toBeInTheDocument();
  });
});

describe("Ondo API errors (#678)", () => {
  function Show({ e }: { e: unknown }) {
    return <p>{useBotErrorText()(e)}</p>;
  }
  it("maps ONDO_NOT_CONNECTED and ONDO_MARKET_TAKEN to clear messages", () => {
    intl(
      <>
        <Show e={new ApiError("ONDO_NOT_CONNECTED", 409)} />
        <Show
          e={
            new ApiError("ONDO_MARKET_TAKEN", 409, {
              market: "MSTR-USD.P",
              botId: "b1",
            })
          }
        />
      </>,
    );
    expect(screen.getByText("Connect your Ondo Perps key first.")).toBeInTheDocument();
    expect(
      screen.getByText("Another team bot is already running on MSTR-USD.P. Pick another market."),
    ).toBeInTheDocument();
  });
});
