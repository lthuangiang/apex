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
import { emptyValues, toConfig, FIELDS } from "../fields";
import { ondoMarketPatch, showsVenueChip, showsVenuePicker } from "../ondo";

// #678: phần thuần / nhỏ của giao diện bot Ondo: ai thấy ô chọn sàn và nhãn sàn, `venue` không vào config, câu chữ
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

  it("names both exchanges on a two-exchange Hedge bot (H6f #731)", () => {
    intl(<VenueChip venue="multi" />);
    expect(screen.getByText("SoDEX")).toHaveAttribute("data-venue", "sodex");
    expect(screen.getByText("Ondo Perps")).toHaveAttribute("data-venue", "ondo");
  });
});

describe("venue form value (#678)", () => {
  it("never goes into the config, and no weeklyCostCap is sent (DEC-426)", () => {
    const config = toConfig("volume_farm", { ...emptyValues("volume_farm"), venue: "ondo" });
    expect(config).not.toHaveProperty("venue");
    expect(config).not.toHaveProperty("weeklyCostCap");
    expect(FIELDS.volume_farm.some((f) => f.key === "weeklyCostCap")).toBe(false);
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

  it("Hedge on Ondo (#734): Ondo key label, Hedge labels for the rest", () => {
    intl(<CheckList checks={checks} engine="Ondo Perps" venue="ondo" variant="hedge" />);
    expect(screen.getByText("Ondo Perps API key")).toBeInTheDocument();
    expect(screen.getByText("Slice size")).toBeInTheDocument();
    expect(screen.queryByText(/SoDEX/)).toBeNull();
  });

  it("Hedge on SoDEX keeps the SoDEX key label", () => {
    intl(<CheckList checks={checks} engine="SoDEX Perps" variant="hedge" />);
    expect(screen.getByText("SoDEX API key")).toBeInTheDocument();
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

describe("ondoMarketPatch (DEC-431)", () => {
  const market = (name: string, maxLeverage: string | null) => ({
    market: name,
    disabled: false,
    maxLeverage,
    spreadBps: null,
    bidDepth: null,
    askDepth: null,
    takenBy: null,
  });
  const list = [market("NVDA-USD.P", "3"), market("XAU-USD.P", null)];

  it("sets the market and lowers leverage above the market max", () => {
    expect(ondoMarketPatch({ leverage: "8" }, "NVDA-USD.P", list)).toEqual({
      market: "NVDA-USD.P",
      leverage: "3",
    });
  });
  it("keeps leverage at or below the max, or when the market has no max", () => {
    expect(ondoMarketPatch({ leverage: "3" }, "NVDA-USD.P", list)).toEqual({
      market: "NVDA-USD.P",
    });
    expect(ondoMarketPatch({ leverage: "8" }, "XAU-USD.P", list)).toEqual({ market: "XAU-USD.P" });
    expect(ondoMarketPatch({ leverage: "" }, "NVDA-USD.P", list, "contract")).toEqual({
      contract: "NVDA-USD.P",
    });
  });
});
