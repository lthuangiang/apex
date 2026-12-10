"use client";

import {
  BotState,
  dec,
  hedgeViewResponseSchema,
  ReasonCode,
  type BotSummary,
  type HedgeLegView,
  type HedgeView,
} from "@drift/shared";
import { cx } from "@drift/ui";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";

import { api } from "@/lib/api";
import { formatAmount, formatDateTime, formatMoney } from "@/lib/format";
import { useMarketNames } from "@/lib/markets";

import { fundingText } from "../form";

import { shortName } from "./hedge-fields";

// Trading Agent của bot Hedge `one_exchange` (bản phác docs/mockups/hedge màn F, trạng thái pause màn E; #714). Số đọc từ
// `GET /api/v1/bots/:id/hedge` (state engine, sổ cái theo fill thật). Thiếu số thì "Not available", không bao giờ 0
// (quy tắc 1.8). Nút Edit / Pause / Stop là của trang Agent chung.

const CARD =
  "flex min-w-0 flex-col gap-3.5 rounded-card border border-border bg-surface p-5 lg:px-[22px]";
const TH =
  "px-2.5 py-2 text-right text-[11.5px] font-extrabold tracking-[0.03em] whitespace-nowrap text-ink-2 uppercase first:pl-0 first:text-left last:pr-0";
const TD =
  "border-t border-border px-2.5 py-3 text-right font-semibold whitespace-nowrap tabular-nums first:pl-0 first:text-left last:pr-0";

const tone = (v: string | null) =>
  v === null || dec(v).toDecimalPlaces(2).isZero()
    ? ""
    : dec(v).isNegative()
      ? "text-neg"
      : "text-pos";

export function useHedgeView(botId: string, live: boolean) {
  return useQuery({
    queryKey: ["hedge-view", botId],
    queryFn: () => api("GET", `/api/v1/bots/${botId}/hedge`, hedgeViewResponseSchema),
    refetchInterval: live ? 5_000 : false,
  });
}

const clock = (v: string | number) => formatDateTime(v).split(", ").at(-1) ?? "";

/**
 * Khoảng đóng vòng như bản phác ("closes in 9–21 min"): thời gian giữ là ngẫu nhiên trong [holdMin, holdMax], nên hiện phần
 * còn lại của khoảng đó tính từ lúc bắt đầu giữ, không lộ mốc engine đã bốc.
 */
export function closesInRange(
  v: Pick<HedgeView, "holdStartedAt" | "holdMinMin" | "holdMaxMin">,
  now: number,
): { low: number; high: number } | null {
  if (v.holdStartedAt === null) return null;
  const held = Math.max(0, (now - Date.parse(v.holdStartedAt)) / 60_000);
  return {
    low: Math.max(0, Math.ceil(v.holdMinMin - held)),
    high: Math.max(0, Math.ceil(v.holdMaxMin - held)),
  };
}

/** Dòng phụ dưới tên bot: "Round 12 · holding · closes in 9–21 min · sides follow funding". */
export function useHedgeSubline() {
  const t = useTranslations("hedge.agent");
  return (v: HedgeView, now: number): string => {
    const parts = [v.round === 0 ? t("noRound") : t("round", { round: v.round })];
    parts.push(t(`phase.${v.phase}`));
    const range = v.phase === "holding" ? closesInRange(v, now) : null;
    if (range !== null)
      parts.push(
        range.high === 0
          ? t("closesSoon")
          : range.low === range.high
            ? t("closesIn", { mins: range.high })
            : t("closesInRange", { low: range.low, high: range.high }),
      );
    parts.push(t(`sides.${v.sides}`));
    return parts.join(" · ");
  };
}

const liveState = (bot: BotSummary) =>
  bot.state !== BotState.stopped && bot.state !== BotState.archived && bot.state !== BotState.draft;

/** Dòng phụ đặt ngay dưới tên bot trong hero của trang Agent (bản phác màn F). Cùng query với `HedgeAgent`. */
export function HedgeSubline({ bot, serverTime }: { bot: BotSummary; serverTime: string }) {
  const q = useHedgeView(bot.id, liveState(bot));
  const sub = useHedgeSubline();
  const v = q.data?.view;
  if (v === undefined || v === null) return null;
  return (
    <span className="text-[13px] font-semibold text-ink-2" data-testid="hedge-subline">
      {sub(v, Date.parse(serverTime))}
    </span>
  );
}

