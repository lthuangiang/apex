"use client";

import { botSummarySchema } from "@drift/shared";
import { Button, Field, inputClassName, Skeleton } from "@drift/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { z } from "zod";

import { CheckList, useBotErrorText } from "@/features/bots";
import { api, ApiError } from "@/lib/api";
import { useFinancialMutation } from "@/lib/financial-action";
import { feeLabels, formatMoney } from "@/lib/format";
import { useBuilderFeeRate, useTwoFactorNeeded } from "@/lib/queries";

import { amountFor, planProblems, rebalancingConfig, type Balance, type SpotStock } from "../plan";
import { useIndexChecks } from "../use-checks";
import type { IndexRow } from "../weights";

// Bước 4 · Review and start (#613; bản phác không có màn này, bố cục theo Review của Copy Trade). Kiểm key, builder fee,
// số dư vUSDC ở Spot, mức lệnh tối thiểu (server, dry run) cùng các kiểm ở client (mỗi mã ≥ min notional, sổ lệnh). Start:
// lưu bot Rebalancing (`POST /api/v1/bots`, draft) rồi `POST /bots/:id/actions/start`; trạng thái Running đến từ backend
// (quy tắc 6). Xong thì sang Trading Agent sẵn có.

const versionAck = z.object({ version: z.number(), status: z.string() });
const money = (v: string | null) => (v === null ? null : formatMoney(v));

