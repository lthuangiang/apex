import { botRuntime, bots, botVersions, ondoAccounts, users, type Db, type DbTx } from "@drift/db";
import {
  AppError,
  BotState,
  BotVenue,
  CheckKey,
  ErrorCode,
  HedgeMode,
  OndoEnvironment,
  ReasonCode,
  Strategy,
  UserRole,
  dec,
  hedgeMarkets,
  type MdDepthValue,
  type MdInstrumentValue,
  type StartChecks,
} from "@drift/shared";
import {
  farmWeekFees,
  leverageCapIssue,
  meetsMinSize,
  minSizeDetail,
  ondoMarketRules,
  requirementOf,
  volumeFarmSchema,
  type VolumeFarmState,
} from "@drift/strategies";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";

import { assertPoolMarket } from "./pool";

// Bot Ondo Perps của role team (#677, DEC-421 mục 4, DEC-423). Mọi kiểm tra riêng của Ondo ở api nằm ở đây; service.ts chỉ
// rẽ nhánh theo `venue`. Không gọi Ondo: quy tắc market và giá đọc từ khoá Redis marketdata ghi (`md:*:ondo:<SYM>`).

/** Dữ liệu Ondo api cần (main.ts nối Redis). Thiếu (test cũ / công tắc tắt) = không tạo / chạy được bot Ondo. */
export interface OndoBotDeps {
  /** `ONDO_ENABLED`. */
  enabled: () => boolean;
  /** `md:instr:ondo:<SYM>`; thiếu / sai dạng = null. */
  instrument: (market: string) => Promise<MdInstrumentValue | null>;
  /** `md:last:ondo:<SYM>`; thiếu / sai dạng = null. */
  lastPrice: (market: string) => Promise<{ price: string; at: number } | null>;
  /** `md:depth:ondo:<SYM>` (Pool Bot: giá giữa để kiểm band, P2 #758); thiếu = chỉ dùng `lastPrice`. */
  depth?: (market: string) => Promise<MdDepthValue | null>;
}

/**
 * Chiến lược chạy được trên Ondo (DEC-421 mục 4). Hedge `one_exchange` (#715) thêm ở đây; công tắc `HEDGE_ENABLED` + role
 * team vẫn kiểm ở `assertStrategyAvailable`.
 */
export const ONDO_STRATEGIES: readonly string[] = [
  Strategy.volumeMaker,
  Strategy.volumeFarm,
  Strategy.hedge,
  // Pool Bot (DEC-446, P2 #758): chỉ Ondo; công tắc `POOL_BOT_ENABLED` + role team kiểm ở `assertStrategyAvailable`.
  Strategy.poolMaker,
];

/** Mọi market Ondo bot giữ: Hedge (#715) cả hai leg, chiến lược khác `bots.market`. */
export function ondoMarketsOf(strategy: string, market: string, config: unknown): string[] {
  if (strategy !== Strategy.hedge || config === null || typeof config !== "object") return [market];
  const c = config as {
    marketA?: unknown;
    marketB?: unknown;
    marketOndo?: unknown;
    mode?: unknown;
  };
  // Hedge `two_exchanges` (DEC-439): chỉ leg Ondo (`marketOndo`) nằm trên Ondo; leg SoDEX theo luật market của SoDEX.
  if (c.mode === HedgeMode.twoExchanges)
    return typeof c.marketOndo === "string" && c.marketOndo !== "" ? [c.marketOndo] : [];
  const out = hedgeMarkets({
    marketA: typeof c.marketA === "string" ? c.marketA : market,
    marketB: typeof c.marketB === "string" ? c.marketB : undefined,
  }).filter((m) => m.length > 0);
  return out.length === 0 ? [market] : out;
}

/** Market Ondo của một bot đã lưu (đọc config của version đang dùng với Hedge). */
export async function ondoBotMarkets(
  db: Db | DbTx,
  b: Pick<typeof bots.$inferSelect, "strategy" | "market" | "activeVersionId">,
): Promise<string[]> {
  if (b.strategy !== Strategy.hedge) return [b.market];
  const [v] = await db
    .select({ config: botVersions.config })
    .from(botVersions)
    .where(eq(botVersions.id, b.activeVersionId ?? ""))
    .limit(1);
  return ondoMarketsOf(b.strategy, b.market, v?.config);
}

