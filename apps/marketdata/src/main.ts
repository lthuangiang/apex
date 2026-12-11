import {
  candles1m,
  copiedLeaders,
  createDb,
  createSodexCallSink,
  followedLeaders,
  fundingRates,
  latestResearchWallets,
  latestTypicalHold,
  liveCopyBots,
} from "@drift/db";
import { chargedFetch, HlUserFillsStream, HyperliquidClient } from "@drift/hyperliquid";
import { OndoRestClient, OndoWsClient } from "@drift/ondo";
import { Lease, runAsLeader } from "@drift/runtime";
import {
  AppError,
  coinIndex,
  ErrorCode,
  SR_BOOK_REQUEST_SUBJECT,
  type CoinIndex,
  type LeaderFillMessage,
  type LeaderPositionMessage,
} from "@drift/shared";
import {
  createSodexCallRecorder,
  type Engine,
  loadSodexConfig,
  MarketStream,
  RedisRateLimitStore,
  SodexRestClient,
  type WsCandle,
  WsUserStream,
} from "@drift/sodex";
import { connect, type Subscription } from "@nats-io/transport-node";
import { sql } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { z } from "zod";

import { BinanceFair, binanceSymbolOf } from "./binance-fair";
import { BinanceBookStream, binancePerpSymbols } from "./binance-stream";
import { CopyAllocator } from "./copy-allocator";
import { HlLeaderTracker } from "./hl-leaders";
import { getCursor, markPolled, saveLeaderEvents, setCursor } from "./leader-store";
import { LeaderWatcher } from "./leaders";
import { LiquidationScanner } from "./liquidations";
import { MmCostCollector } from "./mm-cost";
import {
  farmBotMarkets,
  hedgeBotMarkets,
  liveBookPlan,
  mmBotMarkets,
  purgeMmCost,
  saveFlush,
  seedCurrentHour,
  topVolumeMarkets,
} from "./mm-cost-store";
import { MmRawRecorder } from "./mm-raw";
import { loadOndoMarketdataConfig, ondoIngestEnabled } from "./ondo-config";
import { OndoIngest } from "./ondo-ingest";
import { SodexBookRelay } from "./sodex-book";
import { srBookResponder } from "./sr-book";
import { backfillSymbols, startLeaderFeedsThenBackfill, type CancelFlag } from "./startup";
import { CandleTracker, FundingTracker, marketSubject } from "./trackers";

// marketdata: nơi duy nhất mở WS thị trường SoDEX (ARCHITECTURE.md mục 3.3.7). Một bản active nhờ
// leader lease; các bản khác chờ. Ghi `candles_1m`, `funding_rates`, publish `md.<market>.*`.

const env = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    NATS_URL: z.string().min(1),
    LOG_LEVEL: z.string().default("info"),
    SODEX_EGRESS_KEY: z.string().default("default"),
    /** Số phút backfill bằng REST khi lên leader hoặc kết nối lại. */
    MARKETDATA_BACKFILL_MINUTES: z.coerce.number().int().positive().default(360),
    /** `hyperliquid`: quét bản đồ thanh lý từ dữ liệu công khai (DEC-92). */
    LIQUIDATION_PROVIDER: z.enum(["none", "hyperliquid"]).default("none"),
    /** Chu kỳ đọc lại danh sách và vị thế ví leader của Copy Trade (DEC-161). */
    LEADER_SYNC_MS: z.coerce.number().int().positive().default(30_000),
    /** Số WS ví leader tối đa (SoDEX: 10 user mỗi IP trên WS). */
    LEADER_MAX_STREAMS: z.coerce.number().int().nonnegative().default(8),
    /**
     * Thư mục lưu thô bookTicker + trade theo giờ, giữ 48 giờ (DEC-228); trống = không lưu.
     */
    MM_RAW_DIR: z.string().default(""),
    /** Cảnh báo "big move" (DEC-163 mục 11): notional tối thiểu USD; trống = tắt (OPEN_QUESTIONS 21a). */
    COPY_BIG_MOVE_MIN_USD: z
      .string()
      .regex(/^\d+(\.\d+)?$/)
      .optional()
      .or(z.literal("").transform(() => undefined)),
  })
  .parse(process.env);
