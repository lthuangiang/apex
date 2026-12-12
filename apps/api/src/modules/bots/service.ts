import { isDeepStrictEqual } from "node:util";

import {
  apiKeys,
  botEvents,
  botRuntime,
  bots,
  botVersions,
  copiedLeaders,
  latestTypicalHold,
  newsSignalTrades,
  ondoAccounts,
  orders,
  venueFills,
  outbox,
  riskAlerts,
  riskLimits,
  sodexAccounts,
  users,
  type Db,
  type DbTx,
} from "@drift/db";
import {
  AppError,
  applyCommand,
  BotCommand,
  BotState,
  BotVenue,
  CheckKey,
  COPY_MAX_LEVERAGE,
  dec,
  decisionOutcome,
  outcomeOrder,
  NORMAL_REJECT_CODES,
  RISK_LIMIT_REJECT_CODE,
  Decimal,
  ErrorCode,
  HedgeMode,
  isBuilderAccount,
  isStockIndexConfig,
  meetsMinHold,
  leverageConflict,
  leverageSpecsOf,
  ReasonCode,
  REBALANCING_BUDGET_DONE_REASON,
  REBALANCING_SOLD_REASON,
  REBALANCING_SPOT_SHORT_REASON,
  REBALANCING_UNKNOWN_REASON,
  REBALANCING_STOPPED_BY_RULE_REASON,
  REBALANCING_INVESTMENT_LOCKED_REASON,
  REBALANCING_BUY_PLAN_LOCKED_REASON,
  REBALANCING_ASSET_REMOVED_REASON,
  STOPPED_BY_USER,
  startOfDay,
  Strategy,
  UserRole,
  Venue,
  VOLUME_STRATEGIES,
  EXPERIMENTAL_STRATEGIES,
  type BotDetail,
  BOT_FILLS_PAGE_SIZE,
  type BotFillList,
  type BotSummary,
  type CreateBotBody,
  type OrderView,
  type StartChecks,
  MARKET_MAKING_STOPPED_ALL,
  decisionDisplayName,
} from "@drift/shared";
import { readDriftApproval, type SodexRestClient } from "@drift/sodex";
import {
  type AdaptiveDcaState,
  botCostPerMillion,
  copyLedgerTotals,
  copyMarkets,
  costPerMillion,
  costUsed,
  poolCostUsed,
  farmCostPerMillion,
  farmNet,
  initialBuyProgress,
  isMultiMarketCopyState,
  netCostPerMillion,
  netPnl,
  type Ledger,
  leverageCapIssue,
  meetsMinSize,
  rebalancingSchema,
  hedgeLegsOf,
  settledNet,
  minSizeDetail,
  requirementOf,
  botCapitalOf,
  gridStopLimits,
  perpsStopMaxPct,
  STRATEGIES,
  waitingOf,
  volumeFarm,
  volumeMakerStopCause,
  vmNewBotDefaults,
  checkRebalancingRun,
  continueRebalancingRun,
  type RebalancingConfig,
  type RebalancingState,
  type MarketRules,
  type VolumeFarmState,
  type PoolMakerState,
  type VolumeMakerState,
  type DepthCapScope,
} from "@drift/strategies";
import { and, desc, eq, gte, inArray, isNull, max, or, sql } from "drizzle-orm";
import { getAddress } from "viem";

import { AuditAction, audit } from "../../lib/audit";
import { markSideEffect } from "../../lib/idempotency";
import { iso } from "../security/service";
import { verifyTwoFactor, type TwoFactorDeps } from "../security/two-factor";

import { assertDepthFits } from "./depth";
import {
  assertHedgeAvailable,
  assertHedgeLocks,
  assertHedgePhase,
  hedgeSodexMarkets,
  type HedgeSwitch,
} from "./hedge";
import {
  activeOndoAccount,
  assertNoWeeklyCap,
  assertOndoAvailable,
  assertOndoConfig,
  assertOndoMarketFree,
  assertMultiRunnable,
  assertOndoRunnable,
  assertOndoStrategy,
  linkedOndoAccount,
  lockOndoMarket,
  mergeStartChecks,
  ondoBotMarkets,
  ondoMarketsOf,
  ondoStartChecks,
  weeklyCapStillApplies,
  type OndoBotDeps,
} from "./ondo";
import { assertPoolAvailable, assertPoolVenue, type PoolSwitch } from "./pool";
import { hasPositionMismatch, needsAttentionOf } from "./position-mismatch";
import { botSummaryLine } from "./summary-line";

// Bot CRUD và hành động trạng thái (SCREENS.md mục 8.2–8.4, DOMAIN.md mục 7). API chỉ đưa bot vào
// trạng thái chuyển tiếp; engine xác nhận trạng thái cuối (quy tắc 1.6).

/** Giá cũ hơn mức này thì kiểm tra "Giá được cập nhật trong vòng ≤ 5 s" không đạt. */
export const PRICE_FRESH_MS = 5_000;

export interface BotDeps extends TwoFactorDeps {
  rest: Pick<
    SodexRestClient,
    | "getBuilderApprovals"
    | "getSpotBalances"
    | "getPerpsAccountValue"
    | "getPerpsAccountState"
    | "getSpotSymbols"
    | "getPerpsSymbols"
    | "getOrderbook"
  >;
  builderId: bigint;
  /** Account builder được miễn builder fee (DEC-47); false = thu như mọi account (DEC-124). Thiếu = true. */
  builderExempt?: boolean | undefined;
  /** Giá gần nhất do marketdata ghi (Redis `md:last:<market>`). */
  lastPrice: (market: string) => Promise<{ price: string; at: number } | null>;
  /** Giá gần nhất của nhiều market một lần (MGET); market thiếu giá thì không có key. */
  prices: (markets: readonly string[]) => Promise<Record<string, string>>;
  /** Signer giải mã thử key (UI_REVIEW H1). Không có (test cũ) thì chỉ xét trạng thái và hạn trong DB. */
  verifyApiKey?: (id: string) => Promise<"ok" | "unusable" | "unavailable">;
  /** Market áp giới hạn theo sổ lệnh (`DEPTH_CAP_MARKETS`, #590). Thiếu = danh sách mặc định. */
  depthCapMarkets?: DepthCapScope;
  /** Bot Ondo Perps của role team (#677, DEC-423). Thiếu = tắt: `venue: "ondo"` trả 404. */
  ondo?: OndoBotDeps | undefined;
  /** Bot Hedge của role team (DEC-433): `HEDGE_ENABLED`. Thiếu = tắt: chiến lược `hedge` trả 404. */
  hedgeEnabled?: HedgeSwitch;
  /** Pool Bot của role team (DEC-447): `POOL_BOT_ENABLED` + `ONDO_ENABLED`. Thiếu = tắt: `pool_maker` trả 404. */
  poolEnabled?: PoolSwitch;
}

/** Admin đã bật bot khối lượng cho tài khoản này chưa (Users › Volume bots, DEC-80). */
/** AI Desk do team bật theo tài khoản (DEC-105). */
export async function aiDeskOn(db: Db, userId: string): Promise<boolean> {
  const [u] = await db
    .select({ on: users.aiDesk })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return u?.on === true;
}

/** #423: Signal Research (BETA) trên menu chính: role team luôn có; người khác khi team đã bật cờ `signal_research`. */
export async function signalResearchOn(db: Db, userId: string): Promise<boolean> {
  const [u] = await db
    .select({ role: users.role, on: users.signalResearch })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return u?.role === UserRole.team || u?.on === true;
}

/** Role team (DEC-397 bổ sung, #551): thấy SoDEX rewards khi công tắc `REWARDS_ENABLED` còn tắt, để thử trên prod. */
export async function isTeamUser(db: Db, userId: string): Promise<boolean> {
  const [u] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return u?.role === UserRole.team;
}

/** AI Adaptive DCA (thử nghiệm, DEC-107): cờ riêng, không còn đi theo AI Desk (DEC-192). */
export async function adaptiveDcaOn(db: Db, userId: string): Promise<boolean> {
  const [u] = await db
    .select({ on: users.adaptiveDca })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return u?.on === true;
}

export async function volumeBotsOn(db: Db, userId: string): Promise<boolean> {
  const [u] = await db
    .select({ on: users.volumeBots })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return u?.on === true;
}

/** Bot khối lượng như không tồn tại với tài khoản chưa được bật (DEC-80, thay VOLUME_MAKER_ENABLED). */
export async function assertStrategyAvailable(
  db: Db,
  userId: string,
  strategy: string,
  /** Công tắc Hedge (DEC-433); thiếu = tắt. */
  hedgeEnabled?: HedgeSwitch,
  /** Công tắc Pool Bot (DEC-447); thiếu = tắt. */
  poolEnabled?: PoolSwitch,
): Promise<void> {
  if (strategy === Strategy.hedge) {
    await assertHedgeAvailable(db, hedgeEnabled, userId);
    return;
  }
  if (strategy === Strategy.poolMaker) {
    await assertPoolAvailable(db, poolEnabled, userId);
    return;
  }
  if (
    (VOLUME_STRATEGIES as readonly string[]).includes(strategy) &&
    !(await volumeBotsOn(db, userId))
  )
    throw new AppError(ErrorCode.notFound, "Strategy not available.");
  // AI Adaptive DCA (thử nghiệm, DEC-107): cờ riêng. Copy Trade (DEC-161) đi theo AI Desk (DEC-192).
  if (strategy === Strategy.adaptiveDca && !(await adaptiveDcaOn(db, userId)))
    throw new AppError(ErrorCode.notFound, "Strategy not available.");
  if (
    (EXPERIMENTAL_STRATEGIES as readonly string[]).includes(strategy) &&
    strategy !== Strategy.adaptiveDca &&
    !(await aiDeskOn(db, userId))
  )
    throw new AppError(ErrorCode.notFound, "Strategy not available.");
}

/**
 * Start / Resume một bot đã có mà team đã tắt chiến lược cho tài khoản (bot khối lượng DEC-80, Adaptive DCA
 * DEC-218): engine sẽ không nạp bot đó, nên báo rõ thay vì để bot kẹt Starting / Resuming.
 */
export async function assertStrategyRunnable(
  db: Db,
  userId: string,
  strategy: string,
  hedgeEnabled?: HedgeSwitch,
  poolEnabled?: PoolSwitch,
): Promise<void> {
  try {
    await assertStrategyAvailable(db, userId, strategy, hedgeEnabled, poolEnabled);
  } catch (e) {
    if (e instanceof AppError && e.code === ErrorCode.notFound)
      throw new AppError(
        ErrorCode.botStateConflict,
        "This strategy is turned off for your account.",
        { reason: "strategy_off" },
      );
    throw e;
  }
}

/**
 * Volume Farm isolated: stop loss phải chạy trước thanh lý (DEC-87). Thanh lý ở khoảng 100 / đòn bẩy % giá; lấy 90%
 * mức đó làm trần vì còn phí và maintenance margin. Cross dùng cả số dư account nên không có mức cố định để chặn.
 * Ở api, không ở schema: bot đang chạy với cấu hình cũ vẫn phải nạp được.
 */
export function assertFarmStop(strategy: string, config: Record<string, unknown>): void {
  if (strategy !== Strategy.volumeFarm || config.marginMode !== "isolated") return;
  const leverage = Number(config.leverage);
  if (!(leverage > 0) || typeof config.slPct !== "string") return;
  const max = new Decimal(90).div(leverage).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  if (dec(config.slPct).gte(max)) {
    throw new AppError(ErrorCode.validationFailed, "Invalid bot settings.", {
      fieldErrors: {
        slPct: [`Past liquidation at ${String(leverage)}× isolated. Use below ${max.toString()}%.`],
      },
    });
  }
}

/**
 * Futures DCA / AI Adaptive DCA / Futures Grid, margin isolated: stop phải nằm trước giá thanh lý với hệ số an toàn 90%
 * (như Volume Farm; PM chốt sau bản rà soát strategy, DEC-237). DCA: % stop tính từ giá vốn < 90% / đòn bẩy.
 * Grid: giả sử mọi mức phía mở vị thế đã khớp (long: mọi mức trừ mức trên cùng; short: mọi mức trừ mức dưới cùng), lỗ
 * khi giá chạm stop không được vượt 90% margin. Cross: không chặn (web cảnh báo dưới ô stop).
 * Futures Grid Short / Neutral bắt buộc có Stop above (kiểm ở đây chứ không ở schema để bot cũ vẫn nạp được).
 */
export function assertPerpsStop(strategy: string, config: Record<string, unknown>): void {
  const fieldErrors: Record<string, string[]> = {};
  if (
    strategy === Strategy.futuresGrid &&
    config.direction !== "long" &&
    config.stopAbove === undefined
  )
    fieldErrors.stopAbove = ["Required."];
  const leverage = Number(config.leverage);
  if (config.marginMode === "isolated" && leverage > 0) {
    const maxPct = perpsStopMaxPct(leverage);
    const pctField =
      strategy === Strategy.futuresDca
        ? "stopLossPct"
        : strategy === Strategy.adaptiveDca
          ? "hardStopLossPct"
          : null;
    const pct = pctField === null ? undefined : config[pctField];
    if (pctField !== null && typeof pct === "string" && dec(pct).gte(maxPct))
      fieldErrors[pctField] = [
        `Past liquidation at ${String(leverage)}× isolated. Use below ${maxPct.toString()}%.`,
      ];
    if (strategy === Strategy.futuresGrid)
      Object.assign(fieldErrors, gridStopErrors(config, leverage));
  }
  if (Object.keys(fieldErrors).length > 0)
    throw new AppError(ErrorCode.validationFailed, "Invalid bot settings.", { fieldErrors });
}

function gridStopErrors(
  config: Record<string, unknown>,
  leverage: number,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const { below, above } = gridStopLimits(config, leverage);
  const fmt = (d: Decimal) => d.toSignificantDigits(6).toString();
  if (below !== null && typeof config.stopBelow === "string" && dec(config.stopBelow).lte(below))
    out.stopBelow = [`Past liquidation at ${String(leverage)}× isolated. Use above ${fmt(below)}.`];
  if (above !== null && typeof config.stopAbove === "string" && dec(config.stopAbove).gte(above))
    out.stopAbove = [`Past liquidation at ${String(leverage)}× isolated. Use below ${fmt(above)}.`];
  return out;
}

/** Copy Trade (DEC-161, DEC-163): ví leader không được là ví của chính người dùng. Nguồn: SoDEX hoặc Hyperliquid. */
export function assertCopyLeader(
  strategy: string,
  config: Record<string, unknown>,
  ownAddress: string,
): void {
  if (strategy !== Strategy.copyTrade) return;
  if (String(config.leaderAddress).toLowerCase() === ownAddress.toLowerCase())
    throw new AppError(ErrorCode.validationFailed, "Invalid bot settings.", {
      fieldErrors: { leaderAddress: ["You can't copy your own wallet."] },
    });
}

const LIVE_STATES = [
  BotState.starting,
  BotState.running,
  BotState.pausing,
  BotState.paused,
  BotState.resuming,
  BotState.stopping,
];

/** Market một bot đang giữ trên SoDEX Perps / Spot (để xét trùng với bot copy). */
function heldMarkets(strategy: string, market: string, config: unknown): string[] {
  const c = (config ?? {}) as Record<string, unknown>;
  const out = new Set<string>([market, ...copyMarkets(c)]);
  if (strategy === Strategy.fundingArb && typeof c.perpMarket === "string") out.add(c.perpMarket);
  // Hedge (#712): leg B cũng giữ vị thế.
  for (const m of hedgeSodexMarkets(strategy, c) ?? []) out.add(m);
  return [...out];
}

export interface CopyClash {
  market: string;
  botId: string;
  botName: string;
}

/**
 * SoDEX gộp vị thế theo account + symbol: bot copy và bot thật khác cùng market bù trừ vị thế của nhau. Trả các market
 * trùng (DEC-163 mục 6: luồng tạo copy bỏ các market này và báo ở Review; Start sau này mà trùng thì chặn).
 */
