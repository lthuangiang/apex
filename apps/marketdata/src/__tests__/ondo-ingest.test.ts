import { readFileSync } from "node:fs";

import {
  ONDO_PROD,
  OndoRestClient,
  ondoWsBookSchema,
  ondoWsTradeSchema,
  type OndoPublicSubscription,
  type OndoWsCallbacks,
} from "@drift/ondo";
import {
  mdBookValueSchema,
  mdDepthValueSchema,
  mdFeedStateSchema,
  mdCandlesValueSchema,
  mdInstrumentValueSchema,
  mdPriceValueSchema,
} from "@drift/shared";
import { MemoryRateLimitStore, type FetchLike } from "@drift/sodex";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  feedStateOf,
  ONDO_CANDLES_TTL_MS,
  ONDO_FEED_TTL_MS,
  ONDO_INSTRUMENTS_EVERY_MS,
  ONDO_INSTRUMENTS_TTL_MS,
  ONDO_PRICE_TTL_MS,
  ONDO_STALE_MS,
  ONDO_SUBSCRIBE_CHUNK,
  chunksOf,
  OndoIngest,
  type KvWriter,
} from "../ondo-ingest";

// Fixture public ghi từ Ondo ngày 2026-12-08 (`packages/ondo`), cộng ví dụ `GET /v1/perps/contracts` của rest-spec.
function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL(`../../../../packages/ondo/src/__tests__/fixtures/${name}`, import.meta.url),
      "utf8",
    ),
  );
}
const resultOf = (name: string) => (fixture(name) as { result: unknown }).result;

class MemoryKv implements KvWriter {
  readonly values = new Map<string, { value: string; ttlMs: number }>();
  fail = false;
  set(key: string, value: string, _mode: "PX", ttlMs: number): Promise<unknown> {
    if (this.fail) return Promise.reject(new Error("redis down"));
    this.values.set(key, { value, ttlMs });
    return Promise.resolve("OK");
  }
  json(key: string): unknown {
    const v = this.values.get(key);
    return v === undefined ? undefined : JSON.parse(v.value);
  }
}

type Route = (path: string) => { status?: number; json: unknown };

function restWith(route: Route) {
  const paths: string[] = [];
  const fetch: FetchLike = (input) => {
    const url = new URL(input);
    paths.push(`${url.pathname}${url.search}`);
    const r = route(url.pathname);
    return Promise.resolve(new Response(JSON.stringify(r.json), { status: r.status ?? 200 }));
  };
  let now = 0;
  const rest = new OndoRestClient({
    baseUrl: ONDO_PROD.restUrl,
    rateLimit: new MemoryRateLimitStore(() => now),
    bucketKey: "ondo:ip:test",
    fetch,
    now: () => (now += 1),
  });
  return { rest, paths };
}

const fixtureRoute: Route = (path) => {
  if (path === "/v1/markets") return { json: fixture("markets.sandbox.json") };
  if (path === "/v1/perps/mark_prices") return { json: fixture("mark-prices.sandbox.json") };
  if (path === "/v1/perps/contracts") {
    return {
      json: {
        success: true,
        result: [
          { market: "NVDA-USD.P", disabled: false, isClosed: true },
          { market: "XAU-USD.P", disabled: false, isClosed: false },
          ...(resultOf("contracts.spec.json") as unknown[]),
        ],
      },
    };
  }
  return { status: 404, json: { success: false, error_code: "not_found" } };
};

function setup(markets: string[] | "all", route: Route = fixtureRoute) {
  let now = Date.parse("2026-12-08T08:20:00Z");
  const kv = new MemoryKv();
  const { rest, paths } = restWith(route);
  let callbacks: OndoWsCallbacks | null = null;
  const subs: OndoPublicSubscription[] = [];
  const ws = { started: false, closed: false };
  const warns: { detail: Record<string, unknown>; message: string }[] = [];
  const ingest = new OndoIngest({
    markets,
    rest,
    openWs: (cb) => {
      callbacks = cb;
      return {
        start: () => {
          ws.started = true;
        },
        close: () => {
          ws.closed = true;
        },
        subscribe: (sub) => subs.push(sub),
      };
    },
    store: kv,
    now: () => now,
    info: () => undefined,
    warn: (detail, message) => warns.push({ detail, message }),
  });
  return {
    ingest,
    kv,
    paths,
    subs,
    ws,
    warns,
    cb: () => {
      if (callbacks === null) throw new Error("ws not opened");
      return callbacks;
    },
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  vi.useRealTimers();
});

