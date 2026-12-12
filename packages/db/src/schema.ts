import { ApiKeyStatus, BotVenue, SodexNetwork, UserRole, Venue } from "@drift/shared";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  date,
  doublePrecision,
  numeric,
  primaryKey,
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  pgView,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { v7 as uuidv7 } from "uuid";

// Schema P3 (docs/DOMAIN.md mục 7.5, CODING_STANDARDS C8). Bảng của phase sau thêm bằng migration mới.

const id = () =>
  uuid("id")
    .primaryKey()
    .$defaultFn(() => uuidv7());

/**
 * Sàn của account / bot (DEC-421). Mọi dòng cũ là `sodex` nhờ default; engine chỉ nạp account và bot `sodex` vào cổng SoDEX.
 */
const venue = () =>
  text("venue", { enum: [Venue.sodex, Venue.ondo] })
    .notNull()
    .default(Venue.sodex);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

const tstz = (name: string) => timestamp(name, { withTimezone: true });

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull(),
    walletAddress: text("wallet_address"),
    displayName: text("display_name"),
    timezone: text("timezone").notNull().default("Asia/Ho_Chi_Minh"),
    numberFormat: text("number_format").notNull().default("en-US"),
    /** Max loss mặc định cho bot mới (% vốn của bot); null = chưa đặt (Settings › Trading defaults). */
    defaultMaxLossPct: numeric("default_max_loss_pct", { precision: 10, scale: 4 }),
    /** Đã seed watchlist từ goals một lần (UI_REVIEW M2); sau đó bỏ hết market cũng không seed lại. */
    watchlistSeededAt: timestamp("watchlist_seeded_at", { withTimezone: true }),
    /** Xoá tài khoản: dữ liệu cá nhân bị xoá, dòng giữ lại cho audit (Settings › Profile). */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** Hash scrypt của mật khẩu (DEC-76); null = account chỉ đăng nhập bằng OTP email. */
    passwordHash: text("password_hash"),
    /** Số lần sai mật khẩu liên tiếp; đủ ngưỡng thì khoá tới `loginLockedUntil` (DEC-76). */
    failedLogins: integer("failed_logins").notNull().default(0),
    loginLockedUntil: timestamp("login_locked_until", { withTimezone: true }),
    /** Market Making và Volume Farming mở cho mọi tài khoản (DEC-94); team tắt được từng người ở Users. */
    volumeBots: boolean("volume_bots").notNull().default(true),
    /** AI Desk: team bật theo tài khoản ở Users (DEC-105). */
    aiDesk: boolean("ai_desk").notNull().default(true),
    /** AI Adaptive DCA (Beta, DEC-107): cờ riêng (DEC-192), bật cho mọi tài khoản (DEC-218); team tắt được ở Users. */
    adaptiveDca: boolean("adaptive_dca").notNull().default(true),
    /**
     * Signal Research (BETA, #423): mục Signal Research trên menu chính cho người dùng test; team bật theo tài khoản ở
     * Users, mặc định tắt. Role team luôn thấy, không cần cờ.
     */
    signalResearch: boolean("signal_research").notNull().default(false),
    twofaEnabled: boolean("twofa_enabled").notNull().default(false),
    /** Secret TOTP đã mã hoá (AES-256-GCM); null khi chưa bật. */
    twofaSecret: text("twofa_secret"),
    /** Secret đang chờ xác nhận ở bước enroll. */
    twofaPendingSecret: text("twofa_pending_secret"),
    /** Bước thời gian TOTP đã dùng gần nhất, chống dùng lại mã. */
    twofaLastStep: bigint("twofa_last_step", { mode: "number" }),
    role: text("role", { enum: [UserRole.user, UserRole.team] })
      .notNull()
      .default(UserRole.user),
    ...timestamps,
  },
  (t) => [uniqueIndex("users_email_key").on(sql`lower(${t.email})`)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    /** sha256 của token trong cookie; token gốc không lưu. */
    tokenHash: text("token_hash").notNull(),
    /** Hết hạn trượt (7 ngày kể từ lần dùng cuối, DEC-28). */
    expiresAt: tstz("expires_at").notNull(),
    /** Trần tuyệt đối 30 ngày kể từ lúc đăng nhập. */
    absoluteExpiresAt: tstz("absolute_expires_at").notNull(),
    lastSeenAt: tstz("last_seen_at").notNull().defaultNow(),
    revokedAt: tstz("revoked_at"),
    /** Lần cuối nhập đúng mã 2FA trên phiên này; trong 2 giờ sau đó không hỏi lại (DEC-115). */
    twofaVerifiedAt: tstz("twofa_verified_at"),
    ip: inet("ip"),
    userAgent: text("user_agent"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("sessions_token_hash_key").on(t.tokenHash),
    index("sessions_user_id_idx").on(t.userId),
  ],
);

export const emailOtps = pgTable(
  "email_otps",
  {
    id: id(),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    attempts: smallint("attempts").notNull().default(0),
    consumedAt: tstz("consumed_at"),
    ...timestamps,
  },
  (t) => [index("email_otps_email_idx").on(sql`lower(${t.email})`, t.createdAt)],
);

export const twofaBackupCodes = pgTable(
  "twofa_backup_codes",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    codeHash: text("code_hash").notNull(),
    usedAt: tstz("used_at"),
    ...timestamps,
  },
  (t) => [index("twofa_backup_codes_user_id_idx").on(t.userId)],
);

export const sodexAccounts = pgTable(
  "sodex_accounts",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    address: text("address").notNull(),
    sodexAccountId: bigint("sodex_account_id", { mode: "bigint" }).notNull(),
    network: text("network", { enum: [SodexNetwork.mainnet, SodexNetwork.testnet] }).notNull(),
    status: text("status", { enum: ["connecting", "connected", "disconnected"] }).notNull(),
    venue: venue(),
    ...timestamps,
  },
  (t) => [
    index("sodex_accounts_user_id_idx").on(t.userId),
    uniqueIndex("sodex_accounts_network_account_key").on(t.network, t.sodexAccountId),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: id(),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    name: text("name").notNull(),
    publicKey: text("public_key").notNull(),
    /** Private key đã mã hoá; chỉ `signer` giải mã được. */
    ciphertext: text("ciphertext").notNull(),
    kmsKeyRef: text("kms_key_ref").notNull(),
    last4: text("last4").notNull(),
    permissionsMask: integer("permissions_mask").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    lastUsedAt: tstz("last_used_at"),
    /** `pending` = signer đã sinh key, SoDEX chưa xác nhận. */
    status: text("status", {
      enum: ["pending", ApiKeyStatus.active, ApiKeyStatus.expired, ApiKeyStatus.deleted],
    }).notNull(),
    ...timestamps,
  },
  (t) => [index("api_keys_sodex_account_id_idx").on(t.sodexAccountId)],
);

export const builderApprovals = pgTable(
  "builder_approvals",
  {
    id: id(),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    builderId: bigint("builder_id", { mode: "bigint" }).notNull(),
    /** null = SoDEX không trả approval nào cho DRIFT trên engine này. */
    maxFeeRateSpot: integer("max_fee_rate_spot"),
    maxFeeRatePerps: integer("max_fee_rate_perps"),
    readBackAt: tstz("read_back_at").notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("builder_approvals_account_builder_key").on(t.sodexAccountId, t.builderId)],
);

/**
 * Mỗi chữ ký master wallet (đăng ký key, approve / revoke phí). Server dựng message, ví ký,
 * server kiểm tra chữ ký rồi gửi SoDEX và đọc lại. `unknown` = gửi rồi nhưng không rõ kết quả.
 */
export const sodexSignatureRequests = pgTable(
  "sodex_signature_requests",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    action: text("action", {
      enum: [
        "add_api_key",
        "approve_builder_fee",
        "revoke_builder_fee",
        "revoke_api_key_spot",
        "revoke_api_key_perps",
      ],
    }).notNull(),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id),
    /** Message EIP-712 đã dựng (uint64 dạng chuỗi). */
    message: jsonb("message").notNull(),
    status: text("status", { enum: ["pending", "succeeded", "failed", "unknown"] }).notNull(),
    sodexError: text("sodex_error"),
    expiresAt: tstz("expires_at").notNull(),
    submittedAt: tstz("submitted_at"),
    resolvedAt: tstz("resolved_at"),
    ...timestamps,
  },
  (t) => [
    index("sodex_signature_requests_user_id_idx").on(t.userId, t.createdAt),
    index("sodex_signature_requests_account_idx").on(t.sodexAccountId),
    index("sodex_signature_requests_api_key_idx").on(t.apiKeyId),
  ],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    id: id(),
    key: uuid("key").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    requestHash: text("request_hash").notNull(),
    statusCode: smallint("status_code"),
    response: jsonb("response"),
    /**
     * `null` = đang chạy (chưa có `status_code`) hoặc đã xong; `failed_unknown` = handler lỗi khi có thể đã có
     * tác dụng phụ, không chạy lại (#316). Dòng cũ để null nên vẫn đọc như trước.
     */
    outcome: text("outcome"),
    /** Mã lỗi (ErrorCode) của lần chạy `failed_unknown`. */
    errorCode: text("error_code"),
    expiresAt: tstz("expires_at").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("idempotency_keys_user_key").on(t.userId, t.key),
    index("idempotency_keys_expires_at_idx").on(t.expiresAt),
  ],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    userId: uuid("user_id").references(() => users.id),
    action: text("action").notNull(),
    target: text("target"),
    metadata: jsonb("metadata").notNull().default({}),
    ip: inet("ip"),
    occurredAt: tstz("occurred_at").notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [index("audit_log_user_id_idx").on(t.userId, t.occurredAt)],
);

/**
 * Từng bước của màn Connect SoDEX phía trình duyệt (DEC-114): mở trang, ví hiện ra, chọn ví, lỗi ví, chữ ký. Chỉ để
 * team hỗ trợ khách bị kẹt; không chứa chữ ký, key hay secret. `attemptId` gom các bước của một lần mở trang.
 */
export const connectEvents = pgTable(
  "connect_events",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    attemptId: uuid("attempt_id").notNull(),
    type: text("type").notNull(),
    data: jsonb("data").notNull().default({}),
    occurredAt: tstz("occurred_at").notNull().defaultNow(),
  },
  (t) => [
    index("connect_events_user_idx").on(t.userId, t.occurredAt),
    index("connect_events_time_idx").on(t.occurredAt),
  ],
);

// ---------- P4: dữ liệu ----------

const money = (name: string) => numeric(name, { precision: 38, scale: 18 });

/** Onboarding bước 3: một lần import lịch sử. `progress`/`coverage` theo từng loại dữ liệu. */
export const imports = pgTable(
  "imports",
  {
    id: id(),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    status: text("status", { enum: ["queued", "running", "done", "failed"] }).notNull(),
    progress: jsonb("progress").notNull().default({}),
    coverage: jsonb("coverage"),
    error: text("error"),
    startedAt: tstz("started_at"),
    finishedAt: tstz("finished_at"),
    ...timestamps,
  },
  (t) => [index("imports_account_idx").on(t.sodexAccountId, t.createdAt)],
);

/** Fill lịch sử đã import (cả lệnh ngoài DRIFT). Khác bảng `fills` của bot (P6). */
export const historyTrades = pgTable(
  "history_trades",
  {
    id: id(),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    engine: text("engine", { enum: ["spot", "perps"] }).notNull(),
    tradeId: bigint("trade_id", { mode: "bigint" }).notNull(),
    orderId: bigint("order_id", { mode: "bigint" }).notNull(),
    clOrdId: text("cl_ord_id").notNull(),
    market: text("market").notNull(),
    side: text("side", { enum: ["BUY", "SELL"] }).notNull(),
    price: money("price").notNull(),
    quantity: money("quantity").notNull(),
    /** Đã gồm builder fee. */
    fee: money("fee"),
    builderFee: money("builder_fee"),
    feeCoin: text("fee_coin"),
    isMaker: boolean("is_maker"),
    tradedAt: tstz("traded_at").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("history_trades_key").on(t.sodexAccountId, t.engine, t.tradeId),
    index("history_trades_account_time_idx").on(t.sodexAccountId, t.tradedAt),
  ],
);

export const historyPositions = pgTable(
  "history_positions",
  {
    id: id(),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    positionId: bigint("position_id", { mode: "bigint" }).notNull(),
    market: text("market").notNull(),
    side: text("side").notNull(),
    avgEntryPrice: money("avg_entry_price").notNull(),
    avgClosePrice: money("avg_close_price").notNull(),
    closedSize: money("closed_size").notNull(),
    tradingFee: money("trading_fee").notNull(),
    realizedPnl: money("realized_pnl").notNull(),
    leverage: integer("leverage").notNull(),
    openedAt: tstz("opened_at").notNull(),
    closedAt: tstz("closed_at").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("history_positions_key").on(t.sodexAccountId, t.positionId),
    index("history_positions_account_time_idx").on(t.sodexAccountId, t.closedAt),
  ],
);

/** `funding_payments` (DOMAIN.md) dùng cho cả lịch sử import; `bot_id` null với dữ liệu import. */
export const fundingPayments = pgTable(
  "funding_payments",
  {
    id: id(),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    botId: uuid("bot_id"),
    positionId: bigint("position_id", { mode: "bigint" }).notNull(),
    market: text("market").notNull(),
    /** Dương = trả, âm = nhận (theo tài liệu field `fundingFee`). */
    amount: money("amount").notNull(),
    paidAt: tstz("paid_at").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("funding_payments_key").on(t.sodexAccountId, t.positionId, t.paidAt),
    index("funding_payments_bot_idx").on(t.botId),
  ],
);

export const accountAnalyses = pgTable(
  "account_analyses",
  {
    id: id(),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    importId: uuid("import_id").references(() => imports.id),
    periodStart: tstz("period_start"),
    periodEnd: tstz("period_end"),
    metrics: jsonb("metrics").notNull(),
    computedAt: tstz("computed_at").notNull(),
    ...timestamps,
  },
  (t) => [
    index("account_analyses_account_idx").on(t.sodexAccountId, t.computedAt),
    index("account_analyses_import_idx").on(t.importId),
  ],
);

/** Timescale hypertable (migration tạo hypertable). Khoá (market, ts). */
export const candles1m = pgTable(
  "candles_1m",
  {
    market: text("market").notNull(),
    ts: tstz("ts").notNull(),
    open: money("open").notNull(),
    high: money("high").notNull(),
    low: money("low").notNull(),
    close: money("close").notNull(),
    volume: money("volume").notNull(),
  },
  (t) => [primaryKey({ columns: [t.market, t.ts] })],
);

/** Funding rate theo kỳ của từng market, do `marketdata` ghi (SoDEX không có lịch sử funding thị trường). */
export const fundingRates = pgTable(
  "funding_rates",
  {
    market: text("market").notNull(),
    fundingTime: tstz("funding_time").notNull(),
    rate: numeric("rate", { precision: 38, scale: 18 }).notNull(),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.market, t.fundingTime] })],
);

export const marketStatsDaily = pgTable(
  "market_stats_daily",
  {
    market: text("market").notNull(),
    engine: text("engine", { enum: ["spot", "perps"] }).notNull(),
    date: date("date").notNull(),
    sigma30: doublePrecision("sigma30"),
    p5: money("p5"),
    p50: money("p50"),
    p95: money("p95"),
    lastPrice: money("last_price"),
    trend: doublePrecision("trend"),
    rangeScore: doublePrecision("range_score"),
    fundingAvg7d: numeric("funding_avg7d", { precision: 38, scale: 18 }),
    fundingPos21: doublePrecision("funding_pos21"),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.market, t.date] })],
);

