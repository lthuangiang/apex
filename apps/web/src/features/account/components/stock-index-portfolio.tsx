"use client";

import { dec, type StockIndexPortfolioResponse } from "@drift/shared";
import { DataTable, Skeleton } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { Card } from "@/components/workspace";
import { formatMoney } from "@/lib/format";

import { useStockIndexPortfolio } from "../stock-index-portfolio";

// Stock Index summary trong Portfolio › My Wealth (#632, DEC-413, bảo vệ bởi STOCK_INDEX_PORTFOLIO_ENABLED).
// Quy tắc 8: null → "Not available", không bao giờ "0".

/** "$1,234.56" hoặc null → undefined (caller tự xử lý). */
function usdOrNull(value: string | null | undefined): string | null {
  if (value == null) return null;
  const f = formatMoney(dec(value).abs().toString());
  if (f === null) return null;
  const neg = dec(value).isNegative() && !dec(value).isZero();
  return `${neg ? "−" : ""}$${f}`;
}

function usdSigned(value: string | null | undefined): string | null {
  if (value == null) return null;
  const abs = formatMoney(dec(value).abs().toString());
  if (abs === null) return null;
  const neg = dec(value).isNegative() && !dec(value).isZero();
  const pos = dec(value).isPositive() && !dec(value).isZero();
  return `${neg ? "−" : pos ? "+" : ""}$${abs}`;
}

function MissingValue() {
  const t = useTranslations("myWealth.stockIndex");
  return <span className="text-muted">{t("_pendingReview.notAvailable")}</span>;
}

function Money({ value, signed = false }: { value: string | null; signed?: boolean }) {
  const text = signed ? usdSigned(value) : usdOrNull(value);
  if (text === null) return <MissingValue />;
  if (!signed) return <>{text}</>;
  const tone = dec(value ?? "0").isZero()
    ? "text-ink-2"
    : dec(value ?? "0").isNegative()
      ? "text-neg-ink"
      : "text-pos";
  return <span className={`font-semibold ${tone}`}>{text}</span>;
}