/** State giữ market: bot Ondo khác ở các state này thì market coi như đã có chủ (như `LIVE_STATES` của copy). */
const HOLDING_STATES = [
  BotState.starting,
  BotState.running,
  BotState.pausing,
  BotState.paused,
  BotState.resuming,
  BotState.stopping,
];

/** Giá Ondo còn mới (như `PRICE_FRESH_MS` của SoDEX ở Start checks). */
const ONDO_PRICE_FRESH_MS = 60_000;

/** Ondo chỉ cho role team khi công tắc bật; ngoài ra như không tồn tại (404, như route key Ondo). */
export async function assertOndoAvailable(
  db: Db | DbTx,
  ondo: OndoBotDeps | undefined,
  userId: string,
): Promise<OndoBotDeps> {
  if (ondo?.enabled() === true) {
    const [u] = await db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (u?.role === UserRole.team) return ondo;
  }
  throw new AppError(ErrorCode.notFound, "Ondo Perps is not available.");
}

/** Key Ondo mainnet `active` của user (DEC-421 mục 7: không dùng sandbox). */
export async function activeOndoAccount(
  db: Db | DbTx,
  userId: string,
): Promise<typeof ondoAccounts.$inferSelect> {
  const [a] = await db
    .select()
    .from(ondoAccounts)
    .where(
      and(
        eq(ondoAccounts.userId, userId),
        eq(ondoAccounts.environment, OndoEnvironment.mainnet),
        eq(ondoAccounts.status, "active"),
      ),
    )
    .orderBy(desc(ondoAccounts.createdAt))
    .limit(1);
  if (a === undefined)
    throw new AppError(ErrorCode.ondoNotConnected, "Connect your Ondo Perps key first.");
  return a;
}

/** Account Ondo của bot còn `active` (key bị xoá thì bot không chạy lại được, DEC-421). */
async function ondoAccountActive(db: Db | DbTx, ondoAccountId: string | null): Promise<boolean> {
  if (ondoAccountId === null) return false;
  const [a] = await db
    .select({ status: ondoAccounts.status })
    .from(ondoAccounts)
    .where(eq(ondoAccounts.id, ondoAccountId))
    .limit(1);
  return a?.status === "active";
}

function invalid(fieldErrors: Record<string, string[]>): AppError {
  return new AppError(ErrorCode.validationFailed, "Invalid bot settings.", { fieldErrors });
}

/** Chỉ chiến lược trong `ONDO_STRATEGIES` chạy trên Ondo (kiểm trước schema để lỗi chỉ đúng ô `venue`). */
export function assertOndoStrategy(strategy: string): void {
  if (!ONDO_STRATEGIES.includes(strategy))
    throw invalid({ venue: ["Ondo Perps runs Market Making and Volume Builder only."] });
}

/**
 * Config của bot Ondo (tạo và sửa): chiến lược được phép, market có trong `md:instr:ondo` và không bị tắt, đòn bẩy không
 * quá `maxLeverage` của market (DEC-421 mục 4, DEC-423). `weeklyCostCap` tuỳ chọn (DEC-426). Không có trần đòn bẩy
 * theo account (Risk Center chỉ SoDEX, DEC-422).
 */
