// Cổ phiếu token trên spot SoDEX (Stock Index, #613, DEC-406 mục 2, DEC-407). Hàm thuần, không I/O.
//
// SoDEX không trả loại tài sản (cổ phiếu / crypto / quỹ) ở `/spot/markets/symbols`, `/spot/markets/coins` hay
// `/perps/markets/symbols` (đọc 2026-11-29: phí, độ chính xác, tỉ lệ giới hạn giá của `vNVDA` giống hệt `vLTC`, `vZEC`).
// Vì vậy cách tách là: (1) chỉ cặp spot `v<TICKER>_vUSDC` mà SoDEX đang liệt kê (dữ liệu quyết định mã nào có, trạng
// thái nào); (2) TICKER nằm trong danh sách cổ phiếu cố định dưới đây; (3) bỏ cặp là token quỹ (`spot.symbol` của
// `/wealth/funds`). Danh sách gồm cả cổ phiếu hiện chỉ có perps trên SoDEX, nên khi SoDEX niêm yết chúng trên spot thì
// chúng tự hiện. Cổ phiếu mới hoàn toàn (chưa có ở đây, cũng chưa có perps) cần thêm một dòng.

/** Quote của mọi cặp cổ phiếu token trên spot SoDEX. */
export const STOCK_QUOTE_COIN = "vUSDC";

export interface StockToken {
  /** Mã không có tiền tố `v` (`NVDA`); cặp spot là `v<ticker>_vUSDC`, perps là `<ticker>-USD`. */
  ticker: string;
  /** Tên công ty hiển thị (tiếng Anh, tên riêng). */
  name: string;
}

/**
 * Cổ phiếu (công ty) đã biết. KHÔNG có token quỹ / ETF (VOO, QQQ…: tách bằng `/wealth/funds`), chỉ số (US500,
 * USTECH100), hàng hoá, crypto hay token rổ crypto (`*ssi`). Mã chưa chắc là cổ phiếu thì không thêm.
 */
export const STOCK_TOKENS: readonly StockToken[] = [
  // Có trên spot ngày 2026-11-29 (TRADING hoặc HALT).
  { ticker: "NVDA", name: "NVIDIA" },
  { ticker: "AAPL", name: "Apple" },
  { ticker: "MSFT", name: "Microsoft" },
  { ticker: "GOOGL", name: "Alphabet" },
  { ticker: "AMZN", name: "Amazon" },
  { ticker: "META", name: "Meta" },
  { ticker: "TSLA", name: "Tesla" },
  { ticker: "AVGO", name: "Broadcom" },
  { ticker: "MU", name: "Micron" },
  { ticker: "TSM", name: "TSMC" },
  { ticker: "AMD", name: "AMD" },
  { ticker: "SPCX", name: "SpaceX" },
  { ticker: "ANT", name: "Anthropic" },
  // Chỉ có perps ngày 2026-11-29: tự hiện khi SoDEX niêm yết trên spot.
  { ticker: "INTC", name: "Intel" },
  { ticker: "ORCL", name: "Oracle" },
  { ticker: "PLTR", name: "Palantir" },
  { ticker: "COIN", name: "Coinbase" },
  { ticker: "HOOD", name: "Robinhood" },
  { ticker: "MSTR", name: "Strategy" },
  { ticker: "CRCL", name: "Circle" },
  { ticker: "CRWD", name: "CrowdStrike" },
  { ticker: "CRWV", name: "CoreWeave" },
  { ticker: "MRVL", name: "Marvell" },
  { ticker: "SMCI", name: "Supermicro" },
  { ticker: "SNDK", name: "Sandisk" },
  { ticker: "NBIS", name: "Nebius" },
  { ticker: "LITE", name: "Lumentum" },
  { ticker: "MRNA", name: "Moderna" },
  { ticker: "NKE", name: "Nike" },
  { ticker: "MCD", name: "McDonald's" },
  { ticker: "TTWO", name: "Take-Two" },
  { ticker: "SAMSUNG", name: "Samsung" },
  { ticker: "KIOXIA", name: "Kioxia" },
];

const BY_TICKER = new Map(STOCK_TOKENS.map((t) => [t.ticker, t] as const));

/** Cặp spot của một mã: `NVDA` → `vNVDA_vUSDC`. */
export const stockSpotSymbol = (ticker: string): string => `v${ticker}_${STOCK_QUOTE_COIN}`;
/** Market perps của một mã: `NVDA` → `NVDA-USD`. */
export const stockPerpsSymbol = (ticker: string): string => `${ticker}-USD`;

/** TICKER của cặp `v<TICKER>_vUSDC` (bất kể có là cổ phiếu hay không); null nếu không đúng dạng. */
export function vusdcTickerOf(symbol: string): string | null {
  const m = /^v([A-Za-z0-9.]+)_vUSDC$/.exec(symbol);
  return m?.[1] ?? null;
}

/** Cổ phiếu đã biết của một cặp spot (`vNVDA_vUSDC` → NVIDIA); null khi không phải cổ phiếu trong danh sách. */
export function stockTokenOf(spotSymbol: string): StockToken | null {
  const ticker = vusdcTickerOf(spotSymbol);
  return ticker === null ? null : (BY_TICKER.get(ticker) ?? null);
}

/** Cổ phiếu của một market perps (`NVDA-USD`); null khi không phải cổ phiếu trong danh sách. */
export function stockTokenOfPerps(perpsSymbol: string): StockToken | null {
  const m = /^([A-Za-z0-9.]+)-USD$/.exec(perpsSymbol);
  return m?.[1] === undefined ? null : (BY_TICKER.get(m[1]) ?? null);
}

/** Mọi cặp spot của danh sách cổ phiếu (dùng cho `DEFAULT_DEPTH_CAP_MARKETS`). */
export const STOCK_SPOT_SYMBOLS: readonly string[] = STOCK_TOKENS.map((t) =>
  stockSpotSymbol(t.ticker),
);

/**
 * Bot Stock Index: bot Rebalancing mà mọi tài sản là cổ phiếu token spot (`v<TICKER>_vUSDC` trong `STOCK_TOKENS`, không
 * có quote asset trong giỏ). Dùng chung cho api ("Sell and stop" chỉ cho bot này, DEC-409), engine và web (hộp Stop).
 */
export function isStockIndexConfig(strategy: string, config: unknown): boolean {
  if (strategy !== "rebalancing" || typeof config !== "object" || config === null) return false;
  const assets = (config as { assets?: unknown }).assets;
  if (!Array.isArray(assets) || assets.length === 0) return false;
  return assets.every((a: unknown) => {
    if (typeof a !== "object" || a === null) return false;
    const market = (a as { market?: unknown }).market;
    return typeof market === "string" && stockTokenOf(market) !== null;
  });
}
