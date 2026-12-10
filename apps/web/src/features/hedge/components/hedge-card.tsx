"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

import { VenueChip } from "@/features/bots/components/venue-chip";

// Thẻ Hedge ở Strategy Lab (bản phác docs/mockups/hedge màn A, DEC-433): chỉ role team khi `HEDGE_ENABLED` bật (nơi gọi
// kiểm `features.hedgeTeam`). Nằm ngoài danh mục chung (`catalogFor` / danh sách chiến lược ẩn), cả thẻ là link tới form.

export function HedgeCard() {
  const t = useTranslations("hedge.card");
  return (
    <li className="relative flex min-w-0">
      <Link
        href="/bots/new/hedge"
        aria-label={t("setUp")}
        className="flex w-full min-w-0 flex-col gap-2 rounded-[22px] border-2 border-accent bg-surface px-5 py-[18px] text-ink no-underline"
      >
        <span className="absolute -top-3 right-3 rounded-full bg-warn-bar px-[9px] py-[3px] text-[11px] font-extrabold text-ink">
          {t("new")}
        </span>
        <span className="flex items-center justify-between gap-2">
          <h2 className="m-0 text-lg font-extrabold">{t("name")}</h2>
          <span className="rounded-full bg-ink px-[9px] py-[3px] text-[10.5px] font-extrabold text-surface">
            {t("team")}
          </span>
        </span>
        <p className="m-0 text-[13px] leading-normal font-medium text-ink-2">{t("body")}</p>
        <span className="mt-1 flex flex-wrap gap-2">
          <VenueChip venue="sodex" />
          <VenueChip venue="ondo" />
        </span>
      </Link>
    </li>
  );
}
