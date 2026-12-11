import type { ReasonCode } from "@drift/shared";
import type { MmOrderContext, MmQuoteSnapshot } from "@drift/shared/mm-quote";
import type { VbSignalSnapshot } from "@drift/shared/vb-signal";

import type { WaitingInfo } from "../common/entry";
import type { HedgeVenueHealth, HedgeVenueLeg } from "../hedge/two-exchanges";

// Hợp đồng chung của mọi chiến lược (STRATEGIES.md "Quy ước chung"): hàm thuần
// `step(config, state, event, ctx) → { actions, state }`. Không I/O; tiền và giá là chuỗi thập phân.

export type Side = "buy" | "sell";
export type EngineKind = "spot" | "perps";

/** Quy tắc market đọc từ market info SoDEX (không hard-code). */
export interface MarketRules {
  tickSize: string;
  stepSize: string;
  minQuantity: string;
  minNotional: string;
  /** Phí maker / taker SoDEX của market (tỷ lệ thô) từ `/symbols`; không có thì dùng mức cơ bản (DEC-112). */
  makerFee?: string;
  takerFee?: string;
  /** Perps: đòn bẩy tối đa của market (`/perps/markets/symbols`). */
  maxLeverage?: number;
  /**
   * Trạng thái symbol SoDEX (`TRADING` / `HALT`) lần đọc gần nhất. Engine chỉ làm mới cho bot Stock Index đang "Sell and
   * stop" (DEC-416); thiếu = không biết, chiến lược coi như không HALT.
   */
  status?: "TRADING" | "HALT";
  /** Perps: bậc ký quỹ duy trì theo notional (DEC-172), để ước tính khoảng thanh lý isolated (#458). */
  marginTiers?: readonly {
    maxNotionalValue: string;
    maintenanceMarginRate: string;
    maxLeverage: number;
    maintenanceDeduction: string;
  }[];
}

export interface OrderIntent {
  clOrdID: string;
  market: string;
  engine: EngineKind;
  side: Side;
  type: "limit" | "market";
  /** Bắt buộc với limit. */
  price?: string;
  quantity: string;
  timeInForce: "GTC" | "IOC" | "GTX";
  reduceOnly: boolean;
  /** Nhãn để chiến lược nhận ra lệnh khi khớp (ví dụ "grid:3:buy"). */
  tag: string;
  /**
   * Stop loss gốc của SoDEX trên vị thế (DEC-118, chỉ Perps): `type` market + IOC + reduce-only, kích hoạt theo
   * mark price ở `price`, đóng toàn bộ vị thế lúc kích hoạt (gửi không kèm quantity; `quantity` chỉ để ghi sổ).
   * `kind: "tp"` (#715): take profit gốc của sàn trên vị thế (Ondo Set Stop Order `takeProfit`), cùng cách gửi; thiếu =
   * stop loss.
   */
  stop?: { price: string; kind?: "sl" | "tp" };
}

