"use client";

import type { WealthQuote } from "@drift/shared";
import type { DataTableColumn } from "@drift/ui";
import { useTranslations } from "next-intl";

import { formatDateTime } from "@/lib/format";

import { pct } from "../shape";

// Cột số liệu thị trường SoDEX Wealth (#614, `GET /wealth/markets` qua api) dùng chung cho US Market (quỹ, token quỹ) và
// Portfolio › My Wealth. Số đúng như SoDEX trả, kèm nguồn và thời điểm; thiếu → "Not provided" (quy tắc 8). APY chỉ có
// khi api trả `quote.yield` (SoDEX `yieldStatus = "ready"`, quỹ lợi suất); cột APY chỉ hiện khi có ít nhất một dòng như
// vậy. Không có cột khối lượng: `dayVolume` là của chứng khoán gốc, không phải sổ lệnh SoDEX.

function Missing() {
  const tm = useTranslations("common.missing");
  return <span className="text-xs text-ink-2">{tm("notProvided")}</span>;
}

function Signed({ value }: { value: string | null }) {
  const text = pct(value, true);
  if (text === null) return <Missing />;
  const tone = text.startsWith("−") ? "text-neg-ink" : text.startsWith("+") ? "text-pos" : "";
  return <span className={`font-semibold ${tone}`}>{text}</span>;
}

export function Session({ status }: { status: string | null }) {
  const t = useTranslations("usMarket.quote.session");
  if (status === null) return <Missing />;
  const key = status.toLowerCase();
  // Tài liệu SoDEX không liệt kê giá trị; thấy `CLOSED`. Giá trị khác hiện nguyên văn (không đoán nhãn).
  const label = key === "open" ? t("open") : key === "closed" ? t("closed") : status;
  return (
    <span className="whitespace-nowrap rounded-full bg-surface-2 px-[11px] py-1 text-xs font-extrabold text-ink-2">
      {label}
    </span>
  );
}

export function Source({ quote }: { quote: WealthQuote }) {
  const t = useTranslations("usMarket.quote");
  const tm = useTranslations("common.missing");
  const line = (source: string | null, at: string | null) => {
    const time = at === null ? "" : formatDateTime(at);
    return { source, time: time === "" ? null : time };
  };
  const price = line(quote.priceSource, quote.asOf);
  const y = quote.yield === null ? null : line(quote.yield.source, quote.yield.asOf);
  const text = (l: { source: string | null; time: string | null }, kind: "price" | "yield") =>
    l.source === null && l.time === null
      ? null
      : t(kind === "price" ? "priceFrom" : "yieldFrom", {
          source: l.source ?? tm("notProvided"),
          time: l.time ?? tm("notProvided"),
        });
  const priceText = text(price, "price");
  const yieldText = y === null ? null : text(y, "yield");
  if (priceText === null && yieldText === null) return <Missing />;
  return (
    <div className="flex flex-col text-xs text-ink-2">
      {priceText === null ? null : (
        <span className="whitespace-nowrap">
          {priceText}
          {quote.priceStatus === "stale" ? ` · ${t("stale")}` : null}
        </span>
      )}
      {yieldText === null ? null : <span className="whitespace-nowrap">{yieldText}</span>}
    </div>
  );
}

/**
 * Cột 1M / 1Y return, Dividend yield, APY (khi có), Market session, Source. `quoteOf` trả `undefined` (api cũ) hay null
 * (không đọc được / không có dòng) thì mọi ô là "Not provided".
 */
export function useQuoteColumns<Row>(
  rows: readonly Row[],
  quoteOf: (row: Row) => WealthQuote | null | undefined,
): DataTableColumn<Row>[] {
  const t = useTranslations("usMarket.quote");
  const q = (row: Row): WealthQuote | null => quoteOf(row) ?? null;
  const withApy = rows.some((r) => q(r)?.yield != null);
  return [
    {
      key: "return1M",
      header: t("cols.return1M"),
      numeric: true,
      cell: (r) => <Signed value={q(r)?.roi1M ?? null} />,
    },
    {
      key: "return1Y",
      header: t("cols.return1Y"),
      numeric: true,
      cell: (r) => <Signed value={q(r)?.roi1Y ?? null} />,
    },
    {
      key: "dividend",
      header: t("cols.dividend"),
      numeric: true,
      cell: (r) => pct(q(r)?.dividendYield ?? null) ?? <Missing />,
    },
    ...(withApy
      ? [
          {
            key: "apy",
            header: t("cols.apy"),
            numeric: true,
            cell: (r: Row) => {
              const y = q(r)?.yield ?? null;
              const v = pct(y?.apy7d ?? null);
              return v === null ? <Missing /> : <b>{v}</b>;
            },
          },
        ]
      : []),
    {
      key: "session",
      header: t("cols.session"),
      cell: (r) => <Session status={q(r)?.marketStatus ?? null} />,
    },
    {
      key: "source",
      header: t("cols.source"),
      cell: (r) => {
        const quote = q(r);
        return quote === null ? <Missing /> : <Source quote={quote} />;
      },
    },
  ];
}
