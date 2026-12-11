"use client";

import type { HedgePairs, HedgeTwoMarkets } from "@drift/shared";
import { ComingSoonChip, cx, Field, inputClassName, SegmentedControl } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo, type ReactNode } from "react";

import { formatAmount, stepDecimals } from "@/lib/format";
import { useMarketNames } from "@/lib/markets";

import { Picker } from "../../bots/components/picker";
import { useOndoMarkets } from "../../bots/ondo";
import {
  fundingText,
  nextLongLeg,
  sliceCountOf,
  togetherText,
  type HedgeFormValues,
  type HedgeParseText,
} from "../form";
import { hedgeOneItems } from "../pickers";

import { TwoMarket } from "./hedge-two";

// Cột trái của form Hedge (bản phác docs/mockups/hedge màn B, C): Mode, Size and slices, Exits. `one_exchange` trên SoDEX,
// hoặc trên Ondo Perps khi team bật Ondo (#734, DEC-438): chọn sàn, cặp gợi ý, tự chọn cặp, Sides each round. `two_exchanges`
// (H6e #730, DEC-439) khi team bật Ondo: một Market chung trên SoDEX và Ondo Perps, chiều theo giá; tắt Ondo thì "Two
// exchanges" khoá "Coming soon".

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
  /** Key Ondo mainnet khi đang chọn Ondo hoặc Two exchanges (`missing` = đã đọc mà không có key). */
  ondoKey?: { last4: string | null; missing: boolean } | undefined;
  /** Market Two exchanges (`/team/hedge/two-markets`); chỉ đọc khi đang chọn Two exchanges. */
  two?: { data: HedgeTwoMarkets | undefined; state: "pending" | "error" | "success" } | undefined;
}

/** Câu lỗi i18n cho `parseHedge`. */
export function useHedgeParseText(): HedgeParseText {
  const t = useTranslations("hedge.form");
  const tb = useTranslations("createBot.errors");
  const names = useMarketNames();
  return {
    required: t("required"),
    invalid: tb("fieldRequired"),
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
  two,
}: HedgeFieldsProps) {
  const t = useTranslations("hedge.form");
  const locked = setupLocked || disabled;
  return (
    <section aria-labelledby="hedge-mode" className={CARD}>
      <h2 id="hedge-mode" className="m-0 text-[17px] font-extrabold">
        {t("mode.title")}
      </h2>
      {/* Two exchanges (DEC-439) chỉ chọn được khi team bật Ondo; đổi chế độ thì bỏ market đang chọn (tên khác nhau). */}
      <div role="radiogroup" aria-labelledby="hedge-mode" className="flex flex-wrap gap-3.5">
        {(
          [
            { mode: "two_exchanges", title: t("mode.two"), body: t("mode.twoBody") },
            { mode: "one_exchange", title: t("mode.one"), body: t("mode.oneBody") },
          ] as const
        ).map((o) => {
          const on = values.mode === o.mode;
          const off = o.mode === "two_exchanges" && !ondoAvailable;
          return (
            <button
              key={o.mode}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={(locked && !on) || off}
              onClick={() => {
                if (!on)
                  onChange({
                    mode: o.mode,
                    venue: "sodex",
                    marketA: "",
                    marketB: "",
                    marketOndo: "",
                  });
              }}
              className={cx(
                "flex min-w-[220px] flex-[1_1_0] flex-col gap-1 rounded-[14px] px-4 py-3.5 text-left disabled:cursor-not-allowed",
                on ? "border-2 border-accent bg-accent-tint/40" : "border border-border bg-surface",
                off ? "opacity-70" : "",
              )}
            >
              <span className="flex flex-wrap items-center gap-2">
                <b>{o.title}</b>
                {off ? <ComingSoonChip label={t("comingSoon")} /> : null}
              </span>
              <span className={NOTE}>{o.body}</span>
            </button>
          );
        })}
      </div>
      {values.mode === "two_exchanges" ? (
        <>
          <TwoMarket
            values={values}
            onChange={onChange}
            error={errors.marketA}
            data={two?.data}
            state={two?.state ?? "pending"}
            locked={locked}
          />
          <OndoKeyLine ondoKey={ondoKey} two />
          {setupLocked ? <p className={NOTE}>{t("setupLocked")}</p> : null}
        </>
      ) : (
        <OneExchange
          values={values}
          onChange={onChange}
          errors={errors}
          pairs={pairs}
          pairsState={pairsState}
          setupLocked={setupLocked}
          disabled={disabled}
          ondoAvailable={ondoAvailable}
          ondoKey={ondoKey}
        />
      )}
    </section>
  );
}

