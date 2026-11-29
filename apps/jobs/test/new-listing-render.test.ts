import { describe, expect, it } from "vitest";

import { emailText } from "../src/notify";
import { renderTelegram } from "../src/telegram-render";

// #618 (DEC-411): tin Telegram / email của nhóm `newListings` (bản phác wealth-v2 màn 06). Không số bịa: thiếu sổ lệnh
// thì bỏ dòng sổ lệnh; không lời khuyên đầu tư.

const APP = "https://desklabs.test";
const one = (data: Record<string, unknown>) =>
  renderTelegram([{ type: "new_listing", data, botName: null }], APP);

const spotStock = (over: Record<string, unknown> = {}) => ({
  kind: "spot",
  symbol: "vAVGO_vUSDC",
  name: "Broadcom",
  maxLeverage: null,
  depth: { bidsNotional: "4200.009", asksNotional: "3900" },
  listedAt: "2026-11-29T08:00:00.000Z",
  ...over,
});

describe("new listing Telegram messages", () => {
  it("spot stock: mockup text, depth line, Add to an index + Open US Market", () => {
    const m = one(spotStock());
    expect(m.text).toBe(
      "🆕 <b>New on SoDEX: vAVGO (Broadcom)</b>\nSpot stock · started trading today\n\nOrder book, 10 levels: $4,200.00 / $3,900.00",
    );
    expect(m.button).toEqual({ text: "Add to an index", url: `${APP}/stock-index` });
    expect(m.extra).toEqual({ text: "Open US Market", url: `${APP}/markets/us#new-on-sodex` });
  });

  it("no order book read: the depth line is left out (never $0)", () => {
    const m = one(spotStock({ depth: null }));
    expect(m.text).not.toContain("Order book");
    expect(m.text).not.toContain("$0");
  });

  it("perps: max leverage and Start a bot with the market preselected", () => {
    const m = one(
      spotStock({ kind: "perps", symbol: "ANT-USD", name: "Anthropic", maxLeverage: 10 }),
    );
    expect(m.text).toContain("New on SoDEX: ANT-USD (Anthropic)");
    expect(m.text).toContain("Perps · max 10x · started trading today");
    expect(m.button.text).toBe("Start a bot");
    expect(m.button.url).toBe(`${APP}/bots?tab=catalog&market=ANT-USD&engine=perps`);
  });

  it("Wealth fund: fund name, no order book, Invest opens SoDEX Wealth", () => {
    const m = one({
      kind: "fund",
      symbol: "fund-ant",
      name: "ANT <Believers> Index",
      maxLeverage: null,
      depth: null,
      listedAt: "2026-11-29T08:00:00.000Z",
    });
    expect(m.text).toContain("New on SoDEX: ANT &lt;Believers&gt; Index");
    expect(m.text).toContain("Wealth fund · listed today");
    expect(m.button).toEqual({ text: "Invest", url: "https://sodex.com/wealth" });
  });

  it("merged: one line per asset and Open US Market", () => {
    const m = renderTelegram(
      [
        { type: "new_listing", data: spotStock(), botName: null },
        {
          type: "new_listing",
          data: spotStock({ kind: "perps", symbol: "AVGO-USD", maxLeverage: 5 }),
          botName: null,
        },
      ],
      APP,
    );
    expect(m.text.split("\n")[0]).toBe("🆕 <b>2 new on SoDEX</b>");
    expect(m.text).toContain("• New on SoDEX: vAVGO (Broadcom)");
    expect(m.button.url).toBe(`${APP}/markets/us#new-on-sodex`);
    expect(m.extra).toBeUndefined();
  });

  it("bad payload: generic title, Open US Market", () => {
    const m = one({ kind: "nope" });
    expect(m.text).toBe("🆕 <b>New on SoDEX</b>");
    expect(m.button.text).toBe("Open US Market");
  });

  it("email: short text only", () => {
    expect(emailText("new_listing", spotStock(), null)).toEqual({
      subject: "DeskLabs: new on SoDEX",
      text: "Open US Market in DeskLabs.",
    });
  });
});