export async function copyClashes(
  deps: { db: Db | DbTx },
  sodexAccountId: string,
  strategy: string,
  markets: readonly string[],
  selfId: string | null,
): Promise<CopyClash[]> {
  const others = await deps.db
    .select({
      id: bots.id,
      name: bots.name,
      strategy: bots.strategy,
      market: bots.market,
      config: botVersions.config,
    })
    .from(bots)
    .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
    .where(
      and(
        eq(bots.sodexAccountId, sodexAccountId),
        eq(bots.mode, "live"),
        inArray(bots.state, LIVE_STATES),
      ),
    );
  const out: CopyClash[] = [];
  for (const o of others) {
    if (o.id === selfId) continue;
    // Chỉ xét khi một trong hai bên là bot copy.
    if (strategy !== Strategy.copyTrade && o.strategy !== Strategy.copyTrade) continue;
    const held = heldMarkets(o.strategy, o.market, o.config);
    for (const m of markets)
      if (held.includes(m) && !out.some((x) => x.market === m))
        out.push({ market: m, botId: o.id, botName: o.name });
  }
  return out;
}

/**
 * Id account SoDEX của bot cho các đường chỉ có ở SoDEX (Start checks, Start again, sửa đòn bẩy). Bot Ondo (#675,
 * DEC-422) chưa có các đường này ở api (P8 #679) và chưa có đường tạo nào: coi như không tìm thấy.
 */
function sodexAccountIdOf(b: { sodexAccountId: string | null }): string {
  if (b.sodexAccountId === null) throw new AppError(ErrorCode.botNotFound, "Bot not found.");
  return b.sodexAccountId;
}

async function assertCopyMarketFree(
  deps: { db: Db | DbTx },
  own: typeof bots.$inferSelect,
): Promise<void> {
  // Chặn copy trùng market chỉ xét bot SoDEX (bot Ondo không có Copy Trade, #675).
  if (own.mode !== "live" || own.sodexAccountId === null) return;
  const [v] = await deps.db
    .select({ config: botVersions.config })
    .from(botVersions)
    .where(eq(botVersions.id, own.activeVersionId ?? "00000000-0000-0000-0000-000000000000"))
    .limit(1);
  const clash = (
    await copyClashes(
      deps,
      own.sodexAccountId,
      own.strategy,
      heldMarkets(own.strategy, own.market, v?.config),
      own.id,
    )
  )[0];
  if (clash !== undefined)
    throw new AppError(
      ErrorCode.botStateConflict,
      `${clash.botName} already trades ${clash.market}. Copy bots need the market to themselves.`,
      { botId: clash.botId, market: clash.market },
    );
  // Hedge (#712): cùng chốt ở Start (bot Hedge, hoặc bot khác trên market của một Hedge đang chạy).
  await assertHedgeMarketsFree(
    deps,
    own.sodexAccountId,
    own.strategy,
    (v?.config ?? {}) as Record<string, unknown>,
    own.market,
    own.id,
  );
}

/**
 * Hedge (#712): mỗi leg cần market riêng trên account. SoDEX gộp vị thế theo account + symbol, nên một market dùng chung
 * với bot khác (hoặc lệnh `news_signal` đang mở) làm kiểm tra lệch leg không chạy được và Stop không biết vị thế nào là
 * của Hedge. Tạo / Start bot Hedge mà market của nó đã có bot thật khác → 409; tạo / Start bot khác trên market của một
 * bot Hedge đang chạy → 409.
 */
async function assertHedgeMarketsFree(
  deps: { db: Db | DbTx },
  sodexAccountId: string,
  strategy: string,
  config: Record<string, unknown>,
  market: string,
  selfId: string | null,
): Promise<void> {
  const mine = heldMarkets(strategy, market, config).filter((m) => m !== "");
  if (mine.length === 0) return;
  const others = await deps.db
    .select({
      id: bots.id,
      name: bots.name,
      strategy: bots.strategy,
      market: bots.market,
      config: botVersions.config,
    })
    .from(bots)
    .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
    .where(
      and(
        eq(bots.sodexAccountId, sodexAccountId),
        eq(bots.mode, "live"),
        inArray(bots.state, LIVE_STATES),
      ),
    );
  for (const o of others) {
    if (o.id === selfId) continue;
    if (strategy !== Strategy.hedge && o.strategy !== Strategy.hedge) continue;
    const clash = heldMarkets(o.strategy, o.market, o.config).find((m) => mine.includes(m));
    if (clash !== undefined)
      throw new AppError(
        ErrorCode.botStateConflict,
        `${o.name} already trades ${clash}. Hedge bots need both markets to themselves.`,
        { botId: o.id, market: clash },
      );
  }
  if (strategy !== Strategy.hedge) return;
  const [news] = await deps.db
    .select({ market: newsSignalTrades.market })
    .from(newsSignalTrades)
    .where(
      and(
        eq(newsSignalTrades.sodexAccountId, sodexAccountId),
        inArray(newsSignalTrades.market, mine),
        inArray(newsSignalTrades.status, ["open", "closing"]),
      ),
    )
    .limit(1);
  if (news !== undefined)
    throw new AppError(
      ErrorCode.botStateConflict,
      `A Signal Research trade is open on ${news.market}. Hedge bots need both markets to themselves.`,
      { market: news.market },
    );
}

/** Số trader Hyperliquid được copy realtime cùng lúc (1 IP, WS 10 ví; chừa 2 để đổi ví — DEC-163 mục 10). */
export const COPY_REALTIME_SLOTS = 8;

/** Trạng thái chỗ copy của một trader: đã có người copy thì luôn copy được; hết chỗ → "Follow · copy later". */
export async function copySlotOf(db: Db, address: string): Promise<"open" | "full" | "copied"> {
  const copied = await copiedLeaders(db, "hyperliquid");
  if (copied.includes(address.toLowerCase())) return "copied";
  return copied.length >= COPY_REALTIME_SLOTS ? "full" : "open";
}

/**
 * Trước khi chạy bot copy Hyperliquid (DEC-163 mục 5, 10): trader phải có thống kê và typical hold 30 ngày ≥ 15 phút
 * (minHoldFilter), và còn chỗ copy realtime.
 */
export async function assertCopyLeaderReady(
  deps: BotDeps,
  config: Record<string, unknown>,
): Promise<void> {
  if (config.leaderSource !== "hyperliquid") return;
  const address = String(config.leaderAddress).toLowerCase();
  const holds = await latestTypicalHold(deps.db, "hyperliquid", [address]);
  if (!holds.has(address))
    throw new AppError(ErrorCode.validationFailed, "We don't have this trader's history yet.", {
      reason: "no_stats",
    });
  if (!meetsMinHold({ typicalHoldMs: holds.get(address) ?? null }))
    throw new AppError(
      ErrorCode.validationFailed,
      "This trader trades too fast to copy (typical hold under 15 minutes).",
      { reason: "min_hold" },
    );
  if ((await copySlotOf(deps.db, address)) === "full")
    throw new AppError(
      ErrorCode.stateConflict,
      "All copy slots are taken. Follow this trader and copy later.",
      {
        reason: "slots_full",
      },
    );
}

/**
 * Mặc định chỉ cho bot MỚI, áp trên config thô trước `parseConfig` (#536, DEC-395): Market Making thiếu cả `quoteLevel`
 * lẫn `distanceBp` → `quoteLevel` 2. Gọi ở `createBot`, `checkNewBotConfig` (MCP `draft_new_bot`) và `dryRunChecks`;
 * KHÔNG gọi ở version mới / sửa bot (`checkVersionConfig`), để config cũ giữ cách báo giá cũ.
 */
export function newBotDefaults(strategy: string, raw: unknown): unknown {
  return strategy === Strategy.volumeMaker ? vmNewBotDefaults(raw) : raw;
}

export function parseConfig(strategy: string, config: unknown): Record<string, unknown> {
  const entry = (
    STRATEGIES as Record<
      string,
      | {
          schema: {
            safeParse: (v: unknown) => {
              success: boolean;
              data?: unknown;
              error?: { issues: { path: PropertyKey[]; message: string }[] };
            };
          };
        }
      | undefined
    >
  )[strategy];
  if (entry === undefined) throw new AppError(ErrorCode.validationFailed, "Unknown strategy.");
  const parsed = entry.schema.safeParse(config);
  if (!parsed.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of parsed.error?.issues ?? [])
      (fieldErrors[issue.path.map(String).join(".") || "_"] ??= []).push(issue.message);
    throw new AppError(ErrorCode.validationFailed, "Invalid bot settings.", { fieldErrors });
  }
  const out = parsed.data as Record<string, unknown>;
  assertFarmStop(strategy, out);
  assertPerpsStop(strategy, out);
  return out;
}

/**
 * Trần đòn bẩy (STRATEGIES.md "Quy ước chung"): ≤ min(Max leverage của account ở Risk Center nếu đã đặt,
 * `maxLeverage` SoDEX của market). Vượt thì trả lỗi field `leverage`, không lưu.
 */
async function assertLeverageCap(
  deps: BotDeps,
  sodexAccountId: string,
  strategy: string,
  config: Record<string, unknown>,
): Promise<void> {
  if (typeof config.leverage !== "number") return;
  const markets =
    hedgeSodexMarkets(strategy, config) ??
    (strategy === Strategy.fundingArb && typeof config.perpMarket === "string"
      ? [config.perpMarket]
      : strategy === Strategy.copyTrade
        ? copyMarkets(config)
        : [config.market]);
  const all = await deps.rest.getPerpsSymbols();
  const symbols = markets.map((m) => all.find((s) => s.name === m));
  if (symbols.some((x) => x === undefined)) {
    throw new AppError(ErrorCode.validationFailed, "Invalid bot settings.", {
      fieldErrors: { leverage: ["Market not found on SoDEX."] },
    });
  }
  const accountCap = await accountLeverageCap(deps.db, sodexAccountId);
  // Copy Trade (DEC-226): kiểm từng market với đòn bẩy của nó (`leverageByMarket`, thiếu thì
  // `leverage`), trần = min(SoDEX max của market, 5×, trần Risk Center).
  if (strategy === Strategy.copyTrade) {
    const per =
      typeof config.leverageByMarket === "object" && config.leverageByMarket !== null
        ? (config.leverageByMarket as Record<string, unknown>)
        : {};
    const fieldErrors: Record<string, string[]> = {};
    for (const [i, m] of markets.entries()) {
      if (typeof m !== "string") continue;
      const own = per[m];
      const lev = typeof own === "number" ? own : config.leverage;
      const issue =
        typeof own === "number" && own > COPY_MAX_LEVERAGE
          ? `Up to ${String(COPY_MAX_LEVERAGE)}× when you copy.`
          : leverageCapIssue(lev, accountCap, symbols[i]?.maxLeverage ?? 0);
      if (issue !== null)
        fieldErrors[typeof own === "number" ? `leverageByMarket.${m}` : "leverage"] = [issue];
    }
    if (Object.keys(fieldErrors).length > 0)
      throw new AppError(ErrorCode.validationFailed, "Invalid bot settings.", { fieldErrors });
    return;
  }
  const symbol = { maxLeverage: Math.min(...symbols.map((x) => x?.maxLeverage ?? 0)) };
  const issue = leverageCapIssue(config.leverage, accountCap, symbol.maxLeverage);
  if (issue !== null) {
    throw new AppError(ErrorCode.validationFailed, "Invalid bot settings.", {
      fieldErrors: { leverage: [issue] },
    });
  }
}

/** Trần đòn bẩy người dùng đặt ở Risk Center cho account này; không đặt → +∞. */
export async function accountLeverageCap(db: Db, sodexAccountId: string): Promise<number> {
  const [limits] = await db
    .select({ maxLeverage: riskLimits.maxLeverage })
    .from(riskLimits)
    .where(eq(riskLimits.sodexAccountId, sodexAccountId))
    .limit(1);
  return limits?.maxLeverage == null ? Number.POSITIVE_INFINITY : Number(limits.maxLeverage);
}

export async function account(db: Db, userId: string) {
  const [a] = await db
    .select()
    .from(sodexAccounts)
    .where(and(eq(sodexAccounts.userId, userId), eq(sodexAccounts.status, "connected")))
    .orderBy(desc(sodexAccounts.createdAt))
    .limit(1);
  if (a === undefined) throw new AppError(ErrorCode.notFound, "No SoDEX account connected.");
  return a;
}

export async function ownBot(db: Db, userId: string, botId: string) {
  const [b] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.id, botId), eq(bots.userId, userId)))
    .limit(1);
  if (b === undefined) throw new AppError(ErrorCode.botNotFound, "Bot not found.");
  return b;
}

/**
 * Lãi ròng của bot: đã chốt + chưa chốt theo giá hiện tại − phí − funding (DEC-88), để Profit since start chạy theo
 * giá như PnL ở Overview. Còn vị thế mà chưa có giá thì trả null, không hiện một con số thiếu phần chưa chốt.
 */
function netOf(
  state: unknown,
  marks: Readonly<Record<string, string>>,
  market: string,
  botState: BotState,
): string | null {
  // Bot đã dừng không còn quản lý vị thế; sổ cái có thể còn số cũ, không được tính lãi chưa chốt theo giá mới.
  const finished = botState === BotState.stopped || botState === BotState.archived;
  // Bot đã dừng: cùng hàm với tin Telegram khi bot dừng (#566).
  if (finished) return settledNet(state);
  if (isMultiMarketCopyState(state)) {
    // Copy Trade nhiều market (DEC-163): đã chốt − phí − funding của mọi market + chưa chốt theo giá từng market.
    const t = copyLedgerTotals(state);
    let net = dec(t.realized).sub(t.fees).sub(t.funding);
    for (const p of t.positions) {
      const mark = marks[p.market];
      if (mark === undefined) return null;
      net = net.add(dec(p.ledger.position).mul(dec(mark).sub(p.ledger.avgCost)));
    }
    return net.toString();
  }
  const hedge = hedgeLegsOf(state);
  if (hedge !== null) {
    // Hedge: hai leg, mỗi leg đã chốt − phí − funding + chưa chốt theo giá market của leg (leg Ondo của bot hai sàn đọc giá
    // Ondo, `botMarks`). Cùng công thức với `totals.net` của màn Trading Agent; leg đang mở thiếu giá → null.
    let net = dec("0");
    for (const { market: m, ledger } of hedge) {
      if (dec(ledger.position).isZero()) {
        net = net.add(dec(ledger.realized).sub(ledger.fees).sub(ledger.funding));
        continue;
      }
      const mark = m === null ? undefined : marks[m];
      if (mark === undefined) return null;
      net = net.add(netPnl(ledger, mark));
    }
    return net.toString();
  }
  const l = (state as { ledger?: Ledger } | null)?.ledger;
  if (l === undefined) return null;
  const position = dec(l.position);
  if (position.isZero()) return settledNet(state);
  const mark = marks[market];
  return mark === undefined ? null : netPnl(l, mark).toString();
}

/** Chiến lược có nhiều sổ (#527): ô Open orders giữ như cũ, không hiện vị thế (PM chốt; phương án riêng sau). */
const MULTI_LEDGER: ReadonlySet<string> = new Set([
  Strategy.newsSignal,
  Strategy.fundingArb,
  Strategy.rebalancing,
]);

/**
 * #527: vị thế theo sổ của chính bot cho ô Open orders. Chỉ bot một sổ (`state.ledger`), đang chạy / chờ / pause (bot
 * đã dừng không còn quản lý vị thế, như `netOf`), sổ cái khớp vị thế thật. `shown` false = ô giữ như cũ. Giá lấy từ
 * `marks` (giá khớp gần nhất `md:last`, cùng nguồn và cùng quy tắc hết hạn với Profit since start); thiếu thì
 * `markPrice` / `unrealizedPnl` null, không bao giờ 0. Lãi chưa chốt chưa trừ phí.
 */
export function positionOf(
  strategy: string,
  state: unknown,
  marks: Readonly<Record<string, string>>,
  market: string,
  botState: BotState,
  mismatch: boolean,
): { shown: boolean; position: BotDetail["position"] } {
  const hidden = { shown: false, position: null };
  if (botState === BotState.stopped || botState === BotState.archived || mismatch) return hidden;
  if (MULTI_LEDGER.has(strategy) || isMultiMarketCopyState(state)) return hidden;
  const l = (state as { ledger?: Ledger } | null)?.ledger;
  if (l === undefined) return hidden;
  const pos = dec(l.position);
  if (pos.isZero()) return { shown: true, position: null };
  const qty = pos.abs();
  const mark = marks[market] ?? null;
  return {
    shown: true,
    position: {
      side: pos.gt(0) ? "long" : "short",
      qty: qty.toString(),
      value: qty.mul(l.avgCost).toString(),
      avgEntry: dec(l.avgCost).toString(),
      markPrice: mark,
      unrealizedPnl: mark === null ? null : pos.mul(dec(mark).sub(l.avgCost)).toString(),
    },
  };
}