/** Key Ondo đang dùng ("Uses key ••4f2a"), hoặc cảnh báo chưa có key kèm link Settings › Ondo Perps. */
function OndoKeyLine({
  ondoKey,
  two = false,
}: {
  ondoKey: HedgeFieldsProps["ondoKey"];
  /** Two exchanges: chỉ leg Ondo dùng key Ondo (câu riêng, không nói market / phí đến từ Ondo). */
  two?: boolean;
}) {
  const tk = useTranslations("createBot.venue");
  const t = useTranslations("hedge.form.two");
  return (
    <>
      {typeof ondoKey?.last4 === "string" ? (
        <p className={NOTE}>
          {two
            ? t.rich("usesKey", { b: (c: ReactNode) => <b>{c}</b>, last4: ondoKey.last4 })
            : tk.rich("usesKey", { b: (c: ReactNode) => <b>{c}</b>, last4: ondoKey.last4 })}
        </p>
      ) : null}
      {ondoKey?.missing === true ? (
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
    </>
  );
}

function OneExchange({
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
  const names = useMarketNames();
  const locked = setupLocked || disabled;
  const markets = pairs?.markets ?? [];
  const tp = useTranslations("createBot.marketPicker");
  const tOndo = useTranslations("createBot.ondoMarkets");
  // Ondo Perps: market đã có bot team giữ hoặc bị Ondo tắt thì khoá kèm lý do (như OndoMarketPicker, DEC-423 mục 6).
  const ondo = useOndoMarkets(values.venue === "ondo" && !locked);
  const marketNames = markets.map((m) => m.market).join(",");
  const [itemsA, itemsB] = useMemo(() => {
    const list = marketNames === "" ? [] : marketNames.split(",");
    const ondoOf = (m: string) => ondo.data?.items.find((x) => x.market === m);
    const labels = (other: string, otherLabel: string) => ({
      popular: tp("popular"),
      all: tp("quote", { quote: "USD" }),
      name: (m: string) => names.market(m),
      price: (m: string) => {
        if (values.venue === "ondo") {
          const o = ondoOf(m);
          return o?.last == null
            ? undefined
            : formatAmount(o.last, o.tickSize == null ? null : stepDecimals(o.tickSize))?.text;
        }
        const last = names.info(m)?.last ?? null;
        return last === null ? undefined : formatAmount(last, names.priceDigits(m))?.text;
      },
      lock: (m: string) => {
        // Hai leg phải là hai market khác nhau: market của ô kia khoá, chữ phụ là tên ô đó ("Market A").
        if (m === other) return { reason: otherLabel };
        if (values.venue !== "ondo") return undefined;
        const o = ondoOf(m);
        if (o === undefined) return undefined;
        if (o.takenBy !== null)
          return {
            reason: o.takenBy.mine
              ? tOndo("takenMine", { name: o.takenBy.name ?? "" })
              : tOndo("takenTeammate"),
          };
        return o.disabled ? { reason: undefined } : undefined;
      },
    });
    return [
      hedgeOneItems(list, values.marketA, labels(values.marketB, t("marketB"))),
      hedgeOneItems(list, values.marketB, labels(values.marketA, t("marketA"))),
    ];
  }, [marketNames, ondo.data, values.venue, values.marketA, values.marketB, tp, tOndo, t, names]);
  const fundingOf = (m: string) =>
    fundingText(markets.find((x) => x.market === m)?.fundingRate ?? null);
  const picked = (a: string, b: string) =>
    (values.marketA === a && values.marketB === b) ||
    (values.marketA === b && values.marketB === a);
  return (
    <>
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
        {values.venue === "ondo" ? <OndoKeyLine ondoKey={ondoKey} /> : null}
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
              <Field label={t(k)} {...(errors[k] === undefined ? {} : { error: errors[k] })}>
                {(p) => (
                  <Picker
                    items={k === "marketA" ? itemsA : itemsB}
                    value={values[k]}
                    disabled={locked || markets.length === 0}
                    inputProps={{ ...p, name: k }}
                    placeholder={tp("placeholder")}
                    loading={pairsState === "pending"}
                    noMatch={(q) => tp("noMatch", { q })}
                    sheetTitle={tp("sheetTitle")}
                    // Market đã lưu mà không còn trong danh sách vẫn hiện tên (bot cũ).
                    selectedLabel={values[k] === "" ? undefined : names.market(values[k])}
                    onChange={(v) => {
                      onChange({ [k]: v });
                    }}
                  />
                )}
              </Field>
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
    </>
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
        {values.mode === "two_exchanges" ? (
          <NumField k="maxGapPct" label={t("size.gap")} unit={t("units.pct")} {...common} />
        ) : null}
      </div>
      <p className={NOTE}>
        {values.mode === "two_exchanges"
          ? t("size.retryNoteTwo", {
              tries: values.fillRetries || t("dash"),
              gap: values.maxGapPct || t("dash"),
            })
          : t("size.retryNote", { tries: values.fillRetries || t("dash") })}
      </p>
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
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <NumField k="earlyCloseUsdc" label={t("exits.early")} unit={t("units.usdc")} {...common} />
      </div>
      <p className={NOTE}>{t("exits.earlyNote")}</p>
    </section>
  );
}