describe("OndoIngest: keys and shapes", () => {
  it("subscribes only public channels for the configured markets", () => {
    vi.useFakeTimers();
    const t = setup(["NVDA-USD.P", "XAU-USD.P"]);
    t.ingest.start();
    expect(t.ws.started).toBe(true);
    expect(t.subs.map((s) => s.channel)).toEqual([
      "depthBooksPerps",
      "tradesPerps",
      "markPricesPerps",
    ]);
    expect(t.subs.every((s) => s.markets.join(",") === "NVDA-USD.P,XAU-USD.P")).toBe(true);
    t.ingest.stop();
    expect(t.ws.closed).toBe(true);
  });

  it("writes book, depth, last and mark under md:<kind>:ondo:<SYM> with the SoDEX shapes", () => {
    const t = setup(["NVDA-USD.P"]);
    t.ingest.start();
    t.ingest.stop();
    const book = ondoWsBookSchema.parse(resultOf("depth.sandbox.json"));
    t.cb().onBooks?.("depthBooksPerps", [book]);
    const trades = (resultOf("trades.sandbox.json") as unknown[]).map((x) =>
      ondoWsTradeSchema.parse(x),
    );
    t.cb().onTrades?.(trades);
    t.cb().onMarkPrices?.([{ market: "NVDA-USD.P", markPrice: "133.537334" }]);

    expect(mdBookValueSchema.parse(t.kv.json("md:book:ondo:NVDA-USD.P"))).toEqual({
      s: "NVDA-USD.P",
      b: "133.46",
      a: "133.61",
      E: Date.parse("2026-12-08T08:18:05.935Z"),
      at: t.now(),
    });
    const depth = mdDepthValueSchema.parse(t.kv.json("md:depth:ondo:NVDA-USD.P"));
    expect(depth.bids[0]).toEqual(["133.46", "530.15"]);
    expect(depth.asks).toHaveLength(3);
    // Trade mới nhất thắng dù batch không theo thứ tự thời gian.
    expect(mdPriceValueSchema.parse(t.kv.json("md:last:ondo:NVDA-USD.P"))).toEqual({
      price: "133.47",
      at: Date.parse("2026-12-08T08:01:23.505Z"),
    });
    expect(t.kv.json("md:mark:ondo:NVDA-USD.P")).toEqual({ price: "133.537334", at: t.now() });
    for (const kind of ["book", "depth", "last", "mark"]) {
      expect(t.kv.values.get(`md:${kind}:ondo:NVDA-USD.P`)?.ttlMs).toBe(ONDO_PRICE_TTL_MS);
    }
    // Không bao giờ ghi khoá SoDEX.
    expect([...t.kv.values.keys()].every((k) => k.includes(":ondo:"))).toBe(true);
  });

  it("ignores markets outside ONDO_MARKETS and skips md:book when a side is empty", () => {
    const t = setup(["NVDA-USD.P"]);
    t.ingest.start();
    t.ingest.stop();
    t.cb().onBooks?.("depthBooksPerps", [
      { market: "XAU-USD.P", bids: [["1", "1"]], asks: [["2", "1"]] },
      { market: "NVDA-USD.P", bids: [], asks: [["2", "1"]] },
    ]);
    t.cb().onMarkPrices?.([{ market: "XAU-USD.P", markPrice: "3780" }]);
    // `start()` cũng đọc thông số / feed qua REST (bất đồng bộ); ở đây chỉ xét khoá từ WS.
    const wsKeys = [...t.kv.values.keys()].filter((k) => !/^md:(instr|feed):/.test(k));
    expect(wsKeys).toEqual(["md:depth:ondo:NVDA-USD.P"]);
  });

  it("writes instruments with minSize null and warns once for an unlisted market", async () => {
    const t = setup(["NVDA-USD.P", "MSTR-USD.P"]);
    await t.ingest.refreshInstruments();
    await t.ingest.refreshInstruments();
    await flush();
    expect(mdInstrumentValueSchema.parse(t.kv.json("md:instr:ondo:NVDA-USD.P"))).toEqual({
      market: "NVDA-USD.P",
      tickSize: "0.01",
      sizeStep: "0.01",
      minSize: null,
      maxLeverage: "15",
      makerFee: "0.00015",
      takerFee: "0.00035",
      disabled: false,
      at: t.now(),
    });
    expect(t.kv.values.get("md:instr:ondo:NVDA-USD.P")?.ttlMs).toBe(ONDO_INSTRUMENTS_TTL_MS);
    expect(t.kv.values.has("md:instr:ondo:MSTR-USD.P")).toBe(false);
    expect(t.warns.filter((w) => w.message === "ondo market not listed")).toEqual([
      { detail: { market: "MSTR-USD.P" }, message: "ondo market not listed" },
    ]);
    // Chỉ endpoint public, không chữ ký.
    expect(t.paths.every((p) => p === "/v1/markets")).toBe(true);
  });

  it("re-reads mark prices over REST after a reconnect", async () => {
    const t = setup(["XAU-USD.P"]);
    await t.ingest.resync("reconnect");
    expect(t.kv.json("md:mark:ondo:XAU-USD.P")).toEqual({
      price: "3780.86814",
      at: Date.parse("2026-12-08T08:18:06.051Z"),
    });
    expect(t.kv.values.has("md:mark:ondo:NVDA-USD.P")).toBe(false);
  });
});

