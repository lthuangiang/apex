"use client";

import {
  applyCommand,
  BotCommand,
  botDetailSchema,
  botSummarySchema,
  BotState,
  type BotSummary,
  Strategy,
} from "@drift/shared";
import { Button, ConfirmDialog } from "@drift/ui";
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { api, ApiError } from "@/lib/api";
import { useFinancialMutation } from "@/lib/financial-action";
import { ME_KEY, useTwoFactorNeeded } from "@/lib/queries";

import { useBotErrorText } from "./bot-errors";

/** Cùng key với danh sách bot của Strategy Lab (`BOTS_KEY` ở bots-page; không import để tránh vòng import với My Wealth). */
const BOTS_KEY = ["bots"] as const;

// Nút Edit / Pause / Resume / Stop / Start again của một bot Stock Index ngoài Trading Agent (My Wealth, trang chi tiết
// index; #639, DEC-417). Cùng luồng với Trading Agent: cùng endpoint `POST /bots/:id/actions/<action>`, cùng
// Idempotency-Key và đọc lại khi kết quả không rõ (`useFinancialMutation`), cùng hộp xác nhận và câu chữ `agent.*`
// (Start hỏi 2FA khi cần, DEC-115; Stop chọn giữ cổ phiếu hoặc Sell and stop, DEC-409). Trạng thái hiện trên nút lấy từ
// backend (`state` người gọi truyền vào, đọc lại sau mỗi thao tác), không đổi lạc quan (quy tắc 6).

export type BotControl = "edit" | "pause" | "resume" | "stop" | "start";
type Action = "start" | "pause" | "resume" | "stop";

const COMMAND: Record<Action, (typeof BotCommand)[keyof typeof BotCommand]> = {
  start: BotCommand.start,
  pause: BotCommand.pause,
  resume: BotCommand.resume,
  stop: BotCommand.stop,
};
/** Edit được ở running / paused / stopped (DEC-131), như Strategy Lab. */
const EDITABLE: readonly BotState[] = [BotState.running, BotState.paused, BotState.stopped];

