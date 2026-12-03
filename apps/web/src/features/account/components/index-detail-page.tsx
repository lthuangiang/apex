"use client";

import { BotState, type StockIndexPortfolioResponse, Strategy } from "@drift/shared";
import { Skeleton } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { Workspace } from "@/components/workspace";
// Import thẳng (không qua index của bots): index kéo theo màn Edit → Portfolio, thành vòng import.
import { BotControls } from "@/features/bots/components/bot-controls";
import { formatDateTime, formatUsd } from "@/lib/format";

import { STOCK_INDEX_PORTFOLIO_KEY, useStockIndexPortfolio } from "../stock-index-portfolio";
import { nowPcts, stockName } from "../stock-index-view";

import {
  IndexIcon,
  IndexStocksTable,
  MissingValue,
  Money,
  ResultWithPct,
  StatePill,
  StockIndexError,
  StripItem,
  WeightBar,
  stockColor,
} from "./stock-index-portfolio";

// Trang chi tiết một index (#642, DEC-417; bản phác `docs/mockups/my-wealth-v3/` màn B, người dùng đã duyệt). Route
// `/portfolio/indexes/[botId]`, mở từ tên index trong Portfolio › My Wealth. Không có biểu đồ "Value over time" (ngoài
// phạm vi #639). Số liệu lấy từ cùng endpoint của My Wealth (GET /portfolio/stock-indexes), không gọi thêm API.
// Quy tắc 8: thiếu dữ liệu → "Not available", không bao giờ 0. Edit / Pause / Resume / Stop / Start again dùng luồng
// bot sẵn có (`BotControls`), trạng thái lấy từ backend (quy tắc 6).

type Data = StockIndexPortfolioResponse;
type IndexEntry = Data["indexes"][number];
type StoppedIndex = Data["stopped"][number];
type Rules = NonNullable<IndexEntry["rules"]>;

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

function Breadcrumb({ name }: { name: string }) {
  const t = useTranslations("myWealth.stockIndex.detail");
  return (
    <nav aria-label={t("breadcrumb")} className="text-sm text-ink-2">
      <ol className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0">
        <li>
          <Link href="/portfolio" className="text-ink-2 no-underline hover:underline">
            {t("portfolio")}
          </Link>
        </li>
        <li aria-hidden="true">›</li>
        <li>
          <Link href="/portfolio?tab=wealth" className="text-ink-2 no-underline hover:underline">
            {t("myWealth")}
          </Link>
        </li>
        <li aria-hidden="true">›</li>
        <li aria-current="page" className="min-w-0 truncate font-bold text-ink">
          {name}
        </li>
      </ol>
    </nav>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5"
    >
      <h2 className="m-0 text-base font-extrabold">{title}</h2>
      {children}
    </section>
  );
}

/** "Apple, Alphabet, Amazon and Meta" (tên công ty khi biết, không thì mã). */
function namesList(stocks: readonly { ticker: string }[]): string {
  return new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(
    stocks.map((s) => stockName(s.ticker) ?? s.ticker),
  );
}

function useBuyingText() {
  const t = useTranslations("myWealth.stockIndex.detail.rulesCard");
  return (rules: Rules | null): string | null => {
    if (rules === null) return null;
    const plan = rules.buyPlan;
    if (plan === null) return t("noBuyPlan");
    const amount = formatUsd(plan.amount) ?? plan.amount;
    const when =
      plan.frequency === "weekly"
        ? t("whenWeekly", { day: WEEKDAYS[plan.dayOfWeek ?? 1] ?? "", time: plan.time })
        : plan.frequency === "monthly" && plan.dayOfMonth !== null
          ? t("whenMonthly", { day: plan.dayOfMonth, time: plan.time })
          : t("whenDaily", { time: plan.time });
    const line = t("buying", { amount, when, n: plan.buyCount });
    const reserve = rules.reserve === null ? null : formatUsd(rules.reserve);
    return reserve === null ? line : `${line} · ${t("reserve", { amount: reserve })}`;
  };
}