export type StrategyEvent =
  | { type: "tick"; at: number; market: string; price: string }
  | {
      type: "fill";
      at: number;
      clOrdID: string;
      price: string;
      quantity: string;
      fee: string;
      /**
       * Chiều của lệnh (engine lấy từ dòng `orders` của chính bot). Chiến lược đã thôi theo dõi lệnh vẫn ghi được fill
       * đến muộn (Volume Farm nhận vào vị thế, DEC-317); thiếu ở sim / backtest.
       */
      side?: "buy" | "sell";
      /** Lệnh chỉ giảm vị thế (stop, lệnh thoát, lệnh đóng của engine): fill không bao giờ mở / tăng vị thế. */
      reduceOnly?: boolean;
      /** Khối lượng đặt của lệnh (để biết lệnh đã khớp đủ, tức đã kết thúc). */
      size?: string;
      /** Nhãn của lệnh (`close` = lệnh đóng engine tự dựng khi Stop). */
      tag?: string;
    }
  | { type: "orderAck"; at: number; clOrdID: string }
  | {
      type: "orderReject";
      at: number;
      clOrdID: string;
      code: string;
      /** SoDEX từ chối vì thiếu margin (`isInsufficientMarginReject` của engine); thiếu = không phải / không rõ. */
      insufficientMargin?: boolean;
      /**
       * #497: SoDEX từ chối lệnh reduce-only vì không có vị thế ("position not found", `isPositionNotFoundReject` của
       * engine): sổ cái của bot có thể sai. Thiếu = không phải / không rõ.
       */
      positionNotFound?: boolean;
      /** Câu lỗi SoDEX trả kèm mã (nếu có), để Decisions ghi lý do bằng lời. */
      message?: string;
      /**
       * DEC-416: true khi chính SoDEX từ chối lệnh (phản hồi gửi lệnh, user stream, đối soát). Lệnh DeskLabs tự chặn trước
       * khi gửi (`SELF_TRADE_BLOCKED`, `RISK_PER_TRADE`, chưa rời DeskLabs…) không có field này.
       */
      sodex?: boolean;
      /**
       * DEC-423: lần sửa giá (`amend`, chỉ Ondo) của lệnh này không thành (sàn từ chối, sai version, không rõ kết quả, chưa
       * gửi được). Lệnh vẫn có thể còn nằm sổ ở giá cũ: chiến lược KHÔNG coi là đã xong, mà huỷ rồi đặt lại như thường.
       */
      amendFailed?: boolean;
    }
  /**
   * Nhịp đồng hồ. Volume Farm nhận kèm dữ liệu thị trường (engine đọc `candles_1m` và orderbook REST, tối đa
   * mỗi 3 s): các chiến lược khác bỏ qua `market`.
   */
  | {
      type: "timer";
      at: number;
      market?: MarketSnapshot;
      /** Đỉnh sổ lệnh của mọi market chiến lược dùng (Rebalancing đặt IOC theo ask / bid); null khi đọc lỗi. */
      books?: Readonly<Record<string, BookTop | null>>;
      /**
       * DEC-416: phía mua của market mà `books` trả null vì chỉ phía bán rỗng (có bid, không có ask). Engine chỉ đọc cho bot
       * Stock Index đang "Sell and stop"; lệnh bán chỉ cần phía mua.
       */
      bids?: Readonly<Record<string, BidTop>>;
      /**
       * DEC-423: nguồn giá ngoài của market Ondo đang mở hay đóng (`md:feed:ondo:<SYM>`, từ `isClosed`; thiếu khoá = `unknown`).
       * Engine chỉ gửi cho bot Ondo; Market Making rút báo giá khi đóng / không rõ và 5 phút sau khi mở lại.
       */
      feed?: "open" | "closed" | "unknown";
    }
  | { type: "fundingPaid"; at: number; market: string; amount: string }
  /** Funding của market (engine lấy từ market_stats / marketdata). */
  | { type: "fundingRate"; at: number; market: string; current: string; avg7d: string | null }
  /** Margin ratio của account Perps (tỷ lệ thô). */
  | { type: "marginRatio"; at: number; ratio: string }
  /** Lệnh đã xong trên SoDEX (huỷ thành công hoặc hết hạn): không còn khớp thêm được. */
  | { type: "orderDone"; at: number; clOrdID: string }
  /**
   * Người dùng Resume sau khi bot bị pause (engine gửi khi xác nhận running, DEC-240). Chiến lược tự pause
   * (`halted`) thì chạy tiếp với sổ cái và vị thế giữ nguyên, dựng lại lệnh từ vị thế thật. Lúc pause engine không gửi
   * giá, nên `prices` mang giá mới nhất engine biết của từng market của bot (thiếu market nào là chưa có giá).
   */
  | { type: "resumed"; at: number; prices: Record<string, string> }
  /**
   * Vị thế thật trên SoDEX (Volume Maker đối soát với ledger, DEC-100). `size` có dấu: âm là short. #497: `readAt` = lúc
   * engine bắt đầu đọc account state cho số này; `historyAt` = lúc bắt đầu lần đọc lịch sử khớp (lưới an toàn fill của
   * Market Making) gần nhất đã xong cho account + market, null khi chưa có. Thiếu (state / event cũ) thì chiến lược không
   * lấy vị thế SoDEX làm chuẩn.
   */
  | {
      type: "positionSync";
      at: number;
      market: string;
      size: string;
      entryPrice: string;
      readAt?: number;
      historyAt?: number | null;
    }
  /**
   * Giá Binance quy đổi về SoDEX (Market Making, Smart quoting): giá giữa Binance futures của cùng coin chia cho chênh
   * lệch nền (trung vị 60 s), dùng làm giá hợp lý. `binanceAt`: giờ Binance của lần cập nhật.
   */
  | { type: "fair"; at: number; market: string; fair: string; binanceAt: number }
  /**
   * Giá mua / bán tốt nhất SoDEX theo thời gian thực (WS `bookTicker`, DEC-248). Market Making chỉ nhận khi giá đổi;
   * Volume Farm nhận thêm tin gửi lại khi giá không đổi (tối đa mỗi giây, DEC-298).
   */
  | { type: "book"; at: number; market: string; bid: string; ask: string }
  /**
   * Fill của ví leader (Copy Trade, DEC-161). `at` = lúc engine nhận, `leaderAt` = lúc leader khớp; `quantity` luôn
   * dương. `positionAfter` có dấu (âm là short): vị thế của leader trên market sau fill này, tính theo market SoDEX.
   */
  | {
      type: "leaderFill";
      at: number;
      leaderAt: number;
      market: string;
      side: Side;
      price: string;
      quantity: string;
      positionAfter: string;
      /**
       * Hạn mức notional (USD) bot được dùng để mở / tăng theo tín hiệu này, do marketdata phân bổ cho mọi bot copy
       * cùng leader × market (DEC-163 mục 9: ≤ 50% độ sâu sổ SoDEX). Không có = không giới hạn thêm.
       */
      allowance?: string;
      /** Vì sao hạn mức nhỏ hơn yêu cầu: thiếu thanh khoản, hoặc trader không còn đạt minHoldFilter (mục 5). */
      allowanceReason?: "liquidity" | "min_hold";
    }
  /** Vị thế của leader đọc lại định kỳ qua REST, để bù fill bị lỡ khi stream rớt. `size` có dấu. */
  | { type: "leaderPosition"; at: number; market: string; size: string }
  /**
   * Tín hiệu tin tức dùng chung (bot `news_signal`, #419): một dòng `news_signals`. Mỗi bot lọc riêng. `book`: giá tốt
   * nhất SoDEX của market lúc engine giao tín hiệu (null / thiếu = không có giá mới). `accountMarketBusy`: account × market
   * đã có lệnh `news_signal` đang mở của bot khác (engine đọc `news_signal_trades`).
   */
  | {
      type: "newsSignal";
      at: number;
      signal: NewsSignalInput;
      book?: { bid: string; ask: string } | null;
      accountMarketBusy?: boolean;
    }
  /** Lệnh của người dùng trên một lệnh `news_signal` (Edit TP/SL, Close now; bảng `news_signal_commands`). */
  | { type: "newsCommand"; at: number; command: NewsCommandInput }
  /**
   * Người dùng Stop bot `news_signal` (DEC-115): `close = false` là "Keep open trades" (TP/SL ở lại SoDEX, thôi áp max
   * hold), `true` là "Close all now".
   */
  | { type: "newsStop"; at: number; close: boolean }
  /**
   * Người dùng chọn "Sell and stop" cho bot Stock Index (S6, DEC-409): chiến lược bán dần mọi mã đang giữ, bot ở
   * `stopping` tới khi state báo xong. Chiến lược khác không nhận sự kiện này.
   */
  | { type: "sellStop"; at: number }
  /**
   * Bot đã pause nhưng runner vẫn chạy để quản lý lệnh đang mở (bot `news_signal`, `MANAGED_WHILE_PAUSED`): không mở lệnh
   * mới. Chiến lược khác không nhận sự kiện này.
   */
  | { type: "paused"; at: number };

