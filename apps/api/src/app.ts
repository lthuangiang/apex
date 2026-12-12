import type { Db } from "@drift/db";
import { ONDO_REDACT_PATHS } from "@drift/ondo";
import type { BotApi } from "@drift/runtime";
import { AppError, ErrorCode, parseDepthCapMarkets, type DepthCapScope } from "@drift/shared";
import { fastifyCookie as cookie } from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";

import { registerErrorHandler } from "./lib/http";
import type { Mailer } from "./lib/mailer";
import type { RecoClient } from "./lib/reco-client";
import { builderFeesOf, cachedMmFeeOf } from "./modules/account/builder-fees";
import { registerAccountRoutes } from "./modules/account/routes";
import { registerAuthRoutes } from "./modules/auth/routes";
import { registerBacktestRoutes } from "./modules/backtests/routes";
import type { OndoBotDeps } from "./modules/bots/ondo";
import { registerBotRoutes } from "./modules/bots/routes";
import {
  adaptiveDcaOn,
  aiDeskOn,
  isTeamUser,
  listBots,
  signalResearchOn,
  volumeBotsOn,
} from "./modules/bots/service";
import { registerChartRoutes } from "./modules/chart/routes";
import { createChartService, type LiquidationProvider } from "./modules/chart/service";
import { registerCopyRoutes } from "./modules/copy/routes";
import { sodexVolume24h } from "./modules/copy/volume";
import { registerDataRoutes } from "./modules/data/routes";
import type { DeskLlm } from "./modules/desk/llm";
import { sodexMarketSource } from "./modules/desk/market";
import { registerDeskRoutes } from "./modules/desk/routes";
import { startTelegramBriefs } from "./modules/desk/telegram-brief";
import { registerHedgePairRoutes } from "./modules/hedge/pairs";
import { registerHedgeViewRoutes } from "./modules/hedge/view";
import { registerMcpRoutes } from "./modules/mcp/routes";
import { registerNewsBotRoutes } from "./modules/news-signal-bots/routes";
import type { CimdDeps } from "./modules/oauth/cimd";
import { registerOauthRoutes } from "./modules/oauth/routes";
import { registerOndoMarketRoutes, type OndoMarketsDeps } from "./modules/ondo/markets";
import { registerOndoKeyRoutes } from "./modules/ondo/routes";
import type { OndoKeyDeps } from "./modules/ondo/service";
import { registerPoolRoutes } from "./modules/pool/routes";
import { registerProfileRoutes } from "./modules/profile/routes";
import { registerPublicRoutes } from "./modules/public/routes";
import { registerRecoRoutes } from "./modules/reco/routes";
import { registerRewardsWatchRoutes } from "./modules/rewards-watch/routes";
import type { RewardsWatchDeps } from "./modules/rewards-watch/service";
import { rewardsVisibleTo } from "./modules/rewards-watch/visibility";
import { registerSignalAnalysisRoutes } from "./modules/signal-analysis/routes";
import { registerSignalResearchRoutes } from "./modules/signal-research/routes";
import { registerSodexRoutes } from "./modules/sodex/routes";
import type { SodexDeps } from "./modules/sodex/service";
import { registerSodexDebuggerRoutes } from "./modules/sodex-debugger/routes";
import { registerTelegramRoutes } from "./modules/telegram/routes";
import { registerUsMarketRoutes } from "./modules/us-market/routes";
import {
  createUsMarketService,
  type UsMarketRest,
  type WealthReader,
} from "./modules/us-market/service";
import { registerWealthWatchRoutes } from "./modules/wealth-watch/routes";
import { wealthAlertsVisibleTo, type WealthWatchSwitches } from "./modules/wealth-watch/visibility";
import { registerPlainDecimals } from "./plugins/plain-decimals";
import { registerRateLimit, type RateLimiter } from "./plugins/rate-limit";
import { registerSession } from "./plugins/session";

