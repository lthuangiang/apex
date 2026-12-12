"use client";

import {
  botDetailSchema,
  BotState,
  botSummarySchema,
  dec,
  DECIMAL_STRING_PATTERN,
  UserRole,
  type BacktestResult,
  type Venue,
} from "@drift/shared";
import { Button, ComingSoonChip, Field, inputClassName, LiveBadge } from "@drift/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { MmFeeCatalog, mmFeeView, mmTierArgs } from "@/components/mm-fee-tiers";
import { NotConnected, useSodexMissing } from "@/components/not-connected";
import { WorkspaceShell } from "@/components/workspace-shell";
import {
  depthBlocks,
  LargestPositionLine,
  OrderBookPanel,
  useDepthHint,
} from "@/features/us-market";
import { api, ApiError } from "@/lib/api";
import { uncertainOutcome, useFinancialMutation } from "@/lib/financial-action";
import { feeLabels, formatMoney } from "@/lib/format";
import { useMarketLast, useMarketNames, useMarkets } from "@/lib/markets";
import { ME_KEY, useBuilderFeeRate, useFeatures, useMe, useTwoFactorNeeded } from "@/lib/queries";
import { BELOW_LG, useMediaQuery } from "@/lib/use-media";

import { labelKeyOf } from "../field-copy";
import {
  accountLeverageDefault,
  emptyValues,
  FIELDS,
  toConfig,
  VF_DEFAULT_LEVERAGE,
  type FormValues,
} from "../fields";
import { defaultBotName } from "../form-layout";
import { ondoMarketPatch, showsVenuePicker, useOndoMainnetKey, useOndoMarkets } from "../ondo";
import { liveHints, previewModel, priceMarketOf, unitsOf } from "../preview";

import { AiPanel, useAiParameters } from "./ai-params";
import { BetaChip, isBeta } from "./beta-chip";
import { fieldErrorsOf, useBotErrorText } from "./bot-errors";
import { BotForm } from "./bot-form";
import { ClaudeDraftBanner, type FromClaude } from "./claude-draft";
import { MarketChart } from "./market-chart";
import { MmSuggestions } from "./mm-markets";
import { ExchangePicker, OndoMarketList } from "./ondo-venue";
import { PoolLevels, PoolPlanBook } from "./pool";
import { CheckList, leverageWarning, useDryRunChecks } from "./start-checks";
import { VisualPanel } from "./visual-panel";

// Create (SCREENS.md mục 8.2, artboard "Create"): cột trái (flex 3) là phần trực quan, cột phải (flex 2)
// là Settings, "Before it starts" nằm dưới hai cột. Lưu draft trước; checks do server tính theo draft
// đã lưu. Start chỉ gửi yêu cầu: trạng thái Running đến từ backend (quy tắc 1.6).

const ENGINE_CHIP: Record<string, string> = {
  Spot: "bg-accent-tint text-accent-ink",
  Perps: "bg-unknown-bg text-unknown",
};

const versionAck = z.object({ version: z.number(), status: z.string() });