const log = pino({ level: env.LOG_LEVEL, base: { service: "marketdata" } });
// Ondo Perps (DEC-421, #676): dữ liệu public, sau công tắc `ONDO_ENABLED` (mặc định tắt). Sai cấu hình thì dừng ngay.
const ondo = loadOndoMarketdataConfig(process.env);
// SoDEX Debugger (DEC-309): ghi mọi lời gọi SoDEX (hàng đợi trong bộ nhớ, pool DB riêng, không chặn).
const sodexCalls = createSodexCallRecorder({
  service: "marketdata",
  env: process.env,
  log,
  sink: () => createSodexCallSink(env.DATABASE_URL),
});
const recorder = sodexCalls === undefined ? {} : { recorder: sodexCalls };
const sodex = loadSodexConfig(process.env);
const { db, pool } = createDb(env.DATABASE_URL);
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
const rest = new SodexRestClient({
  ...recorder,
  config: sodex,
  rateLimit: new RedisRateLimitStore(redis),
  egressKey: env.SODEX_EGRESS_KEY,
  priority: "background",
});
const nc = await connect({ servers: env.NATS_URL });
let scanner: LiquidationScanner | null = null;
let leaderTimer: ReturnType<typeof setInterval> | null = null;

// Copy Trading (DEC-163 mục 5, 9): hạn mức cho tín hiệu mở / tăng (minHold, ≤ 50% độ sâu sổ SoDEX). Sổ lệnh đọc ở mức
// tương tác (không phải job nền) vì nằm trên đường đi của tín hiệu.
const bookRest = new SodexRestClient({
  ...recorder,
  config: sodex,
  rateLimit: new RedisRateLimitStore(redis),
  egressKey: env.SODEX_EGRESS_KEY,
});
const allocator = new CopyAllocator({
  bots: () => liveCopyBots(db),
  holds: (addresses) => latestTypicalHold(db, "hyperliquid", addresses),
  orderbook: async (market) => {
    const b = await bookRest.getOrderbook("perps", market, 20);
    return { bids: b.bids, asks: b.asks };
  },
  warn: (detail, message) => {
    log.warn(detail, message);
  },
});
/** Publish tín hiệu leader theo thứ tự cho từng ví (fill cần đọc sổ lệnh trước khi đi). */
const leaderChains = new Map<string, Promise<void>>();
function publishLeader(subject: string, payload: LeaderFillMessage | LeaderPositionMessage) {
  const key = `${payload.source}:${payload.address}`;
  const prev = leaderChains.get(key) ?? Promise.resolve();
  const next = prev
    .then(async () => {
      const out = "market" in payload ? await allocator.enrich(payload) : payload;
      nc.publish(subject, JSON.stringify(out));
    })
    .catch((error: unknown) => {
      log.warn({ err: error, subject }, "leader publish failed");
    });
  leaderChains.set(key, next);
  void next.then(() => {
    if (leaderChains.get(key) === next) leaderChains.delete(key);
  });
}

// Copy Trade (DEC-161): ví leader (nguồn SoDEX) của các bot copy đang chạy, kể cả bot paper.
const leaders = new LeaderWatcher({
  activeLeaders: () => copiedLeaders(db, "sodex"),
  readPositions: async (address) => {
    const state = await rest.getPerpsAccountState(address as `0x${string}`);
    return Object.fromEntries(state.P.map((p) => [p.s, p.sz]));
  },
  openStream: (address, handlers) => {
    const stream = new WsUserStream({
      baseUrl: sodex.wsUrl,
      engine: "perps",
      user: address as `0x${string}`,
      ...recorder,
      callbacks: {
        onOrderUpdate: () => undefined,
        onTrade: (trades) => {
          handlers.onTrades(
            trades.map((t) => ({
              market: t.s,
              side: t.S === "BUY" ? "buy" : "sell",
              price: t.p,
              quantity: t.q,
              at: t.T,
            })),
          );
        },
        onReconnect: () => {
          handlers.onReconnect();
        },
        onError: (error) => {
          log.warn({ err: error, address }, "leader stream error");
        },
      },
    });
    stream.connect();
    return stream;
  },
  publish: publishLeader,
  now: Date.now,
  warn: (detail, message) => {
    log.warn(detail, message);
  },
  maxStreams: env.LEADER_MAX_STREAMS,
});

