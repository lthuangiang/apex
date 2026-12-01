"use client";

import { dec, type StockIndexPortfolioResponse } from "@drift/shared";
import { DataTable, Skeleton } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { Card } from "@/components/workspace";
import { formatAmount, formatMoney } from "@/lib/format";

import { WealthTile } from "./wealth-tile";

// Stock Index trong Portfolio › My Wealth (#632, DEC-413; bản phác wealth-v2 màn 12, người dùng đã duyệt).
// Quy tắc 8: null → "Not available", không bao giờ "0". Câu chữ lấy từ bản phác nằm trong `myWealth.stockIndex.*`;
// câu chữ bản phác không có (trạng thái lỗi, rỗng, nhãn trạng thái khác Running) vẫn ở `_pendingReview`.

type Data = StockIndexPortfolioResponse;
type IndexEntry = Data["indexes"][number];
type StockAggregate = Data["stocks"][number];

/** "$1,234.56" / "−$1.69"; `signed` thêm "+" cho số dương. null → null. */
function usd(value: string | null | undefined, signed = false): string | null {
  if (value == null) return null;
  const abs = formatMoney(dec(value).abs().toString());
  if (abs === null) return null;
  const neg = dec(value).isNegative() && !dec(value).isZero();
  const pos = dec(value).isPositive() && !dec(value).isZero();
  return `${neg ? "−" : signed && pos ? "+" : ""}$${abs}`;
}

function MissingValue() {
  const t = useTranslations("myWealth.stockIndex");
  return <span className="text-muted">{t("_pendingReview.notAvailable")}</span>;
}

function Money({ value, signed = false }: { value: string | null; signed?: boolean }) {
  const text = usd(value, signed);
  if (text === null) return <MissingValue />;
  if (!signed) return <>{text}</>;
  const tone = dec(value ?? "0").isZero()
    ? "text-ink-2"
    : dec(value ?? "0").isNegative()
      ? "text-neg-ink"
      : "text-pos";
  return <span className={tone}>{text}</span>;
}

/** "Mon, Dec 7" cho lần mua kế tiếp (cùng múi giờ mặc định với `formatDate`). */
function buyDay(ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(new Date(ms));
}

