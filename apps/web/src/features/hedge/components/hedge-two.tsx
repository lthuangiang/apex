"use client";

import type { HedgeTwoMarket, HedgeTwoMarkets } from "@drift/shared";
import { cx, Select } from "@drift/ui";
import { useTranslations } from "next-intl";

import { formatAmount } from "@/lib/format";
import { useMarketNames } from "@/lib/markets";

import { twoSides, type HedgeFormValues } from "../form";

// Phần Market của chế độ Two exchanges (bản phác docs/mockups/hedge màn B, DEC-439, H6e #730): một ô Market (tài sản niêm
// yết trên cả SoDEX và Ondo Perps), hai leg với chiều theo giá hiện tại (Short ở sàn giá cao hơn). Giá là giá gần nhất của
// từng sàn; thiếu giá thì "Not available" và chiều chưa biết (quy tắc 1.8). DeskLabs không chuyển tiền giữa hai sàn.

const NOTE = "m-0 text-[12.5px] leading-normal text-ink-2";

export interface TwoMarketProps {
  values: HedgeFormValues;
  onChange: (patch: Partial<HedgeFormValues>) => void;
  error: string | undefined;
  data: HedgeTwoMarkets | undefined;
  state: "pending" | "error" | "success";
  locked: boolean;
}

/** Market Two exchanges đang chọn trong danh sách (theo market SoDEX). */
export function twoMarketOf(
  data: HedgeTwoMarkets | undefined,
  sodexMarket: string,
): HedgeTwoMarket | null {
  return data?.markets.find((m) => m.sodex.market === sodexMarket) ?? null;
}

export function TwoMarket({ values, onChange, error, data, state, locked }: TwoMarketProps) {
  const t = useTranslations("hedge.form.two");
  const names = useMarketNames();
  const markets = data?.markets ?? [];
  const picked = twoMarketOf(data, values.marketA);
  const listed = markets.some((m) => m.sodex.market === values.marketA);
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1">
        <span className="text-[12.5px] font-extrabold text-ink">{t("market")}</span>
        <Select
          aria-label={t("market")}
          aria-invalid={error === undefined ? undefined : true}
          aria-describedby={error === undefined ? undefined : "hedge-marketA-error"}
          value={values.marketA}
          disabled={locked || markets.length === 0}
          onChange={(e) => {
            const m = markets.find((x) => x.sodex.market === e.target.value);
            onChange({ marketA: m?.sodex.market ?? "", marketOndo: m?.ondo.market ?? "" });
          }}
        >
          <option value="">{t("pick")}</option>
          {/* Market đã lưu mà không còn trong danh sách vẫn hiện (bot cũ). */}
          {listed || values.marketA === "" ? null : (
            <option value={values.marketA}>
              {t("option", { market: names.market(values.marketA) })}
            </option>
          )}
          {markets.map((m) => (
            <option key={m.sodex.market} value={m.sodex.market}>
              {t("option", { market: names.market(m.sodex.market) })}
            </option>
          ))}
        </Select>
        {error === undefined ? null : (
          <p id="hedge-marketA-error" className="m-0 text-xs font-semibold text-neg-ink">
            {error}
          </p>
        )}
        {state === "pending" ? <p className={NOTE}>{t("loading")}</p> : null}
        {state === "error" ? <p className={NOTE}>{t("failed")}</p> : null}
        {state === "success" && markets.length === 0 ? <p className={NOTE}>{t("none")}</p> : null}
      </div>
      <TwoLegs values={values} market={picked} />
      <p className={NOTE}>{t("note")}</p>
    </div>
  );
}

function TwoLegs({ values, market }: { values: HedgeFormValues; market: HedgeTwoMarket | null }) {
  const t = useTranslations("hedge.form.two");
  const tl = useTranslations("hedge.form.legs");
  const tv = useTranslations("common.venue");
  const tm = useTranslations("common.missing");
  const names = useMarketNames();
  const sodexPrice = market?.sodexLast?.price ?? null;
  const ondoPrice = market?.ondoLast?.price ?? null;
  const sides = twoSides(sodexPrice, ondoPrice);
  const digits = names.priceDigits(values.marketA);
  const legs = [
    { venue: "sodex" as const, price: sodexPrice },
    { venue: "ondo" as const, price: ondoPrice },
  ];
  return (
    <div className="flex flex-wrap gap-3.5">
      {legs.map((l) => {
        const side = sides === null ? null : sides.short === l.venue ? "short" : "long";
        return (
          <div
            key={l.venue}
            data-venue={l.venue}
            data-side={side ?? "unknown"}
            className={cx(
              "flex min-w-[180px] flex-[1_1_0] flex-col gap-1.5 rounded-[14px] border border-t-4 border-border px-4 py-3",
              side === "long"
                ? "border-t-pos"
                : side === "short"
                  ? "border-t-neg"
                  : "border-t-border",
            )}
          >
            <span className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-bold">
                <span
                  aria-hidden="true"
                  className={cx(
                    "size-1.5 rounded-full",
                    l.venue === "ondo" ? "bg-ink" : "bg-accent",
                  )}
                />
                {tv(l.venue)}
              </span>
              <span
                className={cx(
                  "text-[13px] font-extrabold",
                  side === "long" ? "text-pos" : side === "short" ? "text-neg" : "text-ink-2",
                )}
              >
                {side === "long" ? tl("long") : side === "short" ? tl("short") : t("sideLater")}
              </span>
            </span>
            <span className="text-xs font-semibold text-ink-2 tabular-nums">
              {l.price === null
                ? t("lastMissing", { missing: tm("notAvailable") })
                : t("last", { price: formatAmount(l.price, digits)?.text ?? l.price })}
              {sides !== null && side === "short" ? ` · ${t("higher", { bp: sides.bp })}` : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}