/** #527: thời gian giữ của lượt Volume Builder đang chạy; null khi không có lượt, chiến lược khác hoặc bot không chạy. */
export function holdOf(strategy: string, state: unknown, botState: BotState): BotDetail["hold"] {
  if (strategy !== Strategy.volumeFarm) return null;
  if (botState === BotState.stopped || botState === BotState.archived) return null;
  const s = state as {
    phase?: unknown;
    holdSecs?: unknown;
    openedAt?: unknown;
    holdUntil?: unknown;
  } | null;
  if (s === null || typeof s !== "object") return null;
  const phase = s.phase;
  if (phase !== "entering" && phase !== "open" && phase !== "exiting") return null;
  if (typeof s.holdSecs !== "number" || !Number.isFinite(s.holdSecs) || s.holdSecs < 0) return null;
  const at = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? iso(new Date(v)) : null;
  return {
    phase,
    holdSecs: Math.round(s.holdSecs),
    openedAt: at(s.openedAt),
    holdUntil: at(s.holdUntil),
  };
}

/**
 * Giá của nhiều bot, mỗi bot theo sàn của nó: bot Ondo đọc `md:last:ondo:<market>` (marketdata ghi theo sàn, DEC-423),
 * bot SoDEX đọc `md:last:<market>` như cũ. Kết quả theo tên market (market Ondo `*-USD.P` không trùng tên SoDEX).
 */
export async function botMarks(
  prices: BotDeps["prices"],
  bots: readonly {
    venue: string;
    markets: readonly string[];
    /** Market Ondo của bot hai sàn (`multi`): luôn đọc giá Ondo, dù `venue` không phải `ondo`. */
    ondoMarkets?: readonly string[];
  }[],
): Promise<Record<string, string>> {
  const key = (venue: string, m: string) => (venue === Venue.ondo ? `ondo:${m}` : m);
  const raw = await prices(
    bots.flatMap((b) => [
      ...b.markets.map((m) => key(b.venue, m)),
      ...(b.ondoMarkets ?? []).map((m) => `ondo:${m}`),
    ]),
  );
  return Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [k.startsWith("ondo:") ? k.slice(5) : k, v]),
  );
}

/** Market cần giá để tính lãi của bot: `bots.market`, cộng mọi market của bot copy (DEC-163). */
export function priceMarketsOf(market: string, strategy: string, config: unknown): string[] {
  // Hedge (DEC-433): hai leg.
  if (strategy === Strategy.hedge && config !== null && typeof config === "object")
    return [
      ...new Set([
        market,
        ...(hedgeSodexMarkets(strategy, config as Record<string, unknown>) ?? []),
      ]),
    ];
  if (strategy !== Strategy.copyTrade || config === null || typeof config !== "object")
    return [market];
  return [...new Set([market, ...copyMarkets(config as Record<string, unknown>)])];
}

/** Market Ondo cần giá của bot Hedge hai sàn (leg Ondo, `marketOndo`); bot khác → rỗng. */
export function ondoPriceMarketsOf(strategy: string, config: unknown): string[] {
  if (strategy !== Strategy.hedge || config === null || typeof config !== "object") return [];
  const c = config as { mode?: unknown; marketOndo?: unknown };
  return c.mode === HedgeMode.twoExchanges &&
    typeof c.marketOndo === "string" &&
    c.marketOndo !== ""
    ? [c.marketOndo]
    : [];
}

/** Rebalancing chạy cả rổ: nhãn là tên các tài sản ("BTC · ETH · USDC") thay cho market của tài sản đầu. */
function marketLabelOf(strategy: string, config: unknown): string | null {
  if (config === null || typeof config !== "object") return null;
  // Copy Trade nhiều market (DEC-163): "BTC · ETH · SOL".
  if (strategy === Strategy.copyTrade) {
    const ms = copyMarkets(config as Record<string, unknown>);
    return ms.length <= 1 ? null : ms.map((m) => m.split(/[-_]/)[0] ?? m).join(" · ");
  }
  if (strategy !== Strategy.rebalancing) return null;
  const assets = (config as { assets?: unknown }).assets;
  if (!Array.isArray(assets)) return null;
  const names = assets
    .map((a) => (a as { asset?: unknown }).asset)
    .filter((a): a is string => typeof a === "string" && a !== "");
  return names.length === 0 ? null : names.join(" · ");
}

/** "Waiting for price" (DEC-91): điều kiện chờ tính từ config và state của engine, mốc thời gian đổi sang ISO. */
function waitingView(strategy: string, config: unknown, state: unknown): BotSummary["waiting"] {
  const w = waitingOf(strategy, config, state);
  if (w === null) return null;
  if (w.kind === "cooldown") return { kind: "cooldown", until: new Date(w.until).toISOString() };
  if (w.kind === "start_at") return { kind: "start_at", at: new Date(w.at).toISOString() };
  return w;
}

/**
 * Lý do cụ thể của Market Making dừng với MAX_CYCLES (DEC-262), lấy từ nhật ký chiến lược ghi lúc dừng
 * ("Market Making stopped", trước #463 là "Volume Maker stopped" · "Volume target … reached." / "Run time ended."),
 * không suy từ config: sửa bot đã dừng sẽ kích hoạt version mới ngay, nên config hiện tại có thể khác lúc dừng. Một query
 * cho cả danh sách: với mỗi bot, sự kiện mới nhất trong {Market Making stopped (cả câu cũ), state Running}; nếu mới nhất là Running (đã chạy lại sau lần dừng đó)
 * hoặc không có thì null.
 */
export async function stopDetailsOf(
  db: Db,
  list: readonly Pick<typeof bots.$inferSelect, "id" | "strategy" | "reasonCode">[],
): Promise<Map<string, NonNullable<BotSummary["stopDetail"]>>> {
  const ids = list
    .filter((b) => b.strategy === Strategy.volumeMaker && b.reasonCode === ReasonCode.maxCycles)
    .map((b) => b.id);
  const out = new Map<string, NonNullable<BotSummary["stopDetail"]>>();
  if (ids.length === 0) return out;
  const rows = await db
    .selectDistinctOn([botEvents.botId], {
      botId: botEvents.botId,
      decision: botEvents.decision,
      why: botEvents.why,
    })
    .from(botEvents)
    .where(
      and(
        inArray(botEvents.botId, ids),
        or(
          // Câu mới và câu cũ trước #463 ("Volume Maker stopped"): dòng cũ giữ nguyên text.
          inArray(botEvents.decision, [...MARKET_MAKING_STOPPED_ALL]),
          and(eq(botEvents.type, "state"), eq(botEvents.decision, "Running")),
        ),
      ),
    )
    .orderBy(botEvents.botId, desc(botEvents.occurredAt), desc(botEvents.createdAt));
  for (const r of rows) {
    if (r.decision === null || !MARKET_MAKING_STOPPED_ALL.includes(r.decision)) continue;
    const cause = volumeMakerStopCause(r.why);
    if (cause !== null) out.set(r.botId, cause);
  }
  return out;
}

/** State S6 báo "Sell and stop" đã xong (`sell.status = done`, DEC-416). */
function sellDone(state: unknown): boolean {
  if (typeof state !== "object" || state === null || !("sell" in state)) return false;
  const sell: unknown = state.sell;
  return typeof sell === "object" && sell !== null && "status" in sell && sell.status === "done";
}

export function summary(
  b: typeof bots.$inferSelect,
  version: number | null,
  state: unknown,
  config: unknown = null,
  fills = 0,
  marks: Readonly<Record<string, string>> = {},
  stopDetail: BotSummary["stopDetail"] = null,
): BotSummary {
  return {
    id: b.id,
    name: b.name,
    strategy: b.strategy as BotSummary["strategy"],
    market: b.market,
    engine: b.engine,
    state: b.state,
    reasonCode: (b.reasonCode as BotSummary["reasonCode"]) ?? null,
    needsAttention: needsAttentionOf(b),
    activeVersion: version,
    // Vị thế thật trên SoDEX lệch sổ cái của bot (DEC-306): lãi / lỗ tính từ sổ cái không đúng,
    // hiện "Not available" (quy tắc 1.8) cho tới khi engine thấy khớp lại.
    netPnl: hasPositionMismatch(b) ? null : netOf(state, marks, b.market, b.state),
    ...botCapitalOf(b.strategy, config),
    marketLabel: marketLabelOf(b.strategy, config),
    fills,
    waiting: b.state === BotState.running ? waitingView(b.strategy, config, state) : null,
    mode: b.mode,
    stopDetail,
    // "Sell and stop" đang chạy (DEC-409): web hiện "Selling…" theo trạng thái backend (quy tắc 6). closeOnStop của bot
    // Spot chỉ bật được bằng lựa chọn đó (stopBot), và chỉ có nghĩa khi bot đang `stopping`. DEC-416: chiến lược đã báo
    // bán xong (`sell.status = done`) thì thôi "Selling…" dù engine còn đối soát trước khi ghi `stopped`.
    selling:
      b.state === BotState.stopping &&
      b.closeOnStop &&
      b.strategy === Strategy.rebalancing &&
      !sellDone(state),
    summary: botSummaryLine(b.strategy, config),
    venue: b.venue,
    createdAt: iso(b.createdAt),
    updatedAt: iso(b.updatedAt),
  };
}

/** Config Hedge `two_exchanges` (đã qua schema). */
function isTwoExchanges(strategy: string, config: Record<string, unknown>): boolean {
  return strategy === Strategy.hedge && config.mode === HedgeMode.twoExchanges;
}

/**
 * Kiểm tra tạo bot Hedge `two_exchanges` (H6d #729): role team + `HEDGE_ENABLED` (đã kiểm) + `ONDO_ENABLED`; key Ondo đã
 * ghim vào account SoDEX `a` (`ONDO_NOT_LINKED`); leg SoDEX theo luật market / đòn bẩy / sổ lệnh của SoDEX; leg Ondo có
 * trên Ondo, đòn bẩy trong trần Ondo, market Ondo chưa có bot team khác (`ONDO_MARKET_TAKEN`).
 */
async function multiOwner(
  deps: BotDeps,
  userId: string,
  a: typeof sodexAccounts.$inferSelect,
  config: Record<string, unknown>,
): Promise<{ venue: BotVenue; sodexAccountId: string; ondoAccountId: string }> {
  const strategy = Strategy.hedge;
  const ondo = await assertOndoAvailable(deps.db, deps.ondo, userId);
  assertHedgePhase(config, BotVenue.multi);
  const market = requirementOf(strategy, config).market;
  const oa = await linkedOndoAccount(deps.db, userId, a.id);
  await assertHedgeMarketsFree(deps, a.id, strategy, config, market, null);
  await assertLeverageCap(deps, a.id, strategy, config);
  await assertOndoConfig(ondo, strategy, config);
  await assertDepthFits(deps, strategy, config);
  await assertOndoMarketFree(deps.db, ondoMarketsOf(strategy, market, config), null);
  return { venue: BotVenue.multi, sodexAccountId: a.id, ondoAccountId: oa.id };
}

export async function createBot(
  deps: BotDeps,
  userId: string,
  body: CreateBotBody,
  ip: string | null,
): Promise<BotSummary> {
  await assertStrategyAvailable(
    deps.db,
    userId,
    body.strategy,
    deps.hedgeEnabled,
    deps.poolEnabled,
  );
  assertPoolVenue(body.strategy, body.venue ?? Venue.sodex);
  let owner: { venue: BotVenue; sodexAccountId: string | null; ondoAccountId: string | null };
  let config: Record<string, unknown>;
  if (body.venue === Venue.ondo) {
    // Bot Ondo (#677, DEC-423): role team + `ONDO_ENABLED`, key Ondo mainnet active, luôn tiền thật, không builder fee,
    // không trần đòn bẩy / sổ lệnh của SoDEX.
    const ondo = await assertOndoAvailable(deps.db, deps.ondo, userId);
    assertOndoStrategy(body.strategy);
    const oa = await activeOndoAccount(deps.db, userId);
    config = parseConfig(body.strategy, newBotDefaults(body.strategy, body.config));
    if (body.strategy === Strategy.hedge) assertHedgePhase(config, Venue.ondo);
    await assertOndoConfig(ondo, body.strategy, config, deps.now().getTime());
    await assertOndoMarketFree(
      deps.db,
      ondoMarketsOf(body.strategy, requirementOf(body.strategy, config).market, config),
      null,
    );
    owner = { venue: Venue.ondo, sodexAccountId: null, ondoAccountId: oa.id };
  } else if (
    isTwoExchanges(
      body.strategy,
      (config = parseConfig(body.strategy, newBotDefaults(body.strategy, body.config))),
    )
  ) {
    // Hedge `two_exchanges` (DEC-439, H6d #729): bot `multi`, leg SoDEX trên account SoDEX hiện tại, leg Ondo trên key Ondo
    // đã ghim vào đúng account đó.
    const a = await account(deps.db, userId);
    owner = await multiOwner(deps, userId, a, config);
  } else {
    const a = await account(deps.db, userId);
    if (body.strategy === Strategy.hedge) assertHedgePhase(config, Venue.sodex);
    await assertHedgeMarketsFree(
      deps,
      a.id,
      body.strategy,
      config,
      requirementOf(body.strategy, config).market,
      null,
    );
    assertNoWeeklyCap(body.strategy, config);
    assertCopyLeader(body.strategy, config, a.address);
    await assertLeverageCap(deps, a.id, body.strategy, config);
    // Bot tạo ở đây luôn là bot tiền thật (bot paper tạo từ AI Desk): kiểm tổng vị thế tối đa theo sổ lệnh (#590).
    await assertDepthFits(deps, body.strategy, config);
    owner = { venue: Venue.sodex, sodexAccountId: a.id, ondoAccountId: null };
  }
  const req = requirementOf(body.strategy, config);
  const bot = await deps.db.transaction(async (tx) => {
    const [b] = await tx
      .insert(bots)
      .values({
        userId,
        ...owner,
        strategy: body.strategy,
        market: req.market,
        engine: req.engine,
        name: body.name,
        state: BotState.draft,
      })
      .returning();
    if (b === undefined) throw new AppError(ErrorCode.internal, "Could not create bot.");
    const [v] = await tx
      .insert(botVersions)
      .values({
        botId: b.id,
        version: 1,
        config,
        paramSource: body.paramSource,
        aiSuggestionId: body.aiSuggestionId ?? null,
        status: "active",
        appliedAt: new Date(),
      })
      .returning();
    const [updated] = await tx
      .update(bots)
      .set({ activeVersionId: v?.id ?? null })
      .where(eq(bots.id, b.id))
      .returning();
    return updated ?? b;
  });
  await audit(deps.db, { userId, action: AuditAction.botCreated, target: bot.id, ip });
  return summary(bot, 1, null);
}

export async function listBots(
  deps: BotDeps,
  userId: string,
  withArchived = false,
): Promise<BotSummary[]> {
  const rows = await deps.db
    .select({
      bot: bots,
      version: botVersions.version,
      state: botRuntime.state,
      // Cấu hình đang chạy; draft chưa có version active thì lấy version mới nhất.
      config: sql<unknown>`coalesce(${botVersions.config}, (select bv.config from bot_versions bv where bv.bot_id = ${bots.id} order by bv.version desc limit 1))`,
      fills: sql<number>`(select count(*)::int from orders o where o.bot_id = ${bots.id} and o.status in ('filled', 'partially_filled'))`,
    })
    .from(bots)
    .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
    .leftJoin(botRuntime, eq(botRuntime.botId, bots.id))
    .where(
      and(eq(bots.userId, userId), withArchived ? undefined : sql`${bots.state} <> 'archived'`),
    )
    .orderBy(desc(bots.updatedAt));
  const marks: Record<string, string> = await botMarks(
    deps.prices,
    rows.map((r) => ({
      venue: r.bot.venue,
      markets: priceMarketsOf(r.bot.market, r.bot.strategy, r.config),
      ondoMarkets: ondoPriceMarketsOf(r.bot.strategy, r.config),
    })),
  ).catch(() => ({}));
  const details = await stopDetailsOf(
    deps.db,
    rows.map((r) => r.bot),
  );
  return rows.map((r) =>
    summary(r.bot, r.version, r.state, r.config, r.fills, marks, details.get(r.bot.id) ?? null),
  );
}