// Copy Trading v1 (DEC-163): ví leader Hyperliquid, chỉ đọc. Bucket weight chung theo IP với scheduler (T2).
const hl = new HyperliquidClient({
  limiter: new RedisRateLimitStore(redis),
  bucketKey: `hl:ip:${env.SODEX_EGRESS_KEY}`,
});
let hlIndex: CoinIndex = coinIndex([]);
const hlStream = new HlUserFillsStream({
  callbacks: {
    onFills: (user, fills) => {
      hlLeaders.onWsFills(user, fills);
    },
    onReconnect: () => {
      for (const a of hlLeaders.streaming)
        void hlLeaders.refreshPositions(a).catch((error: unknown) => {
          log.warn({ err: error, address: a }, "hyperliquid leader read after reconnect failed");
        });
    },
    onError: (error) => {
      log.warn({ err: error }, "hyperliquid leader stream error");
    },
  },
});
const hlLeaders = new HlLeaderTracker({
  copied: () => copiedLeaders(db, "hyperliquid"),
  followed: () => followedLeaders(db, "hyperliquid"),
  research: () => latestResearchWallets(db),
  stream: hlStream,
  hl,
  index: () => hlIndex,
  publish: publishLeader,
  getCursor: (a) => getCursor(db, "hyperliquid", a),
  setCursor: (a, ms) => setCursor(db, "hyperliquid", a, ms),
  markPolled: (a, ms) => markPolled(db, "hyperliquid", a, ms),
  onEvents: (a, events, seenAt) =>
    saveLeaderEvents(db, "hyperliquid", a, events, seenAt, {
      minUsd: env.COPY_BIG_MOVE_MIN_USD ?? null,
    }),
  now: Date.now,
  warn: (detail, message) => {
    log.warn(detail, message);
  },
});
let hlTimers: ReturnType<typeof setInterval>[] = [];

async function saveCandles(
  candles: readonly {
    market: string;
    t: number;
    o: string;
    h: string;
    l: string;
    c: string;
    v: string;
  }[],
) {
  if (candles.length === 0) return;
  await db
    .insert(candles1m)
    .values(
      candles.map((k) => ({
        market: k.market,
        ts: new Date(k.t),
        open: k.o,
        high: k.h,
        low: k.l,
        close: k.c,
        volume: k.v,
      })),
    )
    .onConflictDoUpdate({
      target: [candles1m.market, candles1m.ts],
      set: {
        open: sql`excluded.open`,
        high: sql`excluded.high`,
        low: sql`excluded.low`,
        close: sql`excluded.close`,
        volume: sql`excluded.volume`,
      },
    });
}

/** Đọc lại khi hết hạn mức của chính DRIFT: chờ đúng retryAfterMs (đọc được retry, C10). */
async function withRateLimitWait<T>(read: () => Promise<T>, attempts = 10): Promise<T> {
  for (let i = 0; ; i += 1) {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== ErrorCode.rateLimited || i >= attempts)
        throw error;
      await new Promise((r) => setTimeout(r, Number(error.details.retryAfterMs ?? 1000)));
    }
  }
}

/** Đọc lại nến 1 phút REST của mọi symbol một engine; dừng giữa hai symbol khi `flag` bị huỷ (#531). */
function backfill(engine: Engine, symbols: readonly string[], flag: CancelFlag) {
  const now = Date.now();
  const openMinute = now - (now % 60_000);
  return backfillSymbols(
    symbols,
    flag,
    async (symbol) => {
      const rows = await withRateLimitWait(() =>
        rest.getKlines(engine, symbol, {
          interval: "1m",
          limit: Math.min(env.MARKETDATA_BACKFILL_MINUTES, 1000),
        }),
      );
      await saveCandles(
        rows.filter((k) => k.t < openMinute).map((k) => ({ ...k, market: symbol })),
      );
    },
    (symbol, error) => {
      log.warn({ err: error, symbol }, "backfill failed");
    },
  );
}

function onCandles(closed: WsCandle[]) {
  if (closed.length === 0) return;
  void saveCandles(closed.map((k) => ({ ...k, market: k.s }))).catch((error: unknown) => {
    log.error({ err: error }, "save candles failed");
  });
  for (const k of closed) nc.publish(marketSubject(k.s, "kline.1m"), JSON.stringify(k));
}

