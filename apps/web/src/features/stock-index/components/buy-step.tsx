"use client";

import { dec } from "@drift/shared";
import { Button, ComingSoonChip, inputClassName } from "@drift/ui";
import { useTranslations } from "next-intl";

import { feeLabels, formatMoney } from "@/lib/format";
import { useBuilderFeeRate } from "@/lib/queries";

import {
  amountFor,
  belowMinimum,
  bookCanTake,
  indexSizeLimit,
  isAmount,
  planProblems,
  rebalancingConfig,
  THRESHOLD_MAX,
  THRESHOLD_MIN,
  thresholdOk,
  type Balance,
  type SpotStock,
} from "../plan";
import { useIndexChecks } from "../use-checks";
import type { IndexRow } from "../weights";

import { colorOf } from "./colors";

// Bước 2 và 3 (bản phác màn 03), cùng một màn như bản phác. Chỉ những gì Rebalancing S6 làm được hôm nay:
// - mua một lần ("All at once"); "A little at a time" (mua theo lịch, "Wait for a dip") là bản đầy đủ #615 → Coming soon;
// - giữ tỉ trọng: "When it drifts" (ngưỡng 1–50 điểm) hoặc "On a schedule" (ngày / tuần / tháng, 00:00 theo múi giờ).
//   S6 không có chế độ không cân bằng hay "chỉ bằng tiền mới", nên không hiện "Never" / "With new money only".

const money = (v: string | null) => (v === null ? null : formatMoney(v));
const usd = (v: string | null) => {
  const m = money(v);
  return m === null ? null : `$${m}`;
};
const SCHEDULES = ["daily", "weekly", "monthly"] as const;