export async function assertOndoConfig(
  ondo: OndoBotDeps,
  strategy: string,
  config: Record<string, unknown>,
  /** Giờ hiện tại (ms): Pool Bot kiểm band theo giá giữa còn mới. */
  now: number = Date.now(),
): Promise<void> {
  assertOndoStrategy(strategy);
  // Hedge (#715): cả hai market (lỗi ở ô `marketA` / `marketB`), đòn bẩy không quá mức nhỏ hơn của hai leg (S14).
  const fields: [string, string][] =
    strategy === Strategy.hedge
      ? ondoMarketsOf(strategy, requirementOf(strategy, config).market, config).map((m, i) => [
          config.mode === HedgeMode.twoExchanges ? "marketOndo" : i === 0 ? "marketA" : "marketB",
          m,
        ])
      : [["market", requirementOf(strategy, config).market]];
  let max = Number.POSITIVE_INFINITY;
  for (const [field, market] of fields) {
    const instr = await ondo.instrument(market).catch(() => null);
    if (instr === null || instr.disabled || ondoMarketRules(instr) === undefined)
      throw invalid({ [field]: ["Market not found on Ondo Perps."] });
    max = Math.min(max, instr.maxLeverage === null ? 0 : Math.floor(Number(instr.maxLeverage)));
  }
  const fieldErrors: Record<string, string[]> = {};
  if (typeof config.leverage === "number") {
    const issue = leverageCapIssue(config.leverage, Number.POSITIVE_INFINITY, max);
    if (issue !== null) fieldErrors.leverage = [issue];
  }
  if (Object.keys(fieldErrors).length > 0) throw invalid(fieldErrors);
  // Pool Bot (P2 #758): mọi lệnh con trong band của bậc sau khi làm tròn theo tick thật, đạt mức tối thiểu của Ondo.
  if (strategy === Strategy.poolMaker) await assertPoolMarket(ondo, config, now);
}

/** Trần chi phí mỗi tuần chỉ có nghĩa với tuần thưởng Ondo (DEC-423): bot SoDEX không nhận field này. */
export function assertNoWeeklyCap(strategy: string, config: Record<string, unknown>): void {
  if (strategy === Strategy.volumeFarm && config.weeklyCostCap !== undefined)
    throw invalid({ weeklyCostCap: ["Only for Ondo Perps."] });
}

/**
 * Khoá theo market Ondo trong transaction, để hai lần Start / Resume cùng market không cùng qua kiểm tra. Nhiều market
 * (Hedge, #715): khoá theo thứ tự tên để hai transaction không chờ nhau vòng tròn.
 */
export async function lockOndoMarket(tx: DbTx, market: string | readonly string[]): Promise<void> {
  const list = [...new Set(typeof market === "string" ? [market] : market)].sort();
  for (const m of list)
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ondo_market:${m}`}))`);
}

/**
 * Mỗi market Ondo chỉ một bot team đang chạy / pause (DEC-421 mục 4: Ondo cấm self-trading, các tài khoản team không được
 * khớp chéo nhau). Xét bot Ondo của mọi user, bỏ chính bot `selfId`. 409 `ONDO_MARKET_TAKEN`. Hedge (#715) giữ cả hai leg:
 * market của bot mới không được trùng leg nào của bot Hedge khác, và ngược lại.
 */
export async function assertOndoMarketFree(
  db: Db | DbTx,
  market: string | readonly string[],
  selfId: string | null,
): Promise<void> {
  const mine = typeof market === "string" ? [market] : [...market];
  const others = await db
    .select({
      id: bots.id,
      strategy: bots.strategy,
      market: bots.market,
      config: botVersions.config,
    })
    .from(bots)
    .leftJoin(botVersions, eq(botVersions.id, bots.activeVersionId))
    .where(
      and(
        // Bot `multi` giữ market Ondo của leg Ondo (DEC-439 mục 6, review #738 S3).
        inArray(bots.venue, [BotVenue.ondo, BotVenue.multi]),
        inArray(bots.state, HOLDING_STATES),
        ...(selfId === null ? [] : [ne(bots.id, selfId)]),
      ),
    );
  for (const o of others) {
    const clash = ondoMarketsOf(o.strategy, o.market, o.config).find((m) => mine.includes(m));
    if (clash !== undefined)
      throw new AppError(
        ErrorCode.ondoMarketTaken,
        "Another team bot is already running on this Ondo market.",
        { market: clash, botId: o.id },
      );
  }
}

/**
 * Start / Resume bot Ondo: công tắc + role team, key Ondo của bot còn `active`, market còn trống (kiểm sơ bộ; kiểm lại
 * dưới khoá trong transaction bằng `lockOndoMarket` + `assertOndoMarketFree`).
 */
