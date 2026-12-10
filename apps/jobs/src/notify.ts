import {
  bots,
  notifications,
  notificationSettings,
  ondoAccounts,
  outbox,
  sodexAccounts,
  telegramLinks,
  users,
  type Db,
} from "@drift/db";
import {
  groupOf,
  NOTIFICATION_DEFAULTS,
  NOTIFICATION_TYPES,
  ALWAYS_ON_GROUPS,
  IN_APP_ONLY_GROUPS,
  SYSTEM_GROUPS,
  type NotificationChannel,
  type NotificationType,
  type BotVenue,
} from "@drift/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { subjectFor } from "./telegram";
import { feeTierMessage } from "./telegram-render";

// Consumer `jobs.notify` (DEC-41): ghi thông báo in-app và gửi email theo cài đặt của người dùng. Nhóm
// "bot errors" luôn bật cho in-app và email. Email chỉ có tóm tắt; chi tiết xem trong app.

export const notifyPayloadSchema = z.object({
  userId: z.uuid().optional(),
  sodexAccountId: z.uuid().optional(),
  /** Bot Ondo (team, DEC-421): engine gửi account Ondo của bot; chủ tìm qua `ondo_accounts` (#679). */
  ondoAccountId: z.uuid().optional(),
  type: z.enum(NOTIFICATION_TYPES),
  data: z.record(z.string(), z.unknown()).default({}),
  /** Khoá chống trùng (DEC-212): đã có bản cùng user × kênh × khoá thì bỏ. */
  dedupeKey: z.string().min(1).max(200).optional(),
});

export interface NotifyDeps {
  db: Db;
  sendEmail: ((to: string, subject: string, text: string) => Promise<void>) | null;
  /** `TELEGRAM_ENABLED` (DEC-170). Không truyền = tắt. */
  telegramEnabled?: boolean;
}

const REASON_TEXT: Record<string, string> = {
  BUILDER_FEE_REVOKED: "builder fee approval is 0",
  API_KEY_EXPIRED: "DeskLabs API key expired",
  API_KEY_UNUSABLE: "DeskLabs can't sign with your API key",
  API_KEY_DELETED: "DeskLabs API key deleted",
  WEEKLY_COST_CAP: "weekly cost cap reached",
  HEDGE_LEGS_MISMATCH: "hedge legs don’t match",
  HEDGE_VENUE_DOWN: "one exchange is not responding",
  RISK_DAILY_LOSS: "daily loss limit reached",
  RISK_DRAWDOWN: "drawdown limit reached",
  BOT_MAX_LOSS: "max loss for this bot reached",
  ORDER_REJECTED: "SoDEX rejected an order",
  INSUFFICIENT_BALANCE: "balance too low",
  STOP_LOSS: "stop loss reached",
  TAKE_PROFIT: "take profit reached",
  EMERGENCY_HALT: "emergency halt",
  BUDGET_DONE: "budget used",
  MAX_CYCLES: "max cycles reached",
};
/** Bản theo sàn của `REASON_TEXT` (#679, DEC-424): bot Ondo không ghi "SoDEX". PM duyệt 2026-12-08. */
const ONDO_REASON_TEXT: Record<string, string> = {
  ORDER_REJECTED: "Ondo Perps rejected an order",
};

