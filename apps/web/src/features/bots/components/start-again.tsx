"use client";

import { rebalancingStartAgainBlocked, type BotSummary } from "@drift/shared";
import { Button } from "@drift/ui";
import { useTranslations } from "next-intl";
import { useId } from "react";

/**
 * Nút "Start again" của khối "This bot has stopped" (Trading Agent, DEC-86). DEC-408: bot Rebalancing (gồm Stock Index)
 * đã dừng chưa Start again được (lần chạy mới dựng state mới và mua lại cả khoản đầu tư): nút vô hiệu, lý do đọc được
 * bằng screen reader qua `aria-describedby`.
 */
export function StartAgainButton({
  bot,
  onStart,
}: {
  bot: Pick<BotSummary, "strategy" | "state">;
  onStart: () => void;
}) {
  const t = useTranslations("agent.finished");
  const noteId = useId();
  if (rebalancingStartAgainBlocked(bot))
    return (
      <div className="flex flex-col gap-1">
        <Button disabled aria-describedby={noteId}>
          {t("startAgain")}
        </Button>
        <p id={noteId} className="m-0 max-w-80 text-xs text-muted">
          {t("rebalancingUnavailable")}
        </p>
      </div>
    );
  return <Button onClick={onStart}>{t("startAgain")}</Button>;
}
