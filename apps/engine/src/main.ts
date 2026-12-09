import { monitorEventLoopDelay } from "node:perf_hooks";

import { apiKeys, createDb, createSodexCallSink } from "@drift/db";
import { ONDO_PROD, ONDO_SANDBOX, OndoRestClient, type OndoSigner } from "@drift/ondo";
import { loadClientTls } from "@drift/runtime";
import {
  dec,
  leaderFillMessageSchema,
  leaderPositionMessageSchema,
  mmBookMessageSchema,
  mmFairMessageSchema,
  parseDepthCapMarkets,
  sideNotional,
  type MmBookMessage,
} from "@drift/shared";
import {
  createSodexCallRecorder,
  loadSodexConfig,
  RedisRateLimitStore,
  WsUserStream,
} from "@drift/sodex";
import { connect } from "@nats-io/transport-node";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import pino from "pino";
import { z } from "zod";

import { BookCoalescer } from "./book-coalescer";
import { Engine, LOOKUP_BUDGET, type OndoEngineDeps } from "./engine";
import type { AccountRef, OndoAccountRef } from "./gateway";
import { HttpGateway, NotSentError, httpSigner, marketInfo } from "./http-gateway";
import { withLastUsed } from "./last-used";
import { ENGINE_LOG_REDACT } from "./log";
import { OndoGateway } from "./ondo-gateway";
import { redisOndoMarket } from "./ondo-market";
import { httpOndoSigner } from "./ondo-signer";
import { OndoStreams } from "./ondo-streams";
import { PaperGateway } from "./paper-gateway";
import { engineSodexClients } from "./sodex-clients";
import { redisEngineHealth } from "./team-incidents";

// engine: chạy bot cho các shard mình giữ (ARCHITECTURE.md mục 3.3). Giá từ NATS (marketdata), fill từ
// user stream SoDEX của account thuộc shard. SIGTERM: trả lease, chờ việc dở (stop_grace_period 30 s).

const env = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    NATS_URL: z.string().min(1),
    SIGNER_URL: z.url(),
    LOG_LEVEL: z.string().default("info"),
    SODEX_EGRESS_KEY: z.string().default("default"),
    ENGINE_WORKER_ID: z.string().default(`engine-${String(process.pid)}`),
    ENGINE_SHARD_LEASE_TTL_MS: z.coerce.number().int().positive().default(15_000),
    /** Chu kỳ đọc lại approval builder fee của mỗi account (mặc định 60 s). */
    ENGINE_FEE_CHECK_MS: z.coerce.number().int().positive().default(60_000),
    /**
     * Vòng tick chờ các shard tối đa chừng này; shard còn chờ SoDEX chạy tiếp ngoài vòng (DEC-308).
     */
    ENGINE_TICK_WAIT_MS: z.coerce.number().int().positive().default(2_000),
    /** Timeout mỗi lời gọi REST chỉ đọc của đối soát (tra lệnh, lịch sử khớp, vị thế). Lệnh ghi giữ timeout cũ. */
    ENGINE_SODEX_READ_TIMEOUT_MS: z.coerce.number().int().positive().default(3_000),
    /** Weight REST tối đa mỗi phút cho bước tra lệnh của worker (mặc định 600 = 50% bucket IP 1200). */
    ENGINE_LOOKUP_BUDGET: z.coerce.number().int().positive().default(LOOKUP_BUDGET.weight),
    /** Số bot cùng chạy bước `clock` trong worker (#224); giữ dưới pool DB (10 kết nối). */
    ENGINE_CLOCK_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(4),
    /**
     * Bot `news_signal` mainnet (#419, DEC-367): công tắc chung với api. Tắt (mặc định) thì engine không nạp bot
     * `news_signal` và không đọc tín hiệu.
     */
    SIGNAL_NEWS_BOTS_ENABLED: z.stringbool().default(false),
    /** Market áp giới hạn theo sổ lệnh (DEC-402 bổ sung 2026-11-28): thiếu / `default` = mặc định, trống = tắt, `*` = mọi market. */
    DEPTH_CAP_MARKETS: z.string().optional(),
    /**
     * Ondo Perps cho role team (#675, DEC-422): công tắc chung với api. Tắt (mặc định) thì engine không nạp account / bot
     * Ondo, không mở kết nối và không gửi gì tới Ondo; bot Ondo (nếu có) vẫn bị từ chối như trước.
     */
    ONDO_ENABLED: z.stringbool().default(false),
  })
  .parse(process.env);