export async function assertOndoRunnable(
  db: Db | DbTx,
  ondo: OndoBotDeps | undefined,
  userId: string,
  b: Pick<
    typeof bots.$inferSelect,
    "id" | "market" | "ondoAccountId" | "strategy" | "activeVersionId"
  >,
): Promise<void> {
  await assertOndoAvailable(db, ondo, userId);
  if (!(await ondoAccountActive(db, b.ondoAccountId)))
    throw new AppError(ErrorCode.ondoNotConnected, "Connect your Ondo Perps key first.");
  await assertOndoMarketFree(db, await ondoBotMarkets(db, b), b.id);
}

/**
 * Account Ondo cho bot Hedge `two_exchanges` mới (H6d #729, DEC-439 S2): key Ondo mainnet `active` của user, đã ghim vào
 * đúng account SoDEX của bot. Không có key → `ONDO_NOT_CONNECTED`; có mà chưa ghim / ghim account khác → `ONDO_NOT_LINKED`.
 */
export async function linkedOndoAccount(
  db: Db | DbTx,
  userId: string,
  sodexAccountId: string,
): Promise<typeof ondoAccounts.$inferSelect> {
  const oa = await activeOndoAccount(db, userId);
  if (oa.shardSodexAccountId !== sodexAccountId) throw notLinked();
  return oa;
}

function notLinked(): AppError {
  return new AppError(
    ErrorCode.ondoNotLinked,
    "Your Ondo Perps key isn't linked to this SoDEX account.",
  );
}

/**
 * Start / Resume bot `multi` (H6d #729): công tắc Ondo + role team, key Ondo của bot còn `active` và vẫn ghim vào account
 * SoDEX của bot (engine cũng không nạp bot khi lệch, #738), market Ondo còn trống (kiểm sơ bộ; kiểm lại dưới khoá).
 */
export async function assertMultiRunnable(
  db: Db | DbTx,
  ondo: OndoBotDeps | undefined,
  userId: string,
  b: Pick<
    typeof bots.$inferSelect,
    "id" | "market" | "sodexAccountId" | "ondoAccountId" | "strategy" | "activeVersionId"
  >,
): Promise<OndoBotDeps> {
  const deps = await assertOndoAvailable(db, ondo, userId);
  const [oa] = await db
    .select({ status: ondoAccounts.status, pin: ondoAccounts.shardSodexAccountId })
    .from(ondoAccounts)
    .where(eq(ondoAccounts.id, b.ondoAccountId ?? ""))
    .limit(1);
  if (oa?.status !== "active")
    throw new AppError(ErrorCode.ondoNotConnected, "Connect your Ondo Perps key first.");
  if (oa.pin === null || oa.pin !== b.sodexAccountId) throw notLinked();
  await assertOndoMarketFree(db, await ondoBotMarkets(db, b), b.id);
  return deps;
}

/**
 * "Before it starts" của bot `multi` (màn B): gộp kiểm tra SoDEX và Ondo theo từng mục. Mục có ở cả hai đạt khi cả hai
 * đạt (hiện số liệu của bên chưa đạt); mục chỉ một sàn có (builder fee, số dư SoDEX, đòn bẩy) giữ nguyên. Bot `multi`
 * không áp giới hạn rủi ro theo account (S14.1 mục 7): mục `risk_limits` mang `detail: "bot_only"` để UI ghi "Bot limits
 * only" thay vì "Fits account limits" (review #740). Dùng cho cả Start checks của bot đã lưu và dry-run lúc tạo.
 */
export function mergeStartChecks(sodex: StartChecks, ondo: StartChecks): StartChecks {
  const keys = [...new Set([...sodex.checks, ...ondo.checks].map((c) => c.key))];
  const checks = keys
    .map((key) => {
      const both = [sodex, ondo].flatMap((x) => x.checks.filter((c) => c.key === key));
      return both.find((c) => !c.ok) ?? both[0];
    })
    .filter((c): c is StartChecks["checks"][number] => c !== undefined)
    .map((c) => (c.key === CheckKey.riskLimits && c.ok ? { ...c, detail: "bot_only" } : c));
  return { checks, allOk: checks.every((c) => c.ok) };
}

