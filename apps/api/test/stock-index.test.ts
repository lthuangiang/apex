import type { Db } from "@drift/db";
import { stocksResponseSchema, wealthFundsSchema, type StocksResponse } from "@drift/shared";
import type { WealthReadResult } from "@drift/sodex";
import { beforeEach, describe, expect, it } from "vitest";

import { createUsMarketService, type WealthReader } from "../src/modules/us-market/service";
import { createStocksService, type StocksRest } from "../src/modules/us-market/stocks";

// Stock Index (#613, DEC-407): `GET /api/v1/markets/stocks` phía service. Không cần DB; REST SoDEX và Wealth là bản giả
// đếm lời gọi, đồng hồ giả. Kiểm: chỉ cổ phiếu token spot (bỏ crypto, token rổ crypto, token quỹ, perps), HALT / sổ
// rỗng → không thêm được, không bịa số, cache một chu kỳ + single-flight.

const NOW0 = Date.parse("2026-11-29T00:00:00Z");
const clock = { ms: NOW0 };
const now = () => new Date(clock.ms);
const calls: string[] = [];
const failing = new Set<string>();
const silentLog = { warn: () => undefined };

const symbol = (name: string, status: "TRADING" | "HALT" = "TRADING", quote = "vUSDC") => ({
  id: 1n,
  name,
  displayName: name.replace(/^v/, "").replace("_v", "/"),
  baseCoin: name.split("_")[0] ?? name,
  quoteCoin: quote,
  pricePrecision: 2,
  tickSize: "0.01",
  minPrice: "0.01",
  maxPrice: "0",
  quantityPrecision: 3,
  stepSize: "0.001",
  minQuantity: "0.001",
  maxQuantity: "0",
  marketMinQuantity: "0.001",
  marketMaxQuantity: "0",
  minNotional: "5",
  maxNotional: "0",
  status,
});
const perp = (name: string) => ({ ...symbol(name), maxLeverage: 10, fundingInterval: 3600 });
const levels = (start: number, step: number, n: number, size = "2"): [string, string][] =>
  Array.from({ length: n }, (_, i) => [(start + i * step).toFixed(2), size]);

const rest: StocksRest = {
  getSpotSymbols: () => {
    calls.push("symbols:spot");
    if (failing.has("symbols:spot")) return Promise.reject(new Error("boom"));
    return Promise.resolve([
      symbol("vBTC_vUSDC"),
      symbol("vAAPL_vUSDC"),
      symbol("vNVDA_vUSDC"),
      symbol("vAMD_vUSDC", "HALT"),
      symbol("vMSFT_vUSDC"),
      symbol("vMAG7ssi_vUSDC"),
      symbol("vVOO_vUSDC"),
      symbol("vLTC_vUSDC"),
      symbol("vTSLA_vUSDT", "TRADING", "vUSDT"),
    ]);
  },
  getPerpsSymbols: () => {
    calls.push("symbols:perps");
    return Promise.resolve([
      perp("NVDA-USD"),
      perp("INTC-USD"),
      perp("BTC-USD"),
      perp("US500-USD"),
    ]);
  },
  getTickers: (engine) => {
    calls.push(`tickers:${engine}`);
    return Promise.resolve([
      { symbol: "vNVDA_vUSDC", lastPx: "149.32", quoteVolume: "521.1", closeTime: clock.ms - 1000 },
      { symbol: "vAAPL_vUSDC", lastPx: "0", quoteVolume: "0", closeTime: null },
    ]);
  },
  getOrderbook: (_engine, sym, limit) => {
    calls.push(`orderbook:${sym}:${String(limit)}`);
    if (failing.has(`orderbook:${sym}`)) return Promise.reject(new Error("boom"));
    // MSFT: phía bán rỗng → `empty`.
    if (sym === "vMSFT_vUSDC") return Promise.resolve({ bids: levels(490, -1, 3), asks: [] });
    // SoDEX có thể trả hơn 10 mức: chỉ giữ 10.
    return Promise.resolve({ bids: levels(149, -0.1, 12, "5"), asks: levels(149.5, 0.1, 12, "5") });
  },
};

function service(cacheMs?: number) {
  return createStocksService({
    rest,
    now,
    log: silentLog,
    fundSpotSymbols: () => Promise.resolve(new Set(["vVOO_vUSDC"])),
    ...(cacheMs === undefined ? {} : { cacheMs }),
  });
}

const okItems = (r: StocksResponse) => {
  if (r.stocks.status !== "ok") throw new Error("expected ok");
  return r.stocks.items;
};

beforeEach(() => {
  calls.length = 0;
  failing.clear();
  clock.ms = NOW0;
});

