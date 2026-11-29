import {
  groupOf,
  NEW_LISTINGS_HREF,
  ReasonCode,
  REWARDS_TOAST_TYPES,
  rewardsBoxReceivedDataSchema,
  type NotificationGroup,
  type NotificationType,
} from "@drift/shared";

// Logic thuần cho panel chuông và toast (docs/NOTIFICATIONS.md mục 7, artboard NT-InApp).

export interface NotificationItem {
  id: string;
  type: NotificationType;
  data: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
}

/** Nhóm có toast và thuộc tab "Needs you" (mục 7): Bot problems và Risk. */
export const ALERT_GROUPS: readonly NotificationGroup[] = ["botErrors", "risk"];

/**
 * Bot kết thúc đúng kế hoạch, không phải sự cố (DEC-180). Backend vẫn xếp vào `botErrors`
 * nên email/Telegram không đổi; chỉ in-app bỏ chúng khỏi Needs you và toast.
 */
export const PLANNED_STOP_REASONS: readonly ReasonCode[] = [
  ReasonCode.budgetDone,
  ReasonCode.maxCycles,
  ReasonCode.takeProfit,
];

/**
 * Sự cố thật cần người dùng xem (DEC-180): thuộc Bot problems hoặc Risk, không phải bot
 * tiền ảo (`data.paper`, DEC-105), và không phải bot dừng đúng kế hoạch.
 */
export function isIncident(n: Pick<NotificationItem, "type" | "data">): boolean {
  if (!ALERT_GROUPS.includes(groupOf(n.type))) return false;
  if (n.data.paper === true) return false;
  const reason = n.data.reasonCode;
  return !(
    typeof reason === "string" && (PLANNED_STOP_REASONS as readonly string[]).includes(reason)
  );
}

/** Tin thuộc Bot problems / Risk nhưng không phải sự cố: chỉ hiện ở All, với icon trung tính (không đỏ). */
export function isQuiet(n: Pick<NotificationItem, "type" | "data">): boolean {
  return ALERT_GROUPS.includes(groupOf(n.type)) && !isIncident(n);
}

/** "Needs you": sự cố thật chưa đọc. */
export function needsYou(items: readonly NotificationItem[]): NotificationItem[] {
  return items.filter((n) => n.readAt === null && isIncident(n));
}

/** Ngày lịch (YYYY-MM-DD) của một thời điểm theo múi giờ của người dùng. */
export function dayKey(at: Date, timeZone: string): string {
  // en-CA cho dạng 2026-11-12.
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone,
  }).format(at);
}

