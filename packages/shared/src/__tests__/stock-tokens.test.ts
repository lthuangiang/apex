import { describe, expect, it } from "vitest";

import {
  BookStatus,
  maxPositionsOf,
  stockAddable,
  stockPerpsSymbol,
  stockRowSchema,
  stocksResponseSchema,
  stockSpotSymbol,
  STOCK_TOKENS,
  stockTokenOf,
  stockTokenOfPerps,
  vusdcTickerOf,
} from "../index";

// Stock Index (#613, DEC-407): nhận diện cổ phiếu token spot bằng danh sách cố định + dữ liệu SoDEX.

describe("stock tokens", () => {
  it("maps spot pairs of known stocks and nothing else", () => {
    expect(stockTokenOf("vNVDA_vUSDC")).toEqual({ ticker: "NVDA", name: "NVIDIA" });
    expect(stockTokenOf("vANT_vUSDC")?.name).toBe("Anthropic");
    expect(stockTokenOf("vSPCX_vUSDC")?.name).toBe("SpaceX");
    // Crypto, token rổ crypto, token quỹ ETF, sai quote, perps: không phải cổ phiếu.
    for (const s of [
      "vBTC_vUSDC",
      "vLTC_vUSDC",
      "vZEC_vUSDC",
      "vMAG7ssi_vUSDC",
      "vUSSI_vUSDC",
      "vVOO_vUSDC",
      "vQQQ_vUSDC",
      "vXAUt_vUSDC",
      "WSOSO_vUSDC",
      "vNVDA_vUSDT",
      "NVDA-USD",
    ])
      expect(stockTokenOf(s)).toBeNull();
    expect(stockTokenOfPerps("NVDA-USD")?.ticker).toBe("NVDA");
    expect(stockTokenOfPerps("BTC-USD")).toBeNull();
    expect(stockTokenOfPerps("US500-USD")).toBeNull();
  });

  it("builds symbols and parses vUSDC pairs", () => {
    expect(stockSpotSymbol("AAPL")).toBe("vAAPL_vUSDC");
    expect(stockPerpsSymbol("AAPL")).toBe("AAPL-USD");
    expect(vusdcTickerOf("vMAG7ssi_vUSDC")).toBe("MAG7ssi");
    expect(vusdcTickerOf("vBTC_vUSDT")).toBeNull();
  });

  it("has unique tickers and no fund / index tickers", () => {
    const tickers = STOCK_TOKENS.map((t) => t.ticker);
    expect(new Set(tickers).size).toBe(tickers.length);
    for (const t of [
      "VOO",
      "QQQ",
      "SCHD",
      "SMH",
      "VGT",
      "VYM",
      "BOXX",
      "STRC",
      "US500",
      "USTECH100",
    ])
      expect(tickers).not.toContain(t);
  });

  it("only a trading book is addable", () => {
    expect(stockAddable(BookStatus.trading)).toBe(true);
    expect(stockAddable(BookStatus.halted)).toBe(false);
    expect(stockAddable(BookStatus.empty)).toBe(false);
    expect(stockAddable(null)).toBe(false);
  });

  it("response schema accepts a halted row with no book and rejects 11 levels", () => {
    const halted = {
      symbol: "vAMD_vUSDC",
      ticker: "AMD",
      name: "AMD",
      displayName: "AMD/USDC",
      lastPrice: null,
      volume24h: null,
      lastTradeAt: null,
      bookStatus: "halted",
      addable: false,
      depth: null,
      book: null,
      rules: { minNotional: "5", stepSize: "0.001", minQuantity: "0.001", tickSize: "0.01" },
    };
    expect(
      stocksResponseSchema.parse({
        readAt: "2026-11-29T00:00:00.000Z",
        stocks: { status: "ok", items: [halted] },
        perpsOnly: [{ ticker: "INTC", name: "Intel" }],
      }).stocks.status,
    ).toBe("ok");
    const lv: [string, string] = ["1", "1"];
    expect(
      stockRowSchema.safeParse({
        ...halted,
        book: { bids: Array.from({ length: 11 }, () => lv), asks: [] },
      }).success,
    ).toBe(false);
  });

  it("a Rebalancing basket of stock tokens gives one max position per stock market", () => {
    const config = {
      quoteAsset: "USDC",
      assets: [
        { asset: "NVDA", market: "vNVDA_vUSDC", weightPct: "50" },
        { asset: "AAPL", market: "vAAPL_vUSDC", weightPct: "30" },
        { asset: "USDC", weightPct: "20" },
      ],
      investment: "200",
    };
    expect(maxPositionsOf("rebalancing", config)).toEqual([
      { market: "vNVDA_vUSDC", engine: "spot", notional: "100" },
      { market: "vAAPL_vUSDC", engine: "spot", notional: "60" },
    ]);
  });
});