describe("stock token list (#613)", () => {
  it("lists only stock tokens on spot vUSDC: no crypto, crypto baskets, fund tokens, other quotes", async () => {
    const r = stocksResponseSchema.parse(await service().stocks());
    // Thứ tự theo danh sách cổ phiếu (NVDA, AAPL, MSFT, …, AMD), không theo thứ tự SoDEX trả.
    expect(okItems(r).map((s) => s.symbol)).toEqual([
      "vNVDA_vUSDC",
      "vAAPL_vUSDC",
      "vMSFT_vUSDC",
      "vAMD_vUSDC",
    ]);
    expect(okItems(r).map((s) => [s.ticker, s.name])).toEqual([
      ["NVDA", "NVIDIA"],
      ["AAPL", "Apple"],
      ["MSFT", "Microsoft"],
      ["AMD", "AMD"],
    ]);
    // Cổ phiếu chỉ có perps: INTC (NVDA đã có spot; BTC / US500 không phải cổ phiếu).
    expect(r.perpsOnly).toEqual([{ ticker: "INTC", name: "Intel" }]);
  });

  it("gives price, 10-level book, depth label, max position and order rules", async () => {
    const [nvda] = okItems(await service().stocks());
    expect(nvda).toMatchObject({
      lastPrice: "149.32",
      volume24h: "521.1",
      bookStatus: "trading",
      addable: true,
      rules: { minNotional: "5", stepSize: "0.001", minQuantity: "0.001", tickSize: "0.01" },
    });
    expect(nvda?.book?.bids).toHaveLength(10);
    expect(nvda?.book?.asks).toHaveLength(10);
    expect(nvda?.book?.bids[0]).toEqual(["149.00", "5"]);
    // 10 mức × 5 × giá: bids 149 → 148.1 = 7427.5; asks 149.5 → 150.4 = 7497.5. Thin: max position = phía mỏng hơn.
    expect(nvda?.depth).toMatchObject({
      bidsNotional: "7427.5",
      asksNotional: "7497.5",
      label: "thin",
      maxPositionUsd: "7427.5",
    });
    expect(calls).toContain("orderbook:vNVDA_vUSDC:10");
  });

  it("HALT and an empty side are shown but not addable; a halted book is never read", async () => {
    const items = okItems(await service().stocks());
    const amd = items.find((s) => s.ticker === "AMD");
    expect(amd).toMatchObject({ bookStatus: "halted", addable: false, depth: null, book: null });
    expect(calls).not.toContain("orderbook:vAMD_vUSDC:10");
    const msft = items.find((s) => s.ticker === "MSFT");
    expect(msft).toMatchObject({ bookStatus: "empty", addable: false });
    expect(msft?.depth?.label).toBe("very_thin");
  });

  it("never invents numbers: no trade → null price, unreadable book → null status, not addable", async () => {
    failing.add("orderbook:vNVDA_vUSDC");
    const items = okItems(await service().stocks());
    const aapl = items.find((s) => s.ticker === "AAPL");
    expect(aapl).toMatchObject({ lastPrice: null, volume24h: null, lastTradeAt: null });
    const nvda = items.find((s) => s.ticker === "NVDA");
    expect(nvda).toMatchObject({ bookStatus: null, addable: false, depth: null, book: null });
  });

  it("spot symbols unreadable → not_provided (no guessing from the fixed list)", async () => {
    failing.add("symbols:spot");
    const r = await service().stocks();
    expect(r.stocks).toEqual({ status: "not_provided" });
    expect(r.perpsOnly).toBeNull();
  });

  it("reads once per cycle, shares one read between concurrent callers, reads again after the TTL", async () => {
    const s = service(30_000);
    await Promise.all([s.stocks(), s.stocks(), s.stocks()]);
    const count = () => calls.filter((c) => c === "symbols:spot").length;
    expect(count()).toBe(1);
    expect(calls.filter((c) => c === "orderbook:vNVDA_vUSDC:10")).toHaveLength(1);
    clock.ms += 29_000;
    await s.stocks();
    expect(count()).toBe(1);
    clock.ms += 2_000;
    await s.stocks();
    expect(count()).toBe(2);
  });
});

describe("fund tokens come from /wealth/funds (#613)", () => {
  const ok = <T>(data: T): Promise<WealthReadResult<T>> => Promise.resolve({ kind: "ok", data });
  const np = <T>(): Promise<WealthReadResult<T>> =>
    Promise.resolve({ kind: "not_provided", reason: "business" });
  const wealth = (funds: () => Promise<WealthReadResult<unknown>>): WealthReader => ({
    getFunds: () =>
      funds().then((r) =>
        r.kind === "ok" ? { kind: "ok", data: wealthFundsSchema.parse(r.data) } : r,
      ),
    getMarkets: np,
    getTradingStatus: np,
    getPositions: np,
    getPnl: np,
    getInFlight: np,
    getFundDetails: np,
    getRecurringBuys: np,
    getPnlHistory: np,
  });
  const fund = (fundId: string, spotSymbol: string) => ({
    fundId,
    name: fundId,
    fundType: "clob",
    fundStatus: "live",
    nav: "1",
    aum: "1",
    spot: { symbol: spotSymbol },
  });

  it("drops a pair SoDEX lists as a fund token even if its ticker is a known stock", async () => {
    const svc = createUsMarketService({
      db: {} as unknown as Db,
      now,
      rest,
      wealth: wealth(() => ok([fund("F1", "vAAPL_vUSDC")])),
      log: silentLog,
    });
    const r = await svc.stocks();
    expect(okItems(r).map((s) => s.ticker)).toEqual(["NVDA", "MSFT", "AMD"]);
  });

  it("still lists stocks when /wealth/funds can't be read", async () => {
    const svc = createUsMarketService({
      db: {} as unknown as Db,
      now,
      rest,
      wealth: wealth(np),
      log: silentLog,
    });
    expect(okItems(await svc.stocks()).map((s) => s.ticker)).toEqual([
      "NVDA",
      "AAPL",
      "MSFT",
      "AMD",
    ]);
  });
});