/** Câu chữ email (tiếng Anh). Bản nháp chờ duyệt (DEC-41). */
export function emailText(
  type: NotificationType,
  data: Record<string, unknown>,
  botName: string | null,
  /** Sàn của bot; `multi` (Hedge hai sàn, DEC-439) dùng câu chung, không dùng câu riêng của Ondo. */
  venue: BotVenue = "sodex",
): { subject: string; text: string } {
  const bot = botName ?? "A bot";
  const code = typeof data.reasonCode === "string" ? data.reasonCode : "";
  const reason = (venue === "ondo" ? ONDO_REASON_TEXT[code] : undefined) ?? REASON_TEXT[code] ?? "";
  // Bài thử tiền giả (DEC-105): ghi rõ "fake money" để không ai tưởng là tiền thật.
  if (data.paper === true && (type === "bot_paused" || type === "bot_stopped")) {
    const verb = type === "bot_stopped" ? "stopped" : "paused";
    return {
      subject: `DeskLabs: fake-money test ${bot} ${verb}`,
      text: `Your fake-money test ${bot} ${verb}: ${reason}. No real money was used. Open AI Desk to see the results.`,
    };
  }
  switch (type) {
    case "bot_paused":
      return {
        subject: `DeskLabs: ${bot} paused`,
        text: `${bot} was paused: ${reason}. Open orders were kept. Open DeskLabs to review it.`,
      };
    case "bot_stopped":
      return {
        subject: `DeskLabs: ${bot} stopped`,
        text: `${bot} stopped: ${reason}. Open DeskLabs to review it.`,
      };
    case "unknown_order":
      return {
        subject: `DeskLabs: order result unknown on ${bot}`,
        text: `SoDEX didn't confirm an order from ${bot}. DeskLabs will not resend it until SoDEX confirms whether it exists.`,
      };
    case "risk_alert":
      return {
        subject: "DeskLabs: risk limit reached",
        text: `A server-enforced risk limit was reached (${typeof data.kind === "string" ? data.kind : ""}). Running bots were paused. Open the Risk Center to review.`,
      };
    case "key_fee":
      return {
        subject: "DeskLabs: SoDEX access changed",
        text: "Your DeskLabs API key or builder fee approval changed. Open Settings to review.",
      };
    case "fee_tier_changed": {
      // Cùng câu với Telegram, bỏ emoji và thẻ HTML (mọi giá trị là số / mức do DeskLabs tính, không có chuỗi của user).
      const m = feeTierMessage(data);
      const plain = (s: string) => s.replace(/<\/?b>/g, "").replace(/^🔑 /u, "");
      return {
        subject: `DeskLabs: ${plain(m.title)}`,
        // Payload sai dạng (không xảy ra với scheduler hiện tại): câu chung của nhóm, không đoán số.
        text:
          m.body ??
          "Your DeskLabs API key or builder fee approval changed. Open Settings to review.",
      };
    }
    case "fill":
      return {
        subject: `DeskLabs: ${bot} filled an order`,
        text: `${bot} filled an order. Open DeskLabs for details.`,
      };
    case "daily_summary":
      return {
        subject: "DeskLabs: daily summary",
        text: "Your daily summary is ready in DeskLabs.",
      };
    case "leader_big_move":
    case "leader_position":
    case "copy_bot_opened":
    case "copy_bot_skipped":
      // Chỉ trong app ở v1 (IN_APP_ONLY_GROUPS); câu này chỉ để switch đủ nhánh.
      return {
        subject: "DeskLabs: a trader you follow made a big move",
        text: "Open Following in DeskLabs.",
      };
    case "telegram_connected":
    case "telegram_moved":
    case "telegram_blocked":
      // Nhóm hệ thống `telegram` chỉ in-app (DEC-183); câu này chỉ để switch đủ nhánh.
      return {
        subject: "DeskLabs: Telegram alerts changed",
        text: "Open Settings › Notifications in DeskLabs.",
      };
    case "team_signup":
    case "team_sodex_connected":
    case "team_bot_started":
    case "team_mcp_tool_errors":
    case "team_mcp_introspect_failing":
    case "team_mcp_daily_limit":
    case "team_invariant":
    case "team_incident":
    case "team_incident_digest":
    case "team_sr_new_market":
      // Nhóm `teamOps` chỉ đi Telegram (DEC-184), không bao giờ email; nhánh này chỉ để switch đủ.
      return { subject: "DeskLabs: team update", text: "Open Users in DeskLabs." };
    // SoDEX rewards (#558, DEC-398; tiêu đề email đã duyệt, plan-558 NEW COPY 30). Không có địa chỉ ví hay token.
    case "rewards_claimable":
    case "rewards_box_received":
      return { subject: "DeskLabs: new SoDEX reward boxes", text: "Open Rewards in DeskLabs." };
    case "rewards_draw_won":
      return { subject: "DeskLabs: weekly draw result", text: "Open Rewards in DeskLabs." };
    case "rewards_watch_paused":
      return {
        subject: "DeskLabs: rewards alerts paused",
        text: "Your rewards sign-in expired. Sign in again on Rewards in DeskLabs to turn alerts back on.",
      };
    // #567: email tắt mặc định cho nhóm rewards; người dùng bật thì chỉ có câu ngắn, chi tiết xem trong app.
    case "rewards_week_snapshot":
      return { subject: "DeskLabs: your SoDEX week", text: "Open Rewards in DeskLabs." };
    case "rewards_week_points":
      return { subject: "DeskLabs: your weekly SoPoints", text: "Open Rewards in DeskLabs." };
    // SoDEX Wealth (#594): email tắt mặc định; người dùng bật thì chỉ câu ngắn, chi tiết trong app.
    case "wealth_request_settled":
      return {
        subject: "DeskLabs: SoDEX Wealth request update",
        text: "Open Portfolio › My Wealth in DeskLabs.",
      };
    case "wealth_recurring_issue":
      return {
        subject: "DeskLabs: SoDEX Wealth recurring buy",
        text: "Open Portfolio › My Wealth in DeskLabs.",
      };
    // Radar tài sản mới (#618): email tắt mặc định; người dùng bật thì chỉ câu ngắn, chi tiết trong app.
    case "new_listing":
      return { subject: "DeskLabs: new on SoDEX", text: "Open US Market in DeskLabs." };
  }
}

