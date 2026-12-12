import { fundingArb } from "./funding-arb";
import { fundingArbSchema } from "./funding-arb/schema";
import { futuresDca } from "./futures-dca";
import { futuresDcaSchema } from "./futures-dca/schema";
import { futuresGrid } from "./futures-grid";
import { futuresGridSchema } from "./futures-grid/schema";
import { rebalancing } from "./rebalancing";
import { rebalancingSchema } from "./rebalancing/schema";
import { recurringBuy } from "./recurring-buy";
import { recurringBuySchema } from "./recurring-buy/schema";
import { spotDca } from "./spot-dca";
import { spotDcaSchema } from "./spot-dca/schema";
import { spotGrid } from "./spot-grid";
import { spotGridSchema } from "./spot-grid/schema";
import { twap } from "./twap";
import { twapSchema } from "./twap/schema";

// Logic thuần của các chiến lược (P5). Engine (chạy thật) và backtest (mô phỏng) dùng chung registry
// này để có cùng chuỗi hành động (ARCHITECTURE.md mục 4). Volume Maker thêm ở P12.

export * from "./core";
export * from "./sim";
export * from "./paper";
export { safetyOffsetPct } from "./common/dca-math";
export {
  capEntryOrder,
  DEFAULT_DEPTH_CAP_MARKETS,
  inDepthCapScope,
  parseDepthCapMarkets,
  type DepthCapScope,
  depthCapApplies,
  depthCapLabel,
  depthReducedWhy,
  depthWaitWhy,
  isEntryCandidate,
  isImmediateOrder,
  maxPositionsOf,
  positionDepthIssue,
  raisedPositions,
  DEPTH_EMPTY_DECISION,
  DEPTH_REDUCED_DECISION,
  DEPTH_THIN_DECISION,
  ENTRY_DEPTH_SHARE,
  type DepthCapLabel,
  type EntryCapResult,
  type MaxPosition,
  type PositionDepthIssue,
} from "./common/depth-cap";
export { entryReady, type EntryCondition, type NextCycle, type WaitingInfo } from "./common/entry";
export { gridPrices, stepCoversFees } from "./common/grid";
export { gridStopLimits, leverageCapIssue, perpsStopMaxPct } from "./common/perps";
export { nextRun } from "./recurring-buy/schedule";
export {
  botCostPerMillion,
  farmCostPerMillion,
  hedgeLegsOf,
  netCostPerMillion,
  settledNet,
} from "./run-facts";
export {
  applyRebalancingVersion,
  buyPlanProgress,
  checkRebalancingRun,
  continueRebalancingRun,
  initialBuyProgress,
  REBAL_BUY_DONE_RE,
  REBAL_BUY_SPENT_RE,
  REBAL_BUY_TAG,
  REBAL_LOG,
  rebalBuyDoneDecision,
  rebalBuyDoneWhy,
  REBALANCE_CHECK_MS,
  type RebalancingState,
  SELL_MAX_MS,
  SELL_STOP_TAG,
  SELL_WAIT_UNKNOWN,
  type SellStop,
  sellStopActive,
} from "./rebalancing";
export type { RebalancingConfig } from "./rebalancing/schema";
export { sliceIntervalMs } from "./twap";
export {
  fundingArbSchema,
  futuresDcaSchema,
  futuresGridSchema,
  rebalancingSchema,
  recurringBuySchema,
  spotDcaSchema,
  spotGridSchema,
  twapSchema,
};

