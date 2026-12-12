"use client";

import { botDetailSchema, BotState, Strategy, UserRole } from "@drift/shared";
import { Button, ConfirmDialog } from "@drift/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { z } from "zod";

import { PageHead } from "@/components/workspace";
import { WorkspaceShell } from "@/components/workspace-shell";
import { HedgeEdit } from "@/features/hedge/components/hedge-edit";
import { HedgeGate } from "@/features/hedge/components/hedge-gate";
import { signalResearchBotHref } from "@/features/signal-analysis/research/mode-memory";
import { api } from "@/lib/api";
import { useFinancialMutation } from "@/lib/financial-action";
import { formatDateTime } from "@/lib/format";
import { useFeatures, useMe } from "@/lib/queries";

import { labelKeyOf } from "../field-copy";
import {
  FIELDS,
  fromConfig,
  isLaunched,
  keptAssets,
  keptConfig,
  lockedOnEdit,
  toConfig,
  visible,
  type FormValues,
} from "../fields";
import { applyMmSuggestion, type MmSuggestion } from "../mm-cost";
import { useOndoMarkets } from "../ondo";
import { pendingNoteOf, pendingVersionOf } from "../pending-version";

import { AiPanel, useAiParameters } from "./ai-params";
import { BetaChip, isBeta } from "./beta-chip";
import { fieldErrorsOf, useBotErrorText } from "./bot-errors";
import { BotForm } from "./bot-form";
import { ClaudeDraftBanner, ClaudeDraftGone, fromClaudeOf, useClaudeDraft } from "./claude-draft";
import { CreateBot } from "./create-bot";
import { PoolLevels } from "./pool";
import { PoolGate } from "./pool-gate";
import { VenueChip } from "./venue-chip";

// Edit bot (SCREENS.md mục 8.4, artboard "Bot-Edit"): thay đổi lưu thành version mới; version cũ chạy
// tiếp cho tới khi engine xác nhận version mới (DOMAIN.md mục 7.4). Strategy/market bị khoá.

const versionAck = z.object({ version: z.number(), status: z.string() });