export async function handleNotify(deps: NotifyDeps, raw: unknown): Promise<void> {
  const p = notifyPayloadSchema.parse(raw);
  let userId = p.userId;
  if (userId === undefined && p.sodexAccountId !== undefined) {
    const [a] = await deps.db
      .select({ userId: sodexAccounts.userId })
      .from(sodexAccounts)
      .where(eq(sodexAccounts.id, p.sodexAccountId))
      .limit(1);
    userId = a?.userId;
  }
  if (userId === undefined && p.ondoAccountId !== undefined) {
    const [a] = await deps.db
      .select({ userId: ondoAccounts.userId })
      .from(ondoAccounts)
      .where(eq(ondoAccounts.id, p.ondoAccountId))
      .limit(1);
    userId = a?.userId;
  }
  if (userId === undefined) return;
  const group = groupOf(p.type);
  const rows = await deps.db
    .select()
    .from(notificationSettings)
    .where(and(eq(notificationSettings.userId, userId), eq(notificationSettings.type, group)));
  const enabled = (channel: NotificationChannel) =>
    ALWAYS_ON_GROUPS.includes(group) ||
    (rows.find((r) => r.channel === channel)?.enabled ?? NOTIFICATION_DEFAULTS[group][channel]);
  // Có khoá chống trùng (DEC-212): bản cùng user × kênh × khoá đã có thì không ghi lại (unique index
  // `notifications_dedupe_key`). Bản Telegram trùng thì không tạo outbox gửi lần hai (xem `row` bên dưới).
  const dedupeKey = p.dedupeKey ?? null;
  if (enabled("in_app"))
    await deps.db
      .insert(notifications)
      .values({ userId, type: p.type, payload: p.data, channel: "in_app", dedupeKey })
      .onConflictDoNothing();
  if (enabled("email") && deps.sendEmail !== null && !IN_APP_ONLY_GROUPS.includes(group)) {
    const [u] = await deps.db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const botId = typeof p.data.botId === "string" ? p.data.botId : null;
    const [b] =
      botId === null
        ? []
        : await deps.db
            .select({ name: bots.name, venue: bots.venue })
            .from(bots)
            .where(eq(bots.id, botId))
            .limit(1);
    if (u !== undefined) {
      const m = emailText(p.type, p.data, b?.name ?? null, b?.venue);
      const send = deps.sendEmail;
      const uid = userId;
      // Ghi bản `email` (kèm khoá chống trùng) rồi mới gửi, trong một transaction: bản cùng user × kênh × khoá đã có
      // thì không gửi lần hai; gửi lỗi thì rollback để lần thử lại của outbox vẫn gửi được.
      await deps.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(notifications)
          .values({
            userId: uid,
            type: p.type,
            payload: p.data,
            channel: "email",
            readAt: new Date(),
            dedupeKey,
          })
          .onConflictDoNothing()
          .returning({ id: notifications.id });
        if (row === undefined) return;
        await send(u.email, m.subject, m.text);
      });
    }
  }
  // Telegram (docs/NOTIFICATIONS.md mục 6): chỉ khi bật tính năng, nhóm không phải nhóm hệ thống (DEC-183),
  // kênh đang bật và user có chat `active`. Ghi bản `queued` + outbox trong một transaction; worker gửi.
  if (deps.telegramEnabled && !SYSTEM_GROUPS.includes(group) && enabled("telegram")) {
    const uid = userId;
    await deps.db.transaction(async (tx) => {
      const [link] = await tx
        .select({ status: telegramLinks.status })
        .from(telegramLinks)
        .where(eq(telegramLinks.userId, uid))
        .limit(1);
      if (link?.status !== "active") return;
      const [row] = await tx
        .insert(notifications)
        .values({
          userId: uid,
          type: p.type,
          payload: p.data,
          channel: "telegram",
          deliveryStatus: "queued",
          // Không hiện trong danh sách in-app (chỉ đọc `channel = in_app`); đánh dấu đã đọc cho rõ.
          readAt: new Date(),
          dedupeKey,
        })
        .onConflictDoNothing()
        .returning({ id: notifications.id });
      if (row === undefined) return;
      await tx
        .insert(outbox)
        .values({ topic: subjectFor(p.type), payload: { notificationId: row.id } });
    });
  }
}