// Công thức chi phí / $1M nằm ở `@drift/strategies` (run-facts.ts) để tin Telegram khi bot dừng (#566) dùng chung; giữ
// export ở đây cho các module api đang import từ file này.
export { botCostPerMillion, netCostPerMillion };

/**
 * Chi phí trên mỗi 1 triệu USD khối lượng của mọi bot Market Making và Volume Farm của một user, theo id bot. Cùng nguồn
 * (state runtime) và cùng công thức với trang bot (`vmStats`, `farmStats`), đọc một lần cho cả user. Bot chưa có state
 * không nằm trong map.
 */
export async function costPerMillionByBot(
  db: Db,
  userId: string,
): Promise<Map<string, string | null>> {
  const rows = await db
    .select({ botId: botRuntime.botId, state: botRuntime.state, strategy: bots.strategy })
    .from(botRuntime)
    .innerJoin(bots, eq(bots.id, botRuntime.botId))
    .where(
      and(
        eq(bots.userId, userId),
        inArray(bots.strategy, [Strategy.volumeMaker, Strategy.volumeFarm]),
      ),
    );
  return new Map(
    rows.map(
      (r) =>
        [
          r.botId,
          r.strategy === Strategy.volumeMaker
            ? costPerMillion(r.state as VolumeMakerState)
            : farmCostPerMillion(r.state as VolumeFarmState),
        ] as const,
    ),
  );
}

async function vmStats(
  deps: BotDeps,
  botId: string,
  strategy: string,
  config: unknown,
  state: unknown,
  /** Lúc version đang chạy bắt đầu: state của engine (phiên) tính từ đây, builder fee cũng cộng từ đây. */
  sessionFrom: Date,
): Promise<BotDetail["volumeMaker"]> {
  if (state === null || config === null) return null;
  if (strategy === Strategy.poolMaker) return poolStats(deps, botId, config, state, sessionFrom);
  if (strategy !== Strategy.volumeMaker) return null;
  const c = config as { volumeTarget?: string; costBudget: string };
  const st = state as VolumeMakerState;
  // Cơ cấu chi phí (DEC-136): builder fee của phiên lấy từ fill thật của bot.
  const [bf] = await deps.db
    .select({ builder: sql<string>`coalesce(sum(${venueFills.builderFee}), 0)::text` })
    .from(venueFills)
    .innerJoin(orders, eq(orders.id, venueFills.orderId))
    .where(and(eq(orders.botId, botId), gte(venueFills.filledAt, sessionFrom)));
  const l = st.ledger;
  const builder = Decimal.min(dec(l.fees), dec(bf?.builder ?? "0"));
  const openPnl = st.mid === null ? dec("0") : dec(l.position).mul(dec(st.mid).sub(l.avgCost));
  const breakdown = {
    sodexFees: Decimal.max(0, dec(l.fees).sub(builder)).toDecimalPlaces(4).toString(),
    builderFees: builder.toDecimalPlaces(4).toString(),
    pricePnl: dec(l.realized).toDecimalPlaces(4).toString(),
    openPnl: openPnl.toDecimalPlaces(4).toString(),
    funding: dec(l.funding).toDecimalPlaces(4).toString(),
  };
  return {
    ...breakdown,
    volume: st.volume,
    volumeTarget: c.volumeTarget ?? null,
    cost: costUsed(st).toDecimalPlaces(4).toString(),
    costBudget: c.costBudget,
    costPerMillion: costPerMillion(st),
    makerSharePct: dec(st.volume).isZero()
      ? null
      : dec(st.makerVolume).div(st.volume).mul(100).toDecimalPlaces(2).toString(),
    inventory: st.ledger.position,
    selfTradeBlocked: st.selfTradeBlocked,
  };
}

/**
 * Pool Bot (#758): cùng khối số liệu với Market Making (`volumeMaker` của bot detail, MCP `get_bot`) để Trading Agent và
 * MCP dùng chung. Ondo không có builder fee (DEC-423): `builderFees` là phần builder fee thật của fill (luôn 0 trên Ondo),
 * `sodexFees` là phí sàn. Không có mục tiêu khối lượng (`volumeTarget` null); Pool Bot không chặn self-trade nên
 * `selfTradeBlocked` = 0 (P3 ẩn dòng này với Pool Bot). Lãi lỗ chưa chốt theo giá giữa sổ trong state (thiếu = giá khớp).
 */
async function poolStats(
  deps: BotDeps,
  botId: string,
  config: unknown,
  state: unknown,
  sessionFrom: Date,
): Promise<BotDetail["volumeMaker"]> {
  const c = config as { costBudget: string };
  const st = state as PoolMakerState;
  const [bf] = await deps.db
    .select({ builder: sql<string>`coalesce(sum(${venueFills.builderFee}), 0)::text` })
    .from(venueFills)
    .innerJoin(orders, eq(orders.id, venueFills.orderId))
    .where(and(eq(orders.botId, botId), gte(venueFills.filledAt, sessionFrom)));
  const l = st.ledger;
  const builder = Decimal.min(dec(l.fees), dec(bf?.builder ?? "0"));
  const b = st.book;
  const mark =
    b !== null && dec(b.bid).gt(0) && dec(b.bid).lt(b.ask)
      ? dec(b.bid).add(b.ask).div(2)
      : st.last === null
        ? null
        : dec(st.last);
  const openPnl = mark === null ? dec("0") : dec(l.position).mul(mark.sub(l.avgCost));
  const cost = poolCostUsed(st);
  return {
    sodexFees: Decimal.max(0, dec(l.fees).sub(builder)).toDecimalPlaces(4).toString(),
    builderFees: builder.toDecimalPlaces(4).toString(),
    pricePnl: dec(l.realized).toDecimalPlaces(4).toString(),
    openPnl: openPnl.toDecimalPlaces(4).toString(),
    funding: dec(l.funding).toDecimalPlaces(4).toString(),
    volume: st.volume,
    volumeTarget: null,
    cost: cost.toDecimalPlaces(4).toString(),
    costBudget: c.costBudget,
    costPerMillion: dec(st.volume).isZero()
      ? null
      : cost.div(st.volume).mul(1_000_000).toDecimalPlaces(2).toString(),
    makerSharePct: dec(st.volume).isZero()
      ? null
      : dec(st.makerVolume).div(st.volume).mul(100).toDecimalPlaces(2).toString(),
    inventory: l.position,
    selfTradeBlocked: 0,
  };
}

/** Khối lượng theo kỳ của Volume Farm (DEC-83), tính trên fill thật của bot. */
async function vfStats(
  deps: BotDeps,
  botId: string,
  config: unknown,
  state: unknown,
  /** Lúc version đang chạy bắt đầu: phiên (state engine) tính từ đây, builder fee cũng cộng từ đây. */
  sessionFrom: Date,
  /** Vị thế thật lệch sổ cái: không hiện số lấy từ sổ cái (quy tắc 1.8). */
  mismatch = false,
): Promise<BotDetail["volumeFarm"]> {
  if (config === null) return null;
  const now = deps.now();
  const since = (ms: number) => new Date(now.getTime() - ms);
  const notional = sql`${venueFills.price} * ${venueFills.size}`;
  const sumSince = (from: Date) =>
    sql<string>`coalesce(sum(${notional}) filter (where ${venueFills.filledAt} >= ${from.toISOString()}::timestamptz), 0)::text`;
  const [v] = await deps.db
    .select({
      h1: sumSince(since(3_600_000)),
      h24: sumSince(since(86_400_000)),
      d7: sumSince(since(7 * 86_400_000)),
      total: sql<string>`coalesce(sum(${notional}), 0)::text`,
      maker: sql<string>`coalesce(sum(${notional}) filter (where ${venueFills.isMaker}), 0)::text`,
      builder: sql<string>`coalesce(sum(${venueFills.builderFee}) filter (where ${venueFills.filledAt} >= ${sessionFrom.toISOString()}::timestamptz), 0)::text`,
    })
    .from(venueFills)
    .innerJoin(orders, eq(orders.id, venueFills.orderId))
    .where(eq(orders.botId, botId));
  const st = (state ?? volumeFarm.initialState(config as never)) as VolumeFarmState;
  const net = farmNet(st);
  const volume = dec(st.volume);
  const total = dec(v?.total ?? "0");
  const money = (x: string | undefined) =>
    dec(x ?? "0")
      .toDecimalPlaces(2)
      .toString();
  return {
    session: {
      volume: volume.toDecimalPlaces(2).toString(),
      trades: st.trades,
      wins: st.wins,
      winRatePct:
        st.trades === 0
          ? null
          : dec(String(st.wins)).div(st.trades).mul(100).toDecimalPlaces(1).toString(),
      fees: dec(st.ledger.fees).toDecimalPlaces(4).toString(),
      // Builder fee nằm sẵn trong fee của mỗi fill (SODEX.md 5.3): tách ra, không cộng thêm.
      sodexFees: Decimal.max(0, dec(st.ledger.fees).sub(v?.builder ?? "0"))
        .toDecimalPlaces(4)
        .toString(),
      builderFees: dec(v?.builder ?? "0")
        .toDecimalPlaces(4)
        .toString(),
      pricePnl: mismatch ? null : dec(st.ledger.realized).toDecimalPlaces(4).toString(),
      funding: dec(st.ledger.funding).toDecimalPlaces(4).toString(),
      net: mismatch ? null : net.toDecimalPlaces(4).toString(),
      costPerMillion: farmCostPerMillion(st),
    },
    volume1h: money(v?.h1),
    volume24h: money(v?.h24),
    volume7d: money(v?.d7),
    volumeTotal: money(v?.total),
    makerSharePct: total.isZero()
      ? null
      : dec(v?.maker ?? "0")
          .div(total)
          .mul(100)
          .toDecimalPlaces(1)
          .toString(),
    volumeTarget: (config as { volumeTarget?: string }).volumeTarget ?? null,
    position: mismatch ? null : st.ledger.position,
  };
}

/** Lệnh vào của Volume Farm: `vf:<lượt>:in:<số lần chưa khớp liên tiếp trước nó>` (DEC-300). */
const ENTRY_TAG = /^vf:\d+:in:(\d+)$/;

/** clOrdID của các lệnh một event quyết định đã đặt (`payload.orders`, BD-02); event cũ không có → []. */
function eventOrders(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null || !("orders" in payload)) return [];
  const list = payload.orders;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
}

export async function botDetail(deps: BotDeps, userId: string, botId: string): Promise<BotDetail> {
  const b = await ownBot(deps.db, userId, botId);
  const versions = await deps.db
    .select()
    .from(botVersions)
    .where(eq(botVersions.botId, botId))
    .orderBy(desc(botVersions.version));
  const events = await deps.db
    .select()
    .from(botEvents)
    .where(eq(botEvents.botId, botId))
    .orderBy(desc(botEvents.occurredAt))
    .limit(50);
  const [runtime] = await deps.db
    .select()
    .from(botRuntime)
    .where(eq(botRuntime.botId, botId))
    .limit(1);
  // Runtime cần mốc "Running" gần nhất; bot ghi nhiều sự kiện (Volume Farm) đẩy mốc này ra khỏi 50 sự kiện ở trên.
  // BD-06: bot đã dừng cũng có Runtime của lần chạy gần nhất (từ "Running" tới "Stopped" sau đó).
  const [since] =
    b.state === BotState.running || b.state === BotState.stopped || b.state === BotState.archived
      ? await deps.db
          .select({ at: botEvents.occurredAt })
          .from(botEvents)
          .where(
            and(
              eq(botEvents.botId, botId),
              eq(botEvents.type, "state"),
              eq(botEvents.decision, "Running"),
            ),
          )
          .orderBy(desc(botEvents.occurredAt))
          .limit(1)
      : [];
  // BD-02: kết quả của quyết định theo trạng thái thật của các lệnh nó đặt (clOrdID engine gắn vào event).
  const placedIds = [...new Set(events.flatMap((e) => eventOrders(e.payload)))];
  const placedRows =
    placedIds.length === 0
      ? []
      : await deps.db
          .select({
            clOrdId: orders.clOrdId,
            status: orders.status,
            filledSize: orders.filledSize,
            tag: orders.tag,
            rejectCode: orders.rejectCode,
            avgPrice: orders.avgPrice,
          })
          .from(orders)
          // (account, clOrdID) đi qua index orders_account_cl_ord_key; trang này poll mỗi 5 s.
          .where(
            and(
              // Bot Ondo: lệnh nằm theo `ondo_account_id` (#675, DEC-422). Bot `multi` (H6f #731): lệnh leg SoDEX theo
              // `sodex_account_id`, lệnh leg Ondo theo `ondo_account_id`.
              b.venue === BotVenue.multi
                ? or(
                    eq(orders.sodexAccountId, b.sodexAccountId ?? ""),
                    eq(orders.ondoAccountId, b.ondoAccountId ?? ""),
                  )
                : b.sodexAccountId === null
                  ? eq(orders.ondoAccountId, b.ondoAccountId ?? "")
                  : eq(orders.sodexAccountId, b.sodexAccountId),
              inArray(orders.clOrdId, placedIds),
              eq(orders.botId, botId),
            ),
          );
  const placedBy = new Map(placedRows.map((o) => [o.clOrdId, o]));
  const outcomeOf = (payload: unknown) => {
    const ids = eventOrders(payload);
    // Lệnh không còn trong DB (bị chặn trước khi lưu, hoặc hoàn tác) không được tính như đã khớp đủ.
    const found = ids.flatMap((id) => {
      const o = placedBy.get(id);
      return o === undefined ? [] : [o];
    });
    const outcome = decisionOutcome(found, ids.length);
    const order = outcomeOrder(found, outcome);
    const rep = order === null ? undefined : placedBy.get(order);
    // Lần thử vào lệnh Volume Farm (DEC-307): quyết định đặt đúng một lệnh vào `vf:<n>:in:<k>`.
    const only = ids.length === 1 && found.length === 1 ? found[0] : undefined;
    const k = only === undefined ? undefined : ENTRY_TAG.exec(only.tag)?.[1];
    return {
      outcome,
      order,
      entryTry: k === undefined ? null : Number(k),
      rejectCode: rep?.status === "rejected" ? rep.rejectCode : null,
      fillPrice: rep?.avgPrice != null && dec(rep.filledSize).gt(0) ? rep.avgPrice : null,
    };
  };
  const [until] =
    since !== undefined && b.state !== BotState.running
      ? await deps.db
          .select({ at: botEvents.occurredAt })
          .from(botEvents)
          .where(
            and(
              eq(botEvents.botId, botId),
              eq(botEvents.type, "state"),
              // Lần chạy kết thúc ở lần dừng đầu tiên sau "Running": pause, đang dừng hoặc đã dừng.
              inArray(botEvents.decision, ["Paused", "Stopping", "Stopped"]),
              gte(botEvents.occurredAt, since.at),
            ),
          )
          .orderBy(botEvents.occurredAt)
          .limit(1)
      : [];
  const [open] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(orders)
    .where(and(eq(orders.botId, botId), inArray(orders.status, ["open", "partially_filled"])));
  // #527: lệnh đang mở duy nhất (cho dòng "Buy … USDC at …" khi bot còn phẳng); đọc tối đa 2 dòng.
  const openRows =
    (open?.n ?? 0) === 1
      ? await deps.db
          .select({
            side: orders.side,
            price: orders.price,
            size: orders.size,
            filledSize: orders.filledSize,
          })
          .from(orders)
          .where(and(eq(orders.botId, botId), inArray(orders.status, ["open", "partially_filled"])))
          .limit(2)
      : [];
  const [filled] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(orders)
    .where(and(eq(orders.botId, botId), inArray(orders.status, ["filled", "partially_filled"])));
  // BD-05: lệnh bị từ chối trong 24 giờ qua. "Refused by SoDEX" = mọi mã trừ post-only (SoDEX, Ondo) / chặn tự khớp (bình thường) và
  // giới hạn rủi ro của DeskLabs (đếm riêng, không tới SoDEX); mã trống hoặc mã mới cũng tính là bị SoDEX từ chối.
  const [refused] = await deps.db
    .select({
      n: sql<number>`count(*) filter (where coalesce(${orders.rejectCode}, '') not in (${NORMAL_REJECT_CODES.postOnly}, ${NORMAL_REJECT_CODES.ondoPostOnly}, ${NORMAL_REJECT_CODES.selfTrade}, ${RISK_LIMIT_REJECT_CODE}))::int`,
      risk: sql<number>`count(*) filter (where ${orders.rejectCode} = ${RISK_LIMIT_REJECT_CODE})::int`,
    })
    .from(orders)
    .where(
      and(
        eq(orders.botId, botId),
        eq(orders.status, "rejected"),
        gte(orders.createdAt, new Date(deps.now().getTime() - 86_400_000)),
      ),
    );
  const active = versions.find((v) => v.id === b.activeVersionId);
  const marks: Record<string, string> = await botMarks(deps.prices, [
    {
      venue: b.venue,
      markets: priceMarketsOf(b.market, b.strategy, active?.config ?? null),
      ondoMarkets: ondoPriceMarketsOf(b.strategy, active?.config ?? null),
    },
  ]).catch(() => ({}));
  const pos = positionOf(
    b.strategy,
    runtime?.state ?? null,
    marks,
    b.market,
    b.state,
    hasPositionMismatch(b),
  );
  const only = openRows.length === 1 ? openRows[0] : undefined;
  const pendingOrder =
    pos.shown && pos.position === null && only !== undefined && only.price !== null
      ? {
          side: only.side,
          value: dec(only.price).mul(dec(only.size).sub(only.filledSize)).toString(),
          price: dec(only.price).toString(),
        }
      : null;
  return {
    // Cùng công thức vốn với danh sách (`GET /bots`), để hai endpoint thống nhất (UI_REVIEW F7).
    bot: summary(
      b,
      active?.version ?? null,
      runtime?.state ?? null,
      active?.config ?? null,
      filled?.n ?? 0,
      marks,
      (await stopDetailsOf(deps.db, [b])).get(b.id) ?? null,
    ),
    versions: versions.map((v) => ({
      id: v.id,
      version: v.version,
      config: v.config as Record<string, unknown>,
      paramSource: v.paramSource,
      status: v.status,
      createdAt: iso(v.createdAt),
      appliedAt: v.appliedAt === null ? null : iso(v.appliedAt),
    })),
    events: events.map((e) => ({
      id: e.id,
      type: e.type,
      decision: decisionDisplayName(e.decision),
      why: e.why,
      result: e.result,
      ...outcomeOf(e.payload),
      occurredAt: iso(e.occurredAt),
    })),
    openOrders: open?.n ?? 0,
    positionShown: pos.shown,
    position: pos.position,
    pendingOrder,
    hold: holdOf(b.strategy, runtime?.state ?? null, b.state),
    serverTime: iso(deps.now()),
    refusedRecently: refused?.n ?? 0,
    blockedByRiskRecently: refused?.risk ?? 0,
    // Bot đã dừng mà không có sự kiện "Stopped" (dừng trước khi engine ghi sự kiện này) thì không có Runtime.
    runningSince:
      since === undefined || (b.state !== BotState.running && until === undefined)
        ? null
        : iso(since.at),
    runningUntil: until === undefined ? null : iso(until.at),
    volumeMaker: await vmStats(
      deps,
      botId,
      b.strategy,
      active?.config ?? null,
      runtime?.state ?? null,
      active?.appliedAt ?? active?.createdAt ?? b.createdAt,
    ),
    volumeFarm:
      b.strategy === Strategy.volumeFarm
        ? await vfStats(
            deps,
            botId,
            active?.config ?? null,
            runtime?.state ?? null,
            active?.appliedAt ?? active?.createdAt ?? b.createdAt,
            hasPositionMismatch(b),
          )
        : null,
    adaptiveDca: adcaStats(
      b.strategy,
      active?.config ?? null,
      runtime?.state ?? null,
      hasPositionMismatch(b),
    ),
    initialBuy: initialBuyOf(b.strategy, active?.config ?? null, runtime?.state ?? null),
  };
}