const log = pino({
  level: env.LOG_LEVEL,
  base: { service: "engine", worker: env.ENGINE_WORKER_ID },
  redact: ENGINE_LOG_REDACT,
});
const sodex = loadSodexConfig(process.env);
// Các shard / account chạy song song dùng chung pool 10 kết nối: chờ kết nối có giới hạn, lỗi thì bước đó thử lại ở lượt
// sau thay vì treo (DEC-308).
const { db, pool } = createDb(env.DATABASE_URL, { connectionTimeoutMillis: 10_000 });
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
// SoDEX Debugger (DEC-309): mọi lời gọi SoDEX vào hàng đợi trong bộ nhớ, ghi batch mỗi giây bằng pool
// DB riêng; không bao giờ chặn đường gửi lệnh.
const sodexCalls = createSodexCallRecorder({
  service: "engine",
  env: process.env,
  log,
  sink: () => createSodexCallSink(env.DATABASE_URL),
});
const options = {
  config: sodex,
  rateLimit: new RedisRateLimitStore(redis),
  egressKey: env.SODEX_EGRESS_KEY,
  ...(sodexCalls === undefined ? {} : { recorder: sodexCalls }),
};
// Đọc của engine chừa 30% bucket IP cho lệnh ghi (DEC-310).
const { orderPath, rest, reads, urgentReads, writer, takeSkipped } = engineSodexClients({
  ...options,
  readTimeoutMs: env.ENGINE_SODEX_READ_TIMEOUT_MS,
});
const gateway = new HttpGateway(
  // Id symbol (cache 60 s) và đòn bẩy đọc ngay trước khi gửi: không bị phần dự trữ chặn.
  orderPath,
  writer,
  withLastUsed(
    httpSigner(env.SIGNER_URL, loadClientTls(process.env, "SIGNER_CLIENT")),
    async (id, at) => {
      await db.update(apiKeys).set({ lastUsedAt: at }).where(eq(apiKeys.id, id));
    },
    {
      onError: (error) => {
        log.warn({ err: error }, "api key last_used_at update failed");
      },
    },
  ),
  sodex.builderId,
  sodex.builderExempt,
  // Cùng bucket rate limit IP (cùng store + egressKey), timeout ngắn hơn cho đọc của đối soát.
  reads,
  // Tra lệnh đã gửi huỷ chưa được xác nhận: không bị phần dự trữ chặn (DEC-317).
  urgentReads,
);
// User stream cho từng account + engine mà bot thật trong shard của worker này giao dịch (account chỉ chạy Perps không mở
// stream Spot). Engine mở stream ngay khi nạp bot (trong vòng tick) và lệnh mở vị thế chỉ đi khi stream của engine đó
// đã được SoDEX nhận subscribe (DEC-303).
type StreamKind = "spot" | "perps";
const streams = new Map<string, Partial<Record<StreamKind, WsUserStream>>>();
/** Lần cuối ghi log error "subscribe rejected" theo `account:engine` (tối đa một lần mỗi 10 phút). */
const rejectLoggedAt = new Map<string, number>();
const REJECT_LOG_EVERY_MS = 600_000;
function openStream(account: AccountRef, kind: StreamKind): void {
  const id = account.id;
  const pair = streams.get(id) ?? {};
  if (pair[kind] !== undefined) return;
  const make = () =>
    new WsUserStream({
      baseUrl: sodex.wsUrl,
      engine: kind,
      user: account.address,
      accountID: account.sodexAccountId,
      ...(sodexCalls === undefined
        ? {}
        : { recorder: sodexCalls, recordContext: { accountId: account.id } }),
      callbacks: {
        onOrderUpdate: (updates) => {
          for (const u of updates) {
            // Lệnh kết thúc (FILLED / CANCELED / EXPIRED / REJECTED): ghi phần mới khớp trước, rồi báo chiến lược lệnh
            // đã xong đúng một lần, kể cả khi đã khớp một phần (P0.1). Chưa khớp gì thì cập nhật luôn, không để lệnh
            // kẹt "open" (DEC-122).
            const closed =
              u.X === "REJECTED"
                ? "rejected"
                : u.X === "CANCELED" || u.X === "EXPIRED"
                  ? "cancelled"
                  : u.X === "FILLED"
                    ? "filled"
                    : null;
            const filled = dec(u.z).gt(0);
            if (closed === null && !filled) continue;
            void (async () => {
              if (filled)
                await engine.onFill(id, u.c, u.z, dec(u.v).div(u.z).toString(), u.n ?? "0", u.E);
              if (closed !== null) await engine.onOrderClosed(id, u.c, closed, u.E, u.r ?? null);
            })().catch((error: unknown) => {
              log.warn({ err: error }, "order update handling failed");
            });
          }
        },
        onTrade: (trades) => {
          for (const tr of trades) {
            void engine
              .onTrade(id, {
                tradeId: tr.t,
                clOrdID: tr.c,
                price: tr.p,
                quantity: tr.q,
                fee: tr.f,
                builderFee: tr.bf ?? null,
                isMaker: tr.m,
                at: tr.T,
              })
              .catch((error: unknown) => {
                log.warn({ err: error }, "trade handling failed");
              });
          }
        },
        onReconnect: () => {
          log.info({ accountId: id, kind }, "user stream reconnected");
        },
        // Khoảng trống chỉ khi subscribe XONG (lần đầu: bot có thể đã có lệnh từ worker trước / lệnh đóng gửi trước khi
        // stream sẵn sàng; các lần sau: stream đã subscribe bị đứt). Subscribe bị từ chối không phải khoảng trống.
        onSubscribed: () => {
          engine.onStreamGap(id, kind);
          log.info({ accountId: id, kind }, "user stream subscribed");
        },
        onError: (error) => {
          if (error.message.includes("rejected")) {
            // Lệnh mở vị thế trên engine này chờ tới khi subscribe lại được: lỗi thật, nhưng chỉ ghi mỗi 10 phút.
            const key = `${id}:${kind}`;
            const at = Date.now();
            if (at - (rejectLoggedAt.get(key) ?? 0) >= REJECT_LOG_EVERY_MS) {
              rejectLoggedAt.set(key, at);
              log.error(
                { err: error.message, accountId: id, kind },
                "user stream subscribe rejected",
              );
            }
          } else log.warn({ err: error.message, accountId: id }, "user stream error");
          // Một tin không đọc được có thể là fill: đối soát lệnh của account như khi stream đứt (DEC-118).
          if (error.message.includes("did not match schema")) engine.onStreamGap(id, kind);
        },
      },
    });
  const stream = make();
  stream.connect();
  streams.set(id, { ...pair, [kind]: stream });
  log.info({ accountId: id, kind }, "user stream connecting");
}
/** Đóng stream (account + engine) không còn bot cần; mở cái còn thiếu (đường dự phòng, engine đã mở trong tick). */
async function syncStreams() {
  const wanted = new Map((await engine.activeStreams()).map((a) => [a.account.id, a]));
  for (const [id, pair] of streams) {
    const want = wanted.get(id);
    const kept: Partial<Record<StreamKind, WsUserStream>> = {};
    for (const kind of ["spot", "perps"] as const) {
      const stream = pair[kind];
      if (stream === undefined) continue;
      if (want?.engines.has(kind) === true) kept[kind] = stream;
      else stream.close();
    }
    if (kept.spot === undefined && kept.perps === undefined) streams.delete(id);
    else streams.set(id, kept);
  }
  for (const { account, engines } of wanted.values())
    for (const kind of engines) openStream(account, kind);
}