/** Outbox (ARCHITECTURE.md mục 3.3.4): ghi cùng transaction với thay đổi trạng thái; relay publish sang NATS. */
export const outbox = pgTable(
  "outbox",
  {
    id: id(),
    topic: text("topic").notNull(),
    payload: jsonb("payload").notNull(),
    publishedAt: tstz("published_at"),
    ...timestamps,
  },
  (t) => [
    index("outbox_unpublished_idx")
      .on(t.createdAt)
      .where(sql`${t.publishedAt} is null`),
    // Đọc theo topic và thời gian (tin team_ops, trang Ops của team).
    index("outbox_topic_created_idx").on(t.topic, t.createdAt),
    // Mốc Start / Stop của bot từ dòng `user.<account>.bot` (bất biến prod, trang Ops): theo botId trong payload.
    index("outbox_bot_state_idx")
      .on(sql`(${t.payload}->>'botId')`, t.createdAt)
      .where(sql`${t.topic} like 'user.%.bot'`),
  ],
);

// ---------- P6: engine ----------

const BOT_STATES = [
  "draft",
  "starting",
  "running",
  "pausing",
  "paused",
  "resuming",
  "stopping",
  "stopped",
  "archived",
] as const;
const ORDER_STATUSES = [
  "open",
  "partially_filled",
  "filled",
  "cancelled",
  "rejected",
  "unknown",
  "not_placed",
] as const;

export const bots = pgTable(
  "bots",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    /**
     * Account SoDEX của bot `sodex` và của leg SoDEX của bot `multi` (DEC-439); null với bot `ondo` (CHECK
     * `bots_venue_account_ck`, DEC-422).
     */
    sodexAccountId: uuid("sodex_account_id").references(() => sodexAccounts.id),
    /** Account Ondo Perps của bot `ondo` và của leg Ondo của bot `multi` (DEC-421, DEC-422, DEC-439); null với bot `sodex`. */
    ondoAccountId: uuid("ondo_account_id").references((): AnyPgColumn => ondoAccounts.id),
    strategy: text("strategy").notNull(),
    market: text("market").notNull(),
    engine: text("engine", { enum: ["spot", "perps", "spot+perps"] }).notNull(),
    name: text("name").notNull(),
    state: text("state", { enum: BOT_STATES }).notNull(),
    /**
     * `paper`: lệnh chỉ mô phỏng trong DRIFT, không bao giờ lên SoDEX (DEC-105). Không đổi tại chỗ: dùng tiền thật
     * là tạo bot mới.
     */
    mode: text("mode", { enum: ["live", "paper"] })
      .notNull()
      .default("live"),
    /**
     * Sàn bot giao dịch (DEC-421); luôn trùng `venue` của account. `sodex` / `ondo`: đúng một trong `sodex_account_id` /
     * `ondo_account_id` có giá trị (DEC-422). `multi` (DEC-439, chỉ Hedge `two_exchanges`): có cả hai, hai account của
     * cùng user và account SoDEX là account đã ghim của account Ondo (`ondo_accounts.shard_sodex_account_id`; API kiểm,
     * CHECK không kiểm được chéo bảng). Engine chỉ nạp bot `ondo` / `multi` khi `ONDO_ENABLED` bật.
     */
    venue: text("venue", { enum: [BotVenue.sodex, BotVenue.ondo, BotVenue.multi] })
      .notNull()
      .default(BotVenue.sodex),
    reasonCode: text("reason_code"),
    needsAttention: boolean("needs_attention").notNull().default(false),
    /** Người dùng chọn đóng vị thế khi Stop (DEC-81); engine đọc lúc xử lý `stopping`. */
    closeOnStop: boolean("close_on_stop").notNull().default(false),
    /**
     * Vị thế thật trên SoDEX khác sổ cái của bot sau khi đã đối soát trade (kiểm tra vị thế, DEC-306), theo market Perps:
     * `real` / `ledger` lúc phát hiện, `since` (ISO). Có dòng thì bot chỉ được gửi lệnh không làm tăng |vị thế thật| và
     * lãi / lỗ hiện "Not available". null = khớp.
     */
    positionMismatch:
      jsonb("position_mismatch").$type<
        Record<
          string,
          { real: string; ledger: string; since: string; cause?: "trades" | "version" }
        >
      >(),
    activeVersionId: uuid("active_version_id"),
    /**
     * Bot `news_signal`: Signal research version gốc đã dùng để tạo bot (DEC-360). Null với mọi chiến lược khác. Bot chỉ
     * được thu hẹp version này (`narrowsVersion`).
     */
    signalVersionId: uuid("signal_version_id").references((): AnyPgColumn => signalBotVersions.id),
    archivedAt: tstz("archived_at"),
    ...timestamps,
  },
  (t) => [
    index("bots_user_idx").on(t.userId),
    index("bots_account_state_idx").on(t.sodexAccountId, t.state),
    index("bots_ondo_account_state_idx").on(t.ondoAccountId, t.state),
    check(
      "bots_venue_account_ck",
      sql`(${t.venue} = 'sodex' and ${t.sodexAccountId} is not null and ${t.ondoAccountId} is null) or (${t.venue} = 'ondo' and ${t.ondoAccountId} is not null and ${t.sodexAccountId} is null) or (${t.venue} = 'multi' and ${t.sodexAccountId} is not null and ${t.ondoAccountId} is not null and ${t.strategy} = 'hedge')`,
    ),
  ],
);

export const botVersions = pgTable(
  "bot_versions",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    version: integer("version").notNull(),
    config: jsonb("config").notNull(),
    paramSource: text("param_source", { enum: ["ai", "ai_edited", "manual"] }).notNull(),
    aiSuggestionId: uuid("ai_suggestion_id"),
    status: text("status", { enum: ["pending", "active", "superseded", "rejected"] }).notNull(),
    appliedAt: tstz("applied_at"),
    ...timestamps,
  },
  (t) => [uniqueIndex("bot_versions_bot_version_key").on(t.botId, t.version)],
);

/** State của strategy (jsonb) để engine chạy tiếp sau khi chuyển shard. Ghi kèm `epoch`. */
export const botRuntime = pgTable("bot_runtime", {
  botId: uuid("bot_id")
    .primaryKey()
    .references(() => bots.id),
  versionId: uuid("version_id").notNull(),
  state: jsonb("state").notNull(),
  epoch: bigint("epoch", { mode: "number" }).notNull(),
  /**
   * Đòn bẩy + margin mode SoDEX đã xác nhận cho version `versionId` (khoá `market:leverage:mode`). Runner nạp lại (chuyển
   * shard, khởi động lại) cùng version thì không đặt / ghi "Leverage set" lại (DEC-302).
   */
  leverageDone: jsonb("leverage_done").$type<{ versionId: string; keys: string[] }>(),
  ...timestamps,
});

/**
 * Pool Bot (`pool_maker`, P2 #758, DEC-447): mẫu "trong band" gộp theo giờ, cho chỉ số "In band (24 h)" của trang Agent.
 * Engine lấy một mẫu mỗi phút cho mỗi bậc × phía khi bot `running` và có sổ mới (`poolBandSample`): `samples` + 1, và
 * `in_band` + 1 nếu mọi lệnh mở của bậc phía đó đang nằm trong band. Dòng cũ hơn 48 giờ bị engine xoá. Tối đa
 * 48 giờ × 3 bậc × 2 phía = 288 dòng mỗi bot.
 */
export const poolBandHours = pgTable(
  "pool_band_hours",
  {
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    /** Đầu giờ UTC của mẫu. */
    hour: tstz("hour").notNull(),
    /** Bậc, 0 = L1. */
    level: smallint("level").notNull(),
    side: text("side").$type<"buy" | "sell">().notNull(),
    samples: integer("samples").notNull(),
    inBand: integer("in_band").notNull(),
  },
  (t) => [primaryKey({ columns: [t.botId, t.hour, t.level, t.side] })],
);

export const orders = pgTable(
  "orders",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    /** Account SoDEX của lệnh; null với lệnh Ondo (CHECK `orders_venue_account_ck`, DEC-422). */
    sodexAccountId: uuid("sodex_account_id").references(() => sodexAccounts.id),
    /** Account Ondo Perps của lệnh (DEC-422); null với lệnh SoDEX. */
    ondoAccountId: uuid("ondo_account_id").references((): AnyPgColumn => ondoAccounts.id),
    clOrdId: text("cl_ord_id").notNull(),
    sodexOrderId: bigint("sodex_order_id", { mode: "bigint" }),
    /** Order ID của sàn không phải SoDEX (Ondo: chuỗi hex 128 bit, DEC-422); null với lệnh SoDEX. */
    venueOrderId: text("venue_order_id"),
    market: text("market").notNull(),
    engine: text("engine", { enum: ["spot", "perps"] }).notNull(),
    side: text("side", { enum: ["buy", "sell"] }).notNull(),
    type: text("type", { enum: ["limit", "market"] }).notNull(),
    timeInForce: text("time_in_force").notNull(),
    price: money("price"),
    size: money("size").notNull(),
    filledSize: money("filled_size").notNull().default("0"),
    avgPrice: money("avg_price"),
    status: text("status", { enum: ORDER_STATUSES }).notNull(),
    reduceOnly: boolean("reduce_only").notNull().default(false),
    builderFee: money("builder_fee"),
    tag: text("tag").notNull(),
    epoch: bigint("epoch", { mode: "number" }).notNull(),
    submittedAt: tstz("submitted_at"),
    ackedAt: tstz("acked_at"),
    reconciledAt: tstz("reconciled_at"),
    rejectCode: text("reject_code"),
    rejectMessage: text("reject_message"),
    /**
     * Lúc engine đã báo chiến lược lệnh này kết thúc (`orderDone` / `orderReject`); chỉ báo một lần dù user stream và
     * đối soát cùng thấy (P0.1, rà soát strategy 2026-11-14).
     */
    doneFedAt: tstz("done_fed_at"),
    /**
     * Lần đầu một lần tra SoDEX THÀNH CÔNG xác nhận lệnh SoDEX đã nhận không còn ở đâu (không lệnh mở, không lịch sử,
     * không trade) và lệnh thành `unknown` (DEC-303). Bỏ cuộc và Stop thôi chờ tính từ đây.
     */
    missingConfirmedAt: tstz("missing_confirmed_at"),
    /** Lúc engine bỏ cuộc đối soát lệnh `unknown` (Needs attention + Decisions một lần); lệnh rời truy vấn mỗi vòng. */
    unknownGaveUpAt: tstz("unknown_gave_up_at"),
    /**
     * Bối cảnh lúc đặt do chiến lược gắn (Market Making, `mmOrderContextSchema` ở `@drift/shared/mm-quote`, #233): ghi
     * cùng dòng `unknown` trước khi gửi. Chỉ cho trang team; API không gửi cột này. Null với lệnh cũ / chiến lược khác.
     */
    context: jsonb("context").$type<Record<string, unknown>>(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("orders_account_cl_ord_key").on(t.sodexAccountId, t.clOrdId),
    // CHECK đúng một account (DEC-422): migration 0071 thêm bằng NOT VALID (không quét bảng nóng lúc deploy), VALIDATE
    // sau theo docs/DEPLOY.md. Index duy nhất `(ondo_account_id, cl_ord_id)` của lệnh Ondo do scheduler tạo bằng
    // CONCURRENTLY (`apps/scheduler/src/hot-indexes.ts`, DEC-420), không khai báo ở đây.
    check(
      "orders_venue_account_ck",
      sql`(${t.sodexAccountId} is not null) <> (${t.ondoAccountId} is not null)`,
    ),
    index("orders_bot_idx").on(t.botId, t.createdAt),
    /**
     * Lệnh đã khớp theo bot (Signal Analysis, #233): bỏ qua các lệnh báo giá không khớp (phần lớn lệnh Market Making) khi
     * cộng vị thế / ghép fill.
     */
    index("orders_bot_filled_idx")
      .on(t.botId, t.createdAt)
      .where(sql`${t.filledSize} > 0`),
    index("orders_status_idx").on(t.status),
    // `orders_context_created_idx` (created_at) WHERE context IS NOT NULL: KHÔNG khai báo ở đây. Job retention của
    // scheduler (#229) tự tạo bằng CREATE INDEX CONCURRENTLY để không chặn ghi (apps/scheduler/src/snapshot-retention.ts);
    // khai báo ở đây thì drizzle-kit sẽ sinh CREATE INDEX thường trong migration kế tiếp.
    // Cũng KHÔNG khai báo, cùng lý do (#668, scheduler tự tạo bằng CONCURRENTLY ở apps/scheduler/src/hot-indexes.ts):
    // `orders_cancelled_unknown_submitted_idx` (submitted_at) WHERE status IN ('cancelled','unknown'),
    // `orders_bot_open_idx` (bot_id) WHERE status IN ('open','partially_filled','unknown'),
    // `orders_bot_filled_status_idx` (bot_id) WHERE status IN ('filled','partially_filled').
  ],
);

export const fills = pgTable(
  "fills",
  {
    id: id(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    sodexTradeId: bigint("sodex_trade_id", { mode: "bigint" }).notNull(),
    price: money("price").notNull(),
    size: money("size").notNull(),
    /** Đã gồm builder fee. */
    fee: money("fee").notNull(),
    builderFee: money("builder_fee"),
    feeCoin: text("fee_coin"),
    isMaker: boolean("is_maker"),
    filledAt: tstz("filled_at").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("fills_trade_key").on(t.sodexTradeId),
    index("fills_order_idx").on(t.orderId),
    /** Tổng theo kỳ của Platform Stats (volume, builder fee, Net cost / $1M) lọc theo giờ khớp. */
    index("fills_filled_at_idx").on(t.filledAt),
  ],
);

export const botEvents = pgTable(
  "bot_events",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    type: text("type").notNull(),
    decision: text("decision"),
    why: text("why"),
    result: text("result"),
    payload: jsonb("payload").notNull().default({}),
    occurredAt: tstz("occurred_at").notNull(),
    ...timestamps,
  },
  (t) => [
    index("bot_events_bot_idx").on(t.botId, t.occurredAt),
    // `bot_events_signal_idx` (occurred_at) WHERE payload ? 'signal': KHÔNG khai báo ở đây, job retention của scheduler
    // (#229) tự tạo bằng CREATE INDEX CONCURRENTLY (xem `orders_context_created_idx`).
  ],
);

/**
 * Review sau khi chạy của bot Volume Builder (DEC-131): chạy lại lối thoát trên lệnh vào thật với nhiều bộ tham số.
 * Worker `backtest` tính (cùng hàng đợi `backtest.run`, payload `{ reviewId }`); `result` theo `botReviewResultSchema`.
 */
export const botReviews = pgTable(
  "bot_reviews",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    status: text("status", {
      enum: ["queued", "running", "done", "failed", "unavailable"],
    }).notNull(),
    result: jsonb("result"),
    error: text("error"),
    /** Version đã tạo từ đề xuất này (nút Use these settings), null nếu chưa áp dụng. */
    appliedVersion: integer("applied_version"),
    finishedAt: tstz("finished_at"),
    ...timestamps,
  },
  (t) => [index("bot_reviews_bot_idx").on(t.botId, t.createdAt)],
);

/**
 * Builder fee riêng theo user × chiến lược do team đặt (DEC-159), phần mười bp, 0–`DRIFT_BUILDER_FEE_RATE`.
 * Không có dòng = mặc định của chiến lược (`builderFeeRateOf`).
 */
