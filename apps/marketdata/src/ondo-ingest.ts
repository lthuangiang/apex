import type {
  OndoContract,
  OndoContracts,
  OndoInstrument,
  OndoMarkPrice,
  OndoPublicSubscription,
  OndoResyncReason,
  OndoWsBook,
  OndoWsCallbacks,
  OndoWsMarkPrice,
  OndoWsTrade,
} from "@drift/ondo";
import {
  isMarketDataStale,
  MarketDataKind,
  marketDataKey,
  Venue,
  type MdBookValue,
  type MdCandlesValue,
  type MdDepthValue,
  type MdFeedState,
  type MdInstrumentValue,
  type MdPriceValue,
} from "@drift/shared";

import { MinuteCandles } from "./ondo-candles";

// Dữ liệu thị trường public của Ondo Perps vào Redis (DEC-421, #676). Chỉ đọc: không key, không lệnh, không endpoint có
// xác thực. Khoá luôn có namespace `ondo` (`marketDataKey(kind, market, Venue.ondo)`), không bao giờ đụng khoá SoDEX.
//
// - WS public (`depthBooksPerps`, `tradesPerps`, `markPricesPerps`) → `md:book`, `md:depth`, `md:last`, `md:mark`.
//   Sổ lệnh Ondo là bản thay thế toàn bộ (không phải delta), và `tradesPerps` gửi lại trade gần nhất mỗi lần subscribe,
//   nên nối lại không cần dựng lại sổ. Sau mỗi lần nối lại đọc thêm mark price qua REST cho chắc.
// - `md:last` cùng dạng và cùng nghĩa với SoDEX `{ price, at }`: giá khớp gần nhất, `at` = lần cuối biết giá đó vẫn là
//   giá gần nhất (SoDEX lấy giờ của tin nến, khoảng 2 s một tin kể cả khi không có giao dịch). Ở đây: lúc có trade thì ghi
//   ngay với giờ trade; giữa hai trade, nhịp 2 s ghi lại giá đó với giờ của tin WS gần nhất của market, CHỈ khi market
//   còn tin trong `staleMs`. Market im lặng thì không ghi lại, khoá hết hạn sau 60 s như SoDEX.
// - REST chậm: thông số market mỗi 5 phút (`md:instr`), trạng thái nguồn giá ngoài mỗi phút (`md:feed`).
// - Tập market (DEC-431): danh sách cố định từ `ONDO_MARKETS`, hoặc `"all"` = mọi market `GET /v1/markets` trả. Ở chế độ
//   `all`, mỗi lần đọc thông số thấy market mới thì thêm vào tập và subscribe thêm (market bị gỡ khỏi danh sách thì giữ
//   subscribe, chỉ báo "not listed" như chế độ danh sách). Subscribe theo từng cụm `ONDO_SUBSCRIBE_CHUNK` market mỗi
//   kênh, vì chưa biết giới hạn của WS Ondo.
// - `md:feed` chỉ dựa vào `isClosed` của `GET /v1/perps/contracts` (spec: "the underlying market is currently closed
//   (e.g. outside trading hours for equities)"). Field này không bắt buộc trong spec: vắng, market không có trong danh
//   sách, hoặc đọc lỗi → `unknown`. Không tự dựng lịch thị trường Mỹ (DEC-402).

/** Cùng TTL với `md:last:<market>` của SoDEX. */
export const ONDO_PRICE_TTL_MS = 60_000;
export const ONDO_HEARTBEAT_MS = 2_000;
/** Market không có tin WS nào quá ngần này thì coi là cũ (bằng ngưỡng nối lại của `OndoWsClient`). */
export const ONDO_STALE_MS = 10_000;
export const ONDO_INSTRUMENTS_EVERY_MS = 5 * 60_000;
/** Ba vòng đọc lỗi liên tiếp thì thông số hết hạn (bot đọc thiếu thông số thì không đặt lệnh). */
export const ONDO_INSTRUMENTS_TTL_MS = 3 * ONDO_INSTRUMENTS_EVERY_MS;
export const ONDO_FEED_EVERY_MS = 60_000;
export const ONDO_FEED_TTL_MS = 3 * ONDO_FEED_EVERY_MS;
/**
 * `md:candles` (DEC-423): ghi lại mỗi lần có nến mới đóng; hết hạn sau ngần này nếu không ghi lại (marketdata dừng), để
 * engine không dùng nến cũ.
 */
export const ONDO_CANDLES_TTL_MS = 5 * 60_000;
/** Số mức mỗi phía của `md:depth`. */
export const ONDO_DEPTH_LEVELS = 20;
/** Số market tối đa trong một tin subscribe mỗi kênh (WS Ondo không công bố giới hạn; giữ nhỏ cho chắc). */
export const ONDO_SUBSCRIBE_CHUNK = 25;

