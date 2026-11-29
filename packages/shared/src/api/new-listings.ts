import { z } from "zod";

import { dec } from "../money";
import { decimalStringSchema, isoDateTimeSchema } from "../schemas";
import { stockTokenOf, stockTokenOfPerps } from "../stock-tokens";

import { BOOK_STATUSES, marketDepthSchema } from "./us-market";

// Radar tài sản mới trên SoDEX (#618, DEC-406 mục 5, DEC-411). Scheduler so danh sách market spot / perps công khai và
// danh sách quỹ SoDEX Wealth (`GET /wealth/funds`) với danh sách đã biết (bảng `new_listings`); lượt đầu của mỗi loại
// chỉ đặt mốc. "Listed" = lúc DeskLabs LẦN ĐẦU thấy market giao dịch (`TRADING`); market liệt kê nhưng `HALT` chỉ ghi lúc
// thấy, chưa tính "Listed". Quỹ tính "Listed" lúc lần đầu thấy trong danh sách quỹ. Dữ liệu công khai, không token, không
// địa chỉ ví. Hàm thuần, không I/O.

export const NEW_LISTING_KINDS = ["spot", "perps", "fund"] as const;
export type NewListingKind = (typeof NEW_LISTING_KINDS)[number];

/** Bảng "New on SoDEX" hiện tài sản có "Listed" trong ngần này ngày. */
export const NEW_LISTING_WINDOW_DAYS = 30;
/** Số dòng tối đa của bảng (mới nhất trước). */
export const NEW_LISTING_MAX_ROWS = 20;
/**
 * Chặn tràn: một lượt thấy nhiều hơn ngần này tài sản mới bắt đầu giao dịch (SoDEX đổi cách đặt tên, mất dữ liệu…) thì
 * vẫn ghi vào bảng nhưng không gửi thông báo (log warn), để không bắn hàng chục tin cho mọi người dùng.
 */
export const NEW_LISTING_ALERT_MAX_PER_TICK = 10;

/** Chu kỳ job (`NEW_LISTINGS_INTERVAL_MIN`, phút). */
export const NEW_LISTINGS_INTERVAL_MIN_MIN = 5;
export const NEW_LISTINGS_INTERVAL_MIN_MAX = 60;
export const NEW_LISTINGS_INTERVAL_MIN_DEFAULT = 15;

/** Khoá của một tài sản trong bảng `new_listings` và trong `dedupeKey` của thông báo. */
export const newListingKey = (kind: NewListingKind, id: string): string => `${kind}:${id}`;
/** `dedupeKey` của thông báo `new_listing`: mỗi tài sản một lần cho mỗi user × kênh. */
export const newListingDedupeKey = (kind: NewListingKind, id: string): string =>
  `nl:${newListingKey(kind, id)}`;

/** Nút hành động: cổ phiếu token spot → thêm vào index; quỹ → đầu tư (SoDEX Wealth); market khác → tạo bot. */
export const NEW_LISTING_ACTIONS = ["add_to_index", "invest", "start_bot"] as const;
export type NewListingAction = (typeof NEW_LISTING_ACTIONS)[number];

/** Loại hiển thị ("What"): cổ phiếu token spot, cặp spot khác, perps, quỹ Wealth. */
export const NEW_LISTING_WHATS = ["spot_stock", "spot", "perps", "fund"] as const;
export type NewListingWhat = (typeof NEW_LISTING_WHATS)[number];

export function newListingWhat(kind: NewListingKind, symbol: string): NewListingWhat {
  if (kind === "fund") return "fund";
  if (kind === "perps") return "perps";
  return stockTokenOf(symbol) === null ? "spot" : "spot_stock";
}

export function newListingAction(kind: NewListingKind, symbol: string): NewListingAction {
  const what = newListingWhat(kind, symbol);
  return what === "fund" ? "invest" : what === "spot_stock" ? "add_to_index" : "start_bot";
}

/** Tên hiển thị: tên quỹ (SoDEX trả), tên công ty của cổ phiếu token / perps cổ phiếu; còn lại null. */
export function newListingCompany(kind: NewListingKind, symbol: string): string | null {
  if (kind === "spot") return stockTokenOf(symbol)?.name ?? null;
  if (kind === "perps") return stockTokenOfPerps(symbol)?.name ?? null;
  return null;
}

