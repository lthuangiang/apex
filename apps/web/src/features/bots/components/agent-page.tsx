"use client";

import {
  applyCommand,
  BotCommand,
  botDetailSchema,
  botListSchema,
  botSummarySchema,
  BotState,
  Strategy,
  UserRole,
  type BotDetail,
} from "@drift/shared";
import { Button, ConfirmDialog, Skeleton, StatusPill } from "@drift/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Download, Pause, Plus, Square } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, type ReactNode } from "react";

import { NotConnected, useSodexMissing } from "@/components/not-connected";
import { PageHead } from "@/components/workspace";
import { WorkspaceShell } from "@/components/workspace-shell";
import { AskAboutThis } from "@/features/desk/components/ask-about-this";
import { PaperChip } from "@/features/desk/components/paper-chip";
import { HedgeAgent, HedgeSubline } from "@/features/hedge/components/hedge-agent";
import { NewsConfigBody, NewsStopBlock } from "@/features/signal-analysis/mainnet/agent-news";
import { useNewsTrades } from "@/features/signal-analysis/mainnet/api";
import { signalResearchBotHref } from "@/features/signal-analysis/research/mode-memory";
import { isStockIndexConfig } from "@/features/stock-index/is-stock-index";
import { api, ApiError } from "@/lib/api";
import { useFinancialMutation } from "@/lib/financial-action";
import { formatDateTime, formatDuration } from "@/lib/format";
import { useMarketNames } from "@/lib/markets";
import { ME_KEY, useMe, useTwoFactorNeeded } from "@/lib/queries";

import { botCapital, botMarket } from "../bot-label";
import { liveOrder, pickable } from "../bot-picker";
import { pendingNoteOf, pendingVersionOf } from "../pending-version";
import { stopEventIdOf, useReasonLabel } from "../stop-reason";

import { HoldLines, PositionLines } from "./agent-tiles";
import { BetaChip, isBeta } from "./beta-chip";
import { useBotErrorText } from "./bot-errors";
import { BotFills } from "./bot-fills";
import { BotProfit } from "./bot-profit";
import {
  BotSelector,
  BotSelectorError,
  BotSelectorSkeleton,
  BotSelectorStale,
  NoneRunning,
} from "./bot-selector";
import { BOTS_KEY, useStateLabel, waitingTooLong } from "./bots-page";
import { ConfigEdit } from "./config-edit";
import { ConfigList, useConfigRows } from "./config-view";
import { DecisionsList } from "./decisions-list";
import { LiveQuotes } from "./live-quotes";
import { MmAnalyticsCard } from "./mm-analytics";
import { MmMarkoutCard } from "./mm-markout";
import { PoolAgentCard, PoolInventory, PoolLiveQuotes } from "./pool";
import { ReviewCard } from "./review-card";
import { StartAgainButton } from "./start-again";
import { StrategyAnalytics } from "./strategy-analytics";
import { VenueChip } from "./venue-chip";
import { VmCostBreakdown } from "./vm-cost-breakdown";
import { VolumeDashboard } from "./volume-dashboard";
import { PnlShare, VolumeShare } from "./volume-share";

// Trading Agent (SCREENS.md mục 8.3, artboard "Agent" / "Mobile-Agent"): trạng thái lấy từ backend; mỗi thao tác
// chỉ gửi lệnh rồi giữ trạng thái chuyển tiếp ("Pausing…") cho tới khi engine xác nhận (quy tắc 1.6). Bot `draft`
// chỉ nằm ở Strategy Lab (DEC-57): vào `/agent/:id` của draft thì chuyển sang màn Edit, archived thì về `/bots`.

type Action = "start" | "pause" | "resume" | "stop" | "archive" | "unarchive";
const TRANSITIONAL: readonly BotState[] = [
  BotState.starting,
  BotState.pausing,
  BotState.resuming,
  BotState.stopping,
];
/** Chiến lược không dùng ảnh lãi / lỗ: bot khối lượng có ảnh volume riêng, TWAP là công cụ khớp lệnh. */
const NO_PNL_SHARE = new Set<string>(["volume_farm", "volume_maker", "twap"]);
const LIFECYCLE = ["stopped", "starting", "running", "paused", "stopping"] as const;
const clock = (v: string | number) => formatDateTime(v).split(", ").at(-1) ?? "";

