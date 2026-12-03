"use client";

import { BotState, type StockIndexPortfolioResponse, Strategy } from "@drift/shared";
import { DataTable, Skeleton, StatusPill } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

// Import thẳng (không qua index của bots): index kéo theo màn Edit → Portfolio, thành vòng import.
import { BotControls } from "@/features/bots/components/bot-controls";
import { formatDate, formatQuantity, formatUsd, moneySign } from "@/lib/format";

import { STOCK_INDEX_PORTFOLIO_KEY } from "../stock-index-portfolio";
import { initials, nowPcts, resultPct, stockName, stockResult } from "../stock-index-view";

// Stock Index trong Portfolio › My Wealth v3 (#641, DEC-417; bản phác `docs/mockups/my-wealth-v3/` màn A, người dùng đã
// duyệt). Quy tắc 8: null → "Not available", không bao giờ "0". Câu bản phác không có nằm ở key thường và có tên trong
// danh sách `_pendingReview` cấp cao nhất chờ PM duyệt.
// DEC-414 / DEC-417: `indexes` chỉ gồm bot đang được theo dõi (vào tổng); bot đã dừng đi riêng ở `stopped`, có bảng từng
// mã lúc dừng + "In your Spot now" (số dư Spot thật), không vào tổng.

type Data = StockIndexPortfolioResponse;
type IndexEntry = Data["indexes"][number];
type StoppedIndex = Data["stopped"][number];
type Rules = NonNullable<IndexEntry["rules"]>;
type Holding = IndexEntry["stocks"][number] & {
  spotNow?: string | null;
  belowMinOrder?: boolean | null;
};

/** "$1,234.56" / "−$1.69"; dấu xét sau khi làm tròn (#634). */
const usd = formatUsd;

export function MissingValue() {
  const t = useTranslations("myWealth.stockIndex");
  return <span className="text-muted">{t("notAvailable")}</span>;
}

export function Money({ value, signed = false }: { value: string | null; signed?: boolean }) {
  const text = usd(value, signed);
  if (text === null) return <MissingValue />;
  if (!signed) return <>{text}</>;
  const sign = moneySign(value ?? "0");
  const tone = sign === 0 ? "text-ink-2" : sign < 0 ? "text-neg-ink" : "text-pos";
  return <span className={tone}>{text}</span>;
}

function Quantity({ value }: { value: string | null }) {
  const f = formatQuantity(value);
  if (f === null) return <MissingValue />;
  return f.full === null ? <>{f.text}</> : <span title={f.full}>{f.text}</span>;
}

/** "+$0.43 · +1.7%": kết quả kèm % trên số đã bỏ vào (khi tính được). */
export function ResultWithPct({ result, putIn }: { result: string | null; putIn: string | null }) {
  const pct = resultPct(result, putIn);
  const text = usd(result, true);
  if (text === null) return <MissingValue />;
  const sign = moneySign(result ?? "0");
  const tone = sign === 0 ? "text-ink-2" : sign < 0 ? "text-neg-ink" : "text-pos";
  const pctText =
    pct === null ? null : `${pct > 0 ? "+" : pct < 0 ? "−" : ""}${Math.abs(pct).toFixed(1)}%`;
  return <span className={tone}>{pctText === null ? text : `${text} · ${pctText}`}</span>;
}

/** "Mon 09:00" theo múi giờ của kế hoạch mua (cùng giờ người dùng đặt). */
function weekdayTime(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(new Date(ms));
}

const DEFAULT_TZ = "Asia/Ho_Chi_Minh";

/** Nhãn trạng thái chung của bot (`states.*`); "Selling…" khi backend báo `selling` (quy tắc 6). */
export function StatePill({ idx }: { idx: Pick<IndexEntry, "state" | "selling"> }) {
  const t = useTranslations("states");
  const label = idx.state === BotState.stopping && idx.selling ? t("selling") : t(idx.state);
  return <StatusPill state={idx.state} label={label} className="shrink-0 whitespace-nowrap" />;
}

/** Màu từng mã trong thanh tỉ trọng và ô màu của bảng (chỉ dùng token). */
export const STOCK_COLORS = [
  "bg-accent",
  "bg-lvl-uncommon",
  "bg-warn-bar",
  "bg-lvl-superrare",
  "bg-arch-core",
  "bg-lvl-common",
  "bg-arch-int",
  "bg-mh-vol-2",
];
export const stockColor = (i: number) => STOCK_COLORS[i % STOCK_COLORS.length] ?? "";

