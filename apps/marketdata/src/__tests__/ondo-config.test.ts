import { ONDO_PROD } from "@drift/ondo";
import { describe, expect, it } from "vitest";

import { loadOndoMarketdataConfig, ondoIngestEnabled } from "../ondo-config";

describe("Ondo marketdata config", () => {
  it("is off by default, with every market and the production URLs", () => {
    const config = loadOndoMarketdataConfig({});
    expect(config).toEqual({
      ONDO_ENABLED: false,
      ONDO_MARKETS: "all",
      ONDO_REST_URL: ONDO_PROD.restUrl,
      ONDO_WS_URL: ONDO_PROD.wsUrl,
    });
    expect(ondoIngestEnabled(config)).toBe(false);
  });

  it("runs nothing while the flag is off, even with markets", () => {
    const config = loadOndoMarketdataConfig({ ONDO_MARKETS: "NVDA-USD.P" });
    expect(ondoIngestEnabled(config)).toBe(false);
  });

  it("reads an empty list or `all` as every listed market (DEC-431)", () => {
    for (const raw of [undefined, "", " , ", "all", "ALL", " All "]) {
      const config = loadOndoMarketdataConfig({ ONDO_ENABLED: "true", ONDO_MARKETS: raw });
      expect(config.ONDO_MARKETS).toBe("all");
      expect(ondoIngestEnabled(config)).toBe(true);
    }
  });

  it("does not mix `all` with market names", () => {
    expect(() => loadOndoMarketdataConfig({ ONDO_MARKETS: "all,NVDA-USD.P" })).toThrow();
  });

  it("parses a comma list, trims and de-duplicates", () => {
    const config = loadOndoMarketdataConfig({
      ONDO_ENABLED: "true",
      ONDO_MARKETS: "DRAM-USD.P, MSTR-USD.P,SOXL-USD.P,NVDA-USD.P,NVDA-USD.P",
      ONDO_REST_URL: "",
    });
    expect(config.ONDO_MARKETS).toEqual(["DRAM-USD.P", "MSTR-USD.P", "SOXL-USD.P", "NVDA-USD.P"]);
    expect(config.ONDO_REST_URL).toBe(ONDO_PROD.restUrl);
    expect(ondoIngestEnabled(config)).toBe(true);
  });

  it("rejects a market that is not an Ondo perps symbol", () => {
    expect(() => loadOndoMarketdataConfig({ ONDO_MARKETS: "NVDA-USD" })).toThrow();
    expect(() => loadOndoMarketdataConfig({ ONDO_ENABLED: "maybe" })).toThrow();
  });
});