// Bộ đếm sức khoẻ engine cho báo team (#241): Redis theo phút, không chờ, lỗi thì bỏ qua.
const health = redisEngineHealth(redis);
// Độ trễ event loop (DEC-302): ghi kèm log `tick slow` và mỗi phút một dòng `event loop delay`.
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
const loopDelayMs = () => ({
  p99Ms: Math.round(loopDelay.percentile(99) / 1e6),
  maxMs: Math.round(loopDelay.max / 1e6),
});
setInterval(() => {
  log.info({ ...loopDelayMs(), meanMs: Math.round(loopDelay.mean / 1e6) }, "event loop delay");
  loopDelay.reset();
  // Đọc nền bị phần dự trữ cho lệnh ghi chặn trong phút vừa qua (DEC-310).
  const skipped = takeSkipped();
  if (skipped > 0) {
    log.warn({ skipped }, "engine reads skipped: reserve");
    health("reads_skipped", skipped);
  }
}, 60_000).unref();
// Bot paper (DEC-105): cổng mô phỏng riêng, không có client SoDEX hay signer.
const paper = new PaperGateway({ db, now: () => Date.now() });
// Ondo Perps (#675, DEC-422): một client REST + signer cho mỗi account Ondo (theo key). Signer nhờ service signer ký qua
// mTLS với fencing của shard đang giữ account; mất shard thì không ký (`stale_epoch`), Ondo không nhận gì. REST và WS của
// cùng account dùng chung đồng hồ server. Chỉ dựng khi `ONDO_ENABLED`.
const signerTls = loadClientTls(process.env, "SIGNER_CLIENT");
const ondoClients = new Map<string, { keyId: string; rest: OndoRestClient; signer: OndoSigner }>();
function ondoClientOf(account: OndoAccountRef) {
  const cur = ondoClients.get(account.id);
  if (cur?.keyId === account.keyId) return cur;
  const signer = httpOndoSigner(env.SIGNER_URL, signerTls, {
    ondoAccountId: account.id,
    keyId: account.keyId,
    fence: () => {
      const fence = engine.fenceOfAccount(account.id);
      if (fence === undefined) throw new NotSentError("stale_epoch");
      return fence;
    },
  });
  const rest = new OndoRestClient({
    baseUrl: account.environment === "sandbox" ? ONDO_SANDBOX.restUrl : ONDO_PROD.restUrl,
    rateLimit: options.rateLimit,
    bucketKey: `ondo:acct:${account.id}`,
    signer,
  });
  const next = { keyId: account.keyId, rest, signer };
  ondoClients.set(account.id, next);
  return next;
}
const ondoStreams: OndoStreams | undefined = env.ONDO_ENABLED
  ? new OndoStreams({
      sink: () => engine,
      wsUrlOf: (account) =>
        account.environment === "sandbox" ? ONDO_SANDBOX.wsUrl : ONDO_PROD.wsUrl,
      authOf: (account) => {
        const c = ondoClientOf(account);
        return { signer: c.signer, clock: c.rest.clock };
      },
      log,
    })
  : undefined;
