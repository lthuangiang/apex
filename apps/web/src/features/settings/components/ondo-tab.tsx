"use client";

import {
  OndoEnvironment,
  ondoKeyConnectBodySchema,
  ondoKeyStateSchema,
  ondoKeyViewSchema,
  type OndoKeyView,
} from "@drift/shared";
import {
  Button,
  ConfirmDialog,
  ErrorState,
  Field,
  inputClassName,
  SegmentedControl,
  Skeleton,
} from "@drift/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { z } from "zod";

import { ONDO_KEY_QUERY } from "@/features/bots/ondo";
import { api, ApiError } from "@/lib/api";
import { readBackState, sendWithSameKey, uncertainOutcome } from "@/lib/financial-action";
import { formatDate } from "@/lib/format";

import { OndoBotsCard } from "./ondo-bots-card";

// Settings › Ondo Perps, chỉ role team khi `ONDO_ENABLED` bật (DEC-421, issue #678; bản phác docs/mockups/ondo-team 01,
// 02). Team dán Key ID + Secret; api nhờ signer đọc scope rồi giữ secret ở Vault. Secret chỉ sống trong state của ô
// nhập tới khi request trả về, rồi bị xoá (kể cả khi lỗi); không vào cache query, storage hay log. Trạng thái key luôn
// lấy từ `GET /team/venues/ondo/key` (quy tắc 6).
// Chưa có (phần B / API sau): IP server DeskLabs để whitelist (chưa có cấu hình nên không hiện, không bịa), thẻ phí
// (chưa có API đọc phí Ondo), "Last used" (API chưa trả). Thẻ bot Ondo: ondo-bots-card.tsx (#678 phần B).

const PATH = "/api/v1/team/venues/ondo/key";
export { ONDO_KEY_QUERY };
const ENVIRONMENTS = [OndoEnvironment.mainnet, OndoEnvironment.sandbox] as const;
type Env = (typeof ENVIRONMENTS)[number];

const b = (chunks: ReactNode) => <strong className="font-extrabold">{chunks}</strong>;
/** Câu đầu đậm thành dòng riêng (alert đỏ / cam của bản phác). */
const lead = (chunks: ReactNode) => <strong className="block font-extrabold">{chunks}</strong>;

