// Enum dùng chung (CODING_STANDARDS C2). Nguồn: docs/DOMAIN.md mục 6 và 7.

export const Strategy = {
  spotGrid: "spot_grid",
  futuresGrid: "futures_grid",
  spotDca: "spot_dca",
  futuresDca: "futures_dca",
  recurringBuy: "recurring_buy",
  rebalancing: "rebalancing",
  fundingArb: "funding_arb",
  twap: "twap",
  volumeMaker: "volume_maker",
  volumeFarm: "volume_farm",
  /** S11 AI Adaptive DCA (DEC-107). */
  adaptiveDca: "adaptive_dca",
  /** S12 Copy Trade (DEC-161): copy vị thế của một ví leader, chỉ cho tài khoản được bật. */
  copyTrade: "copy_trade",
  /**
   * Bot tín hiệu tin tức trên mainnet (#418, DEC-360): tạo từ một Signal research version, chỉ team và
   * user có cờ `users.signal_research`. Không có thẻ ở Strategy Lab; tạo từ trang Signal research.
   */
  newsSignal: "news_signal",
  /**
   * S14 Hedge (DEC-433): Long + Short cùng giá trị USDC, vào / ra theo phần. Chỉ role team, sau cờ của API; không nằm trong
   * `BOT_STRATEGIES` cho tới khi có form (H3).
   */
  hedge: "hedge",
  /**
   * Pool Bot (DEC-446): treo lệnh post-only nhiều bậc gần giá giữa trên Ondo Perps để nhận Liquidity Pool hằng tuần. Chỉ
   * role team, sau cờ của API; không nằm trong `BOT_STRATEGIES`.
   */
  poolMaker: "pool_maker",
} as const;
export type Strategy = (typeof Strategy)[keyof typeof Strategy];

export const Engine = {
  spot: "spot",
  perps: "perps",
  spotPerps: "spot_perps",
} as const;
export type Engine = (typeof Engine)[keyof typeof Engine];

// DOMAIN.md mục 7.1.
export const BotState = {
  draft: "draft",
  starting: "starting",
  running: "running",
  pausing: "pausing",
  paused: "paused",
  resuming: "resuming",
  stopping: "stopping",
  stopped: "stopped",
  archived: "archived",
} as const;
export type BotState = (typeof BotState)[keyof typeof BotState];

/** Trạng thái chuyển tiếp: UI giữ nguyên cho tới khi backend xác nhận (quy tắc 1.6). */
export const TRANSITIONAL_BOT_STATES: readonly BotState[] = [
  BotState.starting,
  BotState.pausing,
  BotState.resuming,
  BotState.stopping,
];

export function isTransitionalBotState(state: BotState): boolean {
  return TRANSITIONAL_BOT_STATES.includes(state);
}

// DOMAIN.md mục 7.2.
export const ReasonCode = {
  builderFeeRevoked: "BUILDER_FEE_REVOKED",
  apiKeyExpired: "API_KEY_EXPIRED",
  /** Key còn active và còn hạn nhưng signer không ký được (UI_REVIEW H1, người dùng duyệt 2026-10-29). */
  apiKeyUnusable: "API_KEY_UNUSABLE",
  apiKeyDeleted: "API_KEY_DELETED",
  riskDailyLoss: "RISK_DAILY_LOSS",
  riskDrawdown: "RISK_DRAWDOWN",
  botMaxLoss: "BOT_MAX_LOSS",
  orderRejected: "ORDER_REJECTED",
  insufficientBalance: "INSUFFICIENT_BALANCE",
  stopLoss: "STOP_LOSS",
  takeProfit: "TAKE_PROFIT",
  emergencyHalt: "EMERGENCY_HALT",
  budgetDone: "BUDGET_DONE",
  maxCycles: "MAX_CYCLES",
  /**
   * Bot Volume Builder trên Ondo chạm trần chi phí tuần (phí gộp trong tuần thưởng Ondo, DEC-423): pause trước lượt vào
   * mới; người dùng Resume, tuần mới thì chạy tiếp.
   */
  weeklyCostCap: "WEEKLY_COST_CAP",
  /**
   * Bot Hedge (DEC-433): hai leg lệch khối lượng ngoài phần đang vào. Bot thôi vào phần mới, giữ SL / TP trên sàn, cần
   * người dùng xem rồi Resume. Tên mã PM đã duyệt (DEC-437).
   */
  hedgeLegsMismatch: "HEDGE_LEGS_MISMATCH",
  /**
   * Bot Hedge `two_exchanges` (DEC-439): một sàn không phản hồi (30 s lỗi REST liên tục, giá cũ hơn 30 s, hoặc WS private
   * Ondo mất login; `RATE_LIMITED` của DeskLabs không tính). Bật Needs attention, thôi vào phần mới, giữ SL / TP ở cả hai
   * sàn, không bao giờ tự đóng leg ở sàn còn sống; Resume bằng tay.
   */
  hedgeVenueDown: "HEDGE_VENUE_DOWN",
} as const;
export type ReasonCode = (typeof ReasonCode)[keyof typeof ReasonCode];

export const ReasonScope = { account: "account", bot: "bot" } as const;
export type ReasonScope = (typeof ReasonScope)[keyof typeof ReasonScope];

export interface ReasonCodeMeta {
  outcome: typeof BotState.paused | typeof BotState.stopped;
  scope: ReasonScope;
}

/** `why` của sự kiện "Stopped" khi người dùng tự bấm Stop (không có reason code, BD-06). Không phải reason code. */
export const STOPPED_BY_USER = "STOPPED_BY_USER";

