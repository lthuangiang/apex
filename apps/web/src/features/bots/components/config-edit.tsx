"use client";

import { rebalancingEditBlocked, type BotSummary } from "@drift/shared";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useId } from "react";

/**
 * Nút "Edit bot" dưới Configuration của Trading Agent. DEC-408: bot Rebalancing (gồm Stock Index) đã chạy chưa sửa được
 * (S6 chưa giữ token đang giữ khi đổi version): nút vô hiệu, lý do đọc được bằng screen reader qua `aria-describedby`.
 */
export function ConfigEdit({
  bot,
  version,
}: {
  bot: Pick<BotSummary, "id" | "strategy" | "state">;
  version: number;
}) {
  const t = useTranslations("agent");
  const te = useTranslations("botEdit");
  const noteId = useId();
  if (rebalancingEditBlocked(bot))
    return (
      <>
        <button
          type="button"
          disabled
          aria-describedby={noteId}
          className="flex min-h-tap cursor-not-allowed items-center justify-center rounded-control bg-accent-tint text-sm font-bold text-accent-ink opacity-60"
        >
          {t("editBot")}
        </button>
        <p id={noteId} className="m-0 text-xs text-muted">
          {te("rebalancingUnavailable")}
        </p>
      </>
    );
  return (
    <>
      <Link
        href={`/bots/${bot.id}/edit`}
        className="flex min-h-tap items-center justify-center rounded-control bg-accent-tint text-sm font-bold text-accent-ink no-underline"
      >
        {t("editBot")}
      </Link>
      <p className="m-0 text-xs text-muted">{t("editHint", { next: version + 1, version })}</p>
    </>
  );
}
