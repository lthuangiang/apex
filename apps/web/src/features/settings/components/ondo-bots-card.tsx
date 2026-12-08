"use client";

import { botListSchema, BotState } from "@drift/shared";
import { ErrorState, Skeleton, StatusPill } from "@drift/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { BOTS_KEY, useStateLabel } from "@/features/bots/components/bots-page";
import { api } from "@/lib/api";

// Settings › Ondo Perps › "Ondo Perps bots" (bản phác docs/mockups/ondo-team 02, #678): bot Ondo của chính user (chưa
// archive), cột Bot / Market / Status. Chỉ số backend trả về; không có cột số (quy tắc 1.8).

export function OndoBotsCard() {
  const t = useTranslations("settings.ondo.bots");
  const tc = useTranslations("common.errors");
  const stateLabel = useStateLabel();
  const bots = useQuery({
    queryKey: BOTS_KEY,
    queryFn: () => api("GET", "/api/v1/bots", botListSchema),
    refetchInterval: 10_000,
  });
  const rows = (bots.data?.items ?? []).filter(
    (b) => b.venue === "ondo" && b.state !== BotState.archived,
  );
  return (
    <section
      aria-labelledby="ondo-bots-title"
      className="flex flex-col gap-3 rounded-card bg-surface p-5 shadow-sm"
    >
      <h2 id="ondo-bots-title" className="m-0 text-lg font-extrabold">
        {t("title")}
      </h2>
      {bots.isPending ? (
        <Skeleton className="h-24 rounded-tile" />
      ) : bots.isError ? (
        <ErrorState
          title={tc("generic")}
          retryLabel={tc("retry")}
          onRetry={() => void bots.refetch()}
        />
      ) : rows.length === 0 ? (
        <p className="m-0 text-sm text-ink-2">{t("empty")}</p>
      ) : (
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="text-left text-xs font-bold tracking-[0.04em] text-muted uppercase">
              <th className="border-b border-border py-2 font-bold">{t("cols.bot")}</th>
              <th className="border-b border-border py-2 text-right font-bold">
                {t("cols.market")}
              </th>
              <th className="border-b border-border py-2 text-right font-bold">
                {t("cols.status")}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id} className="border-b border-border last:border-b-0">
                <td className="py-2.5 pr-2">
                  <Link href={`/agent/${b.id}`} className="font-semibold break-words text-ink">
                    {b.name}
                  </Link>
                </td>
                <td className="py-2.5 pr-2 text-right font-semibold whitespace-nowrap">
                  {b.market}
                </td>
                <td className="py-2.5 text-right">
                  <StatusPill {...stateLabel(b)} className="justify-end" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="m-0 text-[13px] text-ink-2">{t("note")}</p>
    </section>
  );
}