export function BotEdit({
  botId,
  draftId,
  suggest,
}: {
  botId: string;
  draftId?: string | undefined;
  /** "Ways to lower it" của Market Making (DEC-227): điền sẵn form, người dùng tự Apply. */
  suggest?: MmSuggestion | undefined;
}) {
  const t = useTranslations("botEdit");
  const ts = useTranslations("states");
  const tf = useTranslations("createBot");
  const tc = useTranslations("common.errors");
  const qc = useQueryClient();
  const me = useMe();
  const ondoTeam = useFeatures().data?.ondoTeam === true;
  const [waitingFor, setWaitingFor] = useState<number | null>(null);
  const detail = useQuery({
    queryKey: ["bot", botId],
    queryFn: () => api("GET", `/api/v1/bots/${botId}`, botDetailSchema),
    // Vừa Apply: hỏi mỗi giây. Version còn chờ từ server (Volume Farm chờ lượt đang mở đóng): mỗi 5 s.
    refetchInterval: (q) =>
      waitingFor !== null
        ? 1_000
        : q.state.data !== undefined && pendingVersionOf(q.state.data.versions) !== undefined
          ? 5_000
          : false,
  });
  const errorText = useBotErrorText();
  const [values, setValues] = useState<FormValues | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [aiInfo, setAiInfo] = useState<RetuneInfo>({ paramSource: "manual", sources: {} });

  const bot = detail.data?.bot;
  const active = detail.data?.versions.find((v) => v.status === "active");
  // Version còn chờ áp (DEC-304): form dựng trên nó, không trên version active, để lần sửa sau không
  // làm mất thay đổi đang chờ; "Applying v{n}…" lấy từ server nên còn sau khi tải lại trang (quy tắc 1.6).
  const pendingV = detail.data === undefined ? undefined : pendingVersionOf(detail.data.versions);
  const basis = pendingV ?? active;
  const waiting = waitingFor ?? pendingV?.version ?? null;
  const strategy = bot !== undefined && isLaunched(bot.strategy) ? bot.strategy : undefined;
  // `venue` là giá trị form (không phải field), để draft Ondo mở lại ở Create giữ đúng sàn (#678). Sàn không đổi được.
  const base =
    strategy !== undefined && basis !== undefined
      ? {
          ...fromConfig(strategy, basis.config),
          ...(bot?.venue === "ondo" ? { venue: "ondo" } : {}),
        }
      : null;
  // Bản nháp từ Claude (`?draft=`, DEC-223): chỉ điền sẵn form; Apply vẫn qua hộp xác nhận như thường.
  const claude = useClaudeDraft(draftId);
  const from =
    draftId !== undefined && strategy !== undefined && claude.data?.botId === botId
      ? fromClaudeOf(strategy, claude.data)
      : null;
  const start =
    draftId !== undefined
      ? (from?.values ?? null)
      : base !== null && suggest !== undefined && strategy === "volume_maker"
        ? applyMmSuggestion(base, suggest)
        : base;
  useEffect(() => {
    if (values === null && start !== null) setValues(start);
  }, [values, start]);
  // Bot archived chỉ đọc (BD-01, DEC-263): link Edit cũ đưa về trang bot, không sửa được.
  const router = useRouter();
  const archived = bot?.state === BotState.archived;
  // #470: Strategy Lab không có form cho bot news (`news_signal`): chuyển sang bot đó trong Signal Research (mở Settings),
  // không render trang trống.
  const news = bot?.strategy === Strategy.newsSignal;
  // Pool Bot (DEC-446, #759): chỉ team có `poolTeam`; khối Levels riêng và danh sách market Ondo (giá giữa, tick).
  const pool = bot?.strategy === Strategy.poolMaker;
  const poolMarkets = useOndoMarkets(pool);
  const poolGate = (node: ReactNode) => (pool ? <PoolGate>{node}</PoolGate> : node);
  useEffect(() => {
    if (archived) router.replace(`/agent/${botId}`);
    else if (news) router.replace(signalResearchBotHref(botId));
  }, [archived, news, botId, router]);

  const live = waiting !== null && active !== undefined && active.version >= waiting;
  const note = bot === undefined ? null : pendingNoteOf(bot.strategy, bot.state);
  const versionBody = () =>
    strategy === undefined || values === null
      ? null
      : {
          paramSource: aiInfo.paramSource,
          ...(aiInfo.suggestionId === undefined ? {} : { aiSuggestionId: aiInfo.suggestionId }),
          // Field form không hiện (kế hoạch mua của Stock Index) giữ nguyên từ config đang lưu (DEC-415).
          config: {
            ...(basis === undefined ? {} : keptConfig(strategy, basis.config)),
            ...toConfig(strategy, values),
          },
        };
  // Apply không rõ kết quả: đọc lại bot (version đang chờ) trước khi cho bấm lại; gửi lại chỉ với cùng key (#318).
  const apply = useFinancialMutation({
    mutationFn: (_: null, idempotencyKey: string) => {
      const body = versionBody();
      if (body === null) throw new Error("not ready");
      return api("POST", `/api/v1/bots/${botId}/versions`, versionAck, { idempotencyKey, body });
    },
    identity: () => [botId, versionBody()],
    refetch: [["bot", botId]],
    onSuccess: async (r) => {
      setConfirm(false);
      setWaitingFor(r.version);
      await qc.invalidateQueries({ queryKey: ["bot", botId] });
    },
  });

  // Hedge (#713, DEC-433): form riêng, chỉ role team. Bot archived đã chuyển về trang bot ở trên.
  if (bot?.strategy === Strategy.hedge && !archived)
    return (
      <HedgeGate>
        <HedgeEdit botId={botId} />
      </HedgeGate>
    );
  if (draftId !== undefined && (claude.isError || (claude.data !== undefined && from === null)))
    return <ClaudeDraftGone />;
  if (
    bot === undefined ||
    archived ||
    news ||
    strategy === undefined ||
    active === undefined ||
    values === null ||
    base === null
  ) {
    return (
      <WorkspaceShell current="bots" isTeam={me.data?.role === UserRole.team}>
        {null}
      </WorkspaceShell>
    );
  }
  // Draft chưa chạy: mở màn Create với config đã lưu để có checks, xác nhận, 2FA và Start ngay tại đây
  // (trước đây link Start trỏ về /agent/:id, mà trang đó lại chuyển draft về Edit).
  if (bot.state === BotState.draft) {
    return poolGate(
      <CreateBot
        strategy={strategy}
        draft={{ id: bot.id, name: bot.name, values: from?.values ?? base }}
        fromClaude={from ?? undefined}
      />,
    );
  }
  const next = Math.max(...(detail.data?.versions.map((v) => v.version) ?? [active.version])) + 1;
  // So với config đang lưu thật (DEC-135), không so với form đã điền mặc định: config cũ thiếu field mới (ví dụ
  // `quoteLevel`) thì hiện "— → 0" và lưu được, thay vì bị coi là không có thay đổi.
  const stored = (basis ?? active).config;
  const before = Object.fromEntries(
    FIELDS[strategy].filter((f) => visible(f, values)).map((f) => [f.key, stored[f.key]]),
  );
  const after = toConfig(strategy, values);
  const changes = FIELDS[strategy].filter(
    (f) => JSON.stringify(before[f.key]) !== JSON.stringify(after[f.key]),
  );
  const label = (k: string) =>
    tf(
      labelKeyOf(strategy, FIELDS[strategy].find((f) => f.key === k) ?? { key: k }, (x) =>
        tf.has(x),
      ),
    );

  const editErrors = fieldErrorsOf(apply.error, tf("errors.fieldRequired"));
  return poolGate(
    <WorkspaceShell current="bots" isTeam={me.data?.role === UserRole.team}>
      <div className="flex flex-col gap-5">
        <Link href={`/agent/${botId}`} className="text-sm font-bold">
          {tf("back")}
        </Link>
        <PageHead
          title={t("title", { name: bot.name })}
          subtitle={t("sub", { state: ts(bot.state), version: active.version, next })}
        />
        {isBeta(strategy) ? <BetaChip note /> : null}
        {from === null ? null : <ClaudeDraftBanner expiresAt={from.expiresAt} />}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
          <section
            aria-labelledby="change-title"
            className="flex flex-col gap-4 rounded-card bg-surface p-5"
          >
            <h2 id="change-title" className="m-0 text-lg font-extrabold">
              {t("changeable")}
            </h2>
            <BotForm
              strategy={strategy}
              values={values}
              errors={editErrors}
              lockedReason={t("lockedHint")}
              {...(pool
                ? {
                    ondoMarkets: poolMarkets.data?.items ?? [],
                    afterMarket: (
                      <PoolLevels
                        values={values}
                        market={bot.market}
                        markets={poolMarkets.data?.items}
                        errors={editErrors}
                        disabled={waiting !== null && !live}
                        onChange={setValues}
                      />
                    ),
                  }
                : {})}
              keepAssets={strategy === "rebalancing" ? keptAssets(stored) : undefined}
              disabled={waiting !== null && !live}
              onChange={setValues}
              sources={aiInfo.sources}
            />
            <h2 className="m-0 text-lg font-extrabold">{t("locked")}</h2>
            <dl className="m-0 flex flex-col gap-1">
              <div className="flex justify-between gap-2">
                <dt className="text-sm text-ink-2">{tf("paramsTitle")}</dt>
                <dd className="m-0 text-sm font-bold">{tf(`strategies.${strategy}.name`)}</dd>
              </div>
              {/* Sàn chỉ đọc (#678). Bot SoDEX của người dùng thường: không thêm dòng nào. */}
              {bot.venue === "ondo" || ondoTeam ? (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-sm text-ink-2">{t("exchange")}</dt>
                  <dd className="m-0">
                    <VenueChip venue={bot.venue} />
                  </dd>
                </div>
              ) : null}
              {FIELDS[strategy].filter(lockedOnEdit).map((f) => (
                <div key={f.key} className="flex justify-between gap-2">
                  <dt className="text-sm text-ink-2">{label(f.key)}</dt>
                  <dd className="m-0 text-sm font-bold">{JSON.stringify(before[f.key] ?? "")}</dd>
                </div>
              ))}
            </dl>
            <p className="m-0 text-xs text-muted">{t("lockedHint")}</p>
            {FIELDS[strategy].some((f) => f.lockedAfterRun === true) ? (
              <p className="m-0 text-xs text-muted">{t("lockedAfterRunHint")}</p>
            ) : null}
          </section>
          <aside
            aria-labelledby="diff-title"
            className="flex flex-col gap-3 self-start rounded-card bg-surface p-5"
          >
            {/* AI parameters đọc dữ liệu SoDEX: không dùng cho bot Ondo. */}
            {bot.venue === "ondo" ? null : (
              <RetuneBox
                strategy={strategy}
                values={values}
                setValues={setValues}
                onInfo={setAiInfo}
              />
            )}
            <h2 id="diff-title" className="m-0 text-lg font-extrabold">
              {t("changes", { version: active.version, next })}
            </h2>
            {changes.length === 0 ? (
              <p className="m-0 text-sm text-ink-2">{t("noChanges")}</p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {changes.map((f) => (
                  <li key={f.key} className="text-sm">
                    {label(f.key)}: <s>{JSON.stringify(before[f.key] ?? "")}</s> →{" "}
                    <strong>{JSON.stringify(after[f.key] ?? "")}</strong>
                  </li>
                ))}
              </ul>
            )}
            <h3 className="m-0 text-sm font-bold">{t("whatHappens")}</h3>
            <p className="m-0 text-sm text-ink-2">
              {/* Volume Farm chờ lượt đang mở đóng rồi mới áp (DEC-304). */}
              {strategy === "volume_farm" ? t("applyEffectFarm") : t("applyEffect")}
            </p>
            <div role="status" aria-live="polite">
              {waiting === null ? null : live ? (
                <strong>{t("live", { next: waiting })}</strong>
              ) : (
                <span>{t("applying", { next: waiting })}</span>
              )}
            </div>
            {/* Vì sao version còn chờ: Volume Farm chờ lượt đang mở đóng; bot pause thì chờ Resume (DEC-304). */}
            {waiting === null || live || note === null ? null : (
              <p className="m-0 text-sm text-ink-2">{t(note, { next: waiting })}</p>
            )}
            {apply.error === null ? null : (
              <p role="alert" className="m-0 text-sm text-neg-ink">
                {apply.checking ? tc("unconfirmed") : errorText(apply.error)}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                disabled={changes.length === 0}
                onClick={() => {
                  setValues(base);
                }}
              >
                {t("discard")}
              </Button>
              <Button
                disabled={changes.length === 0 || (waiting !== null && !live)}
                onClick={() => {
                  if (live) setWaitingFor(null);
                  setConfirm(true);
                }}
              >
                {t("review", { next })}
              </Button>
            </div>
            <h3 className="m-0 mt-2 text-sm font-bold">{t("history")}</h3>
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
              {detail.data?.versions.map((v) => (
                <li key={v.id}>
                  v{v.version} · {v.status} · {formatDateTime(v.appliedAt ?? v.createdAt)}
                </li>
              ))}
            </ul>
          </aside>
        </div>
        <ConfirmDialog
          open={confirm}
          onOpenChange={setConfirm}
          title={t("dialog.title", { next, name: bot.name })}
          consequencesLabel={t("whatHappens")}
          consequences={[
            ...changes.map(
              (f) =>
                `${label(f.key)}: ${JSON.stringify(before[f.key] ?? "")} → ${JSON.stringify(after[f.key] ?? "")}`,
            ),
            strategy === "volume_farm" ? t("applyEffectFarm") : t("applyEffect"),
          ]}
          confirmLabel={t("dialog.apply", { next })}
          cancelLabel={t("dialog.keep", { version: active.version })}
          pending={apply.isPending}
          onConfirm={() => {
            apply.mutate(null);
          }}
        />
      </div>
    </WorkspaceShell>,
  );
}

interface RetuneInfo {
  paramSource: "ai" | "ai_edited" | "manual";
  suggestionId?: string;
  sources: Record<string, "ai" | "edited">;
}

/** "Retune with AI": chỉ ghi đè field sửa được; khác biệt hiện ở panel diff trước khi apply. */
function RetuneBox({
  strategy,
  values,
  setValues,
  onInfo,
}: {
  strategy: keyof typeof FIELDS;
  values: FormValues;
  setValues: (v: FormValues) => void;
  onInfo: (i: RetuneInfo) => void;
}) {
  const editable = useCallback(
    (k: string) => !FIELDS[strategy].some((f) => f.key === k && lockedOnEdit(f)),
    [strategy],
  );
  const ai = useAiParameters({
    strategy,
    values,
    setValues,
    context: "retune",
    auto: false,
    editable,
  });
  const { paramSource, suggestion, mode } = ai.state;
  const sourcesKey = JSON.stringify(ai.state.sources);
  useEffect(() => {
    onInfo({
      paramSource,
      ...(mode === "ai" && suggestion !== null ? { suggestionId: suggestion.id } : {}),
      sources: JSON.parse(sourcesKey) as Record<string, "ai" | "edited">,
    });
  }, [paramSource, mode, suggestion, sourcesKey, onInfo]);
  return <AiPanel ai={ai} retune />;
}