/** Một tín hiệu tin tức (cột của `news_signals`), thời gian là ms, tiền / giá là chuỗi thập phân. */
export interface NewsSignalInput {
  id: string;
  storyKey: string;
  market: string;
  kind: "crypto" | "stock";
  catalyst: string;
  side: "long" | "short";
  level: "high" | "medium" | "low";
  firstPublishedAt: number;
  collectedAt: number;
  decidedAt: number;
  expiresAt: number;
  /** Báo giá lúc quyết định; null = không có. */
  quote: { bid: string; ask: string; mid: string; at: number } | null;
  /** Biến động thường gặp (%) theo số giờ giữ; null = thiếu nến. */
  typicalByHoldHours: Readonly<Record<string, string | null>>;
  /**
   * #530 (DEC-392): khoá của sự kiện tin nêu nhiều coin; null / thiếu = tín hiệu một coin.
   */
  eventKey?: string | null;
  /** #530: số coin của sự kiện; bot chia `sizeUsdc` cho số này. Thiếu / không hợp lệ = 1 (như trước). */
  eventCoins?: number;
}

/** Lệnh Edit TP/SL / Close now. `signalId` xác định lệnh (mỗi bot một lệnh mỗi tín hiệu). */
export interface NewsCommandInput {
  id: string;
  signalId: string;
  kind: "edit_tpsl" | "close";
  /** Tăng theo lệnh (`news_signal_commands.seq`); là tag `close:<seq>` của lệnh đóng. */
  seq: number;
  /** Chỉ `edit_tpsl`: giá mới, null = giữ nguyên. */
  tp: string | null;
  sl: string | null;
}