let streams: MarketStream[] = [];
/** #507: subscription `sr.book.request` của lần làm leader hiện tại. */
let srBookSub: Subscription | null = null;
/** #531: huỷ backfill nền của lần làm leader hiện tại. */
let cancelBackfill: (() => void) | null = null;
let mmTimers: ReturnType<typeof setInterval>[] = [];
/** Bộ lưu thô của lần làm leader hiện tại; ghi nốt phần đệm khi dừng. */
let mmRawNow: MmRawRecorder | null = null;
let binanceNow: BinanceBookStream | null = null;

async function start() {
  const [spot, perps] = await Promise.all([rest.getSpotSymbols(), rest.getPerpsSymbols()]);
  const spotSymbols = spot.filter((s) => s.status === "TRADING").map((s) => s.name);
  const perpsSymbols = perps.filter((s) => s.status === "TRADING").map((s) => s.name);
  const funding = new FundingTracker();
  // Chi phí làm market (DEC-227): book ticker + giao dịch công khai trên CHÍNH kết nối perps.
  const mmCost = new MmCostCollector();
  const mmRaw = env.MM_RAW_DIR === "" ? null : new MmRawRecorder(env.MM_RAW_DIR);
  mmRawNow = mmRaw;
  // Giá Binance quy đổi cho Smart quoting của Market Making; Binance không đọc được thì chạy tiếp không có giá này.
  const fair = new BinanceFair((msg) => {
    nc.publish(marketSubject(msg.s, "fair"), JSON.stringify(msg));
  });
  // Giá tốt nhất SoDEX thời gian thực cho bot Market Making (DEC-248) và Volume Farm (DEC-298).
  const bookRelay = new SodexBookRelay((msg) => {
    nc.publish(marketSubject(msg.s, "book"), JSON.stringify(msg));
  });
  const binanceSymbols = await binancePerpSymbols().catch((error: unknown) => {
    log.warn({ err: error }, "binance symbols unavailable; no Binance pricing");
    return new Set<string>();
  });
  const marketOfBinance = new Map<string, string>();
  const binanceStream = new BinanceBookStream(
    (symbol, bid, ask, T) => {
      const m = marketOfBinance.get(symbol);
      if (m !== undefined) fair.onBinance(m, bid, ask, T, Date.now());
    },
    (error) => {
      log.warn({ err: error }, "binance stream error");
    },
  );
  binanceNow = binanceStream;
  mmCost.setTickSizes(
    Object.fromEntries(
      perps.filter((s) => s.status === "TRADING").map((s) => [s.name, s.tickSize]),
    ),
  );
  const make = (engine: Engine, symbols: string[]) => {
    const tracker = new CandleTracker();
    return new MarketStream({
      baseUrl: sodex.wsUrl,
      engine,
      symbols,
      markPrices: engine === "perps",
      callbacks: {
        onCandle: (k) => {
          // Giá gần nhất cho engine (khoảng 2 s một lần) và nến đã đóng cho candles_1m.
          nc.publish(marketSubject(k.s, "price"), JSON.stringify({ s: k.s, c: k.c, T: k.T }));
          // Giá gần nhất cho api (kiểm tra "Giá được cập nhật trong vòng ≤ 5 s", SCREENS.md mục 8.2).
          void redis
            .set(`md:last:${k.s}`, JSON.stringify({ price: k.c, at: k.T }), "PX", 60_000)
            .catch(() => undefined);
          onCandles(tracker.push(k));
        },
        onMarkPrices: (marks) => {
          for (const m of marks) nc.publish(marketSubject(m.s, "mark"), JSON.stringify(m));
          const settled = funding.push(marks);
          if (settled.length > 0) {
            // Engine nhận kỳ funding đã chốt (tỷ lệ thô) để chiến lược Funding Arb quyết định.
            for (const f of settled)
              nc.publish(
                marketSubject(f.market, "funding"),
                JSON.stringify({ s: f.market, rate: f.rate, T: f.fundingTime }),
              );
            void db
              .insert(fundingRates)
              .values(
                settled.map((f) => ({
                  market: f.market,
                  fundingTime: new Date(f.fundingTime),
                  rate: f.rate,
                })),
              )
              .onConflictDoNothing()
              .catch((error: unknown) => {
                log.error({ err: error }, "save funding failed");
              });
          }
        },
        ...(engine === "perps"
          ? {
              onBookTickers: (
                tickers: { s: string; b: string; B: string; a: string; A: string; E: number }[],
              ) => {
                const at = Date.now();
                for (const t of tickers) {
                  mmCost.onBook(t.s, t.b, t.a, at);
                  mmRaw?.book(t, at);
                  fair.onSodex(t.s, t.b, t.a, at);
                  bookRelay.onSodex(t.s, t.b, t.a, t.E, at);
                }
              },
              onTrades: (
                trades: {
                  s: string;
                  T: number;
                  t?: number | string | undefined;
                  S: "BUY" | "SELL";
                  p: string;
                  q: string;
                }[],
              ) => {
                const at = Date.now();
                for (const t of trades) {
                  mmCost.onTrade(t.s, t.T, t.S, t.p, t.q);
                  mmRaw?.trade(t, at);
                }
              },
            }
          : {}),
        onReconnect: () => void backfill(engine, symbols, { cancelled: false }),
        onError: (error) => {
          log.warn({ err: error.message, engine }, "market stream error");
        },
      },
    });
  };
  // #507: sổ REST một lần cho lane research (NATS request, queue group: một instance trả lời mỗi request). Client nền
  // (`priority: "background"`, #511 PM chốt): nhường hạn mức cho đường lệnh.
  const srBook = srBookResponder({
    orderbook: (market) => rest.getOrderbook("perps", market, 5),
    tradable: (market) => perpsSymbols.includes(market),
    now: Date.now,
  });
  const sub = nc.subscribe(SR_BOOK_REQUEST_SUBJECT, { queue: "marketdata" });
  srBookSub = sub;
  void (async () => {
    for await (const m of sub) {
      void srBook(m.string()).then((reply) => {
        m.respond(JSON.stringify(reply));
      });
    }
  })().catch((error: unknown) => {
    // #531: không để lỗi của subscription thành unhandled rejection (làm sập cả marketdata).
    log.warn({ err: error }, "sr book subscription failed");
  });
  const perpsStream = make("perps", perpsSymbols);
  streams = [make("spot", spotSymbols), perpsStream];
  for (const s of streams) s.connect();
  // #531: theo dõi ví leader (Copy Trading SoDEX + Hyperliquid) bật ngay sau khi stream mở; backfill nến chạy nền.
  // Trước đây các dòng này nằm sau `await backfill(…)`, và backfill có lần chạy hơn 10 giờ.
  cancelBackfill = startLeaderFeedsThenBackfill({
    startLeaderFeeds: () => {
      startLeaderFeeds(perpsSymbols);
    },
    backfill: async (flag) => {
      const [s, p] = await Promise.all([
        backfill("spot", spotSymbols, flag),
        backfill("perps", perpsSymbols, flag),
      ]);
      return {
        symbols: s.symbols + p.symbols,
        failed: s.failed + p.failed,
        cancelled: s.cancelled || p.cancelled,
      };
    },
    now: Date.now,
    info: (detail, message) => {
      log.info(detail, message);
    },
    warn: (detail, message) => {
      log.warn(detail, message);
    },
  });
  await seedCurrentHour(db, mmCost, Date.now()).catch((error: unknown) => {
    log.warn({ err: error }, "mm cost seed failed");
  });
  // Top market theo volume của vòng mmWatch gần nhất (vòng 30 s dùng lại, không đọc candles_1m mỗi 30 s).
  let lastTop: string[] = [];
  let loggedDropped = "";
  /**
   * Market nghe WS và market gửi giá tốt nhất: top ∪ MM (DEC-227) trước, rồi tối đa `VF_EXTRA_LIVE_MARKETS` market
   * Volume Farm (DEC-298). Market Volume Farm bị bỏ thì ghi log một lần mỗi khi danh sách đổi.
   */
  const livePlan = async () => {
    const [mmAll, farmAll, hedgeAll] = await Promise.all([
      mmBotMarkets(db),
      farmBotMarkets(db),
      hedgeBotMarkets(db),
    ]);
    const perps = (xs: readonly string[]) => xs.filter((m) => perpsSymbols.includes(m));
    const mm = perps(mmAll);
    // Hedge (DEC-445) dùng chung phần thêm có giới hạn với Volume Farm.
    const plan = liveBookPlan(perps(lastTop), mm, perps([...farmAll, ...hedgeAll]));
    const key = plan.dropped.join(",");
    if (key !== loggedDropped) {
      loggedDropped = key;
      if (plan.dropped.length > 0)
        log.warn(
          { dropped: plan.dropped },
          "volume farm / hedge markets over the live book cap use the REST book",
        );
    }
    return { mm, plan };
  };
  const mmWatch = async () => {
    lastTop = await topVolumeMarkets(db, perpsSymbols, Date.now());
    const { mm, plan } = await livePlan();
    perpsStream.watchMicro(plan.watched);
    bookRelay.setMarkets(plan.relay);
    mmCost.setMidMarkets(mm);
  };
  // Giá Binance cho các market có bot Market Making: đọc lại mỗi 30 s để bot mới có giá sớm.
  const fairWatch = async () => {
    // Giá tốt nhất SoDEX cho bot Market Making và Volume Farm (DEC-248, DEC-298).
    const { mm, plan } = await livePlan();
    bookRelay.setMarkets(plan.relay);
    // Market có bot mới phải có trên kết nối bookTicker ngay, không chờ vòng 5 phút của mmWatch.
    const missing = plan.relay.filter((m) => !perpsStream.microSymbols.has(m));
    if (missing.length > 0) perpsStream.watchMicro([...perpsStream.microSymbols, ...missing]);
    const pairs = mm.flatMap((m) => {
      const b = binanceSymbolOf(m, binanceSymbols);
      return b === null ? [] : [[b, m] as const];
    });
    marketOfBinance.clear();
    for (const [b, m] of pairs) marketOfBinance.set(b, m);
    fair.setMarkets(pairs.map(([, m]) => m));
    binanceStream.setSymbols(pairs.map(([b]) => b));
  };
  const mmEvery = (ms: number, run: () => Promise<void> | void, what: string) => {
    const go = () => {
      void Promise.resolve()
        .then(run)
        .catch((error: unknown) => {
          log.warn({ err: error }, what);
        });
    };
    go();
    mmTimers.push(setInterval(go, ms));
  };
  mmEvery(5 * 60_000, mmWatch, "mm cost watch list failed");
  mmEvery(30_000, fairWatch, "binance price watch list failed");
  mmTimers.push(
    setInterval(() => {
      mmCost.tick(Date.now());
    }, 1_000),
  );
  mmEvery(60_000, () => saveFlush(db, mmCost.flush(Date.now())), "mm cost save failed");
  mmEvery(3_600_000, () => purgeMmCost(db, Date.now()), "mm cost purge failed");
  if (mmRaw !== null) {
    mmEvery(
      5_000,
      async () => {
        await mmRaw.flush();
      },
      "mm raw write failed",
    );
    mmEvery(
      3_600_000,
      async () => {
        await mmRaw.purge(Date.now());
      },
      "mm raw purge failed",
    );
  }
  log.info({ spot: spotSymbols.length, perps: perpsSymbols.length }, "marketdata leading");
  if (env.LIQUIDATION_PROVIDER === "hyperliquid") {
    // Chỉ leader quét: hạn mức Hyperliquid tính theo IP, chạy hai bản là gấp đôi weight.
    scanner = new LiquidationScanner({
      store: redis,
      // Cùng bucket weight Hyperliquid với Copy Trading (DEC-163 mục 10).
      fetch: chargedFetch(new RedisRateLimitStore(redis), `hl:ip:${env.SODEX_EGRESS_KEY}`),
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      warn: (detail, message) => {
        log.warn(detail, message);
      },
    });
    void scanner.run();
  }
}

