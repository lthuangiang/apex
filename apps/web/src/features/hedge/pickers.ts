import type { HedgeTwoMarket, OndoMarket } from "@drift/shared";

import { POPULAR_BASES, type PickItem } from "../bots/pickers";

// Item cho ô chọn market của Hedge Two exchanges (#744): cùng `Picker` với mọi strategy (ô tìm kiếm, nhóm Popular rồi A→Z).
// Mỗi item là một tài sản niêm yết trên cả SoDEX và Ondo Perps; giá trị là market SoDEX (leg A), market Ondo đi kèm.

export interface HedgeTwoItemLabels {
  popular: string;
  /** Nhóm A→Z. */
  all: string;
  /** Tên hiển thị của market SoDEX. */
  name: (sodexMarket: string) => string;
  /** Chữ phụ khi có giá cả hai sàn ("SoDEX 1,467.35 · Ondo 1,467.26"). */
  prices: (m: HedgeTwoMarket, sodex: string, ondo: string) => string;
  /** Chữ phụ khi thiếu giá một sàn ("on both exchanges"). */
  onBoth: string;
  /** Lý do khi market Ondo đã có bot team giữ; undefined = không bị giữ. */
  taken: (m: OndoMarket) => string | undefined;
}

const baseOf = (asset: string) => asset.split("-")[0] ?? asset;

/**
 * `ondo`: danh sách market Ondo (`/team/venues/ondo/markets`) để biết market đã có bot team giữ hay bị Ondo tắt; chưa có thì
 * không khoá item nào (api vẫn kiểm `ONDO_MARKET_TAKEN`). `currentOndo`: market Ondo đang chọn (bot đang sửa giữ chính nó)
 * không bị khoá.
 */
export function hedgeTwoItems(
  markets: readonly HedgeTwoMarket[],
  ondo: readonly OndoMarket[] | undefined,
  currentOndo: string,
  labels: HedgeTwoItemLabels,
): PickItem[] {
  const rank = (m: HedgeTwoMarket) =>
    POPULAR_BASES.indexOf(baseOf(m.asset) as (typeof POPULAR_BASES)[number]);
  const sorted = [...markets].sort((a, b) => a.asset.localeCompare(b.asset));
  const item = (m: HedgeTwoMarket, group: string): PickItem => {
    const o = ondo?.find((x) => x.market === m.ondo.market);
    const reason = o === undefined ? undefined : labels.taken(o);
    const locked =
      m.ondo.market !== currentOndo && o !== undefined && (o.disabled || reason !== undefined);
    const secondary =
      reason ??
      (m.sodexLast === null || m.ondoLast === null
        ? labels.onBoth
        : labels.prices(m, m.sodexLast.price, m.ondoLast.price));
    return {
      value: m.sodex.market,
      label: labels.name(m.sodex.market),
      secondary,
      group,
      keys: [baseOf(m.asset), m.sodex.market, m.ondo.market],
      ...(locked ? { disabled: true } : {}),
    };
  };
  return [
    ...sorted
      .filter((m) => rank(m) >= 0)
      .sort((a, b) => rank(a) - rank(b))
      .map((m) => item(m, labels.popular)),
    ...sorted.filter((m) => rank(m) < 0).map((m) => item(m, labels.all)),
  ];
}

export interface HedgeOneItemLabels {
  popular: string;
  all: string;
  name: (market: string) => string;
  /** Giá gần nhất đã định dạng; undefined = không có giá (không hiện chữ phụ). */
  price: (market: string) => string | undefined;
  /** Lý do khoá (market đã có bot team giữ, Ondo tắt); undefined = chọn được. */
  lock: (market: string) => { reason: string | undefined } | undefined;
}

/**
 * Item cho ô Market A / B của Hedge One exchange (#744): danh sách market Hedge của sàn đang chọn (`/team/hedge/pairs`),
 * nhóm Popular rồi A→Z, chữ phụ là giá. Market đang chọn không bao giờ bị khoá (bot đang sửa giữ chính nó).
 */
export function hedgeOneItems(
  markets: readonly string[],
  current: string,
  labels: HedgeOneItemLabels,
): PickItem[] {
  const base = (m: string) => m.split(/[-_]/)[0]?.replace(/^v(?=[A-Z])/, "") ?? m;
  const rank = (m: string) => POPULAR_BASES.indexOf(base(m) as (typeof POPULAR_BASES)[number]);
  const sorted = [...markets].sort((a, b) => labels.name(a).localeCompare(labels.name(b)));
  const item = (m: string, group: string): PickItem => {
    const lock = m === current ? undefined : labels.lock(m);
    return {
      value: m,
      label: labels.name(m),
      secondary: lock?.reason ?? labels.price(m),
      group,
      keys: [base(m), m],
      ...(lock === undefined ? {} : { disabled: true }),
    };
  };
  return [
    ...sorted
      .filter((m) => rank(m) >= 0)
      .sort((a, b) => rank(a) - rank(b))
      .map((m) => item(m, labels.popular)),
    ...sorted.filter((m) => rank(m) < 0).map((m) => item(m, labels.all)),
  ];
}
