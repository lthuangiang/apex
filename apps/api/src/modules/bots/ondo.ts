import { botRuntime, bots, botVersions, ondoAccounts, users, type Db, type DbTx } from "@drift/db";
import {
  AppError,
  BotState,
  CheckKey,
  ErrorCode,
  OndoEnvironment,
  ReasonCode,
  Strategy,
  UserRole,
  Venue,
  dec,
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
  vmQuotesPaused,
  type VolumeFarmState,
} from "@drift/strategies";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";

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
}

/** Chiến lược chạy được trên Ondo (DEC-421 mục 4). */
export const ONDO_STRATEGIES: readonly string[] = [Strategy.volumeMaker, Strategy.volumeFarm];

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

/** Chỉ Market Making / Volume Builder chạy trên Ondo (kiểm trước schema để lỗi chỉ đúng ô `venue`). */
export function assertOndoStrategy(strategy: string): void {
  if (!ONDO_STRATEGIES.includes(strategy))
    throw invalid({ venue: ["Ondo Perps runs Market Making and Volume Builder only."] });
}

/**
 * Config của bot Ondo (tạo và sửa): chiến lược được phép, market có trong `md:instr:ondo` và không bị tắt, đòn bẩy không
 * quá `maxLeverage` của market, Volume Builder bắt buộc có `weeklyCostCap` (DEC-421 mục 4, DEC-423). Không có trần đòn bẩy
 * theo account (Risk Center chỉ SoDEX, DEC-422).
 */
export async function assertOndoConfig(
  ondo: OndoBotDeps,
  strategy: string,
  config: Record<string, unknown>,
): Promise<void> {
  assertOndoStrategy(strategy);
  const market = requirementOf(strategy, config).market;
  const instr = await ondo.instrument(market).catch(() => null);
  if (instr === null || instr.disabled || ondoMarketRules(instr) === undefined)
    throw invalid({ market: ["Market not found on Ondo Perps."] });
  const fieldErrors: Record<string, string[]> = {};
  if (typeof config.leverage === "number") {
    const max = instr.maxLeverage === null ? 0 : Math.floor(Number(instr.maxLeverage));
    const issue = leverageCapIssue(config.leverage, Number.POSITIVE_INFINITY, max);
    if (issue !== null) fieldErrors.leverage = [issue];
  }
  if (strategy === Strategy.volumeFarm && config.weeklyCostCap === undefined)
    fieldErrors.weeklyCostCap = ["Required."];
  if (Object.keys(fieldErrors).length > 0) throw invalid(fieldErrors);
}

/** Trần chi phí mỗi tuần chỉ có nghĩa với tuần thưởng Ondo (DEC-423): bot SoDEX không nhận field này. */
export function assertNoWeeklyCap(strategy: string, config: Record<string, unknown>): void {
  if (strategy === Strategy.volumeFarm && config.weeklyCostCap !== undefined)
    throw invalid({ weeklyCostCap: ["Only for Ondo Perps."] });
}

/** Khoá theo market Ondo trong transaction, để hai lần Start / Resume cùng market không cùng qua kiểm tra. */
export async function lockOndoMarket(tx: DbTx, market: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ondo_market:${market}`}))`);
}

/**
 * Mỗi market Ondo chỉ một bot team đang chạy / pause (DEC-421 mục 4: Ondo cấm self-trading, các tài khoản team không được
 * khớp chéo nhau). Xét bot Ondo của mọi user, bỏ chính bot `selfId`. 409 `ONDO_MARKET_TAKEN`.
 */
export async function assertOndoMarketFree(
  db: Db | DbTx,
  market: string,
  selfId: string | null,
): Promise<void> {
  const [other] = await db
    .select({ id: bots.id })
    .from(bots)
    .where(
      and(
        eq(bots.venue, Venue.ondo),
        eq(bots.market, market),
        inArray(bots.state, HOLDING_STATES),
        ...(selfId === null ? [] : [ne(bots.id, selfId)]),
      ),
    )
    .limit(1);
  if (other !== undefined)
    throw new AppError(
      ErrorCode.ondoMarketTaken,
      "Another team bot is already running on this Ondo market.",
      { market, botId: other.id },
    );
}

/**
 * Start / Resume bot Ondo: công tắc + role team, key Ondo của bot còn `active`, market còn trống (kiểm sơ bộ; kiểm lại
 * dưới khoá trong transaction bằng `lockOndoMarket` + `assertOndoMarketFree`).
 */
export async function assertOndoRunnable(
  db: Db | DbTx,
  ondo: OndoBotDeps | undefined,
  userId: string,
  b: Pick<typeof bots.$inferSelect, "id" | "market" | "ondoAccountId">,
): Promise<void> {
  await assertOndoAvailable(db, ondo, userId);
  if (!(await ondoAccountActive(db, b.ondoAccountId)))
    throw new AppError(ErrorCode.ondoNotConnected, "Connect your Ondo Perps key first.");
  await assertOndoMarketFree(db, b.market, b.id);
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
  const market = requirementOf(b.strategy, config).market;
  const keyOk = await ondoAccountActive(db, b.ondoAccountId);
  const [instr, last] =
    ondo === undefined
      ? [null, null]
      : await Promise.all([
          ondo.instrument(market).catch(() => null),
          ondo.lastPrice(market).catch(() => null),
        ]);
  const rules = instr === null || instr.disabled ? undefined : ondoMarketRules(instr);
  let minOk = false;
  let minData: Record<string, string | null> | undefined;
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
      ok: last !== null && now - last.at <= ONDO_PRICE_FRESH_MS,
      detail: last === null ? null : new Date(last.at).toISOString(),
    },
  ];
  return { checks, allOk: checks.every((c) => c.ok) };
}

/**
 * Market Making Ondo đang rút báo giá quanh giờ mở cửa (`vmQuotesPaused` của state engine, DEC-423 mục 4), cho nhãn
 * "Quotes paused" của web (#678). Chỉ bot đang Running; bot SoDEX / chiến lược khác luôn false.
 */
export function quotesPausedOf(
  b: Pick<typeof bots.$inferSelect, "venue" | "strategy" | "state">,
  state: unknown,
): boolean {
  return (
    b.venue === Venue.ondo &&
    b.strategy === Strategy.volumeMaker &&
    b.state === BotState.running &&
    vmQuotesPaused(state) !== null
  );
}