export function OndoTab() {
  const t = useTranslations("settings.ondo");
  const tc = useTranslations("common.errors");
  const query = useQuery({
    queryKey: ONDO_KEY_QUERY,
    queryFn: () => api("GET", PATH, ondoKeyStateSchema),
  });
  const [adding, setAdding] = useState(false);

  const banner = (
    <p className="m-0 rounded-tile bg-accent-tint px-4 py-3.5 text-[13px] leading-normal font-semibold text-accent-ink">
      {t.rich("teamTest", { b })}
    </p>
  );

  if (query.isPending) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        {banner}
        <Skeleton className="h-72 rounded-card" />
      </div>
    );
  }
  if (query.isError) {
    return (
      <ErrorState
        title={tc("generic")}
        retryLabel={tc("retry")}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const keys = query.data.keys;
  const free = ENVIRONMENTS.filter((env) => !keys.some((k) => k.environment === env));
  const showForm = keys.length === 0 || (adding && free.length > 0);

  return (
    <div className="flex flex-col gap-4">
      {banner}
      {keys.map((key) => (
        <ConnectedCard key={key.environment} view={key} />
      ))}
      {/* Bản phác 02: thẻ bot Ondo dưới thẻ key (thẻ phí chưa có API đọc phí nên chưa hiện). */}
      {keys.length > 0 ? <OndoBotsCard /> : null}
      {showForm ? (
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <AddKeyCard environments={free} />
          <HowCard />
        </div>
      ) : free[0] !== undefined ? (
        <Button
          variant="secondary"
          className="self-start"
          onClick={() => {
            setAdding(true);
          }}
        >
          {t("addOther", { environment: t(`env.${free[0]}`) })}
        </Button>
      ) : null}
    </div>
  );
}

type SaveError =
  | "transferScope"
  | "missingTrade"
  | "notListed"
  | "exists"
  | "rejected"
  | "unavailable"
  | "format"
  | "network"
  | "rateLimited"
  | "generic";

/** Chọn câu chữ theo `code` (+ `details.reason`), không hiện message thô của server (C6). */
function saveError(error: unknown): SaveError {
  if (!(error instanceof ApiError)) return "generic";
  const reason = error.details.reason;
  if (error.code === "ONDO_KEY_SCOPE_INVALID")
    return reason === "account_disabled"
      ? "rejected"
      : reason === "transfer_scope"
        ? "transferScope"
        : reason === "missing_trade"
          ? "missingTrade"
          : "notListed";
  if (error.code === "STATE_CONFLICT" && reason === "key_exists") return "exists";
  if (error.code === "ONDO_REJECTED") return "rejected";
  if (error.code === "VALIDATION_FAILED") return "format";
  if (error.code === "RATE_LIMITED") return "rateLimited";
  if (error.code === "NETWORK") return "network";
  if (error.code === "ONDO_UNAVAILABLE" || error.code === "ONDO_TIMEOUT" || error.status >= 500)
    return "unavailable";
  return "generic";
}

function AddKeyCard({ environments }: { environments: readonly Env[] }) {
  const t = useTranslations("settings.ondo");
  const tc = useTranslations("common.errors");
  const queryClient = useQueryClient();
  const [environment, setEnvironment] = useState<Env>(environments[0] ?? OndoEnvironment.mainnet);
  const [keyId, setKeyId] = useState("");
  const [secret, setSecret] = useState("");
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ kind: SaveError; environment: Env } | null>(null);
  const inFlight = useRef(false);

  async function save(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const parsed = ondoKeyConnectBodySchema.safeParse({
      environment,
      keyId: keyId.trim(),
      secret: secret.trim(),
    });
    if (!parsed.success) {
      setError({ kind: "format", environment });
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await sendWithSameKey((idempotencyKey) =>
        api("POST", PATH, ondoKeyViewSchema, { body: parsed.data, idempotencyKey }),
      );
      setKeyId("");
      // Giữ trạng thái chờ tới khi đọc lại được danh sách key từ backend (quy tắc 6).
      await queryClient.refetchQueries({ queryKey: ONDO_KEY_QUERY });
    } catch (e) {
      setError({ kind: saveError(e), environment });
      // Không rõ kết quả (#318): đọc lại key trước khi mở lại nút.
      if (uncertainOutcome(e) !== null) await readBackState(queryClient, [ONDO_KEY_QUERY]);
    } finally {
      // Secret không sống quá một request, kể cả khi bị từ chối.
      setSecret("");
      setReveal(false);
      inFlight.current = false;
      setBusy(false);
    }
  }

  const alert =
    error === null
      ? null
      : error.kind === "network"
        ? tc("network")
        : error.kind === "rateLimited"
          ? tc("rateLimited")
          : error.kind === "generic"
            ? tc("generic")
            : error.kind === "format"
              ? t("errors.format")
              : error.kind === "exists"
                ? t.rich("errors.exists", { b: lead, environment: t(`env.${error.environment}`) })
                : t.rich(`errors.${error.kind}`, { b: lead });

  return (
    <section
      aria-labelledby="ondo-add-h"
      className="flex flex-col gap-4 rounded-card bg-surface p-5 shadow-sm"
    >
      <div className="flex flex-col gap-1">
        <h2 id="ondo-add-h" className="m-0 text-base font-extrabold">
          {t("addTitle")}
        </h2>
        <p className="m-0 text-sm text-ink-2">{t("addSub")}</p>
      </div>
      <form className="flex flex-col gap-4" onSubmit={(e) => void save(e)} autoComplete="off">
        <div className="flex flex-col gap-1.5">
          <span aria-hidden="true" className="text-sm font-semibold text-ink">
            {t("environment")}
          </span>
          <SegmentedControl
            label={t("environment")}
            className="self-start"
            options={ENVIRONMENTS.map((env) => ({
              value: env,
              label: t(`env.${env}`),
              disabled: !environments.includes(env),
            }))}
            value={environment}
            onValueChange={setEnvironment}
            disabled={busy}
          />
        </div>
        <Field label={t("keyId")}>
          {(props) => (
            <input
              {...props}
              name="ondo-key-id"
              className={inputClassName}
              value={keyId}
              placeholder={t("keyIdPlaceholder")}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={busy}
              onChange={(e) => {
                setKeyId(e.target.value);
              }}
            />
          )}
        </Field>
        <Field label={t("secret")}>
          {(props) => (
            <div className="relative">
              <input
                {...props}
                name="ondo-secret"
                type={reveal ? "text" : "password"}
                className={`${inputClassName} pr-20`}
                value={secret}
                // "new-password" để trình duyệt không gợi ý lưu / điền mật khẩu (Chrome bỏ qua "off" với ô password).
                autoComplete="new-password"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
                disabled={busy}
                onChange={(e) => {
                  setSecret(e.target.value);
                }}
              />
              <button
                type="button"
                aria-pressed={reveal}
                aria-controls={props.id}
                disabled={busy}
                className="absolute inset-y-0 right-1 my-1 rounded-control px-3 text-[13px] font-bold text-ink-2 hover:bg-surface-2"
                onClick={() => {
                  setReveal((v) => !v);
                }}
              >
                {reveal ? t("hide") : t("show")}
              </button>
            </div>
          )}
        </Field>
        <p className="m-0 text-[13px] leading-normal text-ink-2">{t.rich("tradeOnly", { b })}</p>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" pending={busy} className="min-h-12 px-5 text-[15px] font-extrabold">
            {busy ? t("saving") : t("save")}
          </Button>
          {busy ? null : <span className="text-[13px] text-muted">{t("saveHint")}</span>}
        </div>
      </form>
      {alert === null ? null : (
        <div
          role="alert"
          className="rounded-tile bg-neg-bg px-4 py-3.5 text-[13px] leading-normal font-semibold text-neg-ink"
        >
          {alert}
        </div>
      )}
    </section>
  );
}