describe("OndoIngest: external price source flag (md:feed)", () => {
  it("maps isClosed to open / closed and anything else to unknown", () => {
    expect(feedStateOf({ market: "A-USD.P", disabled: false, isClosed: true })).toBe("closed");
    expect(feedStateOf({ market: "A-USD.P", disabled: false, isClosed: false })).toBe("open");
    expect(feedStateOf({ market: "A-USD.P", disabled: false })).toBe("unknown");
    expect(feedStateOf(undefined)).toBe("unknown");
  });

  it("writes md:feed from GET /v1/perps/contracts", async () => {
    const t = setup(["NVDA-USD.P", "XAU-USD.P", "AAPL-USD.P", "MSTR-USD.P"]);
    await t.ingest.refreshFeed();
    await flush();
    const feed = (m: string) => {
      const v = t.kv.values.get(`md:feed:ondo:${m}`);
      return v === undefined
        ? undefined
        : { state: mdFeedStateSchema.parse(v.value), ttl: v.ttlMs };
    };
    expect(feed("NVDA-USD.P")).toEqual({ state: "closed", ttl: ONDO_FEED_TTL_MS });
    expect(feed("XAU-USD.P")?.state).toBe("open");
    // Ví dụ của spec không có `isClosed`; market không có trong danh sách.
    expect(feed("AAPL-USD.P")?.state).toBe("unknown");
    expect(feed("MSTR-USD.P")?.state).toBe("unknown");
  });

  it("writes unknown when the contracts read fails", async () => {
    const t = setup(["NVDA-USD.P"], () => ({ status: 500, json: { success: false } }));
    await t.ingest.refreshFeed();
    await flush();
    expect(t.kv.values.get("md:feed:ondo:NVDA-USD.P")?.value).toBe("unknown");
    expect(t.warns.map((w) => w.message)).toContain("ondo contracts read failed");
  });
});

describe("OndoIngest: 1-minute candles (DEC-423)", () => {
  it("writes md:candles:ondo:<SYM> from trades once a minute closes", () => {
    const t = setup(["NVDA-USD.P"]);
    t.ingest.start();
    t.ingest.stop();
    const minute = Math.floor(t.now() / 60_000) * 60_000;
    const trade = (id: string, at: number, price: string, size: string) => ({
      market: "NVDA-USD.P",
      price,
      size,
      aggressor_side: "buy" as const,
      time: new Date(at).toISOString(),
      id,
    });
    t.cb().onTrades?.([
      trade("t1", minute + 1_000, "133.4", "2"),
      trade("t2", minute + 2_000, "133.6", "1"),
    ]);
    t.ingest.heartbeat();
    expect(t.kv.values.has("md:candles:ondo:NVDA-USD.P")).toBe(false);
    t.advance(60_000);
    t.ingest.heartbeat();
    const v = mdCandlesValueSchema.parse(t.kv.json("md:candles:ondo:NVDA-USD.P"));
    expect(v.candles).toEqual([
      { t: minute, o: "133.4", h: "133.6", l: "133.4", c: "133.6", v: "3" },
    ]);
    expect(t.kv.values.get("md:candles:ondo:NVDA-USD.P")?.ttlMs).toBe(ONDO_CANDLES_TTL_MS);
  });
});