/** Thanh tỉ trọng: theo "Now" khi tính được, không thì theo mục tiêu. */
export function WeightBar({
  stocks,
  height = "h-3",
}: {
  stocks: readonly Holding[];
  height?: string;
}) {
  const now = nowPcts(stocks);
  const useNow = stocks.every((s) => now.get(s.ticker) != null);
  return (
    <div
      className={`flex ${height} w-full overflow-hidden rounded-full bg-surface-2`}
      aria-hidden="true"
    >
      {stocks.map((s, i) => (
        <div
          key={s.ticker}
          className={stockColor(i)}
          style={{ width: `${String(useNow ? (now.get(s.ticker) ?? 0) : s.targetPct)}%` }}
        />
      ))}
    </div>
  );
}

/** Dòng quy tắc dưới tên index: cách rebalance · kế hoạch mua (khi có). */
export function useRulesLine() {
  const t = useTranslations("myWealth.stockIndex.rules");
  return (rules: Rules | null, next: IndexEntry["nextAction"]): string | null => {
    if (rules === null) return null;
    const parts: string[] = [];
    if (rules.rebalanceWhen === "threshold" && rules.thresholdPct !== null)
      parts.push(t("threshold", { pct: rules.thresholdPct }));
    else if (rules.rebalanceWhen === "schedule")
      parts.push(t("schedule", { schedule: rules.schedule ?? "other" }));
    else if (rules.rebalanceWhen === "new_money") parts.push(t("newMoney"));
    else if (rules.rebalanceWhen === "never") parts.push(t("never"));
    const plan = rules.buyPlan;
    if (plan !== null) {
      const amount = usd(plan.amount) ?? plan.amount;
      if (next?.type === "buy")
        parts.push(
          t("buyNext", {
            amount,
            freq: plan.frequency,
            k: next.buyNumber,
            n: next.buyCount,
            when: weekdayTime(next.at, plan.timeZone),
          }),
        );
      else if (plan.buysDone !== null)
        parts.push(
          t("buyProgress", {
            amount,
            freq: plan.frequency,
            done: plan.buysDone,
            n: plan.buyCount,
          }),
        );
    }
    return parts.length === 0 ? null : parts.join(" · ");
  };
}

type Row = { kind: "stock"; i: number; s: Holding } | { kind: "cash"; cash: string | null };

/**
 * Bảng thành phần của một index (#641; trang chi tiết index #642 dùng lại): #, Stock, Price, Target, Now (thanh + vạch
 * mục tiêu), Shares, Value, Avg cost, Result, (index đã dừng) In your Spot now, rồi dòng "Cash in the bot".
 */