/** Nến 1 phút đã đóng (cũ → mới), số thập phân dạng chuỗi như mọi giá khác. */
export interface MinuteCandle {
  /** Thời điểm mở nến (ms). */
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
}

/** Đỉnh sổ lệnh: giá tốt nhất và tổng notional của N mức mỗi phía. */
export interface BookTop {
  bid: string;
  ask: string;
  bidNotional: string;
  askNotional: string;
  /**
   * Lúc sàn / marketdata có sổ này (ms): Ondo lấy `at` của `md:depth`, SoDEX lấy lúc đọc REST. Hedge `two_exchanges` dùng
   * cho cổng giá mới (không bao giờ đóng dấu bằng giờ timer, review #738 B1). Thiếu = không biết.
   */
  at?: number;
}

/** Phía mua của sổ lệnh (giá mua tốt nhất + notional 10 mức), đủ cho lệnh bán (DEC-416). */
export type BidTop = Pick<BookTop, "bid" | "bidNotional">;

export interface MarketSnapshot {
  market: string;
  candles: readonly MinuteCandle[];
  book: BookTop | null;
  /** Lúc engine đọc `book` qua REST (bản đọc dùng chung giữa các bot nên có thể cũ hơn `timer.at`). */
  bookAt?: number;
}

export type StrategyAction =
  /**
   * `context`: bối cảnh lúc đặt (Market Making, #233), engine ghi vào `orders.context`; không bao giờ gửi SoDEX, chỉ có
   * khi `StepContext.decisionPayload`.
   */
  | { type: "place"; order: OrderIntent; context?: MmOrderContext }
  | { type: "cancel"; clOrdID: string }
  /** Dời giá kích hoạt của stop loss gốc trên SoDEX (DEC-118); SoDEX từ chối thì engine báo `orderReject` cho lệnh đó. */
  | { type: "modifyStop"; clOrdID: string; stopPrice: string }
  /**
   * DEC-423: sửa giá một lệnh limit post-only đang nằm sổ, giữ nguyên clOrdID và khối lượng (chỉ khi
   * `StepContext.venueOpts.amendMaxBp` có, tức Ondo). Không thành thì engine báo `orderReject` kèm `amendFailed`.
   */
  | { type: "amend"; clOrdID: string; price: string }
  | { type: "pause"; reason: ReasonCode }
  /**
   * Kết quả một tín hiệu trên bot này (bot `news_signal`): engine ghi `news_signal_deliveries`. `reason` là `SignalReason`
   * khi `dropped`.
   */
  | {
      type: "signalOutcome";
      signalId: string;
      outcome: "accepted" | "dropped";
      reason?: string;
      detail?: Record<string, string | number | boolean>;
    }
  /** Kết quả một lệnh Edit TP/SL / Close now (bot `news_signal`): engine ghi `news_signal_commands.status`. */
  | { type: "commandResult"; commandId: string; status: "applied" | "rejected"; code?: string }
  | { type: "stop"; reason: ReasonCode; close: boolean }
  | { type: "flag"; needsAttention: boolean }
  /** Một dòng "Decisions & actions" (bot_events). */
  | {
      type: "log";
      decision: string;
      why: string;
      payload?: DecisionPayload;
      /**
       * Báo team (DEC-313) cùng transaction ghi dòng Decisions này (bot tiền thật). Engine dùng `why` làm chi tiết. Không
       * dựa vào câu chữ Decisions để nhận ra sự cố.
       */
      teamAlert?: StrategyTeamAlert;
    };