/**
 * Theo dõi ví leader (#531, dời khỏi cuối `start()`): Copy Trading SoDEX (`leaders.sync` + copy allocator) và Hyperliquid
 * (sync T0, poll Following / ví nghiên cứu 2 phút, flush sự kiện 10 s). Không phụ thuộc backfill nến.
 */
function startLeaderFeeds(perpsSymbols: readonly string[]) {
  const syncLeaders = () => {
    void allocator.refresh().catch((error: unknown) => {
      log.warn({ err: error }, "copy allocator refresh failed");
    });
    void leaders.sync().catch((error: unknown) => {
      log.warn({ err: error }, "leader sync failed");
    });
  };
  syncLeaders();
  leaderTimer = setInterval(syncLeaders, env.LEADER_SYNC_MS);

  hlIndex = coinIndex(perpsSymbols);
  const every = (ms: number, run: () => Promise<void>, what: string) => {
    const go = () => {
      void run().catch((error: unknown) => {
        log.warn({ err: error }, what);
      });
    };
    go();
    hlTimers.push(setInterval(go, ms));
  };
  every(env.LEADER_SYNC_MS, () => hlLeaders.sync(), "hyperliquid leader sync failed");
  every(120_000, () => hlLeaders.poll(), "hyperliquid follow poll failed");
  every(10_000, () => hlLeaders.flush(), "hyperliquid leader flush failed");
  log.info({}, "leader feeds started");
}