describe("OndoIngest: stale detection", () => {
  it("refreshes md:last while the market is live, then flags it stale and stops", () => {
    const t = setup(["NVDA-USD.P"]);
    t.ingest.start();
    t.ingest.stop();
    const tradeAt = t.now() - 30_000;
    t.cb().onTrades?.([
      {
        market: "NVDA-USD.P",
        price: "133.47",
        size: "1",
        aggressor_side: "buy",
        time: new Date(tradeAt).toISOString(),
        id: "t1",
      },
    ]);
    t.advance(1_000);
    t.cb().onMarkPrices?.([{ market: "NVDA-USD.P", markPrice: "133.5" }]);
    const liveAt = t.now();
    t.advance(1_000);
    t.ingest.heartbeat();
    // Giá khớp vẫn là giá cũ, `at` = tin WS gần nhất của market (giống tin nến của SoDEX).
    expect(t.kv.json("md:last:ondo:NVDA-USD.P")).toEqual({ price: "133.47", at: liveAt });
    expect(t.ingest.staleMarkets()).toEqual([]);

    t.advance(ONDO_STALE_MS);
    t.kv.values.delete("md:last:ondo:NVDA-USD.P");
    t.ingest.heartbeat();
    t.ingest.heartbeat();
    expect(t.kv.values.has("md:last:ondo:NVDA-USD.P")).toBe(false);
    expect(t.ingest.staleMarkets()).toEqual(["NVDA-USD.P"]);
    expect(t.warns.filter((w) => w.message === "ondo market data stale")).toHaveLength(1);

    t.cb().onMarkPrices?.([{ market: "NVDA-USD.P", markPrice: "133.6" }]);
    expect(t.ingest.staleMarkets()).toEqual([]);
  });

  it("flags a market that never sends data only after the grace period", () => {
    const t = setup(["DRAM-USD.P"]);
    t.ingest.start();
    t.ingest.stop();
    t.advance(ONDO_STALE_MS);
    expect(t.ingest.staleMarkets()).toEqual([]);
    t.advance(1);
    t.ingest.heartbeat();
    expect(t.ingest.staleMarkets()).toEqual(["DRAM-USD.P"]);
    expect(t.warns).toEqual([
      { detail: { market: "DRAM-USD.P", ageMs: null }, message: "ondo market data stale" },
    ]);
  });

  it("does not flood the log when Redis writes fail", async () => {
    const t = setup(["NVDA-USD.P"]);
    t.kv.fail = true;
    t.ingest.onMarkPrices([{ market: "NVDA-USD.P", markPrice: "1" }]);
    t.ingest.onMarkPrices([{ market: "NVDA-USD.P", markPrice: "2" }]);
    await flush();
    expect(t.warns.filter((w) => w.message === "ondo market data write failed")).toHaveLength(1);
  });
});