/**
 * Rebalancing đang mua dần (Initial buy · Over N hours, DEC-222): số phần đã mua / tổng số
 * phần, cho dòng "Initial buy: {done} of {total} parts" ở Trading Agent. Chiến lược khác, All now, hay đã xong thì null.
 */
function initialBuyOf(strategy: string, config: unknown, state: unknown): BotDetail["initialBuy"] {
  if (strategy !== Strategy.rebalancing || config === null || state === null) return null;
  const c = rebalancingSchema.safeParse(config);
  if (!c.success) return null;
  return initialBuyProgress(
    c.data,
    state as { building?: { startedAt: number; part: number } | null },
  );
}

/** Chỉ số AI Adaptive DCA từ state của engine (DEC-107); chưa chạy thì null. */
function adcaStats(
  strategy: string,
  config: unknown,
  state: unknown,
  mismatch = false,
): BotDetail["adaptiveDca"] {
  if (strategy !== Strategy.adaptiveDca || state === null || config === null) return null;
  const c = config as { maxSafetyOrders?: number; maxExposure?: string };
  const st = state as Partial<AdaptiveDcaState>;
  if (st.ledger === undefined) return null;
  return {
    regime: st.regime ?? "UNKNOWN",
    atr: st.atr ?? null,
    rsi: st.rsi === null || st.rsi === undefined ? null : st.rsi.toFixed(1),
    decision: st.decision ?? "continue",
    phase: st.phase ?? "idle",
    extraBuys: st.safetiesFilled ?? 0,
    maxExtraBuys: c.maxSafetyOrders ?? 0,
    exposure: mismatch
      ? null
      : dec(st.ledger.position).abs().mul(st.ledger.avgCost).toDecimalPlaces(2).toString(),
    maxExposure: c.maxExposure ?? "0",
    cycles: st.completedCycles ?? 0,
    exits: st.exits ?? 0,
  };
}

export async function rulesFor(deps: BotDeps, market: string): Promise<MarketRules | undefined> {
  const [spot, perps] = await Promise.all([
    deps.rest.getSpotSymbols(),
    deps.rest.getPerpsSymbols(),
  ]);
  const s = spot.find((x) => x.name === market) ?? perps.find((x) => x.name === market);
  return s === undefined
    ? undefined
    : {
        tickSize: s.tickSize,
        stepSize: s.stepSize,
        minQuantity: s.minQuantity,
        minNotional: s.minNotional,
      };
}

/** "Before it starts" (SCREENS.md mục 8.2): mọi mục đạt thì Start mới bật. */
export async function startChecks(
  deps: BotDeps,
  userId: string,
  botId: string,
): Promise<StartChecks> {
  const b = await ownBot(deps.db, userId, botId);
  const [version] = await deps.db
    .select()
    .from(botVersions)
    .where(eq(botVersions.id, b.activeVersionId ?? ""))
    .limit(1);
  // Bot Ondo (#677): kiểm tra riêng, không đọc SoDEX.
  if (b.venue === Venue.ondo) {
    if (version === undefined) throw new AppError(ErrorCode.botNotFound, "Bot not found.");
    return ondoStartChecks(
      deps.db,
      deps.ondo,
      b,
      version.config as Record<string, unknown>,
      deps.now().getTime(),
    );
  }
  const [a] = await deps.db
    .select()
    .from(sodexAccounts)
    .where(eq(sodexAccounts.id, sodexAccountIdOf(b)))
    .limit(1);
  if (version === undefined || a === undefined)
    throw new AppError(ErrorCode.botNotFound, "Bot not found.");
  const config = version.config as Record<string, unknown>;
  const sodex = await checksFor(deps, userId, a, b.strategy, config, b.id);
  // Bot `multi` (H6d #729, màn B): thêm kiểm tra leg Ondo (key, min order, giá mới), gộp theo từng mục.
  if (b.venue !== BotVenue.multi) return sodex;
  // Key Ondo phải còn ghim vào account SoDEX của bot (S2), không thì mục key ✕.
  const [pin] = await deps.db
    .select({ id: ondoAccounts.shardSodexAccountId })
    .from(ondoAccounts)
    .where(eq(ondoAccounts.id, b.ondoAccountId ?? ""))
    .limit(1);
  const linked = pin?.id === a.id ? b.ondoAccountId : null;
  return mergeStartChecks(
    sodex,
    await ondoStartChecks(
      deps.db,
      deps.ondo,
      { strategy: b.strategy, ondoAccountId: linked },
      config,
      deps.now().getTime(),
    ),
  );
}

/**
 * Dry run cho form chưa lưu (UI_REVIEW H2): cùng logic với draft đã lưu, không ghi DB. Config phải hợp lệ
 * theo zod schema của chiến lược (lỗi field trả như khi lưu).
 */
export async function dryRunChecks(
  deps: BotDeps,
  userId: string,
  body: { strategy: string; config: unknown; venue?: Venue | undefined },
): Promise<StartChecks> {
  await assertStrategyAvailable(
    deps.db,
    userId,
    body.strategy,
    deps.hedgeEnabled,
    deps.poolEnabled,
  );
  assertPoolVenue(body.strategy, body.venue ?? Venue.sodex);
  if (body.venue === Venue.ondo) {
    // Bot Ondo (#678): cùng kiểm tra với lúc tạo (DEC-423), rồi "Before it starts" của Ondo. Chưa có key thì mục key ✕.
    const ondo = await assertOndoAvailable(deps.db, deps.ondo, userId);
    assertOndoStrategy(body.strategy);
    const config = parseConfig(body.strategy, newBotDefaults(body.strategy, body.config));
    if (body.strategy === Strategy.hedge) assertHedgePhase(config, Venue.ondo);
    await assertOndoConfig(ondo, body.strategy, config, deps.now().getTime());
    await assertOndoMarketFree(
      deps.db,
      ondoMarketsOf(body.strategy, requirementOf(body.strategy, config).market, config),
      null,
    );
    const oa = await activeOndoAccount(deps.db, userId).catch(() => null);
    const b = { strategy: body.strategy, ondoAccountId: oa?.id ?? null };
    return ondoStartChecks(deps.db, ondo, b, config, deps.now().getTime());
  }
  const a = await account(deps.db, userId);
  const config = parseConfig(body.strategy, newBotDefaults(body.strategy, body.config));
  if (isTwoExchanges(body.strategy, config)) {
    // Hedge `two_exchanges` (H6d #729): cùng kiểm tra với lúc tạo, trừ key Ondo: chưa có / chưa ghim thì mục key ✕.
    const ondo = await assertOndoAvailable(deps.db, deps.ondo, userId);
    assertHedgePhase(config, BotVenue.multi);
    await assertOndoConfig(ondo, body.strategy, config);
    await assertOndoMarketFree(
      deps.db,
      ondoMarketsOf(body.strategy, requirementOf(body.strategy, config).market, config),
      null,
    );
    const oa = await activeOndoAccount(deps.db, userId).catch(() => null);
    const linked = oa !== null && oa.shardSodexAccountId === a.id ? oa.id : null;
    return mergeStartChecks(
      await checksFor(deps, userId, a, body.strategy, config),
      await ondoStartChecks(
        deps.db,
        ondo,
        { strategy: body.strategy, ondoAccountId: linked },
        config,
        deps.now().getTime(),
      ),
    );
  }
  if (body.strategy === Strategy.hedge) assertHedgePhase(config, Venue.sodex);
  assertNoWeeklyCap(body.strategy, config);
  assertCopyLeader(body.strategy, config, a.address);
  return checksFor(deps, userId, a, body.strategy, config);
}

async function checksFor(
  deps: BotDeps,
  userId: string,
  a: typeof sodexAccounts.$inferSelect,
  strategy: string,
  config: Record<string, unknown>,
  /** Bot đang kiểm tra (bỏ khỏi danh sách bot khác khi xét xung đột đòn bẩy). */
  selfId: string | null = null,
): Promise<StartChecks> {
  const [key] = await deps.db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.sodexAccountId, a.id), eq(apiKeys.status, "active")))
    .orderBy(desc(apiKeys.createdAt))
    .limit(1);
  const b = { strategy };
  const req = requirementOf(b.strategy, config);
  const address = getAddress(a.address);
  const now = deps.now().getTime();

  // Key phải còn hạn **và** signer giải mã được (UI_REVIEW H1): key active nhưng không ký được thì ✕.
  const keyUsable =
    key === undefined || deps.verifyApiKey === undefined ? "ok" : await deps.verifyApiKey(key.id);
  const keyOk = key !== undefined && key.expiresAt.getTime() > now && keyUsable === "ok";
  // Account của chính builder không thu phí của chính mình (DEC-47).
  const exempt = isBuilderAccount(a.sodexAccountId, deps.builderId, deps.builderExempt);
  let feeOk = exempt;
  if (!exempt) {
    try {
      feeOk = readDriftApproval(
        await deps.rest.getBuilderApprovals(address),
        deps.builderId,
      ).approved;
    } catch {
      feeOk = false;
    }
  }
  // Perps: margin dùng được theo margin mode của bot (UI_REVIEW I3, DEC-58): Cross → `am` (đã haircut theo
  // collateral ratio), Isolated → `ami` (chỉ USDC). Không so với `av` (chưa haircut).
  const specs = leverageSpecsOf(b.strategy, req.market, config);
  const spec = specs[0] ?? null;
  let perpsState: Awaited<ReturnType<BotDeps["rest"]["getPerpsAccountState"]>> | null = null;
  if (req.engine !== "spot") {
    perpsState = await deps.rest.getPerpsAccountState(address).catch(() => null);
  }
  const usableMargin = (marginMode: "cross" | "isolated") =>
    perpsState === null ? null : marginMode === "isolated" ? perpsState.ami : perpsState.am;
  let balanceOk = false;
  let balanceDetail: string | null = null;
  let balanceData: Record<string, string | null> = { needed: req.capital };
  try {
    if (req.engine === "perps") {
      const usable = usableMargin(spec?.marginMode ?? "cross");
      balanceOk = usable !== null && dec(usable).gte(req.capital);
      balanceDetail = usable;
      balanceData = {
        available: usable,
        needed: req.capital,
        usableMargin: perpsState?.am ?? null,
        isolated: perpsState?.ami ?? null,
        marginMode: spec?.marginMode ?? "cross",
      };
    } else {
      const quote = req.market.split("_")[1] ?? "vUSDC";
      const bal = (await deps.rest.getSpotBalances(address, a.sodexAccountId)).find(
        (x) => x.coin === quote,
      );
      const free = bal === undefined ? null : dec(bal.total).sub(bal.locked).toString();
      balanceOk = free !== null && dec(free).gte(req.capital);
      balanceDetail = free;
      balanceData = { available: free, needed: req.capital };
      if (req.engine === "spot+perps") {
        // Funding Arb: nửa vốn cho chân perp, theo margin mode của chân perp (Cross).
        const usable = usableMargin(spec?.marginMode ?? "cross");
        balanceOk = balanceOk && usable !== null && dec(usable).gte(dec(req.capital).div(2));
      }
    }
  } catch {
    balanceOk = false;
  }

  // Xung đột đòn bẩy theo account + symbol (DEC-58): chặn khi có vị thế với thiết lập khác hoặc bot DRIFT khác
  // dùng cùng symbol với thiết lập khác; chỉ khác cài đặt thì ✓ kèm cảnh báo (UI bắt xác nhận riêng).
  let leverageCheck: StartChecks["checks"][number] | null = null;
  if (spec !== null) {
    const others = await deps.db
      .select({
        id: bots.id,
        name: bots.name,
        strategy: bots.strategy,
        market: bots.market,
        config: botVersions.config,
      })
      .from(bots)
      .innerJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
      .where(
        and(
          eq(bots.sodexAccountId, a.id),
          // Bot paper không đặt đòn bẩy trên SoDEX nên không xung đột với bot thật (DEC-105).
          eq(bots.mode, "live"),
          inArray(bots.state, [
            BotState.starting,
            BotState.running,
            BotState.pausing,
            BotState.paused,
            BotState.resuming,
          ]),
        ),
      );
    const otherSpecs = others
      .filter((o) => o.id !== selfId)
      .flatMap((o) =>
        leverageSpecsOf(o.strategy, o.market, o.config).map((os) => ({ name: o.name, spec: os })),
      );
    if (perpsState === null) {
      leverageCheck = { key: CheckKey.leverageConflict, ok: false, detail: "unavailable" };
    } else {
      // Nhiều symbol (Copy Trade, DEC-163): báo symbol nặng nhất (chặn trước, rồi "changes").
      const state = perpsState;
      const results = specs.map((sp) => ({ sp, c: leverageConflict(sp, state, otherSpecs) }));
      const worst = results.find((x) => x.c.kind === "position" || x.c.kind === "bot") ??
        results.find((x) => x.c.kind === "changes") ??
        results[0] ?? { sp: spec, c: leverageConflict(spec, state, otherSpecs) };
      const c = worst.c;
      const spec_ = worst.sp;
      const base = {
        kind: c.kind,
        market: spec_.market,
        leverage: String(spec_.leverage),
        marginMode: spec_.marginMode,
      };
      leverageCheck = {
        key: CheckKey.leverageConflict,
        ok: c.kind === "none" || c.kind === "changes",
        detail: c.kind,
        data:
          c.kind === "bot"
            ? {
                ...base,
                botName: c.botName,
                currentLeverage: String(c.other.leverage),
                currentMode: c.other.marginMode,
              }
            : c.kind === "none"
              ? base
              : {
                  ...base,
                  currentLeverage: String(c.current.leverage),
                  currentMode: c.current.marginMode,
                },
      };
    }
  }
  const last = await deps.lastPrice(req.market);
  let fresh = last !== null && now - last.at <= PRICE_FRESH_MS;
  // Copy Trade nhiều market (DEC-163): mọi market đều phải có giá mới.
  for (const m of priceMarketsOf(req.market, b.strategy, config).filter((x) => x !== req.market)) {
    const l = await deps.lastPrice(m);
    fresh = fresh && l !== null && now - l.at <= PRICE_FRESH_MS;
  }
  let minOk = false;
  let minData: Record<string, string | null> | undefined;
  const rules = await rulesFor(deps, req.market).catch(() => undefined);
  if (rules !== undefined && last !== null) {
    minOk = meetsMinSize(b.strategy, config, rules, last.price);
    if (!minOk) {
      const d = minSizeDetail(b.strategy, config, rules, last.price);
      minData = {
        smallest: d.smallest,
        required: d.required,
        capitalField: d.capitalField,
        suggestedCapital: d.suggestedCapital,
      };
    }
    // Hedge (DEC-433): một phần phải đạt mức tối thiểu ở cả hai market.
    for (const m of (hedgeSodexMarkets(b.strategy, config) ?? []).filter((x) => x !== req.market)) {
      const [r2, l2] = await Promise.all([
        rulesFor(deps, m).catch(() => undefined),
        deps.lastPrice(m),
      ]);
      const ok = r2 !== undefined && l2 !== null && meetsMinSize(b.strategy, config, r2, l2.price);
      if (!ok && minOk) {
        minOk = false;
        if (r2 !== undefined && l2 !== null) {
          const d = minSizeDetail(b.strategy, config, r2, l2.price);
          minData = {
            smallest: d.smallest,
            required: d.required,
            capitalField: d.capitalField,
            suggestedCapital: d.suggestedCapital,
            market: m,
          };
        }
      }
    }
  }

  const checks = [
    {
      key: CheckKey.apiKey,
      ok: keyOk,
      detail: keyUsable !== "ok" ? keyUsable : key === undefined ? null : iso(key.expiresAt),
    },
    { key: CheckKey.builderFee, ok: feeOk, detail: exempt ? "exempt" : null },
    { key: CheckKey.balance, ok: balanceOk, detail: balanceDetail, data: balanceData },
    {
      key: CheckKey.minSize,
      ok: minOk,
      detail: null,
      ...(minData === undefined ? {} : { data: minData }),
    },
    // Giới hạn rủi ro của account đặt ở Risk Center (P10); chưa có giới hạn nào thì không chặn.
    { key: CheckKey.riskLimits, ok: true, detail: null },
    {
      key: CheckKey.freshPrice,
      ok: fresh,
      detail: last === null ? null : new Date(last.at).toISOString(),
    },
    ...(leverageCheck === null ? [] : [leverageCheck]),
  ];
  return { checks, allOk: checks.every((c) => c.ok) };
}