const ondo: OndoEngineDeps | undefined =
  ondoStreams === undefined
    ? undefined
    : {
        gateway: new OndoGateway({
          clientFor: (account) => ondoClientOf(account).rest,
          warn: (obj, msg) => {
            log.warn(obj, msg);
          },
        }),
        streams: ondoStreams,
        // Dữ liệu thị trường Ondo marketdata ghi Redis (DEC-423): rules, giá, sổ, nến, nguồn giá ngoài.
        market: redisOndoMarket(redis),
      };
const engine: Engine = new Engine({
  db,
  redis,
  gateway,
  paper,
  workerId: env.ENGINE_WORKER_ID,
  log,
  leaseTtlMs: env.ENGINE_SHARD_LEASE_TTL_MS,
  feeCheckMs: env.ENGINE_FEE_CHECK_MS,
  tickWaitMs: env.ENGINE_TICK_WAIT_MS,
  lookupBudget: env.ENGINE_LOOKUP_BUDGET,
  clockConcurrency: env.ENGINE_CLOCK_CONCURRENCY,
  newsSignalBots: env.SIGNAL_NEWS_BOTS_ENABLED,
  ondoEnabled: env.ONDO_ENABLED,
  ...(ondo === undefined ? {} : { ondo }),
  depthCapMarkets: parseDepthCapMarkets(env.DEPTH_CAP_MARKETS),
  loopDelay: loopDelayMs,
  health,
  rules: (market) => marketInfo(rest, market),
  builderId: sodex.builderId,
  builderExempt: sodex.builderExempt,
  userStreams: {
    open: openStream,
    ready: (accountId, kind) => streams.get(accountId)?.[kind]?.subscribed === true,
  },
  // Volume Farm (DEC-80): 10 mức mỗi phía, như apex `get_orderbook_depth(symbol, 10)`.
  // Rebalancing (Spot) cũng đọc đỉnh sổ lệnh để đặt IOC theo ask / bid.
  orderbook: async (market, engine = "perps") => {
    const b = await rest.getOrderbook(engine, market, 10);
    const [bid] = b.bids;
    const [ask] = b.asks;
    if (bid === undefined || ask === undefined) return null;
    return {
      bid: bid[0],
      ask: ask[0],
      bidNotional: sideNotional(b.bids),
      askNotional: sideNotional(b.asks),
    };
  },
  // "Sell and stop" (DEC-416): sổ Spot có bid mà không có ask vẫn bán được; chỉ đọc khi `orderbook` trả null.
  bids: async (market) => {
    const b = await rest.getOrderbook("spot", market, 10);
    const [bid] = b.bids;
    if (bid === undefined) return null;
    return { bid: bid[0], bidNotional: sideNotional(b.bids) };
  },
  // Trạng thái symbol (TRADING / HALT) từ danh sách symbol Spot, client REST đã cache (MARKET_INFO_TTL_MS).
  symbolStatus: async (market) =>
    (await rest.getSpotSymbols()).find((x) => x.name === market)?.status ?? null,
});

