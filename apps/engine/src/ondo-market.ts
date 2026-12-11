import {
  dec,
  MarketDataKind,
  marketDataKey,
  mdBookValueSchema,
  mdCandlesValueSchema,
  mdDepthValueSchema,
  mdFeedStateSchema,
  mdInstrumentValueSchema,
  mdPriceValueSchema,
  Venue,
  type MdDepthValue,
} from "@drift/shared";
import { ondoMarketRules, type BookTop } from "@drift/strategies";
import type { z } from "zod";

import type { OndoMarketReader } from "./engine";

// Dữ liệu thị trường Ondo cho engine (DEC-423), đọc từ khoá Redis marketdata ghi (`md:<kind>:ondo:<SYM>`, #676). Chỉ đọc;
// dữ liệu sai dạng / thiếu thì trả null (không bịa số). Khoá có TTL nên dữ liệu chết lâu tự biến mất.

/** Phần Redis cần dùng. */
export interface KvReader {
  get(key: string): Promise<string | null>;
}

/** Số mức mỗi phía cộng vào notional, như `orderbook` SoDEX của engine (10 mức, DEC-80). */
const DEPTH_LEVELS = 10;

async function read<T>(kv: KvReader, key: string, schema: z.ZodType<T>): Promise<T | null> {
  const raw = await kv.get(key);
  if (raw === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function notional(levels: MdDepthValue["bids"]): string {
  return levels
    .slice(0, DEPTH_LEVELS)
    .reduce((n, [p, q]) => n.add(dec(p).mul(q)), dec("0"))
    .toString();
}

export function redisOndoMarket(kv: KvReader): OndoMarketReader {
  const key = (kind: MarketDataKind, market: string) => marketDataKey(kind, market, Venue.ondo);
  return {
    async rules(market) {
      const v = await read(kv, key(MarketDataKind.instr, market), mdInstrumentValueSchema);
      return v === null ? undefined : ondoMarketRules(v);
    },
    async last(market) {
      return read(kv, key(MarketDataKind.last, market), mdPriceValueSchema);
    },
    async book(market) {
      const v = await read(kv, key(MarketDataKind.book, market), mdBookValueSchema);
      return v === null || !dec(v.b).lt(v.a) ? null : { bid: v.b, ask: v.a, at: v.at };
    },
    async depthTop(market): Promise<BookTop | null> {
      const v = await read(kv, key(MarketDataKind.depth, market), mdDepthValueSchema);
      const bid = v?.bids[0];
      const ask = v?.asks[0];
      if (v === null || bid === undefined || ask === undefined) return null;
      return {
        bid: bid[0],
        ask: ask[0],
        bidNotional: notional(v.bids),
        askNotional: notional(v.asks),
        at: v.at,
      };
    },
    async candles(market) {
      const v = await read(kv, key(MarketDataKind.candles, market), mdCandlesValueSchema);
      return v === null ? [] : v.candles;
    },
    async feed(market) {
      const raw = await kv.get(key(MarketDataKind.feed, market));
      const parsed = mdFeedStateSchema.safeParse(raw);
      return parsed.success ? parsed.data : "unknown";
    },
  };
}