export const userBuilderFees = pgTable(
  "user_builder_fees",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    strategy: text("strategy").notNull(),
    rate: integer("rate").notNull(),
    /** Thành viên team đặt mức này. */
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => users.id),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.strategy] }),
    check("user_builder_fees_rate_range", sql`${t.rate} >= 0 and ${t.rate} <= 10`),
  ],
);

/**
 * Builder fee theo bậc volume (DEC-258): scheduler tính lại mỗi giờ từ volume 30 ngày. Chỉ có dòng khi mức
 * khác mặc định. Mức team đặt ở `user_builder_fees` luôn thắng.
 */
export const userFeeTiers = pgTable(
  "user_fee_tiers",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    strategy: text("strategy").notNull(),
    rate: integer("rate").notNull(),
    /** Volume tiền thật của chiến lược trong 30 ngày lúc tính (USD). */
    volume: numeric("volume", { precision: 38, scale: 18 }).notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.strategy] }),
    check("user_fee_tiers_rate_range", sql`${t.rate} >= 1 and ${t.rate} <= 10`),
  ],
);

export const shardEpochs = pgTable("shard_epochs", {
  shard: integer("shard").primaryKey(),
  epoch: bigint("epoch", { mode: "number" }).notNull(),
  owner: text("owner").notNull(),
  acquiredAt: tstz("acquired_at").notNull(),
});

/** Mục tiêu ở onboarding bước 5 (DOMAIN.md mục 7.5). Một dòng mỗi user; lưu lại thì ghi đè. */
export const goals = pgTable("goals", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id),
  goal: text("goal", { enum: ["automate", "range", "accumulate", "steady"] }).notNull(),
  capital: numeric("capital", { precision: 38, scale: 18 }).notNull(),
  /** "5" | "10" | "20" | "unsure" (unsure tính như 5). */
  maxDrop: text("max_drop", { enum: ["5", "10", "20", "unsure"] }).notNull(),
  markets: text("markets").array().notNull(),
  ...timestamps,
});

/** Watchlist của Overview (UI_REVIEW M2, DEC-74): tối đa 8 market, thứ tự theo `position`. */
export const watchlistItems = pgTable(
  "watchlist_items",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    market: text("market").notNull(),
    engine: text("engine", { enum: ["spot", "perps"] }).notNull(),
    position: smallint("position").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.market] })],
);

/** Kết quả engine đề xuất (RECO_ENGINE.md mục 10.6). `bot_versions.ai_suggestion_id` trỏ tới đây. */
export const aiSuggestions = pgTable(
  "ai_suggestions",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    context: text("context", { enum: ["onboarding", "create", "retune", "desk"] }).notNull(),
    /** Id tất định do engine tính (cùng đầu vào → cùng id). */
    engineId: text("engine_id").notNull(),
    role: text("role", { enum: ["best", "add_on", "single"] }).notNull(),
    strategy: text("strategy").notNull(),
    market: text("market").notNull(),
    capital: numeric("capital", { precision: 38, scale: 18 }).notNull(),
    values: jsonb("values").notNull(),
    reasons: jsonb("reasons").notNull(),
    basis: text("basis").notNull(),
    /** Chiến lược không được chọn và lý do, lưu cùng lần đề xuất (AI Desk › Why this one). */
    notSuggested: jsonb("not_suggested"),
    /** Mức chịu lỗ (%) của lần đề xuất, để trang Why this one hiện đúng câu trả lời. */
    maxDrop: text("max_drop"),
    inputsVersion: text("inputs_version").notNull(),
    computedAt: tstz("computed_at").notNull(),
    ...timestamps,
  },
  (t) => [index("ai_suggestions_user_idx").on(t.userId, t.computedAt)],
);

/** Kết quả backtest (BACKTEST.md mục 11). Cache theo (strategy, market, params_hash, period_days, data_version). */
export const backtestRuns = pgTable(
  "backtest_runs",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    strategy: text("strategy").notNull(),
    market: text("market").notNull(),
    /** sha256 của config dạng JSON có khoá sắp xếp. */
    paramsHash: text("params_hash").notNull(),
    config: jsonb("config").notNull(),
    periodDays: integer("period_days").notNull(),
    /** `<interval>:<ngày kết thúc UTC>`; dữ liệu quá khứ không đổi nên cache theo ngày. */
    dataVersion: text("data_version").notNull(),
    status: text("status", {
      enum: ["queued", "running", "done", "failed", "unavailable"],
    }).notNull(),
    result: jsonb("result"),
    error: text("error"),
    finishedAt: tstz("finished_at"),
    ...timestamps,
  },
  (t) => [
    index("backtest_runs_cache_idx").on(
      t.strategy,
      t.market,
      t.paramsHash,
      t.periodDays,
      t.dataVersion,
    ),
    index("backtest_runs_user_idx").on(t.userId, t.createdAt),
  ],
);

/** Equity theo thời gian của account (scheduler ghi mỗi phút): đường equity Overview, daily loss, drawdown. */
export const equitySnapshots = pgTable(
  "equity_snapshots",
  {
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    at: tstz("at").notNull(),
    equity: money("equity").notNull(),
  },
  (t) => [primaryKey({ columns: [t.sodexAccountId, t.at] })],
);

/** Giới hạn rủi ro (DOMAIN.md mục 7.5). `null` = chưa đặt. `enforced` ghi rõ giới hạn nào server chặn. */
export const riskLimits = pgTable("risk_limits", {
  sodexAccountId: uuid("sodex_account_id")
    .primaryKey()
    .references(() => sodexAccounts.id),
  dailyLossPct: numeric("daily_loss_pct", { precision: 10, scale: 4 }),
  maxDrawdownPct: numeric("max_drawdown_pct", { precision: 10, scale: 4 }),
  perTradePct: numeric("per_trade_pct", { precision: 10, scale: 4 }),
  maxLeverage: numeric("max_leverage", { precision: 10, scale: 4 }),
  maxPositions: integer("max_positions"),
  enforced: jsonb("enforced").notNull(),
  ...timestamps,
});

/** Cảnh báo của risk engine (màn Risk Center › Alerts). */
export const riskAlerts = pgTable(
  "risk_alerts",
  {
    id: id(),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    kind: text("kind").notNull(),
    severity: text("severity", { enum: ["notice", "warning", "critical"] }).notNull(),
    /** Số liệu đi kèm (ví dụ % đã lỗ, giới hạn), để UI dựng câu. */
    data: jsonb("data").notNull(),
    occurredAt: tstz("occurred_at").notNull(),
    acknowledgedAt: tstz("acknowledged_at"),
    resolvedAt: tstz("resolved_at"),
    ...timestamps,
  },
  (t) => [index("risk_alerts_account_idx").on(t.sodexAccountId, t.occurredAt)],
);

export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    channel: text("channel", { enum: ["in_app", "email", "telegram"] }).notNull(),
    readAt: tstz("read_at"),
    /** Chỉ cho bản `telegram` (docs/NOTIFICATIONS.md mục 8); null với in-app và email. */
    deliveryStatus: text("delivery_status", { enum: ["queued", "sent", "failed"] }),
    /**
     * Khoá chống trùng (DEC-212): tin về lệnh tiền thật (ví dụ `copy_bot_opened:<botId>:<clOrdID>`)
     * chỉ ghi một lần cho mỗi user × kênh, kể cả khi outbox / NATS giao lại. Null = không chống trùng.
     */
    dedupeKey: text("dedupe_key"),
    ...timestamps,
  },
  (t) => [
    index("notifications_user_idx").on(t.userId, t.createdAt),
    uniqueIndex("notifications_dedupe_key")
      .on(t.userId, t.channel, t.dedupeKey)
      .where(sql`${t.dedupeKey} is not null`),
  ],
);

export const notificationSettings = pgTable(
  "notification_settings",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    type: text("type").notNull(),
    channel: text("channel", { enum: ["in_app", "email", "telegram"] }).notNull(),
    enabled: boolean("enabled").notNull(),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.userId, t.type, t.channel] })],
);

/**
 * Token kết nối Telegram (docs/NOTIFICATIONS.md mục 3, DEC-170): chỉ lưu SHA-256, sống 10 phút, dùng 1 lần,
 * mỗi user tối đa 1 token còn hiệu lực (tạo mới thì xoá token cũ).
 */
export const telegramLinkTokens = pgTable(
  "telegram_link_tokens",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    tokenHash: text("token_hash").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    usedAt: tstz("used_at"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("telegram_link_tokens_token_hash_key").on(t.tokenHash),
    index("telegram_link_tokens_user_idx").on(t.userId),
  ],
);

/** Chat Telegram đã kết nối: 1 user ↔ 1 chat; một `chat_id` chỉ gắn với 1 user (mục 3 "Quy tắc"). */
export const telegramLinks = pgTable(
  "telegram_links",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id),
    // Telegram: chat id vừa trong 52 bit, nên `number` không mất chính xác.
    chatId: bigint("chat_id", { mode: "number" }).notNull(),
    username: text("username"),
    status: text("status", { enum: ["active", "blocked"] }).notNull(),
    connectedAt: tstz("connected_at").notNull(),
    lastSentAt: tstz("last_sent_at"),
    blockedAt: tstz("blocked_at"),
  },
  (t) => [uniqueIndex("telegram_links_chat_id_key").on(t.chatId)],
);

/**
 * Báo box mới của SoDEX rewards (#558, DEC-398): phiên đăng nhập rewards (JWT) của người dùng đã bật "Tell me about
 * new boxes". Mỗi user một dòng. `token_ciphertext` là JWT đã mã hoá bằng Vault transit `drift-rewards` (chỉ signer giải
 * mã); null khi đã tạm dừng (hết hạn / 401 / đổi ví). Các cột còn lại không bí mật: `exp` / `iat` / `aud` / `iss` để
 * biết hạn và phạm vi token, mốc "đã thấy" để không báo trùng. Server chỉ đọc (allowlist GET), không bao giờ claim /
 * open / merge. Tắt, "Sign out of rewards", đăng xuất chủ động, đổi ví, xoá tài khoản: xoá dòng.
 */
export const rewardsWatch = pgTable(
  "rewards_watch",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    status: text("status", { enum: ["active", "paused"] }).notNull(),
    /** Lý do tạm dừng; null khi `active`. */
    pauseReason: text("pause_reason", { enum: ["expired", "unauthorized", "wallet_changed"] }),
    /** JWT đã mã hoá (`vault:vN:…`). Bắt buộc khi `active`. */
    tokenCiphertext: text("token_ciphertext"),
    kmsKeyRef: text("kms_key_ref"),
    tokenExp: tstz("token_exp").notNull(),
    tokenIat: tstz("token_iat"),
    /** Claim `aud` (chuỗi hoặc mảng), `iss` và 8 ký tự đầu của `jti`: không bí mật, chỉ để chẩn đoán phạm vi token. */
    tokenAud: jsonb("token_aud"),
    tokenIss: text("token_iss"),
    jti8: text("jti8"),
    /** Mốc ledger đã xử lý (tsMs lớn nhất) và khoá các dòng có đúng tsMs đó (`kind:tokenId:tsMs`). */
    ledgerMarkTsMs: bigint("ledger_mark_ts_ms", { mode: "number" }),
    ledgerMarkIds: jsonb("ledger_mark_ids").$type<string[]>().notNull().default([]),
    /** `lottery/treasures.lifetime.granted` đã thấy. */
    grantedMark: integer("granted_mark"),
    /** Các vòng Weekly draw đã báo (giữ 20 vòng gần nhất). */
    drawRoundsSeen: integer("draw_rounds_seen")
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    /** Lượt đầu của scheduler đặt mốc = hiện tại, không báo lịch sử cũ. */
    baselinePending: boolean("baseline_pending").notNull().default(true),
    /**
     * #567: tuần (`weekNo`) đã gửi (hoặc đã bỏ vì quá hạn) tin tổng kết tuần / tin điểm tuần; null = chưa tuần nào.
     * `weekly_check_at`: lần đọc `sopoints/week/list` kế tiếp (bám mốc SoDEX trả; null = đọc ở lượt tới).
     */
    snapshotWeekSent: integer("snapshot_week_sent"),
    pointsWeekSent: integer("points_week_sent"),
    weeklyCheckAt: tstz("weekly_check_at"),
    nextCheckAt: tstz("next_check_at").notNull().defaultNow(),
    lastCheckedAt: tstz("last_checked_at"),
    consecutiveErrors: integer("consecutive_errors").notNull().default(0),
    /** Chỉ mã lỗi (không body, không token). */
    lastErrorCode: text("last_error_code"),
    ...timestamps,
  },
  (t) => [
    index("rewards_watch_status_next_check_idx").on(t.status, t.nextCheckAt),
    check(
      "rewards_watch_active_has_token",
      sql`${t.status} <> 'active' or (${t.tokenCiphertext} is not null and ${t.pauseReason} is null)`,
    ),
  ],
);

/**
 * Cảnh báo SoDEX Wealth (#594, DEC-404): người dùng đã bật "Alerts" ở Portfolio › My Wealth. Mỗi user một dòng.
 * Scheduler đọc dữ liệu Wealth công khai theo master wallet (không token). Chỉ lưu khoá chống trùng ĐÃ BĂM của từng dòng
 * SoDEX kèm trạng thái đã thấy; không lưu vị thế, số tiền hay địa chỉ. Tắt công tắc, ngắt SoDEX, xoá tài khoản: xoá dòng.
 */
export const wealthWatch = pgTable(
  "wealth_watch",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    /** Lượt đầu chỉ đặt mốc (ghi trạng thái hiện có), không báo lịch sử cũ. */
    baselinePending: boolean("baseline_pending").notNull().default(true),
    /** fund-details: khoá đã băm (24 hex) → trạng thái SoDEX đã thấy. */
    fundMarks: jsonb("fund_marks").$type<Record<string, string>>().notNull().default({}),
    /** Kỳ mua định kỳ: khoá đã băm (plan + ngày lịch) → trạng thái đã thấy. */
    execMarks: jsonb("exec_marks").$type<Record<string, string>>().notNull().default({}),
    /** User từng có kế hoạch mua định kỳ (thì mới đọc `recurring-buys` mỗi lượt). */
    hasPlans: boolean("has_plans").notNull().default(false),
    /** Lần đọc `recurring-buys` gần nhất (user chưa có plan thì đọc lại tối đa mỗi ngày một lần). */
    plansCheckedAt: tstz("plans_checked_at"),
    nextCheckAt: tstz("next_check_at").notNull().defaultNow(),
    lastCheckedAt: tstz("last_checked_at"),
    consecutiveErrors: integer("consecutive_errors").notNull().default(0),
    /** Chỉ mã lỗi (không body, không địa chỉ). */
    lastErrorCode: text("last_error_code"),
    ...timestamps,
  },
  (t) => [index("wealth_watch_next_check_idx").on(t.nextCheckAt)],
);

/**
 * Radar tài sản mới trên SoDEX (#618, DEC-411): mọi market spot / perps và quỹ SoDEX Wealth DeskLabs từng thấy (dữ liệu
 * công khai, không user, không địa chỉ). Scheduler ghi; api đọc cho bảng "New on SoDEX".
 */