export function IndexStocksTable({
  caption,
  stocks,
  cash,
  spotNow = false,
}: {
  caption: string;
  stocks: readonly Holding[];
  cash: string | null;
  /** Thêm cột "In your Spot now" (index đã dừng, DEC-417). */
  spotNow?: boolean;
}) {
  const t = useTranslations("myWealth.stockIndex");
  const te = useTranslations("common.errors");
  const now = nowPcts(stocks);
  const rows: Row[] = [
    ...stocks.map((s, i): Row => ({ kind: "stock", i, s })),
    { kind: "cash", cash },
  ];
  const stockCell = (r: Row, f: (s: Holding, i: number) => ReactNode) =>
    r.kind === "stock" ? f(r.s, r.i) : null;
  return (
    <DataTable
      caption={caption}
      label={caption}
      status={stocks.length === 0 ? "empty" : "ready"}
      empty={{ title: t("noStocks") }}
      error={{ title: te("generic") }}
      rows={rows}
      getRowKey={(r) => (r.kind === "stock" ? r.s.ticker : "cash")}
      columns={[
        {
          key: "n",
          header: t("table.n"),
          cell: (r) => stockCell(r, (_s, i) => <span className="text-ink-2">{i + 1}</span>),
        },
        {
          key: "stock",
          header: t("table.stock"),
          cell: (r) =>
            r.kind === "cash" ? (
              <span className="text-ink-2">{t("table.cash")}</span>
            ) : (
              <div className="flex items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className={`size-6 shrink-0 rounded-[8px] ${stockColor(r.i)}`}
                />
                <div className="flex flex-col">
                  <strong>{r.s.ticker}</strong>
                  {stockName(r.s.ticker) === null ? null : (
                    <span className="text-xs text-ink-2">{stockName(r.s.ticker)}</span>
                  )}
                </div>
              </div>
            ),
        },
        {
          key: "price",
          header: t("table.price"),
          numeric: true,
          cell: (r) => stockCell(r, (s) => <Money value={s.price} />),
        },
        {
          key: "target",
          header: t("table.target"),
          numeric: true,
          cell: (r) => stockCell(r, (s) => `${String(s.targetPct)}%`),
        },
        {
          key: "now",
          header: t("table.now"),
          numeric: true,
          cell: (r) =>
            stockCell(r, (s, i) => {
              const pct = now.get(s.ticker) ?? null;
              if (pct === null) return <MissingValue />;
              return (
                <span className="inline-flex items-center justify-end gap-2">
                  {`${pct.toFixed(1)}%`}
                  <span
                    aria-hidden="true"
                    className="relative inline-block h-2 w-[72px] overflow-visible rounded-full bg-surface-2"
                  >
                    <span
                      className={`absolute inset-y-0 left-0 rounded-full ${stockColor(i)}`}
                      style={{ width: `${String(Math.min(pct, 100))}%` }}
                    />
                    <span
                      className="absolute -inset-y-0.5 w-0.5 bg-ink"
                      style={{ left: `${String(Math.min(s.targetPct, 100))}%` }}
                    />
                  </span>
                </span>
              );
            }),
        },
        {
          key: "shares",
          header: t("table.shares"),
          numeric: true,
          cell: (r) => stockCell(r, (s) => <Quantity value={s.holding} />),
        },
        {
          key: "value",
          header: t("table.value"),
          numeric: true,
          cell: (r) => (r.kind === "cash" ? <Money value={r.cash} /> : <Money value={r.s.value} />),
        },
        {
          key: "avgCost",
          header: t("table.avgCost"),
          numeric: true,
          cell: (r) => stockCell(r, (s) => <Money value={s.avgCost} />),
        },
        {
          key: "result",
          header: t("table.result"),
          numeric: true,
          cell: (r) => stockCell(r, (s) => <Money value={stockResult(s)} signed />),
        },
        ...(spotNow
          ? [
              {
                key: "spotNow",
                header: t("table.spotNow"),
                numeric: true,
                cell: (r: Row) =>
                  stockCell(r, (s) => (
                    <div className="flex flex-col items-end">
                      <Quantity value={s.spotNow ?? null} />
                      {/* #647: số lẻ dưới mức lệnh tối thiểu SoDEX không bán được. */}
                      {s.belowMinOrder === true ? (
                        <span className="text-xs text-ink-2">{t("table.belowMin")}</span>
                      ) : null}
                    </div>
                  )),
              },
            ]
          : []),
      ]}
    />
  );
}

export function IndexIcon({ name, muted = false }: { name: string; muted?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`grid size-11 shrink-0 place-items-center rounded-[12px] text-sm font-extrabold text-surface ${muted ? "bg-muted" : "bg-accent"}`}
    >
      {initials(name)}
    </span>
  );
}

const linkClass =
  "flex min-h-tap items-center justify-center rounded-control border border-border-input bg-surface px-4 text-sm font-bold text-ink no-underline";

export function StripItem({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-[140px] flex-1 flex-col gap-0.5 border-border px-4 py-3 [&:not(:first-child)]:border-l">
      <dt className="text-xs font-extrabold tracking-wide text-ink-2 uppercase">{label}</dt>
      <dd className="m-0 text-lg font-extrabold tabular-nums">{children}</dd>
    </div>
  );
}

function nextText(t: ReturnType<typeof useTranslations>, idx: IndexEntry): string | null {
  const a = idx.nextAction;
  if (a === null) return null;
  if (a.type === "rebalance") return t("next.rebalance", { pct: a.threshold });
  const tz = idx.rules?.buyPlan?.timeZone ?? DEFAULT_TZ;
  return t("next.buy", { amount: usd(a.amount) ?? a.amount, when: weekdayTime(a.at, tz) });
}

/** Tên index: mở trang chi tiết khi người gọi có `detailHref` (#642), không thì chữ thường. */
function IndexName({ name, href }: { name: string; href: string | null }) {
  const cls = "m-0 truncate text-lg font-extrabold";
  return (
    <h3 className={cls}>
      {href === null ? (
        name
      ) : (
        <Link href={href} className="text-ink no-underline hover:underline">
          {name}
        </Link>
      )}
    </h3>
  );
}

