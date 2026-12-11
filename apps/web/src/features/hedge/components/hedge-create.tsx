"use client";

import {
  botDetailSchema,
  BotState,
  botSummarySchema,
  startChecksSchema,
  Strategy,
  UserRole,
} from "@drift/shared";
import { Button, Field, inputClassName } from "@drift/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";

import { NotConnected, useSodexMissing } from "@/components/not-connected";
import { WorkspaceShell } from "@/components/workspace-shell";
import { fieldErrorsOf, useBotErrorText } from "@/features/bots/components/bot-errors";
import { CheckList, leverageWarning } from "@/features/bots/components/start-checks";
import { useOndoMainnetKey } from "@/features/bots/ondo";
import { api, ApiError } from "@/lib/api";
import { uncertainOutcome, useFinancialMutation } from "@/lib/financial-action";
import { feeLabels } from "@/lib/format";
import { useMarketNames } from "@/lib/markets";
import { ME_KEY, useBuilderFeeRate, useFeatures, useMe, useTwoFactorNeeded } from "@/lib/queries";

import { useHedgePairs, useHedgeTwoMarkets } from "../api";
import {
  emptyHedgeValues,
  firstErrors,
  HEDGE_INPUT_KEYS,
  hedgeToConfig,
  parseHedge,
  type HedgeFormValues,
} from "../form";

import { HedgeFields, shortName, useHedgeParseText } from "./hedge-fields";
import { HedgeLegs, HedgeOneRound } from "./hedge-side";
import { twoMarketOf } from "./hedge-two";

// Tạo bot Hedge (S14, DEC-433; bản phác docs/mockups/hedge màn C và phần chung của màn B), chỉ role team. Cột trái: Mode,
// Size and slices, Exits. Cột phải: Legs, One round, Before it starts. Checks chạy trên form chưa lưu (dry run như Create
// của các chiến lược khác); Start tự lưu draft rồi mới start, trạng thái Running đến từ backend (quy tắc 1.6).

const versionAck = z.object({ version: z.number(), status: z.string() });

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => {
      setV(value);
    }, ms);
    return () => {
      clearTimeout(id);
    };
  }, [value, ms]);
  return v;
}