export const newListings = pgTable(
  "new_listings",
  {
    /** `spot:<symbol>`, `perps:<symbol>`, `fund:<fundId>` (`newListingKey`). */
    key: text("key").primaryKey(),
    /** `spot` | `perps` | `fund`. */
    kind: text("kind").notNull(),
    /** Tên market SoDEX hoặc `fundId`. */
    symbol: text("symbol").notNull(),
    /** Tên quỹ do SoDEX trả (quỹ); null với market. */
    name: text("name"),
    /** `status` của symbol (`TRADING` / `HALT`) hoặc `fundStatus` của quỹ, lần đọc gần nhất. */
    status: text("status"),
    maxLeverage: integer("max_leverage"),
    /** Có từ lượt đặt mốc đầu tiên của loại này: không bao giờ báo, không hiện trong bảng. */
    baseline: boolean("baseline").notNull().default(false),
    firstSeenAt: tstz("first_seen_at").notNull(),
    /** Lần đầu DeskLabs thấy market `TRADING` (quỹ: lần đầu thấy); null = chưa từng giao dịch (hoặc dòng mốc). */
    firstSeenTradingAt: tstz("first_seen_trading_at"),
    /** Đã ghi thông báo (hoặc bỏ qua vì chặn tràn); null = chưa. Chống gửi lại. */
    notifiedAt: tstz("notified_at"),
    lastSeenAt: tstz("last_seen_at").notNull(),
    /** Còn trong danh sách SoDEX ở lần đọc gần nhất của loại này. */
    present: boolean("present").notNull().default(true),
    ...timestamps,
  },
  (t) => [index("new_listings_first_trading_idx").on(t.firstSeenTradingAt)],
);

/** Số dư tài khoản builder của DRIFT theo ngày và engine (đối soát builder revenue). */
export const builderBalanceSnapshots = pgTable(
  "builder_balance_snapshots",
  {
    date: date("date").notNull(),
    engine: text("engine", { enum: ["spot", "perps"] }).notNull(),
    balance: money("balance").notNull(),
    takenAt: tstz("taken_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.date, t.engine] })],
);

/** Đối soát builder revenue (SODEX.md mục 5.4): phần chênh không giải thích được để pending. */
export const builderRevenueDaily = pgTable(
  "builder_revenue_daily",
  {
    date: date("date").notNull(),
    engine: text("engine", { enum: ["spot", "perps"] }).notNull(),
    fromFills: money("from_fills").notNull(),
    fills: integer("fills").notNull(),
    notional: money("notional").notNull(),
    balanceDelta: money("balance_delta"),
    difference: money("difference"),
    status: text("status", { enum: ["matched", "pending"] }).notNull(),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.date, t.engine] })],
);

/**
 * Số dư giả của bot paper (DEC-105). Không liên quan ví SoDEX. `positions`: theo market, `qty` có dấu (perps âm là
 * short, spot là lượng coin giữ), `avgCost` giá vốn. Mọi số là decimal string.
 */
export const paperAccounts = pgTable("paper_accounts", {
  botId: uuid("bot_id")
    .primaryKey()
    .references(() => bots.id),
  capital: money("capital").notNull(),
  cash: money("cash").notNull(),
  positions: jsonb("positions").notNull(),
  fees: money("fees").notNull().default("0"),
  funding: money("funding").notNull().default("0"),
  fills: integer("fills").notNull().default(0),
  peakEquity: money("peak_equity").notNull(),
  maxDrawdown: money("max_drawdown").notNull().default("0"),
  /** Giá đầu của tài sản chính lúc bắt đầu, để so với chỉ giữ coin. */
  startPrice: money("start_price"),
  startedAt: tstz("started_at").notNull(),
  ...timestamps,
});

/** Lần khớp mô phỏng của bot paper. Bảng riêng: không bao giờ lẫn vào `fills` (volume, builder revenue, phí). */
export const paperFills = pgTable(
  "paper_fills",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    market: text("market").notNull(),
    side: text("side", { enum: ["buy", "sell"] }).notNull(),
    price: money("price").notNull(),
    size: money("size").notNull(),
    fee: money("fee").notNull(),
    isMaker: boolean("is_maker").notNull(),
    filledAt: tstz("filled_at").notNull(),
    ...timestamps,
  },
  (t) => [index("paper_fills_bot_idx").on(t.botId, t.filledAt)],
);

/**
 * Lần khớp của lệnh Ondo Perps (DEC-422). Bảng riêng: không bao giờ lẫn vào `fills` (builder revenue SoDEX, fee tier,
 * invariants, Platform Stats, mm-model), nên các bộ cộng đó an toàn theo cấu trúc. Cột giống hệt `fills`, trừ id trade:
 * `venue_trade_id` là id fill của Ondo (chuỗi hex 128 bit), không ép về số. `builder_fee` luôn null (không builder code Ondo,
 * DEC-421). Trang bot đọc chung qua view `venue_fills`.
 */
export const ondoFills = pgTable(
  "ondo_fills",
  {
    id: id(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id),
    venueTradeId: text("venue_trade_id").notNull(),
    price: money("price").notNull(),
    size: money("size").notNull(),
    /** Phí gộp Ondo báo cho lần khớp (âm = rebate). */
    fee: money("fee").notNull(),
    builderFee: money("builder_fee"),
    feeCoin: text("fee_coin"),
    isMaker: boolean("is_maker"),
    filledAt: tstz("filled_at").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("ondo_fills_trade_key").on(t.venueTradeId),
    index("ondo_fills_order_idx").on(t.orderId),
  ],
);

/**
 * View chỉ đọc `fills` UNION ALL `ondo_fills` (DEC-422), tạo bằng SQL trong migration 0071: cùng tên / kiểu cột, id trade là
 * `trade_id` dạng text, thêm `venue`. Cho trang bot (P8, #679) đọc fill của mọi sàn; bộ cộng builder revenue / phí SoDEX
 * tiếp tục đọc thẳng `fills`.
 */
export const venueFills = pgView("venue_fills", {
  id: uuid("id").notNull(),
  orderId: uuid("order_id").notNull(),
  venue: text("venue", { enum: [Venue.sodex, Venue.ondo] }).notNull(),
  tradeId: text("trade_id").notNull(),
  price: money("price").notNull(),
  size: money("size").notNull(),
  fee: money("fee").notNull(),
  builderFee: money("builder_fee"),
  feeCoin: text("fee_coin"),
  isMaker: boolean("is_maker"),
  filledAt: tstz("filled_at").notNull(),
  createdAt: tstz("created_at").notNull(),
  updatedAt: tstz("updated_at").notNull(),
}).existing();

/** Số dư giả theo phút (biểu đồ "Simulated balance by day" gom theo ngày). */
export const paperSnapshots = pgTable(
  "paper_snapshots",
  {
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    at: tstz("at").notNull(),
    equity: money("equity").notNull(),
  },
  (t) => [uniqueIndex("paper_snapshots_key").on(t.botId, t.at)],
);

/*
 * Copy Trading v1 (DEC-163, docs/COPY_TRADING_DATA.md). Ví leader chỉ đọc (Hyperliquid), không có key, không ký.
 */

/** Ví ứng viên từ leaderboard Hyperliquid. `isVault` null = chưa hỏi `userRole` (weight 60, hỏi một lần). */
export const leaderWallets = pgTable(
  "leader_wallets",
  {
    source: text("source", { enum: ["sodex", "hyperliquid"] }).notNull(),
    address: text("address").notNull(),
    displayName: text("display_name"),
    isVault: boolean("is_vault"),
    /** Giá trị tài khoản và PnL 30 ngày theo leaderboard lần thấy gần nhất (chỉ để chọn ứng viên). */
    accountValue: money("account_value"),
    leaderboardPnl30d: money("leaderboard_pnl_30d"),
    lastOnLeaderboardAt: tstz("last_on_leaderboard_at"),
    /** Fill mới nhất đã đọc (ms UTC) cho T0 / T1, để lần poll sau chỉ đọc phần mới. */
    fillCursor: bigint("fill_cursor", { mode: "number" }),
    /**
     * Lần marketdata đọc ví THÀNH CÔNG gần nhất (T1: poll fill, kể cả khi không có fill mới hay lần đầu chỉ đặt con trỏ; T0:
     * đọc lại vị thế ở vòng sync). Đọc lỗi thì không đổi. H1 của ngữ cảnh tín hiệu (#349) chỉ đếm ví có mốc này trong 60 phút.
     */
    lastPolledAt: tstz("last_polled_at"),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.source, t.address] })],
);

/** Một lần tính lại leaderboard (T2). Danh sách hiển thị dùng lần `ok` gần nhất; lỗi thì giữ lần trước. */
export const leaderboardRuns = pgTable("leaderboard_runs", {
  date: date("date").primaryKey(),
  status: text("status", { enum: ["running", "ok", "failed"] }).notNull(),
  candidates: integer("candidates"),
  computed: integer("computed"),
  error: text("error"),
  finishedAt: tstz("finished_at"),
  ...timestamps,
});

/** Thống kê 30 ngày của một ví theo ngày tính (`LeaderStats` trong `@drift/shared`). */
export const leaderStatsDaily = pgTable(
  "leader_stats_daily",
  {
    source: text("source", { enum: ["sodex", "hyperliquid"] }).notNull(),
    address: text("address").notNull(),
    date: date("date").notNull(),
    /** `LeaderStats` đầy đủ. */
    stats: jsonb("stats").notNull(),
    hidden: text("hidden").array().notNull(),
    tabs: text("tabs").array().notNull(),
    steadyScore: doublePrecision("steady_score"),
    profit: money("profit").notNull(),
    typicalHoldMs: bigint("typical_hold_ms", { mode: "number" }),
    computedAt: tstz("computed_at").notNull(),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.source, t.address, t.date] }),
    index("leader_stats_daily_date_idx").on(t.date),
  ],
);

/** Thay đổi vị thế của ví leader: fill cùng (ví, coin) trong 60 giây gộp thành một sự kiện (DEC-163 mục 11). */
export const leaderEvents = pgTable(
  "leader_events",
  {
    id: id(),
    source: text("source", { enum: ["sodex", "hyperliquid"] }).notNull(),
    address: text("address").notNull(),
    coin: text("coin").notNull(),
    /** Market SoDEX tương ứng; null = SoDEX không có ("Not listed"). */
    market: text("market"),
    kind: text("kind", {
      enum: ["open", "add", "reduce", "close", "flip", "liquidated"],
    }).notNull(),
    /** Vị thế có dấu trước và sau sự kiện (đơn vị coin). */
    positionBefore: money("position_before").notNull(),
    positionAfter: money("position_after").notNull(),
    /** Notional thay đổi (USD, luôn dương) và giá trung bình của các fill trong sự kiện. */
    notional: money("notional").notNull(),
    price: money("price").notNull(),
    /** PnL đã chốt trừ phí (USD) khi sự kiện đóng một phần / toàn bộ; null với mở / tăng. */
    realized: money("realized"),
    /** Thời điểm fill đầu tiên của sự kiện và lúc DeskLabs thấy nó (độ trễ thật). */
    at: tstz("at").notNull(),
    seenAt: tstz("seen_at").notNull(),
    /** tid fill cuối, để không ghi trùng khi poll lại. */
    lastTid: text("last_tid").notNull(),
    ...timestamps,
  },
  (t) => [
    index("leader_events_addr_at_idx").on(t.source, t.address, t.at),
    // Ngữ cảnh tín hiệu H1 (#331): sự kiện của một market SoDEX trong 60 phút trước quyết định.
    index("leader_events_market_at_idx").on(t.source, t.market, t.at),
    uniqueIndex("leader_events_dedupe").on(t.source, t.address, t.lastTid),
  ],
);

/** Ví người dùng theo dõi (Following, tối đa 5 / người, DEC-163 mục 10). */
export const leaderFollows = pgTable(
  "leader_follows",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    source: text("source", { enum: ["sodex", "hyperliquid"] }).notNull(),
    address: text("address").notNull(),
    /**
     * Mức cảnh báo cho trader này (DEC-209): `big_moves` (mặc định) / `positions` (mở mới, đóng hẳn,
     * đảo chiều, cộng big move) / `off`.
     */
    alertLevel: text("alert_level", { enum: ["big_moves", "positions", "off"] })
      .notNull()
      .default("big_moves"),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.source, t.address] }),
    index("leader_follows_wallet_idx").on(t.source, t.address),
  ],
);

/**
 * Lần cảnh báo vị thế (mở mới / đóng hẳn / đảo chiều) gần nhất theo (ví, coin): cách nhau ≥ 10 phút
 * (DEC-209). Tách khỏi `leader_alert_state` của big move.
 */
export const leaderPositionAlertState = pgTable(
  "leader_position_alert_state",
  {
    source: text("source", { enum: ["sodex", "hyperliquid"] }).notNull(),
    address: text("address").notNull(),
    coin: text("coin").notNull(),
    lastAlertAt: tstz("last_alert_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.source, t.address, t.coin] })],
);

/**
 * Tập ví nghiên cứu (Signal research H1, #353): top-K ví tab "Top" (xếp theo lợi nhuận 30 ngày) của lần `leaderboard_runs`
 * `ok` gần nhất, chụp lại theo phiên bản. Chỉ đổi khi có leaderboard mới (hoặc đổi K): mỗi lần đổi là một version mới, không
 * sửa version cũ. Chỉ phục vụ nghiên cứu: không hiện cho người dùng, không ảnh hưởng copy trade. marketdata poll các ví của
 * version mới nhất (sau ví được follow, cùng trần poll).
 */
export const researchWalletSets = pgTable("research_wallet_sets", {
  version: integer("version").primaryKey(),
  /** Ngày của lần xếp hạng (`leaderboard_runs.date`) đã dùng để chọn ví. */
  runDate: date("run_date").notNull(),
  /** K cấu hình lúc chụp (`SIGNAL_RESEARCH_WALLETS_K`); 0 = tắt poll ví nghiên cứu. */
  k: integer("k").notNull(),
  /** Số ví thật sự có trong tập (≤ K khi tab Top ít ví hơn). */
  size: integer("size").notNull(),
  /** Lúc tập có hiệu lực: H1 tại thời điểm t chỉ dùng version có `created_at` < t (không nhìn trước). */
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/** Ví của một version tập ví nghiên cứu, `rank` 1 = lợi nhuận cao nhất. */
export const researchWalletSetMembers = pgTable(
  "research_wallet_set_members",
  {
    setVersion: integer("set_version")
      .notNull()
      .references(() => researchWalletSets.version),
    address: text("address").notNull(),
    rank: integer("rank").notNull(),
  },
  (t) => [primaryKey({ columns: [t.setVersion, t.address] })],
);

/** Lần cảnh báo "big move" gần nhất theo (ví, coin): cách nhau ≥ 10 phút (DEC-163 mục 11). */
export const leaderAlertState = pgTable(
  "leader_alert_state",
  {
    source: text("source", { enum: ["sodex", "hyperliquid"] }).notNull(),
    address: text("address").notNull(),
    coin: text("coin").notNull(),
    lastAlertAt: tstz("last_alert_at").notNull(),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.source, t.address, t.coin] })],
);

/**
 * Việc "Needs you" của AI Desk B+ (DEC-164, DEC-166): mỗi bot × quy tắc một dòng, cập nhật mỗi lần tính. `snoozedAt`:
 * user bấm "Later" / "Not now" (ẩn 7 ngày trừ khi dữ liệu xấu đi); `resolvedAt`: quy tắc không còn đúng.
 */
export const deskItems = pgTable(
  "desk_items",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    rule: text("rule", {
      enum: [
        "liquidation_before_stop",
        "max_loss_hit",
        "taker_costly",
        "better_review",
        "bot_needs_attention",
      ],
    }).notNull(),
    severity: integer("severity").notNull(),
    /** `DeskFact[]` lúc tính gần nhất (nguồn số liệu cho thẻ và cho Desk AI). */
    facts: jsonb("facts").notNull(),
    fingerprint: text("fingerprint").notNull(),
    badness: money("badness").notNull(),
    snoozedAt: tstz("snoozed_at"),
    resolvedAt: tstz("resolved_at"),
    lastSeenAt: tstz("last_seen_at").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("desk_items_bot_rule").on(t.botId, t.rule),
    index("desk_items_user_idx").on(t.userId),
  ],
);