export function BotControls({
  bot,
  controls,
  refetch,
  labels,
}: {
  /** `strategy` chọn câu của hộp Start cho bot đã dừng (Rebalancing chạy tiếp từ cổ phiếu đang giữ, DEC-412 / #647). */
  bot: Pick<BotSummary, "id" | "name" | "state" | "strategy">;
  /** Nút nào được phép hiện (mỗi nút chỉ hiện khi trạng thái hiện tại cho phép). */
  controls: readonly BotControl[];
  /** Query cần đọc lại sau thao tác (ví dụ My Wealth), ngoài bot và danh sách bot. */
  refetch: readonly QueryKey[];
  /** Nhãn nút theo bản phác của màn gọi. */
  labels: Partial<Record<BotControl, string>>;
}) {
  const t = useTranslations("agent");
  const tc = useTranslations("common.errors");
  const qc = useQueryClient();
  const errorText = useBotErrorText();
  const twoFactorNeeded = useTwoFactorNeeded();
  const [dialog, setDialog] = useState<"start" | "stop" | null>(null);
  const [closeChoice, setCloseChoice] = useState<"close" | "keep" | null>(null);
  const [code, setCode] = useState("");
  // Số lệnh đang mở cho nút của hộp Stop: chỉ đọc khi hộp Stop mở (cùng key với Trading Agent).
  const detail = useQuery({
    queryKey: ["bot", bot.id],
    queryFn: () => api("GET", `/api/v1/bots/${bot.id}`, botDetailSchema),
    enabled: dialog === "stop",
  });
  const keys: QueryKey[] = [["bot", bot.id], BOTS_KEY, ...refetch];
  const bodyOf = (action: Action) =>
    action === "start"
      ? { acknowledged: true, ...(code === "" ? {} : { twoFactorCode: code }) }
      : action === "stop"
        ? { closePosition: closeChoice === "close" }
        : {};
  const act = useFinancialMutation({
    mutationFn: (action: Action, idempotencyKey: string) =>
      api("POST", `/api/v1/bots/${bot.id}/actions/${action}`, botSummarySchema, {
        idempotencyKey,
        body: bodyOf(action),
      }),
    identity: (action) => [bot.id, action, bodyOf(action)],
    refetch: keys,
    onSuccess: async (_d, action) => {
      setDialog(null);
      setCode("");
      setCloseChoice(null);
      if (action === "start") void qc.invalidateQueries({ queryKey: ME_KEY });
      await Promise.all(keys.map((queryKey) => qc.invalidateQueries({ queryKey })));
    },
  });
  const actError = (e: Error) => (act.checking ? tc("unconfirmed") : errorText(e));
  const can = (a: Action) => applyCommand(bot.state, COMMAND[a]) !== null;
  const has = (c: BotControl) => controls.includes(c);
  const btn = "w-full sm:w-auto";

  return (
    <div className="flex flex-col items-stretch gap-2 sm:items-end">
      <div className="flex flex-wrap gap-2">
        {has("edit") && EDITABLE.includes(bot.state) ? (
          <Link
            href={`/bots/${bot.id}/edit`}
            className="flex min-h-tap items-center justify-center rounded-control border border-border-input bg-surface px-4 text-sm font-bold text-ink no-underline"
          >
            {labels.edit}
          </Link>
        ) : null}
        {has("pause") && can("pause") ? (
          <Button
            variant="secondary"
            className={btn}
            pending={act.isPending && act.variables === "pause"}
            disabled={act.isPending}
            onClick={() => {
              act.mutate("pause");
            }}
          >
            {labels.pause}
          </Button>
        ) : null}
        {has("resume") && can("resume") ? (
          <Button
            variant="secondary"
            className={btn}
            pending={act.isPending && act.variables === "resume"}
            disabled={act.isPending}
            onClick={() => {
              act.mutate("resume");
            }}
          >
            {labels.resume}
          </Button>
        ) : null}
        {has("start") && can("start") ? (
          <Button
            variant="secondary"
            className={btn}
            disabled={act.isPending}
            onClick={() => {
              setDialog("start");
            }}
          >
            {labels.start}
          </Button>
        ) : null}
        {has("stop") && can("stop") ? (
          <Button
            variant="secondary"
            className={btn}
            disabled={act.isPending}
            onClick={() => {
              setCloseChoice(null);
              setDialog("stop");
            }}
          >
            {labels.stop}
          </Button>
        ) : null}
      </div>
      {act.error === null || dialog !== null ? null : (
        <p role="alert" className="m-0 text-sm text-neg-ink">
          {actError(act.error)}
        </p>
      )}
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
            ? [t("stopDialog.stockIndexChoice"), t("stopDialog.noNew"), t("env")]
            : [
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
        confirmDisabled={dialog === "stop" && (closeChoice === null || detail.data === undefined)}
        confirmLabel={
          dialog === "stop"
            ? closeChoice === "close"
              ? t("stopDialog.sellCta")
              : t("stopDialog.cta", { count: detail.data?.openOrders ?? 0 })
            : t("startDialog.cta")
        }
        cancelLabel={dialog === "stop" ? t("stopDialog.cancel") : t("startDialog.cancel")}
        tone={dialog === "stop" ? "danger" : "primary"}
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
        {dialog === "stop" ? (
          <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
            <legend className="mb-1 text-sm font-semibold text-ink">
              {t("stopDialog.stocksLegend")}
            </legend>
            {(["keep", "close"] as const).map((v) => (
              <div
                key={v}
                className={`flex items-start gap-2.5 rounded-[14px] border px-3.5 py-3 text-sm ${closeChoice === v ? "border-accent bg-accent-tint" : "border-border"}`}
              >
                <input
                  id={`stop-${bot.id}-${v}`}
                  type="radio"
                  name={`stop-${bot.id}`}
                  value={v}
                  checked={closeChoice === v}
                  disabled={act.isPending}
                  onChange={() => {
                    setCloseChoice(v);
                  }}
                  aria-describedby={`stop-${bot.id}-${v}-body`}
                  className="mt-0.5"
                />
                <span className="flex flex-col gap-0.5">
                  <label htmlFor={`stop-${bot.id}-${v}`} className="cursor-pointer font-bold">
                    {t(v === "close" ? "stopDialog.sellTitle" : "stopDialog.stockKeepTitle")}
                  </label>
                  <span id={`stop-${bot.id}-${v}-body`} className="text-xs text-ink-2">
                    {t(v === "close" ? "stopDialog.sellBody" : "stopDialog.stockIndex")}
                  </span>
                </span>
              </div>
            ))}
          </fieldset>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