function StatePill({ state }: { state: string }) {
  const t = useTranslations("myWealth.stockIndex");
  const label =
    state === "running"
      ? t("stateRunning")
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
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-extrabold whitespace-nowrap ${tone}`}
    >
      {state === "running" ? <span aria-hidden="true">●</span> : null}
      {label}
    </span>
  );
}

/** Màu từng mã trong thanh tỉ trọng (xanh, lục, cam, tím… như bản phác; chỉ dùng token). */
const STOCK_COLORS = [
  "bg-accent",
  "bg-lvl-uncommon",
  "bg-warn-bar",
  "bg-lvl-superrare",
  "bg-arch-core",
  "bg-lvl-common",
  "bg-arch-int",
  "bg-mh-vol-2",
];

function ProportionBar({ stocks }: { stocks: IndexEntry["stocks"] }) {
  return (
    <div className="flex h-3 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
      {stocks.map((s, i) => (
        <div
          key={s.ticker}
          className={STOCK_COLORS[i % STOCK_COLORS.length] ?? ""}
          style={{ width: `${String(s.targetPct)}%` }}
        />
      ))}
    </div>
  );
}

/** Dòng phụ dưới tên index: "GOOGL · AMZN · META · AAPL · rebalance at 5 points" / "… · buy 3 of 5". */
function indexSubtitle(t: ReturnType<typeof useTranslations>, idx: IndexEntry): string {
  const parts = idx.stocks.map((s) => s.ticker);
  const a = idx.nextAction;
  if (a?.type === "rebalance") parts.push(t("rebalanceAt", { pct: a.threshold }));
  if (a?.type === "buy")
    parts.push(t("buyOf", { freq: a.frequency, k: a.buyNumber, n: a.buyCount }));
  return parts.join(" · ");
}

function IndexCard({ idx }: { idx: IndexEntry }) {
  const t = useTranslations("myWealth.stockIndex");
  const a = idx.nextAction;
  const next =
    a === null
      ? null
      : a.type === "rebalance"
        ? t("nextCheck", { pct: a.threshold })
        : t("nextBuy", { day: buyDay(a.at), amount: formatMoney(a.amount) ?? a.amount });
  return (
    <article
      aria-label={idx.name}
      className="flex min-w-0 flex-col gap-2.5 rounded-card border border-border bg-surface p-5"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="m-0 truncate text-lg font-extrabold">{idx.name}</h3>
          <span className="text-xs text-ink-2">{indexSubtitle(t, idx)}</span>
        </div>
        <StatePill state={idx.state} />
      </div>
      <ProportionBar stocks={idx.stocks} />
      <dl className="m-0 flex flex-wrap items-end justify-between gap-3 tabular-nums">
        <div className="flex flex-col">
          <dt className="text-xs text-ink-2">{t("value")}</dt>
          <dd className="m-0 text-xl font-extrabold">
            <Money value={idx.value} />
          </dd>
        </div>
        <div className="flex flex-col">
          <dt className="text-xs text-ink-2">{t("putIn")}</dt>
          <dd className="m-0 text-xl font-extrabold">
            <Money value={idx.cost} />
          </dd>
        </div>
        <div className="flex flex-col text-right">
          <dt className="text-xs text-ink-2">{t("result")}</dt>
          <dd className="m-0 text-xl font-extrabold">
            <Money value={idx.result} signed />
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-ink-2">{next}</span>
        <Link
          href={`/agent/${idx.botId}`}
          aria-label={`${t("open")} ${idx.name}`}
          className="flex min-h-tap items-center rounded-control border border-border-input bg-surface px-4 text-sm font-bold text-ink no-underline"
        >
          {t("open")}
        </Link>
      </div>
    </article>
  );
}

function CreateIndexLink() {
  const t = useTranslations("myWealth.stockIndex");
  return (
    <Link
      href="/stock-index/new"
      className="flex min-h-tap items-center rounded-control bg-accent px-4 text-sm font-bold text-surface no-underline"
    >
      {t("createIndex")}
    </Link>
  );
}

function StocksTable({ stocks }: { stocks: StockAggregate[] }) {
  const t = useTranslations("myWealth.stockIndex");
  const te = useTranslations("common.errors");
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-lg font-extrabold">{t("stocksTitle")}</h2>
        <span className="text-xs text-ink-2">{t("lookThrough")}</span>
      </div>
      <DataTable
        caption={t("stocksTitle")}
        label={t("stocksTitle")}
        status={stocks.length === 0 ? "empty" : "ready"}
        empty={{ title: t("_pendingReview.noIndexes") }}
        error={{ title: te("generic") }}
        rows={stocks}
        getRowKey={(s) => s.ticker}
        columns={[
          {
            key: "stock",
            header: t("cols.stock"),
            cell: (s) => <strong title={s.name}>{s.ticker}</strong>,
          },
          {
            key: "in",
            header: t("cols.in"),
            numeric: true,
            // Ô hẹp, cho xuống dòng như bản phác ("GAFA, AI leaders") để bảng đủ chỗ cho cột Share.
            cell: (s) => (
              <span className="inline-block max-w-[84px] text-xs whitespace-normal text-ink-2">
                {s.inIndexes.join(", ")}
              </span>
            ),
          },
          {
            key: "qty",
            header: t("cols.quantity"),
            numeric: true,
            cell: (s) => {
              const f = formatAmount(s.quantity, 3);
              if (f === null) return <MissingValue />;
              return f.full === null ? <>{f.text}</> : <span title={f.full}>{f.text}</span>;
            },
          },
          {
            key: "price",
            header: t("cols.price"),
            numeric: true,
            cell: (s) => <Money value={s.price} />,
          },
          {
            key: "value",
            header: t("cols.value"),
            numeric: true,
            cell: (s) => <Money value={s.value} />,
          },
          {
            key: "avgCost",
            header: t("cols.avgCost"),
            numeric: true,
            cell: (s) => <Money value={s.avgCost} />,
          },
          {
            key: "result",
            header: t("cols.result"),
            numeric: true,
            cell: (s) => <Money value={s.result} signed />,
          },
          {
            key: "share",
            header: t("cols.share"),
            numeric: true,
            cell: (s) =>
              s.sharePct === null ? <MissingValue /> : <>{`${s.sharePct.toFixed(1)}%`}</>,
          },
        ]}
      />
      <p className="m-0 text-xs text-ink-2">{t("stocksNote")}</p>
    </div>
  );
}

/**
 * "Where it also shows": chỉ giữ những chỗ đã có thật. Bản phác còn hai dòng Overview và Telegram, nhưng Overview chưa
 * có dòng Stock Index và Telegram chưa gửi "buy done / order reduced / rebalanced" → không ghi (quy tắc 8).
 */
function WhereCard() {
  const t = useTranslations("myWealth.stockIndex");
  const rows = [
    { key: "agent", tone: "bg-accent-tint text-accent-ink" },
    { key: "spot", tone: "bg-surface-2 text-ink-2" },
  ] as const;
  return (
    <Card title={t("where.title")}>
      <ul className="m-0 flex list-none flex-col p-0">
        {rows.map((r) => (
          <li
            key={r.key}
            className="flex items-center justify-between gap-3 border-t border-border py-2.5 first:border-t-0"
          >
            <div className="flex min-w-0 flex-col">
              <strong className="text-sm">{t(`where.${r.key}.title`)}</strong>
              <span className="text-xs text-ink-2">{t(`where.${r.key}.body`)}</span>
            </div>
            <span
              className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-extrabold whitespace-nowrap ${r.tone}`}
            >
              {t(`where.${r.key}.tag`)}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** "Share your index": chưa có tính năng tạo thẻ chia sẻ → nút khoá kèm "Coming soon" (không giả vờ chạy được). */