const nc = await connect({ servers: env.NATS_URL });
const priceSub = nc.subscribe("md.*.price");
// Giá Binance quy đổi cho Smart quoting của Market Making (marketdata publish).
const fairSub = nc.subscribe("md.*.fair");
void (async () => {
  for await (const m of fairSub) {
    try {
      await engine.onMmFair(mmFairMessageSchema.parse(m.json()), Date.now());
    } catch (error) {
      log.warn({ err: error }, "mm binance price handling failed");
    }
  }
})();
// Giá tốt nhất SoDEX thời gian thực (DEC-248, marketdata publish). Đóng dấu giờ nhận ngay lúc NATS giao tin.
// Volume Farm: chỉ lưu giá mới nhất trong bộ nhớ, đọc lúc bước chiến lược (DEC-298). Market Making: mỗi
// market xử lý tin mới nhất, tin cũ hơn đang chờ bị bỏ, các market chạy song song.
const mmBooks = new BookCoalescer<MmBookMessage>(
  (msg, recvAt) => engine.onMmBook(msg, recvAt),
  (error) => {
    log.warn({ err: error }, "mm sodex book handling failed");
  },
);
nc.subscribe("md.*.book", {
  callback: (err, m) => {
    const recvAt = Date.now();
    if (err !== null) {
      log.warn({ err }, "sodex book subscription failed");
      return;
    }
    try {
      const msg = mmBookMessageSchema.parse(m.json());
      engine.onFarmBook(msg, recvAt);
      if (msg.refresh !== true) mmBooks.push(msg.s, msg, recvAt);
    } catch (error) {
      log.warn({ err: error }, "sodex book message invalid");
    }
  },
});
// Copy Trade (DEC-161): fill và vị thế của ví leader, `marketdata` publish.
const leaderSub = nc.subscribe("leader.*.*.*");
void (async () => {
  for await (const m of leaderSub) {
    try {
      const kind = m.subject.split(".")[3];
      if (kind === "fill")
        await engine.onLeaderFill(leaderFillMessageSchema.parse(m.json()), Date.now());
      else if (kind === "position")
        await engine.onLeaderPosition(leaderPositionMessageSchema.parse(m.json()), Date.now());
    } catch (error) {
      log.warn({ err: error }, "leader signal handling failed");
    }
  }
})();
// Chuông tín hiệu bot `news_signal` (#419, scheduler publish `{ id }` sau khi ghi `news_signals`): giao ngay. Mất chuông thì
// vòng tick vẫn đọc bảng.
if (env.SIGNAL_NEWS_BOTS_ENABLED)
  nc.subscribe("sr.signal.new", {
    callback: (err) => {
      if (err !== null) {
        log.warn({ err }, "news signal bell subscription failed");
        return;
      }
      engine.onNewsSignalBell().catch((error: unknown) => {
        log.warn({ err: error }, "news signal bell handling failed");
      });
    },
  });
