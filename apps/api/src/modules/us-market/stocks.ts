import {
  AppError,
  bookStatusOf,
  DEPTH_LEVELS,
  marketDepthOf,
  STOCK_INDEX_CACHE_MS,
  STOCK_QUOTE_COIN,
  STOCK_TOKENS,
  stockAddable,
  stockPerpsSymbol,
  stockSpotSymbol,
  stockTokenOf,
  tickerVolumeOf,
  type StockRow,
  type StocksResponse,
} from "@drift/shared";
import {
  SymbolStatus,
  TtlCache,
  type SodexRestClient,
  type SpotSymbol,
  type Ticker,
} from "@drift/sodex";

// Danh sách cổ phiếu token cho Stock Index (#613, DEC-406 mục 2, DEC-407). Chỉ đọc REST công khai của SoDEX qua client
// chung (bucket IP chung); cả danh sách cache một chu kỳ (`STOCK_INDEX_CACHE_MS`), gộp lời gọi đồng thời (single-flight
// của `TtlCache`), nên số lần đọc không theo số người xem. Mã HALT không đọc sổ. Không lưu gì vào DB.

export type StocksRest = Pick<
  SodexRestClient,
  "getOrderbook" | "getTickers" | "getSpotSymbols" | "getPerpsSymbols"
>;

export interface StocksDeps {
  rest: StocksRest;
  now: () => Date;
  /**
   * Cặp spot của token quỹ (`spot.symbol` của `/wealth/funds`), để không bao giờ hiện quỹ như cổ phiếu. null khi không
   * đọc được: vẫn trả danh sách, vì danh sách cổ phiếu cố định không có mã quỹ nào.
   */
  fundSpotSymbols: () => Promise<ReadonlySet<string> | null>;
  log: { warn(obj: Record<string, unknown>, msg: string): void };
  /** Ghi đè TTL (test). */
  cacheMs?: number;
}

type Settled<T> = { ok: true; value: T } | { ok: false };

const errorCodeOf = (error: unknown): string =>
  error instanceof AppError ? error.code : "unknown";

/** Ticker trả "0" khi chưa từng khớp: không hiện như một giá (cùng quy tắc với `/markets/us`). */
const priceOrNull = (px: string | null | undefined): string | null =>
  px === undefined || px === null || /^0(\.0+)?$/.test(px) ? null : px;

export interface StocksService {
  stocks(): Promise<StocksResponse>;
}

export function createStocksService(deps: StocksDeps): StocksService {
  const cache = new TtlCache<StocksResponse>(deps.cacheMs ?? STOCK_INDEX_CACHE_MS, () =>
    deps.now().getTime(),
  );

  async function read<T>(part: string, p: Promise<T>): Promise<Settled<T>> {
    try {
      return { ok: true, value: await p };
    } catch (error) {
      deps.log.warn({ part, code: errorCodeOf(error) }, "stocks: read failed");
      return { ok: false };
    }
  }

  async function row(
    info: SpotSymbol,
    name: string,
    ticker: string,
    tick: Ticker | undefined,
    nowMs: number,
  ): Promise<StockRow> {
    const halted = info.status !== SymbolStatus.trading;
    // Mã HALT: không đọc sổ (tiết kiệm bucket IP chung); web hiện "Halted on SoDEX", không thêm được.
    const book = halted
      ? null
      : await read(
          `orderbook:${info.name}`,
          deps.rest.getOrderbook("spot", info.name, DEPTH_LEVELS),
        );
    const bookStatus = halted
      ? bookStatusOf({ halted: true, bids: 0, asks: 0 })
      : book?.ok === true
        ? bookStatusOf({
            halted: false,
            bids: book.value.bids.length,
            asks: book.value.asks.length,
          })
        : null;
    const levels =
      book?.ok === true
        ? {
            bids: book.value.bids.slice(0, DEPTH_LEVELS),
            asks: book.value.asks.slice(0, DEPTH_LEVELS),
          }
        : null;
    const { volume24h, lastTradeAt } = tickerVolumeOf(
      { quoteVolume: tick?.quoteVolume ?? null, closeTime: tick?.closeTime ?? null },
      nowMs,
    );
    return {
      symbol: info.name,
      ticker,
      name,
      displayName: info.displayName ?? null,
      lastPrice: priceOrNull(tick?.lastPx),
      volume24h,
      lastTradeAt,
      bookStatus,
      addable: stockAddable(bookStatus),
      depth: levels === null ? null : marketDepthOf(levels),
      book: levels,
      rules: {
        minNotional: info.minNotional,
        stepSize: info.stepSize,
        minQuantity: info.minQuantity,
        tickSize: info.tickSize,
      },
    };
  }

  async function load(): Promise<StocksResponse> {
    const readAt = deps.now();
    const [spot, perps, tickers, funds] = await Promise.all([
      read("symbols:spot", deps.rest.getSpotSymbols()),
      read("symbols:perps", deps.rest.getPerpsSymbols()),
      read("tickers:spot", deps.rest.getTickers("spot")),
      deps.fundSpotSymbols().catch(() => null),
    ]);
    if (!spot.ok)
      return { readAt: readAt.toISOString(), stocks: { status: "not_provided" }, perpsOnly: null };
    const fundSet = funds ?? new Set<string>();
    const tickBy = new Map(tickers.ok ? tickers.value.map((t) => [t.symbol, t] as const) : []);
    // Thứ tự theo danh sách cổ phiếu (ổn định giữa các lần đọc), không theo thứ tự SoDEX trả.
    const order = new Map(STOCK_TOKENS.map((t, i) => [t.ticker, i] as const));
    const picked = spot.value
      .flatMap((s) => {
        const token = s.quoteCoin === STOCK_QUOTE_COIN ? stockTokenOf(s.name) : null;
        return token === null || fundSet.has(s.name) ? [] : [{ s, token }];
      })
      .sort((a, b) => (order.get(a.token.ticker) ?? 0) - (order.get(b.token.ticker) ?? 0));
    const nowMs = readAt.getTime();
    const items = await Promise.all(
      picked.map(({ s, token }) => row(s, token.name, token.ticker, tickBy.get(s.name), nowMs)),
    );
    const onSpot = new Set(spot.value.map((s) => s.name));
    const perpsNames = perps.ok ? new Set(perps.value.map((p) => p.name)) : null;
    return {
      readAt: readAt.toISOString(),
      stocks: { status: "ok", items },
      perpsOnly:
        perpsNames === null
          ? null
          : STOCK_TOKENS.filter(
              (t) =>
                perpsNames.has(stockPerpsSymbol(t.ticker)) &&
                !onSpot.has(stockSpotSymbol(t.ticker)),
            ).map((t) => ({ ticker: t.ticker, name: t.name })),
    };
  }

  return { stocks: () => cache.get("stocks", load) };
}
