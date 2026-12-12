import { createDb, createSodexCallSink } from "@drift/db";
import { ONDO_PROD, ONDO_SANDBOX, OndoRestClient } from "@drift/ondo";
import { loadClientTls, createBotApi } from "@drift/runtime";
import {
  MarketDataKind,
  marketDataKey,
  mdDepthValueSchema,
  mdInstrumentValueSchema,
  mdPriceValueSchema,
  parseDepthCapMarkets,
  SR_LANE_KEY,
  SR_MARKETS_KEY,
  SR_QUOTES_KEY,
  Venue,
} from "@drift/shared";
import {
  createSodexCallRecorder,
  ipBucket,
  RedisRateLimitStore,
  RewardsReadClient,
  SignedWriteClient,
  SodexRestClient,
  WealthReadClient,
  wealthUsageLine,
} from "@drift/sodex";
import { Redis } from "ioredis";
import { z } from "zod";

import { buildApp } from "./app";
import { loadApiConfig } from "./config";
import { smtpMailer } from "./lib/mailer";
import { httpRecoClient } from "./lib/reco-client";
import { httpOndoKeySigner, httpRewardsSigner, httpSignerClient } from "./lib/signer-client";
import { hyperliquidProvider } from "./modules/chart/hyperliquid";
import { anthropicLlm } from "./modules/desk/llm";
import { redisRateLimiter } from "./plugins/rate-limit";

const config = loadApiConfig(process.env);
const { db, pool } = createDb(config.DATABASE_URL);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
const rateLimit = new RedisRateLimitStore(redis);
// SoDEX Debugger (DEC-309): ghi mọi lời gọi SoDEX của api (hàng đợi trong bộ nhớ, pool DB riêng).
// Logger của fastify chỉ có sau buildApp, nên cảnh báo đi qua biến `appLog`.
const appLog: { current?: { warn(obj: Record<string, unknown>, msg: string): void } } = {};
const sodexCalls = createSodexCallRecorder({
  service: "api",
  env: process.env,
  log: { warn: (obj, msg) => appLog.current?.warn(obj, msg) },
  sink: () => createSodexCallSink(config.DATABASE_URL),
});
const sodexOptions = {
  config: config.sodex,
  rateLimit,
  egressKey: config.SODEX_EGRESS_KEY,
  ...(sodexCalls === undefined ? {} : { recorder: sodexCalls }),
};

const lastPrice = async (market: string) => {
  const raw = await redis.get(`md:last:${market}`);
  if (raw === null) return null;
  const parsed = z.object({ price: z.string(), at: z.number() }).safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : null;
};

/** #677 (DEC-423): đọc một khoá `md:<kind>:ondo:<SYM>` của marketdata; thiếu / sai dạng = null. */
async function readOndoMd<T>(kind: MarketDataKind, market: string, schema: z.ZodType<T>) {
  const raw = await redis.get(marketDataKey(kind, market, Venue.ondo));
  if (raw === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** #678: symbol có khoá `md:instr:ondo:<SYM>` (SCAN, không KEYS: không chặn Redis). */
async function scanOndoMarkets(): Promise<string[]> {
  const prefix = marketDataKey(MarketDataKind.instr, "", Venue.ondo);
  const out: string[] = [];
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 200);
    cursor = next;
    for (const k of keys) out.push(k.slice(prefix.length));
  } while (cursor !== "0");
  return out;
}

const prices = async (markets: readonly string[]) => {
  const keys = [...new Set(markets)];
  const out: Record<string, string> = {};
  if (keys.length === 0) return out;
  const raw = await redis.mget(...keys.map((m) => `md:last:${m}`));
  keys.forEach((m, i) => {
    const v = raw[i];
    if (v == null) return;
    const parsed = z.object({ price: z.string() }).safeParse(JSON.parse(v));
    if (parsed.success) out[m] = parsed.data.price;
  });
  return out;
};

