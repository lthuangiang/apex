import { newListings, notificationSettings, outbox, users, type Db } from "@drift/db";
import {
  AppError,
  DEPTH_LEVELS,
  ErrorCode,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_DEFAULTS,
  UserRole,
  newListingCompany,
  newListingDedupeKey,
  newListingKey,
  sideNotional,
  stockTokenOf,
  type NewListingData,
  type NewListingKind,
} from "@drift/shared";
import { SymbolStatus, type SodexRestClient, type WealthReadClient } from "@drift/sodex";
import { and, eq, inArray, isNull } from "drizzle-orm";

import { planListings, type ListingNotice, type LiveAsset } from "./plan";

// Job radar tài sản mới trên SoDEX (#618, DEC-411). Chạy ở scheduler (một leader), mỗi `NEW_LISTINGS_INTERVAL_MIN` phút.
// Đọc dữ liệu CÔNG KHAI (không token, không địa chỉ): `/spot/markets/symbols`, `/perps/markets/symbols` qua client REST
// nền (bucket IP chung, cache TTL dùng chung), `GET /wealth/funds` qua client Wealth của scheduler (trần Wealth chung, chỉ
// lấy khi còn > 50%). So với bảng `new_listings` (`plan.ts`); tài sản mới bắt đầu giao dịch → đọc sổ 10 mức (nếu được)
// rồi ghi một `jobs.notify` cho mỗi người nhận, CÙNG transaction với `notified_at` (chỉ dòng vừa nhận được mới ghi tin;
// `dedupeKey` chặn bản trùng ở jobs). Không log địa chỉ ví (job không có địa chỉ nào).

/** Nhóm thông báo của `new_listing`. */
const GROUP = "newListings" as const;
/** Số dòng outbox mỗi lệnh insert. */
const OUTBOX_CHUNK = 1000;

export interface NewListingsJobDeps {
  db: Db;
  now: () => Date;
  rest: Pick<SodexRestClient, "getSpotSymbols" | "getPerpsSymbols" | "getOrderbook">;
  wealth: Pick<WealthReadClient, "getFunds">;
  /** `NEW_LISTINGS_ENABLED`. Tắt thì job vẫn ghi bảng nhưng chỉ gửi tin cho role team (thử trước khi bật cho mọi người). */
  enabled: boolean;
  log?: { warn: (obj: Record<string, unknown>, msg: string) => void };
}

export interface NewListingsTickResult {
  /** Loại vừa đặt mốc (lượt đầu). */
  baselined: NewListingKind[];
  /** Loại không đọc được lượt này (`budget` = hết ngân sách của chính DeskLabs). */
  skipped: { kind: NewListingKind; reason: string }[];
  inserted: number;
  /** Tài sản vừa được báo (hoặc bỏ qua vì chặn tràn). */
  notices: number;
  /** Số dòng `jobs.notify` đã ghi (người nhận × tài sản). */
  queued: number;
  flood: boolean;
}

type Read<T> = { ok: true; value: T } | { ok: false; reason: string };

async function readRest<T>(p: Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    if (error instanceof AppError && error.code === ErrorCode.rateLimited)
      return { ok: false, reason: "budget" };
    return { ok: false, reason: error instanceof AppError ? error.code : "unknown" };
  }
}

/** Sổ 10 mức lúc phát hiện; chỉ khi cả hai phía có lệnh (một phía rỗng / đọc lỗi → null, tin bỏ dòng sổ lệnh). */
async function depthOf(
  rest: NewListingsJobDeps["rest"],
  asset: LiveAsset,
): Promise<NewListingData["depth"]> {
  if (asset.kind === "fund") return null;
  const book = await readRest(rest.getOrderbook(asset.kind, asset.symbol, DEPTH_LEVELS));
  if (!book.ok || book.value.bids.length === 0 || book.value.asks.length === 0) return null;
  return {
    bidsNotional: sideNotional(book.value.bids),
    asksNotional: sideNotional(book.value.asks),
  };
}

/**
 * Người nhận: mọi user chưa xoá (công tắc tắt: chỉ role team). Bỏ user đã tắt mọi kênh của nhóm (jobs cũng kiểm lại
 * từng kênh lúc nhận).
 */
async function recipients(db: Db, enabled: boolean): Promise<string[]> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(isNull(users.deletedAt), enabled ? undefined : eq(users.role, UserRole.team)));
  if (rows.length === 0) return [];
  const settings = await db
    .select({
      userId: notificationSettings.userId,
      channel: notificationSettings.channel,
      enabled: notificationSettings.enabled,
    })
    .from(notificationSettings)
    .where(eq(notificationSettings.type, GROUP));
  const byUser = new Map<string, Map<string, boolean>>();
  for (const s of settings) {
    const m = byUser.get(s.userId) ?? new Map<string, boolean>();
    m.set(s.channel, s.enabled);
    byUser.set(s.userId, m);
  }
  return rows
    .map((r) => r.id)
    .filter((id) => {
      const m = byUser.get(id);
      return NOTIFICATION_CHANNELS.some((c) => m?.get(c) ?? NOTIFICATION_DEFAULTS[GROUP][c]);
    });
}

function noticeData(n: ListingNotice, depth: NewListingData["depth"]): NewListingData {
  const a = n.asset;
  return {
    kind: a.kind,
    symbol: a.symbol,
    name: a.kind === "fund" ? a.name : newListingCompany(a.kind, a.symbol),
    maxLeverage: a.maxLeverage,
    depth,
    listedAt: n.listedAt.toISOString(),
  };
}

