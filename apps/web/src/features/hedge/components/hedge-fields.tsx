"use client";

import type { HedgePairs } from "@drift/shared";
import { ComingSoonChip, cx, Field, inputClassName, SegmentedControl, Select } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { useMarketNames } from "@/lib/markets";

import {
  fundingText,
  nextLongLeg,
  sliceCountOf,
  togetherText,
  type HedgeFormValues,
  type HedgeParseText,
} from "../form";

// Cột trái của form Hedge (bản phác docs/mockups/hedge màn C + phần chung của màn B): Mode (chọn sàn, cặp gợi ý, tự chọn
// cặp, Sides each round), Size and slices, Exits. `one_exchange` trên SoDEX, hoặc trên Ondo Perps khi team bật Ondo (#734,
// DEC-438); "Two exchanges" hiện nhưng khoá "Coming soon" (api cũng từ chối).

const CARD =
  "flex flex-col gap-3.5 rounded-card border border-border bg-surface p-[18px] lg:px-[22px] lg:py-5";
const NOTE = "m-0 text-[12.5px] leading-normal text-ink-2";

export type HedgeErrors = Partial<Record<string, string>>;

export interface HedgeFieldsProps {
  values: HedgeFormValues;
  onChange: (patch: Partial<HedgeFormValues>) => void;
  errors: HedgeErrors;
  pairs: HedgePairs | undefined;
  pairsState: "pending" | "error" | "success";
  /** Sửa bot: chế độ, sàn và hai market khoá (như khoá market của mọi bot, SCREENS 8.4). */
  setupLocked?: boolean;
  disabled?: boolean;
  /** Team bật Ondo Perps (`ondoTeam`): chọn được Ondo. Tắt thì Ondo hiện nhưng khoá "Coming soon". */
  ondoAvailable?: boolean;
  /** Key Ondo mainnet khi đang chọn Ondo (`missing` = đã đọc mà không có key). */
  ondoKey?: { last4: string | null; missing: boolean } | undefined;
}

/** Câu lỗi i18n cho `parseHedge`. */
export function useHedgeParseText(): HedgeParseText {
  const t = useTranslations("hedge.form");
  const names = useMarketNames();
  return {
    required: t("required"),
    leverageMax: (max, market) => t("leverageMax", { max, market: names.market(market) }),
  };
}

export function HedgeFields(p: HedgeFieldsProps) {
  return (
    <>
      <ModeCard {...p} />
      <SizeCard {...p} />
      <ExitsCard {...p} />
    </>
  );
}