function stop() {
  // #531: backfill nền của lần làm leader này dừng ở symbol kế tiếp.
  cancelBackfill?.();
  cancelBackfill = null;
  for (const s of streams) s.close();
  srBookSub?.unsubscribe();
  srBookSub = null;
  for (const t of mmTimers) clearInterval(t);
  mmTimers = [];
  // Ghi nốt phần đệm (không chờ: stop chạy đồng bộ khi mất leader).
  void mmRawNow?.flush().catch((error: unknown) => {
    log.warn({ err: error }, "mm raw write failed");
  });
  mmRawNow = null;
  binanceNow?.close();
  binanceNow = null;
  streams = [];
  scanner?.stop();
  scanner = null;
  if (leaderTimer !== null) clearInterval(leaderTimer);
  leaderTimer = null;
  leaders.stop();
  for (const t of hlTimers) clearInterval(t);
  hlTimers = [];
  hlStream.setUsers([]);
}

// Khởi động thất bại (SoDEX lỗi đúng lúc nhận leader) thì thử lại khi vẫn còn là leader. Trước đây chỉ ghi log rồi
// dừng: bản này giữ lease mà không phát giá, bản kia không được lên thay, giá đứng vô hạn (local 2026-11-09).
const START_RETRY_MAX_MS = 60_000;
let leading = false;
let startRetry: ReturnType<typeof setTimeout> | null = null;
function launch(attempt = 0) {
  void start().catch((error: unknown) => {
    stop();
    if (!leading) return;
    const delay = Math.min(START_RETRY_MAX_MS, 5_000 * 2 ** attempt);
    log.error({ err: error, retryInMs: delay }, "marketdata start failed; retrying");
    startRetry = setTimeout(() => {
      startRetry = null;
      if (leading) launch(attempt + 1);
    }, delay);
  });
}