/** Tách Today / Earlier theo ngày lịch ở múi giờ của người dùng, giữ nguyên thứ tự. */
export function splitByDay(
  items: readonly NotificationItem[],
  now: Date,
  timeZone: string,
): { today: NotificationItem[]; earlier: NotificationItem[] } {
  const todayKey = dayKey(now, timeZone);
  const today: NotificationItem[] = [];
  const earlier: NotificationItem[] = [];
  for (const n of items) {
    (dayKey(new Date(n.createdAt), timeZone) === todayKey ? today : earlier).push(n);
  }
  return { today, earlier };
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * Màn hình mở khi bấm một dòng (mục 5 và 7): Trading Agent, Risk Center, Settings hoặc AI Desk.
 * Bot tiền giả (DEC-105) chỉ xem được trong AI Desk.
 */
export function targetOf(n: Pick<NotificationItem, "type" | "data">, aiDesk: boolean): string {
  const botId = str(n.data.botId);
  switch (n.type) {
    case "bot_paused":
    case "bot_stopped":
    case "unknown_order":
    case "fill":
      if (n.data.paper === true) return aiDesk ? "/desk" : "/";
      return botId === null ? "/agent" : `/agent/${encodeURIComponent(botId)}`;
    case "risk_alert":
      return "/risk";
    case "key_fee":
      return "/settings";
    case "fee_tier_changed":
      // Settings › SoDEX access (tab `access`), nơi có builder fee.
      return "/settings?tab=access";
    case "daily_summary":
      return aiDesk ? "/desk" : "/";
    case "telegram_connected":
    case "telegram_moved":
    case "telegram_blocked":
      return "/settings?tab=notifications";
    case "leader_big_move":
    case "leader_position":
      // Copy Trading chỉ có khi bật AI Desk (DEC-163).
      return aiDesk ? "/following" : "/";
    case "copy_bot_opened":
    case "copy_bot_skipped":
      // Bot copy tiền thật (DEC-212): mở Trading Agent của bot.
      return botId === null ? "/agent" : `/agent/${encodeURIComponent(botId)}`;
    case "team_signup":
    case "team_sodex_connected":
    case "team_bot_started":
      // Báo team chỉ đi Telegram (DEC-184); có ở đây để switch đủ.
      return "/admin/users";
    case "team_mcp_tool_errors":
    case "team_mcp_introspect_failing":
    case "team_mcp_daily_limit":
    case "team_invariant":
      return "/admin/stats";
    case "team_incident":
    case "team_incident_digest":
      return "/admin/bot-monitor";
    case "team_sr_new_market":
      return "/admin/signal-analysis";
    // SoDEX rewards (#558): Blind Boxes; tin tạm dừng mở đầu trang Rewards (ký lại ở đó).
    case "rewards_claimable":
    case "rewards_box_received":
    case "rewards_draw_won":
      return "/rewards?tab=boxes";
    case "rewards_watch_paused":
    case "rewards_week_snapshot":
    case "rewards_week_points":
      return "/rewards";
    // SoDEX Wealth (#594): Portfolio › My Wealth.
    case "wealth_request_settled":
    case "wealth_recurring_issue":
      return "/portfolio?tab=wealth";
    // Radar tài sản mới (#618): bảng "New on SoDEX" trong US Market.
    case "new_listing":
      return NEW_LISTINGS_HREF;
  }
}

/** Nhãn hành động cuối dòng ("Review →", "Open →", "See AI Desk →" trong artboard). */
export function actionOf(
  n: Pick<NotificationItem, "type">,
  aiDesk: boolean,
): "review" | "open" | "seeDesk" {
  if (n.type === "bot_paused" || n.type === "bot_stopped" || n.type === "risk_alert")
    return "review";
  if (n.type === "daily_summary" && aiDesk) return "seeDesk";
  return "open";
}

/** Tin rewards có toast (DEC-398, đổi DEC-170 mục 6): box nhận được và vé trúng; không vào "Needs you". */
export function isRewardsToast(n: Pick<NotificationItem, "type">): boolean {
  return (REWARDS_TOAST_TYPES as readonly string[]).includes(n.type);
}

/**
 * Toast: những sự cố thật (và tin rewards có toast, DEC-398) chưa đọc, chưa từng thấy trong tab này. Lần tải đầu chỉ ghi nhận
 * (không bật toast cho tin cũ). Trả về danh sách mới (mới nhất trước) và tập id đã thấy cập nhật.
 */
export function newAlerts(
  seen: ReadonlySet<string> | null,
  items: readonly NotificationItem[],
): { fresh: NotificationItem[]; seen: Set<string> } {
  const next = new Set(seen ?? []);
  for (const n of items) next.add(n.id);
  if (seen === null) return { fresh: [], seen: next };
  const fresh = items.filter(
    (n) => !seen.has(n.id) && n.readAt === null && (isIncident(n) || isRewardsToast(n)),
  );
  return { fresh, seen: next };
}

/** Một toast tại một thời điểm: tin mới gộp với tin đang hiện (mới nhất trước, không trùng). */
export function mergeToast(
  current: readonly NotificationItem[],
  fresh: readonly NotificationItem[],
): NotificationItem[] {
  const ids = new Set(fresh.map((n) => n.id));
  return [...fresh, ...current.filter((n) => !ids.has(n.id))];
}

/** Số hiển thị trên chuông: tối đa "9+". */
export function badgeText(unread: number): string | null {
  if (unread <= 0) return null;
  return unread > 9 ? "9+" : String(unread);
}

/**
 * Hình box cho tin rewards trong chuông (#575 PR 3/3, bản phác polish 08). `undefined` = tin không phải về box (giữ icon).
 * Box nhận được: cấp duy nhất trong tin; nhiều cấp, thiếu cấp hoặc dữ liệu sai dạng → `null` (box chưa rõ cấp). Box chờ
 * claim và quà vé trúng không ghi cấp → `null`.
 */
export function rewardsBoxLevel(
  n: Pick<NotificationItem, "type" | "data">,
): string | null | undefined {
  if (n.type === "rewards_claimable" || n.type === "rewards_draw_won") return null;
  if (n.type !== "rewards_box_received") return undefined;
  const d = rewardsBoxReceivedDataSchema.safeParse(n.data);
  if (!d.success) return null;
  const levels = new Set(d.data.levels.map((l) => l.level));
  const [only] = [...levels];
  return levels.size === 1 && only !== undefined ? only : null;
}