export function HedgeAgent({ bot, serverTime }: { bot: BotSummary; serverTime: string }) {
  const t = useTranslations("hedge.agent");
  const tm = useTranslations("common.missing");
  const names = useMarketNames();
  const q = useHedgeView(bot.id, liveState(bot));
  const v = q.data?.view;
  if (q.isPending) return null;
  if (q.isError)
    return (
      <p className="m-0 rounded-card border border-border bg-surface px-5 py-3.5 text-sm text-ink-2">
        {t("failed")}
      </p>
    );
  if (v === undefined || v === null)
    return (
      <p className="m-0 rounded-card border border-border bg-surface px-5 py-3.5 text-sm text-ink-2">
        {t("notStarted")}
      </p>
    );
  const now = Date.parse(serverTime);
  const money = (x: string | null, signed = false) =>
    x === null ? tm("notAvailable") : (formatMoney(x, signed) ?? x);
  const int = (x: string) => formatAmount(dec(x).toDecimalPlaces(0).toString(), 0)?.text ?? x;
  const price = (m: string, x: string | null) =>
    x === null ? tm("notAvailable") : (formatAmount(x, names.priceDigits(m))?.text ?? x);
  const short = (m: string) => shortName(names.market(m));
  const open = v.legs.filter((l) => l.side !== null);
  const longLeg = open.find((l) => l.side === "long");
  const shortLeg = open.find((l) => l.side === "short");
  const combined = open.reduce<string | null>(
    (sum, l) =>
      sum === null || l.unrealizedPnl === null ? null : dec(sum).add(l.unrealizedPnl).toString(),
    "0",
  );
  const heldMins =
    v.holdStartedAt === null
      ? null
      : Math.max(0, Math.floor((now - Date.parse(v.holdStartedAt)) / 60_000));
  const status =
    v.slice !== null && v.slice.dir === "in"
      ? t("legs.slice", {
          index: v.slice.index,
          of: v.slice.of,
          try: v.slice.tries,
          max: v.slice.maxTries,
        })
      : v.slice !== null
        ? t("legs.closingSlice", { index: v.slice.index, of: v.slice.of })
        : v.phase === "holding" && heldMins !== null
          ? t("legs.held", { of: v.slicesPlanned, mins: heldMins })
          : null;
  const why = (w: HedgeView["rounds"][number]["why"], long: string) =>
    w === "funding_lower" ? t("why.funding_lower", { market: short(long) }) : t(`why.${w}`);
  const mismatch = bot.state === BotState.paused && bot.reasonCode === ReasonCode.hedgeLegsMismatch;
  // Bot không chạy: giá / funding không cập nhật nữa, nên uPnL, Net, Funding, To liquidation là số tại lần engine ghi cuối.
  const asOf = bot.state !== BotState.running && v.stateAt !== null ? clock(v.stateAt) : null;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {mismatch ? <LegsMismatch legs={v.legs} /> : null}
      <dl className="m-0 grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        <Kpi label={t("kpi.volume")} value={int(v.totals.volume)}>
          {v.totals.targetVolume === null
            ? t("kpi.noTarget")
            : t("kpi.ofTarget", { target: int(v.totals.targetVolume) })}
        </Kpi>
        <Kpi label={t("kpi.fees")} value={money(v.totals.fees)}>
          {t("kpi.usdc")}
        </Kpi>
        <Kpi label={t("kpi.net")} value={money(v.totals.net, true)} className={tone(v.totals.net)}>
          {t("kpi.netSub", { maxLoss: int(v.totals.maxLoss) })}
          {asOf === null ? null : ` · ${t("asOf", { time: asOf })}`}
        </Kpi>
        <Kpi
          label={t("kpi.cost")}
          value={
            v.totals.costPerMillion === null
              ? tm("notAvailable")
              : int(v.totals.costPerMillion).replace("-", "−")
          }
        >
          {v.totals.costPerMillion !== null && dec(v.totals.costPerMillion).isNegative()
            ? t("kpi.costGain")
            : t("kpi.costSub")}
        </Kpi>
      </dl>

      <section aria-labelledby="hedge-open" className={CARD}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="hedge-open" className="m-0 text-[17px] font-extrabold">
            {v.round === 0 ? t("legs.titleNoRound") : t("legs.title", { round: v.round })}
          </h2>
          {status === null && asOf === null ? null : (
            <span className="text-xs font-semibold text-ink-2">
              {[status, asOf === null ? null : t("asOf", { time: asOf })]
                .filter((x) => x !== null)
                .join(" · ")}
            </span>
          )}
        </div>
        {open.length === 0 ? (
          <p className="m-0 text-sm text-ink-2">{t("legs.none")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  {(
                    [
                      "market",
                      "side",
                      "size",
                      "entry",
                      "sl",
                      "tp",
                      "funding",
                      "liq",
                      "upnl",
                    ] as const
                  ).map((k) => (
                    <th key={k} className={TH}>
                      {t(`legs.cols.${k}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {open.map((l) => (
                  <tr key={l.market}>
                    <td className={TD}>
                      <b>{names.market(l.market)}</b>
                    </td>
                    <td
                      className={cx(
                        TD,
                        "font-extrabold",
                        l.side === "long" ? "text-pos" : "text-neg",
                      )}
                    >
                      {l.side === "long" ? t("long") : t("short")}
                    </td>
                    <td className={TD}>{int(l.sizeUsdc)}</td>
                    <td className={TD}>{price(l.market, l.entry)}</td>
                    <td className={TD}>{price(l.market, l.stopLoss)}</td>
                    <td className={TD}>{price(l.market, l.takeProfit)}</td>
                    <td className={TD}>{fundingText(l.fundingRate) ?? tm("notAvailable")}</td>
                    <td className={TD}>
                      {l.liquidationRoomPct === null
                        ? tm("notAvailable")
                        : t("legs.liqLeft", {
                            pct: dec(l.liquidationRoomPct).toDecimalPlaces(0).toFixed(0),
                          })}
                    </td>
                    <td className={cx(TD, tone(l.unrealizedPnl))}>
                      {money(l.unrealizedPnl, true)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {longLeg === undefined || shortLeg === undefined || v.sidesWhy === null ? null : (
          <p className="m-0 text-[12.5px] leading-normal font-medium text-ink-2">
            {t("legs.note", {
              long: short(longLeg.market),
              short: short(shortLeg.market),
              why: t(`legs.because.${v.sidesWhy}`, { market: short(longLeg.market) }),
              upnl: money(combined, true),
            })}
          </p>
        )}
        {open.length === 0 ? null : (
          <p className="m-0 text-[12.5px] leading-normal font-medium text-ink-2">
            {t("legs.liqNote", {
              guard: dec(v.marginGuardPct).toDecimalPlaces(0).toFixed(0),
            })}
          </p>
        )}
      </section>

      <section aria-labelledby="hedge-rounds" className={CARD}>
        <h2 id="hedge-rounds" className="m-0 text-[17px] font-extrabold">
          {t("rounds.title")}
        </h2>
        {v.rounds.length === 0 ? (
          <p className="m-0 text-sm text-ink-2">{t("rounds.none")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  {(
                    ["round", "long", "short", "why", "held", "volume", "fees", "net"] as const
                  ).map((k) => (
                    <th key={k} className={TH}>
                      {t(`rounds.cols.${k}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {v.rounds.flatMap((r) => [
                  <tr key={r.round}>
                    <td className={TD}>{r.round}</td>
                    <td className={cx(TD, "font-extrabold text-pos")}>{short(r.long)}</td>
                    <td className={cx(TD, "font-extrabold text-neg")}>{short(r.short)}</td>
                    <td className={TD}>{why(r.why, r.long)}</td>
                    <td className={TD}>
                      {r.heldMs === null
                        ? tm("notAvailable")
                        : t("rounds.mins", { mins: Math.round(r.heldMs / 60_000) })}
                    </td>
                    <td className={TD}>{int(r.volume)}</td>
                    <td className={TD}>{money(r.fees)}</td>
                    <td className={cx(TD, tone(r.net))}>{money(r.net, true)}</td>
                  </tr>,
                  ...(r.ended === null
                    ? []
                    : [
                        <tr key={`${String(r.round)}-ended`}>
                          <td
                            colSpan={8}
                            className={cx(TD, "text-left text-xs whitespace-normal text-ink-2")}
                          >
                            {t("rounds.ended", { round: r.round, text: r.ended })}
                          </td>
                        </tr>,
                      ]),
                ])}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Kpi({
  label,
  value,
  children,
  className,
}: {
  label: string;
  value: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-[16px] border border-border bg-surface px-[18px] py-4">
      <dt className="text-[11.5px] font-extrabold tracking-[0.03em] text-ink-2 uppercase">
        {label}
      </dt>
      <dd className={cx("m-0 text-[25px] font-extrabold tabular-nums", className)}>{value}</dd>
      <dd className="m-0 text-xs font-semibold text-ink-2">{children}</dd>
    </div>
  );
}

/**
 * Màn E: vị thế thật hai leg engine đọc trên sàn (`real`, không phải sổ cái), kèm lúc đọc. Tiêu đề "Paused: legs don’t
 * match." đã có ở hero (lý do pause), nên ở đây không lặp lại. Chưa đọc được leg nào thì "Not available".
 */
function LegsMismatch({ legs }: { legs: readonly HedgeLegView[] }) {
  const t = useTranslations("hedge.agent.mismatch");
  const tm = useTranslations("common.missing");
  const names = useMarketNames();
  const size = (l: HedgeLegView | undefined) =>
    l?.real == null
      ? tm("notAvailable")
      : t("leg", {
          size:
            formatAmount(dec(l.real.sizeUsdc).toDecimalPlaces(0).toString(), 0)?.text ??
            l.real.sizeUsdc,
          side: l.real.side === null ? t("flat") : t(l.real.side),
        });
  const market = (l: HedgeLegView | undefined) =>
    l === undefined ? tm("notAvailable") : names.market(l.market);
  const reads = legs.flatMap((l) => (l.real == null ? [] : [Date.parse(l.real.at)]));
  return (
    <div
      role="alert"
      className="rounded-[14px] bg-neg-bg px-4 py-3.5 text-[13px] leading-normal font-semibold text-neg-text"
    >
      {t("body", { ma: market(legs[0]), a: size(legs[0]), mb: market(legs[1]), b: size(legs[1]) })}
      {reads.length === 0 ? null : (
        <>
          <br />
          <span className="text-xs">{t("readAt", { time: clock(Math.min(...reads)) })}</span>
        </>
      )}
    </div>
  );
}
