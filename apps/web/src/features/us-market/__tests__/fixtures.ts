import type {
  UsMarketRow,
  UsMarketsResponse,
  WealthFundRow,
  WealthMeResponse,
  WealthQuote,
} from "@drift/shared";

// Dữ liệu giả cho test US Market (#591): số theo bản phác màn 02 (dữ liệu mẫu), không địa chỉ ví.

export const NOW = Date.parse("2026-11-28T12:00:00.000Z");
export const READ_AT = "2026-11-28T11:59:40.000Z";

/**
 * #614: số liệu thị trường như api trả từ `wealth/markets` (dạng theo response thật 2026-11-29: phần trăm, nguồn
 * `coin_price_1m`, phiên `CLOSED`). `yield` null = quỹ không phải quỹ lợi suất (không hiện APY).
 */
export const quote = (over: Partial<WealthQuote> = {}): WealthQuote => ({
  price: "5.54",
  changePct: "12.8094531",
  roi1M: "-13.97851594",
  roi1Y: "24.12390722",
  roi3Y: null,
  roiYtd: null,
  roiInception: "-24.73997915",
  dividendYield: "0.21",
  yield: null,
  marketStatus: "CLOSED",
  priceSource: "coin_price_1m",
  priceStatus: "ready",
  asOf: "2026-11-28T11:31:58Z",
  ...over,
});

/** Quỹ lợi suất (bridged vault): `yieldStatus = ready` ở SoDEX → api trả `yield`. */
export const yieldQuote = (): WealthQuote =>
  quote({
    price: "1.0105",
    changePct: null,
    roi1M: null,
    roi1Y: null,
    roiInception: null,
    dividendYield: null,
    marketStatus: null,
    priceSource: "morpho_graphql",
    asOf: "2026-11-28T11:00:00Z",
    yield: {
      apy24h: "4.25708058",
      apy7d: "4.24375495",
      apy1M: "5.12073169",
      basis: "net_excluding_rewards",
      source: "morpho_graphql",
      asOf: "2026-11-28T11:28:03Z",
    },
  });

export const antPerps = (over: Partial<UsMarketRow> = {}): UsMarketRow => ({
  symbol: "ANT-USD",
  engine: "perps",
  displayName: "ANT-USD",
  fundId: null,
  fundName: null,
  maxLeverage: 10,
  lastPrice: "91.38",
  volume24h: "129004.1",
  lastTradeAt: "2026-11-28T11:58:00.000Z",
  bookStatus: "trading",
  depth: {
    bidsNotional: "2449",
    asksNotional: "1955",
    bidLevels: 10,
    askLevels: 10,
    label: "thin",
    maxPositionUsd: "1955",
  },
  ...over,
});

export const antSpot = (over: Partial<UsMarketRow> = {}): UsMarketRow => ({
  symbol: "vANT_vUSDC",
  engine: "spot",
  displayName: "ANT/USDC",
  fundId: null,
  fundName: null,
  maxLeverage: null,
  lastPrice: "91.42",
  volume24h: "6812.4",
  lastTradeAt: "2026-11-28T11:00:00.000Z",
  bookStatus: "trading",
  depth: {
    bidsNotional: "410",
    asksNotional: "4990",
    bidLevels: 6,
    askLevels: 10,
    label: "very_thin",
    maxPositionUsd: "410",
  },
  ...over,
});

const token = (
  symbol: string,
  fundName: string,
  daysAgo: number,
  q: WealthQuote | null = null,
): UsMarketRow => ({
  symbol,
  engine: "spot",
  displayName: null,
  fundId: `${symbol}-fund`,
  fundName,
  maxLeverage: null,
  lastPrice: null,
  volume24h: null,
  lastTradeAt: new Date(NOW - daysAgo * 86_400_000).toISOString(),
  bookStatus: "empty",
  depth: {
    bidsNotional: "0",
    asksNotional: "0",
    bidLevels: 0,
    askLevels: 0,
    label: "very_thin",
    maxPositionUsd: "0",
  },
  quote: q,
});

export const fund = (over: Partial<WealthFundRow> = {}): WealthFundRow => ({
  fundId: "unitree",
  name: "UNITREE FUND",
  fundType: "Vault",
  fundStatus: "active",
  nav: "99",
  aum: "202644.9",
  asOf: null,
  spotSymbol: null,
  requests: {
    channel: "open",
    open: true,
    closedReason: null,
    nextChannel: null,
    nextChannelAt: null,
  },
  quote: quote({ roi1M: "0.39156102", roi1Y: "4.07083289", dividendYield: "0" }),
  ...over,
});

export const markets = (over: Partial<UsMarketsResponse> = {}): UsMarketsResponse => ({
  readAt: READ_AT,
  anthropic: [antPerps(), antSpot()],
  fundTokens: {
    status: "ok",
    items: [
      token("vVOO_vUSDC", "vVOO Fund", 3),
      token(
        "vQQQ_vUSDC",
        "QQQ Fund",
        1,
        quote({ roi1M: "-9.03419412", roi1Y: "5.08111357", dividendYield: "0.45" }),
      ),
      token("vSCHD_vUSDC", "vSCHD Fund", 11),
      token("vSMH_vUSDC", "vSMH Fund", 2),
      token("vVGT_vUSDC", "vVGT Fund", 4),
    ],
  },
  funds: {
    status: "ok",
    items: [
      fund(),
      fund({
        fundId: "cxmt",
        name: "CXMT",
        nav: "4.94",
        aum: null,
        requests: {
          channel: "closed",
          open: false,
          closedReason: null,
          nextChannel: "open",
          nextChannelAt: "2026-11-30T09:00:00.000Z",
        },
        quote: quote(),
      }),
    ],
  },
  ...over,
});

export const wealthOk = (): WealthMeResponse => ({
  status: "ok",
  readAt: READ_AT,
  summary: {
    currency: "USD",
    totalValue: "2662.72",
    settledValue: null,
    totalCost: "2680",
    totalPnl: "201.39",
    totalRealizedPnl: null,
    totalUnrealizedPnl: null,
    totalPnl24h: "-12.05",
    inFlightValue: null,
    complete: true,
  },
  holdings: [
    {
      fundId: "cxmt",
      name: "CXMT",
      fundType: "Vault",
      shares: "33.63",
      price: "4.94",
      marketValue: "166.05",
      avgCost: null,
      unrealizedPnl: null,
      realizedPnl: null,
      pnl24h: null,
      pendingRedeemShares: null,
      pendingDepositShares: null,
      priced: true,
      quote: quote(),
    },
  ],
  inFlight: { status: "not_provided" },
  activity: { status: "not_provided" },
  recurringBuys: { status: "not_provided" },
  pnlHistory: { status: "not_provided" },
});
