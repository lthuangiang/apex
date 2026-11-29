"use client";

import { Button, inputClassName } from "@drift/ui";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { formatMoney } from "@/lib/format";

import { canAdd, type SpotStock } from "../plan";
import type { useIndexDraft } from "../use-index-draft";
import { MAX_STOCKS, totalOf, weightProblem, type WeightMode } from "../weights";

import { colorOf } from "./colors";

// Bước 1 (bản phác màn 02): tên index, danh sách mã với tỉ trọng (Auto / Equal / My own), panel "Add stocks". Mã HALT
// hoặc sổ trống vẫn hiện nhưng không thêm được ("Can't add"). Bỏ mã thì có Undo.

const MODES: readonly WeightMode[] = ["auto", "equal", "own"];
const usd = (v: string | null) => {
  const m = formatMoney(v);
  return m === null ? null : `$${m}`;
};

export function StocksStep({
  stocks,
  perpsOnly,
  index,
  name,
  onName,
  namePlaceholder,
  onNext,
}: {
  stocks: SpotStock[];
  perpsOnly: number | null;
  index: ReturnType<typeof useIndexDraft>;
  name: string;
  onName: (v: string) => void;
  namePlaceholder: string;
  onNext: () => void;
}) {
  const t = useTranslations("stockIndex.new.stocks");
  const { draft } = index;
  const problem = weightProblem(draft.rows);
  const total = totalOf(draft.rows);
  const bySymbol = new Map(stocks.map((s) => [s.symbol, s]));
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <section
          aria-labelledby="in-index"
          className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-surface p-5"
        >
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-bold">{t("nameLabel")}</span>
            <input
              className={inputClassName}
              value={name}
              maxLength={80}
              placeholder={namePlaceholder}
              onChange={(e) => {
                onName(e.target.value);
              }}
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="in-index" className="m-0 text-lg font-extrabold">
              {t("inIndex", { n: draft.rows.length })}
            </h2>
            <div
              role="radiogroup"
              aria-label={t("weights")}
              className="flex flex-wrap items-center gap-1 rounded-control bg-surface-2 p-1"
            >
              <span aria-hidden="true" className="px-2 text-sm font-semibold text-ink-2">
                {t("weights")}
              </span>
              {MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={draft.mode === m}
                  onClick={() => {
                    index.setMode(m);
                  }}
                  className={`min-h-10 rounded-[10px] px-3.5 text-sm font-bold ${
                    draft.mode === m ? "bg-accent text-white" : "text-ink"
                  }`}
                >
                  {t(`modes.${m}`)}
                </button>
              ))}
            </div>
          </div>
          {draft.rows.length === 0 ? (
            <p className="m-0 rounded-control bg-surface-2 p-4 text-sm text-ink-2">{t("empty")}</p>
          ) : (
            <>
              <div
                aria-hidden="true"
                className="flex h-2.5 overflow-hidden rounded-full bg-surface-2"
              >
                {draft.rows.map((r, i) => {
                  const w = Number(r.weight);
                  return (
                    <i
                      key={r.symbol}
                      className={`block h-full ${colorOf(i)}`}
                      style={{ width: `${String(Number.isFinite(w) ? Math.max(0, w) : 0)}%` }}
                    />
                  );
                })}
              </div>
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                {draft.rows.map((r, i) => {
                  const s = bySymbol.get(r.symbol);
                  const ticker = s?.ticker ?? r.symbol;
                  const w = Number(r.weight);
                  return (
                    <li
                      key={r.symbol}
                      className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-2 py-3 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_auto_minmax(0,0.8fr)_auto]"
                    >
                      <div className="order-1 flex min-w-0 items-center gap-2.5">
                        <span
                          aria-hidden="true"
                          className={`size-2.5 flex-none rounded-full ${colorOf(i)}`}
                        />
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate font-extrabold">
                            {ticker}{" "}
                            {s?.name == null ? null : (
                              <span className="text-xs font-semibold text-ink-2">{s.name}</span>
                            )}
                          </span>
                          <span className="text-xs text-ink-2 tabular-nums">
                            {usd(s?.lastPrice ?? null) ?? t("noPrice")}
                          </span>
                        </div>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        aria-label={t("weightSlider", { ticker })}
                        value={Number.isFinite(w) ? Math.min(100, Math.max(0, w)) : 0}
                        onChange={(e) => {
                          index.setWeight(r.symbol, e.target.value);
                        }}
                        className="order-4 col-span-2 accent-accent sm:order-2 sm:col-span-1"
                      />
                      <label className="relative order-2 flex items-center sm:order-3">
                        <span className="sr-only">{t("weightInput", { ticker })}</span>
                        <input
                          className={`${inputClassName} w-[84px] pr-7 text-right font-extrabold tabular-nums`}
                          inputMode="decimal"
                          value={r.weight}
                          onChange={(e) => {
                            index.setWeight(r.symbol, e.target.value.trim());
                          }}
                        />
                        <span aria-hidden="true" className="absolute right-3 text-xs text-ink-2">
                          %
                        </span>
                      </label>
                      <span className="order-5 text-xs text-ink-2 sm:order-4">
                        {draft.mode === "own" ? null : r.locked ? (
                          <button
                            type="button"
                            onClick={() => {
                              index.unlock(r.symbol);
                            }}
                            aria-label={t("unlock", { ticker })}
                            className="inline-flex min-h-tap items-center gap-1 text-xs text-ink-2"
                          >
                            {t("youSet")} <span aria-hidden="true">✕</span>
                          </button>
                        ) : (
                          t(`rowModes.${draft.mode}`)
                        )}
                      </span>
                      <button
                        type="button"
                        aria-label={t("remove", { ticker })}
                        onClick={() => {
                          index.remove(r.symbol);
                        }}
                        className="order-3 inline-flex size-11 items-center justify-center rounded-control border border-border text-neg sm:order-5"
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {draft.undo === null ? null : (
            <p
              role="status"
              className="m-0 flex flex-wrap items-center justify-between gap-2 rounded-control bg-surface-2 px-4 py-2.5 text-sm"
            >
              {t("removed", { ticker: draft.undo.ticker })}
              <button
                type="button"
                onClick={index.undo}
                className="min-h-tap px-2 font-bold text-accent-ink"
              >
                {t("undo")}
              </button>
            </p>
          )}
          <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
            <span className="font-extrabold">{t("total")}</span>
            <span
              className={`rounded-full px-2.5 py-1 text-xs font-extrabold tabular-nums ${
                total.eq(100) ? "bg-pos-bg text-pos" : "bg-neg-soft text-neg-text"
              }`}
            >
              {t("totalPct", { pct: total.toString() })}
            </span>
          </div>
          {draft.rows.length > 0 && problem !== null ? (
            <p role="alert" className="m-0 text-sm text-neg-text">
              {t(`problems.${problem}`)}
            </p>
          ) : null}
          {draft.autoFellBack ? (
            <p role="status" className="m-0 text-sm text-warn">
              {t("autoFellBack")}
            </p>
          ) : null}
          <p className="m-0 rounded-control border border-dashed border-border-input p-4 text-sm text-ink-2">
            <strong className="text-ink">{t("howAutoTitle")}</strong> {t("howAutoBody")}
          </p>
        </section>
        <AddPanel stocks={stocks} perpsOnly={perpsOnly} index={index} />
      </div>
      <div className="flex flex-wrap justify-end gap-3">
        <Link
          href="/stock-index"
          className="inline-flex min-h-tap items-center justify-center rounded-control border border-border-input bg-surface px-4 text-sm font-bold text-ink no-underline"
        >
          {t("cancel")}
        </Link>
        <Button disabled={problem !== null} onClick={onNext}>
          {t("next")}
        </Button>
      </div>
    </div>
  );
}

function AddPanel({
  stocks,
  perpsOnly,
  index,
}: {
  stocks: SpotStock[];
  perpsOnly: number | null;
  index: ReturnType<typeof useIndexDraft>;
}) {
  const t = useTranslations("stockIndex.new.add");
  const tb = useTranslations("usMarket.book");
  const td = useTranslations("usMarket.depth");
  const [q, setQ] = useState("");
  const inIndex = new Set(index.draft.rows.map((r) => r.symbol));
  const full = index.draft.rows.length >= MAX_STOCKS;
  const query = q.trim().toLowerCase();
  const shown = stocks.filter(
    (s) =>
      query === "" ||
      s.ticker.toLowerCase().includes(query) ||
      (s.name ?? "").toLowerCase().includes(query),
  );
  return (
    <section
      aria-labelledby="add-stocks"
      className="flex min-w-0 flex-col gap-3 self-start rounded-card border-2 border-accent bg-surface p-5"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="add-stocks" className="m-0 text-lg font-extrabold">
          {t("title")}
        </h2>
        <span className="text-[13px] text-ink-2">
          {t("count", { n: inIndex.size, total: stocks.length })}
        </span>
      </div>
      <input
        type="search"
        className={inputClassName}
        aria-label={t("searchLabel")}
        placeholder={t("search")}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
        }}
      />
      <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
        {shown.map((s) => {
          const added = inIndex.has(s.symbol);
          const addable = canAdd(s);
          return (
            <li key={s.symbol} className="flex items-center justify-between gap-3 py-2.5">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="font-extrabold">
                  {s.ticker}{" "}
                  {s.name === null ? null : (
                    <span className="text-xs font-semibold text-ink-2">{s.name}</span>
                  )}
                </span>
                <span className="flex flex-wrap items-center gap-1.5 text-xs text-ink-2 tabular-nums">
                  {s.depth === null || !addable
                    ? t("bookNone")
                    : t("book", {
                        bids: usd(s.depth.bidsNotional) ?? "",
                        asks: usd(s.depth.asksNotional) ?? "",
                      })}
                  {s.bookStatus === "halted" ? (
                    <span className="rounded-full bg-neg-soft px-2 py-0.5 font-bold text-neg-text">
                      {t("halted")}
                    </span>
                  ) : s.bookStatus === "empty" ? (
                    <span className="rounded-full bg-surface-2 px-2 py-0.5 font-bold">
                      {tb("empty")}
                    </span>
                  ) : s.bookStatus === null ? (
                    <span className="rounded-full bg-surface-2 px-2 py-0.5 font-bold">
                      {t("notRead")}
                    </span>
                  ) : s.depth !== null && s.depth.label !== "ok" ? (
                    <span className="rounded-full bg-warn-bg px-2 py-0.5 font-bold text-warn">
                      {td(s.depth.label)}
                    </span>
                  ) : null}
                </span>
              </div>
              {added ? (
                <span className="whitespace-nowrap rounded-full bg-pos-bg px-2.5 py-1 text-xs font-bold text-pos">
                  {t("added")}
                </span>
              ) : !addable ? (
                <span className="whitespace-nowrap text-xs text-ink-2">{t("cantAdd")}</span>
              ) : (
                <button
                  type="button"
                  disabled={full}
                  aria-label={t("addNamed", { ticker: s.ticker })}
                  onClick={() => {
                    index.add(s.symbol);
                  }}
                  className="inline-flex min-h-tap items-center whitespace-nowrap rounded-control border border-border-input bg-surface px-3.5 text-sm font-bold text-ink disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t("add")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {full ? <p className="m-0 text-[13px] text-ink-2">{t("full", { max: MAX_STOCKS })}</p> : null}
      <p className="m-0 text-[13px] text-ink-2">
        {perpsOnly === null || perpsOnly === 0
          ? t("onlySpot")
          : t("onlySpotPerps", { n: perpsOnly })}
      </p>
    </section>
  );
}