function IndexCard({ idx }: { idx: IndexEntry }) {
  const t = useTranslations("myWealth.stockIndex");
  const rulesLine = useRulesLine()(idx.rules, idx.nextAction);
  const next = nextText(t, idx);
  return (
    <article
      aria-label={idx.name}
      className="flex min-w-0 flex-col gap-3.5 rounded-card border border-border bg-surface p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3.5">
          <IndexIcon name={idx.name} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <IndexName name={idx.name} href={`/portfolio/indexes/${idx.botId}`} />
              <StatePill idx={idx} />
            </div>
            {rulesLine === null ? null : <span className="text-xs text-ink-2">{rulesLine}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <BotControls
            bot={{
              id: idx.botId,
              name: idx.name,
              state: idx.state,
              strategy: Strategy.rebalancing,
            }}
            controls={["edit"]}
            refetch={[STOCK_INDEX_PORTFOLIO_KEY]}
            labels={{ edit: t("edit") }}
          />
          <Link
            href={`/agent/${idx.botId}`}
            aria-label={`${t("openBot")} ${idx.name}`}
            className={linkClass}
          >
            {t("openBot")}
          </Link>
        </div>
      </div>
      <dl className="m-0 flex flex-wrap overflow-hidden rounded-tile border border-border">
        <StripItem label={t("value")}>
          <Money value={idx.value} />
        </StripItem>
        <StripItem label={t("putIn")}>
          <Money value={idx.cost} />
        </StripItem>
        <StripItem label={t("result")}>
          <ResultWithPct result={idx.result} putIn={idx.cost} />
        </StripItem>
        <StripItem label={t("feesPaid")}>
          <Money value={idx.feesTotal} />
        </StripItem>
        <StripItem label={t("nextLabel")}>
          <span className="text-[15px]">{next ?? <MissingValue />}</span>
        </StripItem>
      </dl>
      <WeightBar stocks={idx.stocks} />
      <IndexStocksTable
        caption={t("table.caption", { name: idx.name })}
        stocks={idx.stocks}
        cash={idx.cash}
      />
      <p className="m-0 text-xs text-ink-2">{t("table.note")}</p>
    </article>
  );
}

function StoppedCard({ idx }: { idx: StoppedIndex }) {
  const t = useTranslations("myWealth.stockIndex");
  const ts = useTranslations("states");
  const when =
    idx.stoppedAt === null
      ? ts("stopped")
      : t("stoppedOn", { date: formatDate(Date.parse(idx.stoppedAt)) });
  const sold = idx.holdingsAtStop === 0;
  return (
    <article
      aria-label={idx.name}
      className="flex min-w-0 flex-col gap-3.5 rounded-card border border-border bg-surface p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3.5">
          <IndexIcon name={idx.name} muted />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <IndexName name={idx.name} href={`/portfolio/indexes/${idx.botId}`} />
              <span className="shrink-0 rounded-full bg-surface-2 px-2.5 py-0.5 text-xs font-extrabold whitespace-nowrap text-ink-2">
                {sold ? `${when} · ${t("sold")}` : when}
              </span>
            </div>
            <span className="text-xs text-ink-2">
              {sold ? t("stoppedSoldBody") : t("stoppedBody")}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <BotControls
            bot={{
              id: idx.botId,
              name: idx.name,
              state: BotState.stopped,
              strategy: Strategy.rebalancing,
            }}
            controls={["start"]}
            refetch={[STOCK_INDEX_PORTFOLIO_KEY]}
            labels={{ start: t("startAgain") }}
          />
          <Link
            href={`/agent/${idx.botId}`}
            aria-label={`${t("openBot")} ${idx.name}`}
            className={linkClass}
          >
            {t("openBot")}
          </Link>
        </div>
      </div>
      <IndexStocksTable
        caption={t("table.caption", { name: idx.name })}
        stocks={idx.stocks}
        cash={idx.cash}
        spotNow
      />
      <p className="m-0 text-xs text-ink-2">{t("table.stoppedSpotNote")}</p>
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

function SectionHeader() {
  const t = useTranslations("myWealth.stockIndex");
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="m-0 text-lg font-extrabold">{t("sectionTitle")}</h2>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-ink-2">{t("priceNote")}</span>
        <CreateIndexLink />
      </div>
    </div>
  );
}

/** Khối "Your stock indexes" (bản phác A): thẻ từng index đang chạy rồi từng index đã dừng. */
export function StockIndexSection({ data }: { data: Data }) {
  return (
    <div className="flex flex-col gap-4">
      <SectionHeader />
      {data.indexes.map((idx) => (
        <IndexCard key={idx.botId} idx={idx} />
      ))}
      {data.stopped.map((idx) => (
        <StoppedCard key={idx.botId} idx={idx} />
      ))}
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
          {t("noIndexes")}
        </h2>
        <p className="m-0 text-[13px] text-ink-2">{t("noIndexesBody")}</p>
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
      <p className="m-0 text-sm font-semibold">{t("errorTitle")}</p>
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
    <div aria-busy="true" className="flex flex-col gap-4">
      {[0, 1].map((i) => (
        <Skeleton key={i} className="h-[260px]" />
      ))}
    </div>
  );
}