/** Một lượt. Lỗi DB thì ném (main log); lỗi đọc SoDEX của một loại thì bỏ loại đó, lượt vẫn chạy. */
export async function runNewListingsTick(deps: NewListingsJobDeps): Promise<NewListingsTickResult> {
  const { db } = deps;
  const now = deps.now();
  const result: NewListingsTickResult = {
    baselined: [],
    skipped: [],
    inserted: 0,
    notices: 0,
    queued: 0,
    flood: false,
  };
  const [spot, perps, funds] = await Promise.all([
    readRest(deps.rest.getSpotSymbols()),
    readRest(deps.rest.getPerpsSymbols()),
    deps.wealth.getFunds(),
  ]);
  const known = await db
    .select({
      key: newListings.key,
      kind: newListings.kind,
      name: newListings.name,
      status: newListings.status,
      maxLeverage: newListings.maxLeverage,
      baseline: newListings.baseline,
      firstSeenTradingAt: newListings.firstSeenTradingAt,
      notifiedAt: newListings.notifiedAt,
      present: newListings.present,
    })
    .from(newListings);
  const knownKeys = new Set(known.map((k) => k.key));

  const live = new Map<NewListingKind, LiveAsset[]>();
  // Cặp spot là token quỹ (`spot.symbol` của `/wealth/funds`) đã có ở dòng quỹ: không báo hai lần.
  const fundSpots =
    funds.kind === "ok"
      ? new Set(funds.data.flatMap((f) => (f.spot?.symbol == null ? [] : [f.spot.symbol])))
      : null;
  if (funds.kind === "ok")
    live.set(
      "fund",
      funds.data.map((f) => ({
        kind: "fund",
        symbol: f.fundId,
        name: f.name,
        status: f.fundStatus,
        trading: true,
        maxLeverage: null,
      })),
    );
  else
    result.skipped.push({
      kind: "fund",
      reason: funds.reason === "budget" ? "budget" : `wealth_${funds.reason}`,
    });
  if (spot.ok) {
    const spotBaseline = !known.some((k) => k.kind === "spot");
    live.set(
      "spot",
      spot.value
        .filter((s) => {
          if (spotBaseline || knownKeys.has(newListingKey("spot", s.name))) return true;
          // Không đọc được danh sách quỹ: cặp mới không phải cổ phiếu đã biết có thể là token quỹ → để lượt sau.
          if (fundSpots === null) return stockTokenOf(s.name) !== null;
          return !fundSpots.has(s.name);
        })
        .map((s) => ({
          kind: "spot",
          symbol: s.name,
          name: null,
          status: s.status,
          trading: s.status === SymbolStatus.trading,
          maxLeverage: null,
        })),
    );
  } else result.skipped.push({ kind: "spot", reason: spot.reason });
  if (perps.ok)
    live.set(
      "perps",
      perps.value.map((p) => ({
        kind: "perps",
        symbol: p.name,
        name: null,
        status: p.status,
        trading: p.status === SymbolStatus.trading,
        maxLeverage: p.maxLeverage,
      })),
    );
  else result.skipped.push({ kind: "perps", reason: perps.reason });

  const plan = planListings({ known, live, now });
  result.baselined = plan.baselined;
  result.inserted = plan.inserts.length;
  result.flood = plan.flood;
  if (plan.flood)
    deps.log?.warn(
      { notices: plan.notices.length, kinds: [...new Set(plan.notices.map((n) => n.asset.kind))] },
      "new listings: too many new assets at once, recorded without notifications",
    );

  // Sổ lệnh đọc trước transaction (không giữ transaction trong lúc gọi SoDEX).
  const depths = plan.flood
    ? new Map<string, NewListingData["depth"]>()
    : new Map(
        await Promise.all(
          plan.notices.map(async (n) => [n.key, await depthOf(deps.rest, n.asset)] as const),
        ),
      );
  const to = plan.notices.length === 0 || plan.flood ? [] : await recipients(db, deps.enabled);

  await db.transaction(async (tx) => {
    if (plan.inserts.length > 0)
      await tx
        .insert(newListings)
        .values(plan.inserts.map((r) => ({ ...r, updatedAt: now })))
        .onConflictDoNothing();
    for (const u of plan.updates)
      await tx
        .update(newListings)
        .set({ ...u.set, updatedAt: now })
        .where(eq(newListings.key, u.key));
    if (plan.seen.length > 0)
      await tx
        .update(newListings)
        .set({ lastSeenAt: now })
        .where(inArray(newListings.key, plan.seen));
    if (plan.notices.length === 0) return;
    // Nhận tài sản chưa báo (chống gửi lại kể cả khi hai lượt chạy chồng).
    const claimed = await tx
      .update(newListings)
      .set({ notifiedAt: now, updatedAt: now })
      .where(
        and(
          inArray(
            newListings.key,
            plan.notices.map((n) => n.key),
          ),
          isNull(newListings.notifiedAt),
          eq(newListings.baseline, false),
        ),
      )
      .returning({ key: newListings.key });
    const claimedKeys = new Set(claimed.map((c) => c.key));
    const notices = plan.notices.filter((n) => claimedKeys.has(n.key));
    result.notices = notices.length;
    if (plan.flood || to.length === 0 || notices.length === 0) return;
    const rows = notices.flatMap((n) => {
      const data = noticeData(n, depths.get(n.key) ?? null);
      const dedupeKey = newListingDedupeKey(n.asset.kind, n.asset.symbol);
      return to.map((userId) => ({
        topic: "jobs.notify",
        payload: { userId, type: "new_listing", data, dedupeKey },
      }));
    });
    for (let i = 0; i < rows.length; i += OUTBOX_CHUNK)
      await tx.insert(outbox).values(rows.slice(i, i + OUTBOX_CHUNK));
    result.queued = rows.length;
  });
  return result;
}