// #589 / DEC-402: client chỉ đọc SoDEX Wealth, chung bucket IP (dự trữ 50% cho giao dịch) + trần riêng.
const wealthReader = new WealthReadClient({
  rateLimit,
  egressKey: config.SODEX_EGRESS_KEY,
  ipBucket: ipBucket(config.sodex.restWeightPerMinute),
  maxWeightPerMinute: config.WEALTH_READ_MAX_WEIGHT_PER_MIN,
});

const app = await buildApp({
  rateLimiter: redisRateLimiter(redis),
  rateLimits: {
    perIp: config.API_RATE_LIMIT_PER_IP,
    perUser: config.API_RATE_LIMIT_PER_USER,
    windowMs: 60_000,
  },
  lastPrice,
  prices,
  srMarkets: () => redis.get(SR_MARKETS_KEY),
  srQuotes: () => redis.get(SR_QUOTES_KEY),
  srLane: () => redis.get(SR_LANE_KEY),
  // #420: chốt chặn bot `news_signal` mainnet (mặc định tắt).
  newsSignalBotsEnabled: () => config.SIGNAL_NEWS_BOTS_ENABLED,
  // #547 / DEC-397: công tắc toàn hệ thống của SoDEX rewards (mặc định tắt tới #551).
  rewardsEnabled: () => config.REWARDS_ENABLED,
  depthCapMarkets: parseDepthCapMarkets(config.DEPTH_CAP_MARKETS),
  // #558 / DEC-398: báo box mới SoDEX rewards (mặc định tắt). Gateway chỉ đọc qua client chỉ đọc dùng chung.
  rewardsWatch: {
    enabled: () => config.REWARDS_WATCH_ENABLED,
    audAllow: () => config.REWARDS_JWT_AUD_ALLOW,
    reader: new RewardsReadClient({
      gateway: config.SODEX_REWARDS_GATEWAY,
      rateLimit,
      egressKey: config.SODEX_EGRESS_KEY,
      ipBucket: ipBucket(config.sodex.restWeightPerMinute),
      maxWeightPerMinute: config.REWARDS_WATCH_MAX_WEIGHT_PER_MIN,
    }),
    signer: httpRewardsSigner(config.SIGNER_URL, loadClientTls(process.env, "SIGNER_CLIENT")),
  },
  // #589 / DEC-402: US Market + SoDEX Wealth (mặc định bật). Wealth đọc qua client chỉ đọc, chung bucket IP.
  // #594 / DEC-404: cảnh báo SoDEX Wealth (mặc định tắt; team vẫn dùng được).
  wealthWatchEnabled: () => config.WEALTH_WATCH_ENABLED,
  // #618 / DEC-411: radar tài sản mới (mặc định tắt: nhóm thông báo chỉ với team).
  newListingsEnabled: () => config.NEW_LISTINGS_ENABLED,
  // DEC-433 (#712): chiến lược Hedge cho role team (mặc định tắt).
  hedgeEnabled: () => config.HEDGE_ENABLED,
  // DEC-447 (#758): Pool Bot cho role team (mặc định tắt; cần cả `ONDO_ENABLED`).
  poolEnabled: () => config.POOL_BOT_ENABLED && config.ONDO_ENABLED,
  // #674 / DEC-421: key Ondo Perps cho role team (mặc định tắt). Api chỉ đọc `GET /v1/account` để kiểm key (DEC-427); bucket
  // theo dòng `ondo_accounts`, dùng chung Redis rate limit.
  ondo: {
    enabled: () => config.ONDO_ENABLED,
    market: {
      instrument: (market) => readOndoMd(MarketDataKind.instr, market, mdInstrumentValueSchema),
      lastPrice: (market) => readOndoMd(MarketDataKind.last, market, mdPriceValueSchema),
      depth: (market) => readOndoMd(MarketDataKind.depth, market, mdDepthValueSchema),
      // #678: market Ondo marketdata đang ghi (`md:instr:ondo:<SYM>`), cho ô chọn market khi tạo bot.
      markets: () => scanOndoMarkets(),
    },
    signer: httpOndoKeySigner(config.SIGNER_URL, loadClientTls(process.env, "SIGNER_CLIENT")),
    reader: (environment, signer, accountRowId) =>
      new OndoRestClient({
        baseUrl: environment === "sandbox" ? ONDO_SANDBOX.restUrl : ONDO_PROD.restUrl,
        rateLimit,
        bucketKey: `ondo:acct:${accountRowId}`,
        signer,
      }),
  },
  usMarket: {
    enabled: () => config.US_MARKET_ENABLED,
    wealth: wealthReader,
  },
  reco: httpRecoClient(config.RECO_URL),
  // `none`: tab Liquidation map ẩn (IMP-05, DEC-92).
  liquidations: config.LIQUIDATION_PROVIDER === "hyperliquid" ? hyperliquidProvider(redis) : null,
  copyBigMoveMinUsd: config.COPY_BIG_MOVE_MIN_USD ?? null,
  telegram: {
    enabled: config.TELEGRAM_ENABLED,
    botUsername: config.DRIFT_TELEGRAM_BOT_USERNAME,
    webhookSecret: config.DRIFT_TELEGRAM_WEBHOOK_SECRET ?? null,
    appUrl: config.DRIFT_APP_URL,
    botApi: createBotApi({
      token: config.DRIFT_TELEGRAM_BOT_TOKEN ?? "",
      ...(config.DRIFT_TELEGRAM_API_ORIGIN === undefined
        ? {}
        : { origin: config.DRIFT_TELEGRAM_API_ORIGIN }),
    }),
  },
  oauth: {
    issuer: config.DRIFT_APP_URL,
    mcpPublicUrl: config.MCP_PUBLIC_URL,
    introspectSecret: config.MCP_INTROSPECT_SECRET ?? null,
  },
  telegramBrief: {
    enabled: config.TELEGRAM_ENABLED && config.TELEGRAM_BRIEF_ENABLED,
    useLlm: config.TELEGRAM_BRIEF_LLM,
  },
  deskLlm:
    config.DESK_AI_API_KEY === undefined
      ? null
      : anthropicLlm(config.DESK_AI_API_KEY, config.DESK_AI_BASE_URL),
  db,
  mailer: smtpMailer(config.SMTP_URL, config.MAIL_FROM),
  totpKey: Buffer.from(config.API_TOTP_ENC_KEY, "base64"),
  cookieSecure: config.API_COOKIE_SECURE,
  logLevel: config.LOG_LEVEL,
  sodex: {
    rest: new SodexRestClient(sodexOptions),
    writer: new SignedWriteClient(sodexOptions),
    signer: httpSignerClient(config.SIGNER_URL, loadClientTls(process.env, "SIGNER_CLIENT")),
    builderId: config.sodex.builderId,
    builderExempt: config.sodex.builderExempt,
    connectEnabled: config.SODEX_CONNECT_ENABLED,
  },
});

appLog.current = app.log;
// #608: mỗi phút một dòng weight Wealth đã dùng (khi > 0 hoặc có lần bị chặn), kèm % trần. Không địa chỉ ví.
setInterval(() => {
  const line = wealthUsageLine(wealthReader.drainUsage(), config.WEALTH_READ_MAX_WEIGHT_PER_MIN);
  if (line !== null) app.log.info(line, "wealth: weight used last minute");
}, 60_000).unref();

const shutdown = async () => {
  await app.close();
  await sodexCalls?.close();
  await pool.end();
  redis.disconnect();
};
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());

if (config.DESK_AI_BASE_URL !== undefined)
  app.log.warn(
    { deskAiBaseUrl: config.DESK_AI_BASE_URL },
    "DESK_AI_BASE_URL is set: Desk AI calls this URL instead of the Claude API (end-to-end tests only)",
  );
await app.listen({ host: "0.0.0.0", port: config.API_PORT });
