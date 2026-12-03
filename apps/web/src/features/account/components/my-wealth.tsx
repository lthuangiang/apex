"use client";

import {
  dec,
  type StockIndexPortfolioResponse,
  type WealthHolding,
  type WealthMeResponse,
} from "@drift/shared";
import { DataTable, Skeleton } from "@drift/ui";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { NotConnected } from "@/components/not-connected";
import { Card } from "@/components/workspace";
import { Session, Source, useQuoteColumns } from "@/features/us-market/components/quote-columns";
// Cùng URL "Open SoDEX Wealth ↗" và cùng query key với dải "Your SoDEX Wealth" của `/markets/us` (#591): một lần đọc.
import { SODEX_WEALTH_URL } from "@/features/us-market/links";
import { isWealthBusy, useWealthMe } from "@/features/us-market/queries";
import { formatDateTime, formatQuantity, formatUsd, moneySign } from "@/lib/format";
import { useFeatures } from "@/lib/queries";

import { useStockIndexPortfolio } from "../stock-index-portfolio";
import { sumOrNull } from "../stock-index-view";

import {
  StockIndexEmpty,
  StockIndexError,
  StockIndexSection,
  StockIndexSkeleton,
} from "./stock-index-portfolio";
import { WealthAlertsCard } from "./wealth-alerts";
import { WealthTile as Tile } from "./wealth-tile";

// Portfolio › My Wealth (#592, DEC-402, bản phác `docs/mockups/us-market` màn 05): CHỈ ĐỌC những gì SoDEX Wealth trả
// cho master wallet của tài khoản (`GET /api/v1/wealth/me`, mặc định không đọc recurring-buys / pnl-history).
// Quy tắc 1: không có nút nạp / rút / chuyển. Quy tắc 8: trường null hiện "Not provided", không bao giờ "0"; ví không
// có gì thì hiện empty state thay cho các ô 0. Hết ngân sách weight của chính DeskLabs (429 `sodex_wealth_budget`) thì
// hiện câu "busy", không hiện "Not provided".

type WealthOk = Extract<WealthMeResponse, { status: "ok" }>;
type Activity = Extract<WealthOk["activity"], { status: "ok" }>["items"][number];

/** Cùng hook với dải "Your SoDEX Wealth" của US Market (#588): một key, một nhịp đọc. */
export const useMyWealth = (enabled: boolean) => useWealthMe(enabled);

export const isBusy = isWealthBusy;

/** "$1,234.56"; `signed` thêm + / −. Dấu xét sau khi làm tròn (#634). null → null (người gọi hiện "Not provided"). */
const usd = formatUsd;

function Missing() {
  const tm = useTranslations("common.missing");
  return (
    <span data-missing="" className="text-muted">
      {tm("notProvided")}
    </span>
  );
}

function Money({ value, signed = false }: { value: string | null; signed?: boolean }) {
  const text = usd(value, signed);
  if (text === null) return <Missing />;
  if (!signed) return <>{text}</>;
  // Màu theo dấu SAU khi làm tròn, khớp với chữ (−0.0004 → "$0.00" màu trung tính).
  const sign = moneySign(value ?? "0");
  const tone = sign === 0 ? "text-ink-2" : sign < 0 ? "text-neg-ink" : "text-pos";
  return <span className={`font-semibold ${tone}`}>{text}</span>;
}

/** Số cổ phần: tối đa 6 chữ số thập phân (0.004042 không thành "0.00", #634). */
function Shares({ value }: { value: string | null }) {
  const f = formatQuantity(value);
  if (f === null) return <Missing />;
  return f.full === null ? <>{f.text}</> : <span title={f.full}>{f.text}</span>;
}

function sharesText(value: string): string {
  return formatQuantity(value)?.text ?? value;
}

/** Tổng `count` của các ô in-flight; null khi không đọc được hoặc có ô thiếu `count` (không đoán). */
function requestCount(w: WealthOk): number | null {
  if (w.inFlight.status !== "ok") return null;
  let n = 0;
  for (const row of w.inFlight.items) {
    if (row.count === null) return null;
    n += row.count;
  }
  return n;
}

/** Ví không có gì trên Wealth: không quỹ, không lệnh đang xử lý, không hoạt động (phần nào không đọc được thì không kết luận). */
export function isEmptyWealth(w: WealthOk): boolean {
  return (
    w.holdings.length === 0 &&
    w.inFlight.status === "ok" &&
    w.inFlight.items.length === 0 &&
    w.activity.status === "ok" &&
    w.activity.items.length === 0
  );
}

