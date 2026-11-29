"use client";

import { ErrorState, Skeleton } from "@drift/ui";
import Link from "next/link";
import { notFound } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";

import { PageHead, Workspace } from "@/components/workspace";
import { useFeatures, useMe } from "@/lib/queries";

import type { Balance } from "../plan";
import { useSpotStocks, useStockMap } from "../queries";
import { TEMPLATES, templateSymbols } from "../templates";
import { useIndexDraft } from "../use-index-draft";

import { BuyStep } from "./buy-step";
import { ReviewStep } from "./review-step";
import { StocksStep } from "./stocks-step";

// Tạo Stock Index (bản phác màn 02, 03; #613). Bốn bước như bản phác: Stocks → How to buy + Keep it balanced (cùng một
// màn) → Review and start. Bản đầu chạy trên Rebalancing S6: chỉ hiện những gì S6 làm được hôm nay (mua một lần, cân
// bằng theo ngưỡng hoặc theo lịch). Tạo ra một bot Rebalancing thật; xong thì sang Trading Agent.

export type IndexStep = "stocks" | "buy" | "review";
const STEP_NO: Record<IndexStep, number> = { stocks: 1, buy: 2, review: 4 };

export function NewIndexPage({ template }: { template: string | null }) {
  const features = useFeatures();
  if (features.data !== undefined && !features.data.usMarket) notFound();
  return (
    <Workspace current="bots">
      {features.data?.usMarket === true ? (
        <NewIndex template={template} />
      ) : (
        <Skeleton className="h-40 rounded-card" />
      )}
    </Workspace>
  );
}

function NewIndex({ template }: { template: string | null }) {
  const t = useTranslations("stockIndex.new");
  const th = useTranslations("stockIndex.home");
  const te = useTranslations("common.errors");
  const list = useSpotStocks();
  const stocks = list.data?.stocks ?? null;
  const bySymbol = useStockMap(stocks);
  const index = useIndexDraft(bySymbol);
  const me = useMe();
  const [step, setStep] = useState<IndexStep>("stocks");
  const tpl = TEMPLATES.find((x) => x.id === template) ?? null;
  const [name, setName] = useState("");
  const [total, setTotal] = useState("");
  const [balance, setBalance] = useState<Balance>({ mode: "threshold", thresholdPct: "5" });
  const timeZone = me.data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  // Template: điền một lần khi danh sách spot đã tải (chỉ mã đang giao dịch).
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || stocks === null) return;
    seeded.current = true;
    if (tpl === null) return;
    const symbols = templateSymbols(tpl, stocks);
    if (symbols !== null) {
      index.setSymbols(symbols);
      setName(th(`templates.${tpl.id}`));
    }
  }, [stocks, tpl, index, th]);

  const tickers = useMemo(
    () => index.draft.rows.map((r) => bySymbol.get(r.symbol)?.ticker ?? r.symbol),
    [index.draft.rows, bySymbol],
  );
  const indexName = name.trim() === "" ? tickers.slice(0, 3).join(" + ") : name.trim();
  const scheduleBalance: Balance = balance.mode === "schedule" ? { ...balance, timeZone } : balance;

  return (
    <div className="flex flex-col gap-[18px]">
      <nav aria-label={th("crumbLabel")} className="text-[13px] font-semibold text-ink-2">
        <Link href="/bots?tab=catalog" className="text-ink-2 no-underline">
          {th("crumbLab")}
        </Link>
        <span aria-hidden="true"> › </span>
        <Link href="/stock-index" className="text-ink-2 no-underline">
          {th("title")}
        </Link>
        <span aria-hidden="true"> › </span>
        <span aria-current="page">
          {t("crumbNew")} · {t("stepOf", { n: STEP_NO[step] })}
        </span>
      </nav>
      <PageHead
        title={t(`titles.${step}`)}
        subtitle=""
        back={{ href: "/stock-index", label: th("title") }}
      />
      <StepChips at={step} />
      {list.isPending ? (
        <Skeleton className="h-96 rounded-card" />
      ) : list.isError || stocks === null ? (
        <ErrorState
          title={th("loadError")}
          retryLabel={te("retry")}
          onRetry={() => {
            void list.refetch();
          }}
        />
      ) : step === "stocks" ? (
        <StocksStep
          stocks={stocks}
          perpsOnly={list.data.perpsOnly}
          index={index}
          name={name}
          onName={setName}
          namePlaceholder={indexName}
          onNext={() => {
            setStep("buy");
          }}
        />
      ) : step === "buy" ? (
        <BuyStep
          rows={index.draft.rows}
          bySymbol={bySymbol}
          total={total}
          onTotal={setTotal}
          balance={balance}
          onBalance={setBalance}
          timeZone={timeZone}
          onBack={() => {
            setStep("stocks");
          }}
          onNext={() => {
            setStep("review");
          }}
        />
      ) : (
        <ReviewStep
          name={indexName}
          rows={index.draft.rows}
          bySymbol={bySymbol}
          total={total}
          balance={scheduleBalance}
          onBack={() => {
            setStep("buy");
          }}
        />
      )}
    </div>
  );
}

function StepChips({ at }: { at: IndexStep }) {
  const t = useTranslations("stockIndex.new.steps");
  const steps = [
    { key: "stocks", n: 1, on: at === "stocks", done: at !== "stocks" },
    { key: "buy", n: 2, on: at === "buy", done: at === "review" },
    { key: "balance", n: 3, on: at === "buy", done: at === "review" },
    { key: "review", n: 4, on: at === "review", done: false },
  ] as const;
  return (
    <ol aria-label={t("label")} className="m-0 flex list-none flex-wrap gap-2 p-0">
      {steps.map((s) => (
        <li
          key={s.key}
          aria-current={s.on && s.key !== "balance" ? "step" : undefined}
          className={`inline-flex min-h-10 items-center gap-2 rounded-full px-3.5 text-sm font-bold ${
            s.on && s.key !== "balance"
              ? "bg-accent text-white"
              : s.done
                ? "border border-border bg-surface text-pos"
                : "border border-border bg-surface text-ink-2"
          }`}
        >
          <span
            aria-hidden="true"
            className={`inline-flex size-5 items-center justify-center rounded-full text-[11px] ${
              s.on && s.key !== "balance" ? "bg-surface text-accent" : "bg-surface-2"
            }`}
          >
            {s.done ? "✓" : s.n}
          </span>
          {t(s.key)}
        </li>
      ))}
    </ol>
  );
}