/** Trang SoDEX Wealth (link ngoài của nút "Invest", cùng URL với web `SODEX_WEALTH_URL`). */
export const SODEX_WEALTH_PUBLIC_URL = "https://sodex.com/wealth";

/**
 * Đường dẫn trong DeskLabs của nút hành động (spot / perps); quỹ dùng `SODEX_WEALTH_PUBLIC_URL`. "Start a bot" mở danh
 * mục chiến lược đã chọn sẵn market (như nút "Start a bot" của khối Anthropic).
 */
export function newListingActionPath(
  kind: NewListingKind,
  symbol: string,
): { action: NewListingAction; path: string | null } {
  const action = newListingAction(kind, symbol);
  if (action === "invest") return { action, path: null };
  if (action === "add_to_index") return { action, path: "/stock-index" };
  const engine = kind === "perps" ? "perps" : "spot";
  return {
    action,
    path: `/bots?${new URLSearchParams({ tab: "catalog", market: symbol, engine }).toString()}`,
  };
}

/** Neo của bảng "New on SoDEX" trong trang US Market (nút "Open US Market" của tin). */
export const NEW_LISTINGS_HREF = "/markets/us#new-on-sodex";

// ---------- `notifications.payload` của `new_listing` (scheduler ghi, web / jobs đọc) ----------

/** Độ sâu 10 mức mỗi phía lúc phát hiện (quote ≈ USD, chuỗi thập phân chưa làm tròn). */
export const newListingDepthSchema = z.object({
  bidsNotional: decimalStringSchema,
  asksNotional: decimalStringSchema,
});

export const newListingDataSchema = z.object({
  kind: z.enum(NEW_LISTING_KINDS),
  /** Tên market SoDEX (`vAVGO_vUSDC`, `ANT-USD`) hoặc `fundId`. */
  symbol: z.string().min(1).max(80),
  /** Tên quỹ (SoDEX) hoặc tên công ty (danh sách cổ phiếu); null khi không có. */
  name: z.string().max(120).nullable(),
  /** Đòn bẩy tối đa của perps; null với spot / quỹ. */
  maxLeverage: z.number().int().positive().nullable(),
  /** Sổ lệnh 10 mức lúc phát hiện; null với quỹ hoặc khi không đọc được (không ghi 0). */
  depth: newListingDepthSchema.nullable(),
  listedAt: isoDateTimeSchema,
});
export type NewListingData = z.infer<typeof newListingDataSchema>;

// ---------- `GET /api/v1/markets/new` ----------

export const newListingRowSchema = z.object({
  kind: z.enum(NEW_LISTING_KINDS),
  what: z.enum(NEW_LISTING_WHATS),
  symbol: z.string(),
  name: z.string().nullable(),
  maxLeverage: z.number().int().positive().nullable(),
  /** Lần đầu DeskLabs thấy market giao dịch (quỹ: lần đầu thấy trong danh sách quỹ). */
  listedAt: isoDateTimeSchema,
  action: z.enum(NEW_LISTING_ACTIONS),
  /** Trạng thái sổ hiện tại (spot / perps); null với quỹ hoặc khi không đọc được. */
  bookStatus: z.enum(BOOK_STATUSES).nullable(),
  depth: marketDepthSchema.nullable(),
});
export type NewListingRow = z.infer<typeof newListingRowSchema>;

export const newListingsResponseSchema = z.object({
  readAt: isoDateTimeSchema,
  windowDays: z.number().int().positive(),
  items: z.array(newListingRowSchema),
});
export type NewListingsResponse = z.infer<typeof newListingsResponseSchema>;

/**
 * Tiền USD của dòng sổ lệnh trong tin: 2 chữ số lẻ (cắt, không làm tròn lên), dấu phẩy hàng nghìn ("4,200.00"). Chuỗi
 * không phải số → null (bỏ dòng, không ghi 0).
 */
export function formatListingUsd(raw: string): string | null {
  if (!/^-?\d+(\.\d+)?$/.test(raw.trim())) return null;
  const fixed = dec(raw.trim()).toFixed(2, 1);
  const [int = "0", frac = "00"] = fixed.split(".");
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac}`;
}

/** "vAVGO_vUSDC" → "vAVGO" (tiêu đề tin); perps / quỹ giữ nguyên. */
export function newListingShortLabel(kind: NewListingKind, symbol: string): string {
  return kind === "spot" ? (symbol.split("_")[0] ?? symbol) : symbol;
}
