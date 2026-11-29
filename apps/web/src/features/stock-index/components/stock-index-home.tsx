"use client";

import { ErrorState, Skeleton } from "@drift/ui";
import Link from "next/link";
import { notFound } from "next/navigation";
import { useTranslations } from "next-intl";

import { PageHead, Workspace } from "@/components/workspace";
import { useFeatures } from "@/lib/queries";

import { canAdd, type SpotStock } from "../plan";
import { useSpotStocks } from "../queries";
import { TEMPLATES, templateSymbols } from "../templates";
import { MAX_STOCKS, MIN_STOCKS } from "../weights";

import { colorOf } from "./colors";

// Strategy Lab › Stock Index (bản phác màn 01, DEC-406 mục 2, #613). Sau công tắc `usMarket` như trang US Market. Không có
// khối "New on SoDEX" ở bản đầu (radar tài sản mới là #618). Template chỉ gồm mã đang giao dịch trên spot.

const BTN_PRI =
  "inline-flex min-h-tap items-center justify-center whitespace-nowrap rounded-control bg-accent px-4 text-sm font-extrabold text-white no-underline";
const BTN =
  "inline-flex min-h-tap items-center justify-center self-start whitespace-nowrap rounded-control border border-border-input bg-surface px-4 text-sm font-extrabold text-ink no-underline";
const CHIP = "rounded-full bg-surface-2 px-2.5 py-1 text-xs font-bold text-ink-2";

export const NEW_INDEX_HREF = "/stock-index/new";

export function StockIndexHome() {
  const features = useFeatures();
  if (features.data !== undefined && !features.data.usMarket) notFound();
  return (
    <Workspace current="bots">
      {features.data?.usMarket === true ? (
        <HomeContent />
      ) : (
        <Skeleton className="h-40 rounded-card" />
      )}
    </Workspace>
  );
}

function HomeContent() {
  const t = useTranslations("stockIndex.home");
  const te = useTranslations("common.errors");
  const list = useSpotStocks();
  const stocks = list.data?.stocks ?? null;
  const tradable = (stocks ?? []).filter(canAdd).length;
  return (
    <div className="flex flex-col gap-[18px]">
      <nav aria-label={t("crumbLabel")} className="text-[13px] font-semibold text-ink-2">
        <Link href="/bots?tab=catalog" className="text-ink-2 no-underline">
          {t("crumbLab")}
        </Link>
        <span aria-hidden="true"> › </span>
        <Link href="/markets/us" className="text-ink-2 no-underline">
          {t("crumbUs")}
        </Link>
      </nav>
      <PageHead
        title={t("title")}
        subtitle={t("subtitle")}
        back={{ href: "/markets/us", label: t("crumbUs") }}
        action={
          <Link href={NEW_INDEX_HREF} className={BTN_PRI}>
            {t("create")}
          </Link>
        }
      />
      <section
        aria-labelledby="stock-index-hero"
        className="grid gap-5 rounded-card bg-ink px-[26px] py-[22px] text-surface lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
      >
        <div className="flex min-w-0 flex-col justify-center gap-2">
          <span className="self-start rounded-full bg-pos-bg px-[7px] py-0.5 text-[10px] font-extrabold tracking-[0.04em] text-pos">
            {t("new")}
          </span>
          <h2 id="stock-index-hero" className="m-0 text-2xl font-extrabold">
            {t("heroTitle")}
          </h2>
          {stocks === null ? null : (
            <p className="m-0 text-sm text-on-ink-2">{t("heroBody", { count: tradable })}</p>
          )}
        </div>
        <ol className="m-0 flex list-none flex-col gap-2 p-0">
          {(["pick", "buy", "keep"] as const).map((k) => (
            <li
              key={k}
              className="rounded-control bg-surface/10 px-3.5 py-2.5 text-sm text-on-ink-2"
            >
              <strong className="text-surface">{t(`steps.${k}.title`)}</strong>{" "}
              {t(`steps.${k}.body`)}
            </li>
          ))}
        </ol>
      </section>

      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-lg font-extrabold">{t("templatesTitle")}</h2>
        <p className="m-0 text-[13px] text-ink-2">{t("templatesNote")}</p>
      </div>
      {list.isPending ? (
        <Skeleton className="h-44 rounded-card" />
      ) : list.isError || stocks === null ? (
        <ErrorState
          title={t("loadError")}
          retryLabel={te("retry")}
          onRetry={() => {
            void list.refetch();
          }}
        />
      ) : (
        <Templates stocks={stocks} tradable={tradable} />
      )}
      <p className="m-0 text-xs text-ink-2">{t("disclaimer")}</p>
    </div>
  );
}

function Templates({ stocks, tradable }: { stocks: SpotStock[]; tradable: number }) {
  const t = useTranslations("stockIndex.home");
  const cards = TEMPLATES.flatMap((tpl) => {
    const symbols = templateSymbols(tpl, stocks);
    return symbols === null ? [] : [{ tpl, symbols }];
  });
  const tickerOf = (sym: string) => stocks.find((s) => s.symbol === sym)?.ticker ?? sym;
  return (
    <ul className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-4 p-0">
      {cards.map(({ tpl, symbols }) => (
        <li
          key={tpl.id}
          className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="m-0 text-lg font-extrabold">{t(`templates.${tpl.id}`)}</h3>
            <span className={CHIP}>{t("stocksCount", { n: symbols.length })}</span>
          </div>
          <p className="m-0 text-[13px] text-ink-2">{symbols.map(tickerOf).join(", ")}</p>
          <div aria-hidden="true" className="flex h-2.5 overflow-hidden rounded-full">
            {symbols.map((s, i) => (
              <i key={s} className={`block h-full flex-1 ${colorOf(i)}`} />
            ))}
          </div>
          <Link
            href={`${NEW_INDEX_HREF}?template=${tpl.id}`}
            className={BTN}
            aria-label={t("startFromNamed", { name: t(`templates.${tpl.id}`) })}
          >
            {t("startFrom")}
          </Link>
        </li>
      ))}
      <li className="flex min-w-0 flex-col gap-3 rounded-card border border-dashed border-border bg-surface p-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="m-0 text-lg font-extrabold">{t("blank")}</h3>
          {tradable >= MIN_STOCKS ? (
            <span className={CHIP}>
              {t("blankCount", { min: MIN_STOCKS, max: Math.min(MAX_STOCKS, tradable) })}
            </span>
          ) : null}
        </div>
        <p className="m-0 text-[13px] text-ink-2">{t("blankBody")}</p>
        {tradable >= MIN_STOCKS ? (
          <Link href={NEW_INDEX_HREF} className={`${BTN_PRI} mt-auto self-start`}>
            {t("create")}
          </Link>
        ) : (
          <p className="m-0 text-[13px] text-ink-2">{t("notEnough")}</p>
        )}
      </li>
    </ul>
  );
}