export function HedgeCreate({
  draft,
}: {
  /** Mở lại draft đã lưu (Strategy Lab › Continue): Save ghi version mới, Start như tạo mới. */
  draft?: { id: string; name: string; values: HedgeFormValues };
}) {
  const t = useTranslations("hedge.form");
  const tb = useTranslations("createBot");
  const tc = useTranslations("common.errors");
  const tv = useTranslations("common.venue");
  const qc = useQueryClient();
  const me = useMe();
  const names = useMarketNames();
  const sodexRate = useBuilderFeeRate(Strategy.hedge);
  const features = useFeatures();
  const [values, setValues] = useState<HedgeFormValues>(() =>
    // Draft Ondo lưu trước #734 có thể là Follow funding: Ondo chưa có funding nên mở lại với Random.
    draft?.values.venue === "ondo" && draft.values.sides === "funding"
      ? { ...draft.values, sides: "random" }
      : (draft?.values ?? emptyHedgeValues()),
  );
  // Ondo Perps (#734, DEC-438): chỉ khi team bật `ondoTeam` (ONDO_ENABLED); draft Ondo đã lưu thì luôn hiện. Bot Ondo dùng key
  // Ondo của team, không builder fee (DEC-421 mục 5).
  // Two exchanges (H6e #730, DEC-439): bot `multi` (SoDEX × Ondo), cũng cần `ondoTeam` và key Ondo đã ghim vào account SoDEX.
  const two = values.mode === "two_exchanges";
  const ondo = !two && values.venue === "ondo";
  const ondoAvailable = features.data?.ondoTeam === true || ondo || two;
  const ondoKey = useOndoMainnetKey(ondo || two);
  const builderRate = ondo ? 0 : sodexRate;
  const engine = ondo ? tv("ondo") : t("engine");
  const twoMarkets = useHedgeTwoMarkets(two);
  const twoPicked = two ? twoMarketOf(twoMarkets.data, values.marketA) : null;
  const [botId, setBotId] = useState<string | null>(draft?.id ?? null);
  const [dirty, setDirty] = useState(draft === undefined);
  const [touched, setTouched] = useState(false);
  const [ack, setAck] = useState(false);
  const [levAck, setLevAck] = useState(false);
  const [code, setCode] = useState("");
  const [started, setStarted] = useState(false);
  const [savedNow, setSavedNow] = useState(false);
  const saveKey = useRef(crypto.randomUUID());
  const pairs = useHedgePairs(values.venue, !two);
  const parseText = useHedgeParseText();
  const markets = two
    ? twoPicked === null
      ? undefined
      : [twoPicked.sodex, twoPicked.ondo]
    : pairs.data?.markets;

  const update = (patch: Partial<HedgeFormValues>) => {
    setValues((v) => ({ ...v, ...patch }));
    setTouched(true);
    setDirty(true);
    setAck(false);
    setLevAck(false);
  };

  const parsed = parseHedge(values, parseText, markets);
  const config = hedgeToConfig(values);
  const defaultName = t("defaultName", {
    pair: two
      ? values.marketA === ""
        ? t("dash")
        : names.market(values.marketA)
      : values.marketA === "" || values.marketB === ""
        ? t("dash")
        : `${shortName(names.market(values.marketA))} / ${shortName(names.market(values.marketB))}`,
  });

  // "Before it starts" trên form chưa lưu: `POST /api/v1/bots/checks`, debounce 500 ms, chỉ khi form hợp lệ.
  const key = useDebounced(parsed.ok ? JSON.stringify(config) : null, 500);
  const checks = useQuery({
    queryKey: ["checks-dry", Strategy.hedge, key],
    queryFn: () =>
      api("POST", "/api/v1/bots/checks", startChecksSchema, {
        body: {
          strategy: Strategy.hedge,
          config: JSON.parse(key ?? "{}") as Record<string, unknown>,
          ...(ondo ? { venue: "ondo" } : {}),
        },
      }),
    enabled: key !== null,
    refetchInterval: 10_000,
    placeholderData: (prev) => prev,
  });

  const save = useMutation({
    mutationFn: async () => {
      const opts = { idempotencyKey: saveKey.current };
      if (botId === null) {
        const bot = await api("POST", "/api/v1/bots", botSummarySchema, {
          ...opts,
          body: {
            strategy: Strategy.hedge,
            name: defaultName,
            paramSource: "manual",
            config,
            ...(ondo ? { venue: "ondo" } : {}),
          },
        });
        return bot.id;
      }
      await api("POST", `/api/v1/bots/${botId}/versions`, versionAck, {
        ...opts,
        body: { paramSource: "manual", config },
      });
      return botId;
    },
    onSuccess: (id) => {
      saveKey.current = crypto.randomUUID();
      setBotId(id);
      setDirty(false);
      setSavedNow(true);
    },
    onError: () => {
      saveKey.current = crypto.randomUUID();
    },
  });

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
    // Không rõ kết quả: đọc lại bot; đã rời draft nghĩa là Start đã được nhận.
    onError: async (e, id) => {
      if (uncertainOutcome(e) === null) return;
      const read = await api("GET", `/api/v1/bots/${id}`, botDetailSchema).catch(() => null);
      if (read !== null && read.bot.state !== BotState.draft && read.bot.state !== BotState.stopped)
        setStarted(true);
    },
  });

  const twoFactorNeeded =
    useTwoFactorNeeded() ||
    (start.error instanceof ApiError && start.error.code === "TWO_FACTOR_REQUIRED");
  const [startAfterSave, setStartAfterSave] = useState(false);
  const levWarn = leverageWarning(checks.data);
  const sodexMissing = useSodexMissing();
  const errorText = useBotErrorText();
  // Two exchanges chỉ có một ô Market (#744): lỗi của marketA / marketOndo gọi tên ô đó là "Market".
  const label = (k: string) =>
    two && (k === "marketA" || k === "marketOndo")
      ? t("two.market")
      : t.has(`labels.${k}`)
        ? t(`labels.${k}`)
        : k;
  // Lỗi đỏ chỉ hiện sau khi người dùng sửa một ô hoặc bấm Save / Start (như Create của chiến lược khác).
  const errors = {
    ...(touched && !parsed.ok ? parsed.errors : {}),
    ...firstErrors(fieldErrorsOf(save.error, tb("errors.fieldRequired"))),
  };
  const invalid = parsed.ok ? [] : HEDGE_INPUT_KEYS.filter((k) => parsed.errors[k] !== undefined);
  // Nhãn check như trong danh sách (bản riêng của Hedge nếu có, `createBot.beforeStart.hedge.*`).
  const checkLabel = (k: string) =>
    two && tb.has(`beforeStart.hedgeTwo.${k}`)
      ? tb(`beforeStart.hedgeTwo.${k}`, { engine })
      : tb.has(`beforeStart.hedge.${k}`)
        ? tb(`beforeStart.hedge.${k}`, { engine })
        : tb(`beforeStart.${k}`, { engine });
  const missing: { label: string; target: string }[] = [
    ...invalid.map((k) => ({
      label: tb("beforeStart.missing.field", { field: label(k) }),
      target: k,
    })),
    ...(parsed.ok
      ? (checks.data?.checks ?? [])
          .filter((c) => !c.ok)
          .map((c) => ({
            label: tb("beforeStart.missing.fix", { check: checkLabel(c.key) }),
            target: `check-${c.key}`,
          }))
      : []),
    ...(parsed.ok && checks.data === undefined
      ? [
          {
            label:
              checks.error === null
                ? tb("beforeStart.missing.wait")
                : tb("beforeStart.missing.fix", { check: tb("beforeStart.checksFailedShort") }),
            target: "hedge-before",
          },
        ]
      : []),
    ...(levWarn !== null && !levAck
      ? [{ label: tb("beforeStart.missing.leverage"), target: "hedge-lev-ack" }]
      : []),
    ...(ack ? [] : [{ label: tb("beforeStart.missing.ack"), target: "hedge-ack" }]),
    ...(!twoFactorNeeded || code.length >= 6
      ? []
      : [{ label: tb("beforeStart.missing.code"), target: "hedge-2fa" }]),
  ];

  const startBot = () => {
    setTouched(true);
    void (async () => {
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

  return (
    <WorkspaceShell current="bots" isTeam={me.data?.role === UserRole.team}>
      <div className="flex flex-col gap-[18px]">
        <header className="flex min-w-0 flex-col gap-1">
          <nav aria-label={t("crumbLabel")} className="text-[12.5px] font-semibold text-ink-2">
            <Link href="/bots" className="text-ink-2 no-underline">
              {t("crumbLab")}
            </Link>
            {" › "}
            {t("crumbHedge")}
          </nav>
          <h1 className="m-0 text-[28px] font-extrabold tracking-[-0.02em]">
            {draft === undefined ? t("title") : tb("continueTitle", { name: draft.name })}
          </h1>
          <p className="m-0 text-sm font-medium text-ink-2">{t("sub")}</p>
        </header>
        {sodexMissing && !ondo ? <NotConnected message={tb("notConnected")} /> : null}
        <div className="flex flex-wrap items-start gap-[18px]">
          <div id="hedge-settings" className="flex min-w-0 flex-[1.35_1_480px] flex-col gap-[18px]">
            <HedgeFields
              values={values}
              onChange={update}
              errors={errors}
              pairs={pairs.data}
              pairsState={pairs.status}
              disabled={started}
              setupLocked={botId !== null}
              ondoAvailable={ondoAvailable}
              two={{ data: twoMarkets.data, state: twoMarkets.status }}
              ondoKey={
                ondo || two
                  ? {
                      last4: ondoKey.key?.last4 ?? null,
                      missing: ondoKey.query.isSuccess && ondoKey.key === null,
                    }
                  : undefined
              }
            />
          </div>
          <div className="flex min-w-0 flex-[1_1_340px] flex-col gap-[18px]">
            {/* Two exchanges: hai leg nằm ngay dưới ô Market (màn B), không có thẻ Legs riêng. */}
            {two ? null : <HedgeLegs values={values} markets={markets} />}
            <HedgeOneRound
              values={values}
              markets={markets}
              builderRate={builderRate}
              venue={values.venue}
              two={twoPicked}
            />
            <section
              aria-labelledby="hedge-before"
              className="flex flex-col gap-2.5 rounded-card border border-border bg-surface p-[18px] lg:px-[22px] lg:py-5"
            >
              <h2 id="hedge-before" className="m-0 text-[17px] font-extrabold">
                {tb("beforeStart.title")}
              </h2>
              {started ? (
                <div
                  role="status"
                  className="flex flex-col gap-2.5 rounded-[16px] border border-warn-bar bg-warn-bg p-4 text-warn"
                >
                  <strong className="text-base">{tb("beforeStart.requested")}</strong>
                  <p className="m-0 text-sm">{tb("beforeStart.requestedBody")}</p>
                  <Link
                    href={`/agent/${botId ?? ""}`}
                    className="flex min-h-tap items-center self-start rounded-control bg-surface px-4 text-sm font-bold no-underline"
                  >
                    {tb("beforeStart.watch")}
                  </Link>
                </div>
              ) : (
                <>
                  {!parsed.ok || checks.data === undefined ? (
                    <p className="m-0 rounded-control bg-surface-2 px-3.5 py-3 text-sm text-ink-2">
                      {!parsed.ok
                        ? invalid.length > 0
                          ? tb("beforeStart.checksMissing", {
                              fields: invalid.map(label).join(", "),
                            })
                          : tb("beforeStart.checksIncomplete")
                        : checks.error !== null
                          ? errorText(checks.error)
                          : tb("beforeStart.checksLoading")}
                    </p>
                  ) : (
                    <CheckList
                      checks={checks.data}
                      engine={engine}
                      venue={ondo ? "ondo" : "sodex"}
                      variant={two ? "hedgeTwo" : "hedge"}
                    />
                  )}
                  <p className="m-0 rounded-[14px] bg-surface-2 px-3.5 py-3 text-[13px] leading-normal text-ink-2 tabular-nums">
                    {/* Ondo (DEC-421 mục 5): không builder fee. */}
                    {ondo
                      ? tb("beforeStart.ondo.fee")
                      : tb("beforeStart.fee", {
                          // Two exchanges: builder fee chỉ ở leg SoDEX (DEC-439 mục 5).
                          fee: two ? t("feeSodexLeg") : t("feeSides"),
                          rate: feeLabels(builderRate).pct,
                        })}
                  </p>
                  {levWarn === null ? null : (
                    <div className="flex flex-col gap-2.5 rounded-[14px] border border-warn-bar bg-warn-bg px-4 py-3.5 text-sm text-warn">
                      <p className="m-0 font-semibold">
                        {tb("beforeStart.leverageWarn", {
                          market: levWarn.market ?? "",
                          current: tb("beforeStart.leverageValue", {
                            leverage: levWarn.currentLeverage ?? "",
                            mode: levWarn.currentMode ?? "",
                          }),
                          target: tb("beforeStart.leverageValue", {
                            leverage: levWarn.leverage ?? "",
                            mode: levWarn.marginMode ?? "",
                          }),
                        })}
                      </p>
                      <label className="flex cursor-pointer items-start gap-3">
                        <input
                          id="hedge-lev-ack"
                          type="checkbox"
                          className="mt-px size-5 flex-none accent-accent"
                          checked={levAck}
                          onChange={() => {
                            setLevAck(!levAck);
                          }}
                        />
                        <span>
                          {tb("beforeStart.leverageAck", { market: levWarn.market ?? "" })}
                        </span>
                      </label>
                    </div>
                  )}
                  <label className="flex cursor-pointer items-start gap-2.5 text-[12.5px] leading-normal font-medium text-ink">
                    <input
                      id="hedge-ack"
                      type="checkbox"
                      className="mt-px size-5 flex-none accent-accent"
                      checked={ack}
                      onChange={() => {
                        setAck(!ack);
                      }}
                    />
                    <span>{two ? t("ackTwo") : ondo ? t("ackOndo") : t("ack")}</span>
                  </label>
                  {twoFactorNeeded ? (
                    <div id="hedge-2fa">
                      <Field label={tb("beforeStart.twoFactor")}>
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
                  <div className="mt-1.5 flex flex-wrap gap-2.5">
                    <Button
                      variant="tonal"
                      className="min-h-[46px] flex-[1_1_140px]"
                      pending={save.isPending && !startAfterSave}
                      onClick={() => {
                        setTouched(true);
                        save.mutate();
                      }}
                    >
                      {tb("beforeStart.saveDraft")}
                    </Button>
                    <Button
                      className="min-h-[46px] flex-[2_1_200px]"
                      pending={start.isPending || (save.isPending && startAfterSave)}
                      disabled={missing.length > 0}
                      onClick={startBot}
                    >
                      {tb("beforeStart.start")}
                    </Button>
                  </div>
                  {missing.length === 0 ? null : (
                    <p className="m-0 text-sm text-ink-2">
                      <strong>{tb("beforeStart.toStart")}</strong>{" "}
                      {missing.map((m, i) => (
                        <span key={m.label}>
                          {i === 0 ? null : " · "}
                          <a href={`#${m.target}`} className="font-semibold text-accent-ink">
                            {m.label}
                          </a>
                        </span>
                      ))}
                    </p>
                  )}
                  {savedNow && !dirty && save.error === null && start.error === null ? (
                    <p role="status" className="m-0 text-sm text-pos">
                      {tb("beforeStart.draftSaved")}{" "}
                      <Link href="/bots" className="font-semibold text-accent-ink">
                        {tb("beforeStart.draftSavedLink")}
                      </Link>
                    </p>
                  ) : null}
                  {save.error === null && start.error === null ? null : (
                    <p role="alert" className="m-0 text-sm text-neg-ink">
                      {Object.keys(fieldErrorsOf(save.error ?? start.error)).length > 0
                        ? tb("errors.invalidFields", {
                            fields: Object.keys(fieldErrorsOf(save.error ?? start.error))
                              .map(label)
                              .join(", "),
                          })
                        : start.checking
                          ? tc("unconfirmed")
                          : errorText(save.error ?? start.error)}
                    </p>
                  )}
                  <p className="m-0 text-xs text-muted">{tb("notForecast")}</p>
                </>
              )}
            </section>
          </div>
        </div>
      </div>
    </WorkspaceShell>
  );
}
