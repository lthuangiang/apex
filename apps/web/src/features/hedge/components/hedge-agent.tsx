"use client";

import {
  BotState,
  dec,
  Decimal,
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

// Trading Agent của bot Hedge (bản phác docs/mockups/hedge màn F `one_exchange`, màn D `two_exchanges` H6e #730, trạng thái
// màn E; #714). Số đọc từ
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
    // Two exchanges: chiều luôn theo giá (Short ở sàn giá cao hơn), không theo `sides` của config.
    parts.push(v.mode === "two_exchanges" ? t("sides.price") : t(`sides.${v.sides}`));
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
  const tv = useTranslations("common.venue");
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
  const two = v.mode === "two_exchanges";
  // Two exchanges: hai leg cùng tài sản, nên gọi leg theo sàn ("SoDEX" / "Ondo Perps") thay cho tên market.
  const short = (m: string) => {
    const leg = two ? v.legs.find((l) => l.market === m) : undefined;
    return leg === undefined ? shortName(names.market(m)) : tv(leg.venue);
  };
  // Two exchanges (màn D): hiện cả hai leg khi vòng đã có vị thế, kể cả leg còn phẳng trong lúc vào phần đầu.
  const open =
    two && v.legs.some((l) => l.side !== null) ? v.legs : v.legs.filter((l) => l.side !== null);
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
  // Đóng sớm (DEC-441): hiện mục tiêu khi config có.
  const early =
    v.earlyCloseUsdc === null || v.earlyCloseUsdc === undefined
      ? null
      : t("legs.earlyAt", { target: money(v.earlyCloseUsdc) });
  const why = (w: HedgeView["rounds"][number]["why"], long: string) =>
    w === "funding_lower" ? t("why.funding_lower", { market: short(long) }) : t(`why.${w}`);
  const mismatch = bot.state === BotState.paused && bot.reasonCode === ReasonCode.hedgeLegsMismatch;
  const venueDown = bot.state === BotState.paused && bot.reasonCode === ReasonCode.hedgeVenueDown;
  const gapWait = bot.state === BotState.running && v.gap?.waiting === true ? v.gap : null;
  // DEC-444: sàn không phản hồi: bot vẫn running, chờ sàn về rồi tự chạy tiếp (15 phút mới pause).
  const venueWait = bot.state === BotState.running ? (v.venueWaiting ?? null) : null;
  const waitedMins =
    venueWait === null
      ? null
      : Math.max(0, Math.floor((now - Date.parse(venueWait.since)) / 60_000));
  // Bot không chạy: giá / funding không cập nhật nữa, nên uPnL, Net, Funding, To liquidation là số tại lần engine ghi cuối.
  const asOf = bot.state !== BotState.running && v.stateAt !== null ? clock(v.stateAt) : null;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {mismatch ? <LegsMismatch legs={v.legs} two={two} /> : null}
      {/* Màn E: tiêu đề "Paused: one exchange is not responding." đã ở hero; ở đây là phần giải thích. */}
      {venueDown ? (
        <p
          role="alert"
          className="m-0 rounded-[14px] bg-warn-bg px-4 py-3.5 text-[13px] leading-normal font-semibold text-warn"
        >
          {/* Engine ghi sàn nào không phản hồi (state `venueDown`); state cũ không có thì câu chung. */}
          {v.venueDown === null
            ? t("venueDown")
            : v.venueDown.cause === "ws"
              ? t("venueDownWs", { venue: tv(v.venueDown.venue) })
              : v.venueDown.cause === "price"
                ? t("venueDownPrice", { venue: tv(v.venueDown.venue) })
                : t("venueDownNamed", { venue: tv(v.venueDown.venue) })}
        </p>
      ) : null}
      {venueWait === null ? null : (
        <div
          role="status"
          className="flex flex-col gap-1 rounded-[14px] bg-warn-bg px-4 py-3.5 text-[13px] leading-normal font-semibold text-warn"
        >
          <b>{t("venueWait.title", { venue: tv(venueWait.venue) })}</b>
          <span>
            {t("venueWait.body", {
              venue: tv(venueWait.venue),
              time: clock(venueWait.since),
              mins: waitedMins ?? 0,
            })}
          </span>
        </div>
      )}
      {gapWait === null || venueWait !== null ? null : (
        <div
          role="status"
          className="flex flex-col gap-1 rounded-[14px] bg-warn-bg px-4 py-3.5 text-[13px] leading-normal font-semibold text-warn"
        >
          <b>{t("gap.title")}</b>
          <span>
            {t("gap.body", {
              gap: gapWait.pct ?? tm("notAvailable"),
              limit: gapWait.limitPct,
            })}
          </span>
        </div>
      )}
      <dl className="m-0 grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        <Kpi label={t("kpi.volume")} value={int(v.totals.volume)}>
          {v.totals.targetVolume === null
            ? t("kpi.noTarget")
            : t("kpi.ofTarget", { target: int(v.totals.targetVolume) })}
        </Kpi>
        <Kpi label={t("kpi.fees")} value={money(v.totals.fees)}>
          {two ? t("kpi.usdcBoth") : t("kpi.usdc")}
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
            {v.round === 0
              ? t("legs.titleNoRound")
              : two
                ? t("legs.titleSlices", { round: v.round })
                : t("legs.title", { round: v.round })}
          </h2>
          {status === null && asOf === null && early === null ? null : (
            <span className="text-xs font-semibold text-ink-2">
              {[status, early, asOf === null ? null : t("asOf", { time: asOf })]
                .filter((x) => x !== null)
                .join(" · ")}
            </span>
          )}
        </div>
        {two ? <SliceStrip v={v} /> : null}
        {open.length === 0 ? (
          <p className="m-0 text-sm text-ink-2">{t("legs.none")}</p>
        ) : two ? (
          <TwoLegsTable v={v} legs={open} />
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
        {two ? <TwoLegsNote v={v} /> : null}
        {two || longLeg === undefined || shortLeg === undefined || v.sidesWhy === null ? null : (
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
function LegsMismatch({ legs, two }: { legs: readonly HedgeLegView[]; two: boolean }) {
  const t = useTranslations("hedge.agent.mismatch");
  const tm = useTranslations("common.missing");
  const tv = useTranslations("common.venue");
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
  // Two exchanges: hai leg cùng market, gọi theo sàn ("SoDEX shows 1,400 short, Ondo Perps 1,200 long", màn E).
  const market = (l: HedgeLegView | undefined) =>
    l === undefined ? tm("notAvailable") : two ? tv(l.venue) : names.market(l.market);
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

/**
 * Màn D: dải phần của vòng ("Round 7 · slices"): phần đã vào đủ hai leg, phần đang vào, phần chưa vào. Lúc giữ / ra thì mọi
 * phần đã vào. Chưa có kế hoạch phần thì không hiện.
 */
function SliceStrip({ v }: { v: HedgeView }) {
  const t = useTranslations("hedge.agent.legs");
  if (v.slicesPlanned === 0 || v.round === 0) return null;
  const entering = v.slice?.dir === "in";
  const filled =
    entering && v.slice !== null
      ? v.slice.index - 1
      : v.phase === "holding" || v.phase === "exiting" || v.phase === "unwinding"
        ? v.slicesPlanned
        : 0;
  const current = entering && v.slice !== null ? v.slice.index : null;
  return (
    <ol
      aria-label={t("strip", { filled, of: v.slicesPlanned })}
      className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(24px,1fr))] gap-1 p-0"
    >
      {Array.from({ length: v.slicesPlanned }, (_, i) => i + 1).map((n) => (
        <li
          key={n}
          data-slice={n <= filled ? "filled" : n === current ? "current" : "next"}
          className={cx(
            "flex h-6 items-center justify-center rounded-[6px] text-[11px] font-bold tabular-nums",
            n <= filled
              ? "bg-pos-bg text-pos"
              : n === current
                ? "border-2 border-accent bg-surface text-ink"
                : "bg-surface-2 text-ink-2",
          )}
        >
          {n}
        </li>
      ))}
    </ol>
  );
}

/** Màn D: bảng hai leg theo sàn: chiều, đã khớp / size mỗi leg, giá vào, SL / TP trên sổ của sàn, khoảng thanh lý, uPnL. */
function TwoLegsTable({ v, legs }: { v: HedgeView; legs: readonly HedgeLegView[] }) {
  const t = useTranslations("hedge.agent");
  const tm = useTranslations("common.missing");
  const tv = useTranslations("common.venue");
  const names = useMarketNames();
  const int = (x: string) => formatAmount(dec(x).toDecimalPlaces(0).toString(), 0)?.text ?? x;
  const price = (m: string, x: string | null) =>
    x === null ? tm("notAvailable") : (formatAmount(x, names.priceDigits(m))?.text ?? x);
  const money = (x: string | null) =>
    x === null ? tm("notAvailable") : (formatMoney(x, true) ?? x);
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr>
            {(["leg", "side", "filled", "entry", "sl", "tp", "liq", "upnl"] as const).map((k) => (
              <th key={k} className={TH}>
                {t(`legs.cols.${k}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {legs.map((l) => (
            <tr key={l.venue} data-venue={l.venue}>
              <td className={TD}>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={cx(
                      "size-1.5 rounded-full",
                      l.venue === "ondo" ? "bg-ink" : "bg-accent",
                    )}
                  />
                  <b>{tv(l.venue)}</b>
                </span>
              </td>
              <td
                className={cx(
                  TD,
                  "font-extrabold",
                  l.side === "long" ? "text-pos" : l.side === "short" ? "text-neg" : "text-ink-2",
                )}
              >
                {l.side === "long" ? t("long") : l.side === "short" ? t("short") : t("legs.flat")}
              </td>
              <td className={TD}>
                {t("legs.filledOf", { filled: int(l.sizeUsdc), size: int(v.sizeUsdc) })}
              </td>
              <td className={TD}>{price(l.market, l.entry)}</td>
              <td className={TD}>{price(l.market, l.stopLoss)}</td>
              <td className={TD}>{price(l.market, l.takeProfit)}</td>
              <td className={TD}>
                {l.liquidationRoomPct === null
                  ? tm("notAvailable")
                  : t("legs.liqLeft", {
                      pct: dec(l.liquidationRoomPct).toDecimalPlaces(0).toFixed(0),
                    })}
              </td>
              <td className={cx(TD, tone(l.unrealizedPnl))}>{money(l.unrealizedPnl)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Dòng dưới bảng hai leg (màn D): "Both legs: 1,200 USDC." theo leg nhỏ hơn; khi đang vào một phần mà một leg khớp ít hơn
 * thì nói phần đó đang chờ sàn nào ("Slice 7 is waiting for Ondo Perps to fill.").
 */
function TwoLegsNote({ v }: { v: HedgeView }) {
  const t = useTranslations("hedge.agent.legs");
  const tv = useTranslations("common.venue");
  const [a, b] = v.legs;
  if (a === undefined || b === undefined) return null;
  const sa = dec(a.sizeUsdc);
  const sb = dec(b.sizeUsdc);
  const low = sa.lt(sb) ? a : b;
  const both = formatAmount(Decimal.min(sa, sb).toDecimalPlaces(0).toString(), 0)?.text ?? "0";
  const waiting = v.slice?.dir === "in" && !sa.eq(sb) ? v.slice.index : null;
  return (
    <p className="m-0 text-[12.5px] leading-normal font-medium text-ink-2">
      {t("twoBoth", { size: both })}
      {waiting === null ? null : ` ${t("twoWaiting", { index: waiting, venue: tv(low.venue) })}`}
    </p>
  );
}
