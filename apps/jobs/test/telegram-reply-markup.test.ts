import { NOTIFICATION_TYPES, type NotificationType } from "@drift/shared";
import { describe, expect, it } from "vitest";

import { replyMarkup } from "../src/telegram";
import { renderTelegram } from "../src/telegram-render";

// #618 (DEC-411, điều kiện PM duyệt): chỉ tin tài sản mới có hàng nút thứ hai. Mọi loại tin hiện có (bot pause / dừng,
// rewards, tin tuần, wealth watch, team…) vẫn gửi `reply_markup` đúng MỘT nút, cùng text / url như trước. Bảng
// `BEFORE` sinh từ renderer của main trước #618 (commit dc6c260, payload `{ botId }`, tên bot "Grid A").

const APP = "https://desklabs.test";
const BOT = "11111111-1111-4111-8111-111111111111";

const BEFORE: Record<Exclude<NotificationType, "new_listing">, { text: string; url: string }> = {
  bot_paused: {
    text: "Review in DeskLabs",
    url: "https://desklabs.test/agent/11111111-1111-4111-8111-111111111111",
  },
  bot_stopped: {
    text: "Review in DeskLabs",
    url: "https://desklabs.test/agent/11111111-1111-4111-8111-111111111111",
  },
  unknown_order: {
    text: "Open Trading Agent",
    url: "https://desklabs.test/agent/11111111-1111-4111-8111-111111111111",
  },
  risk_alert: { text: "Open Risk Center", url: "https://desklabs.test/risk" },
  key_fee: { text: "Open Settings", url: "https://desklabs.test/settings" },
  fee_tier_changed: { text: "Open Settings", url: "https://desklabs.test/settings?tab=access" },
  fill: {
    text: "Open Trading Agent",
    url: "https://desklabs.test/agent/11111111-1111-4111-8111-111111111111",
  },
  daily_summary: { text: "Open AI Desk", url: "https://desklabs.test/desk" },
  leader_big_move: { text: "Open Following", url: "https://desklabs.test/following" },
  leader_position: { text: "Open Following", url: "https://desklabs.test/following" },
  copy_bot_opened: {
    text: "Open bot",
    url: "https://desklabs.test/agent/11111111-1111-4111-8111-111111111111",
  },
  copy_bot_skipped: {
    text: "Open bot",
    url: "https://desklabs.test/agent/11111111-1111-4111-8111-111111111111",
  },
  telegram_connected: {
    text: "Open Settings",
    url: "https://desklabs.test/settings?tab=notifications",
  },
  telegram_moved: {
    text: "Open Settings",
    url: "https://desklabs.test/settings?tab=notifications",
  },
  telegram_blocked: {
    text: "Open Settings",
    url: "https://desklabs.test/settings?tab=notifications",
  },
  team_signup: { text: "Open Users", url: "https://desklabs.test/admin/users" },
  team_sodex_connected: { text: "Open Users", url: "https://desklabs.test/admin/users" },
  team_bot_started: { text: "Open Users", url: "https://desklabs.test/admin/users" },
  team_mcp_tool_errors: { text: "Open Stats", url: "https://desklabs.test/admin/stats" },
  team_mcp_introspect_failing: { text: "Open Stats", url: "https://desklabs.test/admin/stats" },
  team_mcp_daily_limit: { text: "Open Stats", url: "https://desklabs.test/admin/stats" },
  team_invariant: { text: "Open Stats", url: "https://desklabs.test/admin/stats" },
  team_incident: { text: "Open Bot Monitor", url: "https://desklabs.test/admin/bot-monitor" },
  team_incident_digest: {
    text: "Open Bot Monitor",
    url: "https://desklabs.test/admin/bot-monitor",
  },
  team_sr_new_market: {
    text: "Open Signal Analysis",
    url: "https://desklabs.test/admin/signal-analysis",
  },
  rewards_claimable: { text: "Open Rewards", url: "https://desklabs.test/rewards?tab=boxes" },
  rewards_box_received: { text: "Open Rewards", url: "https://desklabs.test/rewards?tab=boxes" },
  rewards_draw_won: { text: "Open Rewards", url: "https://desklabs.test/rewards?tab=boxes" },
  rewards_watch_paused: { text: "Open Rewards", url: "https://desklabs.test/rewards" },
  rewards_week_snapshot: { text: "Open Rewards", url: "https://desklabs.test/rewards" },
  rewards_week_points: { text: "Open Rewards", url: "https://desklabs.test/rewards" },
  wealth_request_settled: {
    text: "Open My Wealth",
    url: "https://desklabs.test/portfolio?tab=wealth",
  },
  wealth_recurring_issue: {
    text: "Open My Wealth",
    url: "https://desklabs.test/portfolio?tab=wealth",
  },
};

const markup = (type: NotificationType, data: Record<string, unknown>) =>
  replyMarkup(renderTelegram([{ type, data, botName: "Grid A" }], APP));

describe("Telegram reply_markup of existing notification types", () => {
  it("covers every type except new_listing", () => {
    expect(Object.keys(BEFORE).sort()).toEqual(
      NOTIFICATION_TYPES.filter((t) => t !== "new_listing").sort(),
    );
  });

  for (const [type, button] of Object.entries(BEFORE))
    it(`${type}: exactly one button, same text / url as before`, () => {
      expect(markup(type as NotificationType, { botId: BOT })).toEqual({
        inline_keyboard: [[button]],
      });
    });

  it("merged messages of existing groups keep one button", () => {
    const m = renderTelegram(
      [
        {
          type: "bot_paused",
          data: { botId: BOT, reasonCode: "BUILDER_FEE_REVOKED" },
          botName: "A",
        },
        {
          type: "bot_paused",
          data: { botId: BOT, reasonCode: "BUILDER_FEE_REVOKED" },
          botName: "B",
        },
      ],
      APP,
    );
    expect(replyMarkup(m).inline_keyboard).toHaveLength(1);
    const w = renderTelegram(
      [
        { type: "wealth_recurring_issue", data: {}, botName: null },
        { type: "wealth_request_settled", data: {}, botName: null },
      ],
      APP,
    );
    expect(replyMarkup(w)).toEqual({
      inline_keyboard: [[{ text: "Open My Wealth", url: `${APP}/portfolio?tab=wealth` }]],
    });
  });

  it("paper bot and rewards with real payloads keep one button", () => {
    expect(markup("bot_paused", { botId: BOT, paper: true })).toEqual({
      inline_keyboard: [[{ text: "See it in AI Desk", url: `${APP}/desk` }]],
    });
    expect(markup("rewards_claimable", { count: 3 }).inline_keyboard).toHaveLength(1);
  });

  it("new_listing is the only type with a second row", () => {
    const m = markup("new_listing", {
      kind: "perps",
      symbol: "ANT-USD",
      name: "Anthropic",
      maxLeverage: 10,
      depth: null,
      listedAt: "2026-11-29T08:00:00.000Z",
    });
    expect(m.inline_keyboard).toHaveLength(2);
  });
});