function useRebalancingText() {
  const t = useTranslations("myWealth.stockIndex.detail.rulesCard");
  return (rules: Rules | null): string | null => {
    if (rules === null) return null;
    switch (rules.rebalanceWhen) {
      case "threshold":
        return rules.thresholdPct === null ? null : t("threshold", { pct: rules.thresholdPct });
      case "schedule":
        return t("schedule", { schedule: rules.schedule ?? "other" });
      case "new_money":
        return t("newMoney");
      case "never":
        return t("never");
    }
  };
}

function WeightsCard({ stocks }: { stocks: IndexEntry["stocks"] }) {
  const t = useTranslations("myWealth.stockIndex.detail");
  const now = nowPcts(stocks);
  return (
    <Card title={t("weights")}>
      <WeightBar stocks={stocks} height="h-3.5" />
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
        {stocks.map((s, i) => {
          const pct = now.get(s.ticker) ?? null;
          return (
            <li key={s.ticker} className="flex items-center justify-between gap-3">
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className={`size-2.5 shrink-0 rounded-sm ${stockColor(i)}`}
                />
                <span className="font-bold">{s.ticker}</span>
              </span>
              <span className="tabular-nums">
                {pct === null ? <MissingValue /> : `${pct.toFixed(1)}%`}
                <span className="text-ink-2"> / {s.targetPct}%</span>
              </span>
            </li>
          );
        })}
      </ul>
      <p className="m-0 text-xs text-ink-2">{t("nowTarget")}</p>
    </Card>
  );
}

function RulesCard({
  idx,
  stopped,
}: {
  idx: Pick<IndexEntry, "botId" | "name" | "state" | "rules" | "stocks">;
  stopped: boolean;
}) {
  const t = useTranslations("myWealth.stockIndex.detail");
  const tl = useTranslations("myWealth.stockIndex.detail.rulesCard");
  const tc = useTranslations("myWealth.stockIndex");
  const rebalancing = useRebalancingText()(idx.rules);
  const buying = useBuyingText()(idx.rules);
  const rows: [string, string | null][] = [
    [tl("choosing"), tl("choosingBody", { count: idx.stocks.length })],
    [tl("rebalancing"), rebalancing],
    [tl("buyingLabel"), buying],
    [tl("stop"), tl("stopBody")],
  ];
  return (
    <Card title={t("rules")}>
      <dl className="m-0 flex flex-col gap-2.5">
        {rows.map(([label, body]) => (
          <div key={label} className="flex flex-col gap-0.5">
            <dt className="text-xs font-extrabold tracking-wide text-ink-2 uppercase">{label}</dt>
            <dd className="m-0 text-sm">{body ?? <MissingValue />}</dd>
          </div>
        ))}
      </dl>
      <BotControls
        bot={{ id: idx.botId, name: idx.name, state: idx.state, strategy: Strategy.rebalancing }}
        controls={stopped ? ["edit", "start"] : ["edit", "pause", "resume", "stop"]}
        refetch={[STOCK_INDEX_PORTFOLIO_KEY]}
        labels={{
          edit: tc("edit"),
          pause: t("pause"),
          resume: t("resume"),
          stop: t("stop"),
          start: tc("startAgain"),
        }}
      />
    </Card>
  );
}

type View = { kind: "running"; idx: IndexEntry } | { kind: "stopped"; idx: StoppedIndex };

function findIndex(data: Data, botId: string): View | null {
  const running = data.indexes.find((i) => i.botId === botId);
  if (running !== undefined) return { kind: "running", idx: running };
  const stopped = data.stopped.find((i) => i.botId === botId);
  return stopped === undefined ? null : { kind: "stopped", idx: stopped };
}