/** Sự cố tiền thật chiến lược tự phát hiện, báo team qua đường DEC-313 (DEC-317). */
export type StrategyTeamAlert = "late_fill_adopted" | "closing_fill_beyond" | "cancel_unconfirmed";

/**
 * Dữ liệu có cấu trúc kèm một quyết định, engine ghi vào `bot_events.payload` (cạnh `orders` của BD-02). Chỉ chiến
 * lược nhận `StepContext.decisionPayload` mới gắn; không ảnh hưởng lệnh hay state.
 */
export interface DecisionPayload {
  /** Snapshot tín hiệu của lượt vào Volume Farm (#221). */
  signal?: VbSignalSnapshot;
  /** Snapshot báo giá của Market Making (#230). */
  quote?: MmQuoteSnapshot;
}

export interface StepContext {
  botId: string;
  version: number;
  rules: Record<string, MarketRules>;
  /**
   * Phí một chiều trung bình (tỷ lệ thô, ví dụ "0.00017") = nửa phí khứ hồi maker của bot: SoDEX maker của market +
   * builder fee của chiến lược (Spot chỉ chiều bán; account builder bằng 0). Xem `oneWayFeeFraction` (DEC-112).
   */
  feeRate: string;
  /**
   * Như `feeRate` nhưng cho lệnh taker: SoDEX taker của market + builder fee (DEC-117). Thiếu thì chiến lược dùng
   * `feeRate`, tức tính như lệnh maker.
   */
  takerFeeRate?: string;
  /**
   * Số của version mới đang chờ áp cho bot này (engine hoãn vì `applyVersion` trả null, DEC-304).
   * Chiến lược không mở lượt mới để bot về trạng thái áp được; thiếu là không có version chờ.
   */
  versionPending?: number;
  /**
   * Engine ghi quyết định vào `bot_events` nên cần dữ liệu kèm (`log.payload`, ví dụ snapshot tín hiệu Volume Farm,
   * #221). Backtest / dry run / What-if không ghi event nên bỏ qua, khỏi tốn công dựng. Không bao giờ đổi lệnh hay state.
   */
  decisionPayload?: boolean;
  /**
   * CHỈ cho công cụ nghiên cứu (#282, `apps/backtest/src/vb-counter-trend`): đổi bộ chặn ngược xu hướng của Volume Farm
   * trong mô phỏng. Engine, API, dry run, Review this run và What-if KHÔNG BAO GIỜ đặt field này; nó không nằm trong
   * config hay schema zod của người dùng, nên không thể đi từ DB / API vào bot thật. Thiếu = hành vi hiện tại.
   */
  vbResearch?: VbResearchOptions;
  /**
   * Khả năng riêng của sàn (DEC-423). Thiếu = SoDEX, hành vi như cũ. Engine chỉ đặt cho bot Ondo tiền thật; backtest, dry
   * run, paper không bao giờ đặt.
   * - `amendMaxBp`: Market Making được sửa giá lệnh đang nằm sổ (`amend`) khi giá mới cách giá cũ không quá ngần này bp
   *   của giá giữa; xa hơn thì huỷ rồi đặt lại.
   * - `feedGate`: rút báo giá khi nguồn giá ngoài đóng / không rõ và ngay sau khi mở lại (`ONDO_FEED_WINDOW`).
   * - `postOnlyReduceOnly`: `false` = sàn không nhận lệnh post-only kèm reduce-only (Ondo trả `reduce_only_invalid_tif`).
   *   Market Making gửi lệnh đóng chỉ post-only ngay từ đầu, khối lượng vẫn chặn theo vị thế (như sau
   *   `VM_CLOSE_REJECTS_FALLBACK`). Lệnh market / IOC reduce-only không đổi.
   * - `venueName`: tên sàn trong câu Decisions ("Ondo Perps"). Thiếu = "SoDEX".
   */
  venueOpts?: {
    amendMaxBp?: number;
    feedGate?: boolean;
    postOnlyReduceOnly?: boolean;
    venueName?: string;
    /**
     * `false` = sàn không nhận reduce-only trên lệnh limit nằm sổ (Ondo, DEC-443): OndoGateway gửi lệnh đó không reduce-only.
     * Hedge sửa ngay vị thế ngược chiều do lệnh ra khớp muộn. Thiếu = có (SoDEX).
     */
    restingReduceOnly?: boolean;
    /**
     * Sàn có take profit gốc trên vị thế (Ondo, #715): Hedge đặt TP bằng `stop: { kind: "tp" }` (đóng cả vị thế lúc kích
     * hoạt, dời giá bằng `modifyStop`) thay cho lệnh limit reduce-only.
     */
    nativeTakeProfit?: boolean;
    /**
     * Bot nhiều sàn (Hedge `two_exchanges`, DEC-439): khả năng riêng theo MARKET của từng leg, đè lên các field ở trên cho
     * lệnh / câu chữ của market đó (ví dụ `{ "ETH-USD.P": { venueName: "Ondo Perps", nativeTakeProfit: true } }`).
     */
    legs?: Record<
      string,
      { venueName?: string; nativeTakeProfit?: boolean; restingReduceOnly?: boolean }
    >;
  };
  /**
   * Chỉ bot Hedge `two_exchanges` tiền thật (H6c, #728): sức khoẻ từng sàn engine theo dõi, và lúc bắt đầu theo dõi (Start
   * / Resume / nạp lại runner). Thiếu = không kiểm sàn chết (backtest, dry run, bot một sàn).
   */
  venueHealth?: {
    health: Readonly<Record<HedgeVenueLeg, HedgeVenueHealth>>;
    watchSince: number;
  };
}

