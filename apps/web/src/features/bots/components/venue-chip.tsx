import type { Venue } from "@drift/shared";
import { useTranslations } from "next-intl";

// Nhãn sàn (bản phác docs/mockups/ondo-team 04, DEC-421): viền mảnh, chấm màu theo sàn. Người dùng thường chỉ có bot
// SoDEX và không thấy nhãn này; nơi gọi quyết định khi nào hiện (bot Ondo, hoặc team có `ondoTeam`).
export function VenueChip({ venue }: { venue: Venue }) {
  const t = useTranslations("common.venue");
  return (
    <span
      data-venue={venue}
      className="inline-flex h-6 flex-none items-center gap-1.5 rounded-control border border-border bg-surface px-2 text-[11px] font-bold whitespace-nowrap text-ink"
    >
      <span
        aria-hidden="true"
        className={`size-1.5 rounded-full ${venue === "ondo" ? "bg-ink" : "bg-accent"}`}
      />
      {t(venue)}
    </span>
  );
}