// DEC-431: `ONDO_MARKETS` trống / `all` = mọi market Ondo niêm yết.
describe("OndoIngest: every listed market", () => {
  const pair = (market: string) => ({
    market,
    baseIncrement: "0.01",
    quoteIncrement: "0.01",
    marginInfo: [{ maxLeverage: "10" }],
    makerFee: "0.0002",
    takerFee: "0.0005",
  });
  const symbols = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => `M${String(from + i).padStart(3, "0")}-USD.P`);
  /** `/v1/markets` trả `listed` (đổi được giữa các lần đọc). */
  function listedRoute(listed: { markets: string[] }): Route {
    return (path) => {
      if (path === "/v1/markets")
        return {
          json: { success: true, result: { perps: { tradingPairs: listed.markets.map(pair) } } },
        };
      return fixtureRoute(path);
    };
  }

  it("cuts lists into chunks", () => {
    expect(chunksOf([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunksOf([], 25)).toEqual([]);
  });

  it("reads instruments first, then subscribes every listed market in chunks", async () => {
    vi.useFakeTimers();
    const listed = { markets: symbols(60) };
    const t = setup("all", listedRoute(listed));
    t.ingest.start();
    // Chưa biết market nào: chưa subscribe gì.
    expect(t.subs).toEqual([]);
    expect(t.ws.started).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    for (const channel of ["depthBooksPerps", "tradesPerps", "markPricesPerps"]) {
      const subs = t.subs.filter((s) => s.channel === channel);
      expect(subs.map((s) => s.markets.length)).toEqual([25, 25, 10]);
      expect(subs.flatMap((s) => s.markets)).toEqual(listed.markets);
    }
    expect(t.subs.every((s) => s.markets.length <= ONDO_SUBSCRIBE_CHUNK)).toBe(true);
    expect(t.ingest.markets()).toEqual(listed.markets);
    expect(mdInstrumentValueSchema.parse(t.kv.json("md:instr:ondo:M059-USD.P"))).toMatchObject({
      market: "M059-USD.P",
      maxLeverage: "10",
      makerFee: "0.0002",
      takerFee: "0.0005",
    });
    // Feed đọc lại ngay cho market vừa thêm (không chờ nhịp 1 phút).
    expect(t.kv.values.get("md:feed:ondo:M000-USD.P")?.value).toBe("unknown");
    // Tin WS của market đã subscribe được ghi.
    t.cb().onMarkPrices?.([{ market: "M007-USD.P", markPrice: "12.5" }]);
    expect(t.kv.json("md:mark:ondo:M007-USD.P")).toEqual({ price: "12.5", at: t.now() });
    t.ingest.stop();
  });

  it("subscribes only newly listed markets on a later instruments refresh", async () => {
    vi.useFakeTimers();
    const listed = { markets: symbols(3) };
    const t = setup("all", listedRoute(listed));
    t.ingest.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.subs).toHaveLength(3);

    listed.markets = [...symbols(3), "NEW-USD.P"];
    t.advance(ONDO_INSTRUMENTS_EVERY_MS);
    await vi.advanceTimersByTimeAsync(ONDO_INSTRUMENTS_EVERY_MS);
    const added = t.subs.slice(3);
    expect(added.map((s) => [s.channel, s.markets])).toEqual([
      ["depthBooksPerps", ["NEW-USD.P"]],
      ["tradesPerps", ["NEW-USD.P"]],
      ["markPricesPerps", ["NEW-USD.P"]],
    ]);
    expect(t.kv.values.has("md:instr:ondo:NEW-USD.P")).toBe(true);
    t.ingest.stop();
  });

  it("gives a market listed later its own grace period before calling it stale", async () => {
    vi.useFakeTimers();
    const listed = { markets: symbols(1) };
    const t = setup("all", listedRoute(listed));
    t.ingest.start();
    await vi.advanceTimersByTimeAsync(0);
    t.advance(ONDO_STALE_MS + 1);
    expect(t.ingest.staleMarkets()).toEqual(["M000-USD.P"]);

    listed.markets = [...symbols(1), "NEW-USD.P"];
    // Qua cache 60 s của `GET /v1/markets` trong OndoRestClient.
    vi.setSystemTime(Date.now() + 61_000);
    await t.ingest.refreshInstruments();
    expect(t.ingest.staleMarkets()).toEqual(["M000-USD.P"]);
    t.advance(ONDO_STALE_MS + 1);
    expect(t.ingest.staleMarkets()).toEqual(["M000-USD.P", "NEW-USD.P"]);
    t.ingest.stop();
  });

  it("keeps an explicit list restricted to those markets", async () => {
    vi.useFakeTimers();
    const t = setup(["M001-USD.P"], listedRoute({ markets: symbols(5) }));
    t.ingest.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.subs.every((s) => s.markets.join(",") === "M001-USD.P")).toBe(true);
    expect(t.subs).toHaveLength(3);
    expect(t.ingest.markets()).toEqual(["M001-USD.P"]);
    expect(t.kv.values.has("md:instr:ondo:M002-USD.P")).toBe(false);
    t.ingest.stop();
  });
});