export async function command(
  deps: BotDeps,
  userId: string,
  botId: string,
  cmd: BotCommand,
  extra?: Partial<typeof bots.$inferInsert>,
  /** Chạy dưới khoá dòng bot, sau khi state machine cho phép và trước khi ghi state mới (#318). */
  underLock?: (tx: DbTx, b: typeof bots.$inferSelect) => Promise<void>,
) {
  return deps.db.transaction(async (tx) => {
    const [b] = await tx
      .select()
      .from(bots)
      .where(and(eq(bots.id, botId), eq(bots.userId, userId)))
      .for("update");
    if (b === undefined) throw new AppError(ErrorCode.botNotFound, "Bot not found.");
    const next = applyCommand(b.state, cmd);
    if (next === null)
      throw new AppError(ErrorCode.botStateConflict, "Action not allowed in this state.", {
        state: b.state,
      });
    if (underLock !== undefined) await underLock(tx, b);
    const [u] = await tx
      .update(bots)
      .set({ state: next, ...extra })
      .where(eq(bots.id, botId))
      .returning();
    await tx.insert(outbox).values({
      topic: `user.${b.sodexAccountId ?? b.ondoAccountId ?? ""}.bot`,
      payload: { botId, state: next },
    });
    // Mọi kiểm tra đã qua; từ COMMIT trở đi state mới (và event cho engine) có thể đã ghi (#316).
    markSideEffect();
    return u ?? b;
  });
}

