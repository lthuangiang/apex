import { newListings, type Db } from "@drift/db";
import {
  AppError,
  bookStatusOf,
  DEPTH_LEVELS,
  marketDepthOf,
  NEW_LISTING_MAX_ROWS,
  NEW_LISTING_WINDOW_DAYS,
  NEW_LISTING_KINDS,
  newListingAction,
  newListingCompany,
  newListingWhat,
  US_MARKET_CACHE_MS,
  type NewListingKind,
  type NewListingRow,
  type NewListingsResponse,
} from "@drift/shared";
import { SymbolStatus, TtlCache, type SodexRestClient } from "@drift/sodex";
import { and, desc, eq, gte, isNotNull } from "drizzle-orm";

// Bảng "New on SoDEX" (#618, DEC-411). Đọc bảng `new_listings` do scheduler ghi (không gọi Wealth), rồi với market spot /
// perps đọc trạng thái symbol (cache TTL dùng chung của client REST) và sổ 10 mức qua client REST chung (bucket IP chung).
// Cả response cache một chu kỳ, gộp lời gọi đồng thời (single-flight), nên số lần đọc SoDEX không theo số người xem.

export type NewListingsRest = Pick<
  SodexRestClient,
  "getOrderbook" | "getSpotSymbols" | "getPerpsSymbols"
>;

export interface NewListingsDeps {
  db: Db;
  now: () => Date;
  rest: NewListingsRest;
  log: { warn(obj: Record<string, unknown>, msg: string): void };
  cacheMs?: number;
}

const DAY_MS = 86_400_000;

type Settled<T> = { ok: true; value: T } | { ok: false };

export function createNewListingsService(deps: NewListingsDeps): {
  newListings(): Promise<NewListingsResponse>;
} {
  const cache = new TtlCache<NewListingsResponse>(deps.cacheMs ?? US_MARKET_CACHE_MS, () =>
    deps.now().getTime(),
  );

  async function read<T>(part: string, p: Promise<T>): Promise<Settled<T>> {
    try {
      return { ok: true, value: await p };
    } catch (error) {
      deps.log.warn(
        { part, code: error instanceof AppError ? error.code : "unknown" },
        "new listings: read failed",
      );
      return { ok: false };
    }
  }

  async function load(): Promise<NewListingsResponse> {
    const readAt = deps.now();
    const since = new Date(readAt.getTime() - NEW_LISTING_WINDOW_DAYS * DAY_MS);
    const rows = await deps.db
      .select({
        kind: newListings.kind,
        symbol: newListings.symbol,
        name: newListings.name,
        maxLeverage: newListings.maxLeverage,
        listedAt: newListings.firstSeenTradingAt,
      })
      .from(newListings)
      .where(
        and(
          eq(newListings.baseline, false),
          eq(newListings.present, true),
          isNotNull(newListings.firstSeenTradingAt),
          gte(newListings.firstSeenTradingAt, since),
        ),
      )
      .orderBy(desc(newListings.firstSeenTradingAt))
      .limit(NEW_LISTING_MAX_ROWS);
    const picked = rows.flatMap((r) =>
      r.listedAt !== null && (NEW_LISTING_KINDS as readonly string[]).includes(r.kind)
        ? [{ ...r, kind: r.kind as NewListingKind, listedAt: r.listedAt }]
        : [],
    );
    const wantSpot = picked.some((r) => r.kind === "spot");
    const wantPerps = picked.some((r) => r.kind === "perps");
    const [spot, perps] = await Promise.all([
      wantSpot ? read("symbols:spot", deps.rest.getSpotSymbols()) : null,
      wantPerps ? read("symbols:perps", deps.rest.getPerpsSymbols()) : null,
    ]);
    const statusOf = (kind: NewListingKind, symbol: string): string | null => {
      const list = kind === "spot" ? spot : kind === "perps" ? perps : null;
      if (list === null || !list.ok) return null;
      return list.value.find((s) => s.name === symbol)?.status ?? null;
    };
    const items = await Promise.all(
      picked.map(async (r): Promise<NewListingRow> => {
        const base = {
          kind: r.kind,
          what: newListingWhat(r.kind, r.symbol),
          symbol: r.symbol,
          name: r.kind === "fund" ? r.name : newListingCompany(r.kind, r.symbol),
          maxLeverage: r.maxLeverage,
          listedAt: r.listedAt.toISOString(),
          action: newListingAction(r.kind, r.symbol),
        };
        if (r.kind === "fund") return { ...base, bookStatus: null, depth: null };
        const status = statusOf(r.kind, r.symbol);
        // Không biết trạng thái symbol: không đọc sổ, "Not provided". HALT: không đọc sổ (tiết kiệm bucket IP chung).
        if (status === null) return { ...base, bookStatus: null, depth: null };
        if (status !== SymbolStatus.trading)
          return {
            ...base,
            bookStatus: bookStatusOf({ halted: true, bids: 0, asks: 0 }),
            depth: null,
          };
        const book = await read(
          `orderbook:${r.symbol}`,
          deps.rest.getOrderbook(r.kind, r.symbol, DEPTH_LEVELS),
        );
        if (!book.ok) return { ...base, bookStatus: null, depth: null };
        return {
          ...base,
          bookStatus: bookStatusOf({
            halted: false,
            bids: book.value.bids.length,
            asks: book.value.asks.length,
          }),
          depth: marketDepthOf(book.value),
        };
      }),
    );
    return { readAt: readAt.toISOString(), windowDays: NEW_LISTING_WINDOW_DAYS, items };
  }

  return { newListings: () => cache.get("new", load) };
}