type IndexData = StockIndexPortfolioResponse;

/**
 * Ô tổng của My Wealth v3 (bản phác A, DEC-417): Total value = index đang chạy + quỹ (dòng phụ "Indexes $x · Funds $y"),
 * Put in, Result (sau phí), Fees paid (phí của index đang chạy) và "Being processed" chỉ khi có yêu cầu đang chờ.
 * Một nguồn không đọc được (`w` / `si` null) thì tổng là "Not provided": không cộng thiếu (quy tắc 8).
 */
function Summary({ w, si }: { w: WealthOk | null; si: IndexData | null }) {
  const t = useTranslations("myWealth");
  const tm = useTranslations("common.missing");
  const s = w?.summary ?? null;
  // Phần index chỉ có khi có index đang chạy; đọc index lỗi thì phần này không biết (null).
  const idx = si === null ? null : si.indexes.length > 0 ? si.total : undefined;
  const sum = (pickIdx: (i: IndexData["total"]) => string | null, fund: string | null) =>
    idx === null ? null : sumOrNull([...(idx === undefined ? [] : [pickIdx(idx)]), fund]);
  const value = sum((i) => i.value, s?.totalValue ?? null);
  const cost = sum((i) => i.cost, s?.totalCost ?? null);
  const result = sum((i) => i.result, s?.totalPnl ?? null);
  const n = w === null ? null : requestCount(w);
  const inFlight = s?.inFlightValue ?? null;
  const processing = n !== null ? n > 0 : inFlight !== null && !dec(inFlight).isZero();
  const hasIndexes = idx !== null && idx !== undefined;
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3">
        <Tile
          hero
          label={t("kpi.totalValue")}
          value={<Money value={value} />}
          hint={
            hasIndexes
              ? t("kpi.split", {
                  indexes: usd(idx.value) ?? tm("notProvided"),
                  funds: usd(s?.totalValue ?? null) ?? tm("notProvided"),
                })
              : undefined
          }
        />
        <Tile label={t("kpi.putIn")} value={<Money value={cost} />} />
        <Tile
          label={t("kpi.result")}
          value={<Money value={result} signed />}
          hint={hasIndexes ? t("kpi.afterFeesBoth") : t("kpi.afterFees")}
        />
        {hasIndexes ? (
          <Tile label={t("kpi.feesPaid")} value={<Money value={idx.feesTotal} />} />
        ) : null}
        {processing ? (
          <Tile
            label={t("kpi.inFlight")}
            value={<Money value={inFlight} />}
            hint={n === null ? undefined : t("kpi.requests", { n })}
          />
        ) : null}
      </div>
      {s?.complete === false ? <p className="m-0 text-xs text-muted">{t("incomplete")}</p> : null}
    </div>
  );
}

