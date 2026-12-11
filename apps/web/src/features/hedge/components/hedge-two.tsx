"use client";

import type { HedgeTwoMarket, HedgeTwoMarkets } from "@drift/shared";
import { cx, Field } from "@drift/ui";
import { useTranslations } from "next-intl";
import { useMemo } from "react";

import { formatAmount } from "@/lib/format";
import { useMarketNames } from "@/lib/markets";

import { Picker } from "../../bots/components/picker";
import { useOndoMarkets } from "../../bots/ondo";
import { twoSides, type HedgeFormValues } from "../form";
import { hedgeTwoItems } from "../pickers";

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
  const tp = useTranslations("createBot.marketPicker");
  const tOndo = useTranslations("createBot.ondoMarkets");
  // Market Ondo đã có bot team giữ (DEC-423 mục 6): khoá kèm lý do như OndoMarketPicker; api vẫn kiểm lại.
  const ondo = useOndoMarkets(!locked);
  const items = useMemo(
    () =>
      hedgeTwoItems(markets, ondo.data?.items, values.marketOndo, {
        popular: tp("popular"),
        all: tp("quote", { quote: "USD" }),
        name: (m) => names.market(m),
        prices: (m, sodex, ondoPrice) => {
          const digits = names.priceDigits(m.sodex.market);
          return t("prices", {
            sodex: formatAmount(sodex, digits)?.text ?? sodex,
            ondo: formatAmount(ondoPrice, digits)?.text ?? ondoPrice,
          });
        },
        onBoth: t("onBoth"),
        taken: (o) =>
          o.takenBy === null
            ? undefined
            : o.takenBy.mine
              ? tOndo("takenMine", { name: o.takenBy.name ?? "" })
              : tOndo("takenTeammate"),
      }),
    [markets, ondo.data, values.marketOndo, tp, tOndo, t, names],
  );
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1">
        <Field label={t("market")} {...(error === undefined ? {} : { error })}>
          {(p) => (
            <Picker
              items={items}
              value={values.marketA}
              disabled={locked || markets.length === 0}
              inputProps={{ ...p, name: "marketA" }}
              placeholder={tp("placeholder")}
              loading={state === "pending"}
              noMatch={(q) => tp("noMatch", { q })}
              sheetTitle={tp("sheetTitle")}
              // Market đã lưu mà không còn trong danh sách vẫn hiện tên (bot cũ).
              selectedLabel={values.marketA === "" ? undefined : names.market(values.marketA)}
              onChange={(v) => {
                const m = markets.find((x) => x.sodex.market === v);
                onChange({ marketA: m?.sodex.market ?? "", marketOndo: m?.ondo.market ?? "" });
              }}
            />
          )}
        </Field>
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