function HowCard() {
  const t = useTranslations("settings.ondo");
  const steps = [
    t.rich("step1", { b }),
    t.rich("step2", { b }),
    // Bước "thêm IP server DeskLabs vào whitelist" của bản phác chỉ hiện khi app có cấu hình IP đó (chưa có).
    t.rich("step3", { b }),
  ];
  return (
    <section
      aria-labelledby="ondo-how-h"
      className="flex flex-col gap-4 rounded-card bg-surface p-5 shadow-sm"
    >
      <h2 id="ondo-how-h" className="m-0 text-base font-extrabold">
        {t("howTitle")}
      </h2>
      <ol className="m-0 flex list-none flex-col gap-3 p-0">
        {steps.map((step, index) => (
          <li
            key={index}
            className="flex items-start gap-2.5 text-[13px] leading-normal font-semibold text-ink-2"
          >
            <span
              aria-hidden="true"
              className="flex size-5.5 flex-none items-center justify-center rounded-full bg-accent-tint text-xs font-extrabold text-accent-ink"
            >
              {index + 1}
            </span>
            <span>{step}</span>
          </li>
        ))}
      </ol>
      <p className="m-0 rounded-tile border border-dashed border-border-input px-3.5 py-3 text-[13px] leading-normal text-ink-2">
        {t("never")}
      </p>
    </section>
  );
}

function ConnectedCard({ view }: { view: OndoKeyView }) {
  const t = useTranslations("settings.ondo");
  const ts = useTranslations("settings.sodexAccess");
  const tm = useTranslations("common.missing");
  const environment = t(`env.${view.environment}`);
  const ips = view.whitelistedIps;
  const headingId = `ondo-acc-${view.environment}`;
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-4 rounded-card bg-surface p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex size-11 items-center justify-center rounded-control bg-ink text-sm font-extrabold text-surface"
          >
            OP
          </span>
          <div className="flex flex-col">
            <h2 id={headingId} className="m-0 text-base font-extrabold">
              {t("account")}
            </h2>
            <span className="text-[13px] text-muted tabular-nums">
              {t("accountSub", {
                environment,
                date: formatDate(Date.parse(view.connectedAt)),
              })}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view.environment === OndoEnvironment.sandbox ? (
            <span className="inline-flex h-7 items-center rounded-full bg-warn-bg px-3 text-xs font-bold text-warn">
              {environment}
            </span>
          ) : null}
          <span className="inline-flex h-7 items-center rounded-full bg-pos-bg px-3 text-xs font-bold whitespace-nowrap text-pos">
            {ts("connected")}
          </span>
        </div>
      </div>
      <dl className="m-0 grid gap-2.5 sm:grid-cols-3">
        <div className="flex flex-col gap-1 rounded-[14px] bg-surface-2 px-3.5 py-3">
          <dt className="text-xs text-muted">{ts("apiKey")}</dt>
          <dd className="m-0 font-bold tabular-nums">{t("keyValue", { last4: view.last4 })}</dd>
        </div>
        <div className="flex flex-col gap-1 rounded-[14px] bg-surface-2 px-3.5 py-3">
          <dt className="text-xs text-muted">{t("permissions")}</dt>
          <dd className="m-0 font-bold">
            {view.scopes.length === 0
              ? tm("notAvailable")
              : view.scopes.map((s) => t(`scope.${s}`)).join(", ")}
          </dd>
        </div>
        <div className="flex flex-col gap-1 rounded-[14px] bg-surface-2 px-3.5 py-3">
          <dt className="text-xs text-muted">{t("whitelist")}</dt>
          <dd
            className={`m-0 font-bold ${ips === null ? "" : ips.length > 0 ? "text-pos" : "text-warn"}`}
          >
            {ips === null
              ? tm("notAvailable")
              : ips.length > 0
                ? t("whitelistLocked")
                : t("whitelistNone")}
          </dd>
        </div>
      </dl>
      {/* `[]` = Ondo trả danh sách rỗng (không whitelist); `null` = Ondo không trả, không kết luận gì. */}
      {ips !== null && ips.length === 0 ? (
        <div
          role="alert"
          className="rounded-tile bg-warn-bg px-4 py-3.5 text-[13px] leading-normal font-semibold text-warn"
        >
          {t.rich("noWhitelist", { b })}
        </div>
      ) : null}
      {/* Cùng ba dòng quyền với SoDEX access (cùng câu chữ). */}
      <div className="grid gap-2 sm:grid-cols-3">
        <Permission title={ts("permRead")} sub={ts("permReadSub")} ok />
        <Permission title={ts("permTrade")} sub={ts("permTradeSub")} ok />
        <Permission title={ts("permWithdraw")} sub={ts("permWithdrawSub")} ok={false} />
      </div>
      <RemoveKey view={view} />
    </section>
  );
}

