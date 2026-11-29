"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

// Lối vào Stock Index ở Strategy Lab và trang US Market (DEC-406 mục 2: Stock Index nằm ở Strategy Lab). Chỉ render khi
// công tắc `usMarket` bật (nơi gọi kiểm).

export function StockIndexEntry() {
  const t = useTranslations("stockIndex.entry");
  return (
    <section
      aria-labelledby="stock-index-entry"
      className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-border bg-surface px-[22px] py-[18px]"
    >
      <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="rounded-full bg-pos-bg px-[7px] py-0.5 text-[10px] font-extrabold tracking-[0.04em] text-pos">
            {t("new")}
          </span>
          <h2 id="stock-index-entry" className="m-0 text-[17px] font-extrabold">
            {t("title")}
          </h2>
        </div>
        <p className="m-0 text-[13.5px] text-ink-2">{t("body")}</p>
      </div>
      <Link
        href="/stock-index"
        className="inline-flex min-h-tap items-center justify-center whitespace-nowrap rounded-control bg-accent px-4 text-sm font-extrabold text-white no-underline"
      >
        {t("cta")}
      </Link>
    </section>
  );
}