export { STRATEGY_SCHEMAS } from "./schemas";
export {
  NEWS_SIGNAL,
  newsSignal,
  newsTag,
  newsTrades,
  initialNewsSignalState,
  type NewsSignalState,
  type NewsTrade,
} from "./news-signal";
export {
  hedge,
  stepHedge,
  initialHedgeState,
  applyHedgeVersion,
  hedgeMarketOf,
  chooseHedgeSides,
  hedgeHoldMs,
  hedgeLiquidationPrice,
  hedgeLiquidationRoomPct,
  hedgeLegsMismatch,
  type HedgeState,
  type HedgeRound,
  type HedgePhase,
} from "./hedge";
export { hedgeView } from "./hedge/view";
export {
  HEDGE_PRICE_FRESH_MS,
  HEDGE_VENUE_DOWN_MS,
  HEDGE_VENUE_LEGS,
  HEDGE_VENUE_NAME,
  chooseVenueSides,
  gapWaitLog,
  hedgeEntryGate,
  hedgePriceGapPct,
  HEDGE_REST_FAIL_GAP_MS,
  HEDGE_REST_MIN_FAILS,
  HEDGE_REST_PROBE_MS,
  hedgeRestFailing,
  hedgeRestFailingSince,
  noteHedgeRest,
  hedgeVenueDown,
  hedgeVenueBack,
  HEDGE_VENUE_BACK_MS,
  HEDGE_VENUE_WAIT_MAX_MS,
  hedgeVenueMarkets,
  otherVenue,
  venueDownActions,
  venueSideWhyText,
  type HedgeEntryGate,
  type HedgeRestTrack,
  type HedgeVenueDown,
  type HedgeVenueDownCause,
  type HedgeVenueHealth,
  type HedgeVenueLeg,
  type HedgeVenueQuote,
  type HedgeVenueQuotes,
  type HedgeVenueSides,
} from "./hedge/two-exchanges";
export { STRATEGIES, waitingOf, type LaunchedStrategy, type StrategyEntry } from "./registry";
export * from "./backtest";
export { fundingArb, futuresDca, futuresGrid, rebalancing, recurringBuy, spotDca, spotGrid, twap };
export {
  botCapitalOf,
  copyLowestLeverage,
  copyMarkets,
  meetsMinSize,
  minSizeDetail,
  requirementOf,
  type MinSizeDetail,
  type Requirement,
} from "./requirements";
export {
  POOL_BOT_STOPPED,
  POOL_BOOK_MAX_AGE_MS,
  POOL_CLOSE_HELD,
  POOL_DRIFT,
  POOL_MARGIN_SHORT,
  POOL_MIN_REQUOTE_MS,
  POOL_REFILL_WINDOW_MS,
  poolCostUsed,
  poolMaker,
  poolMid,
  stepPoolMaker,
  type PoolMakerState,
  type PoolOrder,
} from "./pool-maker";
export {
  poolBandSample,
  poolBookShare,
  poolLevelsView,
  poolMarginPlan,
  type PoolCloseView,
  type PoolLevelStatus,
  type PoolLevelView,
  type PoolShareView,
} from "./pool-maker/view";
export {
  fastMove,
  isFlatPosition,
  MAKER_FAST,
  makerCostUsed,
  makerUnrealized,
  remainingQty,
  sweepOrders,
} from "./common/maker";
export {
  costPerMillion,
  costUsed,
  VM_CUT,
  VM_ORACLE,
  VM_QUOTES_PAUSED,
  VM_QUOTES_RESUMED,
  vmQuotesPaused,
  VOLUME_MAKER_STOPPED,
  volumeMaker,
  volumeMakerStopCause,
  type VolumeMakerState,
} from "./volume-maker";
export {
  FARM_TIMING,
  farmNet,
  farmStopFraction,
  farmWeekFees,
  farmRandom,
  stepVolumeFarm,
  VB_FADE_MOVE_MINS,
  VF_WEEKLY_CAP_DECISION,
  volumeFarm,
  XSTOP_NOT_SET,
  xstopNotSet,
  xstopNotSetWhy,
  type VolumeFarmState,
} from "./volume-farm";
export {
  buildTrades,
  buildTradesExact,
  groupFills,
  currentParams,
  realFeeRates,
  replayOptions,
  REVIEW_GRID,
  REVIEW_MIN_TRADES,
  REVIEW_SOLID_TRADES,
  REVIEW_STRONG_TRADES,
  reviewTrades,
  reviewVolumeFarm,
  type ReplayOption,
  type ReplayOutcome,
  type ReviewFill,
  type ReviewParams,
  type ReviewResult,
  type ReviewTrade,
  type ExactFill,
  type ExactTrade,
  type FillGroup,
} from "./volume-farm/review";
export {
  signalVariantGate,
  type VbVariantFeatures,
  type VbVariantOutcome,
} from "./volume-farm/research";
export { volumeFarmSchema, type VolumeFarmConfig } from "./volume-farm/schema";
export {
  counterTrendBlocked,
  FARM_SIGNAL,
  FARM_WEIGHTS,
  farmSignal,
  type FarmSignal,
} from "./volume-farm/signal";
export {
  VM_DEFAULTS,
  VM_LEVERAGE_MAX,
  VM_NEW_BOT_QUOTE_LEVEL,
  vmMaxInventory,
  vmNewBotDefaults,
  volumeMakerSchema,
  type VolumeMakerConfig,
} from "./volume-maker/schema";
export {
  adaptiveDca,
  adcaBreakEven,
  adcaDecision,
  adcaMarket,
  adcaSafetyPrice,
  regimeAllows,
  rsi,
  ADCA,
  type AdaptiveDcaState,
  type AdcaDecision,
} from "./adaptive-dca";
export { adaptiveDcaSchema, ADCA_DEFAULTS, type AdaptiveDcaConfig } from "./adaptive-dca/schema";
export {
  capTarget,
  copyLedgerTotals,
  copyNet,
  copyPositions,
  isMultiMarketCopyState,
  copyTrade,
  freshSize,
  leaderMove,
  MARKET_OFF_SKIP,
  normalizeCopyState,
  COPY,
  type CopyMarketState,
  type CopyTradeState,
  type LeaderMove,
} from "./copy-trade";
export {
  copyTradeSchema,
  leaderAddressSchema,
  COPY_DEFAULTS,
  COPY_MAX_MARKETS,
  type CopyTradeConfig,
} from "./copy-trade/schema";