export function AgentPage({ botId }: { botId?: string }) {
  const names = useMarketNames();
  const t = useTranslations("agent");
  const tRejects = useTranslations("agent.rejects");
  const tm = useTranslations("common.missing");
  const tf = useTranslations("createBot");
  const tsh = useTranslations("common.shell");
  const te = useTranslations("botEdit");
  const tr = useTranslations("reasons");
  const tc = useTranslations("common.errors");
  const reasonLabel = useReasonLabel();
  const router = useRouter();
  const qc = useQueryClient();
  const me = useMe();
  // Gồm cả bot đã archive: bộ chọn bot có bộ lọc Archived (DEC-263); cùng cache với Strategy Lab.
  const list = useQuery({
    queryKey: [...BOTS_KEY, "withArchived"],
    queryFn: () => api("GET", "/api/v1/bots?archived=true", botListSchema),
    refetchInterval: 5_000,
  });
  const all = pickable(list.data?.items ?? []);
  // `/agent` không có id: dòng đầu của nhóm đầu (Needs attention → Running → Paused).
  const live = liveOrder(all);
  const id = botId ?? live[0]?.id;
  // Không bot nào đang chạy, chỉ có bot đã dừng: thẻ "No bot is running" thay cho mở một bot dừng (artboard Empty).
  const stoppedOnly =
    botId === undefined &&
    list.isSuccess &&
    live.length === 0 &&
    all.some((b) => b.state === BotState.stopped);
  const detail = useQuery({
    queryKey: ["bot", id],
    queryFn: () => api("GET", `/api/v1/bots/${id ?? ""}`, botDetailSchema),
    enabled: id !== undefined,
    // Thăm dò nhanh hơn khi đang chờ backend xác nhận.
    refetchInterval: (q) =>
      q.state.data !== undefined && TRANSITIONAL.includes(q.state.data.bot.state) ? 1_000 : 5_000,
  });
  const stateLabel = useStateLabel();
  const errorText = useBotErrorText();
  const missing = useSodexMissing();
  const [dialog, setDialog] = useState<"start" | "stop" | null>(null);
  // Stop bot có chân Perps: người dùng phải chọn đóng hay giữ vị thế (DEC-81). Bot Stock Index: "close" = "Sell and stop"
  // (bán dần cổ phiếu rồi dừng, DEC-409), "keep" = Stop giữ cổ phiếu.
  const [closeChoice, setCloseChoice] = useState<"close" | "keep" | null>(null);
  const [code, setCode] = useState("");
  const twoFactorNeeded = useTwoFactorNeeded();
  const [sentAt, setSentAt] = useState<number | null>(null);

  const d: BotDetail | undefined = detail.data;
  const bot = d?.bot;
  // Bot Ondo Perps (#678): không dùng tài khoản SoDEX, nên không báo "SoDEX not connected" và không đọc sổ lệnh SoDEX.
  const ondoBot = bot?.venue === "ondo";
  // Sự kiện state lưu mã lý do (API_KEY_UNUSABLE…) ở `why`: hiện câu chữ thay cho mã. `stopDetail` của API chỉ nói
  // về lần dừng hiện tại, nên chỉ dùng cho sự kiện mới nhất mang mã bot đang có; sự kiện cũ hơn dùng nhãn chung.
  const currentStopEvent = stopEventIdOf(d);
  const why = (text: string | null, eventId?: string) =>
    text !== null && /^[A-Z_]+$/.test(text) && tr.has(text)
      ? reasonLabel({
          reasonCode: text,
          strategy: bot?.strategy,
          mode: bot?.mode,
          venue: bot?.venue,
          stopDetail:
            eventId !== undefined && eventId === currentStopEvent ? bot?.stopDetail : null,
        })
      : text;
  const hasPerps = bot !== undefined && bot.engine !== "spot";
  // Draft → màn Edit (DEC-57). Bot archived xem được ở chế độ chỉ đọc (BD-01, DEC-263): nhật ký,
  // phân tích, cấu hình, export; thao tác duy nhất là Restore. Chỉ chuyển khi backend đã trả `state` (UI_REVIEW F1).
  useEffect(() => {
    if (bot === undefined) return;
    // #470: bot news không có form ở Strategy Lab: Draft mở bot đó trong Signal Research.
    if (bot.state === BotState.draft)
      router.replace(
        bot.strategy === Strategy.newsSignal
          ? signalResearchBotHref(bot.id)
          : `/bots/${bot.id}/edit`,
      );
  }, [bot, router]);

  const bodyOf = (action: Action) =>
    action === "start"
      ? { acknowledged: true, ...(code === "" ? {} : { twoFactorCode: code }) }
      : action === "stop"
        ? { closePosition: closeChoice === "close" }
        : {};
  // Kết quả không rõ (mạng, 5xx, 409 unknown / in_progress): giữ nút ở trạng thái chờ, đọc lại bot rồi mới cho bấm
  // lại; gửi lại tự động chỉ với cùng Idempotency-Key (#318).
  const act = useFinancialMutation({
    mutationFn: (action: Action, idempotencyKey: string) =>
      api("POST", `/api/v1/bots/${id ?? ""}/actions/${action}`, botSummarySchema, {
        idempotencyKey,
        body: bodyOf(action),
      }),
    identity: (action) => [id, action, bodyOf(action)],
    refetch: [["bot", id], BOTS_KEY],
    onSuccess: async (_d, action) => {
      setSentAt(Date.now());
      setDialog(null);
      setCode("");
      setCloseChoice(null);
      // Start vừa nhập mã: phiên được tin 2 giờ, đọc lại để lần sau không hỏi (DEC-115).
      if (action === "start") void qc.invalidateQueries({ queryKey: ME_KEY });
      await qc.invalidateQueries({ queryKey: ["bot", id] });
      await qc.invalidateQueries({ queryKey: BOTS_KEY });
      if (action === "archive") router.push("/bots");
    },
  });
  const actError = (e: Error) => (act.checking ? tc("unconfirmed") : errorText(e));
  // #471: bot news đã dừng mà còn lệnh mở thì không archive được (API 409 `open_trades`): khoá nút, nói rõ lý do.
  const tErr = useTranslations("createBot.errors");
  const newsBotId =
    bot?.strategy === Strategy.newsSignal && bot.state === BotState.stopped ? bot.id : null;
  const newsStopped = newsBotId !== null;
  const newsTrades = useNewsTrades(newsBotId);
  const archiveLocked =
    newsStopped && (newsTrades.data?.items.filter((x) => x.status !== "closed").length ?? 0) > 0;

  const can = (cmd: (typeof BotCommand)[keyof typeof BotCommand]) =>
    bot !== undefined && applyCommand(bot.state, cmd) !== null;
  const active = d?.versions.find((v) => v.status === "active");
  // Bot Stock Index (DEC-409): hộp Stop có hai lựa chọn, Stop (giữ cổ phiếu) hoặc Sell and stop.
  const stockIndex = bot !== undefined && isStockIndexConfig(bot.strategy, active?.config);
  // Hộp Stop bắt người dùng chọn: đóng / giữ vị thế Perps, hoặc giữ / bán cổ phiếu.
  const stopChoice = hasPerps || stockIndex;
  const configRows = useConfigRows(bot?.strategy ?? "", bot?.market ?? "", active?.config ?? {});
  const redirecting = bot?.state === BotState.draft;
  const archived = bot?.state === BotState.archived;
  // Bot trong URL tải độc lập với danh sách: danh sách chậm hay lỗi thì chi tiết bot vẫn hiện (artboard States).
  const loading = id === undefined ? list.isPending : detail.isPending || redirecting;
  const empty = !loading && id === undefined && list.isSuccess && !stoppedOnly;
  const current = list.data?.items.find((b) => b.id === id) ?? bot;
  const onlyBot = all.length === 1 && all[0]?.id === id;

  const actions = (
    <>
      {can(BotCommand.pause) ? (
        <Button
          variant="secondary"
          className="w-full lg:w-auto"
          pending={act.isPending && act.variables === "pause"}
          onClick={() => {
            act.mutate("pause");
          }}
        >
          <Pause aria-hidden="true" size={16} />
          <span className="lg:hidden">{t("pauseHint")}</span>
          <span className="hidden lg:inline">{t("pause")}</span>
        </Button>
      ) : null}
      {can(BotCommand.resume) ? (
        <Button
          className="w-full lg:w-auto"
          pending={act.isPending && act.variables === "resume"}
          onClick={() => {
            act.mutate("resume");
          }}
        >
          {t("resume")}
        </Button>
      ) : null}
      {can(BotCommand.start) ? (
        <Button
          className="w-full lg:w-auto"
          onClick={() => {
            setDialog("start");
          }}
        >
          {t("start")}
        </Button>
      ) : null}
    </>
  );

  const hero = (dd: BotDetail) => {
    const b = dd.bot;
    const transitional = TRANSITIONAL.includes(b.state);
    // Share kết quả lãi / lỗ (DEC-132): bot thật đã có lệnh khớp; bot khối lượng có ảnh riêng, TWAP không có lãi / lỗ.
    const pnlShare =
      b.mode === "live" && b.fills > 0 && b.netPnl !== null && !NO_PNL_SHARE.has(b.strategy);
    const time = clock(sentAt ?? b.updatedAt);
    const sub =
      b.state === BotState.running
        ? t("confirmed", { time })
        : b.state === BotState.paused
          ? t("stateSub.paused", { time })
          : b.state === BotState.stopped
            ? t("stateSub.stopped", { time, n: dd.openOrders })
            : b.state === BotState.archived
              ? t("stateSub.archived", { time })
              : b.state === BotState.stopping
                ? b.selling
                  ? t("stateSub.selling", { time })
                  : t("stateSub.stopping", { time, n: dd.openOrders })
                : t("sent", { time });
    const lastError = dd.events.find((e) => e.type === "error");
    // Runtime = từ sự kiện "Running" gần nhất tới giờ, chỉ khi đang chạy (dữ liệu thật, không ước tính). Server
    // trả mốc này riêng vì danh sách sự kiện chỉ có 50 dòng gần nhất.
    // Bot đang chạy: tới giờ server. Bot đã dừng: lần chạy gần nhất, từ "Running" tới "Stopped" (BD-06).
    const runningSince = dd.runningSince ?? undefined;
    const runningEnd =
      b.state === BotState.running ? dd.serverTime : (dd.runningUntil ?? undefined);
    const runtime =
      runningSince === undefined || runningEnd === undefined
        ? null
        : formatDuration(Date.parse(runningEnd) - Date.parse(runningSince));
    const lastEvent = dd.events[0];
    const cur =
      b.state === BotState.pausing
        ? "paused"
        : b.state === BotState.resuming
          ? "running"
          : (b.state as string);
    const tile = (label: string, value: ReactNode, extra?: ReactNode) => (
      <div className="flex min-w-0 flex-col gap-1 rounded-[14px] bg-surface/85 px-3.5 py-3">
        <dt className="text-xs font-semibold text-muted">{label}</dt>
        <dd className="m-0 text-base font-extrabold whitespace-nowrap tabular-nums">
          {value}
          {/* #527: dòng nhỏ bên dưới (vị thế / thời gian giữ); xuống dòng được ở 390. */}
          {extra}
        </dd>
      </div>
    );
    return (
      <section
        aria-labelledby="agent-title"
        className="relative flex flex-col gap-4 overflow-hidden rounded-hero bg-hero p-5 lg:px-7 lg:py-6"
      >
        <svg
          aria-hidden="true"
          width="300"
          height="300"
          viewBox="0 0 300 300"
          fill="none"
          className="pointer-events-none absolute -top-28 -right-24 opacity-60"
        >
          <circle cx="150" cy="150" r="70" className="stroke-surface" strokeWidth="1.5" />
          <circle cx="150" cy="150" r="115" className="stroke-surface" strokeWidth="1.5" />
        </svg>
        <div className="relative flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3.5">
            <span
              aria-hidden="true"
              className="flex size-12 flex-none items-center justify-center rounded-[16px] bg-accent text-white lg:size-14"
            >
              <Bot size={26} />
            </span>
            <div className="flex min-w-0 flex-col gap-1">
              <h2
                id="agent-title"
                className={`m-0 flex min-w-0 items-center gap-2 text-xl font-extrabold ${b.venue === "multi" ? "flex-wrap" : ""}`}
              >
                <span className="truncate">{b.name}</span>
                {b.mode === "paper" ? (
                  <PaperChip />
                ) : (
                  <AskAboutThis context={{ kind: "bot", botId: b.id }} subtitle={b.name} />
                )}
                {/* Nhãn sàn cho bot Ondo (bản phác ondo-team 04) và bot `multi` (hai nhãn, hedge màn D); bot SoDEX giữ như cũ. */}
                {b.venue === "sodex" ? null : <VenueChip venue={b.venue} />}
              </h2>
              <span className="text-[13px] text-ink-2">
                {botMarket(b, names, tf("multiMarket"))} · {tf(`strategies.${b.strategy}.name`)}
                {isBeta(b.strategy) ? (
                  <>
                    {" "}
                    <BetaChip />
                  </>
                ) : null}
              </span>
              {/* Hedge (bản phác màn F): "Round N · holding · closes in …" ngay dưới tên bot. */}
              {b.strategy === Strategy.hedge ? (
                <HedgeSubline bot={b} serverTime={dd.serverTime} />
              ) : null}
              <div
                role="status"
                aria-live="polite"
                aria-label={t("statusLabel")}
                className="flex flex-wrap items-center gap-2"
              >
                <StatusPill
                  {...stateLabel(b, { config: active?.config, volume: dd.volumeMaker })}
                />
                <span className="text-xs text-ink-2 tabular-nums">{sub}</span>
              </div>
              {/* Version mới còn chờ: Volume Farm chờ lượt đang mở đóng, bot pause chờ Resume (DEC-304), quy tắc 1.6. */}
              {(() => {
                const note = pendingNoteOf(b.strategy, b.state);
                const p = note === null ? undefined : pendingVersionOf(dd.versions);
                if (p === undefined || note === null) return null;
                return (
                  <span className="text-xs font-semibold text-warn">
                    {te("applying", { next: p.version })} {te(note, { next: p.version })}
                  </span>
                );
              })()}
              {waitingTooLong(b) ? (
                <span className="text-xs font-semibold text-warn">
                  {tsh("waitingLong", { time: clock(b.updatedAt) })}
                  {lastError?.why == null ? null : ` · ${why(lastError.why) ?? ""}`}
                </span>
              ) : null}
            </div>
          </div>
          <div className="flex w-full flex-col gap-2 lg:w-auto lg:flex-row">{actions}</div>
        </div>

        {/* Thanh vòng đời (artboard Agent): bước hiện tại tô đậm; đang chờ backend thì viền nét đứt. */}
        <ol
          aria-label={t("lifecycle.label")}
          className="relative m-0 hidden list-none flex-wrap items-center gap-1 p-0 lg:flex"
        >
          {LIFECYCLE.map((k, i) => (
            <li key={k} className="flex items-center gap-1">
              <span
                aria-current={k === cur ? "step" : undefined}
                className={`inline-flex h-[30px] items-center rounded-full px-3 text-[13px] font-bold ${
                  k === cur
                    ? transitional
                      ? "border-[1.5px] border-dashed border-warn-bar bg-warn-bg text-warn"
                      : "bg-ink text-surface"
                    : "text-muted"
                }`}
              >
                {t(`lifecycle.${k}`)}
              </span>
              {i === LIFECYCLE.length - 1 ? null : (
                <span aria-hidden="true" className="text-muted">
                  →
                </span>
              )}
            </li>
          ))}
        </ol>

        <dl
          className={`relative m-0 grid grid-cols-2 gap-2.5 ${b.venue === "ondo" ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}
        >
          {tile(t("profit"), <BotProfit bot={b} />)}
          {tile(t("runtime"), runtime ?? tm("notAvailable"))}
          {tile(
            t("openOrders"),
            dd.openOrders,
            <PositionLines d={dd} priceDigits={names.priceDigits(b.market)} />,
          )}
          {tile(
            t("lastDecision"),
            lastEvent === undefined
              ? tm("notAvailable")
              : // Hôm nay chỉ cần giờ; sự kiện cũ hơn phải có ngày, không thì đọc nhầm là vừa xảy ra.
                formatDateTime(lastEvent.occurredAt).split(", ")[0] ===
                  formatDateTime(dd.serverTime).split(", ")[0]
                ? clock(lastEvent.occurredAt)
                : formatDateTime(lastEvent.occurredAt),
            <HoldLines
              hold={dd.hold}
              serverTime={dd.serverTime}
              receivedAt={detail.dataUpdatedAt}
            />,
          )}
          {/* Thưởng Ondo không đọc được qua API (DEC-421): "Not available", không bao giờ 0 (quy tắc 1.8). */}
          {b.venue === "ondo"
            ? tile(
                t("rewards.label"),
                tm("notAvailable"),
                <span className="block text-xs font-semibold text-ink-2">{t("rewards.sub")}</span>,
              )
            : null}
        </dl>
        {b.capital === null && !pnlShare ? null : (
          <div className="relative flex flex-wrap items-center justify-between gap-3">
            {b.capital === null ? (
              <span />
            ) : (
              <span className="text-xs text-ink-2 tabular-nums">
                {b.capitalUnit === "base" ? tf("fields.totalSize.label") : t("investment")}:{" "}
                {botCapital(b, names)}
              </span>
            )}
            <span className="flex flex-wrap items-center gap-2">
              {pnlShare ? (
                <PnlShare
                  data={{
                    botName: b.name,
                    market: botMarket(b, names, tf("multiMarket")),
                    strategyName: tf(`strategies.${b.strategy}.name`),
                    net: b.netPnl ?? "0",
                    unit:
                      b.engine === "spot"
                        ? names.asset(names.info(b.market)?.quote ?? "USDC")
                        : "USDC",
                    capital: b.capitalUnit === "quote" ? b.capital : null,
                    since: b.createdAt,
                    fills: b.fills,
                  }}
                />
              ) : null}
            </span>
          </div>
        )}
      </section>
    );
  };

  return (
    <WorkspaceShell current="agent" isTeam={me.data?.role === UserRole.team}>
      <div className="flex flex-col gap-5">
        <PageHead
          // Bot paper: bỏ chip Mainnet ở hàng tiêu đề (PB-01, DEC-105); chưa biết chế độ (đang tải) thì cũng chưa hiện.
          paper={bot?.mode === "paper" || (id !== undefined && bot === undefined)}
          sodexOptional={ondoBot}
          title={t("title")}
          subtitle={t("subtitle")}
          back={{ href: "/", label: t("back") }}
          // Chưa có bot: chỉ một nút "New bot" (trong khối rỗng), không lặp ở tiêu đề (báo cáo test E24).
          // Một bot: nút New bot nằm cạnh thẻ bot (artboard OneBot); chỉ bot đã dừng: trong thẻ "No bot is running".
          action={
            empty || onlyBot || stoppedOnly ? undefined : (
              <Link
                href="/bots?tab=catalog"
                className="flex min-h-tap items-center gap-2 rounded-[14px] bg-accent px-[18px] text-sm font-bold text-white no-underline shadow-accent"
              >
                <Plus aria-hidden="true" size={16} strokeWidth={2.4} />
                {t("newAgent")}
              </Link>
            )
          }
        />

        {missing && !ondoBot ? <NotConnected message={t("notConnected")} /> : null}

        {/* Bộ chọn bot, phương án A (docs/mockups/agent-selector, DEC-294): thay dải thẻ ngang. */}
        {list.isPending ? (
          id === undefined ? null : (
            <BotSelectorSkeleton />
          )
        ) : list.data === undefined ? (
          <BotSelectorError
            bot={current}
            onRetry={() => {
              void list.refetch();
            }}
          />
        ) : current === undefined ? null : (
          <div className="flex flex-col gap-2.5">
            {list.isRefetchError ? <BotSelectorStale updatedAt={list.dataUpdatedAt} /> : null}
            <BotSelector bots={list.data.items} current={current} />
          </div>
        )}

        {stoppedOnly ? <NoneRunning bots={all} /> : null}

        {loading ? (
          <div className="flex flex-col gap-5">
            <Skeleton className="h-64 w-full rounded-hero" />
            <Skeleton className="h-48 w-full rounded-card" />
          </div>
        ) : null}

        {/* Không có agent nào để xem: một thẻ empty lớn (E6). Không render cùng lúc với chi tiết bot (F1). */}
        {empty ? (
          <section className="flex flex-col items-center gap-4 rounded-card border border-border bg-surface px-6 py-12 text-center">
            <span
              aria-hidden="true"
              className="flex size-16 items-center justify-center rounded-[20px] bg-accent text-white shadow-accent"
            >
              <Bot size={30} />
            </span>
            <h2 className="m-0 text-xl font-extrabold">{t("noneTitle")}</h2>
            <p className="m-0 max-w-md text-sm text-ink-2">{t("none")}</p>
            <Link
              href="/bots?tab=catalog"
              className="flex min-h-tap items-center gap-2 rounded-[14px] bg-accent px-[18px] text-sm font-bold text-white no-underline shadow-accent"
            >
              <Plus aria-hidden="true" size={16} strokeWidth={2.4} />
              {t("newAgent")}
            </Link>
          </section>
        ) : null}

        {loading || bot === undefined || d === undefined ? null : (
          <div className="flex min-w-0 flex-col gap-5">
            {hero(d)}
            {/* Hedge (#714, bản phác hedge màn F / E): số liệu, leg đang mở, các vòng. */}
            {bot.strategy === Strategy.hedge ? (
              <HedgeAgent bot={d.bot} serverTime={d.serverTime} />
            ) : null}
            {act.error === null || dialog !== null ? null : (
              <p role="alert" className="m-0 text-sm text-neg-ink">
                {actError(act.error)}
              </p>
            )}

            {/* Market Making (desktop 5 : 3): cột trái là thẻ số liệu rồi bảng Fills, cột phải là sổ lệnh cao suốt hai
                hàng, nên không còn khoảng trống dưới thẻ số liệu. Mobile theo thứ tự thẻ → sổ lệnh → Fills. Bot đã
                dừng vẫn hiện sổ lệnh kèm một dòng giải thích. */}
            {bot.strategy === "volume_maker" ? (
              <div
                className={`grid min-w-0 grid-cols-1 items-start gap-5 ${ondoBot ? "" : "lg:grid-cols-[5fr_3fr] lg:grid-rows-[auto_1fr] lg:items-stretch"}`}
              >
                {d.volumeMaker === null ? null : (
                  <div className="min-w-0 lg:col-start-1 lg:row-start-1">
                    <VolumeMakerCard
                      vm={d.volumeMaker}
                      botName={d.bot.name}
                      market={botMarket(d.bot, names, tf("multiMarket"))}
                      ondo={ondoBot}
                    />
                  </div>
                )}
                {/* Cao bằng cột trái (Market Making + Fills), DEC-147. Bot Ondo: chưa có sổ lệnh Ondo, bỏ thẻ (#678). */}
                {ondoBot ? null : (
                  <div className="min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:h-full">
                    <LiveQuotes
                      botId={bot.id}
                      market={bot.market}
                      stopped={bot.state === BotState.stopped || archived}
                    />
                  </div>
                )}
                <div className="min-w-0 lg:col-start-1 lg:row-start-2">
                  <BotFills botId={bot.id} venue={bot.venue} />
                </div>
              </div>
            ) : null}
            {/* Pool Bot (DEC-446, #759): bố cục như Market Making; thêm "Levels now" + phần của sổ, sổ lệnh Ondo có vạch
                band 5 / 10 / 25 bps và YOU · L1·2 trên mọi lệnh con. */}
            {bot.strategy === Strategy.poolMaker ? (
              <div className="grid min-w-0 grid-cols-1 items-start gap-5 lg:grid-cols-[5fr_3fr] lg:grid-rows-[auto_1fr] lg:items-stretch">
                <div className="flex min-w-0 flex-col gap-5 lg:col-start-1 lg:row-start-1">
                  {d.volumeMaker === null ? null : (
                    <VolumeMakerCard
                      vm={d.volumeMaker}
                      botName={d.bot.name}
                      market={botMarket(d.bot, names, tf("multiMarket"))}
                      ondo={ondoBot}
                      title={tf("strategies.pool_maker.name")}
                      poolBotId={bot.id}
                      rawMarket={bot.market}
                    />
                  )}
                  <PoolAgentCard
                    botId={bot.id}
                    market={bot.market}
                    stopped={bot.state === BotState.stopped || archived}
                  />
                </div>
                <div className="min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:h-full">
                  <PoolLiveQuotes
                    botId={bot.id}
                    market={bot.market}
                    stopped={bot.state === BotState.stopped || archived}
                  />
                </div>
                <div className="min-w-0 lg:col-start-1 lg:row-start-2">
                  <BotFills botId={bot.id} venue={bot.venue} />
                </div>
              </div>
            ) : null}
            {/* Market Making Analytics dưới Fills, full width (DEC-144). */}
            {/* Price PnL đến từ đâu + Ways to lower it (DEC-227), trên Analytics. */}
            {bot.strategy === "volume_maker" && d.volumeMaker !== null ? (
              <MmMarkoutCard botId={d.bot.id} />
            ) : null}
            {bot.strategy === "volume_maker" && d.volumeMaker !== null ? (
              <MmAnalyticsCard botId={d.bot.id} />
            ) : null}
            {d.volumeFarm === null ? null : (
              <VolumeDashboard
                botId={d.bot.id}
                botName={d.bot.name}
                market={botMarket(d.bot, names, tf("multiMarket"))}
                vf={d.volumeFarm}
              />
            )}
            {/* Strategy Analytics ngay dưới Volume (DEC-141). */}
            {d.volumeFarm === null ? null : <StrategyAnalytics botId={d.bot.id} />}
            {/* Bot archived chỉ đọc: không Run review / Apply (BD-01). */}
            {d.volumeFarm === null || d.bot.mode === "paper" || archived ? null : (
              <ReviewCard botId={d.bot.id} stopped={d.bot.state === "stopped"} />
            )}
            {d.adaptiveDca === null ? null : <AdaptiveDcaCard a={d.adaptiveDca} />}
            {/* Rebalancing đang mua dần lúc khởi tạo (DEC-222). */}
            {d.initialBuy === null ? null : (
              <p
                role="status"
                className="m-0 rounded-card border border-border bg-surface px-5 py-3.5 text-sm font-bold text-ink tabular-nums"
              >
                {t("initialBuy", { done: d.initialBuy.done, total: d.initialBuy.total })}
              </p>
            )}

            <section
              aria-labelledby="decisions-title"
              className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5"
            >
              <div className="flex items-center justify-between gap-3">
                <h2 id="decisions-title" className="m-0 text-lg font-extrabold">
                  <span className="lg:hidden">{t("recentDecisions")}</span>
                  <span className="hidden lg:inline">{t("decisions")}</span>
                </h2>
                <Link
                  href={`/orders?botId=${bot.id}`}
                  className="flex-none text-[13px] font-bold whitespace-nowrap text-accent-ink"
                >
                  {t("allOrders")}
                </Link>
              </div>
              <DecisionsList
                botId={bot.id}
                events={d.events}
                why={(e) => why(e.why, e.id) ?? null}
                legacy={(text) => <ResultPill text={text} />}
                priceDigits={names.priceDigits(bot.market)}
                {...(bot.mode === "paper"
                  ? {}
                  : {
                      ask: (e: (typeof d.events)[number], time: string) => (
                        <AskAboutThis
                          context={{ kind: "decision", botId: bot.id, eventId: e.id }}
                          subtitle={`${e.decision ?? e.type} · ${time} · ${bot.name}`}
                        />
                      ),
                    })}
              />
            </section>

            {active === undefined ? null : (
              <section
                aria-labelledby="config-title"
                className="flex flex-col gap-3.5 rounded-card border border-border bg-surface p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 id="config-title" className="m-0 text-lg font-extrabold">
                    {t("config")}
                  </h2>
                  <span className="text-sm text-muted">
                    {t("configVersion", {
                      version: active.version,
                      date: formatDateTime(active.appliedAt ?? active.createdAt),
                    })}
                  </span>
                </div>
                {bot.strategy === Strategy.newsSignal ? (
                  <NewsConfigBody botId={bot.id} />
                ) : (
                  <ConfigList rows={configRows} />
                )}
                {bot.strategy === Strategy.newsSignal ||
                bot.state === BotState.stopped ||
                archived ? null : (
                  <ConfigEdit bot={bot} version={active.version} />
                )}
              </section>
            )}

            <section
              aria-labelledby="errors-title"
              className="flex flex-col gap-3 rounded-card border border-border bg-surface p-5"
            >
              <h2 id="errors-title" className="m-0 text-lg font-extrabold">
                {t("recentErrors")}
              </h2>
              {/* BD-05: lệnh SoDEX từ chối vì lý do thật (không phải post-only / chặn tự khớp) cũng là lỗi: không ghi
                  "No errors." khi có. */}
              {d.refusedRecently > 0 ? (
                <p className="m-0 text-sm text-neg-text">
                  {t("refusedRecently", { n: d.refusedRecently })}
                </p>
              ) : null}
              {/* Giới hạn rủi ro của DeskLabs chặn (không tới SoDEX): dòng riêng, không gọi là SoDEX từ chối. */}
              {d.blockedByRiskRecently > 0 ? (
                <p className="m-0 text-sm text-neg-text">
                  {tRejects("riskLimit", { n: d.blockedByRiskRecently })}
                </p>
              ) : null}
              {d.events.filter((e) => e.type === "error").length === 0 ? (
                d.refusedRecently > 0 || d.blockedByRiskRecently > 0 ? null : (
                  <p className="m-0 text-sm text-ink-2">{t("noErrors")}</p>
                )
              ) : (
                <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
                  {d.events
                    .filter((e) => e.type === "error")
                    .slice(0, 5)
                    .map((e) => (
                      <li
                        key={e.id}
                        className="flex flex-col gap-1 rounded-[16px] border border-neg-border bg-neg-soft px-4 py-3 text-neg-text"
                      >
                        <span className="flex flex-wrap items-baseline justify-between gap-2">
                          <strong>{e.decision ?? e.type}</strong>
                          <span className="text-xs tabular-nums">
                            {formatDateTime(e.occurredAt)}
                          </span>
                        </span>
                        {e.why === null ? null : (
                          <span className="text-[13px]">{why(e.why, e.id)}</span>
                        )}
                      </li>
                    ))}
                </ul>
              )}
            </section>

            {bot.state === BotState.stopped ? (
              <section
                aria-labelledby="finished-title"
                className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-border bg-surface p-5"
              >
                <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-1">
                  <h2 id="finished-title" className="m-0 text-lg font-extrabold">
                    {t("finished.title")}
                  </h2>
                  <p className="m-0 text-sm text-ink-2">{t("finished.body")}</p>
                  {archiveLocked ? (
                    <p id="archive-locked" className="m-0 text-sm text-ink-2">
                      {tErr("archiveOpenTrades")}
                    </p>
                  ) : null}
                  {act.error === null || dialog !== null ? null : (
                    <p role="alert" className="m-0 text-sm text-neg-ink">
                      {actError(act.error)}
                    </p>
                  )}
                </div>
                <div className="flex w-full flex-col gap-2 sm:flex-row lg:w-auto">
                  <StartAgainButton
                    onStart={() => {
                      setDialog("start");
                    }}
                  />
                  <Button
                    variant="secondary"
                    pending={act.isPending}
                    disabled={archiveLocked}
                    {...(archiveLocked ? { "aria-describedby": "archive-locked" } : {})}
                    onClick={() => {
                      act.mutate("archive");
                    }}
                  >
                    {t("finished.archive")}
                  </Button>
                  {/* Export dữ liệu để phân tích (DEC-138): đặt cùng các thao tác khi bot đã dừng. */}
                  {bot.mode === "live" ? (
                    <a
                      href={`/api/v1/bots/${bot.id}/export`}
                      download
                      className="inline-flex min-h-tap items-center justify-center gap-1.5 rounded-control border border-border bg-surface px-4 text-sm font-bold text-ink no-underline hover:bg-surface-2"
                    >
                      <Download aria-hidden="true" size={16} strokeWidth={2.4} />
                      {t("exportData")}
                    </a>
                  ) : null}
                </div>
              </section>
            ) : null}

            {archived ? (
              <section
                aria-labelledby="archived-title"
                className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-border bg-surface p-5"
              >
                <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-1">
                  <h2 id="archived-title" className="m-0 text-lg font-extrabold">
                    {t("archived.title")}
                  </h2>
                  <p className="m-0 text-sm text-ink-2">{t("archived.body")}</p>
                </div>
                <div className="flex w-full flex-col gap-2 sm:flex-row lg:w-auto">
                  <Button
                    pending={act.isPending && act.variables === "unarchive"}
                    onClick={() => {
                      act.mutate("unarchive");
                    }}
                  >
                    {t("archived.restore")}
                  </Button>
                  {bot.mode === "live" ? (
                    <a
                      href={`/api/v1/bots/${bot.id}/export`}
                      download
                      className="inline-flex min-h-tap items-center justify-center gap-1.5 rounded-control border border-border bg-surface px-4 text-sm font-bold text-ink no-underline hover:bg-surface-2"
                    >
                      <Download aria-hidden="true" size={16} strokeWidth={2.4} />
                      {t("exportData")}
                    </a>
                  ) : null}
                </div>
              </section>
            ) : null}

            {can(BotCommand.stop) && bot.strategy === Strategy.newsSignal ? (
              <NewsStopBlock bot={bot} title={t("stopTitle")} />
            ) : null}
            {can(BotCommand.stop) && bot.strategy !== Strategy.newsSignal ? (
              <section
                aria-labelledby="stop-title"
                className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-neg-border bg-neg-soft p-5"
              >
                <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-1">
                  <h2 id="stop-title" className="m-0 text-lg font-extrabold text-neg-text">
                    {t("stopTitle")}
                  </h2>
                  <p className="m-0 text-sm text-neg-text">
                    {t(
                      bot.venue === "multi"
                        ? "stopBodyMulti"
                        : ondoBot
                          ? "stopBodyOndo"
                          : "stopBody",
                    )}
                  </p>
                </div>
                <div className="flex w-full flex-col gap-2 lg:w-auto">
                  <button
                    type="button"
                    className="flex min-h-[52px] items-center justify-center gap-2 rounded-[16px] border-[1.5px] border-neg bg-surface px-5 text-[15px] font-extrabold text-neg-ink"
                    onClick={() => {
                      setCloseChoice(null);
                      setDialog("stop");
                    }}
                  >
                    <Square aria-hidden="true" size={16} />
                    {t("stop")}
                  </button>
                  <span className="text-center text-xs text-muted lg:hidden">{t("stopHint")}</span>
                </div>
              </section>
            ) : null}

            <ConfirmDialog
              open={dialog !== null}
              onOpenChange={(open) => {
                if (!open) setDialog(null);
              }}
              title={
                dialog === "stop"
                  ? t("stopDialog.title", { name: bot.name })
                  : t("startDialog.title", { name: bot.name })
              }
              consequencesLabel={t("consequences")}
              consequences={
                dialog === "stop"
                  ? [
                      hasPerps
                        ? t("stopDialog.perpsChoice")
                        : // Stock Index: chọn giữ cổ phiếu (#613) hoặc Sell and stop (DEC-409) ở dưới.
                          stockIndex
                          ? t("stopDialog.stockIndexChoice")
                          : t("stopDialog.stay"),
                      t("stopDialog.noNew"),
                      t("env"),
                    ]
                  : [
                      // Rebalancing (gồm Stock Index) đã dừng chạy tiếp từ cổ phiếu đang giữ, không mua lại rổ
                      // (DEC-412 / DEC-415, #647); chiến lược khác là lần chạy mới (DEC-86).
                      ...(bot.state === BotState.stopped
                        ? [
                            bot.strategy === Strategy.rebalancing
                              ? t("startDialog.againStockIndex")
                              : t("startDialog.again"),
                          ]
                        : []),
                      t("startDialog.limits"),
                      t("env"),
                    ]
              }
              confirmDisabled={dialog === "stop" && stopChoice && closeChoice === null}
              confirmLabel={
                dialog === "stop"
                  ? stockIndex && closeChoice === "close"
                    ? t("stopDialog.sellCta")
                    : t("stopDialog.cta", { count: d.openOrders })
                  : t("startDialog.cta")
              }
              cancelLabel={dialog === "stop" ? t("stopDialog.cancel") : t("startDialog.cancel")}
              tone={dialog === "stop" ? "danger" : "primary"}
              // Chỉ Start hỏi mã, và chỉ khi đã bật 2FA mà phiên chưa được tin (DEC-115). Stop không hỏi.
              {...(dialog === "start" &&
              (twoFactorNeeded ||
                (act.error instanceof ApiError && act.error.code === "TWO_FACTOR_REQUIRED"))
                ? {
                    twoFactor: {
                      label: t("twoFactor"),
                      value: code,
                      onChange: setCode,
                      ...(act.error === null ? {} : { error: actError(act.error) }),
                    },
                  }
                : act.error === null
                  ? {}
                  : { error: actError(act.error) })}
              pending={act.isPending}
              onConfirm={() => {
                if (dialog !== null) act.mutate(dialog);
              }}
            >
              {dialog === "stop" && stopChoice ? (
                <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                  <legend className="mb-1 text-sm font-semibold text-ink">
                    {stockIndex ? t("stopDialog.stocksLegend") : t("stopDialog.positionLegend")}
                  </legend>
                  {(stockIndex ? (["keep", "close"] as const) : (["close", "keep"] as const)).map(
                    (v) => (
                      <div
                        key={v}
                        className={`flex items-start gap-2.5 rounded-[14px] border px-3.5 py-3 text-sm ${closeChoice === v ? "border-accent bg-accent-tint" : "border-border"}`}
                      >
                        <input
                          id={`stop-position-${v}`}
                          type="radio"
                          name="stop-position"
                          value={v}
                          checked={closeChoice === v}
                          disabled={act.isPending}
                          onChange={() => {
                            setCloseChoice(v);
                          }}
                          aria-describedby={`stop-position-${v}-body`}
                          className="mt-0.5"
                        />
                        <span className="flex flex-col gap-0.5">
                          <label
                            htmlFor={`stop-position-${v}`}
                            className="cursor-pointer font-bold"
                          >
                            {stockIndex
                              ? t(
                                  v === "close"
                                    ? "stopDialog.sellTitle"
                                    : "stopDialog.stockKeepTitle",
                                )
                              : t(`stopDialog.${v}Title`)}
                          </label>
                          <span id={`stop-position-${v}-body`} className="text-xs text-ink-2">
                            {stockIndex
                              ? t(v === "close" ? "stopDialog.sellBody" : "stopDialog.stockIndex")
                              : t(`stopDialog.${v}Body`)}
                          </span>
                        </span>
                      </div>
                    ),
                  )}
                </fieldset>
              ) : null}
            </ConfirmDialog>
          </div>
        )}
      </div>
    </WorkspaceShell>
  );
}

/** Kết quả của một quyết định: pill màu theo loại (artboard Agent). */
function ResultPill({ text }: { text: string }) {
  const lower = text.toLowerCase();
  const tone = lower.includes("unknown")
    ? "bg-unknown-bg text-unknown"
    : lower.includes("filled") || lower.includes("confirmed")
      ? "bg-pos-bg text-pos"
      : lower.includes("open")
        ? "bg-accent-tint text-accent-ink"
        : "bg-surface-2 text-ink-2";
  return <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${tone}`}>{text}</span>;
}

/** Khối lượng là con số chính của Volume Farm (DEC-83): phiên này, các kỳ gần đây và chi phí để có khối lượng đó. */
/** AI Adaptive DCA (DEC-107): thị trường bot đang đọc và quyết định gần nhất. Chỉ hiện số engine đã tính. */
function AdaptiveDcaCard({ a }: { a: NonNullable<BotDetail["adaptiveDca"]> }) {
  const t = useTranslations("agent.adca");
  const tm = useTranslations("common.missing");
  const stats: [string, string][] = [
    [t("regime"), t(`regimes.${a.regime}`)],
    [t("decision"), t(`decisions.${a.decision}`)],
    [t("atr"), a.atr ?? tm("notAvailable")],
    [t("rsi"), a.rsi ?? tm("notAvailable")],
    [t("extraBuys"), t("ofMax", { n: a.extraBuys, max: a.maxExtraBuys })],
    [
      t("exposure"),
      a.exposure === null
        ? tm("notAvailable")
        : t("ofCap", { value: a.exposure, cap: a.maxExposure }),
    ],
    [t("cycles"), String(a.cycles)],
    [t("exits"), String(a.exits)],
  ];
  return (
    <section
      aria-labelledby="adca-title"
      className="flex flex-col gap-3 rounded-card border border-border bg-surface p-5"
    >
      <h2 id="adca-title" className="m-0 text-lg font-extrabold">
        {t("title")}
      </h2>
      <dl className="m-0 grid grid-cols-2 gap-3 text-sm tabular-nums sm:grid-cols-4">
        {stats.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-muted">{label}</dt>
            <dd className="m-0 font-bold">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="m-0 text-xs text-muted">{t("note")}</p>
    </section>
  );
}

function VolumeMakerCard({
  vm,
  botName,
  market,
  ondo = false,
  title,
  poolBotId,
  rawMarket,
}: {
  /** Pool Bot: tiêu đề thẻ thay cho "Market Making". */
  title?: string;
  /**
   * Pool Bot (DEC-447 mục 8): khối `volumeMaker` dùng chung nhưng bỏ ô không hợp (mục tiêu khối lượng, self-trade luôn 0
   * vì Pool không chặn self-trade); Inventory kèm đơn vị base và USD theo giá giữa.
   */
  poolBotId?: string;
  /** Mã market thô (để lấy tên base cho Inventory). */
  rawMarket?: string;
  vm: NonNullable<BotDetail["volumeMaker"]>;
  botName: string;
  market: string;
  /** Bot Ondo Perps: ô phí sàn ghi "Ondo Perps trading fee" (#678). */
  ondo?: boolean;
}) {
  const t = useTranslations("agent");
  const tc = useTranslations("createBot.strategies");
  const tm = useTranslations("common.missing");
  return (
    <section
      aria-labelledby="vm-title"
      className="flex flex-col gap-3 rounded-card border border-border bg-surface p-5"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="vm-title" className="m-0 text-lg font-extrabold">
          {title ?? t("vm.title")}
        </h2>
        {Number(vm.volume) > 0 ? (
          <VolumeShare
            data={{
              botName,
              market,
              strategyName: title ?? tc("volume_maker.name"),
              volume: vm.volume,
              costPerMillion: vm.costPerMillion,
              // Chi phí của Market Making đã gồm lỗ tồn kho chưa chốt: lãi ròng = −chi phí.
              net: String(-Number(vm.cost)),
              trades: null,
              makerSharePct: vm.makerSharePct,
            }}
          />
        ) : null}
      </div>
      <dl className="m-0 grid grid-cols-2 gap-3 text-sm tabular-nums sm:grid-cols-3">
        <div>
          <dt className="text-xs text-muted">{t("vm.volume")}</dt>
          <dd className="m-0 font-bold">
            {vm.volume}{" "}
            {vm.volumeTarget === null || poolBotId !== undefined ? null : (
              <span className="font-normal text-muted">
                {t("vm.ofTarget", { target: vm.volumeTarget })}
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{t("vm.cost")}</dt>
          <dd className="m-0 font-bold">
            {vm.cost}{" "}
            <span className="font-normal text-muted">
              {t("vm.ofBudget", { budget: vm.costBudget })}
            </span>
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{t("vm.perMillion")}</dt>
          <dd className="m-0 font-bold">{vm.costPerMillion ?? tm("notAvailable")}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{t("vm.makerShare")}</dt>
          <dd className="m-0 font-bold">
            {vm.makerSharePct === null ? tm("notAvailable") : `${vm.makerSharePct}%`}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted">{t("vm.inventory")}</dt>
          <dd className="m-0 font-bold">
            {poolBotId === undefined ? (
              vm.inventory
            ) : (
              <PoolInventory
                botId={poolBotId}
                market={rawMarket ?? market}
                inventory={vm.inventory}
              />
            )}
          </dd>
        </div>
        {poolBotId === undefined ? (
          <div>
            <dt className="text-xs text-muted">{t("vm.selfTrade")}</dt>
            <dd className="m-0 font-bold">{vm.selfTradeBlocked}</dd>
          </div>
        ) : null}
      </dl>
      <VmCostBreakdown vm={vm} ondo={ondo} />
    </section>
  );
}