function StateSip({ state }: { state: string }) {
  const t = useTranslations("myWealth.stockIndex");
  const label =
    state === "running"
      ? t("_pendingReview.stateRunning")
      : state === "paused"
        ? t("_pendingReview.statePaused")
        : state === "stopped"
          ? t("_pendingReview.stateStopped")
          : t("_pendingReview.stateDraft");
  const tone =
    state === "running"
      ? "bg-pos-bg text-pos"
      : state === "paused"
        ? "bg-warn-bg text-warn"
        : "bg-surface-2 text-ink-2";
  return (
    <span
      className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-extrabold whitespace-nowrap ${tone}`}
    >
      {label}
    </span>
  );
}

type IndexEntry = StockIndexPortfolioResponse["indexes"][number];
type StockAggregate = StockIndexPortfolioResponse["stocks"][number];

/** Thanh tỉ trọng màu mỗi mã: hue xoay theo index trong danh sách. */
const STOCK_COLORS = [
  "bg-accent",
  "bg-pos",
  "bg-warn",
  "bg-neg",
  "bg-accent/60",
  "bg-pos/60",
  "bg-warn/60",
  "bg-neg/60",
];

function ProportionBar({ stocks }: { stocks: IndexEntry["stocks"] }) {
  return (
    <div className="flex h-2 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
      {stocks.map((s, i) => (
        <div
          key={s.ticker}
          className={`${STOCK_COLORS[i % STOCK_COLORS.length]} first:rounded-l-full last:rounded-r-full`}
          style={{ width: `${String(s.targetPct)}%` }}
        />
      ))}
    </div>
  );
}

function IndexCard({ idx }: { idx: IndexEntry }) {
  const t = useTranslations("myWealth.stockIndex");
  const te = useTranslations("common.errors");
  const tickers = idx.stocks.map((s) => s.ticker).join(" · ");
  return (
    <article
      aria-label={idx.name}
      className="flex flex-col gap-3 rounded-card border border-border bg-surface p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5 min-w-0">
          <strong className="text-[15px] font-extrabold truncate">{idx.name}</strong>
          <span className="text-xs text-muted">{tickers}</span>
        </div>
        <StateSip state={idx.state} />
      </div>
      <ProportionBar stocks={idx.stocks} />
      <div className="grid grid-cols-3 gap-2 text-sm tabular-nums">
        <div className="flex flex-col gap-0.5">
          <span className="text-xs text-muted uppercase tracking-[0.04em]">Value</span>
          <strong>
            <Money value={idx.value} />
          </strong>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-xs text-muted uppercase tracking-[0.04em]">
            {t("_pendingReview.tilePutIn")}
          </span>
          <strong>
            <Money value={idx.cost} />
          </strong>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-xs text-muted uppercase tracking-[0.04em]">
            {t("_pendingReview.tileResult")}
          </span>
          <strong>
            <Money value={idx.result} signed />
          </strong>
        </div>
      </div>
      {idx.nextAction !== null ? (
        <p className="m-0 text-xs text-ink-2">
          {idx.nextAction.type === "rebalance"
            ? t("_pendingReview.nextRebalance", { pct: idx.nextAction.threshold })
            : t("_pendingReview.nextBuy")}
        </p>
      ) : null}
      <Link
        href={`/agent/${idx.botId}`}
        className="self-start flex min-h-tap items-center rounded-control border border-border-input bg-surface px-3 text-sm font-bold text-ink no-underline"
      >
        {t("_pendingReview.openBot")}
      </Link>
    </article>
  );
}

function IndexGrid({ indexes }: { indexes: IndexEntry[] }) {
  const t = useTranslations("myWealth.stockIndex");
  const te = useTranslations("common.errors");
  if (indexes.length === 0) {
    return (
      <section
        aria-labelledby="stock-indexes-empty-title"
        className="flex flex-col items-center gap-2.5 rounded-card border border-border bg-surface px-5 py-9 text-center"
      >
        <h2 id="stock-indexes-empty-title" className="m-0 text-[15px] font-extrabold">
          {t("_pendingReview.noIndexes")}
        </h2>
        <p className="m-0 max-w-[460px] text-[13px] text-ink-2">
          {t("_pendingReview.noIndexesBody")}
        </p>
        <Link
          href="/bots/new/rebalancing"
          className="flex min-h-tap items-center rounded-control bg-accent-tint px-4 text-sm font-bold text-accent-ink no-underline"
        >
          {t("_pendingReview.createIndex")}
        </Link>
      </section>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-lg font-extrabold">{t("_pendingReview.sectionTitle")}</h2>
        <Link
          href="/bots/new/rebalancing"
          className="flex min-h-tap items-center rounded-control border border-border-input bg-surface px-3 text-sm font-bold text-ink no-underline"
        >
          {t("_pendingReview.createIndex")}
        </Link>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        {indexes.map((idx) => (
          <IndexCard key={idx.botId} idx={idx} />
        ))}
      </div>
      <p className="m-0 text-xs text-muted">{t("_pendingReview.priceNote")}</p>
    </div>
  );
}

function StocksTable({ stocks }: { stocks: StockAggregate[] }) {
  const t = useTranslations("myWealth.stockIndex");
  const te = useTranslations("common.errors");
  return (
    <div className="flex flex-col gap-3 rounded-card border border-border bg-surface p-5">
      <h2 className="m-0 text-lg font-extrabold">{t("_pendingReview.stocksTableTitle")}</h2>
      <DataTable
        caption={t("_pendingReview.stocksTableTitle")}
        label={t("_pendingReview.stocksTableTitle")}
        status={stocks.length === 0 ? "empty" : "ready"}
        empty={{ title: t("_pendingReview.noIndexes") }}
        error={{ title: te("generic") }}
        rows={stocks}
        getRowKey={(s) => s.ticker}
        columns={[
          {
            key: "stock",
            header: t("_pendingReview.colStock"),
            cell: (s) => (
              <div className="flex flex-col">
                <strong>{s.ticker}</strong>
                <span className="text-xs text-muted">{s.name}</span>
              </div>
            ),
          },
          {
            key: "in",
            header: t("_pendingReview.colIn"),
            cell: (s) => (
              <div className="flex flex-wrap gap-1">
                {s.inIndexes.map((n) => (
                  <span
                    key={n}
                    className="inline-flex rounded-full bg-surface-2 px-2 py-0.5 text-xs font-semibold text-ink-2 whitespace-nowrap"
                  >
                    {n}
                  </span>
                ))}
              </div>
            ),
          },
          {
            key: "qty",
            header: t("_pendingReview.colQty"),
            numeric: true,
            cell: (s) => <span className="tabular-nums">{s.quantity}</span>,
          },
          {
            key: "price",
            header: t("_pendingReview.colPrice"),
            numeric: true,
            cell: (s) => <Money value={s.price} />,
          },
          {
            key: "value",
            header: t("_pendingReview.colValue"),
            numeric: true,
            cell: (s) => <Money value={s.value} />,
          },
          {
            key: "avgCost",
            header: t("_pendingReview.colAvgCost"),
            numeric: true,
            cell: (s) => <Money value={s.avgCost} />,
          },
          {
            key: "result",
            header: t("_pendingReview.colResult"),
            numeric: true,
            cell: (s) => <Money value={s.result} signed />,
          },
          {
            key: "share",
            header: t("_pendingReview.colShare"),
            numeric: true,
            cell: (s) =>
              s.sharePct === null ? (
                <MissingValue />
              ) : (
                <span className="tabular-nums">{`${String(Math.round(s.sharePct))}%`}</span>
              ),
          },
        ]}
      />
      <p className="m-0 text-xs text-muted">{t("_pendingReview.stocksNote")}</p>
    </div>
  );
}

function WhereSidebar() {
  const t = useTranslations("myWealth.stockIndex");
  return (
    <Card title={t("_pendingReview.whereTitle")}>
      <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
        {(
          [
            "_pendingReview.whereSpot",
            "_pendingReview.whereOrders",
            "_pendingReview.whereBotAgent",
            "_pendingReview.whereStrategyLab",
          ] as const
        ).map((key) => (
          <li key={key} className="text-ink-2">
            {t(key)}
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-1.5">
        <p className="m-0 text-sm font-extrabold">{t("_pendingReview.shareTitle")}</p>
        <button
          type="button"
          disabled
          className="flex min-h-tap cursor-not-allowed items-center justify-between rounded-control border border-border-input bg-surface px-4 text-sm font-bold text-ink-2 opacity-60"
        >
          <span>{t("_pendingReview.shareCard")}</span>
          <span className="text-xs font-normal text-muted">
            {t("_pendingReview.shareComingSoon")}
          </span>
        </button>
      </div>
    </Card>
  );
}

function SummaryTile({
  total,
  count,
}: {
  total: StockIndexPortfolioResponse["total"];
  count: number;
}) {
  const t = useTranslations("myWealth.stockIndex");
  return (
    <section
      aria-label={t("_pendingReview.tileName")}
      className="flex min-w-0 flex-col gap-1 rounded-tile border border-border bg-surface p-4"
    >
      <span className="text-xs font-extrabold tracking-[0.04em] uppercase text-muted">
        {t("_pendingReview.tileName")}
      </span>
      <strong className="text-[26px] leading-tight font-extrabold tabular-nums">
        <Money value={total.value} />
      </strong>
      <span className="text-xs text-ink-2">
        {t("_pendingReview.tileIndexes", { n: count })} · {t("_pendingReview.tileHint")}
      </span>
      <div className="mt-1 flex gap-3 text-sm tabular-nums">
        <span>
          <span className="text-xs text-muted">{t("_pendingReview.tilePutIn")} </span>
          <Money value={total.cost} />
        </span>
        <span>
          <span className="text-xs text-muted">{t("_pendingReview.tileResult")} </span>
          <Money value={total.result} signed />
        </span>
      </div>
    </section>
  );
}

/**
 * Khối "Stock Indexes" trong tab My Wealth (#632, DEC-413).
 * Bảo vệ bởi STOCK_INDEX_PORTFOLIO_ENABLED (feature flag mặc định false).
 */
export function StockIndexPortfolioView() {
  const t = useTranslations("myWealth.stockIndex");
  const te = useTranslations("common.errors");
  const q = useStockIndexPortfolio();

  if (q.isPending) {
    return (
      <div aria-busy="true" className="flex flex-col gap-3">
        <Skeleton className="h-[80px]" />
        <div className="grid gap-4 md:grid-cols-2">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-[200px]" />
          ))}
        </div>
      </div>
    );
  }

  if (q.isError) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-surface p-5"
      >
        <p className="m-0 text-sm font-semibold">{t("_pendingReview.errorTitle")}</p>
        <button
          type="button"
          onClick={() => {
            void q.refetch();
          }}
          className="flex min-h-tap items-center rounded-control bg-accent-tint px-4 text-sm font-bold text-accent-ink"
        >
          {te("retry")}
        </button>
      </div>
    );
  }

  const data = q.data;
  if (data.indexes.length === 0) {
    return <IndexGrid indexes={[]} />;
  }

  return (
    <div className="flex flex-col gap-5">
      <SummaryTile total={data.total} count={data.indexes.length} />
      <div className="flex flex-wrap items-start gap-5">
        <div className="flex min-w-0 flex-[1.6_1_480px] flex-col gap-5">
          <IndexGrid indexes={data.indexes} />
          <StocksTable stocks={data.stocks} />
        </div>
        <div className="flex min-w-0 flex-[1_1_300px] flex-col gap-5">
          <WhereSidebar />
        </div>
      </div>
    </div>
  );
}