/**
 * So sánh phương án của một việc "Needs you" (AI Desk B+ M2, DEC-166): worker `backtest` replay lệnh vào thật (Volume
 * Builder) hoặc backtest nến 7 ngày (chiến lược khác) cho từng phương án. `options` là phương án + kết quả.
 */
export const deskWhatifs = pgTable(
  "desk_whatifs",
  {
    id: id(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => deskItems.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    /** Version của bot lúc tính (Apply chỉ khi bot vẫn ở version này). */
    botVersion: integer("bot_version").notNull(),
    /** Fingerprint của việc lúc tính: việc đổi (dữ liệu mới) thì tính lại. */
    itemFingerprint: text("item_fingerprint").notNull(),
    status: text("status", {
      enum: ["queued", "running", "done", "failed", "unavailable"],
    }).notNull(),
    /** `replay` (lệnh vào thật) hoặc `backtest` (nến); null khi chưa chạy. */
    source: text("source", { enum: ["replay", "backtest"] }),
    /** `WhatIfOptionResult[]` (patch config + kết quả 7 ngày). */
    options: jsonb("options").notNull(),
    windowFrom: tstz("window_from").notNull(),
    windowTo: tstz("window_to").notNull(),
    error: text("error"),
    finishedAt: tstz("finished_at"),
    ...timestamps,
  },
  (t) => [index("desk_whatifs_item_idx").on(t.itemId, t.createdAt)],
);

/**
 * Lần Apply một phương án (version mới "AI suggested", DEC-166): nguồn cho thành tích sau 7 ngày (M4) và Switch back.
 * `baselineConfig` là config trước khi áp.
 */
export const deskApplies = pgTable(
  "desk_applies",
  {
    id: id(),
    whatifId: uuid("whatif_id")
      .notNull()
      .references(() => deskWhatifs.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    rule: text("rule").notNull(),
    option: text("option").notNull(),
    fromVersion: integer("from_version").notNull(),
    // null trong lúc đang tạo version mới: dòng này giữ chỗ để mỗi so sánh chỉ Apply một lần.
    toVersion: integer("to_version"),
    baselineConfig: jsonb("baseline_config").notNull(),
    appliedAt: tstz("applied_at").notNull(),
    // Thành tích (M4): đo 7 ngày sau Apply. measuring → queued (scheduler xếp job) → done / unavailable.
    recordStatus: text("record_status")
      .$type<"measuring" | "queued" | "done" | "unavailable">()
      .notNull()
      .default("measuring"),
    /** Kết quả đo: nguồn, lãi / lỗ sau khi sửa, của cấu hình cũ trên cùng các ngày, số lượt, cửa sổ. */
    record: jsonb("record"),
    verdict: text("verdict").$type<"helped" | "made_worse" | "no_clear_effect">(),
    recordError: text("record_error"),
    checkedAt: tstz("checked_at"),
    /** Version tạo bởi Switch back (cấu hình cũ); null khi chưa quay lại, −1 trong lúc đang tạo. */
    switchedBackVersion: integer("switched_back_version"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("desk_applies_whatif").on(t.whatifId),
    index("desk_applies_bot_idx").on(t.botId, t.appliedAt),
    index("desk_applies_record_idx").on(t.recordStatus, t.appliedAt),
  ],
);

/**
 * Desk AI (AI Desk B+ M5, DEC-165): cuộc trò chuyện của user. `brief` = báo cáo sáng, mỗi ngày địa phương một lần.
 * Lưu 90 ngày rồi tự xoá (scheduler); user xoá được bằng "Delete history".
 */
export const deskAiConversations = pgTable(
  "desk_ai_conversations",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").$type<"chat" | "brief">().notNull(),
    /** Câu hỏi đầu tiên (chat) hoặc rỗng (brief: web dịch tiêu đề). */
    title: text("title").notNull(),
    /** Ngày địa phương `YYYY-MM-DD` theo `users.timezone` lúc tạo. */
    localDate: text("local_date").notNull(),
    ...timestamps,
  },
  (t) => [
    index("desk_ai_conversations_user_idx").on(t.userId, t.createdAt),
    uniqueIndex("desk_ai_conversations_brief")
      .on(t.userId, t.localDate)
      .where(sql`kind = 'brief'`),
  ],
);

/**
 * Mỗi lượt Desk AI: câu hỏi, câu trả lời (lời LLM hoặc câu mẫu), và nhật ký (mục 5.10): model, phiên bản prompt, id
 * fact đầu vào, token, chi phí ước tính, traceId. Không lưu key hay payload API.
 */
export const deskAiTurns = pgTable(
  "desk_ai_turns",
  {
    id: id(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => deskAiConversations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").$type<"question" | "brief">().notNull(),
    localDate: text("local_date").notNull(),
    question: text("question"),
    /** `DeskAiAnswer` (packages/shared/src/api/desk.ts). */
    answer: jsonb("answer").notNull(),
    /** `llm` khi lời LLM qua kiểm tra số; `template` khi dùng câu mẫu. */
    source: text("source").$type<"llm" | "template">().notNull(),
    /** Vì sao dùng câu mẫu: llm_off, quota, out_of_scope, numbers, truncated, refusal, error. */
    fallback: text("fallback"),
    model: text("model"),
    promptVersion: text("prompt_version").notNull(),
    factIds: text("fact_ids").array().notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 18, scale: 8 }),
    traceId: text("trace_id"),
    ...timestamps,
  },
  (t) => [
    index("desk_ai_turns_conversation_idx").on(t.conversationId, t.createdAt),
    index("desk_ai_turns_quota_idx").on(t.userId, t.localDate),
  ],
);

/**
 * Desk AI: số câu hỏi đã dùng mỗi ngày địa phương (DEC-165b, 20 câu / ngày). Tách khỏi lịch sử chat để "Delete history"
 * không đặt lại lượt; giữ chỗ bằng một câu `insert … on conflict do update … where questions < 20` nên hai request song
 * song ở câu thứ 20 không cùng qua.
 */
export const deskAiUsage = pgTable(
  "desk_ai_usage",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    localDate: text("local_date").notNull(),
    questions: integer("questions").notNull().default(0),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.userId, t.localDate] })],
);

/* ---------------------------------- MCP + OAuth (docs/MCP.md, DEC-167) ---------------------------------- */

/**
 * Client OAuth của MCP. `id` là `client_id`: chuỗi ngẫu nhiên khi đăng ký động (RFC 7591, `kind = dcr`) hoặc chính URL
 * https của Client ID Metadata Document (`kind = cimd`, metadata tải về và cache). `name` là dữ liệu client tự khai,
 * không tin cậy: màn consent luôn hiện kèm host. Client đăng ký động không dùng 30 ngày thì xoá.
 */
export const oauthClients = pgTable(
  "oauth_clients",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["dcr", "cimd"] }).notNull(),
    name: text("name"),
    redirectUris: text("redirect_uris").array().notNull(),
    /** CIMD: lần tải metadata gần nhất (cache 1 giờ). */
    fetchedAt: tstz("fetched_at"),
    lastUsedAt: tstz("last_used_at"),
    ...timestamps,
  },
  (t) => [index("oauth_clients_last_used_idx").on(t.lastUsedAt)],
);

/** Authorization code (một lần, sống vài phút). Chỉ lưu hash. PKCE S256 bắt buộc; gắn với `resource` (RFC 8707). */
export const oauthCodes = pgTable("oauth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.id, { onDelete: "cascade" }),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  scope: text("scope").array().notNull(),
  resource: text("resource").notNull(),
  expiresAt: tstz("expires_at").notNull(),
  usedAt: tstz("used_at"),
  ...timestamps,
});

/**
 * Token MCP (access 1 giờ, refresh 30 ngày), chỉ lưu hash. Refresh xoay mỗi lần dùng: dòng cũ ghi `rotated_at`, dòng
 * mới cùng `family_id`. Refresh đã xoay mà bị dùng lại → thu hồi cả họ. Revoke có hiệu lực ngay (kiểm tra mỗi request).
 */
export const mcpTokens = pgTable(
  "mcp_tokens",
  {
    id: id(),
    familyId: uuid("family_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.id, { onDelete: "cascade" }),
    scope: text("scope").array().notNull(),
    resource: text("resource").notNull(),
    accessHash: text("access_hash").notNull(),
    accessExpiresAt: tstz("access_expires_at").notNull(),
    refreshHash: text("refresh_hash").notNull(),
    refreshExpiresAt: tstz("refresh_expires_at").notNull(),
    rotatedAt: tstz("rotated_at"),
    revokedAt: tstz("revoked_at"),
    lastUsedAt: tstz("last_used_at"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("mcp_tokens_access_hash_key").on(t.accessHash),
    uniqueIndex("mcp_tokens_refresh_hash_key").on(t.refreshHash),
    index("mcp_tokens_user_client_idx").on(t.userId, t.clientId),
    index("mcp_tokens_family_idx").on(t.familyId),
  ],
);

/** Nhật ký mỗi lần gọi tool MCP (giữ 90 ngày). Không lưu tham số gốc hay nội dung trả về, chỉ hash tham số. */
export const mcpCalls = pgTable(
  "mcp_calls",
  {
    id: id(),
    tokenId: uuid("token_id"),
    userId: uuid("user_id"),
    clientId: text("client_id"),
    endpoint: text("endpoint", { enum: ["user", "team"] }).notNull(),
    tool: text("tool").notNull(),
    argsHash: text("args_hash"),
    durationMs: integer("duration_ms"),
    status: text("status", { enum: ["ok", "error", "denied", "rate_limited"] }).notNull(),
    traceId: text("trace_id"),
    ...timestamps,
  },
  (t) => [
    index("mcp_calls_created_idx").on(t.createdAt),
    index("mcp_calls_user_idx").on(t.userId, t.createdAt),
  ],
);

/**
 * Bản nháp do Claude tạo qua MCP (scope `draft`, DEC-167, DEC-223). Không ảnh hưởng bot nào: người dùng mở
 * link, xem lại trên màn Create / Edit có sẵn rồi tự Save / Apply / Start. `bot_id` null = bot mới. Hết hạn sau 24 giờ;
 * `opened_at` ghi lần đầu người dùng mở (bản đã mở không tính vào giới hạn 20 bản đang chờ).
 */
export const botDrafts = pgTable(
  "bot_drafts",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    botId: uuid("bot_id").references(() => bots.id),
    strategy: text("strategy").notNull(),
    name: text("name"),
    config: jsonb("config").notNull(),
    source: text("source", { enum: ["mcp"] })
      .notNull()
      .default("mcp"),
    clientId: text("client_id"),
    expiresAt: tstz("expires_at").notNull(),
    openedAt: tstz("opened_at"),
    ...timestamps,
  },
  (t) => [index("bot_drafts_user_idx").on(t.userId, t.expiresAt)],
);

/**
 * Chi phí làm market theo giờ (D1, DEC-227), marketdata ghi từ WS `trade` + `bookTicker` của SoDEX cho tối đa 30
 * market volume cao nhất + market có bot MM. `markoutNotional` = Σ notional × markout 30 s (bps, phía maker). Giờ chưa có
 * dữ liệu thì không có dòng (không bao giờ ghi 0). Giữ 48 giờ.
 */
export const mmMarketHourly = pgTable(
  "mm_market_hourly",
  {
    market: text("market").notNull(),
    hour: tstz("hour").notNull(),
    notional: money("notional").notNull(),
    markoutNotional: money("markout_notional").notNull(),
    trades: integer("trades").notNull(),
    /** Số mẫu spread (mỗi giây) theo số tick: `{ "1": 3400, "2": 120 }`. */
    spreadTicks: jsonb("spread_ticks").notNull(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.market, t.hour] })],
);

/** Giá giữa mỗi giây (D2 markout 5 / 30 / 60 s), chỉ market đang có bot MM; giữ 48 giờ (DEC-227). */
export const mid1s = pgTable(
  "mid_1s",
  {
    market: text("market").notNull(),
    ts: tstz("ts").notNull(),
    mid: money("mid").notNull(),
  },
  (t) => [primaryKey({ columns: [t.market, t.ts] })],
);

/**
 * Hệ số mô hình chi phí Market Making (DEC-228): PnL giá = a × bước − k × dao động, fit mỗi ngày từ bot thật.
 * Mỗi lần fit một dòng (version tăng dần); API dùng dòng mới nhất, chưa có dòng nào thì dùng hệ số khởi đầu (version 0).
 */
