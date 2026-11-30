"use client";

import { type BotSummary } from "@drift/shared";
import { Button } from "@drift/ui";
import { useTranslations } from "next-intl";

/**
 * Nút "Start again" của khối "This bot has stopped" (Trading Agent, DEC-86).
 * DEC-412 (#615): Start again bot Rebalancing hoạt động bình thường; lỗi 409 từ server hiển thị qua `useBotErrorText`.
 */
export function StartAgainButton({
  bot,
  onStart,
}: {
  bot: Pick<BotSummary, "strategy" | "state">;
  onStart: () => void;
}) {
  const t = useTranslations("agent.finished");
  return <Button onClick={onStart}>{t("startAgain")}</Button>;
}
