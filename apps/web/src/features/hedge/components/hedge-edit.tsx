"use client";

import { botDetailSchema, BotState, Strategy, UserRole } from "@drift/shared";
import { Button, ConfirmDialog } from "@drift/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { z } from "zod";

import { PageHead } from "@/components/workspace";
import { WorkspaceShell } from "@/components/workspace-shell";
import { fieldErrorsOf, useBotErrorText } from "@/features/bots/components/bot-errors";
import { pendingNoteOf, pendingVersionOf } from "@/features/bots/pending-version";
import { api } from "@/lib/api";
import { useFinancialMutation } from "@/lib/financial-action";
import { formatDateTime } from "@/lib/format";
import { useBuilderFeeRate, useMe } from "@/lib/queries";

import { useHedgePairs, useHedgeTwoMarkets } from "../api";
import {
  firstErrors,
  HEDGE_INPUT_KEYS,
  hedgeFromConfig,
  hedgeToConfig,
  parseHedge,
  type HedgeFormValues,
} from "../form";

import { HedgeCreate } from "./hedge-create";
import { HedgeFields, useHedgeParseText } from "./hedge-fields";
import { HedgeLegs, HedgeOneRound } from "./hedge-side";
import { twoMarketOf } from "./hedge-two";

// Sửa bot Hedge (SCREENS 8.4 áp cho Hedge, #713): thay đổi lưu thành version mới; version cũ chạy tiếp tới khi engine xác
// nhận version mới (quy tắc 1.6). Chế độ, sàn và hai market khoá (api cũng chặn). Draft chưa chạy mở form tạo với config đã
// lưu để có checks và Start.

const versionAck = z.object({ version: z.number(), status: z.string() });