export const mmModelCoefs = pgTable("mm_model_coefs", {
  version: integer("version").primaryKey().generatedAlwaysAsIdentity(),
  a: numeric("a", { precision: 20, scale: 10 }).notNull(),
  k: numeric("k", { precision: 20, scale: 10 }).notNull(),
  /** Số điểm (bot, market, ngày) đã dùng. */
  points: integer("points").notNull(),
  /** Ngày dữ liệu (UTC) của lần fit. */
  day: date("day").notNull(),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/**
 * SoDEX Debugger (DEC-309): mọi lời gọi REST tới SoDEX và sự kiện WS user stream, do recorder của từng
 * service ghi theo batch. Hai hypertable cùng cột theo thời hạn giữ (Timescale retention policy; chỉ bảng problem được nén, sau 2 ngày):
 * `sodex_calls_ok` 3 ngày (thành công, ≤ 1000 ms), `sodex_calls_problem` 14 ngày (lỗi, timeout, network, unreadable,
 * rejected, chậm). Đọc qua view `sodex_calls` (UNION ALL). Bảng log: không khoá ngoại, `id` là UUID v7 theo `at`.
 * Không bao giờ chứa chữ ký, secret hay header xác thực (packages/sodex/src/debug/redact.ts).
 */
const sodexCallColumns = () => ({
  id: uuid("id").notNull(),
  at: tstz("at").notNull(),
  service: text("service").notNull(),
  kind: text("kind", { enum: ["rest", "ws"] }).notNull(),
  method: text("method").notNull(),
  endpoint: text("endpoint").notNull(),
  url: text("url"),
  engine: text("engine", { enum: ["spot", "perps"] }),
  actionType: text("action_type"),
  outcome: text("outcome", {
    enum: ["ok", "rejected", "timeout", "network", "unreadable"],
  }).notNull(),
  httpStatus: smallint("http_status"),
  sodexCode: integer("sodex_code"),
  sodexError: text("sodex_error"),
  envelopeCode: integer("envelope_code"),
  orderCodes: integer("order_codes")
    .array()
    .notNull()
    .default(sql`'{}'`),
  unreadableReason: text("unreadable_reason"),
  errorDetail: text("error_detail"),
  latencyMs: integer("latency_ms").notNull(),
  requestHeaders: jsonb("request_headers").notNull().default([]),
  requestBody: text("request_body"),
  requestBodyBytes: integer("request_body_bytes"),
  signed: boolean("signed").notNull().default(false),
  responseHeaders: jsonb("response_headers").notNull().default([]),
  responseBody: text("response_body"),
  responseBodyBytes: integer("response_body_bytes"),
  responseTruncated: boolean("response_truncated").notNull().default(false),
  botId: uuid("bot_id"),
  /** `sodex_accounts.id`. */
  accountId: uuid("account_id"),
  /** Địa chỉ ví (chữ thường). */
  accountAddress: text("account_address"),
  sodexAccountId: text("sodex_account_id"),
  clOrdIds: text("cl_ord_ids")
    .array()
    .notNull()
    .default(sql`'{}'`),
  orderIds: text("order_ids")
    .array()
    .notNull()
    .default(sql`'{}'`),
  traceId: text("trace_id"),
  connId: text("conn_id"),
  ...timestamps,
});

function sodexCallTable<N extends string>(name: N) {
  return pgTable(name, sodexCallColumns(), (t) => [
    primaryKey({ columns: [t.id, t.at] }),
    index(`${name}_at_idx`).on(t.at),
    index(`${name}_endpoint_idx`).on(t.endpoint, t.at),
    index(`${name}_outcome_idx`).on(t.outcome, t.at),
    index(`${name}_service_idx`).on(t.service, t.at),
    index(`${name}_bot_idx`).on(t.botId, t.at),
    index(`${name}_account_idx`).on(t.accountAddress, t.at),
    index(`${name}_trace_idx`).on(t.traceId, t.at),
    index(`${name}_conn_idx`).on(t.connId, t.at),
    index(`${name}_cl_ord_idx`).using("gin", t.clOrdIds),
    index(`${name}_order_ids_idx`).using("gin", t.orderIds),
  ]);
}

export const sodexCallsOk = sodexCallTable("sodex_calls_ok");
export const sodexCallsProblem = sodexCallTable("sodex_calls_problem");
/** View đọc chung (tạo bằng SQL trong migration 0041). */
export const sodexCalls = pgView("sodex_calls", sodexCallColumns()).existing();

// ── Signal research, lane tin tức (#271, DEC-322) ─────────────────────────────────────────────
// Paper trading của team, không bao giờ chạm SoDEX. Quy tắc: `NEWS_RULES` (packages/shared/src/signal-research).

/** Mọi bài SoSoValue đã thu (kể cả bài bị loại), kèm giờ đăng và giờ DeskLabs nhận. */
export const signalArticles = pgTable(
  "signal_articles",
  {
    /** Id bài của SoSoValue. */
    id: text("id").primaryKey(),
    source: text("source").notNull(),
    url: text("url"),
    title: text("title"),
    /** Nội dung đã bỏ HTML, cắt tối đa 6 000 ký tự. */
    content: text("content"),
    category: integer("category"),
    publishedAt: tstz("published_at").notNull(),
    collectedAt: tstz("collected_at").notNull(),
    /** `matched_currencies` của SoSoValue (symbol + name). */
    matchedCurrencies: jsonb("matched_currencies").notNull(),
    /** Token ứng viên có trên SoDEX: `[{ symbol, market, kind }]`. */
    candidates: jsonb("candidates").notNull(),
    contentHash: text("content_hash").notNull(),
    /**
     * `backlog` (lưu thô, cũ hơn watermark: không phân loại, không giao dịch), `dropped` (loại trước Claude),
     * `pending` (chờ Claude, FIFO), `classified` (đã qua Claude, kể cả lỗi "Not understood").
     */
    status: text("status").notNull(),
    /** Bài trùng nội dung y hệt với bài này (bài đến trước). */
    duplicateOf: text("duplicate_of"),
    /** Kết quả phân loại đã kiểm (catalyst, market, eventDate…) hoặc lỗi; null = chưa phân loại. */
    classification: jsonb("classification"),
    classifiedAt: tstz("classified_at"),
    /**
     * Usage Claude của riêng bài này (#290, DEC-326): mỗi lần classify là một bài, cộng mọi lần gọi
     * (kể cả thử lại). Null hết = bài không qua Claude hoặc bài cũ trước migration 0045 ("Not available", không bao giờ 0).
     * `claude_calls` có số mà token null = có lần gọi không nhận được phản hồi (lỗi mạng / timeout), không biết token.
     */
    claudeCalls: integer("claude_calls"),
    claudeInputTokens: integer("claude_input_tokens"),
    claudeCacheWriteTokens: integer("claude_cache_write_tokens"),
    claudeCacheReadTokens: integer("claude_cache_read_tokens"),
    claudeOutputTokens: integer("claude_output_tokens"),
    /** Model đã gửi trong request (`NEWS_CLASSIFIER.model`, khớp bảng giá) và version prompt lúc gọi. */
    claudeModel: text("claude_model"),
    claudePromptVersion: text("claude_prompt_version"),
    /**
     * #375: giờ đồng hồ thật (đồng hồ scheduler, `deps.now()` đọc lại ngay lúc đó) khi bắt đầu / xong lần classify của
     * bài (gồm mọi lần thử lại). Khác `classified_at` (= giờ bắt đầu chu kỳ). Null = bài không qua Claude hoặc bài trước 0054.
     */
    claudeStartedAt: tstz("claude_started_at"),
    claudeDoneAt: tstz("claude_done_at"),
    ruleVersion: text("rule_version").notNull(),
    ...timestamps,
  },
  (t) => [
    index("signal_articles_published_idx").on(t.publishedAt),
    index("signal_articles_hash_idx").on(t.contentHash),
    index("signal_articles_status_idx").on(t.status, t.publishedAt),
    // #413: feed / phễu theo khoảng 24 h / 7 / 30 ngày gồm mọi version Rules, lọc theo giờ thu bài.
    index("signal_articles_collected_idx").on(t.collectedAt),
  ],
);

/** Câu chuyện = token (market) + loại tin; bài sau trong 7 ngày chỉ thêm nguồn, không mở lệnh mới. */
export const signalStories = pgTable(
  "signal_stories",
  {
    id: id(),
    storyKey: text("story_key").notNull(),
    market: text("market").notNull(),
    catalyst: text("catalyst").notNull(),
    direction: text("direction").notNull(),
    firstArticleId: text("first_article_id").notNull(),
    firstSeenAt: tstz("first_seen_at").notNull(),
    /** `[{ name, tier, articleId, at }]`, theo thứ tự tới. */
    sources: jsonb("sources").notNull(),
    /** Mức ở lần quyết định đầu tiên (khoá). */
    levelAtEntry: text("level_at_entry").notNull(),
    /** Mức tính lại sau khi có thêm nguồn ("later level"). */
    laterLevel: text("later_level").notNull(),
    /**
     * Story khoá key 7 ngày CHỈ khi đã mở lệnh (`entered`, `locked = true`). Bị bỏ ở Filter (`skipped`, `locked = false`)
     * thì bài sau cùng key được thử lại, nhưng chỉ trong `retryWindowMinutes` kể từ bài đầu tiên được tính
     * (DEC-322). Bài bị loại ở Understand không tạo story.
     */
    outcome: text("outcome").notNull(),
    locked: boolean("locked").notNull(),
    tradeId: uuid("trade_id"),
    ruleVersion: text("rule_version").notNull(),
    /**
     * News bot version đã quyết định câu chuyện này (#303, DEC-328): Filter / Decide chạy riêng cho từng version, nên mỗi
     * version có story riêng cho cùng một key. Story trước migration 0047 gắn version Baseline.
     */
    versionId: uuid("version_id"),
    ...timestamps,
  },
  (t) => [
    index("signal_stories_key_idx").on(t.storyKey, t.firstSeenAt),
    index("signal_stories_version_key_idx").on(t.versionId, t.storyKey, t.firstSeenAt),
    index("signal_stories_locked_idx")
      .on(t.storyKey, t.firstSeenAt)
      .where(sql`${t.locked}`),
  ],
);

/** Một dòng cho mỗi kết quả của một bước (qua / loại / gộp / mở / đóng), kèm mã lý do và version quy tắc. */
export const signalEvents = pgTable(
  "signal_events",
  {
    id: id(),
    articleId: text("article_id"),
    storyId: uuid("story_id"),
    tradeId: uuid("trade_id"),
    stage: text("stage").notNull(),
    outcome: text("outcome").notNull(),
    reason: text("reason"),
    detail: jsonb("detail"),
    ruleVersion: text("rule_version").notNull(),
    /** News bot version của event Filter / Decide / Watch (#303); null ở Collect / Normalize / Understand (dùng chung). */
    versionId: uuid("version_id"),
    at: tstz("at").notNull().defaultNow(),
    /**
     * #375: giờ đồng hồ thật lúc event Filter / Decide được quyết định (cùng đồng hồ scheduler với `claude_done_at`).
     * `at` là giờ bắt đầu chu kỳ (dùng chung cả chu kỳ) nên không đo được độ trễ. Null ở stage khác và event trước 0054.
     */
    decidedClockAt: tstz("decided_clock_at"),
  },
  (t) => [
    index("signal_events_at_idx").on(t.at),
    index("signal_events_article_idx").on(t.articleId),
    index("signal_events_story_idx").on(t.storyId),
    index("signal_events_trade_idx").on(t.tradeId),
  ],
);

/** Lệnh paper của lane tin tức: 500 USDC, vào / ra theo bid-ask SoDEX do marketdata lưu, không gửi gì tới SoDEX. */
export const signalPaperTrades = pgTable(
  "signal_paper_trades",
  {
    id: id(),
    /** Loại tín hiệu: `news` (live paper); về sau `whale` / `funding` / `price_structure` (replay #274). */
    lane: text("lane").notNull(),
    /** `live` (lệnh giấy chạy thật theo thời gian) hoặc `replay` (phát lại #274). */
    label: text("label").notNull().default("live"),
    /** Biến thể luật trong một loại (replay C: `range_breakout`, `squeeze_breakout`); null với news. */
    variant: text("variant"),
    /** Chỉ lane news. */
    storyId: uuid("story_id"),
    articleId: text("article_id"),
    /** Lúc sự kiện xảy ra (news: giờ đăng; replay: fill cá voi / giờ funding / giờ đóng nến) và lúc DeskLabs thấy. */
    eventAt: tstz("event_at").notNull(),
    seenAt: tstz("seen_at").notNull(),
    /** Điểm theo trọng số chốt trước (replay cá voi); null với news. */
    score: numeric("score", { precision: 20, scale: 10 }),
    /** Cờ chất lượng dữ liệu (`spread_default`, `tick_inferred`…). */
    flags: jsonb("flags")
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Biến động thuận / bất lợi lớn nhất lúc giữ (%, theo chiều lệnh); null khi chưa tính. */
    mfePct: money("mfe_pct"),
    maePct: money("mae_pct"),
    /**
     * Lệnh vào ngẫu nhiên cùng thời điểm / market / TP / SL / giữ, phát lại trên nến (%, sau cùng chi phí), tính MỘT lần khi
     * cửa sổ giữ của cả hai chiều đã xong; `randomPct` = p × long + (1 − p) × short với `randomLongShare` = p (tỉ lệ Long
     * của các lệnh đã đóng lúc tính). `randomDoneAt` có mà `randomPct` null = thiếu nến.
     */
    randomLongPct: money("random_long_pct"),
    randomShortPct: money("random_short_pct"),
    randomPct: money("random_pct"),
    randomLongShare: money("random_long_share"),
    randomDoneAt: tstz("random_done_at"),
    market: text("market").notNull(),
    token: text("token").notNull(),
    catalyst: text("catalyst").notNull(),
    direction: text("direction").notNull(),
    sizeUsdc: money("size_usdc").notNull(),
    qty: money("qty").notNull(),
    entryPrice: money("entry_price").notNull(),
    entryMid: money("entry_mid").notNull(),
    spreadAtEntryPct: money("spread_at_entry_pct").notNull(),
    /** Phí một chiều (%): taker SoDEX + builder fee. */
    feePct: money("fee_pct").notNull(),
    entryFee: money("entry_fee").notNull(),
    typicalMovePct: money("typical_move_pct").notNull(),
    tpPct: money("tp_pct").notNull(),
    slPct: money("sl_pct").notNull(),
    tpPrice: money("tp_price").notNull(),
    slPrice: money("sl_price").notNull(),
    maxHoldUntil: tstz("max_hold_until").notNull(),
    openedAt: tstz("opened_at").notNull(),
    /**
     * #375: giờ đồng hồ thật lúc quyết định mở và lúc ghi lệnh (cùng đồng hồ scheduler). `opened_at` giữ là giờ bắt đầu
     * chu kỳ như trước (logic giao dịch không đổi), nên không dùng để đo chặng decided → opened. Null ở lệnh trước 0054.
     */
    decidedClockAt: tstz("decided_clock_at"),
    openedClockAt: tstz("opened_clock_at"),
    /** Giá đã chạy (%) từ giờ đăng tới lúc vào (giá giữa); null khi không có giá lúc đăng. */
    movedBeforeEntryPct: money("moved_before_entry_pct"),
    levelAtEntry: text("level_at_entry").notNull(),
    sourcesAtEntry: jsonb("sources_at_entry").notNull(),
    outsideMarketHours: boolean("outside_market_hours").notNull(),
    /** Vào lệnh ở lần thử lại của câu chuyện (bài đầu bị bỏ vì lý do tạm thời); `eventAt` là giờ đăng của bài đầu. */
    retry: boolean("retry").notNull().default(false),
    laterHigh: boolean("later_high").notNull().default(false),
    /** `book` (giá tốt nhất SoDEX) hoặc `last_spread` (giá gần nhất ± nửa spread đo theo giờ). */
    priceSource: text("price_source").notNull(),
    status: text("status").notNull(),
    exitPrice: money("exit_price"),
    exitReason: text("exit_reason"),
    exitedAt: tstz("exited_at"),
    exitFee: money("exit_fee"),
    resultUsdc: money("result_usdc"),
    resultPct: money("result_pct"),
    ruleVersion: text("rule_version").notNull(),
    /** News bot version (#303, DEC-328); null với replay. Lệnh news trước migration 0047 gắn version Baseline. */
    versionId: uuid("version_id"),
    /** `NEWS_CLASSIFIER.promptVersion` của classifier đã tạo lệnh (đoạn đếm của cổng, DEC-328 mục 2). */
    classifierVersion: text("classifier_version"),
    /**
     * Chỉ lệnh `label = 'shadow'`: lý do bị chặn (`LIMIT_OPEN`, `LIMIT_DAY`, `NO_BALANCE`). Lệnh shadow theo dõi tới TP /
     * SL / giữ tối đa như lệnh thật nhưng không bao giờ tính vào balance, tổng kết hay cổng.
     */
    shadowReason: text("shadow_reason"),
    /**
     * Tin ngược chiều đầu tiên lúc lệnh đang mở (#303): story, lúc đó, và kết quả giả định nếu đóng ở giá thị trường lúc đó
     * (long theo bid, short theo ask, sau phí). Ghi cho mọi version, kể cả version chọn Keep.
     */
    oppositeStoryId: uuid("opposite_story_id"),
    oppositeAt: tstz("opposite_at"),
    oppositeExitPrice: money("opposite_exit_price"),
    oppositeResultUsdc: money("opposite_result_usdc"),
    oppositeResultPct: money("opposite_result_pct"),
    /** Version danh sách tài sản lúc mở lệnh (`NEWS_ASSET_MAP_VERSION`, #309); lệnh trước #309 là null. */
    assetMapVersion: text("asset_map_version"),
    ...timestamps,
  },
  (t) => [
    // Mỗi (version, token) chỉ một lệnh tin tức đang mở, riêng lệnh thật và lệnh shadow (kiểm cả ở DB, không chỉ ở code).
    uniqueIndex("signal_paper_trades_open_uq")
      .on(t.lane, t.versionId, t.label, t.market)
      .where(sql`${t.status} = 'open' and ${t.label} in ('live', 'shadow')`),
    index("signal_paper_trades_version_idx").on(t.versionId, t.status, t.openedAt),
    index("signal_paper_trades_opened_idx").on(t.openedAt),
    index("signal_paper_trades_story_idx").on(t.storyId),
    index("signal_paper_trades_random_todo_idx")
      .on(t.maxHoldUntil)
      .where(sql`${t.status} = 'closed' and ${t.randomDoneAt} is null`),
  ],
);

/**
 * News bot version (#303, DEC-328): config bất biến (trigger DB chặn sửa `config`), tối đa 3 `running` (trigger DB + khoá
 * trong service). Lưu = dòng mới; Pause / Resume / Stop / Retire chỉ đổi `status`, ghi `audit_log`. #377: giả thuyết bất
 * biến; kết quả thí nghiệm chỉ ghi một lần khi version tự dừng (Finished), không bao giờ với Baseline (trigger 0056).
 */
export const signalBotVersions = pgTable(
  "signal_bot_versions",
  {
    id: id(),
    /** Số hiển thị ("v4"), tăng dần, không dùng lại. */
    number: integer("number").notNull(),
    name: text("name").notNull(),
    /** `botVersionConfigSchema` (packages/shared). */
    config: jsonb("config").notNull(),
    /** `running` | `paused` | `stopped` | `retired`. */
    status: text("status").notNull(),
    /** Người lưu (role team); null với version Baseline seed ở migration. */
    createdBy: uuid("created_by").references(() => users.id),
    savedFromVersionId: uuid("saved_from_version_id"),
    isBaseline: boolean("is_baseline").notNull().default(false),
    statusChangedAt: tstz("status_changed_at").notNull().defaultNow(),
    /** #377: giả thuyết của thí nghiệm (một câu); bất biến như config. null với Baseline và version lưu trước #377. */
    hypothesis: text("hypothesis"),
    /** #377: lúc version tự dừng vì đủ 100 cặp với Baseline (Finished); null = chưa. */
    experimentFinishedAt: tstz("experiment_finished_at"),
    /** #377: kết quả đóng băng lúc dừng (`experimentResultSchema`): số cặp, trung bình chênh lệch, khoảng 95%, kết luận. */
    experimentResult: jsonb("experiment_result"),
    /** #377: các khoảng `running` (`runPeriodsSchema`), để ghép cặp chỉ trong lúc version chạy; null = trước #377. */
    runningPeriods: jsonb("running_periods"),
    /**
     * #423: chủ của version. null = version của team (Baseline và version team lưu); có giá trị = version riêng của một
     * người dùng test (My versions): chỉ chủ thấy, không tính vào cổng / số version đã thử của team. Bất biến (trigger).
     */
    ownerUserId: uuid("owner_user_id").references(() => users.id),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("signal_bot_versions_number_uq").on(t.number),
    index("signal_bot_versions_owner_status_idx").on(t.ownerUserId, t.status),
    uniqueIndex("signal_bot_versions_baseline_uq")
      .on(t.isBaseline)
      .where(sql`${t.isBaseline}`),
    index("signal_bot_versions_status_idx").on(t.status),
  ],
);

/**
 * Version prompt của classifier đã chạy và lúc bắt đầu (DEC-328 mục 2): đổi classifier thì mọi version đang chạy bắt đầu
 * một đoạn đếm mới từ `started_at` (hoặc từ lúc lưu version, lấy mốc sau).
 */
export const signalClassifierVersions = pgTable("signal_classifier_versions", {
  promptVersion: text("prompt_version").primaryKey(),
  model: text("model").notNull(),
  startedAt: tstz("started_at").notNull(),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/**
 * Nhãn phân loại (#304, DEC-328 mục 2): người trong team gắn Right / Wrong cho bài mà classifier gọi là tín hiệu
 * (catalyst ≠ none và qua Score). Một nhãn mỗi người mỗi bài, sửa được (upsert); mỗi lần lưu ghi `audit_log`
 * (`signal_research.label_saved`). `classifier_version` = `claude_prompt_version` của bài lúc gắn nhãn.
 */
export const signalClassificationLabels = pgTable(
  "signal_classification_labels",
  {
    id: id(),
    /** Id bài (`signal_articles.id`). Không có FK, như các bảng signal khác (truncate / dọn bài không bị chặn). */
    articleId: text("article_id").notNull(),
    classifierVersion: text("classifier_version").notNull(),
    labeledBy: uuid("labeled_by")
      .notNull()
      .references(() => users.id),
    /** `right` | `wrong`. */
    verdict: text("verdict").notNull(),
    /** Bắt buộc khi `wrong`, null khi `right` (`ClassificationWrongReason`). */
    reason: text("reason"),
    /** Tuỳ chọn, ≤ 500 ký tự. */
    note: text("note"),
    /**
     * #348: `random` (luồng `labels/next` với token hợp lệ; chỉ nhãn này tính cổng precision) | `trace` (mọi cách khác).
     * Nhãn có trước migration 0050 là `trace` vì không chứng minh được là ngẫu nhiên.
     */
    source: text("source").notNull().default("trace"),
    /**
     * #423: người chấm lúc lưu nhãn: `team` (role team; chỉ nhãn này tính cổng precision) | `tester` (người dùng có cờ
     * `users.signal_research`, hiện riêng để đối chiếu). Ghi theo role tại thời điểm lưu, không suy lại khi role / cờ đổi.
     * Nhãn có trước migration 0058 là `team` (trước đó chỉ role team gắn nhãn được).
     */
    labeler: text("labeler").notNull().default("team"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("signal_classification_labels_article_user_uq").on(t.articleId, t.labeledBy),
    check("signal_classification_labels_source_ck", sql`${t.source} in ('random', 'trace')`),
    check("signal_classification_labels_labeler_ck", sql`${t.labeler} in ('team', 'tester')`),
    index("signal_classification_labels_classifier_idx").on(t.classifierVersion, t.articleId),
    check("signal_classification_labels_verdict_ck", sql`${t.verdict} in ('right', 'wrong')`),
    check(
      "signal_classification_labels_reason_ck",
      sql`(${t.verdict} = 'wrong' and ${t.reason} in ('person_not_company', 'wrong_type', 'wrong_asset', 'passing_mention', 'promotional', 'other')) or (${t.verdict} = 'right' and ${t.reason} is null)`,
    ),
    check(
      "signal_classification_labels_note_ck",
      sql`${t.note} is null or char_length(${t.note}) <= 500`,
    ),
  ],
);

/**
 * Token gắn nhãn ngẫu nhiên (#348): mỗi lần `GET /labels/next` trả một bài, server cấp một token ngẫu nhiên gắn với người
 * gọi và bài đó, chỉ lưu sha256 của token. `PUT /articles/:id/label` kèm token hợp lệ (đúng người, đúng bài, chưa hết hạn,
 * chưa dùng) thì nhãn là `random` và token bị đánh dấu đã dùng trong cùng transaction. Dòng hết hạn quá 1 ngày bị xoá
 * khi cấp token mới.
 */
export const signalLabelTokens = pgTable(
  "signal_label_tokens",
  {
    id: id(),
    tokenHash: text("token_hash").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    articleId: text("article_id").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    usedAt: tstz("used_at"),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("signal_label_tokens_hash_uq").on(t.tokenHash),
    index("signal_label_tokens_expires_idx").on(t.expiresAt),
  ],
);

/** Hạn mức theo ngày (UTC): số request SoSoValue và token Claude của lane tin tức. */
export const signalResearchUsage = pgTable("signal_research_usage", {
  day: date("day").primaryKey(),
  sosoRequests: integer("soso_requests").notNull().default(0),
  claudeCalls: integer("claude_calls").notNull().default(0),
  claudeInputTokens: bigint("claude_input_tokens", { mode: "number" }).notNull().default(0),
  claudeCacheWriteTokens: bigint("claude_cache_write_tokens", { mode: "number" })
    .notNull()
    .default(0),
  claudeCacheReadTokens: bigint("claude_cache_read_tokens", { mode: "number" })
    .notNull()
    .default(0),
  claudeOutputTokens: bigint("claude_output_tokens", { mode: "number" }).notNull().default(0),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

/** Sức khoẻ nguồn của lane tin tức (SoSoValue, Claude, giá SoDEX): lần cuối thành công / lỗi. Không bao giờ chứa key. */
export const signalSourceHealth = pgTable("signal_source_health", {
  source: text("source").primaryKey(),
  lastOkAt: tstz("last_ok_at"),
  lastErrorAt: tstz("last_error_at"),
  /** Mã lỗi ngắn (HTTP status, tên lỗi), không có nội dung request. */
  lastError: text("last_error"),
  /** Chỉ dòng `sosovalue`: giờ đăng của bài mới nhất đã cho qua Collect (watermark), và lần chạy chu kỳ gần nhất. */
  watermarkAt: tstz("watermark_at"),
  lastCycleAt: tstz("last_cycle_at"),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

/**
 * Ngữ cảnh của tín hiệu tin (#329, #330–#332; giai đoạn 1 chỉ ghi, không chặn lệnh). Một dòng mỗi bài qua Score (tín hiệu),
 * chụp ở bước 4 (sau Score, trước Filter của mọi version) đúng lúc quyết định, chỉ từ dữ liệu có timestamp < `decided_at`.
 * Ngữ cảnh chỉ phụ thuộc (tài sản, chiều, thời điểm) nên giống nhau cho mọi News bot version: lưu một lần mỗi bài, lệnh của
 * mọi version nối qua `article_id`. Không bao giờ tính lại: trigger DB chặn UPDATE. `source` = `live` (chụp lúc chạy) hoặc
 * `backfilled` (dựng lại sau cho lệnh cũ, tách riêng). OI không có cột: SoDEX không có lịch sử OI trong dữ liệu của DeskLabs.
 */
/** Cột của một snapshot ngữ cảnh, dùng chung cho `signal_contexts` và `signal_context_coins` (#530 PR2). */
const contextColumns = () => ({
  id: id(),
  /** Bài (`signal_articles.id`), không FK như các bảng signal khác. */
  articleId: text("article_id").notNull(),
  market: text("market").notNull(),
  direction: text("direction").notNull(),
  decidedAt: tstz("decided_at").notNull(),
  /** `live` | `backfilled`. */
  source: text("source").notNull(),
  /** `SIGNAL_CONTEXT_VERSION` (ngưỡng / định nghĩa lúc chụp). */
  contextVersion: text("context_version").notNull(),
  ruleVersion: text("rule_version").notNull(),
  /**
   * H1 cá voi cùng chiều: `yes` | `no` | `against` (chỉ ví ngược chiều, lưu riêng cho phân tích khám phá) | `na` (không có
   * trên Hyperliquid, hoặc N = 0). Tập ví theo `context_version`: v1 = ví DeskLabs đang theo dõi (được follow), v2 (#353) =
   * ví trong tập ví nghiên cứu (top-K leaderboard) có hiệu lực trước quyết định. Hai version không bao giờ gộp số.
   */
  h1Status: text("h1_status").notNull(),
  /** N = số ví thật sự được kiểm lúc quyết định (đọc thành công trong 60 phút trước; "N wallets checked"). */
  h1WalletsChecked: integer("h1_wallets_checked"),
  /** Tài sản có trên Hyperliquid theo dữ liệu đã lưu trước quyết định; null với dòng không ghi giá trị này. */
  h1AssetOnHyperliquid: boolean("h1_asset_on_hyperliquid"),
  /** context-v2 (#353): version tập ví nghiên cứu đã dùng; null ở context-v1 (ví được follow) hoặc khi chưa có tập. */
  h1WalletSetVersion: integer("h1_wallet_set_version"),
  /** context-v2: số ví của tập đó ("top {K} of the leaderboard"); null như trên. */
  h1WalletSetSize: integer("h1_wallet_set_size"),
  h1AgreeingWallets: integer("h1_agreeing_wallets"),
  h1OpposingWallets: integer("h1_opposing_wallets"),
  /**
   * Địa chỉ ví cùng chiều / ngược chiều (chữ thường, sắp xếp) lúc chụp. null ở snapshot ghi trước khi có cột này (chỉ có số
   * lượng) hoặc khi H1 không tính (backfill); `[]` khi không có ví nào.
   */
  h1AgreeingAddresses: text("h1_agreeing_addresses").array(),
  h1OpposingAddresses: text("h1_opposing_addresses").array(),
  h1AgreeingUsdc: money("h1_agreeing_usdc"),
  h1FirstAt: tstz("h1_first_at"),
  /** H2 funding ngược đám đông: `yes` | `no` | `na`. */
  h2Status: text("h2_status").notNull(),
  h2FundingRate: money("h2_funding_rate"),
  h2FundingTime: tstz("h2_funding_time"),
  h2Percentile: numeric("h2_percentile", { precision: 10, scale: 4 }),
  h2Samples: integer("h2_samples"),
  /** Bên trả funding: `long` | `short` | `none`. */
  h2Payer: text("h2_payer"),
  h2IntervalHours: numeric("h2_interval_hours", { precision: 10, scale: 2 }),
  /** H3 giá đã chạy: `yes` | `no` | `na`. */
  h3Status: text("h3_status").notNull(),
  h3MovedPct: money("h3_moved_pct"),
  h3TypicalMovePct: money("h3_typical_move_pct"),
  /** Chỉ số khám phá (không bao giờ thành tuỳ chọn version). */
  volumeVs24h: money("volume_vs_24h"),
  /** `up` | `down` | `none`. */
  rangeBreakout: text("range_breakout"),
  /**
   * Trạng thái thị trường lúc quyết định (Catalyst P0, #376): chỉ để tách kết quả, không đổi quyết định. Từ nến 1 phút đã
   * đóng trước `decided_at`; thiếu dữ liệu → null. Dòng ghi trước #376 có mọi cột này null ("Not recorded").
   * BTC: % đổi giá BTC-USD trong 24 h và `up` | `flat` | `down` (ngưỡng ±1.5%).
   */
  /**
   * `MARKET_STATE_VERSION` lúc chụp; null = snapshot ghi trước #376 ("Not recorded"). Có version mà trường null = thiếu dữ
   * liệu lúc đó ("Not available").
   */
  marketVersion: text("market_version"),
  marketBtcChange24hPct: money("market_btc_change_24h_pct"),
  marketBtcTrend: text("market_btc_trend"),
  /** Biến động 4 h của chính tài sản (%), phân vị trong 30 ngày, `low` | `normal` | `high` (ngưỡng 33 / 67). */
  marketVol4hPct: money("market_vol_4h_pct"),
  marketVolPercentile: numeric("market_vol_percentile", { precision: 10, scale: 4 }),
  marketVolatility: text("market_volatility"),
  /**
   * #593 (DEC-403): độ sâu sổ lệnh lúc quyết định ("Book at the time"): tổng notional 10 mức giá phía mua / bán (quote ≈
   * USD), chỉ cho market trong `NEWS_RULES.bookDepthMarkets`. null = không chụp / không đọc được sổ (web hiện "–").
   */
  bookBidsUsd: money("book_bids_usd"),
  bookAsksUsd: money("book_asks_usd"),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/** Cột mà các ràng buộc kiểm giá trị của snapshot đọc tới. */
interface ContextCheckColumns {
  source: AnyPgColumn;
  direction: AnyPgColumn;
  h1Status: AnyPgColumn;
  h2Status: AnyPgColumn;
  h3Status: AnyPgColumn;
  h2Payer: AnyPgColumn;
  rangeBreakout: AnyPgColumn;
  marketBtcTrend: AnyPgColumn;
  marketVolatility: AnyPgColumn;
}

/** Ràng buộc kiểm giá trị của snapshot, tên theo bảng (`signal_contexts_*_ck` giữ đúng tên cũ). */
const contextChecks = (name: string, t: ContextCheckColumns) => [
  check(`${name}_source_ck`, sql`${t.source} in ('live', 'backfilled')`),
  check(`${name}_direction_ck`, sql`${t.direction} in ('long', 'short')`),
  check(`${name}_h1_ck`, sql`${t.h1Status} in ('yes', 'no', 'against', 'na')`),
  check(`${name}_h2_ck`, sql`${t.h2Status} in ('yes', 'no', 'na')`),
  check(`${name}_h3_ck`, sql`${t.h3Status} in ('yes', 'no', 'na')`),
  check(`${name}_payer_ck`, sql`${t.h2Payer} is null or ${t.h2Payer} in ('long', 'short', 'none')`),
  check(
    `${name}_breakout_ck`,
    sql`${t.rangeBreakout} is null or ${t.rangeBreakout} in ('up', 'down', 'none')`,
  ),
  check(
    `${name}_btc_trend_ck`,
    sql`${t.marketBtcTrend} is null or ${t.marketBtcTrend} in ('up', 'flat', 'down')`,
  ),
  check(
    `${name}_volatility_ck`,
    sql`${t.marketVolatility} is null or ${t.marketVolatility} in ('low', 'normal', 'high')`,
  ),
];

export const signalContexts = pgTable("signal_contexts", contextColumns(), (t) => [
  // Một dòng mỗi bài (unique theo bài như trước #530; bản scheduler cũ ghi `ON CONFLICT (article_id)`). Coin khác của sự
  // kiện nhiều coin nằm ở `signal_context_coins`.
  uniqueIndex("signal_contexts_article_uq").on(t.articleId),
  index("signal_contexts_decided_idx").on(t.decidedAt),
  ...contextChecks("signal_contexts", t),
]);

/**
 * #530 PR2 (DEC-393): snapshot ngữ cảnh của các coin KHÁC coin chính trong một bài nêu nhiều coin (cùng cột, cùng cách
 * chụp, cùng trigger chặn UPDATE với `signal_contexts`). Coin chính (và mọi bài một coin) vẫn ở `signal_contexts`, unique
 * theo bài như cũ, để bản scheduler / api trước PR này vẫn ghi / đọc được khi migrate trước hoặc rollback. Đọc qua
 * `loadSignalContexts` / `contextFor` (gộp hai bảng).
 */
export const signalContextCoins = pgTable("signal_context_coins", contextColumns(), (t) => [
  uniqueIndex("signal_context_coins_article_market_uq").on(t.articleId, t.market),
  index("signal_context_coins_decided_idx").on(t.decidedAt),
  ...contextChecks("signal_context_coins", t),
]);

/**
 * Tín hiệu tin tức dùng chung cho bot `news_signal` mainnet (#419, DEC-360). Scheduler ghi một dòng mỗi câu chuyện mỗi chu
 * kỳ (unique `story_key` × `cycle_at`, ghi lặp lại không tạo dòng mới); engine đọc dòng chưa hết hạn rồi lọc riêng cho từng
 * bot. Bất biến: trigger DB chặn UPDATE / DELETE (migration 0059). Không có FK tới bài / story, như các bảng signal khác.
 */
export const newsSignals = pgTable(
  "news_signals",
  {
    id: id(),
    storyKey: text("story_key").notNull(),
    /** Giờ bắt đầu chu kỳ scheduler đã quyết định tín hiệu này. */
    cycleAt: tstz("cycle_at").notNull(),
    /** Bài đầu tiên của câu chuyện (`signal_articles.id`). */
    articleId: text("article_id").notNull(),
    market: text("market").notNull(),
    /** `crypto` | `stock` (`AssetKind`). */
    kind: text("kind").notNull(),
    catalyst: text("catalyst").notNull(),
    /** `long` | `short`. */
    side: text("side").notNull(),
    /** `high` | `medium` | `low` lúc quyết định. */
    level: text("level").notNull(),
    /** Giờ đăng của bài đầu tiên, giờ DeskLabs thu bài, giờ quyết định (đồng hồ scheduler). */
    firstPublishedAt: tstz("first_published_at").notNull(),
    collectedAt: tstz("collected_at").notNull(),
    decidedAt: tstz("decided_at").notNull(),
    /** = `decided_at` + `NEWS_SIGNAL_TTL_MS`; quá giờ này engine bỏ với `SIGNAL_STALE`. */
    expiresAt: tstz("expires_at").notNull(),
    /** Báo giá SoDEX lúc quyết định; null = không có giá lúc đó ("Not available"), không bao giờ 0. */
    quoteBid: money("quote_bid"),
    quoteAsk: money("quote_ask"),
    quoteMid: money("quote_mid"),
    quoteAt: tstz("quote_at"),
    /**
     * Biến động thường gặp (%) theo số giờ giữ: `{ "<holdHours>": "<pct>" | null }`, một khoá cho mỗi `maxHoldHours` mà
     * các version đang bật cho loại tin này. null = thiếu nến (bot bỏ tín hiệu, không tự tính lại).
     */
    typicalByHoldHours: jsonb("typical_by_hold_hours")
      .$type<Record<string, string | null>>()
      .notNull(),
    /** `NEWS_CLASSIFIER.promptVersion`, `NEWS_ASSET_MAP_VERSION`, version Rules lúc quyết định. */
    classifierVersion: text("classifier_version").notNull(),
    assetMapVersion: text("asset_map_version").notNull(),
    ruleVersion: text("rule_version").notNull(),
    /**
     * #530 (DEC-392): khoá của sự kiện tin nêu nhiều coin; các dòng cùng sự kiện có cùng khoá. null =
     * tín hiệu một coin (mọi dòng trước #530).
     */
    eventKey: text("event_key"),
    /** #530: số coin của sự kiện được mở lệnh; bot chia `sizeUsdc` cho số này. 1 = như trước. */
    eventCoins: integer("event_coins").notNull().default(1),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("news_signals_story_cycle_uq").on(t.storyKey, t.cycleAt),
    index("news_signals_expires_idx").on(t.expiresAt),
    index("news_signals_decided_idx").on(t.decidedAt),
    check("news_signals_kind_ck", sql`${t.kind} in ('crypto', 'stock')`),
    check("news_signals_side_ck", sql`${t.side} in ('long', 'short')`),
    check("news_signals_level_ck", sql`${t.level} in ('high', 'medium', 'low')`),
    check("news_signals_expiry_ck", sql`${t.expiresAt} > ${t.decidedAt}`),
  ],
);

/**
 * Mỗi tín hiệu chỉ tạo đúng một tác dụng trên một bot (#419): engine ghi `(signal_id, bot_id)` trước khi làm gì với tín
 * hiệu; ghi trùng thì bỏ qua (ON CONFLICT DO NOTHING). `accepted` = chuyển cho chiến lược; `dropped` = bỏ với `reason`
 * (`SignalReason`, ví dụ `ASSET_NOT_IN_BOT`, `SIGNAL_STALE`). `epoch` = fencing token của shard lúc ghi.
 */
export const newsSignalDeliveries = pgTable(
  "news_signal_deliveries",
  {
    signalId: uuid("signal_id")
      .notNull()
      .references(() => newsSignals.id),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    outcome: text("outcome").notNull(),
    reason: text("reason"),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    epoch: bigint("epoch", { mode: "number" }).notNull(),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.signalId, t.botId] }),
    index("news_signal_deliveries_bot_idx").on(t.botId, t.createdAt),
    check("news_signal_deliveries_outcome_ck", sql`${t.outcome} in ('accepted', 'dropped')`),
    check(
      "news_signal_deliveries_reason_ck",
      sql`(${t.outcome} = 'dropped') = (${t.reason} is not null)`,
    ),
  ],
);

/**
 * Lệnh tiền thật của bot `news_signal` (#419, chỉ mainnet). Mỗi account SoDEX × market chỉ một lệnh `open` / `closing`
 * (partial unique, kiểm cả ở engine). `seq` tăng theo bot, là `version` trong `clOrdId` của mọi lệnh SoDEX thuộc lệnh này;
 * `tpsl_seq` là số lần sửa TP/SL (tag `tp:<n>` / `sl:<n>`). Lệnh vào IOC không khớp gì: `closed` với
 * `close_reason = 'ENTRY_NOT_FILLED'`, `qty = 0`.
 */
export const newsSignalTrades = pgTable(
  "news_signal_trades",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id),
    sodexAccountId: uuid("sodex_account_id")
      .notNull()
      .references(() => sodexAccounts.id),
    signalId: uuid("signal_id")
      .notNull()
      .references(() => newsSignals.id),
    seq: integer("seq").notNull(),
    market: text("market").notNull(),
    /** `long` | `short`. */
    side: text("side").notNull(),
    /** `open` | `closing` | `closed`. */
    status: text("status").notNull(),
    sizeUsdc: money("size_usdc").notNull(),
    /**
     * Đòn bẩy isolated SoDEX đã xác nhận lúc vào lệnh (#458): mức `L` của khoá `market:L:isolated`, không suy từ config.
     * null với lệnh ghi trước cột này.
     */
    leverage: smallint("leverage"),
    /** Giá trần của lệnh vào limit IOC (`newsEntryLimitPrice`). */
    entryLimitPrice: money("entry_limit_price").notNull(),
    /** Khối lượng đã khớp của lệnh vào (= khối lượng vị thế của lệnh này). */
    qty: money("qty").notNull().default("0"),
    entryAvgPrice: money("entry_avg_price"),
    /** TP / SL hiện tại (null = chưa đặt, ví dụ lệnh vào chưa khớp). */
    tpPrice: money("tp_price"),
    slPrice: money("sl_price"),
    tpslSeq: integer("tpsl_seq").notNull().default(0),
    maxHoldUntil: tstz("max_hold_until").notNull(),
    /** Stop-Keep: từ lúc này không áp max hold nữa, chỉ còn TP/SL trên SoDEX (DEC-360 mục 5). */
    maxHoldOffAt: tstz("max_hold_off_at"),
    openedAt: tstz("opened_at").notNull(),
    closedAt: tstz("closed_at"),
    /** `tp` | `sl` | `max_hold` | `opposite` | `manual` | `stop` | `ENTRY_NOT_FILLED`…; null khi chưa đóng. */
    closeReason: text("close_reason"),
    exitAvgPrice: money("exit_avg_price"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("news_signal_trades_account_market_open_uq")
      .on(t.sodexAccountId, t.market)
      .where(sql`${t.status} in ('open', 'closing')`),
    uniqueIndex("news_signal_trades_bot_seq_uq").on(t.botId, t.seq),
    uniqueIndex("news_signal_trades_bot_signal_uq").on(t.botId, t.signalId),
    index("news_signal_trades_bot_status_idx").on(t.botId, t.status, t.openedAt),
    check("news_signal_trades_side_ck", sql`${t.side} in ('long', 'short')`),
    check("news_signal_trades_status_ck", sql`${t.status} in ('open', 'closing', 'closed')`),
    check(
      "news_signal_trades_closed_ck",
      sql`(${t.status} = 'closed') = (${t.closedAt} is not null)`,
    ),
  ],
);

/**
 * Lệnh của người dùng trên một lệnh `news_signal` (Edit TP/SL, Close now; #419). API ghi `queued`; engine chạy theo state
 * machine `queued → applying → applied | rejected | unknown` (`unknown` phải đối soát với SoDEX trước, quy tắc 1.7).
 * `seq` tăng theo lệnh, là tag `close:<seq>` của clOrdID.
 */
export const newsSignalCommands = pgTable(
  "news_signal_commands",
  {
    id: id(),
    tradeId: uuid("trade_id")
      .notNull()
      .references(() => newsSignalTrades.id),
    /** `edit_tpsl` | `close`. */
    kind: text("kind").notNull(),
    seq: integer("seq").notNull(),
    /** Chỉ `edit_tpsl`: TP / SL mới (null = giữ nguyên). */
    tp: money("tp"),
    sl: money("sl"),
    status: text("status").notNull().default("queued"),
    /** Kết quả engine ghi (mã lỗi SoDEX, clOrdID mới…); null khi chưa xong. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("news_signal_commands_trade_seq_uq").on(t.tradeId, t.seq),
    index("news_signal_commands_pending_idx")
      .on(t.status, t.createdAt)
      .where(sql`${t.status} in ('queued', 'applying', 'unknown')`),
    check("news_signal_commands_kind_ck", sql`${t.kind} in ('edit_tpsl', 'close')`),
    check(
      "news_signal_commands_status_ck",
      sql`${t.status} in ('queued', 'applying', 'applied', 'rejected', 'unknown')`,
    ),
    check(
      "news_signal_commands_prices_ck",
      sql`(${t.kind} = 'close' and ${t.tp} is null and ${t.sl} is null) or (${t.kind} = 'edit_tpsl' and (${t.tp} is not null or ${t.sl} is not null))`,
    ),
  ],
);

/**
 * #674 (DEC-421): key Ondo Perps của role team (dán Key ID + Secret). Bảng riêng, không đụng `sodex_accounts` / `bots`:
 * nối bot Ondo vào account ở P4 (#675). `secret_ciphertext` là secret đã mã hoá bằng Vault transit `drift-ondo`, chỉ
 * signer ghi và giải mã; `null` sau khi xoá. `pending` = signer vừa lưu, api chưa đọc xong scope; `active` = scope chỉ
 * có `trade`. Mỗi user × môi trường tối đa một dòng `pending` / `active`.
 */
export const ondoAccounts = pgTable(
  "ondo_accounts",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    environment: text("environment", { enum: ["mainnet", "sandbox"] }).notNull(),
    /** Key ID Ondo (`ondoKeyId_…`, header `ONDO-KEY-ID`): định danh, không phải secret; UI chỉ hiện `last4`. */
    keyId: text("key_id").notNull(),
    secretCiphertext: text("secret_ciphertext"),
    kmsKeyRef: text("kms_key_ref").notNull(),
    last4: text("last4").notNull(),
    /** Scope Ondo trả về lúc kết nối; rỗng khi còn `pending`. */
    scopes: text("scopes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** IP whitelist Ondo trả về; null = Ondo không trả. */
    whitelistedIps: text("whitelisted_ips").array(),
    /**
     * Account SoDEX cùng user mà account Ondo này được ghim vào (DEC-439, S2): khoá shard của account Ondo =
     * `shard_sodex_account_id ?? id`, nên một engine worker là writer duy nhất của cả hai (bot Hedge `multi`, bot Ondo của
     * account, WS private, dead man's switch). Đặt lúc dán key (dòng mới) hoặc backfill ở migration 0073; null = không ghim
     * (shard theo `id` như trước). Đổi giá trị khi engine đang chạy là dời writer: chỉ làm khi dừng hết engine
     * (docs/DEPLOY.md 2.34).
     */
    shardSodexAccountId: uuid("shard_sodex_account_id").references(
      (): AnyPgColumn => sodexAccounts.id,
    ),
    status: text("status", { enum: ["pending", "active", "deleted"] }).notNull(),
    ...timestamps,
  },
  (t) => [
    index("ondo_accounts_user_id_idx").on(t.userId),
    uniqueIndex("ondo_accounts_user_env_live_key")
      .on(t.userId, t.environment)
      .where(sql`${t.status} in ('pending', 'active')`),
    check("ondo_accounts_environment_ck", sql`${t.environment} in ('mainnet', 'sandbox')`),
    check("ondo_accounts_status_ck", sql`${t.status} in ('pending', 'active', 'deleted')`),
    check(
      "ondo_accounts_secret_ck",
      sql`${t.status} = 'deleted' or ${t.secretCiphertext} is not null`,
    ),
  ],
);