/**
 * Dừng đúng kế hoạch (MM-01): hết budget, đủ volume target hoặc hết giờ chạy. Không có việc gì cho người dùng: engine
 * tắt cờ Needs attention, UI không hiện.
 */
export const PLANNED_STOP_REASONS: readonly ReasonCode[] = [
  ReasonCode.budgetDone,
  ReasonCode.maxCycles,
];

/** Kết quả và phạm vi của từng reason code, chép từ DOMAIN.md mục 7.2. */
export const REASON_CODE_META: Readonly<Record<ReasonCode, ReasonCodeMeta>> = {
  BUILDER_FEE_REVOKED: { outcome: BotState.paused, scope: ReasonScope.account },
  API_KEY_EXPIRED: { outcome: BotState.paused, scope: ReasonScope.account },
  API_KEY_UNUSABLE: { outcome: BotState.paused, scope: ReasonScope.account },
  API_KEY_DELETED: { outcome: BotState.paused, scope: ReasonScope.account },
  RISK_DAILY_LOSS: { outcome: BotState.paused, scope: ReasonScope.account },
  RISK_DRAWDOWN: { outcome: BotState.paused, scope: ReasonScope.account },
  BOT_MAX_LOSS: { outcome: BotState.paused, scope: ReasonScope.bot },
  ORDER_REJECTED: { outcome: BotState.paused, scope: ReasonScope.bot },
  INSUFFICIENT_BALANCE: { outcome: BotState.paused, scope: ReasonScope.bot },
  STOP_LOSS: { outcome: BotState.stopped, scope: ReasonScope.bot },
  TAKE_PROFIT: { outcome: BotState.stopped, scope: ReasonScope.bot },
  EMERGENCY_HALT: { outcome: BotState.stopped, scope: ReasonScope.account },
  BUDGET_DONE: { outcome: BotState.stopped, scope: ReasonScope.bot },
  MAX_CYCLES: { outcome: BotState.stopped, scope: ReasonScope.bot },
  WEEKLY_COST_CAP: { outcome: BotState.paused, scope: ReasonScope.bot },
  HEDGE_LEGS_MISMATCH: { outcome: BotState.paused, scope: ReasonScope.bot },
  HEDGE_VENUE_DOWN: { outcome: BotState.paused, scope: ReasonScope.bot },
};

// DOMAIN.md mục 7.3.
export const OrderStatus = {
  open: "open",
  partiallyFilled: "partially_filled",
  filled: "filled",
  cancelled: "cancelled",
  rejected: "rejected",
  unknown: "unknown",
  notPlaced: "not_placed",
} as const;
export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

export const OrderSide = { buy: "buy", sell: "sell" } as const;
export type OrderSide = (typeof OrderSide)[keyof typeof OrderSide];

// DOMAIN.md mục 7.4 và 7.5.
export const ParamSource = { ai: "ai", aiEdited: "ai_edited", manual: "manual" } as const;
export type ParamSource = (typeof ParamSource)[keyof typeof ParamSource];

export const BotVersionStatus = {
  pending: "pending",
  active: "active",
  superseded: "superseded",
  rejected: "rejected",
} as const;
export type BotVersionStatus = (typeof BotVersionStatus)[keyof typeof BotVersionStatus];

export const ApiKeyStatus = { active: "active", expired: "expired", deleted: "deleted" } as const;
export type ApiKeyStatus = (typeof ApiKeyStatus)[keyof typeof ApiKeyStatus];

export const UserRole = { user: "user", team: "team" } as const;
export type UserRole = (typeof UserRole)[keyof typeof UserRole];

export const SodexNetwork = { mainnet: "mainnet", testnet: "testnet" } as const;
export type SodexNetwork = (typeof SodexNetwork)[keyof typeof SodexNetwork];

/**
 * Sàn giao dịch của một account / bot (DEC-421). `sodex` là mặc định của mọi dòng cũ; `ondo` (Ondo Perps) chỉ cho role
 * `team`, sau công tắc `ONDO_ENABLED`: engine đặt lệnh qua OndoGateway, không bao giờ đi qua HttpGateway hay signer SoDEX.
 */
export const Venue = { sodex: "sodex", ondo: "ondo" } as const;
export type Venue = (typeof Venue)[keyof typeof Venue];

/**
 * Sàn của một bot (DEC-439): như `Venue`, cộng `multi` cho bot Hedge `two_exchanges` gắn cả account SoDEX lẫn account Ondo
 * (`bots.sodex_account_id` + `bots.ondo_account_id`). Chỉ dùng cho bot; account, gateway và dòng lệnh vẫn là `Venue`.
 */
export const BotVenue = { ...Venue, multi: "multi" } as const;
export type BotVenue = (typeof BotVenue)[keyof typeof BotVenue];

/**
 * Phí Ondo Perps mặc định, phần trăm, đã trừ referral (DEC-421 mục 6: bảng Base trừ 5% referral): chỉ dùng khi Ondo không
 * trả `makerFee` / `takerFee` của market. Không có builder fee.
 */
export const ONDO_FEE_PCT = { maker: "0.019", taker: "0.0475" } as const;

/** Phần còn lại sau referral 5% (DEC-421 mục 6), nhân vào phí Base của từng market (DEC-431). */
export const ONDO_REFERRAL_FACTOR = "0.95";

export const SuggestionContext = {
  onboarding: "onboarding",
  create: "create",
  retune: "retune",
} as const;
export type SuggestionContext = (typeof SuggestionContext)[keyof typeof SuggestionContext];

export const BuilderRevenueStatus = { matched: "matched", pending: "pending" } as const;
export type BuilderRevenueStatus = (typeof BuilderRevenueStatus)[keyof typeof BuilderRevenueStatus];