export async function startBot(
  deps: BotDeps,
  userId: string,
  botId: string,
  input: { twoFactorCode?: string | undefined; acknowledged?: boolean | undefined },
  ip: string | null,
  sessionId?: string,
): Promise<BotSummary> {
  // Bot paper chỉ chạy từ AI Desk; luồng Start (2FA + kiểm tra tiền thật) chỉ dành cho bot thật (DEC-105).
  const first = await ownBot(deps.db, userId, botId);
  if (first.mode === "paper")
    throw new AppError(ErrorCode.botStateConflict, "Fake-money tests start from AI Desk.");
  // DEC-412 / DEC-415: Start again bot Rebalancing đã dừng = chạy tiếp như Resume; kiểm tra sớm trước 2FA, kèm số dư Spot
  // thật (đọc SoDEX ngoài transaction). Kiểm lại dưới khoá dòng bot bên dưới.
  const real =
    first.state === BotState.stopped && first.strategy === Strategy.rebalancing
      ? await rebalancingStartAgainPrecheck(deps, first)
      : null;
  // 2FA chỉ hỏi khi người dùng đã bật, và không hỏi lại trong 2 giờ trên cùng phiên (DEC-115).
  await verifyTwoFactor(
    deps,
    userId,
    input.twoFactorCode,
    ip,
    sessionId === undefined ? {} : { sessionId },
  );
  if (input.acknowledged !== true)
    throw new AppError(ErrorCode.validationFailed, "Confirm before starting.", {
      fieldErrors: { acknowledged: ["required"] },
    });
  // Bot `multi` (H6d #729): key Ondo còn active và vẫn ghim vào account SoDEX của bot, market Ondo còn trống. Kiểm trước
  // checks để key chưa ghim báo `ONDO_NOT_LINKED` thay vì "Start checks failed".
  const pre = await ownBot(deps.db, userId, botId);
  if (pre.venue === BotVenue.multi) await assertMultiRunnable(deps.db, deps.ondo, userId, pre);
  const checks = await startChecks(deps, userId, botId);
  if (!checks.allOk) {
    const failed = checks.checks.filter((c) => !c.ok).map((c) => c.key);
    if (failed.includes(CheckKey.builderFee))
      throw new AppError(ErrorCode.builderFeeNotApproved, "Builder fee is not approved.", {
        failed,
      });
    if (failed.includes(CheckKey.minSize))
      throw new AppError(ErrorCode.orderBelowMinSize, "An order is below SoDEX minimum size.", {
        failed,
      });
    throw new AppError(ErrorCode.validationFailed, "Start checks failed.", { failed });
  }
  const own = await ownBot(deps.db, userId, botId);
  // Team đã tắt chiến lược cho tài khoản: báo rõ, không để bot kẹt Starting (engine không nạp).
  await assertStrategyRunnable(deps.db, userId, own.strategy, deps.hedgeEnabled, deps.poolEnabled);
  // Bot Ondo (#677): công tắc + role team, key còn active, market Ondo chưa có bot team khác (kiểm lại dưới khoá).
  if (own.venue === Venue.ondo) await assertOndoRunnable(deps.db, deps.ondo, userId, own);
  // Draft lưu trước khi có quy tắc này vẫn bị chặn lúc Start.
  const [active] = await deps.db
    .select({ config: botVersions.config })
    .from(botVersions)
    .where(eq(botVersions.id, own.activeVersionId ?? ""))
    .limit(1);
  if (active !== undefined) assertFarmStop(own.strategy, active.config as Record<string, unknown>);
  await assertCopyMarketFree(deps, own);
  if (own.strategy === Strategy.copyTrade && own.mode === "live" && active !== undefined)
    await assertCopyLeaderReady(deps, active.config as Record<string, unknown>);
  // Dưới khoá dòng bot (#318): hai lần Start với hai Idempotency-Key khác nhau chỉ một lần qua state machine, nên chỉ
  // một version chạy mới. Khoá theo account để hai bot copy cùng market không cùng qua kiểm tra trùng market.
  const b = await command(
    deps,
    userId,
    botId,
    BotCommand.start,
    { reasonCode: null },
    async (tx, locked) => {
      if (locked.mode === "live") {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`bot_start:${locked.sodexAccountId ?? locked.ondoAccountId ?? ""}`}))`,
        );
        await assertCopyMarketFree({ db: tx }, locked);
      }
      if (locked.venue === Venue.ondo || locked.venue === BotVenue.multi) {
        const markets = await ondoBotMarkets(tx, locked);
        await lockOndoMarket(tx, markets);
        await assertOndoMarketFree(tx, markets, locked.id);
      }
      if (locked.state === BotState.stopped) {
        const last =
          locked.strategy === Strategy.rebalancing
            ? await rebalancingStartAgainLocked(tx, locked, real)
            : null;
        const next = await newRunVersion(deps, tx, botId);
        // DEC-415: state đã gieo ghi vào `bot_runtime` với version mới trong CÙNG transaction, để engine nạp nó như state
        // đã lưu thường (pause trước bước đầu, engine khởi động lại: không bao giờ dựng lại `initialState` và mua lại rổ).
        if (last !== null)
          await tx
            .update(botRuntime)
            .set({
              versionId: next.id,
              state: continueRebalancingRun(rebalancingSchema.parse(next.config), last),
              leverageDone: null,
              updatedAt: deps.now(),
            })
            .where(eq(botRuntime.botId, botId));
      }
    },
  );
  await audit(deps.db, { userId, action: AuditAction.botStarted, target: botId, ip });
  return summary(b, null, null);
}

export async function pauseBot(deps: BotDeps, userId: string, botId: string): Promise<BotSummary> {
  return summary(await command(deps, userId, botId, BotCommand.pause), null, null);
}

/** Resume chỉ khi lý do pause đã hết (DOMAIN.md mục 7.2). */
export async function resumeBot(deps: BotDeps, userId: string, botId: string): Promise<BotSummary> {
  const b = await ownBot(deps.db, userId, botId);
  // Team đã tắt chiến lược cho tài khoản: báo rõ, không để bot kẹt Resuming (engine không nạp).
  await assertStrategyRunnable(deps.db, userId, b.strategy, deps.hedgeEnabled, deps.poolEnabled);
  if (b.venue === Venue.ondo) {
    // Bot Ondo (#677): key bị xoá (`API_KEY_DELETED`) thì `assertOndoRunnable` báo `ONDO_NOT_CONNECTED`.
    await assertOndoRunnable(deps.db, deps.ondo, userId, b);
    if (await weeklyCapStillApplies(deps.db, b, deps.now().getTime()))
      throw new AppError(ErrorCode.botStateConflict, "The reason for the pause still applies.", {
        reasonCode: b.reasonCode,
      });
    return summary(
      await command(
        deps,
        userId,
        botId,
        BotCommand.resume,
        { reasonCode: null },
        async (tx, locked) => {
          const markets = await ondoBotMarkets(tx, locked);
          await lockOndoMarket(tx, markets);
          await assertOndoMarketFree(tx, markets, locked.id);
        },
      ),
      null,
      null,
    );
  }
  const multi = b.venue === BotVenue.multi;
  if (multi) {
    // Bot `multi` (H6d #729): leg Ondo như bot Ondo (key active, còn ghim, market trống). Pause vì một sàn không phản hồi
    // (`HEDGE_VENUE_DOWN`, DEC-439 mục 5): chỉ Resume khi cả hai sàn có giá mới và key còn dùng được.
    await assertMultiRunnable(deps.db, deps.ondo, userId, b);
    if (b.reasonCode === ReasonCode.hedgeVenueDown) {
      const checks = await startChecks(deps, userId, botId);
      const back = [CheckKey.freshPrice, CheckKey.apiKey].every(
        (k) => checks.checks.find((c) => c.key === k)?.ok === true,
      );
      if (!back)
        throw new AppError(ErrorCode.botStateConflict, "The reason for the pause still applies.", {
          reasonCode: b.reasonCode,
        });
    }
  }
  if (
    b.reasonCode === ReasonCode.builderFeeRevoked ||
    b.reasonCode === ReasonCode.apiKeyExpired ||
    b.reasonCode === ReasonCode.apiKeyUnusable
  ) {
    const checks = await startChecks(deps, userId, botId);
    const need =
      b.reasonCode === ReasonCode.builderFeeRevoked ? CheckKey.builderFee : CheckKey.apiKey;
    if (checks.checks.find((c) => c.key === need)?.ok !== true) {
      throw new AppError(ErrorCode.botStateConflict, "The reason for the pause still applies.", {
        reasonCode: b.reasonCode,
      });
    }
  }
  // Pause vì rủi ro: chỉ resume khi alert tương ứng đã đóng (daily loss: sang ngày mới; drawdown: về dưới giới hạn).
  // Bot Ondo không có rủi ro theo account (DEC-422): không có alert để chờ.
  if (
    b.sodexAccountId !== null &&
    (b.reasonCode === ReasonCode.riskDailyLoss || b.reasonCode === ReasonCode.riskDrawdown)
  ) {
    const kind = b.reasonCode === ReasonCode.riskDailyLoss ? "daily_loss" : "max_drawdown";
    const [open] = await deps.db
      .select({ id: riskAlerts.id })
      .from(riskAlerts)
      .where(
        and(
          eq(riskAlerts.sodexAccountId, b.sodexAccountId),
          eq(riskAlerts.kind, kind),
          isNull(riskAlerts.resolvedAt),
        ),
      )
      .limit(1);
    if (open !== undefined)
      throw new AppError(ErrorCode.botStateConflict, "The reason for the pause still applies.", {
        reasonCode: b.reasonCode,
      });
  }
  return summary(
    await command(
      deps,
      userId,
      botId,
      BotCommand.resume,
      { reasonCode: null },
      // Bot `multi`: kiểm lại market Ondo dưới khoá (như bot Ondo).
      multi
        ? async (tx, locked) => {
            const markets = await ondoBotMarkets(tx, locked);
            await lockOndoMarket(tx, markets);
            await assertOndoMarketFree(tx, markets, locked.id);
          }
        : undefined,
    ),
    null,
    null,
  );
}

export async function stopBot(
  deps: BotDeps,
  userId: string,
  botId: string,
  ip: string | null,
  closePosition = false,
): Promise<BotSummary> {
  const own = await ownBot(deps.db, userId, botId);
  // Dừng bot chỉ giảm rủi ro nên không hỏi 2FA (DEC-115, thay phần Stop của C12).
  // Bot có chân Perps: đóng vị thế (DEC-81). Bot Spot giữ tài sản (DOMAIN.md 7.2), trừ bot Stock Index với "Sell and stop"
  // (DEC-409): engine bán dần cổ phiếu rồi mới dừng. Bot Rebalancing khác (và mọi bot Spot khác) vẫn giữ tài sản.
  const close = closePosition && (own.engine !== "spot" || (await isStockIndexBot(deps.db, own)));
  // Người dùng tự Stop: xoá reason code cũ (ví dụ pause vì max loss), để sự kiện "Stopped" ghi STOPPED_BY_USER. Emergency
  // halt và chiến lược dừng tự đặt reason code của chúng (DEC-275).
  const b = await command(deps, userId, botId, BotCommand.stop, {
    closeOnStop: close,
    reasonCode: null,
  });
  await audit(deps.db, {
    userId,
    action: AuditAction.botStopped,
    target: botId,
    metadata: { closePosition: close },
    ip,
  });
  return summary(b, null, null);
}

/** Bot Stock Index (DEC-409): Rebalancing mà version đang chạy chỉ gồm cổ phiếu token spot. */
async function isStockIndexBot(db: Db, own: typeof bots.$inferSelect): Promise<boolean> {
  if (own.strategy !== Strategy.rebalancing || own.activeVersionId === null) return false;
  const [v] = await db
    .select({ config: botVersions.config })
    .from(botVersions)
    .where(eq(botVersions.id, own.activeVersionId))
    .limit(1);
  return isStockIndexConfig(own.strategy, v?.config);
}

/** Archive (DEC-84): bot đã dừng rời My bots, lịch sử giữ nguyên, xem lại ở bộ lọc Archived. */
/** Khôi phục bot đã archive (DEC-88): về Stopped, từ đó Start again như mọi bot đã dừng. */
export async function unarchiveBot(
  deps: BotDeps,
  userId: string,
  botId: string,
): Promise<BotSummary> {
  const b = await command(deps, userId, botId, BotCommand.unarchive, { archivedAt: null });
  return summary(b, null, null);
}

export async function archiveBot(
  deps: BotDeps,
  userId: string,
  botId: string,
): Promise<BotSummary> {
  // Bot đã dừng không còn quản lý vị thế: không giữ cảnh báo lệch vị thế (DEC-306).
  const b = await command(
    deps,
    userId,
    botId,
    BotCommand.archive,
    { archivedAt: deps.now(), positionMismatch: null },
    // Bot `news_signal` dừng bằng Keep open trades vẫn quản lý lệnh đang mở (OCO, max hold, Close now; DEC-369): còn lệnh
    // thì không archive (#471, DEC-376). Kiểm dưới khoá dòng bot.
    async (tx, locked) => {
      if (locked.strategy === Strategy.newsSignal && (await newsBotHasOpen(tx, botId)))
        throw new AppError(
          ErrorCode.stateConflict,
          "This bot still has open trades. Close them first, then archive.",
          { reason: "open_trades" },
        );
      // Bot `multi` (S14.1 mục 7, H6f #731): còn lệnh mở / chưa rõ ở bất kỳ sàn nào (dòng `orders` của cả hai account)
      // thì không archive, để lệnh còn nằm sổ không bị ẩn khỏi My bots.
      if (locked.venue === BotVenue.multi && (await botHasOpenOrders(tx, botId)))
        throw new AppError(
          ErrorCode.stateConflict,
          "This bot still has open orders on SoDEX or Ondo Perps. Cancel them first, then archive.",
          { reason: "open_orders" },
        );
    },
  );
  return summary(b, null, null);
}

/**
 * Bot `news_signal` còn lệnh news `open` / `closing`, hoặc lệnh SoDEX `open` / `partially_filled` / `unknown` (đúng điều
 * kiện engine nạp runner ở chế độ quản lý).
 */
async function newsBotHasOpen(tx: DbTx, botId: string): Promise<boolean> {
  const [trade] = await tx
    .select({ id: newsSignalTrades.id })
    .from(newsSignalTrades)
    .where(
      and(eq(newsSignalTrades.botId, botId), inArray(newsSignalTrades.status, ["open", "closing"])),
    )
    .limit(1);
  if (trade !== undefined) return true;
  return botHasOpenOrders(tx, botId);
}

/** Bot còn dòng `orders` `open` / `partially_filled` / `unknown`, ở mọi account của bot. */
async function botHasOpenOrders(tx: DbTx, botId: string): Promise<boolean> {
  const [order] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(eq(orders.botId, botId), inArray(orders.status, ["open", "partially_filled", "unknown"])),
    )
    .limit(1);
  return order !== undefined;
}

/**
 * Config của version `pending` mới nhất (đang chờ engine áp; Volume Farm chờ tới khi lượt đang mở đóng,
 * DEC-304). Version kế tiếp (Edit, Review this run, AI Desk) dựng từ đây để không làm mất thay đổi
 * đang chờ; không có thì dùng version active.
 */
export async function newestPendingConfig(
  db: BotDeps["db"],
  botId: string,
): Promise<Record<string, unknown> | undefined> {
  const [row] = await db
    .select({ config: botVersions.config })
    .from(botVersions)
    .where(and(eq(botVersions.botId, botId), eq(botVersions.status, "pending")))
    .orderBy(desc(botVersions.version))
    .limit(1);
  return row?.config as Record<string, unknown> | undefined;
}

/**
 * Chạy lại bot đã dừng (DEC-86): tạo version mới cùng cấu hình trong chính bot đó. Version mới cho clOrdID mới
 * (clOrdID theo version, không trùng lệnh của lần chạy trước) và state mới; fill và Decisions cũ vẫn giữ.
 * DEC-412 / DEC-415: bot Rebalancing (gồm Stock Index) chạy tiếp từ state cuối — `startBot` kiểm tra dưới khoá rồi ghi
 * `continueRebalancingRun(config, state)` vào `bot_runtime` với id version mới (trả về ở đây) trong cùng transaction.
 */
async function newRunVersion(
  deps: BotDeps,
  tx: DbTx,
  botId: string,
): Promise<{ id: string; config: unknown }> {
  // Chạy trong transaction của `command` (#318): lỗi ở đây rollback cả lệnh Start, không để version mới nằm lại.
  const [last] = await tx
    .select()
    .from(botVersions)
    .where(eq(botVersions.botId, botId))
    .orderBy(desc(botVersions.version))
    .limit(1);
  if (last === undefined) throw new AppError(ErrorCode.botNotFound, "Bot not found.");
  // Cả version còn `pending` lúc bot dừng (DEC-304): lần chạy mới dùng config mới nhất (`last`).
  await tx
    .update(botVersions)
    .set({ status: "superseded" })
    .where(and(eq(botVersions.botId, botId), inArray(botVersions.status, ["active", "pending"])));
  const [next] = await tx
    .insert(botVersions)
    .values({
      botId,
      version: last.version + 1,
      config: last.config,
      paramSource: last.paramSource,
      status: "active",
      appliedAt: deps.now(),
    })
    .returning({ id: botVersions.id });
  if (next === undefined) throw new AppError(ErrorCode.botNotFound, "Bot not found.");
  await tx
    .update(bots)
    .set({ activeVersionId: next.id, closeOnStop: false })
    .where(eq(bots.id, botId));
  return { id: next.id, config: last.config };
}

/** Số dư Spot thật của account (đọc SoDEX, chỉ đọc) và danh mục market Spot, để đối chiếu với state trước Start again. */
interface RealSpot {
  balances: { coin: string; total: string; locked: string }[];
  symbols: { name: string; baseCoin: string; stepSize: string }[];
}

const rebalancingUnknown = () =>
  new AppError(
    ErrorCode.featureNotReady,
    "Holdings can't be determined right now (orders may still be settling). Wait a moment and try again.",
    { reason: REBALANCING_UNKNOWN_REASON },
  );

/**
 * DEC-412 / DEC-415: Start again bot Rebalancing (gồm Stock Index) đã dừng = chạy tiếp như Resume. Từ chối 409
 * `FEATURE_NOT_READY` với `details.reason`:
 * - bot không dừng bằng Stop thường (`reasonCode` khác null / `STOPPED_BY_USER`): `BUDGET_DONE` → budget done; mọi lý do
 *   khác (STOP_LOSS, TAKE_PROFIT, EMERGENCY_HALT…) → stopped by rule;
 * - `sold`: state có `sell` hoặc không còn giữ mã nào sau khi đã mua;
 * - `unknown`: còn lệnh IOC đang chờ / state không đọc được, hoặc không đọc được số dư Spot thật / market;
 * - `spot_short` (`assertHoldingsReal`, #647): số dư Spot thật thấp hơn state quá một bước khối lượng.
 * "continue" và "fresh" được phép. Trả state cuối (đã kiểm) để gieo lần chạy mới.
 */
function rebalancingStartGate(
  reasonCode: string | null,
  state: unknown,
): { gate: "continue" | "fresh"; state: RebalancingState } {
  if (reasonCode === ReasonCode.budgetDone)
    throw new AppError(
      ErrorCode.featureNotReady,
      "This bot has used all its scheduled buys. To invest more, create a new index.",
      { reason: REBALANCING_BUDGET_DONE_REASON },
    );
  if (reasonCode !== null && reasonCode !== STOPPED_BY_USER)
    throw new AppError(
      ErrorCode.featureNotReady,
      "This bot was stopped by one of its rules, so it can't continue. To invest again, create a new index.",
      { reason: REBALANCING_STOPPED_BY_RULE_REASON, reasonCode },
    );
  const gate = checkRebalancingRun(state);
  if (gate === "sold")
    throw new AppError(
      ErrorCode.featureNotReady,
      "This bot has sold all its holdings. To invest again, create a new index.",
      { reason: REBALANCING_SOLD_REASON },
    );
  if (gate === "unknown") throw rebalancingUnknown();
  // `checkRebalancingRun` đã parse phần state cần cho Start again (phase, holdings, cash, pending…).
  return { gate, state: state as RebalancingState };
}

/**
 * Số dư Spot thật của từng mã đang giữ không được thấp hơn state quá một `stepSize` của market (DEC-415): người dùng đã
 * bán bớt trên SoDEX sau khi Stop thì bot không được chạy tiếp với số cổ phiếu không còn (409 `rebalancing_spot_short`,
 * #647). Config không đọc được hoặc thiếu market → `rebalancing_unknown` (không đoán). Mã không còn trong config (xoá
 * trước khi có khoá hẹp) không được bot giao dịch nên bỏ qua.
 */
function assertHoldingsReal(config: unknown, state: RebalancingState, real: RealSpot): void {
  const parsed = rebalancingSchema.safeParse(config);
  if (!parsed.success) throw rebalancingUnknown();
  for (const [asset, held] of Object.entries(state.holdings)) {
    if (!dec(held).gt(0)) continue;
    const market = parsed.data.assets.find((a) => a.asset === asset)?.market;
    if (market === undefined) continue;
    const symbol = real.symbols.find((x) => x.name === market);
    if (symbol === undefined) throw rebalancingUnknown();
    const total = real.balances.find((x) => x.coin === symbol.baseCoin)?.total ?? "0";
    if (dec(total).add(symbol.stepSize).lt(held))
      throw new AppError(
        ErrorCode.featureNotReady,
        "Your SoDEX Spot account holds fewer shares than this bot's record, so it can't continue. To invest again, create a new index.",
        { reason: REBALANCING_SPOT_SHORT_REASON },
      );
  }
}

/** Config của version mới nhất (Start again chạy với config này, như `newRunVersion`). */
async function latestConfig(db: Db | DbTx, botId: string): Promise<unknown> {
  const [last] = await db
    .select({ config: botVersions.config })
    .from(botVersions)
    .where(eq(botVersions.botId, botId))
    .orderBy(desc(botVersions.version))
    .limit(1);
  return last?.config;
}

/**
 * Kiểm tra sớm (trước 2FA, ngoài transaction): lý do dừng, state cuối, và với "continue" đọc số dư Spot thật (chỉ đọc).
 * Trả số dư đã đọc để kiểm lại dưới khoá; null khi không cần (lần chạy mới như bot mới).
 */
async function rebalancingStartAgainPrecheck(
  deps: BotDeps,
  b: typeof bots.$inferSelect,
): Promise<RealSpot | null> {
  const [rt] = await deps.db
    .select({ state: botRuntime.state })
    .from(botRuntime)
    .where(eq(botRuntime.botId, b.id))
    .limit(1);
  const { gate, state } = rebalancingStartGate(b.reasonCode, rt?.state);
  if (gate !== "continue") return null;
  const [a] = await deps.db
    .select()
    .from(sodexAccounts)
    .where(eq(sodexAccounts.id, sodexAccountIdOf(b)))
    .limit(1);
  if (a === undefined) throw rebalancingUnknown();
  let real: RealSpot;
  try {
    const [balances, symbols] = await Promise.all([
      deps.rest.getSpotBalances(getAddress(a.address), a.sodexAccountId),
      deps.rest.getSpotSymbols(),
    ]);
    real = { balances, symbols };
  } catch {
    // Không đọc được số dư thật: không đoán, từ chối như "unknown" (người dùng thử lại sau).
    throw rebalancingUnknown();
  }
  assertHoldingsReal(await latestConfig(deps.db, b.id), state, real);
  return real;
}

/**
 * Kiểm lại dưới khoá dòng bot (`command` đã khoá dòng bot): đọc runtime row `for update` trong cùng transaction, để state
 * dùng gieo lần chạy mới đúng là state đã kiểm. Trả state cuối để gieo; "continue" mà lúc kiểm sớm chưa đọc số dư thật
 * (state đổi giữa hai lần đọc) thì từ chối "unknown".
 */
async function rebalancingStartAgainLocked(
  tx: DbTx,
  locked: typeof bots.$inferSelect,
  real: RealSpot | null,
): Promise<RebalancingState> {
  const [rt] = await tx
    .select({ state: botRuntime.state })
    .from(botRuntime)
    .where(eq(botRuntime.botId, locked.id))
    .for("update");
  const { gate, state } = rebalancingStartGate(locked.reasonCode, rt?.state);
  if (gate === "continue") {
    if (real === null) throw rebalancingUnknown();
    assertHoldingsReal(await latestConfig(tx, locked.id), state, real);
  }
  return state;
}

/** Sửa bot: tạo version mới `pending`; engine áp dụng rồi mới chuyển `active` (DOMAIN.md mục 7.4). */
/**
 * Kiểm tra config cho một version mới của bot (state sửa được, schema của chiến lược, field khoá, trần đòn bẩy).
 * Dùng chung cho Edit và bản nháp từ Claude (MCP, DEC-223) để hai bên chặn đúng như nhau.
 */
export async function checkVersionConfig(
  deps: BotDeps,
  userId: string,
  b: typeof bots.$inferSelect,
  raw: unknown,
): Promise<Record<string, unknown>> {
  // Bot đã dừng cũng sửa được (DEC-131): version mới thành version đang dùng ngay, Start lần sau chạy với nó.
  if (
    b.state !== BotState.running &&
    b.state !== BotState.paused &&
    b.state !== BotState.draft &&
    b.state !== BotState.stopped
  ) {
    throw new AppError(ErrorCode.botStateConflict, "Bot can't be edited in this state.", {
      state: b.state,
    });
  }
  const config = parseConfig(b.strategy, raw);
  if (b.strategy === Strategy.copyTrade)
    assertCopyLeader(b.strategy, config, (await account(deps.db, userId)).address);
  // Hedge (DEC-433): role team + công tắc; giai đoạn 1 chỉ `one_exchange` SoDEX; khoá chế độ, sàn và hai market.
  if (b.strategy === Strategy.hedge) {
    await assertHedgeAvailable(deps.db, deps.hedgeEnabled, userId);
    assertHedgePhase(config, b.venue);
    const [cur] = await deps.db
      .select({ config: botVersions.config })
      .from(botVersions)
      .where(eq(botVersions.id, b.activeVersionId ?? ""))
      .limit(1);
    if (cur !== undefined) assertHedgeLocks(cur.config as Record<string, unknown>, config);
  }
  // Pool Bot (DEC-447): role team + công tắc, chỉ Ondo (Edit, MCP `draft_bot_change`, AI Desk Apply đi qua đây).
  if (b.strategy === Strategy.poolMaker) {
    await assertPoolAvailable(deps.db, deps.poolEnabled, userId);
    assertPoolVenue(b.strategy, b.venue);
  }
  // Khoá: strategy, market (SCREENS.md mục 8.4). Copy Trade: khoá cả trader và danh sách market (DEC-163).
  if (b.strategy === Strategy.copyTrade) {
    const [cur] = await deps.db
      .select({ config: botVersions.config })
      .from(botVersions)
      .where(eq(botVersions.botId, b.id))
      .orderBy(desc(botVersions.version))
      .limit(1);
    const before = (cur?.config ?? {}) as Record<string, unknown>;
    const same = (x: string[], y: string[]) => [...x].sort().join() === [...y].sort().join();
    if (!same(copyMarkets(before), copyMarkets(config)))
      throw new AppError(ErrorCode.validationFailed, "Markets can't change.", {
        fieldErrors: { markets: ["locked"] },
      });
    if (String(before.leaderAddress).toLowerCase() !== String(config.leaderAddress).toLowerCase())
      throw new AppError(ErrorCode.validationFailed, "Trader can't change.", {
        fieldErrors: { leaderAddress: ["locked"] },
      });
    // Đòn bẩy theo market khoá sau khi tạo (DEC-226, PM chốt 6). Form Edit không có field này:
    // không gửi thì giữ giá trị đang chạy.
    if (config.leverageByMarket === undefined && before.leverageByMarket !== undefined)
      config.leverageByMarket = before.leverageByMarket;
    const norm = (v: unknown) =>
      typeof v === "object" && v !== null
        ? JSON.stringify(
            Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : 1)),
          )
        : "";
    if (norm(before.leverageByMarket) !== norm(config.leverageByMarket))
      throw new AppError(ErrorCode.validationFailed, "Leverage per market can't change.", {
        fieldErrors: { leverageByMarket: ["locked"] },
      });
  }
  if (requirementOf(b.strategy, config).market !== b.market) {
    throw new AppError(ErrorCode.validationFailed, "Market can't change.", {
      fieldErrors: { market: ["locked"] },
    });
  }
  // S6 Rebalancing / Stock Index đã chạy (DEC-415, PM chốt 2026-11-29): khoá hẹp so với config mới nhất. Draft sửa tự do.
  if (b.strategy === Strategy.rebalancing && b.state !== BotState.draft) {
    const before = rebalancingSchema.safeParse(await latestConfig(deps.db, b.id));
    if (before.success) assertRebalancingEditAllowed(before.data, rebalancingSchema.parse(config));
  }
  // Funding Arb: chân Spot và tài sản cũng khoá (#223): version mới giữ sổ cái hai chân, nên chân Spot không được đổi
  // sang market khác.
  if (b.strategy === Strategy.fundingArb) {
    const [cur] = await deps.db
      .select({ config: botVersions.config })
      .from(botVersions)
      .where(eq(botVersions.botId, b.id))
      .orderBy(desc(botVersions.version))
      .limit(1);
    const before = (cur?.config ?? {}) as Record<string, unknown>;
    for (const field of ["spotMarket", "asset"] as const)
      if (before[field] !== undefined && before[field] !== config[field])
        throw new AppError(ErrorCode.validationFailed, "Market can't change.", {
          fieldErrors: { [field]: ["locked"] },
        });
  }
  // Bot Ondo (#677): dùng chung cho Edit, MCP `draft_bot_change`, AI Desk Apply / Switch back. Công tắc + role team, key Ondo
  // mainnet `active`, chỉ Market Making / Volume Builder, trần đòn bẩy của market Ondo, Volume Builder bắt buộc trần chi phí
  // tuần; không có trần đòn bẩy theo account hay giới hạn sổ lệnh của SoDEX (không bao giờ đọc account SoDEX).
  if (b.venue === Venue.ondo) {
    const ondo = await assertOndoAvailable(deps.db, deps.ondo, userId);
    await activeOndoAccount(deps.db, userId);
    await assertOndoConfig(ondo, b.strategy, config, deps.now().getTime());
    return config;
  }
  // Bot `multi` (Hedge `two_exchanges`, H6d #729): leg Ondo theo luật Ondo (công tắc, trần đòn bẩy market Ondo), leg SoDEX
  // đi tiếp các kiểm tra SoDEX bên dưới. Market Ondo đã khoá (`assertHedgeLocks`).
  if (b.venue === BotVenue.multi)
    await assertOndoConfig(
      await assertOndoAvailable(deps.db, deps.ondo, userId),
      b.strategy,
      config,
    );
  assertNoWeeklyCap(b.strategy, config);
  await assertLeverageCap(deps, sodexAccountIdOf(b), b.strategy, config);
  // Giới hạn theo sổ lệnh (#590): chỉ bot tiền thật, chỉ khi bản sửa làm tăng tổng vị thế tối đa ở market nào đó (so với
  // version mới nhất). Sửa không tăng vốn không bao giờ bị chặn, bot đang chạy không bị dừng.
  if (b.mode !== "paper") {
    const [latest] = await deps.db
      .select({ config: botVersions.config })
      .from(botVersions)
      .where(eq(botVersions.botId, b.id))
      .orderBy(desc(botVersions.version))
      .limit(1);
    await assertDepthFits(
      deps,
      b.strategy,
      config,
      (latest?.config ?? {}) as Record<string, unknown>,
    );
  }
  return config;
}

/**
 * Khoá hẹp khi sửa bot S6 đã chạy (DEC-415): 409 `STATE_CONFLICT` với `details.reason` khi
 * - bật / tắt kế hoạch mua (`buyPlan`): engine không có tiền mới để đầu tư / ngân sách chưa tới kỳ bị bỏ;
 * - đổi `investment` của bot không có kế hoạch mua: dời ngưỡng take profit / stop, có thể dừng bot ngay;
 * - xoá một mã khỏi rổ: số đang giữ của mã đó bị bỏ khỏi giá trị danh mục và không bao giờ được bán / cân bằng lại.
 * Dùng chung cho web Edit, MCP `draft_bot_change`, AI Desk Apply và Review this run (cùng đi qua `checkVersionConfig`).
 */
function assertRebalancingEditAllowed(before: RebalancingConfig, after: RebalancingConfig): void {
  if ((before.buyPlan === undefined) !== (after.buyPlan === undefined))
    throw new AppError(
      ErrorCode.stateConflict,
      "The buy plan can't be turned on or off after the bot has run.",
      { reason: REBALANCING_BUY_PLAN_LOCKED_REASON },
    );
  if (before.buyPlan === undefined && !dec(before.investment).eq(after.investment))
    throw new AppError(
      ErrorCode.stateConflict,
      "The investment can't change after the bot has run.",
      { reason: REBALANCING_INVESTMENT_LOCKED_REASON },
    );
  const kept = new Set(after.assets.map((a) => a.asset));
  const removed = before.assets
    .filter((a) => a.asset !== before.quoteAsset && !kept.has(a.asset))
    .map((a) => a.asset);
  if (removed.length > 0)
    throw new AppError(
      ErrorCode.stateConflict,
      "Assets can't be removed from the basket after the bot has run.",
      {
        reason: REBALANCING_ASSET_REMOVED_REASON,
        assets: removed,
      },
    );
}

/** Kiểm tra config cho bot mới (chiến lược được mở, schema, trader copy, trần đòn bẩy). Dùng chung Create và MCP. */
export async function checkNewBotConfig(
  deps: BotDeps,
  userId: string,
  strategy: string,
  raw: unknown,
): Promise<Record<string, unknown>> {
  await assertStrategyAvailable(deps.db, userId, strategy, deps.hedgeEnabled, deps.poolEnabled);
  // Pool Bot chỉ Ondo: đường tạo bot SoDEX / MCP `draft_new_bot` không tạo được.
  assertPoolVenue(strategy, Venue.sodex);
  const a = await account(deps.db, userId);
  const config = parseConfig(strategy, newBotDefaults(strategy, raw));
  if (strategy === Strategy.hedge) assertHedgePhase(config, Venue.sodex);
  assertNoWeeklyCap(strategy, config);
  assertCopyLeader(strategy, config, a.address);
  await assertLeverageCap(deps, a.id, strategy, config);
  await assertDepthFits(deps, strategy, config);
  return config;
}

export async function newVersion(
  deps: BotDeps,
  userId: string,
  botId: string,
  input: {
    config: unknown;
    paramSource: "ai" | "ai_edited" | "manual";
    aiSuggestionId?: string | undefined;
  },
) {
  const b = await ownBot(deps.db, userId, botId);
  const config = await checkVersionConfig(deps, userId, b, input.config);
  return saveVersion(deps, botId, config, input);
}

/**
 * Ghi version mới của bot (Edit): bot đang chạy / pause → `pending` (engine áp rồi mới `active`); bot draft / stopped →
 * `active` ngay (DEC-131). Config đã được kiểm tra. `beforeInsert` chạy dưới khoá dòng bot, trước khi ghi (bot news: từ chối
 * khi còn version đang chờ áp, #469).
 */
export async function saveVersion(
  deps: BotDeps,
  botId: string,
  config: Record<string, unknown>,
  input: { paramSource: "ai" | "ai_edited" | "manual"; aiSuggestionId?: string | undefined },
  beforeInsert?: (tx: DbTx, locked: typeof bots.$inferSelect) => Promise<void>,
) {
  return deps.db.transaction(async (tx) => {
    // Khoá dòng bot (#318): hai lần Apply cùng lúc (hai Idempotency-Key khác nhau) lần lượt chạy, lần sau thấy
    // version `pending` của lần trước.
    const [locked] = await tx.select().from(bots).where(eq(bots.id, botId)).for("update");
    if (locked === undefined) throw new AppError(ErrorCode.botNotFound, "Bot not found.");
    if (beforeInsert !== undefined) await beforeInsert(tx, locked);
    const b = locked;
    const [{ v } = { v: 0 }] = await tx
      .select({ v: max(botVersions.version) })
      .from(botVersions)
      .where(eq(botVersions.botId, botId));
    const draft = b.state === BotState.draft || b.state === BotState.stopped;
    if (!draft) {
      // Version mới nhất đang chờ engine áp đã có đúng cấu hình này: trả lại nó, không tạo version thứ hai (#318).
      const [newest] = await tx
        .select()
        .from(botVersions)
        .where(eq(botVersions.botId, botId))
        .orderBy(desc(botVersions.version))
        .limit(1);
      if (
        newest?.status === "pending" &&
        newest.paramSource === input.paramSource &&
        // So như sau khi lưu jsonb (field `undefined` bị bỏ).
        isDeepStrictEqual(newest.config, JSON.parse(JSON.stringify(config)))
      )
        return { version: newest.version, status: newest.status };
    }
    const version = (v ?? 0) + 1;
    const [row] = await tx
      .insert(botVersions)
      .values({
        botId,
        version,
        config,
        paramSource: input.paramSource,
        aiSuggestionId: input.aiSuggestionId ?? null,
        status: draft ? "active" : "pending",
        appliedAt: draft ? new Date() : null,
      })
      .returning();
    // Bot đang chạy / pause: engine sẽ áp version `pending` này, lỗi từ đây là kết quả không rõ (#316). Bot draft /
    // stopped chỉ đổi cấu hình chưa chạy, nên lỗi kiểm tra sau đó (vd 2FA của Copy) vẫn giải phóng key.
    if (!draft) markSideEffect();
    if (draft && row !== undefined) {
      await tx
        .update(botVersions)
        .set({ status: "superseded" })
        .where(and(eq(botVersions.botId, botId), sql`${botVersions.id} <> ${row.id}`));
      await tx.update(bots).set({ activeVersionId: row.id }).where(eq(bots.id, botId));
    }
    return { version, status: row?.status ?? "pending" };
  });
}

/** Số đếm của trang Orders, trên toàn bộ lệnh của user (hoặc của một bot), không phụ thuộc giới hạn 200 dòng. */
export async function orderCounts(deps: BotDeps, userId: string, botId?: string) {
  const [u] = await deps.db
    .select({ tz: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const today = new Date(startOfDay(deps.now().getTime(), u?.tz ?? "UTC"));
  const since = sql`${today.toISOString()}::timestamptz`;
  const scope = and(
    eq(bots.userId, userId),
    botId === undefined ? eq(bots.mode, "live") : eq(orders.botId, botId),
  );
  const [c] = await deps.db
    .select({
      open: sql<number>`count(*) filter (where ${orders.status} in ('open', 'partially_filled'))::int`,
      partiallyFilled: sql<number>`count(*) filter (where ${orders.status} = 'partially_filled')::int`,
      filledToday: sql<number>`count(*) filter (where ${orders.status} = 'filled' and ${orders.submittedAt} >= ${since})::int`,
      rejectedToday: sql<number>`count(*) filter (where ${orders.status} = 'rejected' and ${orders.submittedAt} >= ${since})::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(orders)
    .innerJoin(bots, eq(bots.id, orders.botId))
    .where(scope);
  const [last] = await deps.db
    .select({ code: orders.rejectCode, message: orders.rejectMessage })
    .from(orders)
    .innerJoin(bots, eq(bots.id, orders.botId))
    .where(and(scope, eq(orders.status, "rejected"), sql`${orders.submittedAt} >= ${since}`))
    .orderBy(desc(orders.submittedAt))
    .limit(1);
  return {
    open: c?.open ?? 0,
    partiallyFilled: c?.partiallyFilled ?? 0,
    filledToday: c?.filledToday ?? 0,
    rejectedToday: c?.rejectedToday ?? 0,
    lastRejectCode: last?.code ?? null,
    lastRejectMessage: last?.message ?? null,
    total: c?.total ?? 0,
  };
}

