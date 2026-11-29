"use client";

import { newListingActionPath, type NewListingRow } from "@drift/shared";
import { DataTable, Skeleton } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { SODEX_WEALTH_URL } from "../links";
import { useNewListings } from "../queries";
import { marketLabel } from "../shape";

import { BookStatusPill, DepthPair } from "./parts";

// Bảng "New on SoDEX" của trang US Market (#618, bản phác wealth-v2 màn 06, DEC-411). Dữ liệu từ
// `GET /api/v1/markets/new`: tài sản DeskLabs thấy mới trong N ngày; "Listed" = lần đầu DeskLabs thấy market giao dịch
// (quỹ: lần đầu thấy). Sổ lệnh lấy từ dữ liệu thật (thiếu → "Not provided" / "–"). Không lời khuyên đầu tư.

const CARD = "flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5";
const BTN =
  "inline-flex min-h-tap items-center justify-center whitespace-nowrap rounded-control border border-border-input bg-surface px-4 text-sm font-extrabold text-ink no-underline";

const DAY_MS = 86_400_000;

/** Neo của bảng (nút "Open US Market" trong tin Telegram). */
export const NEW_LISTINGS_ANCHOR = "new-on-sodex";

export function NewListingsCard({ now }: { now: number }) {
  const t = useTranslations("usMarket.newListings");
  const tago = useTranslations("usMarket.ago");
  const tm = useTranslations("common.missing");
  const q = useNewListings();

  const listed = (iso: string) => {
    const days = Math.max(0, Math.floor((now - Date.parse(iso)) / DAY_MS));
    return days === 0 ? t("today") : tago("days", { n: days });
  };
  const assetName = (r: NewListingRow) =>
    r.kind === "fund" ? (r.name ?? r.symbol) : r.kind === "spot" ? marketLabel(r.symbol) : r.symbol;
  const assetSub = (r: NewListingRow): string | null => {
    if (r.kind === "fund") return t("fundSub");
    if (r.kind === "perps" && r.maxLeverage !== null)
      return r.name === null
        ? t("perpsMax", { lev: r.maxLeverage })
        : t("nameMax", { name: r.name, lev: r.maxLeverage });
    return r.name;
  };
  const action = (r: NewListingRow) => {
    const { action: kind, path } = newListingActionPath(r.kind, r.symbol);
    const name = assetName(r);
    if (kind === "invest")
      return SODEX_WEALTH_URL === null ? null : (
        <a
          href={SODEX_WEALTH_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t("investOn", { fund: name })}
          className={BTN}
        >
          {t("invest")}
        </a>
      );
    if (path === null) return null;
    return kind === "add_to_index" ? (
      <Link href={path} aria-label={t("addToIndexOn", { asset: name })} className={BTN}>
        {t("addToIndex")}
      </Link>
    ) : (
      <Link href={path} aria-label={t("startBotOn", { market: name })} className={BTN}>
        {t("startBot")}
      </Link>
    );
  };

  return (
    <section id={NEW_LISTINGS_ANCHOR} aria-labelledby="us-new-listings" className={CARD}>
      <div>
        <h2 id="us-new-listings" className="m-0 text-[17px] font-extrabold">
          {t("title")}
        </h2>
        <p className="m-0 mt-0.5 text-xs font-semibold text-ink-2">{t("subtitle")}</p>
      </div>
      {q.isPending ? (
        <Skeleton className="h-32 rounded-card" />
      ) : q.isError ? (
        <p className="m-0 text-sm text-ink-2">{t("loadError")}</p>
      ) : (
        <DataTable<NewListingRow>
          caption={t("title")}
          label={t("title")}
          status={q.data.items.length === 0 ? "empty" : "ready"}
          empty={{ title: t("empty", { days: q.data.windowDays }) }}
          error={{ title: tm("notAvailable") }}
          rows={q.data.items}
          getRowKey={(r) => `${r.kind}:${r.symbol}`}
          columns={[
            {
              key: "asset",
              header: t("cols.asset"),
              cell: (r) => {
                const sub = assetSub(r);
                return (
                  <div>
                    <div className="text-[14.5px] font-extrabold">{assetName(r)}</div>
                    {sub === null ? null : (
                      <div className="text-xs font-semibold text-ink-2">{sub}</div>
                    )}
                  </div>
                );
              },
            },
            {
              key: "what",
              header: t("cols.what"),
              cell: (r) => <span className="text-xs text-ink-2">{t(`what.${r.what}`)}</span>,
            },
            {
              key: "listed",
              header: t("cols.listed"),
              numeric: true,
              cell: (r) => listed(r.listedAt),
            },
            {
              key: "book",
              header: t("cols.book"),
              cell: (r) =>
                r.kind === "fund" ? (
                  <span className="text-xs text-ink-2">–</span>
                ) : (
                  <div className="flex flex-col items-start gap-1">
                    <BookStatusPill status={r.bookStatus} />
                    {r.bookStatus === "trading" && r.depth !== null ? (
                      <span className="text-xs text-ink-2">
                        <DepthPair depth={r.depth} />
                      </span>
                    ) : null}
                  </div>
                ),
            },
            { key: "action", header: t("cols.actions"), cell: (r) => action(r) },
          ]}
        />
      )}
      <p className="m-0 text-[12.5px] text-ink-2">{t("note")}</p>
    </section>
  );
}