// Danh sách redact cố định (CODING_STANDARDS C11). Có test đảm bảo không lộ.
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
  "*.privateKey",
  "*.secret",
  "*.signature",
  "*.apiKey",
  "*.seed",
  "*.mnemonic",
  "*.code",
  "*.twoFactorCode",
  // MCP (DEC-167): shared secret apps/mcp → api và token MCP của người dùng.
  'req.headers["x-mcp-introspect-secret"]',
  'req.headers["x-mcp-token"]',
  // #558 (DEC-398): JWT rewards trong body `POST /api/v1/rewards/watch`.
  "*.token",
  "*.accessToken",
];

/** Danh sách đưa vào pino: cố định + Ondo (#674: header `ONDO-SIGN`, `args.sign`, secret dán vào), bỏ trùng. */
export const API_LOG_REDACT_PATHS = [...new Set<string>([...REDACT_PATHS, ...ONDO_REDACT_PATHS])];

/** Wealth reader khi tính năng tắt: mọi lời gọi trả `not_provided` (route đã 404 trước đó). */
const notProvided = () =>
  Promise.resolve({ kind: "not_provided" as const, reason: "network" as const });

export interface AppDeps {
  /** OAuth cho MCP (DEC-215). Thiếu = issuer mặc định, introspect tắt. */
  oauth?: {
    issuer: string;
    mcpPublicUrl: string;
    introspectSecret: string | null;
    /** Test: thay DNS / transport khi tải Client ID Metadata Document. */
    cimd?: CimdDeps;
  };
  db: Db;
  mailer: Mailer;
  totpKey: Buffer;
  cookieSecure: boolean;
  logLevel: string;
  now?: () => Date;
  /** Thay stream log trong test. */
  logStream?: NodeJS.WritableStream;
  sodex: Pick<
    SodexDeps,
    "rest" | "writer" | "signer" | "builderId" | "builderExempt" | "connectEnabled"
  >;
  /** Giá gần nhất (Redis `md:last:<market>`, do marketdata ghi). */
  lastPrice: (market: string) => Promise<{ price: string; at: number } | null>;
  reco: RecoClient;
  /** Giá gần nhất của nhiều market (Redis `md:last:*`). */
  prices: (markets: readonly string[]) => Promise<Record<string, string>>;
  /** #305: Redis `sr:markets` (danh sách perps SoDEX do scheduler ghi) cho Signal research; không có → null. */
  srMarkets?: () => Promise<string | null>;
  /**
   * #308: Redis `sr:quotes` (bid / ask SoDEX do scheduler ghi) cho lãi / lỗ chưa chốt của Signal research; không có →
   * null.
   */
  srQuotes?: () => Promise<string | null>;
  /** #394: Redis `sr:lane` (chu kỳ lane tin tức do scheduler ghi) cho Signal research; không có → null. */
  srLane?: () => Promise<string | null>;
  /**
   * #420: `SIGNAL_NEWS_BOTS_ENABLED`, chốt chặn bot `news_signal` mainnet (tạo / Start / Resume). Thiếu = tắt. Hàm để test
   * đổi được giữa chừng.
   */
  newsSignalBotsEnabled?: () => boolean;
  /** #547 / DEC-397: `REWARDS_ENABLED`, công tắc toàn hệ thống của SoDEX rewards. Thiếu = tắt. */
  rewardsEnabled?: () => boolean;
  /**
   * #558 (DEC-398): báo box mới SoDEX rewards. `enabled` = `REWARDS_WATCH_ENABLED`. Không truyền = tắt: mọi route
   * `/api/v1/rewards/watch` trả 404.
   */
  rewardsWatch?: { enabled: () => boolean } & Pick<
    RewardsWatchDeps,
    "audAllow" | "reader" | "signer"
  >;
  /**
   * #589 / DEC-402: US Market + SoDEX Wealth. `enabled` = `US_MARKET_ENABLED` (mặc định bật ở config). Không truyền = tắt:
   * `/api/v1/markets/us` và `/api/v1/wealth/me` trả 404, `/features.usMarket` = false. `rest` thiếu = `sodex.rest`.
   */
  usMarket?: { enabled: () => boolean; wealth: WealthReader; rest?: UsMarketRest };
  /** #594 / DEC-404: `WEALTH_WATCH_ENABLED` (cảnh báo SoDEX Wealth). Thiếu = tắt (team vẫn dùng được khi US Market bật). */
  wealthWatchEnabled?: () => boolean;
  /** #618 / DEC-411: `NEW_LISTINGS_ENABLED` (nhóm thông báo `newListings`). Thiếu = tắt (team vẫn thấy khi US Market bật). */
  newListingsEnabled?: () => boolean;
  /** DEC-433 (#712): `HEDGE_ENABLED`, chiến lược Hedge cho role team. Thiếu = tắt. */
  hedgeEnabled?: () => boolean;
  /** DEC-447 (#758): `POOL_BOT_ENABLED` và `ONDO_ENABLED`, Pool Bot cho role team. Thiếu = tắt. */
  poolEnabled?: () => boolean;
  /**
   * #674 (DEC-421): key Ondo Perps cho role team. `enabled` = `ONDO_ENABLED`. Không truyền = tắt: mọi route
   * `/api/v1/team/venues/ondo/key` trả 404.
   */
  ondo?: { enabled: () => boolean } & Pick<OndoKeyDeps, "signer" | "reader"> & {
      /**
       * #677 (DEC-423): quy tắc market và giá Ondo do marketdata ghi Redis (`md:instr|last:ondo:<SYM>`), cho tạo / Start bot
       * Ondo. Thiếu = không tạo được bot Ondo (market coi như không có).
       */
      market?: Pick<OndoBotDeps, "instrument" | "lastPrice"> &
        Partial<Pick<OndoMarketsDeps, "markets" | "depth">>;
    };
  /**
   * #590 (DEC-402 bổ sung 2026-11-28): market áp giới hạn theo sổ lệnh lúc tạo / sửa bot (`DEPTH_CAP_MARKETS`). Thiếu =
   * danh sách mặc định. Trả về web qua `/features.depthCapMarkets`.
   */
  depthCapMarkets?: DepthCapScope;
  rateLimiter: RateLimiter;
  /** Nhà cung cấp bản đồ thanh lý (IMP-05). Không có / null: tab Liquidation map ẩn. */
  liquidations?: LiquidationProvider | null;
  /** Ghi đè giới hạn (test). */
  rateLimits?: { perIp: number; perUser: number; windowMs: number };
  /** Copy Trading: ngưỡng USD cảnh báo big move; trống = tắt (DEC-163, OPEN_QUESTIONS 21a). */
  copyBigMoveMinUsd?: string | null;
  /** Kênh Telegram (DEC-170). Không truyền = tắt: mọi route `/api/v1/telegram/*` trả 404. */
  telegram?: {
    enabled: boolean;
    botUsername: string;
    webhookSecret: string | null;
    appUrl: string;
    botApi: BotApi;
  };
  /** Desk AI (DEC-165): null = LLM tắt, trả lời bằng câu mẫu. */
  deskLlm?: DeskLlm | null;
  /** Morning brief qua Telegram (N4). Không truyền = tắt (test). */
  telegramBrief?: { enabled: boolean; useLlm: boolean; everyMs?: number };
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const now = deps.now ?? (() => new Date());
  const app = Fastify({
    logger: {
      level: deps.logLevel,
      base: { service: "api" },
      redact: { paths: API_LOG_REDACT_PATHS, censor: "[redacted]" },
      ...(deps.logStream === undefined ? {} : { stream: deps.logStream }),
    },
    genReqId: () => crypto.randomUUID(),
    trustProxy: true,
    bodyLimit: 64 * 1024,
  });
  await app.register(cookie);
  registerErrorHandler(app);
  registerPlainDecimals(app);
  app.get("/healthz", () => ({ status: "ok" }));
  registerSession(app, { db: deps.db, cookieSecure: deps.cookieSecure, now });
  registerRateLimit(app, deps.rateLimiter, deps.rateLimits);
  registerAuthRoutes(app, {
    deps: { db: deps.db, mailer: deps.mailer, totpKey: deps.totpKey, now },
    cookieSecure: deps.cookieSecure,
  });
  registerDataRoutes(app, { db: deps.db, now });
  // Tính năng của người đang đăng nhập: bot khối lượng do admin bật ở Users (DEC-80). Chưa đăng nhập → tắt.
  const depthCapMarkets = deps.depthCapMarkets ?? parseDepthCapMarkets(undefined);
  const wealthSwitches: WealthWatchSwitches = {
    usMarket: deps.usMarket?.enabled ?? (() => false),
    enabled: deps.wealthWatchEnabled ?? (() => false),
  };
  // #618: cùng quy tắc "US Market bật và (công tắc hoặc role team)" cho nhóm thông báo radar tài sản mới.
  const newListingsSwitches: WealthWatchSwitches = {
    usMarket: deps.usMarket?.enabled ?? (() => false),
    enabled: deps.newListingsEnabled ?? (() => false),
  };
  app.get("/api/v1/features", async (request) => {
    const on = request.auth === null ? false : await volumeBotsOn(deps.db, request.auth.userId);
    const desk = request.auth === null ? false : await aiDeskOn(deps.db, request.auth.userId);
    const adca = request.auth === null ? false : await adaptiveDcaOn(deps.db, request.auth.userId);
    const sr = request.auth === null ? false : await signalResearchOn(deps.db, request.auth.userId);
    // Builder fee hiệu lực của user (DEC-159); chưa đăng nhập → bảng mặc định.
    const builderFees =
      request.auth === null ? {} : await builderFeesOf(deps.db, request.auth.userId);
    // Thẻ builder fee Market Making (DEC-261): cache ~2 phút theo user; tắt bot khối lượng → null, không truy vấn.
    const mmFee =
      request.auth === null || !on
        ? null
        : await cachedMmFeeOf(deps.db, request.auth.userId, now());
    // Role team đọc một lần cho mọi cờ team-only (Ondo, Hedge); cả hai công tắc tắt thì không truy vấn role.
    const team =
      request.auth !== null &&
      (deps.ondo?.enabled() === true ||
        deps.hedgeEnabled?.() === true ||
        deps.poolEnabled?.() === true) &&
      (await isTeamUser(deps.db, request.auth.userId));
    return {
      volumeMaker: on,
      volumeFarm: on,
      aiDesk: desk,
      adaptiveDca: adca,
      signalResearch: sr,
      // DEC-397: công tắc toàn hệ thống (`REWARDS_ENABLED`), giống nhau cho mọi user; không phải cờ theo tài khoản.
      // Bổ sung #551: công tắc tắt thì role team vẫn thấy (thử bằng ví thật trên prod, như Signal Research).
      sodexRewards: await rewardsVisibleTo(
        deps.db,
        deps.rewardsEnabled,
        request.auth === null ? null : request.auth.userId,
      ),
      // #589 / DEC-402 mục 9: công tắc toàn hệ thống `US_MARKET_ENABLED`.
      usMarket: deps.usMarket?.enabled() ?? false,
      // #594 / DEC-404: công tắc "Alerts" ở My Wealth (US Market bật và `WEALTH_WATCH_ENABLED` hoặc role team).
      wealthAlerts: await wealthAlertsVisibleTo(
        deps.db,
        wealthSwitches,
        request.auth === null ? null : request.auth.userId,
      ),
      // #590: market đang áp giới hạn theo sổ lệnh (`DEPTH_CAP_MARKETS`); `["*"]` = mọi market, `[]` = tắt.
      depthCapMarkets: depthCapMarkets.all ? ["*"] : [...depthCapMarkets.markets],
      // #678 (DEC-421): thẻ Settings › Ondo Perps. Chỉ khi `ONDO_ENABLED` bật và user là team (cùng điều kiện với route
      // `/team/venues/ondo/key`); cờ tắt thì không truy vấn role.
      ondoTeam: team && deps.ondo?.enabled() === true,
      // DEC-433: thẻ Hedge (#713), cùng điều kiện với route tạo bot `hedge`.
      hedgeTeam: team && deps.hedgeEnabled?.() === true,
      // DEC-447 (#758): thẻ / form Pool Bot (P3), cùng điều kiện với route tạo bot `pool_maker`.
      poolTeam: team && deps.poolEnabled?.() === true,
      builderFees,
      mmFee,
    };
  });
  const newsBotsEnabled = deps.newsSignalBotsEnabled ?? (() => false);
  // #677 (DEC-423): bot Ondo của role team, cùng công tắc `ONDO_ENABLED` với key Ondo.
  const ondoBots: OndoBotDeps | undefined =
    deps.ondo?.market === undefined
      ? undefined
      : { enabled: deps.ondo.enabled, ...deps.ondo.market };
  registerBotRoutes(app, {
    db: deps.db,
    totpKey: deps.totpKey,
    now,
    rest: deps.sodex.rest,
    builderId: deps.sodex.builderId,
    builderExempt: deps.sodex.builderExempt,
    lastPrice: deps.lastPrice,
    prices: deps.prices,
    verifyApiKey: (id: string) => deps.sodex.signer.verifyApiKey(id),
    depthCapMarkets,
    newsBotsEnabled,
    ondo: ondoBots,
    hedgeEnabled: deps.hedgeEnabled,
    poolEnabled: deps.poolEnabled,
  });
  const chart = createChartService({
    rest: deps.sodex.rest,
    liquidations: deps.liquidations ?? null,
    now,
  });
  registerChartRoutes(app, chart);
  registerPublicRoutes(app, { db: deps.db, now });
  registerBacktestRoutes(app, { db: deps.db, now });
  registerProfileRoutes(app, {
    db: deps.db,
    totpKey: deps.totpKey,
    now,
    cookieSecure: deps.cookieSecure,
  });
  const botDeps = {
    db: deps.db,
    totpKey: deps.totpKey,
    now,
    rest: deps.sodex.rest,
    builderId: deps.sodex.builderId,
    builderExempt: deps.sodex.builderExempt,
    lastPrice: deps.lastPrice,
    prices: deps.prices,
    verifyApiKey: (id: string) => deps.sodex.signer.verifyApiKey(id),
    depthCapMarkets,
    ondo: ondoBots,
  };
  const accountDeps = {
    db: deps.db,
    totpKey: deps.totpKey,
    now,
    rest: deps.sodex.rest,
    prices: deps.prices,
    bots: botDeps,
    builderId: deps.sodex.builderId,
    builderExempt: deps.sodex.builderExempt,
    // #558: nhóm thông báo SoDEX rewards chỉ với user thấy Rewards (cùng điều kiện với /features.sodexRewards).
    rewardsVisible: (userId: string) => rewardsVisibleTo(deps.db, deps.rewardsEnabled, userId),
    // #594: nhóm thông báo SoDEX Wealth chỉ với user dùng được cảnh báo Wealth (cùng điều kiện với /features).
    wealthVisible: (userId: string) => wealthAlertsVisibleTo(deps.db, wealthSwitches, userId),
    // #618: nhóm thông báo radar tài sản mới.
    newListingsVisible: (userId: string) =>
      wealthAlertsVisibleTo(deps.db, newListingsSwitches, userId),
  };
  registerAccountRoutes(app, accountDeps);
  const recoDeps = { db: deps.db, reco: deps.reco, rest: deps.sodex.rest, now };
  registerRecoRoutes(app, recoDeps);
  registerDeskRoutes(app, {
    bots: botDeps,
    reco: recoDeps,
    llm: deps.deskLlm ?? null,
    market: sodexMarketSource({ rest: deps.sodex.rest, prices: deps.prices, now }),
  });
  const copyDeps = {
    bots: botDeps,
    bigMoveMinUsd: deps.copyBigMoveMinUsd ?? null,
    volume24h: sodexVolume24h(deps.sodex.rest, now),
  };
  registerCopyRoutes(app, copyDeps);
  registerSodexRoutes(app, { ...deps.sodex, db: deps.db, totpKey: deps.totpKey, now });
  registerSodexDebuggerRoutes(app, { db: deps.db, now, builderId: deps.sodex.builderId });
  registerSignalAnalysisRoutes(app, { db: deps.db, now });
  registerNewsBotRoutes(app, { ...botDeps, newsBotsEnabled });
  registerSignalResearchRoutes(app, {
    db: deps.db,
    now,
    srQuotes: deps.srQuotes ?? (() => Promise.resolve(null)),
    srMarkets: deps.srMarkets ?? (() => Promise.resolve(null)),
    srLane: deps.srLane ?? (() => Promise.resolve(null)),
  });
  const oauth = deps.oauth ?? {
    issuer: "https://desklabs.xyz",
    mcpPublicUrl: "https://mcp.desklabs.xyz",
    introspectSecret: null,
  };
  const mcpBase = oauth.mcpPublicUrl.replace(/\/+$/, "");
  const oauthDeps = {
    db: deps.db,
    now,
    issuer: oauth.issuer.replace(/\/+$/, ""),
    resources: [`${mcpBase}/mcp`, `${mcpBase}/team/mcp`],
    ...(oauth.cimd === undefined ? {} : { cimd: oauth.cimd }),
  };
  registerOauthRoutes(app, {
    deps: oauthDeps,
    rateLimiter: deps.rateLimiter,
    introspectSecret: oauth.introspectSecret,
  });
  registerMcpRoutes(app, {
    db: deps.db,
    now,
    appUrl: oauthDeps.issuer,
    account: accountDeps,
    copy: copyDeps,
    oauth: oauthDeps,
    introspectSecret: oauth.introspectSecret,
    resources: { user: `${mcpBase}/mcp`, team: `${mcpBase}/team/mcp` },
  });
  const um = deps.usMarket;
  registerUsMarketRoutes(app, {
    enabled: um?.enabled ?? (() => false),
    service: createUsMarketService({
      db: deps.db,
      now,
      rest: um?.rest ?? deps.sodex.rest,
      wealth: um?.wealth ?? {
        getFunds: notProvided,
        getMarkets: notProvided,
        getTradingStatus: notProvided,
        getPositions: notProvided,
        getPnl: notProvided,
        getInFlight: notProvided,
        getFundDetails: notProvided,
        getRecurringBuys: notProvided,
        getPnlHistory: notProvided,
      },
      log: {
        warn: (obj, msg) => {
          app.log.warn(obj, msg);
        },
      },
    }),
  });
  registerWealthWatchRoutes(app, { db: deps.db, now, switches: wealthSwitches });
  const rw = deps.rewardsWatch;
  registerRewardsWatchRoutes(app, {
    enabled: rw?.enabled ?? (() => false),
    deps: {
      db: deps.db,
      now,
      audAllow: rw?.audAllow ?? (() => []),
      reader: rw?.reader ?? {
        getSopointsSummary: () => Promise.resolve({ kind: "error", code: "network" }),
      },
      signer: rw?.signer ?? { encrypt: () => Promise.resolve({ failure: "network" as const }) },
    },
  });
  const ondo = deps.ondo;
  registerOndoKeyRoutes(app, {
    enabled: ondo?.enabled ?? (() => false),
    deps: {
      db: deps.db,
      now,
      signer: ondo?.signer ?? {
        store: () => Promise.reject(new AppError(ErrorCode.notFound, "Not found.")),
        signVerify: () => Promise.reject(new AppError(ErrorCode.notFound, "Not found.")),
        remove: () => Promise.reject(new AppError(ErrorCode.notFound, "Not found.")),
      },
      reader:
        ondo?.reader ??
        (() => ({
          getAccount: () => Promise.reject(new AppError(ErrorCode.notFound, "Not found.")),
        })),
    },
  });
  // #678: danh sách market Ondo cho ô chọn market khi tạo bot (chỉ đọc Redis + DB). Thiếu nguồn = danh sách rỗng.
  const om = ondo?.market;
  registerOndoMarketRoutes(app, {
    db: deps.db,
    enabled: ondo?.enabled ?? (() => false),
    now,
    markets: om?.markets ?? (() => Promise.resolve([])),
    instrument: om?.instrument ?? (() => Promise.resolve(null)),
    depth: om?.depth ?? (() => Promise.resolve(null)),
    lastPrice: om?.lastPrice ?? (() => Promise.resolve(null)),
  });
  // #713 (DEC-433): gợi ý cặp Hedge cho role team (nến 1h 30 ngày + funding hiện tại của SoDEX). Công tắc tắt = 404.
  registerHedgePairRoutes(app, {
    db: deps.db,
    enabled: deps.hedgeEnabled ?? (() => false),
    now,
    rest: deps.sodex.rest,
    lastPrice: deps.lastPrice,
    // #734: Hedge trên Ondo dùng danh sách market Ondo (cùng nguồn Redis với ô chọn market Ondo).
    ondo: {
      enabled: ondo?.enabled ?? (() => false),
      markets: om?.markets ?? (() => Promise.resolve([])),
      instrument: om?.instrument ?? (() => Promise.resolve(null)),
      lastPrice: om?.lastPrice ?? (() => Promise.resolve(null)),
    },
  });
  // #758 (DEC-447): sổ lệnh Ondo (form tạo / Live quotes) và trạng thái Pool Bot cho role team. Thiếu nguồn = sổ trống.
  registerPoolRoutes(app, {
    db: deps.db,
    enabled: deps.poolEnabled ?? (() => false),
    ondoEnabled: ondo?.enabled ?? (() => false),
    now,
    instrument: om?.instrument ?? (() => Promise.resolve(null)),
    depth: om?.depth ?? (() => Promise.resolve(null)),
  });
  // #714: Trading Agent của bot Hedge (state engine đã lưu). Cùng công tắc + role team như gợi ý cặp.
  registerHedgeViewRoutes(app, {
    db: deps.db,
    enabled: deps.hedgeEnabled ?? (() => false),
    rest: deps.sodex.rest,
  });
  const tg = deps.telegram;
  registerTelegramRoutes(app, {
    enabled: tg?.enabled ?? false,
    webhookSecret: tg?.webhookSecret ?? null,
    deps: {
      db: deps.db,
      now,
      botUsername: tg?.botUsername ?? "desklabsbot",
      appUrl: tg?.appUrl ?? "https://desklabs.xyz",
      botApi: tg?.botApi ?? { sendMessage: () => Promise.resolve({ ok: true }) },
      rateLimiter: deps.rateLimiter,
      listBots: (userId) => listBots(botDeps, userId),
      warn: (msg, data) => {
        app.log.warn(data, msg);
      },
    },
  });
  const brief = deps.telegramBrief;
  if (brief?.enabled === true && tg?.enabled === true) {
    let stop: (() => void) | null = null;
    app.addHook("onReady", () => {
      stop = startTelegramBriefs(
        { ...botDeps, llm: deps.deskLlm ?? null, useLlm: brief.useLlm },
        app.log,
        brief.everyMs,
      );
      return Promise.resolve();
    });
    app.addHook("onClose", () => {
      stop?.();
      return Promise.resolve();
    });
  }
  return app;
}