function ModeCard({
  values,
  onChange,
  errors,
  pairs,
  pairsState,
  setupLocked = false,
  disabled = false,
  ondoAvailable = false,
  ondoKey,
}: HedgeFieldsProps) {
  const t = useTranslations("hedge.form");
  const tv = useTranslations("common.venue");
  const tk = useTranslations("createBot.venue");
  const names = useMarketNames();
  const locked = setupLocked || disabled;
  const markets = pairs?.markets ?? [];
  const fundingOf = (m: string) =>
    fundingText(markets.find((x) => x.market === m)?.fundingRate ?? null);
  const picked = (a: string, b: string) =>
    (values.marketA === a && values.marketB === b) ||
    (values.marketA === b && values.marketB === a);
  return (
    <section aria-labelledby="hedge-mode" className={CARD}>
      <h2 id="hedge-mode" className="m-0 text-[17px] font-extrabold">
        {t("mode.title")}
      </h2>
      {/* Chỉ một lựa chọn bật trong giai đoạn 1: nhóm radio chỉ đọc (lựa chọn đang chọn + lựa chọn khoá). */}
      <div role="radiogroup" aria-labelledby="hedge-mode" className="flex flex-wrap gap-3.5">
        {/* Two exchanges: giai đoạn 3 (DEC-433). Hiện để biết sắp có, không chọn được. */}
        <div
          role="radio"
          aria-checked="false"
          aria-disabled="true"
          className="flex min-w-[220px] flex-[1_1_0] flex-col gap-1 rounded-[14px] border border-border px-4 py-3.5 opacity-70"
        >
          <span className="flex flex-wrap items-center gap-2">
            <b>{t("mode.two")}</b>
            <ComingSoonChip label={t("comingSoon")} />
          </span>
          <span className={NOTE}>{t("mode.twoBody")}</span>
        </div>
        <div
          role="radio"
          aria-checked="true"
          tabIndex={0}
          className="flex min-w-[220px] flex-[1_1_0] flex-col gap-1 rounded-[14px] border-2 border-accent bg-accent-tint/40 px-4 py-3.5"
        >
          <b>{t("mode.one")}</b>
          <span className={NOTE}>{t("mode.oneBody")}</span>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[12.5px] font-extrabold text-ink">{t("exchange")}</span>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            label={t("exchange")}
            value={values.venue}
            disabled={locked}
            options={[
              { value: "sodex", label: tv("sodex") },
              { value: "ondo", label: tv("ondo"), disabled: !ondoAvailable },
            ]}
            onValueChange={(v) => {
              // Tên market khác nhau giữa hai sàn: đổi sàn thì bỏ cặp đang chọn. Ondo chưa có funding (#734, quy tắc 1.8):
              // Follow funding khoá, đang chọn thì chuyển sang Random.
              if (v !== values.venue)
                onChange({
                  venue: v,
                  marketA: "",
                  marketB: "",
                  ...(v === "ondo" && values.sides === "funding" ? { sides: "random" } : {}),
                });
            }}
          />
          {ondoAvailable ? null : <ComingSoonChip label={t("ondoSoon")} />}
        </div>
        {values.venue === "ondo" && typeof ondoKey?.last4 === "string" ? (
          <p className={NOTE}>
            {tk.rich("usesKey", { b: (c: ReactNode) => <b>{c}</b>, last4: ondoKey.last4 })}
          </p>
        ) : null}
        {values.venue === "ondo" && ondoKey?.missing === true ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-tile bg-warn-bg px-4 py-3 text-[13px] font-semibold text-warn"
          >
            <span>{tk("noKey")}</span>
            <Link href="/settings?tab=ondo" className="font-extrabold text-warn">
              {tk("noKeyLink")} →
            </Link>
          </div>
        ) : null}
        {values.venue === "ondo" ? <p className={NOTE}>{t("ondoNote")}</p> : null}
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-[12.5px] font-extrabold text-ink">{t("suggested")}</span>
        {pairsState === "pending" ? (
          <p className={NOTE}>{t("pairsLoading")}</p>
        ) : pairsState === "error" ? (
          <p className={NOTE}>{t("pairsFailed")}</p>
        ) : (pairs?.pairs.length ?? 0) === 0 ? (
          <p className={NOTE}>{t("noPairs")}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {pairs?.pairs.slice(0, 3).map((pair, i) => {
              const on = picked(pair.marketA, pair.marketB);
              const fa = fundingOf(pair.marketA);
              const fb = fundingOf(pair.marketB);
              const a = names.market(pair.marketA);
              const b = names.market(pair.marketB);
              // Chỉ gán chiều khi biết trước: Follow funding có chênh lệch (A = funding thấp hơn), hoặc Fixed (luôn Long
              // A). Random hoặc funding hoà / thiếu thì chỉ hiện tên cặp (PM, review #723).
              const rawA = markets.find((x) => x.market === pair.marketA)?.fundingRate ?? null;
              const rawB = markets.find((x) => x.market === pair.marketB)?.fundingRate ?? null;
              const next = nextLongLeg(values.sides, rawA, rawB);
              const longName = next.long === "A" ? a : b;
              const shortNameOf = next.long === "A" ? b : a;
              return (
                <li key={`${pair.marketA}-${pair.marketB}`}>
                  <button
                    type="button"
                    disabled={locked}
                    aria-pressed={on}
                    onClick={() => {
                      onChange({ marketA: pair.marketA, marketB: pair.marketB });
                    }}
                    className={cx(
                      "flex w-full flex-col gap-2 rounded-[12px] px-3.5 py-3 text-left disabled:cursor-not-allowed sm:flex-row sm:items-center sm:justify-between sm:gap-3",
                      on
                        ? "border-2 border-accent bg-accent-tint/40"
                        : "border border-border bg-surface",
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      {next.undecided ? (
                        <b>{t("pair", { a: shortName(a), b: shortName(b) })}</b>
                      ) : (
                        <b>
                          <span className="text-pos">
                            {t("long", { market: shortName(longName) })}
                          </span>
                          {" · "}
                          <span className="text-neg">
                            {t("short", { market: shortName(shortNameOf) })}
                          </span>
                        </b>
                      )}
                      <span className="text-xs font-semibold text-ink-2">
                        {i === 0
                          ? t("togetherFull", {
                              pct: togetherText(pair.together),
                              days: pairs.windowDays,
                            })
                          : t("together", {
                              pct: togetherText(pair.together),
                              days: pairs.windowDays,
                            })}
                      </span>
                    </span>
                    <span className="flex flex-none flex-col gap-0.5 sm:items-end sm:text-right">
                      <span className="text-xs font-semibold text-ink-2">{t("fundingNow")}</span>
                      <b className="tabular-nums">
                        {fa === null || fb === null
                          ? t("notAvailable")
                          : `${shortName(a)} ${fa} · ${shortName(b)} ${fb}`}
                      </b>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-[12.5px] font-extrabold text-ink">{t("ownPair")}</span>
        <div className="flex flex-wrap gap-3">
          {(["marketA", "marketB"] as const).map((k) => (
            <div key={k} className="flex min-w-[180px] flex-[1_1_0] flex-col gap-1">
              <Select
                aria-label={t(k)}
                aria-invalid={errors[k] === undefined ? undefined : true}
                aria-describedby={errors[k] === undefined ? undefined : `hedge-${k}-error`}
                value={values[k]}
                disabled={locked || markets.length === 0}
                onChange={(e) => {
                  onChange({ [k]: e.target.value });
                }}
              >
                <option value="">{t(k)}</option>
                {/* Market đã lưu mà không còn trong danh sách vẫn hiện (bot cũ). */}
                {(markets.some((m) => m.market === values[k]) || values[k] === ""
                  ? markets.map((m) => m.market)
                  : [values[k], ...markets.map((m) => m.market)]
                ).map((m) => (
                  <option key={m} value={m}>
                    {t("marketOption", { label: t(k), market: names.market(m) })}
                  </option>
                ))}
              </Select>
              {errors[k] === undefined ? null : (
                <p id={`hedge-${k}-error`} className="m-0 text-xs font-semibold text-neg-ink">
                  {errors[k]}
                </p>
              )}
            </div>
          ))}
        </div>
        {setupLocked ? <p className={NOTE}>{t("setupLocked")}</p> : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-[12.5px] font-extrabold text-ink">{t("sides.title")}</span>
        <SegmentedControl
          label={t("sides.title")}
          value={values.sides}
          disabled={disabled}
          className="self-start"
          options={[
            { value: "funding", label: t("sides.funding"), disabled: values.venue === "ondo" },
            { value: "random", label: t("sides.random") },
            { value: "fixed", label: t("sides.fixed") },
          ]}
          onValueChange={(v) => {
            onChange({ sides: v });
          }}
        />
      </div>
      {values.venue === "ondo" ? <p className={NOTE}>{t("sides.fundingOndo")}</p> : null}
      <p className={NOTE}>{t.rich("sides.note", { b: (chunks: ReactNode) => <b>{chunks}</b> })}</p>
      <p
        role="note"
        className="m-0 rounded-[14px] bg-warn-bg px-4 py-3.5 text-[13px] leading-normal font-semibold text-warn"
      >
        {t("warn")}
      </p>
      <p className={NOTE}>{t("pastData")}</p>
    </section>
  );
}

/** "BTC-USD" → "BTC" cho câu ngắn ("Long BTC"); tên khác giữ nguyên. */
export function shortName(name: string): string {
  return name.replace(/-USDC?$/, "");
}

function NumField({
  k,
  label,
  unit,
  values,
  onChange,
  errors,
  disabled,
  placeholder,
}: {
  k: keyof HedgeFormValues;
  label: string;
  unit: string;
  values: HedgeFormValues;
  onChange: (patch: Partial<HedgeFormValues>) => void;
  errors: HedgeErrors;
  disabled: boolean;
  placeholder?: string;
}) {
  return (
    <Field label={label} unit={unit} {...(errors[k] === undefined ? {} : { error: errors[k] })}>
      {(fp) => (
        <input
          {...fp}
          name={k}
          className={inputClassName}
          inputMode="decimal"
          value={values[k]}
          disabled={disabled}
          {...(placeholder === undefined ? {} : { placeholder })}
          onChange={(e) => {
            onChange({ [k]: e.target.value });
          }}
        />
      )}
    </Field>
  );
}

function SizeCard({ values, onChange, errors, disabled = false }: HedgeFieldsProps) {
  const t = useTranslations("hedge.form");
  const n = sliceCountOf(values);
  const common = { values, onChange, errors, disabled };
  return (
    <section aria-labelledby="hedge-size" className={CARD}>
      <h2 id="hedge-size" className="m-0 text-[17px] font-extrabold">
        {t("size.title")}
      </h2>
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <NumField k="sizeUsdc" label={t("size.size")} unit={t("units.usdc")} {...common} />
        <NumField k="sliceUsdc" label={t("size.slice")} unit={t("units.usdc")} {...common} />
        <NumField
          k="leverage"
          label={t("size.leverage")}
          unit={t("size.leverageUnit")}
          {...common}
        />
      </div>
      {n === null ? null : <p className={NOTE}>{t("size.slices", { count: n })}</p>}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <NumField
          k="fillRetries"
          label={t("size.retries")}
          unit={t("size.retriesUnit")}
          {...common}
        />
        <NumField k="retryWaitSec" label={t("size.wait")} unit={t("units.sec")} {...common} />
      </div>
      <p className={NOTE}>{t("size.retryNote", { tries: values.fillRetries || t("dash") })}</p>
    </section>
  );
}

function ExitsCard({ values, onChange, errors, disabled = false }: HedgeFieldsProps) {
  const t = useTranslations("hedge.form");
  const common = { values, onChange, errors, disabled };
  return (
    <section aria-labelledby="hedge-exits" className={CARD}>
      <h2 id="hedge-exits" className="m-0 text-[17px] font-extrabold">
        {t("exits.title")}
      </h2>
      <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
        <NumField k="slPct" label={t("exits.sl")} unit={t("exits.pctUnit")} {...common} />
        <NumField k="tpPct" label={t("exits.tp")} unit={t("exits.pctUnit")} {...common} />
        <NumField k="holdMinMin" label={t("exits.holdMin")} unit={t("units.min")} {...common} />
        <NumField k="holdMaxMin" label={t("exits.holdMax")} unit={t("units.min")} {...common} />
      </div>
      <p className={NOTE}>
        {t("exits.note", {
          min: values.holdMinMin || t("dash"),
          max: values.holdMaxMin || t("dash"),
        })}
      </p>
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <NumField k="maxLossUsdc" label={t("exits.maxLoss")} unit={t("units.usdc")} {...common} />
        <NumField
          k="targetVolumeUsdc"
          label={t("exits.target")}
          unit={t("units.usdc")}
          {...common}
        />
        <NumField
          k="marginGuardPct"
          label={t("exits.guard")}
          unit={t("exits.guardUnit")}
          {...common}
        />
      </div>
      <p className={NOTE}>{t("exits.note2", { pct: values.marginGuardPct || "—" })}</p>
    </section>
  );
}
