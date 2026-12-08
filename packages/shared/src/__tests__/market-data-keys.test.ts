import { describe, expect, it } from "vitest";

import { Venue } from "../enums";
import {
  isMarketDataStale,
  MarketDataKind,
  marketDataKey,
  mdBookValueSchema,
  mdFeedStateSchema,
  mdInstrumentValueSchema,
  mdPriceValueSchema,
} from "../market-data-keys";

describe("marketDataKey", () => {
  it("keeps the legacy SoDEX key without a venue", () => {
    expect(marketDataKey(MarketDataKind.last, "BTC-USD")).toBe("md:last:BTC-USD");
    expect(marketDataKey(MarketDataKind.last, "BTC-USD", Venue.sodex)).toBe("md:last:BTC-USD");
  });

  it("namespaces other venues", () => {
    expect(marketDataKey(MarketDataKind.last, "NVDA-USD.P", Venue.ondo)).toBe(
      "md:last:ondo:NVDA-USD.P",
    );
    for (const kind of Object.values(MarketDataKind)) {
      expect(marketDataKey(kind, "DRAM-USD.P", Venue.ondo)).toBe(`md:${kind}:ondo:DRAM-USD.P`);
    }
  });
});

describe("market data value schemas", () => {
  it("parses the documented shapes", () => {
    expect(mdPriceValueSchema.parse({ price: "133.5", at: 1 })).toEqual({ price: "133.5", at: 1 });
    expect(mdBookValueSchema.safeParse({ s: "X", b: "1", a: "2", E: 1, at: 2 }).success).toBe(true);
    expect(
      mdInstrumentValueSchema.safeParse({
        market: "NVDA-USD.P",
        tickSize: "0.01",
        sizeStep: "0.01",
        minSize: null,
        maxLeverage: "15",
        disabled: false,
        at: 1,
      }).success,
    ).toBe(true);
    expect(mdFeedStateSchema.options).toEqual(["open", "closed", "unknown"]);
  });

  it("rejects a float price", () => {
    expect(mdPriceValueSchema.safeParse({ price: 133.5, at: 1 }).success).toBe(false);
  });
});

describe("isMarketDataStale", () => {
  it("is stale only past the max age", () => {
    expect(isMarketDataStale(1_000, 11_000, 10_000)).toBe(false);
    expect(isMarketDataStale(1_000, 11_001, 10_000)).toBe(true);
    expect(isMarketDataStale(20_000, 11_000, 10_000)).toBe(false);
  });
});