export function CreateBot({
  strategy,
  suggestionId,
  preset,
  draft,
  fromClaude,
}: {
  strategy: keyof typeof FIELDS;
  suggestionId?: string;
  /** Giá trị điền sẵn từ `?market=` (Watchlist, DEC-74). */
  preset?: FormValues | undefined;
  /** Mở lại draft đã lưu (Strategy Lab › Continue): điền config đã lưu, Save ghi version mới, Start như Create. */
  draft?: { id: string; name: string; values: FormValues };
  /** Bản nháp từ Claude (MCP, DEC-223): chỉ điền sẵn, người dùng tự Save / Start. */
  fromClaude?: FromClaude | undefined;
}) {
  const t = useTranslations("createBot");
  const tb = useTranslations("common.badges");
  const tc = useTranslations("common.errors");
  const qc = useQueryClient();
  const me = useMe();
  // Builder fee riêng của user nếu team đặt (DEC-159).
  const builderRate = useBuilderFeeRate(strategy);
  const features = useFeatures();
  const [values, setValues] = useState<FormValues>(() => ({
    ...emptyValues(strategy),
    ...preset,
    ...fromClaude?.values,
    ...draft?.values,
  }));
  const [name, setName] = useState(draft?.name ?? fromClaude?.name ?? "");
  const [botId, setBotId] = useState<string | null>(draft?.id ?? null);
  const [dirty, setDirty] = useState(draft === undefined);
  const [savedNow, setSavedNow] = useState(false);
  const [ack, setAck] = useState(false);
  const [levAck, setLevAck] = useState(false);
  const [code, setCode] = useState("");
  const [started, setStarted] = useState(false);
  // Lỗi đỏ chỉ hiện sau khi người dùng sửa một ô hoặc bấm Save / Start (báo cáo test E23), không ngay khi mở.
  const [touched, setTouched] = useState(false);
  const keys = useRef({ save: crypto.randomUUID() });
  const s = (k: string) => t(`strategies.${strategy}.${k}`);
  // Sàn (DEC-421, #678): giá trị form `venue` (không phải field của config). Chỉ team có `ondoTeam` thấy ô chọn, và chỉ
  // với Market Making / Volume Builder; draft Ondo đã lưu thì hiện nhưng khoá. Người dùng thường: luôn SoDEX, không đổi gì.
  const venue: Venue = values.venue === "ondo" ? "ondo" : "sodex";
  const ondo = venue === "ondo";
  // Pool Bot (DEC-446): chỉ team, luôn trên Ondo Perps; ô Exchange hiện nhưng khoá.
  const pool = strategy === "pool_maker";
  const venuePicker =
    fromClaude === undefined && (ondo || showsVenuePicker(features.data, strategy));
  const ondoKey = useOndoMainnetKey(venuePicker && ondo);
  const ondoMarkets = useOndoMarkets(venuePicker && ondo);
  const ondoList = ondo ? (ondoMarkets.data?.items ?? []) : undefined;
  const marketList = useMarkets().data?.items ?? [];
  const defaultName = defaultBotName(s("name"), values, marketList);
  // CB-01: Volume Builder lấy đòn bẩy SoDEX đang đặt cho market của account làm mặc định (tối đa VF_DEFAULT_LEVERAGE),
  // theo từng market, tới khi có người đặt đòn bẩy (người dùng, AI parameters, bản nháp, preset).
  const levFromAccount = useRef(
    strategy === "volume_farm" &&
      draft === undefined &&
      fromClaude === undefined &&
      preset?.leverage === undefined,
  );
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const update = useCallback((next: FormValues) => {
    if (next.leverage !== valuesRef.current.leverage) levFromAccount.current = false;
    setValues(next);
    setDirty(true);
    setAck(false);
    setLevAck(false);
  }, []);
  const ai = useAiParameters({
    strategy,
    values,
    setValues: update,
    context: "create",
    // Draft đã có tham số người dùng lưu, hoặc bản nháp từ Claude: không tự điền AI đè lên.
    auto: draft === undefined && fromClaude === undefined,
    ...(suggestionId === undefined ? {} : { suggestionId }),
  });
  // Max loss mặc định của người dùng (Settings › Trading defaults): chỉ là gợi ý trong placeholder.
  const capitalRaw = values.investment ?? values.margin;
  const capitalText = typeof capitalRaw === "string" ? capitalRaw.replace(/,/g, "").trim() : "";
  const pct = me.data?.defaultMaxLossPct ?? null;
  const defaultMaxLoss: Record<string, string> =
    pct !== null && DECIMAL_STRING_PATTERN.test(capitalText) && dec(capitalText).gt(0)
      ? {
          maxLoss: t("ai.example", {
            value: dec(capitalText).mul(pct).div(100).toDecimalPlaces(2).toString(),
          }),
        }
      : {};
  const source = ai.state.paramSource;
  const aiId = ai.state.mode === "ai" ? ai.state.suggestion?.id : undefined;

  const save = useMutation({
    mutationFn: async () => {
      const config = toConfig(strategy, values);
      const opts = { idempotencyKey: keys.current.save };
      if (botId === null) {
        const bot = await api("POST", "/api/v1/bots", botSummarySchema, {
          ...opts,
          body: {
            strategy,
            name: name.trim() === "" ? defaultName : name.trim(),
            paramSource: source,
            ...(aiId === undefined ? {} : { aiSuggestionId: aiId }),
            config,
            ...(ondo ? { venue } : {}),
          },
        });
        return bot.id;
      }
      await api("POST", `/api/v1/bots/${botId}/versions`, versionAck, {
        ...opts,
        body: { paramSource: source, config },
      });
      return botId;
    },
    onSuccess: async (id) => {
      keys.current.save = crypto.randomUUID();
      setBotId(id);
      setDirty(false);
      setSavedNow(true);
      await qc.invalidateQueries({ queryKey: ["checks", id] });
    },
    onError: () => {
      keys.current.save = crypto.randomUUID();
    },
  });

  // Checks chạy trên form chưa lưu (UI_REVIEW H2); Start tự lưu draft nếu cần rồi mới start.
  const dry = useDryRunChecks(strategy, values, venue);
  const checks = dry.query;

  // Start không rõ kết quả: đọc lại bot trước khi cho bấm lại, gửi lại chỉ với cùng key (#318).
  const startBody = () => ({ acknowledged: true, ...(code === "" ? {} : { twoFactorCode: code }) });
  const start = useFinancialMutation({
    mutationFn: (id: string, idempotencyKey: string) =>
      api("POST", `/api/v1/bots/${id}/actions/start`, botSummarySchema, {
        idempotencyKey,
        body: startBody(),
      }),
    identity: (id) => [id, startBody()],
    refetch: (id) => [["bot", id], ["bots"]],
    onSuccess: () => {
      setStarted(true);
      void qc.invalidateQueries({ queryKey: ME_KEY });
    },
    // Màn này không giữ query của bot: đọc trực tiếp; bot đã rời draft nghĩa là Start đã được nhận.
    onError: async (e, id) => {
      if (uncertainOutcome(e) === null) return;
      const read = await api("GET", `/api/v1/bots/${id}`, botDetailSchema).catch(() => null);
      if (read !== null && read.bot.state !== BotState.draft && read.bot.state !== BotState.stopped)
        setStarted(true);
    },
  });

  // Độ sâu sổ lệnh cho market có giới hạn theo sổ (DEC-402 mục 5, bản phác màn 03): chỉ gợi ý, server kiểm lại khi tạo.
  const depth = useDepthHint(
    strategy,
    // Giới hạn theo sổ lệnh chỉ của SoDEX (DEC-402); bot Ondo không có.
    !ondo && typeof values.market === "string" ? values.market : "",
    toConfig(strategy, values),
  );
  // Giá / chart / backtest đọc dữ liệu SoDEX: bot Ondo không dùng (market Ondo không có trên SoDEX).
  const priceMarket = ondo ? null : priceMarketOf(strategy, values);
  const last = useMarketLast(priceMarket);
  const lastPrice = priceMarket === null ? null : (last.data ?? null);
  const tp = useTranslations("createBot.preview.hints");
  const hints = {
    ...Object.fromEntries(
      Object.entries(liveHints(strategy, values, lastPrice?.price ?? null)).map(([k, h]) => [
        k,
        tp(h.key, h.params),
      ]),
    ),
    // Ondo Perps (#678): hint Contract / Leverage nói về Ondo, không phải SoDEX.
    ...(ondo ? ondoHints(strategy, t) : {}),
  };
  // TWAP Start at theo múi giờ trong Settings (IMP-03, DEC-91).
  const tz = me.data?.timezone;
  useEffect(() => {
    if (strategy !== "twap" || tz === undefined) return;
    setValues((v) => (v.timeZone === tz ? v : { ...v, timeZone: tz }));
  }, [strategy, tz]);
  if (strategy === "twap" && tz !== undefined)
    hints.startTime = t("fields.startTime.hintTz", { tz });

  // Ô mã 2FA chỉ hiện khi đã bật 2FA mà phiên chưa được tin trong 2 giờ qua (DEC-115).
  const twoFactorNeeded =
    useTwoFactorNeeded() ||
    (start.error instanceof ApiError && start.error.code === "TWO_FACTOR_REQUIRED");
  const [startAfterSave, setStartAfterSave] = useState(false);
  const names = useMarketNames();
  // BT-01: backtest gần nhất (còn khớp tham số) lỗ thì cảnh báo cạnh nút Start on mainnet.
  const [backtest, setBacktest] = useState<BacktestResult | null>(null);
  // Xét theo số đã làm tròn để hiển thị: lỗ làm tròn về 0.00 thì không cảnh báo (review #150).
  const lostRounded = backtest === null ? null : dec(backtest.net).toDecimalPlaces(2);
  const backtestLost =
    backtest !== null && lostRounded !== null && lostRounded.isNegative() && !lostRounded.isZero()
      ? (() => {
          const params = {
            // Câu đã nói "lost": dùng trị tuyệt đối, không "lost −5.03" (review #150).
            net: `${formatMoney(lostRounded.abs().toString()) ?? ""} ${names.asset(unitsOf(typeof values.market === "string" ? values.market : "")?.quote ?? "USDC")}`,
            pct: `${dec(backtest.netPct).abs().toDecimalPlaces(2).toString()}%`,
            days: Math.floor((backtest.to - backtest.from) / 86_400_000),
          };
          // Vốn 0: % không có nghĩa, bỏ phần %.
          return dec(backtest.capital).isZero()
            ? t("beforeStart.backtestLostNoPct", params)
            : t("beforeStart.backtestLost", params);
        })()
      : null;
  const levWarn = leverageWarning(checks.data);
  const accountLev = levWarn?.currentLeverage;
  // Đặt đòn bẩy tự động như một lần sửa form: bản đã lưu không còn khớp và phải xác nhận lại đổi đòn bẩy (DEC-58).
  const setAutoLeverage = useCallback((next: string) => {
    if (valuesRef.current.leverage === next) return;
    setValues((v) => ({ ...v, leverage: next }));
    setDirty(true);
    setAck(false);
    setLevAck(false);
  }, []);
  // Đổi market khi đòn bẩy vẫn là mặc định: về 25× rồi chờ mức account của market mới.
  const vfMarket = strategy === "volume_farm" ? values.market : undefined;
  const lastMarket = useRef(vfMarket);
  useEffect(() => {
    if (lastMarket.current === vfMarket) return;
    lastMarket.current = vfMarket;
    if (levFromAccount.current) setAutoLeverage(String(VF_DEFAULT_LEVERAGE));
  }, [vfMarket, setAutoLeverage]);
  useEffect(() => {
    if (!levFromAccount.current) return;
    const next = accountLeverageDefault(accountLev);
    if (next !== null) setAutoLeverage(next);
  }, [accountLev, setAutoLeverage]);
  const levText = (lev: string | null | undefined, mode: string | null | undefined) =>
    t("beforeStart.leverageValue", { leverage: lev ?? "", mode: mode ?? "" });
  // Điều kiện còn thiếu để bật Start, hiện ngay trên nút (UI_REVIEW H2); mỗi mục là link tới chỗ cần sửa.
  const fieldLabel = (k: string) => {
    // Pool Bot: lỗi theo bậc (`levels.0.orders`) gộp vào ô Levels.
    const f = FIELDS[strategy].find((x) => x.key === (k.startsWith("levels.") ? "levels" : k));
    return f === undefined ? k : t(labelKeyOf(strategy, f, (x) => t.has(x)));
  };
  // Form chưa hợp lệ: kể tên từng ô còn thiếu / sai; bấm vào là mở Advanced (nếu cần) và đưa con trỏ tới ô đó.
  const formMissing = dry.valid
    ? []
    : dry.invalidKeys.length === 0
      ? [{ label: t("beforeStart.missing.form"), target: "settings" }]
      : dry.invalidKeys.map((k) => ({
          label: t("beforeStart.missing.field", { field: fieldLabel(k) }),
          target: "settings",
          field: k,
        }));
  const missing: { label: string; target: string; field?: string }[] = [
    ...formMissing,
    ...(checks.data?.checks ?? [])
      .filter((c) => dry.valid && !c.ok)
      .map((c) => ({
        label: t("beforeStart.missing.fix", {
          check: t(`beforeStart.${c.key}`, { engine: s("engine") }),
        }),
        target: `check-${c.key}`,
      })),
    ...(dry.valid && checks.data === undefined
      ? [
          {
            label:
              checks.error === null
                ? t("beforeStart.missing.wait")
                : t("beforeStart.missing.fix", { check: t("beforeStart.checksFailedShort") }),
            target: "before-title",
          },
        ]
      : []),
    ...(depthBlocks(depth) ? [{ label: t("beforeStart.missing.depth"), target: "settings" }] : []),
    ...(levWarn !== null && !levAck
      ? [{ label: t("beforeStart.missing.leverage"), target: "start-lev-ack" }]
      : []),
    ...(ack ? [] : [{ label: t("beforeStart.missing.ack"), target: "start-ack" }]),
    ...(!twoFactorNeeded || code.length >= 6
      ? []
      : [{ label: t("beforeStart.missing.code"), target: "start-2fa" }]),
  ];
  // AI parameters cần vốn (UI_REVIEW E7): viền lỗi ô vốn còn trống và đưa con trỏ tới đó.
  const capitalKey = FIELDS[strategy].find((f) => f.amount === true)?.key;
  const capitalEmpty = capitalKey !== undefined && (values[capitalKey] ?? "") === "";
  const needCapital = touched && ai.state.needsCapital && !ai.state.loading && capitalEmpty;
  const [focusKey, setFocusKey] = useState<{ key: string; n: number } | null>(null);
  useEffect(() => {
    if (needCapital) setFocusKey((f) => ({ key: capitalKey, n: (f?.n ?? 0) + 1 }));
  }, [needCapital, capitalKey]);
  const errors = {
    ...fieldErrorsOf(save.error, t("errors.fieldRequired")),
    ...(needCapital ? { [capitalKey]: [t("ai.needsCapitalField")] } : {}),
  };
  const engine = s("engine");
  const errorText = useBotErrorText();
  const sodexMissing = useSodexMissing();

  const startBot = () => {
    setTouched(true);
    void (async () => {
      // Form đã đổi (hoặc chưa lưu): lưu draft / version mới trước, server chạy lại check khi start.
      let id = botId;
      if (id === null || dirty) {
        setStartAfterSave(true);
        try {
          id = await save.mutateAsync();
        } catch {
          return;
        } finally {
          setStartAfterSave(false);
        }
      }
      start.mutate(id);
    })();
  };
  // Thanh dính đáy (mobile, UI_REVIEW G5): còn thiếu điều kiện thì cuộn tới mục đầu tiên thay vì start.
  const focusField = (key: string) => {
    setFocusKey((f) => ({ key, n: (f?.n ?? 0) + 1 }));
  };
  const goToMissing = () => {
    const first = missing[0];
    if (first?.field !== undefined) {
      focusField(first.field);
      return;
    }
    const target = first?.target;
    if (target === undefined) return;
    const el = document.getElementById(target);
    el?.scrollIntoView({ block: "center" });
    (el?.matches("input, button") === true
      ? el
      : el?.querySelector<HTMLElement>("input, button")
    )?.focus({
      preventScroll: true,
    });
  };

  const isMobile = useMediaQuery(BELOW_LG);
  // Đổi sàn: market của sàn kia không dùng được, xoá để chọn lại.
  const setVenue = (v: Venue) => {
    if (v === venue) return;
    setTouched(true);
    update({ ...values, venue: v, market: "" });
  };
  // Chọn market Ondo: đòn bẩy không quá max của market (api cũng kiểm, DEC-423 mục 6).
  const pickOndo = (market: string) => {
    setTouched(true);
    update({ ...values, ...ondoMarketPatch(values, market, ondoList) });
  };
  const ondoMarketsNode =
    ondoList === undefined ? null : (
      <OndoMarketList
        markets={ondoList}
        value={typeof values.market === "string" ? values.market : ""}
        onPick={pickOndo}
        disabled={started}
      />
    );
  const poolBook = pool ? (
    <PoolPlanBook
      market={typeof values.market === "string" ? values.market : ""}
      values={values}
      markets={ondoList}
    />
  ) : null;
  const hasPreview = previewModel(strategy, values, lastPrice?.price ?? null, Date.now()) !== null;
  // Bậc builder fee Market Making ngay dưới chart (DEC-295): luôn đủ 3 bậc; "You" chỉ khi mức đến
  // từ bậc volume, mức team đặt tay (custom) thì không đánh dấu dòng nào.
  // Ondo không có builder fee (DEC-421 mục 5): không bảng bậc phí.
  const mmView =
    strategy === "volume_maker" && !ondo ? mmFeeView(features.data?.mmFee, builderRate) : null;
  const mmFee =
    mmView === null ? null : (
      <div
        data-testid="mm-fee-under-chart"
        className="rounded-card border border-border bg-surface p-[18px]"
      >
        <MmFeeCatalog view={mmView} />
      </div>
    );
  const visual = (
    <VisualPanel
      strategy={strategy}
      values={values}
      last={lastPrice}
      inline={isMobile}
      onBacktest={setBacktest}
    />
  );

  return (
    <WorkspaceShell current="bots" isTeam={me.data?.role === UserRole.team}>
      <div className="flex flex-col gap-4">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <Link href="/bots" className="text-[13px] font-bold no-underline">
              {t("back")}
            </Link>
            <h1 className="m-0 text-[26px] font-extrabold">
              {draft === undefined
                ? t("title", { name: s("name") })
                : t("continueTitle", { name: draft.name })}
            </h1>
            <p className="m-0 text-sm text-ink-2">{s("what")}</p>
            {isBeta(strategy) ? <BetaChip note /> : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full px-2.5 py-[5px] text-[11px] font-extrabold tracking-[0.04em] ${ENGINE_CHIP[engine] ?? "bg-ink text-surface"}`}
            >
              {engine}
            </span>
            <LiveBadge label={tb("live")} className="h-8 px-3" />
            <span title={t("paperReason")}>
              <ComingSoonChip label={t("paperSoon")} />
            </span>
          </div>
        </header>
        {fromClaude === undefined ? null : <ClaudeDraftBanner expiresAt={fromClaude.expiresAt} />}
        {/* Chưa kết nối SoDEX: vẫn soạn và lưu draft được, nhưng chưa start được (báo cáo test E23). */}
        {sodexMissing && !ondo ? <NotConnected message={t("notConnected")} /> : null}
        {venuePicker ? (
          <ExchangePicker
            venue={venue}
            onChange={setVenue}
            locked={pool || botId !== null || started}
            keyLast4={ondoKey.key?.last4 ?? null}
            keyMissing={ondoKey.query.isSuccess && ondoKey.key === null}
          />
        ) : null}

        <div className="flex flex-wrap items-start gap-4">
          {isMobile ? null : ondo ? (
            // Bot Ondo (bản phác ondo-team 03): cột trái là bảng market Ondo thay cho preview / chart của SoDEX.
            <section
              aria-label={t("ondoMarkets.cols.market")}
              className="flex min-w-0 flex-[3_1_480px] flex-col gap-4 self-start"
            >
              {poolBook}
              <div className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-[18px]">
                {ondoMarketsNode}
              </div>
            </section>
          ) : (
            // Widget chart nằm dưới Preview / Backtest ở cột trái (IMP-05). Cột cao hơn màn hình nên bỏ sticky.
            <div className="flex min-w-0 flex-[3_1_480px] flex-col gap-4 self-start">
              {visual}
              {depth === null ? null : <OrderBookPanel hint={depth} />}
              <MarketChart
                strategy={strategy}
                values={values}
                lastPrice={lastPrice?.price ?? null}
              />
              {mmFee}
            </div>
          )}

          <section
            id="settings"
            aria-label={t("settingsLabel")}
            className="flex min-w-0 flex-[2_1_340px] flex-col gap-[18px] rounded-card border border-border bg-surface p-[18px]"
          >
            {/* AI parameters đọc dữ liệu SoDEX: không dùng cho bot Ondo. */}
            {ondo ? null : <AiPanel ai={ai} />}
            {ai.enabled && !ondo ? null : (
              <p className="m-0 text-sm text-ink-2">{t("manualHint")}</p>
            )}
            <BotForm
              strategy={strategy}
              values={values}
              errors={errors}
              disabled={started || ai.state.loading}
              sources={ai.state.sources}
              hints={hints}
              placeholders={{
                ...defaultMaxLoss,
                ...Object.fromEntries(
                  Object.entries(ai.state.placeholders).map(([k, v]) => [
                    k,
                    t("ai.example", { value: v }),
                  ]),
                ),
              }}
              onChange={(next) => {
                setTouched(true);
                update(next);
              }}
              focusKey={focusKey}
              ondoMarkets={ondoList}
              preview={
                isMobile && !ondo
                  ? { node: visual, at: hasPreview ? "advanced" : "amount" }
                  : undefined
              }
              afterMarket={
                pool ? (
                  <>
                    <PoolLevels
                      values={values}
                      market={typeof values.market === "string" ? values.market : ""}
                      markets={ondoList}
                      errors={errors}
                      disabled={started}
                      onChange={(next) => {
                        setTouched(true);
                        update(next);
                      }}
                    />
                    {isMobile ? (
                      <>
                        {poolBook}
                        {ondoMarketsNode}
                      </>
                    ) : null}
                  </>
                ) : ondo ? (
                  isMobile ? (
                    ondoMarketsNode
                  ) : undefined
                ) : strategy === "volume_maker" || isMobile ? (
                  <>
                    {/* Gợi ý market rẻ cho Market Making ngay dưới Contract (DEC-228). */}
                    {strategy === "volume_maker" ? (
                      <MmSuggestions
                        value={typeof values.market === "string" ? values.market : ""}
                        quoteLevel={values.quoteLevel}
                        onPick={(m) => {
                          setTouched(true);
                          update({ ...values, market: m });
                        }}
                      />
                    ) : null}
                    {isMobile ? (
                      <>
                        {depth === null ? null : <OrderBookPanel hint={depth} />}
                        <MarketChart
                          inline
                          strategy={strategy}
                          values={values}
                          lastPrice={lastPrice?.price ?? null}
                        />
                        {mmFee}
                      </>
                    ) : null}
                  </>
                ) : undefined
              }
              advancedExtra={
                <Field label={t("fields.name.label")}>
                  {(p) => (
                    <input
                      {...p}
                      className={inputClassName}
                      value={name}
                      placeholder={defaultName}
                      disabled={botId !== null}
                      onChange={(e) => {
                        setName(e.target.value);
                      }}
                    />
                  )}
                </Field>
              }
            />
            {depth === null ? null : <LargestPositionLine hint={depth} />}
          </section>
        </div>

        <section
          aria-labelledby="before-title"
          className="flex flex-col gap-3.5 rounded-card border border-border bg-surface p-[18px]"
        >
          <h2 id="before-title" className="m-0 text-[17px] font-extrabold">
            {t("beforeStart.title")}
          </h2>
          {started ? (
            <div
              role="status"
              className="flex flex-col gap-2.5 rounded-[16px] border border-warn-bar bg-warn-bg p-4 text-warn"
            >
              <strong className="text-base">{t("beforeStart.requested")}</strong>
              <p className="m-0 text-sm">{t("beforeStart.requestedBody")}</p>
              <Link
                href={`/agent/${botId ?? ""}`}
                className="flex min-h-tap items-center self-start rounded-control bg-surface px-4 text-sm font-bold no-underline"
              >
                {t("beforeStart.watch")}
              </Link>
            </div>
          ) : (
            <>
              {!dry.valid || checks.data === undefined ? (
                <p className="m-0 rounded-control bg-surface-2 px-3.5 py-3 text-sm text-ink-2">
                  {!dry.valid && dry.invalidKeys.length > 0
                    ? t("beforeStart.checksMissing", {
                        fields: dry.invalidKeys.map(fieldLabel).join(", "),
                      })
                    : dry.valid && checks.error !== null
                      ? // Server từ chối (ví dụ api chưa cùng bản schema): nói rõ lỗi, không đứng mãi ở "Fill in…".
                        Object.keys(fieldErrorsOf(checks.error)).length > 0
                        ? t("errors.invalidFields", {
                            fields: [
                              ...new Set(Object.keys(fieldErrorsOf(checks.error)).map(fieldLabel)),
                            ].join(", "),
                          })
                        : errorText(checks.error)
                      : dry.valid
                        ? t("beforeStart.checksLoading")
                        : t("beforeStart.checksIncomplete")}
                </p>
              ) : (
                <CheckList checks={checks.data} engine={engine} venue={venue} />
              )}
              {ondo ? (
                <>
                  {/* Ondo (DEC-421 mục 5): không builder fee; thưởng không đọc được qua API (quy tắc 1.8). */}
                  <p className="m-0 rounded-[14px] bg-surface-2 px-3.5 py-3 text-[13px] leading-normal text-ink-2">
                    {t("beforeStart.ondo.fee")}
                  </p>
                  {strategy === "volume_maker" ? (
                    <p className="m-0 text-xs text-ink-2">{t("beforeStart.noSelfTrade")}</p>
                  ) : null}
                  {pool ? (
                    <p className="m-0 text-xs text-ink-2">{t("beforeStart.ondo.poolFills")}</p>
                  ) : null}
                  <p className="m-0 text-xs text-ink-2">{t("beforeStart.ondo.rewards")}</p>
                  <p className="m-0 text-xs font-bold">{t("beforeStart.ondo.withdraw")}</p>
                </>
              ) : null}
              {ondo ? null : (
                <p className="m-0 rounded-[14px] bg-surface-2 px-3.5 py-3 text-[13px] leading-normal text-ink-2 tabular-nums">
                  {t("beforeStart.fee", {
                    fee: s("fee"),
                    rate: feeLabels(builderRate).pct,
                  })}
                  {/* Bậc phí Market Making (docs/mockups/mm-fee-tiers 2d): số lấy từ FEE_TIERS. Bảng bậc nằm dưới chart;
                    mức team đặt tay (custom) thì bậc không áp dụng nên bỏ câu bậc (DEC-295). */}
                  {mmView !== null && mmView.kind !== "custom"
                    ? ` ${t("beforeStart.feeMmTiers", mmTierArgs())}`
                    : null}
                </p>
              )}
              {ondo ? null : strategy === "volume_maker" ? (
                <>
                  <p className="m-0 text-xs text-ink-2">{t("beforeStart.noSelfTrade")}</p>
                  <p className="m-0 text-xs font-bold">{t("beforeStart.sopoints")}</p>
                </>
              ) : strategy === "volume_farm" ? (
                <>
                  <p className="m-0 text-xs text-ink-2">{t("beforeStart.farmCost")}</p>
                  <p className="m-0 text-xs font-bold">{t("beforeStart.sopoints")}</p>
                </>
              ) : null}
              {levWarn === null ? null : (
                <div className="flex flex-col gap-2.5 rounded-[14px] border border-warn-bar bg-warn-bg px-4 py-3.5 text-sm text-warn">
                  <p className="m-0 font-semibold">
                    {t("beforeStart.leverageWarn", {
                      market: levWarn.market ?? "",
                      current: levText(levWarn.currentLeverage, levWarn.currentMode),
                      target: levText(levWarn.leverage, levWarn.marginMode),
                    })}
                  </p>
                  <label className="flex cursor-pointer items-start gap-3">
                    <input
                      id="start-lev-ack"
                      type="checkbox"
                      className="mt-px size-5 flex-none accent-accent"
                      checked={levAck}
                      onChange={() => {
                        setLevAck(!levAck);
                      }}
                    />
                    <span>{t("beforeStart.leverageAck", { market: levWarn.market ?? "" })}</span>
                  </label>
                </div>
              )}
              <label className="flex cursor-pointer items-start gap-3 rounded-[14px] border-[1.5px] border-border-input px-4 py-3.5 text-sm leading-[1.45]">
                <input
                  id="start-ack"
                  type="checkbox"
                  className="mt-px size-5 flex-none accent-accent"
                  checked={ack}
                  onChange={() => {
                    setAck(!ack);
                  }}
                />
                <span>
                  {t(
                    pool
                      ? "beforeStart.ondo.ackPool"
                      : strategy === "volume_maker"
                        ? ondo
                          ? "beforeStart.ondo.ackVm"
                          : "beforeStart.ackVm"
                        : strategy === "volume_farm"
                          ? ondo
                            ? "beforeStart.ondo.ackVf"
                            : "beforeStart.ackVf"
                          : "beforeStart.ack",
                  )}
                </span>
              </label>
              <div className="flex flex-wrap items-end gap-2.5">
                {twoFactorNeeded ? (
                  <div id="start-2fa" className="flex-[1_1_160px]">
                    <Field label={t("beforeStart.twoFactor")}>
                      {(p) => (
                        <input
                          {...p}
                          className={inputClassName}
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          value={code}
                          onChange={(e) => {
                            setCode(e.target.value.trim());
                          }}
                        />
                      )}
                    </Field>
                  </div>
                ) : null}
                <div className="hidden lg:contents">
                  <Button
                    variant="tonal"
                    className="min-h-[50px] flex-[1_1_140px]"
                    pending={save.isPending}
                    onClick={() => {
                      setTouched(true);
                      save.mutate();
                    }}
                  >
                    {t("beforeStart.saveDraft")}
                  </Button>
                  <Button
                    variant="danger"
                    className="min-h-[50px] flex-[2_1_200px]"
                    pending={start.isPending || (save.isPending && startAfterSave)}
                    disabled={missing.length > 0 || ai.state.loading}
                    onClick={startBot}
                  >
                    {t("beforeStart.start")}
                  </Button>
                </div>
              </div>
              {backtestLost === null ? null : (
                <p
                  role="note"
                  className="m-0 rounded-tile bg-neg-soft px-3.5 py-2.5 text-[13px] font-semibold text-neg-text"
                >
                  {backtestLost}
                </p>
              )}
              {missing.length === 0 ? null : (
                <p className="m-0 text-sm text-ink-2">
                  <strong>{t("beforeStart.toStart")}</strong>{" "}
                  {missing.map((m, i) => (
                    <span key={m.label}>
                      {i === 0 ? null : " · "}
                      <a
                        href={`#${m.target}`}
                        className="font-semibold text-accent-ink"
                        onClick={(ev) => {
                          if (m.field === undefined) return;
                          ev.preventDefault();
                          focusField(m.field);
                        }}
                      >
                        {m.label}
                      </a>
                    </span>
                  ))}
                </p>
              )}
              {savedNow && !dirty && save.error === null && start.error === null ? (
                <p role="status" className="m-0 text-sm text-pos">
                  {t("beforeStart.draftSaved")}{" "}
                  <Link href="/bots" className="font-semibold text-accent-ink">
                    {t("beforeStart.draftSavedLink")}
                  </Link>
                </p>
              ) : null}
              {save.error === null && start.error === null ? null : (
                <p role="alert" className="m-0 text-sm text-neg-ink">
                  {/* Có lỗi theo field: kể tên field, kể cả field đang ẩn trong Advanced settings. */}
                  {Object.keys(fieldErrorsOf(save.error ?? start.error)).length > 0
                    ? t("errors.invalidFields", {
                        fields: [
                          ...new Set(
                            Object.keys(fieldErrorsOf(save.error ?? start.error)).map(fieldLabel),
                          ),
                        ].join(", "),
                      })
                    : start.checking
                      ? tc("unconfirmed")
                      : errorText(save.error ?? start.error)}
                </p>
              )}
              <p className="m-0 text-xs text-muted">{t("notForecast")}</p>
            </>
          )}
        </section>
        {started ? null : (
          <>
            <div aria-hidden="true" className="h-16 lg:hidden" />
            <div className="fixed inset-x-0 bottom-[calc(84px+env(safe-area-inset-bottom))] z-30 flex gap-2.5 border-t border-border bg-surface px-4 py-2.5 lg:hidden">
              <Button
                variant="tonal"
                className="min-h-tap flex-[1_1_0]"
                pending={save.isPending && !startAfterSave}
                onClick={() => {
                  setTouched(true);
                  save.mutate();
                }}
              >
                {t("beforeStart.saveDraft")}
              </Button>
              <Button
                variant="danger"
                className="min-h-tap flex-[2_1_0]"
                pending={start.isPending || (save.isPending && startAfterSave)}
                disabled={ai.state.loading}
                onClick={missing.length > 0 ? goToMissing : startBot}
              >
                {t("beforeStart.start")}
              </Button>
            </div>
          </>
        )}
      </div>
    </WorkspaceShell>
  );
}

/** Hint Contract / Leverage khi tạo bot trên Ondo Perps (#678). Chỉ Market Making và Volume Builder chạy trên Ondo. */
function ondoHints(
  strategy: string,
  t: (
    key:
      | "venue.hints.vmMarket"
      | "venue.hints.vfMarket"
      | "venue.hints.vmLeverage"
      | "venue.hints.vfLeverage",
  ) => string,
): Record<string, string> {
  if (strategy === "volume_maker" || strategy === "pool_maker")
    return { market: t("venue.hints.vmMarket"), leverage: t("venue.hints.vmLeverage") };
  if (strategy === "volume_farm")
    return { market: t("venue.hints.vfMarket"), leverage: t("venue.hints.vfLeverage") };
  return {};
}
