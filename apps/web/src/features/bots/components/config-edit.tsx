"use client";

import type { BotSummary } from "@drift/shared";
import Link from "next/link";
import { useTranslations } from "next-intl";

/**
 * Nút "Edit bot" dưới Configuration của Trading Agent (DEC-412 #615: Edit Rebalancing hoạt động bình thường).
 */
export function ConfigEdit({
  bot,
  version,
}: {
  bot: Pick<BotSummary, "id" | "strategy" | "state">;
  version: number;
}) {
  const t = useTranslations("agent");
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