function OpenSodex() {
  const t = useTranslations("myWealth");
  if (SODEX_WEALTH_URL === null) return null;
  return (
    <a
      href={SODEX_WEALTH_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="flex min-h-tap items-center rounded-control border border-border-input bg-surface px-4 text-sm font-bold text-ink no-underline"
    >
      {t("holdings.openSodex")}
    </a>
  );
}

function fundTypeLabel(t: ReturnType<typeof useTranslations>, h: WealthHolding): string | null {
  // Theo tài liệu SoDEX: `escrow_vault`, `bridged_vault`, `clob`. Chỉ đặt nhãn cho loại vault; loại khác không đoán nhãn.
  return h.fundType?.endsWith("vault") === true ? t("holdings.type.vault") : null;
}

function Holdings({ w }: { w: WealthOk }) {
  const t = useTranslations("myWealth");
  const te = useTranslations("common.errors");
  // #614: lợi nhuận / cổ tức / APY / phiên thị trường từ `wealth/markets` (bảng giá dùng chung, cache 5 phút ở api).
  // Review PM #644: bảng chiếm cả hàng và không bị cắt cột. Market và Source (chữ dài, không xuống dòng) chuyển xuống
  // dưới tên quỹ trong ô Fund (vẫn đủ dữ liệu, chỉ ở My Wealth; trang US Market giữ nguyên), ô hẹp padding hơn.
  const quoteColumns = useQuoteColumns(w.holdings, (h) => h.quote).filter(
    (c) => c.key !== "session" && c.key !== "source",
  );
  return (
    // Vùng có tên là bảng bên trong (DataTable `label`), khung ngoài chỉ là thẻ để không trùng landmark.
    <div className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5 [&_td]:px-2.5 [&_td_[data-missing]]:text-xs [&_th]:px-2.5 [&_th]:whitespace-normal">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="wealth-holdings-title" className="m-0 text-lg font-extrabold">
          {t("holdings.title")}
        </h2>
        <OpenSodex />
      </div>
      <DataTable
        caption={t("holdings.title")}
        label={t("holdings.title")}
        status={w.holdings.length === 0 ? "empty" : "ready"}
        empty={{ title: t("holdings.none") }}
        error={{ title: te("generic") }}
        rows={w.holdings}
        getRowKey={(h) => h.fundId}
        columns={[
          {
            key: "fund",
            header: t("holdings.cols.fund"),
            cell: (h) => {
              const type = fundTypeLabel(t, h);
              const redeeming =
                h.pendingRedeemShares !== null && !dec(h.pendingRedeemShares).isZero()
                  ? t("holdings.redeeming", { shares: sharesText(h.pendingRedeemShares) })
                  : null;
              const sub = [type, redeeming].filter((x) => x !== null).join(" · ");
              const quote = h.quote ?? null;
              return (
                <div className="flex max-w-[180px] min-w-[140px] flex-col items-start gap-1 whitespace-normal [&_span]:whitespace-normal">
                  <strong>{h.name ?? h.fundId}</strong>
                  {sub === "" ? null : <span className="text-xs text-muted">{sub}</span>}
                  <Session status={quote?.marketStatus ?? null} />
                  {quote === null ? null : <Source quote={quote} />}
                </div>
              );
            },
          },
          {
            key: "shares",
            header: t("holdings.cols.shares"),
            numeric: true,
            cell: (h) => <Shares value={h.shares} />,
          },
          {
            key: "price",
            header: t("holdings.cols.price"),
            numeric: true,
            cell: (h) => <Money value={h.price} />,
          },
          {
            key: "value",
            header: t("holdings.cols.value"),
            numeric: true,
            cell: (h) => <Money value={h.marketValue} />,
          },
          {
            key: "avgCost",
            header: t("holdings.cols.avgCost"),
            numeric: true,
            cell: (h) => <Money value={h.avgCost} />,
          },
          {
            key: "result",
            header: t("holdings.cols.result"),
            numeric: true,
            cell: (h) => <Money value={h.unrealizedPnl} signed />,
          },
          {
            key: "pnl24h",
            header: t("holdings.cols.pnl24h"),
            numeric: true,
            cell: (h) => <Money value={h.pnl24h} signed />,
          },
          ...quoteColumns,
        ]}
      />
      {w.holdings.length === 0 ? null : (
        <p className="m-0 text-xs text-muted">{t("holdings.quoteNote")}</p>
      )}
    </div>
  );
}

/** Nhãn "What" theo `transactionType` / `kind` của SoDEX (docs Wealth API › User fund history); lạ thì hiện nguyên văn. */
const WHAT_KEYS: Readonly<Record<string, string>> = {
  recurring_buy: "recurringBuy",
  subscribe: "invest",
  deposit: "invest",
  redeem: "redeem",
  airdrop: "airdrop",
  liquidation: "liquidation",
  transfer_in: "transferIn",
  transfer_out: "transferOut",
};
const STATUS_KEYS: Readonly<Record<string, { key: string; tone: string }>> = {
  processing: { key: "processing", tone: "bg-accent-tint text-accent-ink" },
  completed: { key: "completed", tone: "bg-pos-bg text-pos" },
  failed: { key: "failed", tone: "bg-neg-bg text-neg-ink" },
  rejected: { key: "rejected", tone: "bg-neg-bg text-neg-ink" },
  cancelled: { key: "cancelled", tone: "bg-surface-2 text-ink-2" },
};

type IndexActivity = IndexData["activity"][number];
type ActivityRow =
  | { src: "fund"; key: string; at: string | null; a: Activity }
  | { src: "index"; key: string; at: string; a: IndexActivity };
type ActivityFilter = "all" | "indexes" | "funds";

/** Số dòng Activity hiện lúc đầu (bản phác A) và số dòng thêm mỗi lần "Show more". */
export const ACTIVITY_FIRST = 6;
const ACTIVITY_MORE = 20;

/** Gộp hoạt động quỹ (SoDEX Wealth) và index (nhật ký bot), mới nhất trước; dòng không có thời gian xuống cuối. */
function activityRows(w: WealthOk | null, si: IndexData | null): ActivityRow[] {
  const funds: ActivityRow[] =
    w?.activity.status === "ok"
      ? w.activity.items.map((a) => ({
          src: "fund",
          key: `f:${a.fundId}:${a.kind}:${a.requestedAt ?? ""}:${a.at ?? ""}`,
          at: a.at ?? a.requestedAt,
          a,
        }))
      : [];
  const indexes: ActivityRow[] = (si?.activity ?? []).map((a) => ({
    src: "index",
    key: `i:${a.botId}:${a.kind}:${a.at}`,
    at: a.at,
    a,
  }));
  const time = (r: ActivityRow) => (r.at === null ? -Infinity : Date.parse(r.at));
  return [...funds, ...indexes].sort((x, y) => time(y) - time(x));
}

function ActivityCard({ w, si }: { w: WealthOk | null; si: IndexData | null }) {
  const t = useTranslations("myWealth");
  const te = useTranslations("common.errors");
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [shown, setShown] = useState(ACTIVITY_FIRST);
  const all = activityRows(w, si);
  const rows = all.filter(
    (r) => filter === "all" || (filter === "indexes" ? r.src === "index" : r.src === "fund"),
  );
  const visible = rows.slice(0, shown);
  const fundsMissing = w !== null && w.activity.status !== "ok" && filter !== "indexes";
  const what = (r: ActivityRow) => {
    if (r.src === "index") return t(`activity.index.${r.a.kind}`);
    const a = r.a;
    const key = WHAT_KEYS[a.transactionType ?? ""] ?? WHAT_KEYS[a.kind];
    const label = key === undefined ? (a.transactionType ?? a.kind) : t(`activity.kind.${key}`);
    if (a.status === "completed") return label;
    const s = STATUS_KEYS[a.status];
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        {label}
        <span
          className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-extrabold whitespace-nowrap ${s?.tone ?? "bg-surface-2 text-ink-2"}`}
        >
          {s === undefined ? a.status : t(`activity.status.${s.key}`)}
        </span>
      </span>
    );
  };
  const amount = (r: ActivityRow) => {
    if (r.src === "index") {
      if (r.a.kind !== "buy") return <span className="text-ink-2">—</span>;
      return <Money value={r.a.amount} />;
    }
    const a = r.a;
    if (a.kind !== "redeem" && a.cost !== null) return <Money value={a.cost} />;
    if (a.shares !== null)
      return <>{t("activity.amountShares", { shares: sharesText(a.shares) })}</>;
    return <Missing />;
  };
  const chips: readonly ActivityFilter[] = ["all", "indexes", "funds"];
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="wealth-activity-title" className="m-0 text-lg font-extrabold">
          {t("activity.title")}
        </h2>
        <div role="group" aria-label={t("activity.filterLabel")} className="flex flex-wrap gap-1.5">
          {chips.map((c) => (
            <button
              key={c}
              type="button"
              aria-pressed={filter === c}
              onClick={() => {
                setFilter(c);
                setShown(ACTIVITY_FIRST);
              }}
              className={`flex min-h-tap items-center rounded-full px-3.5 text-xs font-extrabold ${filter === c ? "bg-ink text-surface" : "bg-surface-2 text-ink-2"}`}
            >
              {t(`activity.filter.${c}`)}
            </button>
          ))}
        </div>
      </div>
      <DataTable
        caption={t("activity.title")}
        label={t("activity.title")}
        status={rows.length === 0 ? "empty" : "ready"}
        empty={{ title: t("activity.none") }}
        error={{ title: te("generic") }}
        rows={visible}
        getRowKey={(r) => r.key}
        columns={[
          {
            key: "when",
            header: t("activity.cols.when"),
            cell: (r) => {
              const text = r.at === null ? "" : formatDateTime(r.at);
              return text === "" ? <Missing /> : <span className="tabular-nums">{text}</span>;
            },
          },
          {
            key: "fund",
            header: t("activity.cols.fundOrIndex"),
            cell: (r) => (r.src === "index" ? r.a.name : (r.a.name ?? r.a.fundId)),
          },
          { key: "what", header: t("activity.cols.what"), cell: what },
          { key: "amount", header: t("activity.cols.amount"), numeric: true, cell: amount },
        ]}
      />
      {fundsMissing ? (
        <p className="m-0 text-xs text-muted">{t("activity.fundsNotProvided")}</p>
      ) : null}
      {rows.length > ACTIVITY_FIRST ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-ink-2">
            {t("activity.showing", { shown: visible.length, total: rows.length })}
          </span>
          {visible.length < rows.length ? (
            <button
              type="button"
              onClick={() => {
                setShown((n) => n + ACTIVITY_MORE);
              }}
              className="flex min-h-tap items-center rounded-control border border-border-input bg-surface px-4 text-sm font-bold text-ink"
            >
              {t("activity.showMore")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Thẻ mỏng cả hàng dưới "Funds you hold" (bản phác A, review PM #644): ô Alerts nhỏ đã gộp "What DeskLabs can do here". Alerts tắt với người
 * dùng này thì chỉ còn câu DeskLabs làm gì ở đây.
 */
function WealthSide() {
  const t = useTranslations("myWealth");
  if (useFeatures().data?.wealthAlerts === true) return <WealthAlertsCard />;
  return (
    <Card title={t("can.title")}>
      <p className="m-0 text-xs text-ink-2">{t("alerts.canNote")}</p>
    </Card>
  );
}

function EmptyWealth() {
  const t = useTranslations("myWealth");
  return (
    <section
      aria-labelledby="wealth-empty-title"
      className="flex flex-col items-center gap-2.5 rounded-card border border-border bg-surface px-5 py-9 text-center"
    >
      <h2 id="wealth-empty-title" className="m-0 text-[15px] font-extrabold">
        {t("empty.title")}
      </h2>
      <p className="m-0 max-w-[460px] text-[13px] text-ink-2">{t("empty.body")}</p>
      <OpenSodex />
    </section>
  );
}

function WealthError({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  const t = useTranslations("myWealth");
  const te = useTranslations("common.errors");
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-surface p-5"
    >
      <p className="m-0 text-sm font-semibold">{busy ? t("busy") : te("generic")}</p>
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

/**
 * Nội dung tab My Wealth (dưới hàng tab của Portfolio), bố cục v3 (bản phác A, DEC-417): ô tổng, "Your stock indexes"
 * (thẻ index đang chạy rồi index đã dừng), Funds you hold + Alerts, Activity. Không có index: phần Wealth, Activity và
 * thẻ mời tạo index ở cuối. Hai nguồn đọc độc lập: Wealth lỗi không che Stock Index và ngược lại.
 */
export function MyWealthView({ query }: { query: ReturnType<typeof useMyWealth> }) {
  const t = useTranslations("myWealth");
  const si = useStockIndexPortfolio();
  const tiles = (
    <div aria-busy="true" className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3">
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-[92px]" />
      ))}
    </div>
  );
  if (query.isPending) return tiles;
  if (query.data?.status === "not_connected") return <NotConnected message={t("notConnected")} />;

  // Sau hai nhánh trên: mỗi nguồn hoặc lỗi, hoặc dữ liệu "ok".
  const wealthOk = query.isError ? null : query.data;
  const siData = si.isSuccess ? si.data : null;
  const anyIndex = siData !== null && (siData.indexes.length > 0 || siData.stopped.length > 0);
  const emptyWealth = wealthOk !== null && isEmptyWealth(wealthOk);
  const activity =
    (wealthOk !== null && wealthOk.activity.status !== "ok") ||
    (wealthOk !== null && !emptyWealth) ||
    (siData?.activity.length ?? 0) > 0;

  const wealthError = query.isError ? (
    <WealthError
      busy={isBusy(query.error)}
      onRetry={() => {
        void query.refetch();
      }}
    />
  ) : null;

  return (
    <div className="flex flex-col gap-5">
      {/* Ví Wealth trống và chưa có index đang chạy: không hiện ô 0 (empty state bên dưới). */}
      {/* Tổng cần cả hai nguồn: chờ Stock Index đọc xong (Wealth vẫn hiện bên dưới). */}
      {si.isPending ? (
        tiles
      ) : (siData?.indexes.length ?? 0) > 0 || (wealthOk !== null && !emptyWealth) ? (
        <Summary w={wealthOk} si={siData} />
      ) : null}
      {wealthError}
      {si.isError ? (
        <StockIndexError
          onRetry={() => {
            void si.refetch();
          }}
        />
      ) : null}
      {si.isPending ? <StockIndexSkeleton /> : null}
      {anyIndex ? <StockIndexSection data={siData} /> : null}
      {wealthOk === null ? null : (
        // Review PM #644: "Funds you hold" chiếm cả hàng (mọi cột hiện đủ, không bị cắt ở 1024 / 1280 / 1440); thẻ
        // Alerts / "What DeskLabs can do here" là thẻ mỏng cả hàng ngay bên dưới.
        <div className="flex min-w-0 flex-col gap-5">
          {emptyWealth ? <EmptyWealth /> : <Holdings w={wealthOk} />}
          <WealthSide />
        </div>
      )}
      {activity ? <ActivityCard w={wealthOk} si={siData} /> : null}
      {siData !== null && !anyIndex ? <StockIndexEmpty /> : null}
    </div>
  );
}