/**
 * Biến thể bộ chặn ngược xu hướng của Volume Farm (#282), chỉ dùng trong mô phỏng:
 * - `pre_and_post` (mặc định, như bot thật): chặn trong `farmSignal` trên hướng tín hiệu (trước khi đảo), và khi bật
 *   Reverse thì kiểm lại trên hướng sau khi đảo (DEC-158);
 * - `final_only`: chỉ chặn một lần, trên hướng bot thực sự vào (sau cân long / short và Reverse), cùng công thức ngưỡng
 *   0.70 của `farmSignal`;
 * - `final_unless_balanced` (B′): như `final_only` nhưng miễn chặn cho lượt bị buộc hướng vì cân long / short (DEC-80),
 *   giống A khi Reverse tắt (tránh bot đứng chờ khi hướng buộc ngược trend);
 * - `off`: không chặn;
 * - `fade`: không chặn theo regime; chỉ vào khi hướng cuối cùng NGƯỢC cú chạy gần nhất (công thức `chg3mBps` của snapshot:
 *   giá so với close của nến đã đóng ≤ lúc quyết định − 3 phút, tức 3–4 phút; trong backtest timer nằm 1 ms trước giờ đóng
 *   nến nên luôn là 4 nến). Giá lên thì chỉ short, giá xuống thì chỉ long; không đo được hoặc bằng 0 thì bỏ lượt.
 */
export type VbCounterTrendMode =
  "pre_and_post" | "final_only" | "final_unless_balanced" | "off" | "fade";

export interface VbResearchOptions {
  counterTrendMode?: VbCounterTrendMode;
  /**
   * Baseline "vào ngẫu nhiên": hướng = tung đồng xu tất định theo (botId, cycle), bỏ qua tín hiệu, cân long / short,
   * Reverse và mọi bộ chặn xu hướng; các bước khác (cooldown, spread, giá đặt, giữ, thoát) giữ nguyên.
   */
  randomDirection?: boolean;
  /**
   * Baseline ngẫu nhiên RIÊNG của biến thể: biến thể quyết định vào hay không (tín hiệu, cân long / short, Reverse, cổng
   * của biến thể) như thường; nếu vào thì thay hướng bằng tung đồng xu. Giữ thời điểm vào của biến thể, chỉ đổi hướng.
   */
  randomAfterGates?: boolean;
  /** Muối của đồng xu (nhiều seed cho baseline ngẫu nhiên); thiếu = "". */
  randomSalt?: string;
  /**
   * Biến thể chọn LONG/SHORT (#655, tầng 1 nghiên cứu tín hiệu #650), chạy trong engine trên hướng cuối cùng của lượt
   * không phải lượt cân (DEC-323 được miễn); lượt bị bỏ thì bot chờ lượt sau, MTF-D lật thì vào hướng mới. Thiếu = như
   * bot thật. Xem `volume-farm/research.ts`.
   */
  signalVariant?: VbSignalVariant;
  /** Cách đo đà 15 phút cho biến thể; thiếu = `r16`. */
  momentum?: VbMomentumMeasure;
}