export function HedgeEdit({ botId }: { botId: string }) {
  const t = useTranslations("botEdit");
  const th = useTranslations("hedge.form");
  const ts = useTranslations("states");
  const tf = useTranslations("createBot");
  const tc = useTranslations("common.errors");
  const qc = useQueryClient();
  const me = useMe();
  const builderRate = useBuilderFeeRate(Strategy.hedge);
  const [waitingFor, setWaitingFor] = useState<number | null>(null);
  const [confirm, setConfirm] = useState(false);
  const detail = useQuery({
    queryKey: ["bot", botId],
    queryFn: () => api("GET", `/api/v1/bots/${botId}`, botDetailSchema),
    // Vừa Apply: hỏi mỗi giây. Version còn chờ từ server (bot pause chờ Resume, DEC-304): mỗi 5 s.
    refetchInterval: (q) =>
      waitingFor !== null
        ? 1_000
        : q.state.data !== undefined && pendingVersionOf(q.state.data.versions) !== undefined
          ? 5_000
          : false,
  });
  const errorText = useBotErrorText();
  const bot = detail.data?.bot;
  const active = detail.data?.versions.find((v) => v.status === "active");
  // Như BotEdit (DEC-304, quy tắc 1.6): version còn chờ áp lấy từ server là gốc để sửa tiếp, và "Applying v{n}…" còn sau
  // khi tải lại trang. Không có version chờ thì gốc là version active.
  const pendingV = detail.data === undefined ? undefined : pendingVersionOf(detail.data.versions);
  const basis = pendingV ?? active;
  const waiting = waitingFor ?? pendingV?.version ?? null;
  const base = basis === undefined ? null : hedgeFromConfig(basis.config);
  const [values, setValues] = useState<HedgeFormValues | null>(null);
  useEffect(() => {
    if (values === null && base !== null) setValues(base);
  }, [values, base]);
  // Two exchanges (H6e #730): market của hai sàn thay cho danh sách một sàn.
  const two = values?.mode === "two_exchanges";
  const pairs = useHedgePairs(values?.venue ?? "sodex", values !== null && !two);
  const twoMarkets = useHedgeTwoMarkets(two);
  const parseText = useHedgeParseText();
  const apply = useFinancialMutation({
    mutationFn: (_: null, idempotencyKey: string) => {
      if (values === null) throw new Error("not ready");
      return api("POST", `/api/v1/bots/${botId}/versions`, versionAck, {
        idempotencyKey,
        body: { paramSource: "manual", config: hedgeToConfig(values) },
      });
    },
    identity: () => [botId, values === null ? null : hedgeToConfig(values)],
    refetch: [["bot", botId]],
    onSuccess: async (r) => {
      setConfirm(false);
      setWaitingFor(r.version);
      await qc.invalidateQueries({ queryKey: ["bot", botId] });
    },
  });

  if (bot === undefined || active === undefined || values === null || base === null)
    return (
      <WorkspaceShell current="bots" isTeam={me.data?.role === UserRole.team}>
        {null}
      </WorkspaceShell>
    );
  if (bot.state === BotState.draft)
    return <HedgeCreate draft={{ id: bot.id, name: bot.name, values: base }} />;

  const live = waiting !== null && active.version >= waiting;
  const note = pendingNoteOf(bot.strategy, bot.state);
  const next = Math.max(...(detail.data?.versions ?? [active]).map((v) => v.version)) + 1;
  const twoPicked = two ? twoMarketOf(twoMarkets.data, values.marketA) : null;
  const markets = two
    ? twoPicked === null
      ? undefined
      : [twoPicked.sodex, twoPicked.ondo]
    : pairs.data?.markets;
  const parsed = parseHedge(values, parseText, markets);
  const before = hedgeToConfig(base);
  const after = hedgeToConfig(values);
  const label = (k: string) =>
    two && (k === "marketA" || k === "marketOndo")
      ? th("two.market")
      : th.has(`labels.${k}`)
        ? th(`labels.${k}`)
        : k;
  const dash = th("dash");
  const shown = (v: unknown) =>
    typeof v === "string" ? (v === "" ? dash : v) : typeof v === "number" ? String(v) : dash;
  const changes = [...HEDGE_INPUT_KEYS, "sides"].filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
  );
  const errors = {
    ...(parsed.ok ? {} : parsed.errors),
    ...firstErrors(fieldErrorsOf(apply.error, tf("errors.fieldRequired"))),
  };
  const changeLines = changes.map((k) => `${label(k)}: ${shown(before[k])} → ${shown(after[k])}`);

  return (
    <WorkspaceShell current="bots" isTeam={me.data?.role === UserRole.team}>
      <div className="flex flex-col gap-5">
        <Link href={`/agent/${botId}`} className="text-sm font-bold">
          {tf("back")}
        </Link>
        <PageHead
          title={t("title", { name: bot.name })}
          subtitle={t("sub", { state: ts(bot.state), version: active.version, next })}
        />
        <div className="flex flex-wrap items-start gap-[18px]">
          <div className="flex min-w-0 flex-[1.35_1_480px] flex-col gap-[18px]">
            <HedgeFields
              values={values}
              onChange={(patch) => {
                setValues({ ...values, ...patch });
              }}
              errors={errors}
              pairs={pairs.data}
              pairsState={pairs.status}
              two={{ data: twoMarkets.data, state: twoMarkets.status }}
              setupLocked
              disabled={waiting !== null && !live}
            />
          </div>
          <div className="flex min-w-0 flex-[1_1_340px] flex-col gap-[18px]">
            {two ? null : <HedgeLegs values={values} markets={markets} />}
            <HedgeOneRound
              values={values}
              markets={markets}
              builderRate={builderRate}
              venue={values.venue}
              two={twoPicked}
            />
            <aside
              aria-labelledby="hedge-diff"
              className="flex flex-col gap-3 rounded-card border border-border bg-surface p-[18px] lg:px-[22px] lg:py-5"
            >
              <h2 id="hedge-diff" className="m-0 text-[17px] font-extrabold">
                {t("changes", { version: active.version, next })}
              </h2>
              {changes.length === 0 ? (
                <p className="m-0 text-sm text-ink-2">{t("noChanges")}</p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {changes.map((k) => (
                    <li key={k} className="text-sm">
                      {label(k)}: <s>{shown(before[k])}</s> → <strong>{shown(after[k])}</strong>
                    </li>
                  ))}
                </ul>
              )}
              <h3 className="m-0 text-sm font-bold">{t("whatHappens")}</h3>
              <p className="m-0 text-sm text-ink-2">{t("applyEffect")}</p>
              <div role="status" aria-live="polite">
                {waiting === null ? null : live ? (
                  <strong>{t("live", { next: waiting })}</strong>
                ) : (
                  <span>{t("applying", { next: waiting })}</span>
                )}
              </div>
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
                  disabled={changes.length === 0 || !parsed.ok || (waiting !== null && !live)}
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
        </div>
        <ConfirmDialog
          open={confirm}
          onOpenChange={setConfirm}
          title={t("dialog.title", { next, name: bot.name })}
          consequencesLabel={t("whatHappens")}
          consequences={[...changeLines, t("applyEffect")]}
          confirmLabel={t("dialog.apply", { next })}
          cancelLabel={t("dialog.keep", { version: active.version })}
          pending={apply.isPending}
          onConfirm={() => {
            apply.mutate(null);
          }}
        />
      </div>
    </WorkspaceShell>
  );
}