// Ondo chạy riêng với phần SoDEX: SoDEX khởi động lỗi (và thử lại) không làm dừng dữ liệu Ondo, và ngược lại.
let ondoIngest: OndoIngest | null = null;
function startOndo() {
  if (!ondoIngestEnabled(ondo) || ondoIngest !== null) return;
  // Chỉ endpoint public: không signer. Bucket theo IP ra ngoài, tách khỏi bucket theo account của engine.
  const ondoRest = new OndoRestClient({
    baseUrl: ondo.ONDO_REST_URL,
    rateLimit: new RedisRateLimitStore(redis),
    bucketKey: `ondo:ip:${env.SODEX_EGRESS_KEY}`,
  });
  ondoIngest = new OndoIngest({
    markets: ondo.ONDO_MARKETS,
    rest: ondoRest,
    openWs: (callbacks) => new OndoWsClient({ url: ondo.ONDO_WS_URL, callbacks }),
    store: redis,
    now: Date.now,
    info: (detail, message) => {
      log.info(detail, message);
    },
    warn: (detail, message) => {
      log.warn(detail, message);
    },
  });
  ondoIngest.start();
}
function stopOndo() {
  ondoIngest?.stop();
  ondoIngest = null;
}

const stopLeader = runAsLeader(new Lease(redis, "lease:marketdata"), {
  onLead: () => {
    leading = true;
    startOndo();
    launch();
  },
  onLose: () => {
    leading = false;
    stopOndo();
    if (startRetry !== null) clearTimeout(startRetry);
    startRetry = null;
    log.warn("marketdata lost leadership");
    stop();
  },
  onError: (error) => {
    log.warn({ err: error }, "lease error");
  },
});

async function shutdown() {
  stopOndo();
  await stopLeader();
  await nc.drain();
  await sodexCalls?.close();
  await pool.end();
  redis.disconnect();
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