/**
 * Resume bot Volume Builder Ondo bị pause vì trần chi phí tuần (`WEEKLY_COST_CAP`): chỉ khi phí của tuần thưởng hiện tại
 * (state engine, cùng hàm với chiến lược) đã dưới trần đang dùng: sang tuần mới hoặc đã nâng trần bằng Edit.
 */
export async function weeklyCapStillApplies(
  db: Db | DbTx,
  b: Pick<typeof bots.$inferSelect, "id" | "activeVersionId" | "reasonCode">,
  at: number,
): Promise<boolean> {
  if (b.reasonCode !== ReasonCode.weeklyCostCap) return false;
  const [v] = await db
    .select({ config: botVersions.config })
    .from(botVersions)
    .where(eq(botVersions.id, b.activeVersionId ?? ""))
    .limit(1);
  const cfg = volumeFarmSchema.safeParse(v?.config);
  if (!cfg.success || cfg.data.weeklyCostCap === undefined) return false;
  const [rt] = await db
    .select({ state: botRuntime.state })
    .from(botRuntime)
    .where(eq(botRuntime.botId, b.id))
    .limit(1);
  const state = (rt?.state ?? {}) as Pick<VolumeFarmState, "week">;
  return dec(farmWeekFees(state, at)).gte(cfg.data.weeklyCostCap);
}

/**
 * "Before it starts" của bot Ondo: key Ondo còn `active`, lệnh nhỏ nhất đạt min size của Ondo (`md:instr`), giá Ondo còn
 * mới. Không có builder fee (DEC-421 mục 5) và api chưa đọc số dư Ondo nên không có mục balance (không bịa số, quy tắc 8);
 * engine vẫn bị Ondo từ chối nếu thiếu margin.
 */
export async function ondoStartChecks(
  db: Db | DbTx,
  ondo: OndoBotDeps | undefined,
  b: Pick<typeof bots.$inferSelect, "strategy" | "ondoAccountId">,
  config: Record<string, unknown>,
  now: number,
): Promise<StartChecks> {
  // Hedge (#715): một phần phải đạt min size ở cả hai market, giá của cả hai còn mới (như checks của Hedge SoDEX).
  const markets = ondoMarketsOf(b.strategy, requirementOf(b.strategy, config).market, config);
  const keyOk = await ondoAccountActive(db, b.ondoAccountId);
  let minOk = true;
  let minData: Record<string, string | null> | undefined;
  let last: { price: string; at: number } | null = null;
  let fresh = true;
  for (const market of markets) {
    const [instr, l] =
      ondo === undefined
        ? [null, null]
        : await Promise.all([
            ondo.instrument(market).catch(() => null),
            ondo.lastPrice(market).catch(() => null),
          ]);
    if (last === null || (l !== null && l.at < last.at)) last = l ?? last;
    if (l === null || now - l.at > ONDO_PRICE_FRESH_MS) fresh = false;
    const rules = instr === null || instr.disabled ? undefined : ondoMarketRules(instr);
    const ok =
      rules !== undefined && l !== null && meetsMinSize(b.strategy, config, rules, l.price);
    if (ok || !minOk) continue;
    minOk = false;
    if (rules !== undefined && l !== null) {
      const d = minSizeDetail(b.strategy, config, rules, l.price);
      minData = {
        smallest: d.smallest,
        required: d.required,
        capitalField: d.capitalField,
        suggestedCapital: d.suggestedCapital,
        // Bot `multi`: ghi market Ondo để màn B biết leg nào thiếu.
        ...(markets.length > 1 || config.mode === HedgeMode.twoExchanges ? { market } : {}),
      };
    }
  }
  const checks: StartChecks["checks"] = [
    { key: CheckKey.apiKey, ok: keyOk, detail: null },
    {
      key: CheckKey.minSize,
      ok: minOk,
      detail: null,
      ...(minData === undefined ? {} : { data: minData }),
    },
    { key: CheckKey.riskLimits, ok: true, detail: null },
    {
      key: CheckKey.freshPrice,
      // Nhiều market (Hedge): mọi market có giá mới; `detail` là lúc của giá cũ nhất.
      ok: last !== null && fresh,
      detail: last === null ? null : new Date(last.at).toISOString(),
    },
  ];
  return { checks, allOk: checks.every((c) => c.ok) };
}
