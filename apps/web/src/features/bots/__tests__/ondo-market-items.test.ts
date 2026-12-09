import type { OndoMarket } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { ondoMarketItems } from "../pickers";

describe("ondoMarketItems (#678)", () => {
  const m = (market: string, extra: Partial<OndoMarket> = {}): OndoMarket => ({
    market,
    disabled: false,
    maxLeverage: "10",
    spreadBps: null,
    bidDepth: null,
    askDepth: null,
    takenBy: null,
    ...extra,
  });
  const labels = {
    popular: "Popular",
    all: "USD markets",
    taken: (x: OndoMarket) => (x.takenBy === null ? undefined : "Taken"),
  };
  it("puts BTC, ETH, SOL first, then A→Z, with the last price as the side text", () => {
    const items = ondoMarketItems(
      [
        m("NVDA-USD.P", { last: "180.5", tickSize: "0.01" }),
        m("ETH-USD.P"),
        m("AAPL-USD.P"),
        m("BTC-USD.P"),
      ],
      "",
      labels,
    );
    expect(items.map((i) => [i.value, i.group])).toEqual([
      ["BTC-USD.P", "Popular"],
      ["ETH-USD.P", "Popular"],
      ["AAPL-USD.P", "USD markets"],
      ["NVDA-USD.P", "USD markets"],
    ]);
    expect(items.find((i) => i.value === "NVDA-USD.P")?.secondary).toBe("180.50");
    expect(items.find((i) => i.value === "ETH-USD.P")?.secondary).toBeUndefined();
  });
  it("locks taken or disabled markets except the one already chosen", () => {
    const taken = m("MSTR-USD.P", { takenBy: { botId: "b", mine: false, name: null } });
    const items = ondoMarketItems([taken, m("SNDK-USD.P", { disabled: true })], "", labels);
    expect(items.map((i) => [i.value, i.disabled, i.secondary])).toEqual([
      ["MSTR-USD.P", true, "Taken"],
      ["SNDK-USD.P", true, undefined],
    ]);
    expect(ondoMarketItems([taken], "MSTR-USD.P", labels)[0]?.disabled).toBeUndefined();
  });
});