/** Một trang lần khớp của bot, từ `venue_fills` (fill SoDEX + Ondo đã ghi, DEC-422), mới nhất trước. */
export async function listBotFills(
  deps: BotDeps,
  userId: string,
  botId: string,
  page: number,
): Promise<BotFillList> {
  await ownBot(deps.db, userId, botId);
  const [count] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(venueFills)
    .innerJoin(orders, eq(orders.id, venueFills.orderId))
    .where(eq(orders.botId, botId));
  const rows = await deps.db
    .select({
      f: {
        id: venueFills.id,
        filledAt: venueFills.filledAt,
        price: venueFills.price,
        size: venueFills.size,
        fee: venueFills.fee,
        isMaker: venueFills.isMaker,
      },
      side: orders.side,
      reduceOnly: orders.reduceOnly,
    })
    .from(venueFills)
    .innerJoin(orders, eq(orders.id, venueFills.orderId))
    .where(eq(orders.botId, botId))
    .orderBy(desc(venueFills.filledAt), desc(venueFills.tradeId))
    .limit(BOT_FILLS_PAGE_SIZE)
    .offset((page - 1) * BOT_FILLS_PAGE_SIZE);
  const items = rows.map(({ f, side, reduceOnly }) => ({
    id: f.id,
    filledAt: iso(f.filledAt),
    side,
    price: f.price,
    size: f.size,
    value: dec(f.price).mul(f.size).toString(),
    fee: f.fee,
    liquidity: f.isMaker === null ? null : f.isMaker ? ("maker" as const) : ("taker" as const),
    close: reduceOnly,
  }));
  return { items, page, pageSize: BOT_FILLS_PAGE_SIZE, total: count?.n ?? 0 };
}

export async function listOrders(
  deps: BotDeps,
  userId: string,
  botId?: string,
  /** BD-02: chỉ lệnh có clOrdID này (link từ Decisions khi lệnh không có trên trang đang tải). */
  clOrdId?: string,
): Promise<OrderView[]> {
  const rows = await deps.db
    .select({ o: orders })
    .from(orders)
    .innerJoin(bots, eq(bots.id, orders.botId))
    .where(
      and(
        eq(bots.userId, userId),
        // Execution & Orders chung chỉ có lệnh thật; lệnh mô phỏng chỉ hiện khi xem đúng bot paper (DEC-105).
        botId === undefined ? eq(bots.mode, "live") : eq(orders.botId, botId),
        clOrdId === undefined ? undefined : eq(orders.clOrdId, clOrdId),
      ),
    )
    .orderBy(desc(orders.createdAt))
    .limit(200);
  return rows.map(({ o }) => ({
    id: o.id,
    botId: o.botId,
    clOrdId: o.clOrdId,
    market: o.market,
    side: o.side,
    type: o.type,
    price: o.price,
    size: o.size,
    filledSize: o.filledSize,
    status: o.status,
    rejectCode: o.rejectCode,
    rejectMessage: o.rejectMessage,
    submittedAt: o.submittedAt === null ? null : iso(o.submittedAt),
  }));
}