/** Phần Redis cần dùng (ioredis `set(key, value, "PX", ms)`). */
export interface KvWriter {
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
}

export interface OndoPublicRest {
  getInstruments(): Promise<OndoInstrument[]>;
  getContracts(): Promise<OndoContracts>;
  getMarkPrices(): Promise<OndoMarkPrice[]>;
}

export interface OndoPublicWs {
  start(): void;
  close(): void;
  subscribe(sub: OndoPublicSubscription): void;
}

export interface OndoIngestDeps {
  /** Danh sách cố định, hoặc `"all"` = mọi market Ondo niêm yết (DEC-431). */
  markets: readonly string[] | "all";
  rest: OndoPublicRest;
  openWs(callbacks: OndoWsCallbacks): OndoPublicWs;
  store: KvWriter;
  now: () => number;
  info(detail: Record<string, unknown>, message: string): void;
  warn(detail: Record<string, unknown>, message: string): void;
}

/** Trạng thái nguồn giá ngoài từ một contract (`undefined` = Ondo không trả market đó). */
export function feedStateOf(contract: OndoContract | undefined): MdFeedState {
  if (contract?.isClosed === undefined) return "unknown";
  return contract.isClosed ? "closed" : "open";
}

/** Cắt danh sách thành từng cụm tối đa `size` phần tử. */
export function chunksOf<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Giờ ISO của Ondo → ms; không đọc được thì dùng `fallback`. */
function msOf(iso: string | undefined, fallback: number): number {
  if (iso === undefined) return fallback;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? fallback : ms;
}

export class OndoIngest {
  readonly #d: OndoIngestDeps;
  /** Ghi mọi market Ondo niêm yết (DEC-431): tập market lớn dần theo `GET /v1/markets`. */
  readonly #all: boolean;
  readonly #markets: Set<string>;
  /** Lúc market vào tập (chế độ `all`): market mới chưa có tin chỉ bị coi là cũ sau `ONDO_STALE_MS` kể từ đây. */
  readonly #addedAt = new Map<string, number>();
  readonly #lastTrade = new Map<string, { price: string; at: number }>();
  /** Giờ (máy) của tin WS gần nhất theo market. */
  readonly #lastSeen = new Map<string, number>();
  readonly #stale = new Set<string>();
  readonly #unlisted = new Set<string>();
  /** Nến 1 phút dựng từ trade (DEC-423). */
  readonly #candles = new Map<string, MinuteCandles>();
  #ws: OndoPublicWs | null = null;
  /** Lúc bắt đầu: market chưa có tin nào chỉ bị coi là cũ sau `ONDO_STALE_MS` kể từ đây. */
  #startedAt: number;
  #lastWriteWarnAt = Number.NEGATIVE_INFINITY;
  #timers: ReturnType<typeof setInterval>[] = [];

  constructor(deps: OndoIngestDeps) {
    this.#d = deps;
    this.#all = deps.markets === "all";
    this.#markets = new Set(deps.markets === "all" ? [] : deps.markets);
    this.#startedAt = deps.now();
  }

