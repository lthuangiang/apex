"use client";

import type { HedgeMarket, HedgeTwoMarket } from "@drift/shared";
import { cx } from "@drift/ui";
import { useTranslations } from "next-intl";

import { feeLabels, formatAmount, formatMoney } from "@/lib/format";
import { useMarketNames } from "@/lib/markets";

import { marketOf } from "../api";
import { feePctText, nextLongLeg, oneRound, type HedgeFormValues } from "../form";

// Cột phải của form Hedge: "Legs" (bản phác màn C) và "One round" (màn B). Số trong "One round" tính bằng công thức ghi
// ngay dưới bảng (`oneRound`); thiếu phí của một market thì "Not available" (quy tắc 1.8).

const CARD =
  "flex flex-col gap-2.5 rounded-card border border-border bg-surface p-[18px] lg:px-[22px] lg:py-5";
const NOTE = "m-0 text-[12.5px] leading-normal text-ink-2";

const amount = (v: string) => formatAmount(v)?.text ?? v;

export function HedgeLegs({
  values,
  markets,
}: {
  values: HedgeFormValues;
  markets: readonly HedgeMarket[] | undefined;
}) {
  const t = useTranslations("hedge.form.legs");
  const tf = useTranslations("hedge.form");
  const names = useMarketNames();
  const fa = marketOf(markets, values.marketA)?.fundingRate ?? null;
  const fb = marketOf(markets, values.marketB)?.fundingRate ?? null;
  const { long } = nextLongLeg(values.sides, fa, fb);
  const dash = tf("dash");
  const size = values.sizeUsdc.trim() === "" ? dash : amount(values.sizeUsdc.replace(/,/g, ""));
  const lev = values.leverage.trim() === "" ? dash : values.leverage.trim();
  const legs = (["A", "B"] as const).map((leg) => ({
    leg,
    market: leg === "A" ? values.marketA : values.marketB,
    isLong: leg === long,
  }));
  // Leg Long đứng trước (như bản phác).
  legs.sort((x, y) => Number(y.isLong) - Number(x.isLong));
  return (
    <section aria-labelledby="hedge-legs" className={CARD}>
      <h2 id="hedge-legs" className="m-0 text-[17px] font-extrabold">
        {t("title")}
      </h2>
      <div className="flex flex-wrap gap-3.5">
        {legs.map((l) => (
          <div
            key={l.leg}
            data-side={l.isLong ? "long" : "short"}
            className={cx(
              "flex min-w-[140px] flex-[1_1_0] flex-col gap-2 rounded-[14px] border border-t-4 border-border px-4 py-3.5",
              l.isLong ? "border-t-pos" : "border-t-neg",
            )}
          >
            <span className="flex items-center justify-between gap-2">
              <b>
                {l.market === "" ? t(l.leg === "A" ? "pickA" : "pickB") : names.market(l.market)}
              </b>
              <span className={cx("font-extrabold", l.isLong ? "text-pos" : "text-neg")}>
                {l.isLong ? t("long") : t("short")}
              </span>
            </span>
            <span className="text-xs font-semibold text-ink-2">{t("size", { size, lev })}</span>
          </div>
        ))}
      </div>
      <p className={NOTE}>{t("note")}</p>
    </section>
  );
}

export function HedgeOneRound({
  values,
  markets,
  builderRate,
  venue = "sodex",
  two = null,
}: {
  values: HedgeFormValues;
  markets: readonly HedgeMarket[] | undefined;
  builderRate: number;
  /** Ondo Perps (#734): không builder fee (DEC-421 mục 5), câu chú thích bỏ phần builder fee. */
  venue?: "sodex" | "ondo";
  /**
   * Two exchanges (H6e #730): market đã chọn trên hai sàn. Leg SoDEX có builder fee, leg Ondo không (DEC-439 mục 5); câu
   * chú thích ghi phí theo sàn. null khi chưa chọn market hoặc không phải Two exchanges.
   */
  two?: HedgeTwoMarket | null;
}) {
  const t = useTranslations("hedge.form.round");
  const tv = useTranslations("common.venue");
  const names = useMarketNames();
  const isTwo = values.mode === "two_exchanges";
  const a = isTwo ? (two?.sodex ?? null) : marketOf(markets, values.marketA);
  const b = isTwo ? (two?.ondo ?? null) : marketOf(markets, values.marketB);
  const r = oneRound(values, [a, b], isTwo ? [builderRate, 0] : builderRate);
  const venueRate = (v: "sodex" | "ondo", m: HedgeMarket | null) => {
    const maker = m?.makerFee ?? null;
    const taker = m?.takerFee ?? null;
    return maker === null || taker === null
      ? t("rateMissing", { market: tv(v) })
      : t("rate", { market: tv(v), maker: feePctText(maker), taker: feePctText(taker) });
  };
  const usdc = (v: string | null) =>
    v === null ? t("notAvailable") : t("usdc", { value: formatMoney(v) ?? v });
  const rates = [a, b]
    .filter((m): m is HedgeMarket => m !== null)
    .map((m) =>
      m.makerFee === null || m.takerFee === null
        ? t("rateMissing", { market: names.market(m.market) })
        : t("rate", {
            market: names.market(m.market),
            maker: feePctText(m.makerFee),
            taker: feePctText(m.takerFee),
          }),
    );
  return (
    <section aria-labelledby="hedge-round" className={CARD}>
      <h2 id="hedge-round" className="m-0 text-[17px] font-extrabold">
        {t("title")}
      </h2>
      {r === null ? (
        <p className={NOTE}>{t("empty")}</p>
      ) : (
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr>
              <th className="px-0 py-2 text-left text-[11.5px] font-extrabold tracking-[0.03em] text-ink-2 uppercase">
                {t("item")}
              </th>
              <th className="px-0 py-2 text-right text-[11.5px] font-extrabold tracking-[0.03em] text-ink-2 uppercase">
                {t("value")}
              </th>
            </tr>
          </thead>
          <tbody className="tabular-nums [&_td]:border-t [&_td]:border-border [&_td]:py-3 [&_td]:font-semibold">
            <tr>
              <td>{t("volume")}</td>
              <td className="text-right">{usdc(r.volume)}</td>
            </tr>
            <tr>
              <td colSpan={2} className="text-xs text-ink-2">
                {t("volumeHow", { size: amount(values.sizeUsdc.replace(/,/g, "")) })}
              </td>
            </tr>
            <tr>
              <td>{t("maker")}</td>
              <td className="text-right">{usdc(r.makerFees)}</td>
            </tr>
            <tr>
              <td>{t("taker")}</td>
              <td className="text-right">{usdc(r.takerFees)}</td>
            </tr>
            {/* Không có Target volume: ẩn "Rounds to target" (bản phác màn B). */}
            {r.roundsToTarget === null ? null : (
              <tr>
                <td>{t("rounds")}</td>
                <td className="text-right">{amount(String(r.roundsToTarget))}</td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      <p className={NOTE}>
        {isTwo
          ? two === null
            ? t("noteNoMarketsTwo", { builder: feeLabels(builderRate).pct })
            : t("noteTwo", {
                sodex: venueRate("sodex", a),
                ondo: venueRate("ondo", b),
                builder: feeLabels(builderRate).pct,
              })
          : venue === "ondo"
            ? rates.length === 0
              ? t("noteNoMarketsOndo")
              : t("noteOndo", { rates: rates.join(", ") })
            : rates.length === 0
              ? t("noteNoMarkets", { builder: feeLabels(builderRate).pct })
              : t("note", { rates: rates.join(", "), builder: feeLabels(builderRate).pct })}
      </p>
    </section>
  );
}
