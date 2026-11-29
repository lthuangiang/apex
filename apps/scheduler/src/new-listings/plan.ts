import { NEW_LISTING_ALERT_MAX_PER_TICK, newListingKey, type NewListingKind } from "@drift/shared";

// Phần thuần của radar tài sản mới (#618, DEC-411): so danh sách SoDEX vừa đọc với các dòng `new_listings` đã có. Không
// I/O; job ở `job.ts` đọc SoDEX, gọi hàm này rồi ghi DB + outbox trong một transaction.
//
// Quy tắc:
// - Loại (spot / perps / fund) chưa có dòng nào: lượt đầu chỉ đặt mốc (mọi tài sản `baseline = true`, không báo). Danh
//   sách rỗng thì không đặt mốc (không coi "SoDEX trả rỗng" là "không có market").
// - Tài sản mới: ghi `first_seen_at`; đang giao dịch thì `first_seen_trading_at` = lúc này và báo. Market `HALT` chỉ ghi
//   lúc thấy; "Listed" (và tin) tính khi lần đầu thấy `TRADING`.
// - Dòng mốc không bao giờ báo (cổ phiếu token HALT ngoài giờ rồi TRADING lại không phải "mới").
// - Mỗi tài sản báo tối đa một lần (`notified_at`); market HALT rồi TRADING lại sau khi đã báo không báo lại.
// - Loại không đọc được ở lượt này thì không đụng tới dòng của loại đó.

export interface LiveAsset {
  kind: NewListingKind;
  /** Tên market SoDEX hoặc `fundId`. */
  symbol: string;
  /** Tên quỹ (SoDEX); null với market. */
  name: string | null;
  /** `TRADING` / `HALT`, hoặc `fundStatus`. */
  status: string | null;
  /** Market `TRADING`; quỹ luôn true (có trong danh sách quỹ là "listed"). */
  trading: boolean;
  maxLeverage: number | null;
}

export interface KnownListing {
  key: string;
  kind: string;
  name: string | null;
  status: string | null;
  maxLeverage: number | null;
  baseline: boolean;
  firstSeenTradingAt: Date | null;
  notifiedAt: Date | null;
  present: boolean;
}

export interface ListingInsert {
  key: string;
  kind: NewListingKind;
  symbol: string;
  name: string | null;
  status: string | null;
  maxLeverage: number | null;
  baseline: boolean;
  firstSeenAt: Date;
  firstSeenTradingAt: Date | null;
  lastSeenAt: Date;
  present: boolean;
}

export interface ListingUpdate {
  key: string;
  set: Partial<
    Pick<
      ListingInsert,
      "name" | "status" | "maxLeverage" | "firstSeenTradingAt" | "present" | "lastSeenAt"
    >
  >;
}

export interface ListingNotice {
  key: string;
  asset: LiveAsset;
  listedAt: Date;
}

export interface ListingPlan {
  inserts: ListingInsert[];
  updates: ListingUpdate[];
  /** Khoá còn trong danh sách SoDEX (cập nhật `last_seen_at` một lệnh mỗi loại). */
  seen: string[];
  notices: ListingNotice[];
  baselined: NewListingKind[];
  /** Quá `NEW_LISTING_ALERT_MAX_PER_TICK` tin trong lượt: ghi bảng, không gửi tin. */
  flood: boolean;
}

export function planListings(input: {
  known: readonly KnownListing[];
  /** Chỉ các loại đọc được ở lượt này. */
  live: ReadonlyMap<NewListingKind, readonly LiveAsset[]>;
  now: Date;
  maxPerTick?: number;
}): ListingPlan {
  const { now } = input;
  const plan: ListingPlan = {
    inserts: [],
    updates: [],
    seen: [],
    notices: [],
    baselined: [],
    flood: false,
  };
  for (const [kind, rawList] of input.live) {
    // Trùng symbol trong danh sách SoDEX (không nên có): giữ bản đầu.
    const list = [
      ...new Map(rawList.filter((a) => a.symbol !== "").map((a) => [a.symbol, a])).values(),
    ];
    const knownOfKind = input.known.filter((k) => k.kind === kind);
    if (knownOfKind.length === 0) {
      if (list.length === 0) continue;
      plan.baselined.push(kind);
      for (const a of list)
        plan.inserts.push({
          key: newListingKey(kind, a.symbol),
          kind,
          symbol: a.symbol,
          name: a.name,
          status: a.status,
          maxLeverage: a.maxLeverage,
          baseline: true,
          firstSeenAt: now,
          firstSeenTradingAt: null,
          lastSeenAt: now,
          present: true,
        });
      continue;
    }
    const byKey = new Map(knownOfKind.map((k) => [k.key, k]));
    const liveKeys = new Set<string>();
    for (const a of list) {
      const key = newListingKey(kind, a.symbol);
      liveKeys.add(key);
      const k = byKey.get(key);
      if (k === undefined) {
        plan.inserts.push({
          key,
          kind,
          symbol: a.symbol,
          name: a.name,
          status: a.status,
          maxLeverage: a.maxLeverage,
          baseline: false,
          firstSeenAt: now,
          firstSeenTradingAt: a.trading ? now : null,
          lastSeenAt: now,
          present: true,
        });
        if (a.trading) plan.notices.push({ key, asset: a, listedAt: now });
        continue;
      }
      plan.seen.push(key);
      const set: ListingUpdate["set"] = {};
      if (k.status !== a.status) set.status = a.status;
      if (k.name !== a.name) set.name = a.name;
      if (k.maxLeverage !== a.maxLeverage) set.maxLeverage = a.maxLeverage;
      if (!k.present) set.present = true;
      if (!k.baseline && k.firstSeenTradingAt === null && a.trading) {
        set.firstSeenTradingAt = now;
        if (k.notifiedAt === null) plan.notices.push({ key, asset: a, listedAt: now });
      }
      if (Object.keys(set).length > 0) plan.updates.push({ key, set });
    }
    for (const k of knownOfKind)
      if (k.present && !liveKeys.has(k.key))
        plan.updates.push({ key: k.key, set: { present: false } });
  }
  plan.flood = plan.notices.length > (input.maxPerTick ?? NEW_LISTING_ALERT_MAX_PER_TICK);
  return plan;
}