function Detail({ view }: { view: View }) {
  const t = useTranslations("myWealth.stockIndex.detail");
  const ts = useTranslations("myWealth.stockIndex");
  const { idx } = view;
  const stocks = idx.stocks;
  const equal = stocks.length > 0 && stocks.every((s) => s.targetPct === stocks[0]?.targetPct);
  const sub =
    stocks.length === 0 ? null : t(equal ? "subEqual" : "subSet", { names: namesList(stocks) });
  const running = view.kind === "running" ? view.idx : null;
  const plan = idx.rules?.buyPlan ?? null;
  const buysDone = plan?.buysDone ?? null;
  const state = running?.state ?? BotState.stopped;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Breadcrumb name={idx.name} />
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3.5">
          <IndexIcon name={idx.name} muted={running === null} />
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h1 className="m-0 truncate text-2xl font-extrabold">{idx.name}</h1>
              <span className="shrink-0 rounded-full bg-accent-tint px-2.5 py-0.5 text-xs font-extrabold text-accent">
                {t("kind")}
              </span>
              {running === null ? (
                <span className="shrink-0 rounded-full bg-surface-2 px-2.5 py-0.5 text-xs font-extrabold text-ink-2">
                  {ts("stoppedOn", {
                    date:
                      view.kind === "stopped" && view.idx.stoppedAt !== null
                        ? formatDateTime(Date.parse(view.idx.stoppedAt))
                        : "",
                  })}
                </span>
              ) : (
                <StatePill idx={running} />
              )}
            </div>
            {sub === null ? null : <span className="text-sm text-ink-2">{sub}</span>}
          </div>
        </div>
        {running === null ? null : (
          <div className="flex flex-col items-start gap-0.5 sm:items-end">
            <span className="text-3xl font-extrabold tabular-nums">
              <Money value={running.value} />
            </span>
            <span className="text-sm font-bold">
              <ResultWithPct result={running.result} putIn={running.cost} />{" "}
              <span className="font-normal text-ink-2">{t("sinceStart")}</span>
            </span>
          </div>
        )}
      </header>
      {running === null ? null : (
        <dl className="m-0 flex flex-wrap overflow-hidden rounded-tile border border-border bg-surface">
          <StripItem label={ts("putIn")}>
            <Money value={running.cost} />
          </StripItem>
          <StripItem label={t("resultAfterFees")}>
            <Money value={running.result} signed />
          </StripItem>
          <StripItem label={ts("feesPaid")}>
            <Money value={running.feesTotal} />
          </StripItem>
          {buysDone === null || plan === null ? null : (
            <StripItem label={t("buysDone")}>
              {t("buysDoneValue", { done: buysDone, n: plan.buyCount })}
            </StripItem>
          )}
          {running.lastRebalanceAt === null ? null : (
            <StripItem label={t("lastRebalance")}>
              <span className="text-[15px]">
                {formatDateTime(Date.parse(running.lastRebalanceAt))}
              </span>
            </StripItem>
          )}
        </dl>
      )}
      {/* Bản phác: Stocks bên trái, Weights + Rules bên phải. Bảng 9–10 cột không vừa cột 1.7fr dưới 1600px (layout
          test), nên dưới 1600px Stocks chiếm cả hàng và Weights / Rules nằm cạnh nhau bên dưới. */}
      <div className="grid min-w-0 gap-4 min-[1600px]:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <Card title={t("stocks")}>
          <IndexStocksTable
            caption={ts("table.caption", { name: idx.name })}
            stocks={stocks}
            cash={idx.cash}
            {...(view.kind === "stopped" ? { spotNow: true } : {})}
          />
          <p className="m-0 text-xs text-ink-2">
            {view.kind === "stopped" ? ts("table.stoppedSpotNote") : ts("table.note")}
          </p>
        </Card>
        <div className="grid min-w-0 content-start gap-4 md:grid-cols-2 min-[1600px]:grid-cols-1">
          <WeightsCard stocks={stocks} />
          <RulesCard idx={{ ...idx, state }} stopped={running === null} />
        </div>
      </div>
    </div>
  );
}

export function IndexDetailPage({ botId }: { botId: string }) {
  return (
    <Workspace current="portfolio">
      <IndexDetailBody botId={botId} />
    </Workspace>
  );
}

function IndexDetailBody({ botId }: { botId: string }) {
  const t = useTranslations("myWealth.stockIndex.detail");
  const query = useStockIndexPortfolio();
  if (query.isPending)
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-6 w-64" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-80 w-full" />
      </div>
    );
  if (query.isError)
    return (
      <StockIndexError
        onRetry={() => {
          void query.refetch();
        }}
      />
    );
  const view = findIndex(query.data, botId);
  if (view === null)
    return (
      <div className="flex flex-col items-start gap-3 rounded-card border border-border bg-surface p-5">
        <p className="m-0 text-sm">{t("notFound")}</p>
        <Link href="/portfolio?tab=wealth" className="text-sm font-bold">
          {t("backToWealth")}
        </Link>
      </div>
    );
  return <Detail view={view} />;
}