export function ReviewStep({
  name,
  rows,
  bySymbol,
  total,
  balance,
  onBack,
}: {
  name: string;
  rows: IndexRow[];
  bySymbol: ReadonlyMap<string, SpotStock>;
  total: string;
  balance: Balance;
  onBack: () => void;
}) {
  const t = useTranslations("stockIndex.new.review");
  const tk = useTranslations("stockIndex.new.keep");
  const tb = useTranslations("createBot.beforeStart");
  const tc = useTranslations("common.errors");
  const router = useRouter();
  const qc = useQueryClient();
  const errorText = useBotErrorText();
  const rate = useBuilderFeeRate("rebalancing");
  const plan = { rows, bySymbol, total, balance };
  const config = rebalancingConfig(plan);
  const configJson = JSON.stringify(config);
  const problems = planProblems(plan);
  const checks = useIndexChecks(problems.length === 0 ? config : null);
  const [ack, setAck] = useState(false);
  const [code, setCode] = useState("");
  const twoFactorNeeded = useTwoFactorNeeded();
  // Bot đã lưu (draft) và config lúc lưu: Start lại không tạo bot thứ hai; config đổi thì ghi version mới.
  const saved = useRef<{ id: string; json: string } | null>(null);
  const saveKey = useRef(crypto.randomUUID());
  const [saveError, setSaveError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);

  const startBody = () => ({ acknowledged: true, ...(code === "" ? {} : { twoFactorCode: code }) });
  const start = useFinancialMutation({
    mutationFn: (id: string, idempotencyKey: string) =>
      api("POST", `/api/v1/bots/${id}/actions/start`, botSummarySchema, {
        idempotencyKey,
        body: startBody(),
      }),
    identity: (id) => [id, startBody()],
    refetch: (id) => [["bot", id], ["bots"]],
    onSuccess: (bot) => {
      void qc.invalidateQueries({ queryKey: ["bots"] });
      router.push(`/agent/${bot.id}`);
    },
  });

  async function save(): Promise<string> {
    const opts = { idempotencyKey: saveKey.current };
    const cur = saved.current;
    if (cur !== null && cur.json === configJson) return cur.id;
    if (cur === null) {
      const bot = await api("POST", "/api/v1/bots", botSummarySchema, {
        ...opts,
        body: { strategy: "rebalancing", name, paramSource: "manual", config },
      });
      saved.current = { id: bot.id, json: configJson };
      return bot.id;
    }
    await api("POST", `/api/v1/bots/${cur.id}/versions`, versionAck, {
      ...opts,
      body: { paramSource: "manual", config },
    });
    saved.current = { id: cur.id, json: configJson };
    return cur.id;
  }

  const startIndex = async () => {
    setSaveError(null);
    setSaving(true);
    try {
      const id = await save();
      saveKey.current = crypto.randomUUID();
      start.mutate(id);
    } catch (e) {
      saveKey.current = crypto.randomUUID();
      setSaveError(e);
    } finally {
      setSaving(false);
    }
  };

  const data = checks.query.data;
  const checksOk = data !== undefined && data.allOk && checks.settled;
  const codeOk = !twoFactorNeeded || code.length >= 6;
  const canStart = problems.length === 0 && checksOk && ack && codeOk;
  const error = saveError ?? (start.isError ? start.error : null);
  const tickers = rows.map((r) => bySymbol.get(r.symbol)?.ticker ?? r.symbol);

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
      <div className="flex min-w-0 flex-col gap-5">
        <section
          aria-labelledby="review-summary"
          className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5"
        >
          <h2 id="review-summary" className="m-0 text-lg font-extrabold">
            {name}
          </h2>
          <dl className="m-0 flex flex-col divide-y divide-border text-sm">
            <Row
              k={t("stocks")}
              v={rows.map((r, i) => `${tickers[i] ?? ""} ${r.weight}%`).join(" · ")}
            />
            <Row k={t("total")} v={t("totalValue", { amount: money(total) ?? total })} />
            <Row k={t("how")} v={t("howValue")} />
            <Row
              k={t("keep")}
              v={
                balance.mode === "threshold"
                  ? t("keepThreshold", { points: balance.thresholdPct })
                  : t("keepSchedule", { every: tk(`schedules.${balance.schedule}`) })
              }
            />
            <Row k={t("strategy")} v={t("strategyValue")} />
          </dl>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px] text-ink-2">
            {rows.map((r, i) => (
              <li key={r.symbol} className="flex justify-between gap-3 tabular-nums">
                <span>{tickers[i]}</span>
                <span>
                  {amountFor(total, r.weight) === null
                    ? "–"
                    : `$${money(amountFor(total, r.weight)) ?? ""}`}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section
          aria-labelledby="review-stop"
          className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-5"
        >
          <h2 id="review-stop" className="m-0 text-lg font-extrabold">
            {t("stopTitle")}
          </h2>
          <p className="m-0 text-sm text-ink-2">{t("stopBody")}</p>
          <p className="m-0 text-[13px] text-ink-2">{t("sellLater")}</p>
        </section>

        <section
          aria-labelledby="review-costs"
          className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-5"
        >
          <h2 id="review-costs" className="m-0 text-lg font-extrabold">
            {t("costsTitle")}
          </h2>
          <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm text-ink-2">
            <li>{t("cost1")}</li>
            <li>{t("cost2", { rate: feeLabels(rate).pct })}</li>
            <li>{t("cost3")}</li>
          </ul>
        </section>

        <section
          aria-labelledby="review-checks"
          className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5"
        >
          <h2 id="review-checks" className="m-0 text-lg font-extrabold">
            {tb("title")}
          </h2>
          {problems.length > 0 ? (
            <p role="alert" className="m-0 text-sm text-neg-text">
              {t("fixFirst")}
            </p>
          ) : data === undefined ? (
            checks.query.isError ? (
              <p role="alert" className="m-0 text-sm text-neg-text">
                {errorText(checks.query.error)}
              </p>
            ) : (
              <Skeleton className="h-24 rounded-card" />
            )
          ) : (
            <CheckList checks={data} engine="Spot" />
          )}
        </section>
      </div>

      <aside className="flex flex-col gap-4">
        <span className="inline-flex h-8 items-center self-start rounded-full bg-neg-bg px-3 text-sm font-bold text-neg">
          ● {t("mainnet")}
        </span>
        <label className="flex items-start gap-3 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={ack}
            onChange={(e) => {
              setAck(e.target.checked);
            }}
          />
          <span>{tb("ack")}</span>
        </label>
        {twoFactorNeeded ||
        (start.error instanceof ApiError && start.error.code === "TWO_FACTOR_REQUIRED") ? (
          <Field label={tb("twoFactor")}>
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
        ) : null}
        {start.checking ? (
          <p role="status" className="m-0 text-sm text-ink-2">
            {tc("unconfirmed")}
          </p>
        ) : error !== null ? (
          <p role="alert" className="m-0 text-sm text-neg-text">
            {errorText(error)}
          </p>
        ) : null}
        <Button
          variant="danger"
          className="min-h-[50px]"
          disabled={!canStart}
          pending={saving || start.isPending}
          onClick={() => {
            void startIndex();
          }}
        >
          {saving || start.isPending ? t("starting") : t("start")}
        </Button>
        <Button variant="secondary" onClick={onBack} disabled={saving || start.isPending}>
          {t("back")}
        </Button>
        <p className="m-0 text-xs text-muted">{t("never")}</p>
      </aside>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3 py-2">
      <dt className="text-ink-2">{k}</dt>
      <dd className="m-0 text-right font-bold tabular-nums">{v}</dd>
    </div>
  );
}
