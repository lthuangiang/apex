import type { HedgeTwoMarket, OndoMarket } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { hedgeOneItems, hedgeTwoItems } from "../pickers";

// #744: item cho ô market dùng chung của Hedge (Two exchanges và One exchange).

const leg = (market: string) => ({
  market,
  fundingRate: null,
  makerFee: null,
  takerFee: null,
  maxLeverage: 10,
});
const two = (asset: string, sodex: string | null, ondo: string | null): HedgeTwoMarket => ({
  asset,
  sodex: leg(asset),
  ondo: leg(`${asset}.P`),
  sodexLast: sodex === null ? null : { price: sodex, at: "2026-12-11T00:00:00.000Z" },
  ondoLast: ondo === null ? null : { price: ondo, at: "2026-12-11T00:00:00.000Z" },
});
const ondo = (market: string, o: Partial<OndoMarket> = {}): OndoMarket => ({
  market,
  disabled: false,
  maxLeverage: "10",
  last: null,
  tickSize: null,
  spreadBps: null,
  bidDepth: null,
  askDepth: null,
  takenBy: null,
  ...o,
});
const TWO_LABELS = {
  popular: "Popular",
  all: "USD markets",
  name: (m: string) => m,
  prices: (_: HedgeTwoMarket, s: string, o: string) => `SoDEX ${s} · Ondo ${o}`,
  onBoth: "on both exchanges",
  taken: (m: OndoMarket) => (m.takenBy === null ? undefined : "Taken by a teammate"),
};

describe("hedgeTwoItems", () => {
  const markets = [
    two("XAU-USD", "4200", null),
    two("ETH-USD", "1467.35", "1467.26"),
    two("AAPL-USD", "200", "200.1"),
    two("BTC-USD", "91000", "91001"),
  ];

  it("puts BTC, ETH first (Popular), then A→Z; secondary is both prices or on both exchanges", () => {
    const items = hedgeTwoItems(markets, undefined, "", TWO_LABELS);
    expect(items.map((i) => [i.value, i.group])).toEqual([
      ["BTC-USD", "Popular"],
      ["ETH-USD", "Popular"],
      ["AAPL-USD", "USD markets"],
      ["XAU-USD", "USD markets"],
    ]);
    expect(items[1]?.secondary).toBe("SoDEX 1467.35 · Ondo 1467.26");
    expect(items[3]?.secondary).toBe("on both exchanges");
    // Tìm được theo base, mã SoDEX và mã Ondo.
    expect(items[1]?.keys).toEqual(["ETH", "ETH-USD", "ETH-USD.P"]);
    expect(items.some((i) => i.disabled === true)).toBe(false);
  });

  it("locks a market whose Ondo leg a team bot holds or Ondo turned off, except the one already picked", () => {
    const list = [
      ondo("ETH-USD.P", { takenBy: { botId: "b1", mine: false, name: null } }),
      ondo("AAPL-USD.P", { disabled: true }),
    ];
    const items = hedgeTwoItems(markets, list, "", TWO_LABELS);
    const eth = items.find((i) => i.value === "ETH-USD");
    expect(eth).toMatchObject({ disabled: true, secondary: "Taken by a teammate" });
    expect(items.find((i) => i.value === "AAPL-USD")).toMatchObject({ disabled: true });
    // Bot đang sửa giữ chính market của nó: không khoá.
    expect(
      hedgeTwoItems(markets, list, "ETH-USD.P", TWO_LABELS).find((i) => i.value === "ETH-USD")
        ?.disabled,
    ).toBeUndefined();
  });
});

describe("hedgeOneItems", () => {
  const labels = {
    popular: "Popular",
    all: "USD markets",
    name: (m: string) => m,
    price: (m: string) => (m === "SOL-USD" ? undefined : "1.00"),
    lock: (m: string) => (m === "ETH-USD" ? { reason: "Market A" } : undefined),
  };

  it("groups Popular then A→Z, shows the price, locks with the reason but never the current value", () => {
    const items = hedgeOneItems(["XAG-USD", "SOL-USD", "ETH-USD", "BTC-USD"], "", labels);
    expect(items.map((i) => i.value)).toEqual(["BTC-USD", "ETH-USD", "SOL-USD", "XAG-USD"]);
    expect(items.map((i) => i.group)).toEqual(["Popular", "Popular", "Popular", "USD markets"]);
    expect(items[0]?.secondary).toBe("1.00");
    expect(items[2]?.secondary).toBeUndefined();
    expect(items[1]).toMatchObject({ disabled: true, secondary: "Market A" });
    expect(hedgeOneItems(["ETH-USD"], "ETH-USD", labels)[0]?.disabled).toBeUndefined();
  });
});
