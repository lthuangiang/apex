import {
  hedgeConfigSchema,
  newsSignalConfigSchema,
  poolMakerConfigSchema,
  Strategy,
} from "@drift/shared";
import type { z } from "zod";

import { adaptiveDcaSchema } from "./adaptive-dca/schema";
import { copyTradeSchema } from "./copy-trade/schema";
import { fundingArbSchema } from "./funding-arb/schema";
import { futuresDcaSchema } from "./futures-dca/schema";
import { futuresGridSchema } from "./futures-grid/schema";
import { rebalancingSchema } from "./rebalancing/schema";
import { recurringBuySchema } from "./recurring-buy/schema";
import { spotDcaSchema } from "./spot-dca/schema";
import { spotGridSchema } from "./spot-grid/schema";
import { twapSchema } from "./twap/schema";
import { volumeFarmSchema } from "./volume-farm/schema";
import { volumeMakerSchema } from "./volume-maker/schema";

// Schema config của mọi chiến lược chạy được, không kèm module logic. Registry (engine, backtest) và web
// (`@drift/strategies/client`) dùng chung, để web parse form mà không kéo logic bước của chiến lược nào vào bundle.

export const STRATEGY_SCHEMAS = {
  [Strategy.spotGrid]: spotGridSchema,
  [Strategy.futuresGrid]: futuresGridSchema,
  [Strategy.spotDca]: spotDcaSchema,
  [Strategy.futuresDca]: futuresDcaSchema,
  [Strategy.recurringBuy]: recurringBuySchema,
  [Strategy.rebalancing]: rebalancingSchema,
  [Strategy.fundingArb]: fundingArbSchema,
  [Strategy.twap]: twapSchema,
  [Strategy.volumeMaker]: volumeMakerSchema,
  [Strategy.volumeFarm]: volumeFarmSchema,
  [Strategy.adaptiveDca]: adaptiveDcaSchema,
  [Strategy.copyTrade]: copyTradeSchema,
  // Bot tín hiệu tin tức mainnet (#419): module ở `news-signal/`, dòng `STRATEGIES` engines perps. Không nằm trong
  // `BOT_STRATEGIES`, nên route tạo bot chung không tạo được.
  [Strategy.newsSignal]: newsSignalConfigSchema,
  // S14 Hedge (DEC-433, chỉ team): schema ở `@drift/shared` để API checks dùng chung. Không nằm trong `BOT_STRATEGIES`.
  [Strategy.hedge]: hedgeConfigSchema,
  // Pool Bot (DEC-446, chỉ team, Ondo Perps): schema ở `@drift/shared` như Hedge. Không nằm trong `BOT_STRATEGIES`.
  [Strategy.poolMaker]: poolMakerConfigSchema,
} as const satisfies Record<string, z.ZodType>;