function Permission({ title, sub, ok }: { title: string; sub: string; ok: boolean }) {
  return (
    <div
      className={`flex flex-col gap-1 rounded-tile p-3.5 ${ok ? "bg-pos-bg/50" : "bg-surface-2"}`}
    >
      <span className={`text-sm font-bold ${ok ? "text-pos" : "text-ink-2"}`}>{title}</span>
      <span className="text-xs text-muted">{sub}</span>
    </div>
  );
}

function RemoveKey({ view }: { view: OndoKeyView }) {
  const t = useTranslations("settings.ondo");
  const tc = useTranslations("common.errors");
  const tDialog = useTranslations("common.dialog");
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const environment = t(`env.${view.environment}`);

  async function remove() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await sendWithSameKey((idempotencyKey) =>
        api("DELETE", PATH, z.null(), {
          body: { environment: view.environment },
          idempotencyKey,
        }),
      );
      setOpen(false);
      // Thẻ còn hiện "Removing the key…" tới khi backend xác nhận key đã mất (quy tắc 6).
      await queryClient.refetchQueries({ queryKey: ONDO_KEY_QUERY });
    } catch (e) {
      setOpen(false);
      if (uncertainOutcome(e) !== null) {
        setError(tc("unconfirmed"));
        await readBackState(queryClient, [ONDO_KEY_QUERY]);
      }
      setError(
        e instanceof ApiError && e.code === "NETWORK"
          ? tc("network")
          : e instanceof ApiError && e.code === "RATE_LIMITED"
            ? tc("rateLimited")
            : tc("generic"),
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 border-t border-border pt-4">
      {error === null ? null : (
        <p
          role="alert"
          className="m-0 rounded-control bg-neg-bg px-3.5 py-3 text-sm font-semibold text-neg-ink"
        >
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="m-0 min-w-0 flex-1 basis-64 text-[13px] text-ink-2">{t("removeNote")}</p>
        {busy && !open ? (
          <p
            role="status"
            className="m-0 flex items-center gap-2.5 text-sm font-semibold text-accent-ink"
          >
            <span aria-hidden="true" className="size-2.5 animate-pulse rounded-full bg-accent" />
            {t("removing")}
          </p>
        ) : (
          <button
            type="button"
            className="flex min-h-tap items-center rounded-control border-[1.5px] border-neg bg-surface px-4 text-sm font-extrabold text-neg-ink"
            onClick={() => {
              setOpen(true);
            }}
          >
            {t("remove")}
          </button>
        )}
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t("removeDialog.title", { environment })}
        consequencesLabel={tDialog("consequences")}
        consequences={[
          t("removeDialog.point1"),
          t("removeDialog.point2"),
          t("removeDialog.point3"),
          t("removeDialog.point4"),
        ]}
        confirmLabel={t("removeDialog.cta")}
        cancelLabel={t("removeDialog.cancel")}
        tone="danger"
        pending={busy}
        pendingLabel={t("removing")}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
