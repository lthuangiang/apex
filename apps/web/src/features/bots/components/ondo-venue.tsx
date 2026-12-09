"use client";

import type { OndoMarket, Venue } from "@drift/shared";
import { SegmentedControl } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { compactUsd } from "../mm-cost";

// Bản phác docs/mockups/ondo-team 03 (DEC-421, #678): ô chọn Exchange khi tạo Market Making / Volume Builder (chỉ team
// có `ondoTeam`), và bảng market Ondo (spread, độ sâu 10 mức, bot team đang giữ market). Không có số thì "Not available"
// (quy tắc 1.8). Market đã có bot team không chọn được (DEC-421 mục 4).

const b = (chunks: ReactNode) => <strong className="font-extrabold tabular-nums">{chunks}</strong>;

export function ExchangePicker({
  venue,
  onChange,
  locked,
  keyLast4,
  keyMissing,
}: {
  venue: Venue;
  onChange: (v: Venue) => void;
  /** Draft đã lưu: sàn không đổi được sau khi tạo bot. */
  locked: boolean;
  keyLast4: string | null;
  /** Đã đọc key mà không có key mainnet đang hoạt động. */
  keyMissing: boolean;
}) {
  const t = useTranslations("createBot.venue");
  return (
    <section
      aria-labelledby="exchange-title"
      className="relative flex flex-col gap-3 rounded-card border border-border bg-surface p-[18px]"
    >
      <span className="absolute -top-2.5 right-4 rounded-full bg-warn-bg px-2.5 py-0.5 text-[11px] font-extrabold text-warn">
        {t("teamTag")}
      </span>
      <h2 id="exchange-title" className="m-0 text-sm font-bold">
        {t("label")}
      </h2>
      <div className="max-w-md">
        <SegmentedControl
          fullWidth
          label={t("label")}
          options={[
            { value: "sodex", label: t("sodex") },
            { value: "ondo", label: t("ondo") },
          ]}
          value={venue}
          onValueChange={(v) => {
            onChange(v === "ondo" ? "ondo" : "sodex");
          }}
          {...(locked ? { disabled: true } : {})}
        />
      </div>
      {locked ? <p className="m-0 text-xs text-muted">{t("locked")}</p> : null}
      {venue === "ondo" && keyLast4 !== null ? (
        <p className="m-0 text-[13px] text-ink-2">{t.rich("usesKey", { b, last4: keyLast4 })}</p>
      ) : null}
      {venue === "ondo" && keyMissing ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-tile bg-warn-bg px-4 py-3 text-[13px] font-semibold text-warn"
        >
          <span>{t("noKey")}</span>
          <Link href="/settings?tab=ondo" className="font-extrabold text-warn">
            {t("noKeyLink")} →
          </Link>
        </div>
      ) : null}
    </section>
  );
}

function teamBotLabel(
  m: OndoMarket,
  t: ReturnType<typeof useTranslations<"createBot.ondoMarkets">>,
): string | null {
  if (m.takenBy === null) return null;
  return m.takenBy.mine ? t("takenMine", { name: m.takenBy.name ?? "" }) : t("takenTeammate");
}

export function OndoMarketList({
  markets,
  value,
  onPick,
  disabled,
}: {
  markets: readonly OndoMarket[];
  value: string;
  onPick: (market: string) => void;
  disabled?: boolean | undefined;
}) {
  const t = useTranslations("createBot.ondoMarkets");
  const tm = useTranslations("common.missing");
  const spread = (m: OndoMarket) =>
    m.spreadBps === null ? tm("notAvailable") : t("spread", { bps: m.spreadBps });
  const depth = (m: OndoMarket) =>
    m.bidDepth === null || m.askDepth === null
      ? tm("notAvailable")
      : t("depth", { bid: compactUsd(m.bidDepth) ?? "", ask: compactUsd(m.askDepth) ?? "" });
  const pickable = (m: OndoMarket) =>
    disabled !== true && !m.disabled && (m.takenBy === null || m.market === value);
  const name = (m: OndoMarket) => (
    <button
      type="button"
      aria-label={t("use", { market: m.market })}
      aria-pressed={m.market === value}
      disabled={!pickable(m)}
      onClick={() => {
        onPick(m.market);
      }}
      className={`min-h-tap text-left font-bold disabled:cursor-not-allowed ${m.market === value ? "text-accent-ink" : "text-ink"} ${pickable(m) ? "" : "opacity-60"}`}
    >
      {m.market}
    </button>
  );
  const taken = (m: OndoMarket) => {
    const label = teamBotLabel(m, t);
    return label === null ? (
      <span className="text-muted">{t("free")}</span>
    ) : (
      <span className="inline-flex rounded-full bg-warn-bg px-2.5 py-0.5 text-xs font-bold whitespace-nowrap text-warn">
        {label}
      </span>
    );
  };
  if (markets.length === 0) return <p className="m-0 text-sm text-ink-2">{t("empty")}</p>;
  // Ondo niêm yết khoảng 100 market (DEC-431): bảng / danh sách cuộn trong khung, tiêu đề cột dính trên cùng.
  return (
    <div data-testid="ondo-markets" className="flex flex-col gap-2">
      <div
        data-testid="ondo-markets-scroll"
        className="hidden max-h-[420px] overflow-y-auto md:block"
      >
        <table className="w-full border-collapse text-sm">
          <thead className="sticky top-0 bg-surface">
            <tr className="text-left text-xs font-bold tracking-[0.04em] text-muted uppercase">
              <th className="border-b border-border py-2 font-bold">{t("cols.market")}</th>
              <th className="border-b border-border py-2 font-bold">{t("cols.spread")}</th>
              <th className="border-b border-border py-2 text-right font-bold">
                {t("cols.depth")}
              </th>
              <th className="border-b border-border py-2 text-right font-bold">
                {t("cols.teamBot")}
              </th>
            </tr>
          </thead>
          <tbody>
            {markets.map((m) => (
              <tr key={m.market} className="border-b border-border last:border-b-0">
                <td className="py-1">{name(m)}</td>
                <td className="py-1 tabular-nums">{spread(m)}</td>
                <td className="py-1 text-right tabular-nums">{depth(m)}</td>
                <td className="py-1 text-right">{taken(m)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* < 768 px: thẻ thay cho bảng (DESIGN.md, như danh sách bot ở Strategy Lab). */}
      <ul className="m-0 flex max-h-[420px] list-none flex-col gap-2 overflow-y-auto p-0 md:hidden">
        {markets.map((m) => (
          <li
            key={m.market}
            className="flex flex-col gap-1 rounded-tile border border-border px-3 py-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              {name(m)}
              {taken(m)}
            </div>
            <span className="text-xs text-ink-2 tabular-nums">
              {t("cols.spread")} {spread(m)} · {t("cols.depth")} {depth(m)}
            </span>
          </li>
        ))}
      </ul>
      <p className="m-0 text-xs text-ink-2">{t("takenNote")}</p>
    </div>
  );
}