const fundingSub = nc.subscribe("md.*.funding");
void (async () => {
  for await (const m of fundingSub) {
    try {
      const f = z.object({ s: z.string(), rate: z.string(), T: z.number() }).parse(m.json());
      await engine.onFunding(f.s, f.rate, f.T);
    } catch (error) {
      log.warn({ err: error }, "funding handling failed");
    }
  }
})();
void (async () => {
  for await (const m of priceSub) {
    try {
      const k = z.object({ s: z.string(), c: z.string(), T: z.number() }).parse(m.json());
      await engine.onPrice(k.s, k.c, k.T);
    } catch (error) {
      log.warn({ err: error }, "price handling failed");
    }
  }
})();

const state = { running: true };
const loop = (async () => {
  while (state.running) {
    try {
      await engine.tick();
      await syncStreams();
      // Stream Ondo + dead man's switch theo account có bot đang chạy (#675).
      ondoStreams?.sync(engine.activeOndoAccounts());
      // Giá / sổ / nguồn giá ngoài của bot Ondo từ Redis (DEC-423); công tắc tắt thì không làm gì.
      if (ondo !== undefined) await engine.pollOndoMarkets();
    } catch (error) {
      log.error({ err: error }, "engine tick failed");
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
})();

async function shutdown() {
  state.running = false;
  await loop;
  // Dừng engine trước (chặn mọi lệnh mới, chờ các shard đang chạy dở), rồi mới đóng user stream: fill của lệnh vừa gửi
  // vẫn tới qua stream; DB đóng sau cùng (review #216 M2).
  await engine.stop();
  // SoDEX Debugger: ghi nốt hàng đợi ngay sau khi engine dừng (DEC-309).
  await sodexCalls?.close();
  for (const pair of streams.values()) {
    pair.spot?.close();
    pair.perps?.close();
  }
  // Đóng WS Ondo: không tắt dead man's switch trước, lệnh đang mở của bot đang chạy bị Ondo huỷ sau ~10 s nếu không có
  // worker nào nhận lại account (đúng mục đích của DMS).
  ondoStreams?.close();
  await nc.drain();
  await pool.end();
  redis.disconnect();
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
log.info("engine started");