function ShareCard() {
  const t = useTranslations("myWealth.stockIndex");
  return (
    <section
      aria-labelledby="stock-index-share-title"
      className="flex flex-col gap-2 rounded-card border border-accent-tint bg-accent-tint p-5"
    >
      <h2 id="stock-index-share-title" className="m-0 text-lg font-extrabold">
        {t("share.title")}
      </h2>
      <p className="m-0 text-sm text-ink-2">{t("share.body")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled
          className="flex min-h-tap cursor-not-allowed items-center rounded-control border border-border-input bg-surface px-4 text-sm font-bold text-ink-2"
        >
          {t("share.button")}
        </button>
        <span className="text-xs text-ink-2">{t("_pendingReview.shareComingSoon")}</span>
      </div>
    </section>
  );
}

/**
 * Ba ô đầu hàng của My Wealth khi người dùng có index: Stock indexes (ô tối), Put in, Result (sau phí).
 * Người gọi đặt chúng chung một hàng với ô "On SoDEX Wealth".
 */
export function StockIndexTiles({ data }: { data: Data }) {
  const t = useTranslations("myWealth.stockIndex");
  const fees = usd(data.total.feesTotal);
  return (
    <>
      <WealthTile
        hero
        label={t("tiles.indexes")}
        value={<Money value={data.total.value} />}
        hint={t("tiles.indexesHint", { n: data.indexes.length })}
      />
      <WealthTile label={t("putIn")} value={<Money value={data.total.cost} />} />
      <WealthTile
        label={t("result")}
        value={<Money value={data.total.result} signed />}
        hint={fees === null ? undefined : t("tiles.afterFees", { fees })}
      />
    </>
  );
}

/** Khối "Your stock indexes": thẻ từng index, bảng look-through, cột phải Where / Share. */
export function StockIndexSection({ data }: { data: Data }) {
  const t = useTranslations("myWealth.stockIndex");
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="m-0 text-lg font-extrabold">{t("sectionTitle")}</h2>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs text-ink-2">{t("priceNote")}</span>
          <CreateIndexLink />
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        {data.indexes.map((idx) => (
          <IndexCard key={idx.botId} idx={idx} />
        ))}
      </div>
      <div className="flex flex-wrap items-start gap-5">
        <div className="flex min-w-0 flex-[1.8_1_520px] flex-col">
          <StocksTable stocks={data.stocks} />
        </div>
        <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-5">
          <WhereCard />
          <ShareCard />
        </div>
      </div>
    </div>
  );
}

/** Chưa có index nào: thẻ nhỏ mời tạo index (đặt dưới phần Wealth). */
export function StockIndexEmpty() {
  const t = useTranslations("myWealth.stockIndex");
  return (
    <section
      aria-labelledby="stock-indexes-empty-title"
      className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-surface p-5"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id="stock-indexes-empty-title" className="m-0 text-[15px] font-extrabold">
          {t("_pendingReview.noIndexes")}
        </h2>
        <p className="m-0 text-[13px] text-ink-2">{t("_pendingReview.noIndexesBody")}</p>
      </div>
      <CreateIndexLink />
    </section>
  );
}

export function StockIndexError({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations("myWealth.stockIndex");
  const te = useTranslations("common.errors");
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-surface p-5"
    >
      <p className="m-0 text-sm font-semibold">{t("_pendingReview.errorTitle")}</p>
      <button
        type="button"
        onClick={onRetry}
        className="flex min-h-tap items-center rounded-control bg-accent-tint px-4 text-sm font-bold text-accent-ink"
      >
        {te("retry")}
      </button>
    </div>
  );
}

export function StockIndexSkeleton() {
  return (
    <div aria-busy="true" className="grid gap-4 md:grid-cols-2">
      {[0, 1].map((i) => (
        <Skeleton key={i} className="h-[200px]" />
      ))}
    </div>
  );
}