export function BuyStep({
  rows,
  bySymbol,
  total,
  onTotal,
  balance,
  onBalance,
  timeZone,
  onBack,
  onNext,
}: {
  rows: IndexRow[];
  bySymbol: ReadonlyMap<string, SpotStock>;
  total: string;
  onTotal: (v: string) => void;
  balance: Balance;
  onBalance: (b: Balance) => void;
  timeZone: string;
  onBack: () => void;
  onNext: () => void;
}) {
  const t = useTranslations("stockIndex.new.buy");
  const tk = useTranslations("stockIndex.new.keep");
  const tc = useTranslations("stockIndex.new.costs");
  const tm = useTranslations("common.missing");
  const rate = useBuilderFeeRate("rebalancing");
  const plan = { rows, bySymbol, total, balance };
  const amountOk = isAmount(total);
  const checks = useIndexChecks(amountOk ? rebalancingConfig(plan) : null);
  const problems = planProblems(plan);
  const limit = indexSizeLimit(rows, bySymbol);
  const below = belowMinimum(rows, bySymbol, total);
  const mins = rows.flatMap((r) => {
    const m = bySymbol.get(r.symbol)?.minNotional;
    return m == null ? [] : [m];
  });
  const minAll =
    mins.length === rows.length && mins.length > 0
      ? mins.reduce((a, b) => (dec(b).gt(dec(a)) ? b : a))
      : null;
  const first = rows.map((r) => bySymbol.get(r.symbol)?.ticker ?? r.symbol);

  return (
    <div className="flex flex-col gap-5">
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <section
            aria-label={t("label")}
            className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-surface p-5"
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="index-total" className="text-sm font-bold">
                  {t("total")}
                </label>
                <div className="relative">
                  <input
                    id="index-total"
                    className={`${inputClassName} pr-16 tabular-nums`}
                    inputMode="decimal"
                    value={total}
                    aria-describedby="index-total-hint"
                    aria-invalid={total !== "" && !amountOk ? true : undefined}
                    onChange={(e) => {
                      onTotal(e.target.value.replace(/,/g, "").trim());
                    }}
                  />
                  <span
                    aria-hidden="true"
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-2"
                  >
                    {t("unit")}
                  </span>
                </div>
                <p id="index-total-hint" className="m-0 text-[13px] text-ink-2">
                  {checks.available === null
                    ? t("trySize")
                    : t("inSpot", { amount: money(checks.available) ?? "" })}
                </p>
              </div>
              <div className="flex flex-col gap-1.5">
                <span id="how-label" className="text-sm font-bold">
                  {t("how")}
                </span>
                <div
                  role="radiogroup"
                  aria-labelledby="how-label"
                  className="flex flex-wrap items-center gap-1 rounded-control bg-surface-2 p-1"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked="true"
                    className="min-h-10 rounded-[10px] bg-accent px-3.5 text-sm font-bold text-white"
                  >
                    {t("allAtOnce")}
                  </button>
                  <span className="inline-flex items-center gap-2 px-2 text-sm text-ink-2">
                    {t("littleAtATime")}
                    <ComingSoonChip label={t("comingSoon")} />
                  </span>
                </div>
              </div>
            </div>
            <p className="m-0 rounded-control border border-dashed border-border-input p-4 text-sm text-ink-2">
              <strong className="text-ink">{t("plainTitle")}</strong>{" "}
              {amountOk
                ? t("plainBody", { n: rows.length, amount: money(total) ?? total })
                : t("plainBodyNoAmount", { n: rows.length })}
            </p>
          </section>

          <section
            aria-labelledby="keep-title"
            className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-surface p-5"
          >
            <div className="flex items-baseline justify-between gap-2">
              <h2 id="keep-title" className="m-0 text-lg font-extrabold">
                {tk("title")}
              </h2>
              <span className="text-[13px] text-ink-2">{tk("step")}</span>
            </div>
            <div
              role="radiogroup"
              aria-labelledby="keep-title"
              className="flex flex-wrap items-center gap-1 self-start rounded-control bg-surface-2 p-1"
            >
              {(["threshold", "schedule"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={balance.mode === m}
                  onClick={() => {
                    onBalance(
                      m === "threshold"
                        ? { mode: "threshold", thresholdPct: "5" }
                        : { mode: "schedule", schedule: "weekly", timeZone },
                    );
                  }}
                  className={`min-h-10 rounded-[10px] px-3.5 text-sm font-bold ${
                    balance.mode === m ? "bg-accent text-white" : "text-ink"
                  }`}
                >
                  {tk(`modes.${m}`)}
                </button>
              ))}
            </div>
            {balance.mode === "threshold" ? (
              <>
                <div className="flex max-w-[300px] flex-col gap-1.5">
                  <label htmlFor="index-threshold" className="text-sm font-bold">
                    {tk("offBy")}
                  </label>
                  <div className="relative">
                    <input
                      id="index-threshold"
                      className={`${inputClassName} pr-16 tabular-nums`}
                      inputMode="decimal"
                      value={balance.thresholdPct}
                      aria-invalid={thresholdOk(balance.thresholdPct) ? undefined : true}
                      aria-describedby="index-threshold-error"
                      onChange={(e) => {
                        onBalance({ mode: "threshold", thresholdPct: e.target.value.trim() });
                      }}
                    />
                    <span
                      aria-hidden="true"
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-2"
                    >
                      {tk("points")}
                    </span>
                  </div>
                  {thresholdOk(balance.thresholdPct) ? null : (
                    <p
                      id="index-threshold-error"
                      role="alert"
                      className="m-0 text-[13px] text-neg-text"
                    >
                      {tk("thresholdError", { min: THRESHOLD_MIN, max: THRESHOLD_MAX })}
                    </p>
                  )}
                </div>
                <p className="m-0 text-sm text-ink-2">
                  <strong className="text-ink">{tk("exampleTitle")}</strong> {tk("example")}
                </p>
              </>
            ) : (
              <div className="flex flex-col gap-1.5">
                <span id="index-schedule" className="text-sm font-bold">
                  {tk("every")}
                </span>
                <div
                  role="radiogroup"
                  aria-labelledby="index-schedule"
                  className="flex flex-wrap gap-2"
                >
                  {SCHEDULES.map((s) => (
                    <button
                      key={s}
                      type="button"
                      role="radio"
                      aria-checked={balance.schedule === s}
                      onClick={() => {
                        onBalance({ mode: "schedule", schedule: s, timeZone });
                      }}
                      className={`min-h-tap rounded-control px-4 text-sm font-bold ${
                        balance.schedule === s
                          ? "border-2 border-accent bg-accent-tint text-accent-ink"
                          : "border border-border bg-surface text-ink"
                      }`}
                    >
                      {tk(`schedules.${s}`)}
                    </button>
                  ))}
                </div>
                <p className="m-0 text-[13px] text-ink-2">{tk("scheduleHint", { tz: timeZone })}</p>
              </div>
            )}
          </section>
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <section
            aria-labelledby="first-buy"
            className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5"
          >
            <h2 id="first-buy" className="m-0 text-lg font-extrabold">
              {amountOk ? t("firstBuy", { amount: money(total) ?? total }) : t("firstBuyNoAmount")}
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="text-left text-[11.5px] font-extrabold uppercase tracking-[0.04em] text-ink-2">
                    <th className="py-1.5 font-extrabold">{t("colStock")}</th>
                    <th className="py-1.5 text-right font-extrabold">{t("colWeight")}</th>
                    <th className="py-1.5 text-right font-extrabold">{t("colPerBuy")}</th>
                    <th className="py-1.5 text-right font-extrabold">{t("colBook")}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => {
                    const s = bySymbol.get(r.symbol);
                    const amount = amountFor(total, r.weight);
                    const take = bookCanTake(amount, s);
                    const low = below.some((b) => b.symbol === r.symbol);
                    return (
                      <tr key={r.symbol} className="border-t border-border">
                        <td className="py-2.5 font-bold">
                          <span
                            aria-hidden="true"
                            className={`mr-1.5 inline-block size-2 rounded-full ${colorOf(i)}`}
                          />
                          {first[i]}
                        </td>
                        <td className="py-2.5 text-right tabular-nums">{r.weight}%</td>
                        <td
                          className={`py-2.5 text-right tabular-nums ${low ? "font-bold text-neg-text" : ""}`}
                        >
                          {usd(amount) ?? "–"}
                        </td>
                        <td className="py-2.5 text-right">
                          {take === null ? (
                            <span className="text-xs text-ink-2">{tm("notAvailable")}</span>
                          ) : (
                            <span
                              className={`rounded-full px-2 py-0.5 text-xs font-bold ${
                                take === "yes" ? "bg-pos-bg text-pos" : "bg-warn-bg text-warn"
                              }`}
                            >
                              {t(`take.${take}`)}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="m-0 text-[13px] text-ink-2">
              {minAll === null ? null : <>{t("smallest", { min: usd(minAll) ?? "" })} </>}
              {t("bookShare")}
            </p>
          </section>

          <section
            aria-labelledby="costs-title"
            className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-5"
          >
            <h2 id="costs-title" className="m-0 text-lg font-extrabold">
              {tc("title")}
            </h2>
            <dl className="m-0 flex flex-col gap-1.5 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-ink-2">{tc("sodexFee")}</dt>
                <dd className="m-0 font-bold">{tc("sodexFeeValue")}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-ink-2">{tc("builderFee")}</dt>
                <dd className="m-0 font-bold">
                  {tc("builderFeeValue", { rate: feeLabels(rate).pct })}
                </dd>
              </div>
              {limit === null ? null : (
                <div className="flex justify-between gap-3">
                  <dt className="text-ink-2">{tc("sizeLimit")}</dt>
                  <dd className="m-0 font-bold tabular-nums">{usd(limit)}</dd>
                </div>
              )}
              <div className="flex justify-between gap-3">
                <dt className="text-ink-2">{tc("withdraw")}</dt>
                <dd className="m-0 font-bold text-neg">{tc("never")}</dd>
              </div>
            </dl>
            <p className="m-0 text-[13px] text-ink-2">
              {limit === null ? null : <>{tc("sizeNote")} </>}
              {tc("addMoney")}
            </p>
          </section>
        </div>
      </div>

      {total !== "" && problems.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {problems.map((p) => (
            <li
              key={p.kind}
              role="alert"
              className="rounded-card bg-neg-soft p-4 text-sm text-neg-text"
            >
              {p.kind === "min"
                ? t("problems.min", { min: usd(p.min) ?? "", tickers: p.tickers.join(", ") })
                : p.kind === "halted"
                  ? t("problems.halted", { tickers: p.tickers.join(", ") })
                  : p.kind === "size"
                    ? t("problems.size", { limit: usd(p.limit) ?? "" })
                    : t(`problems.${p.kind}`)}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap justify-end gap-3">
        <Button variant="secondary" onClick={onBack}>
          {t("back")}
        </Button>
        <Button disabled={problems.length > 0} onClick={onNext}>
          {t("next")}
        </Button>
      </div>
    </div>
  );
}