  /** Market đang ghi (chế độ `all`: những market đã thấy trong `GET /v1/markets`). */
  markets(): string[] {
    return [...this.#markets];
  }

  start(): void {
    if (this.#ws !== null) return;
    this.#startedAt = this.#d.now();
    const ws = this.#d.openWs({
      onBooks: (_channel, books) => {
        this.onBooks(books);
      },
      onTrades: (trades) => {
        this.onTrades(trades);
      },
      onMarkPrices: (marks) => {
        this.onMarkPrices(marks);
      },
      onResyncNeeded: (reason) => {
        void this.resync(reason);
      },
      onError: (error) => {
        this.#d.warn({ err: error.message }, "ondo market stream error");
      },
    });
    this.#ws = ws;
    // Chế độ `all`: tập còn trống tới lần đọc thông số đầu tiên (ngay dưới đây), lần đó tự subscribe market thấy được.
    this.#subscribe([...this.#markets]);
    ws.start();
    const every = (ms: number, run: () => Promise<void> | void) => {
      void run();
      this.#timers.push(setInterval(() => void run(), ms));
    };
    every(ONDO_INSTRUMENTS_EVERY_MS, () => this.refreshInstruments());
    every(ONDO_FEED_EVERY_MS, () => this.refreshFeed());
    this.#timers.push(
      setInterval(() => {
        this.heartbeat();
      }, ONDO_HEARTBEAT_MS),
    );
    this.#d.info({ markets: this.#all ? "all" : [...this.#markets] }, "ondo market data started");
  }

  /** Subscribe ba kênh public cho `markets`, từng cụm `ONDO_SUBSCRIBE_CHUNK` (chưa mở WS thì `start()` sẽ làm). */
  #subscribe(markets: readonly string[]): void {
    const ws = this.#ws;
    if (ws === null) return;
    for (const chunk of chunksOf(markets, ONDO_SUBSCRIBE_CHUNK)) {
      ws.subscribe({ channel: "depthBooksPerps", markets: chunk, limit: ONDO_DEPTH_LEVELS });
      ws.subscribe({ channel: "tradesPerps", markets: chunk, numPastTrades: 1 });
      ws.subscribe({ channel: "markPricesPerps", markets: chunk });
    }
  }

  stop(): void {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    this.#ws?.close();
    this.#ws = null;
  }

  onBooks(books: readonly OndoWsBook[]): void {
    const at = this.#d.now();
    for (const book of books) {
      if (!this.#markets.has(book.market)) continue;
      this.#seen(book.market, at);
      const E = msOf(book.time, at);
      const depth: MdDepthValue = {
        s: book.market,
        bids: book.bids.slice(0, ONDO_DEPTH_LEVELS),
        asks: book.asks.slice(0, ONDO_DEPTH_LEVELS),
        E,
        at,
      };
      this.#put(MarketDataKind.depth, book.market, depth, ONDO_PRICE_TTL_MS);
      const bid = book.bids[0];
      const ask = book.asks[0];
      // Một phía trống thì không có giá tốt nhất: không ghi `md:book` (không bịa số), khoá cũ tự hết hạn.
      if (bid === undefined || ask === undefined) continue;
      const top: MdBookValue = { s: book.market, b: bid[0], a: ask[0], E, at };
      this.#put(MarketDataKind.book, book.market, top, ONDO_PRICE_TTL_MS);
    }
  }

  onTrades(trades: readonly OndoWsTrade[]): void {
    const at = this.#d.now();
    for (const trade of trades) {
      if (!this.#markets.has(trade.market)) continue;
      this.#seen(trade.market, at);
      const tradeAt = msOf(trade.time, at);
      if (this.#candlesOf(trade.market).trade(trade.id, tradeAt, trade.price, trade.size))
        this.#putCandles(trade.market, at);
      const last = this.#lastTrade.get(trade.market);
      // Batch có thể không theo thứ tự thời gian, và trade gửi lại khi subscribe có thể cũ hơn trade đã thấy.
      if (last !== undefined && tradeAt < last.at) continue;
      this.#lastTrade.set(trade.market, { price: trade.price, at: tradeAt });
      const value: MdPriceValue = { price: trade.price, at: tradeAt };
      this.#put(MarketDataKind.last, trade.market, value, ONDO_PRICE_TTL_MS);
    }
  }

  onMarkPrices(marks: readonly OndoWsMarkPrice[]): void {
    const at = this.#d.now();
    for (const m of marks) {
      if (!this.#markets.has(m.market)) continue;
      this.#seen(m.market, at);
      // WS mark price không có giờ: dùng giờ nhận.
      this.#put(MarketDataKind.mark, m.market, { price: m.markPrice, at }, ONDO_PRICE_TTL_MS);
    }
  }

  /** Nhịp 2 s: ghi lại giá khớp gần nhất của market còn tin, và báo market đã cũ / có lại. */
  heartbeat(): void {
    const now = this.#d.now();
    for (const market of this.#markets) {
      // Đóng nến của phút đã qua (kể cả phút không có trade) rồi ghi lại.
      if (this.#candlesOf(market).roll(now)) this.#putCandles(market, now);
      const seen = this.#lastSeen.get(market);
      if (this.#isStale(market, now)) {
        if (!this.#stale.has(market)) {
          this.#stale.add(market);
          this.#d.warn(
            { market, ageMs: seen === undefined ? null : now - seen },
            "ondo market data stale",
          );
        }
        continue;
      }
      const last = this.#lastTrade.get(market);
      if (last !== undefined && seen !== undefined) {
        const value: MdPriceValue = { price: last.price, at: Math.max(last.at, seen) };
        this.#put(MarketDataKind.last, market, value, ONDO_PRICE_TTL_MS);
      }
    }
  }

  /** Market đang cũ: im lặng quá `ONDO_STALE_MS` (chưa từng có tin thì tính từ lúc bắt đầu). */
  staleMarkets(now = this.#d.now()): string[] {
    return [...this.#markets].filter((m) => this.#isStale(m, now));
  }

  #isStale(market: string, now: number): boolean {
    const added = this.#addedAt.get(market);
    const seen =
      this.#lastSeen.get(market) ??
      (added === undefined ? this.#startedAt : Math.max(added, this.#startedAt));
    return isMarketDataStale(seen, now, ONDO_STALE_MS);
  }

  /** Sau khi (nối lại) kết nối: đọc mark price qua REST, phòng tin lỡ trong lúc mất kết nối. */
  async resync(reason: OndoResyncReason): Promise<void> {
    this.#d.info({ reason }, "ondo market stream ready");
    try {
      const marks = await this.#d.rest.getMarkPrices();
      const now = this.#d.now();
      for (const m of marks) {
        if (!this.#markets.has(m.market)) continue;
        const value: MdPriceValue = { price: m.markPrice, at: msOf(m.lastUpdatedTime, now) };
        this.#put(MarketDataKind.mark, m.market, value, ONDO_PRICE_TTL_MS);
      }
    } catch (error) {
      this.#d.warn({ err: errorText(error) }, "ondo mark price resync failed");
    }
  }

  async refreshInstruments(): Promise<void> {
    let instruments: OndoInstrument[];
    try {
      instruments = await this.#d.rest.getInstruments();
    } catch (error) {
      // Khoá cũ giữ tới hết TTL; lỗi kéo dài thì hết hạn hẳn.
      this.#d.warn({ err: errorText(error) }, "ondo instruments read failed");
      return;
    }
    const at = this.#d.now();
    const byMarket = new Map(instruments.map((i) => [i.market, i]));
    if (this.#all) this.#addListed([...byMarket.keys()], at);
    for (const market of this.#markets) {
      const i = byMarket.get(market);
      if (i === undefined) {
        if (!this.#unlisted.has(market)) {
          this.#unlisted.add(market);
          this.#d.warn({ market }, "ondo market not listed");
        }
        continue;
      }
      this.#unlisted.delete(market);
      const value: MdInstrumentValue = {
        market,
        tickSize: i.tickSize,
        sizeStep: i.sizeStep,
        minSize: i.minSize,
        maxLeverage: i.maxLeverage,
        makerFee: i.makerFee,
        takerFee: i.takerFee,
        disabled: i.disabled,
        at,
      };
      this.#put(MarketDataKind.instr, market, value, ONDO_INSTRUMENTS_TTL_MS);
    }
  }

  /** Chế độ `all`: thêm market mới niêm yết vào tập, subscribe và đọc ngay trạng thái nguồn giá của chúng. */
  #addListed(listed: readonly string[], at: number): void {
    const added = listed.filter((m) => !this.#markets.has(m));
    if (added.length === 0) return;
    for (const m of added) {
      this.#markets.add(m);
      this.#addedAt.set(m, at);
    }
    this.#d.info({ count: added.length, markets: added }, "ondo markets added");
    this.#subscribe(added);
    // Lần đọc feed đầu tiên có thể chạy trước khi biết market nào; không chờ tới nhịp kế tiếp (1 phút).
    if (this.#ws !== null) void this.refreshFeed();
  }

  async refreshFeed(): Promise<void> {
    let contracts: OndoContract[] | null = null;
    try {
      contracts = (await this.#d.rest.getContracts()).contracts;
    } catch (error) {
      this.#d.warn({ err: errorText(error) }, "ondo contracts read failed");
    }
    const byMarket = new Map((contracts ?? []).map((c) => [c.market, c]));
    for (const market of this.#markets) {
      const state = contracts === null ? "unknown" : feedStateOf(byMarket.get(market));
      this.#putRaw(marketDataKey(MarketDataKind.feed, market, Venue.ondo), state, ONDO_FEED_TTL_MS);
    }
  }

  #candlesOf(market: string): MinuteCandles {
    let c = this.#candles.get(market);
    if (c === undefined) {
      c = new MinuteCandles();
      this.#candles.set(market, c);
    }
    return c;
  }

  #putCandles(market: string, at: number): void {
    const candles = this.#candlesOf(market).closed();
    if (candles.length === 0) return;
    const value: MdCandlesValue = { s: market, candles: [...candles], at };
    this.#put(MarketDataKind.candles, market, value, ONDO_CANDLES_TTL_MS);
  }

  #seen(market: string, at: number): void {
    this.#lastSeen.set(market, at);
    if (this.#stale.delete(market)) this.#d.info({ market }, "ondo market data resumed");
  }

  #put(kind: MarketDataKind, market: string, value: unknown, ttlMs: number): void {
    this.#putRaw(marketDataKey(kind, market, Venue.ondo), JSON.stringify(value), ttlMs);
  }

  #putRaw(key: string, value: string, ttlMs: number): void {
    void this.#d.store.set(key, value, "PX", ttlMs).catch((error: unknown) => {
      // Redis lỗi thì mọi lần ghi đều lỗi: báo tối đa mỗi phút một dòng.
      const now = this.#d.now();
      if (now - this.#lastWriteWarnAt < 60_000) return;
      this.#lastWriteWarnAt = now;
      this.#d.warn({ err: errorText(error), key }, "ondo market data write failed");
    });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