/**
 * Biến thể chọn hướng (#655). Range = 60 nến 1 phút đã đóng, `x` = pos với short, 1 − pos với long; đà 15 phút có vùng
 * trung tính 0.25 × ATR14 × √15:
 * - `M1`: ngược đà và 0.45 ≤ x ≤ 0.75 → bỏ lượt;
 * - `M2`: ngược đà và x < 0.75 → bỏ lượt;
 * - `DZ`: |score − 0.5| < 0.05 → bỏ lượt; `DZ_M1`: DZ rồi M1;
 * - `MTF_D`: cùng đà thì vào khi x ≥ 0.25; ngược đà thì lật nếu hướng mới có x ≥ 0.25 và không bị bộ chặn ngược xu
 *   hướng cấm; đà trung tính thì dùng luật M1;
 * - `MR`: chỉ vào khi x ≥ 0.75, có nến xác nhận, range 3–12 × ATR14 và không có breakout có volume trong 15 phút.
 */
export type VbSignalVariant = "M1" | "M2" | "DZ" | "DZ_M1" | "MTF_D" | "MR";

/**
 * Đà 15 phút (C[i] là nến đang chạy lúc quyết định): `r16` = giá − close C[i−16] (nến đã đóng cách ≥ 15 phút), `r15` =
 * giá − close C[i−15], `t15` = giá − trung bình close của C[i−17..i−13].
 */
export type VbMomentumMeasure = "r16" | "r15" | "t15";

export interface StepResult<S> {
  actions: StrategyAction[];
  state: S;
}

export type StepFn<C, S> = (
  config: C,
  state: S,
  event: StrategyEvent,
  ctx: StepContext,
) => StepResult<S>;

export interface StrategyModule<C, S> {
  initialState: (config: C) => S;
  step: StepFn<C, S>;
  /** Bot đang chờ điều kiện vào ("Waiting for price", DEC-91); null là không chờ. Hàm thuần, chỉ để hiển thị. */
  waiting?: (config: C, state: S) => WaitingInfo | null;
  /**
   * Áp version mới (`config` mới) cho bot đang chạy (DOMAIN 7.4, DEC-304). Trả state mới, hoặc null
   * = chưa áp được (còn vị thế, lệnh vào / thoát đang chạy): engine không huỷ lệnh nào, version cũ chạy tiếp và vòng
   * sau thử lại. Thiếu hàm thì engine áp ngay bằng `initialState(config)` như DEC-38.
   */
  applyVersion?: (config: C, state: S, ctx: StepContext) => S | null;
  /**
   * Start again (DEC-86) chạy tiếp thay vì bắt đầu lại (DEC-412, chỉ Rebalancing S6): gieo state của lần chạy mới từ state
   * cuối của lần trước. API ghi kết quả vào `bot_runtime` với version mới ngay lúc Start (DEC-415); engine chỉ tự gọi hàm
   * này cho bot `starting` còn row version cũ, và có hàm này thì không bao giờ dựng lại `initialState` khi đã có runtime
   * row. Engine gửi `resumed` kèm giá mới nhất ở sự kiện thị trường đầu tiên. Thiếu hàm thì lần chạy mới bắt đầu từ
   * `initialState(config)` như DEC-86.
   */
  continueRun?: (config: C, lastState: S) => S;
  /**
   * Chiến lược còn chờ SoDEX báo lệnh này kết thúc (lệnh version cũ đã huỷ lúc áp version mới, #223). Engine dùng để báo
   * lại `orderDone` / `orderReject` khi lần huỷ lại gặp dòng lệnh đã kết thúc, như Volume Farm (DEC-317).
   */
  awaitsEnd?: (state: S, clOrdID: string) => boolean;
  /**
   * Stop "Keep open trades" (bot `news_signal`, DEC-115): clOrdID của các lệnh engine KHÔNG được huỷ khi Stop (TP / SL
   * đang nằm trên SoDEX). Thiếu hàm thì Stop huỷ mọi lệnh như trước.
   */
  keepOnStop?: (state: S) => readonly string[];
}
