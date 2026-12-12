"use client";

import {
  bpsText,
  dec,
  POOL_BANDS as SHARED_BANDS,
  POOL_MAX_LEVELS,
  POOL_MAX_ORDERS_PER_LEVEL,
  POOL_MAX_ORDERS_PER_SIDE,
  POOL_MESSAGES,
  poolBandOf,
  poolChildBps,
  poolChildPrice,
  poolInBand,
  poolPriceBps,
  poolStatusResponseSchema,
  type OndoMarket,
  type PoolBandId,
  type PoolLevelStatusRow,
  type PoolStatus,
} from "@drift/shared";
import { DataTable, Field, inputClassName } from "@drift/ui";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";

import { api } from "@/lib/api";
import { formatAmount, formatDateTime } from "@/lib/format";
import { useMe } from "@/lib/queries";

import { baseOf } from "../bot-picker";
import type { FormValues } from "../fields";
import { fmtPrice } from "../preview";

import { fetchBook, LiveQuotes, QuoteLadder, type BookMark, type LadderBook } from "./live-quotes";

// Pool Bot (`pool_maker`, DEC-446, DEC-447, P3 #759; chỉ role team, Ondo Perps). Thiết kế đã duyệt 2026-12-12
// (docs/mockups/pool-bot). Tối đa 3 bậc gần giá giữa để nhận Liquidity Pool hằng tuần của Ondo: 85% cho 0–5 bps, 10% cho
// 6–10 bps, 5% cho 11–25 bps; bid và ask tính riêng. Quy tắc bậc / lệnh con lấy từ `@drift/shared` (`pool-maker.ts`), câu
// lỗi là `POOL_MESSAGES` của shared để form và API nói cùng một câu. Không bao giờ ước tính thưởng (quy tắc 1.8): chỉ hiện
// số đo được (giá, bps, USD đang nằm, phần của sổ); thiếu dữ liệu thì "Not available", không bao giờ 0.

/** Vạch band trên sổ lệnh, bps từ giá giữa. */
export const POOL_BAND_EDGES: readonly number[] = SHARED_BANDS.map((b) => b.hi);
export type PoolBand = PoolBandId | "out";

export function poolBand(bps: string): PoolBand {
  return poolBandOf(bps)?.band ?? "out";
}

const BAND_CHIP: Record<PoolBand, string> = {
  b1: "bg-accent-tint text-accent-ink",
  b2: "bg-unknown-bg text-unknown",
  b3: "bg-surface-2 text-ink-2",
  out: "bg-warn-bg text-warn",
};

export function BandChip({ band }: { band: PoolBand }) {
  const t = useTranslations("pool.bands");
  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-extrabold whitespace-nowrap ${BAND_CHIP[band]}`}
    >
      {t(band)}
    </span>
  );
}

/** Nhãn lệnh con trên sổ: "L1·2" (bậc 1, lệnh thứ 2 tính từ gần giá giữa). */
export const poolTag = (level: number, k: number) => `L${String(level)}·${String(k)}`;

const usd = (v: string | number) => formatAmount(String(v), 0)?.text ?? String(v);

// ---- Form tạo / sửa ----

const LEVEL_FIELDS = ["Bps", "Bid", "Ask", "Orders", "Refills"] as const;

export interface PlanLevel {
  /** 1 = L1. */
  i: number;
  bps: string | null;
  bid: string | null;
  ask: string | null;
  /** Số lệnh như người dùng gõ (null = trống, coi là 1). */
  orders: number | null;
  refills: number | null;
}

const textOf = (v: FormValues[string] | undefined): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/,/g, "");
  return s === "" ? null : s;
};
const isNum = (s: string | null): s is string => s !== null && /^\d+(\.\d+)?$/.test(s);

/** Các bậc trong form (`levelCount`, `l1Bps`…). */
export function planOf(values: FormValues): PlanLevel[] {
  const n = Math.min(POOL_MAX_LEVELS, Math.max(1, Number(values.levelCount ?? "1") || 1));
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1;
    const key = (f: string) => textOf(values[`l${String(i)}${f}`]);
    const orders = key("Orders");
    const refills = key("Refills");
    return {
      i,
      bps: key("Bps"),
      bid: key("Bid"),
      ask: key("Ask"),
      orders: orders === null ? null : Number(orders),
      refills: refills === null ? null : Number(refills),
    };
  });
}

const ordersOf = (l: PlanLevel) => l.orders ?? 1;

/**
 * Lỗi của một bậc theo quy tắc shared (DEC-446): Orders 1–5; Mid ± bps trong (0, 25]; mọi lệnh con cả hai phía nằm trong
 * band của bậc sau khi làm tròn giá ra xa giá giữa theo tick (cần giá giữa và tick; thiếu thì kiểm theo bps danh nghĩa như
 * schema). Mức tối thiểu của Ondo cần bước size, chỉ API kiểm (lỗi trả về hiện ở thẻ bậc).
 */
export function poolLevelIssue(
  l: PlanLevel,
  mid: string | null,
  tick: string | null,
): { field: "Bps" | "Orders"; message: string } | null {
  const n = ordersOf(l);
  if (!Number.isInteger(n) || n < 1 || n > POOL_MAX_ORDERS_PER_LEVEL)
    return { field: "Orders", message: POOL_MESSAGES.orders };
  if (l.bps === null) return null;
  const band = isNum(l.bps) && dec(l.bps).gt(0) ? poolBandOf(l.bps) : null;
  if (band === null) return { field: "Bps", message: POOL_MESSAGES.outsidePool };
  const kids = poolChildBps(l.bps, n);
  for (const [k, b] of kids.entries()) {
    const real =
      mid === null || tick === null
        ? [b]
        : (["buy", "sell"] as const).map((s) => poolPriceBps(poolChildPrice(mid, b, s, tick), mid));
    const bad = real.find((x) => !poolInBand(x, band.band));
    if (bad !== undefined)
      return {
        field: "Orders",
        message: POOL_MESSAGES.childOutside(k + 1, bpsText(bad), band.label),
      };
  }
  return null;
}

/** Tổng lệnh mỗi phía của mọi bậc (mỗi bậc đặt cùng số lệnh ở hai phía). */
export function poolOrdersPerSide(plan: readonly PlanLevel[]): number {
  return plan.reduce((s, l) => s + ordersOf(l), 0);
}

/** Tick của market: theo danh sách market Ondo; thiếu thì suy từ số chữ số thập phân của giá trên sổ. */
function tickOf(market: OndoMarket | undefined, book: LadderBook | undefined): string | null {
  if (market?.tickSize != null && dec(market.tickSize).gt(0)) return market.tickSize;
  const prices = [...(book?.bids ?? []), ...(book?.asks ?? [])].map((l) => l.price);
  if (prices.length === 0) return null;
  const digits = Math.max(...prices.map((p) => p.split(".")[1]?.length ?? 0));
  return dec("1").div(dec("10").pow(digits)).toString();
}

function midOf(book: LadderBook | undefined): string | null {
  const bid = book?.bids[0]?.price;
  const ask = book?.asks[0]?.price;
  if (bid === undefined || ask === undefined || !dec(bid).lt(ask)) return null;
  return dec(bid).add(ask).div(2).toString();
}

/** Sổ Ondo của market (dùng chung giữa khối Levels và sổ xem trước: cùng query key với Live quotes). */
function useOndoBook(market: string) {
  return useQuery({
    queryKey: ["orderbook", "ondo", market],
    queryFn: () => fetchBook("ondo", market),
    enabled: market !== "",
    refetchInterval: 2_000,
  });
}

/** Lỗi API theo bậc (`levels.0.orders`, `levels.1.bidUsd`…) và lỗi chung `levels`. */
function serverIssues(errors: Record<string, string[]> | undefined, i: number): string[] {
  if (errors === undefined) return [];
  const pre = `levels.${String(i - 1)}`;
  return Object.entries(errors).flatMap(([k, v]) =>
    k === pre || k.startsWith(`${pre}.`) ? v : [],
  );
}

/** Khối "Levels" của form tạo / sửa Pool Bot: mỗi bậc một thẻ (Mid ± bps, Bid, Ask, Orders, Refills / hour); tối đa 3. */
export function PoolLevels({
  values,
  onChange,
  disabled = false,
  market,
  markets,
  errors,
}: {
  values: FormValues;
  onChange: (next: FormValues) => void;
  disabled?: boolean;
  /** Market đang chọn: giá giữa sổ và tick để kiểm lệnh con sau khi làm tròn. */
  market: string;
  markets: readonly OndoMarket[] | undefined;
  /** Lỗi theo field của API (lần lưu gần nhất). */
  errors?: Record<string, string[]>;
}) {
  const t = useTranslations("pool.levels");
  const book = useOndoBook(market);
  const m = markets?.find((x) => x.market === market);
  const mid = midOf(book.data) ?? m?.last ?? null;
  const tick = tickOf(m, book.data);
  const plan = planOf(values);
  const set = (key: string, v: string) => {
    onChange({ ...values, [key]: v });
  };
  const remove = (i: number) => {
    // Bỏ bậc i: dồn các bậc sau lên một bậc.
    const next: FormValues = { ...values, levelCount: String(plan.length - 1) };
    for (let j = i; j < POOL_MAX_LEVELS; j++)
      for (const f of LEVEL_FIELDS)
        next[`l${String(j)}${f}`] = values[`l${String(j + 1)}${f}`] ?? "";
    for (const f of LEVEL_FIELDS) next[`l${String(POOL_MAX_LEVELS)}${f}`] = "";
    onChange(next);
  };
  const sum = (pick: (l: PlanLevel) => string | null) =>
    plan.reduce((s, l) => {
      const v = pick(l);
      return isNum(v) ? s.add(v) : s;
    }, dec("0"));
  const perSide = poolOrdersPerSide(plan);
  const tooMany = perSide > POOL_MAX_ORDERS_PER_SIDE;
  const fmtBps = (b: string) => dec(b).toDecimalPlaces(1).toString();
  const shared = errors?.levels ?? [];
  return (
    <fieldset id="pool-levels" className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      <legend className="mb-3 w-full border-b border-border pb-2 text-[15px] font-extrabold">
        {t("title")}
      </legend>
      <p className="m-0 text-xs text-ink-2">{t("intro")}</p>
      <ol className="m-0 flex list-none flex-col gap-2.5 p-0">
        {plan.map((l) => {
          const id = `l${String(l.i)}`;
          const issue = poolLevelIssue(l, mid, tick);
          const fromApi = serverIssues(errors, l.i);
          const kids = l.bps === null || issue !== null ? [] : poolChildBps(l.bps, ordersOf(l));
          const each = (v: string | null) =>
            isNum(v) && kids.length > 0 ? usd(dec(v).div(kids.length).toFixed(0)) : "—";
          return (
            <li
              key={id}
              data-level={id}
              className="flex min-w-0 flex-col gap-2.5 rounded-control border border-border p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <strong className="text-sm font-extrabold">{t("level", { n: l.i })}</strong>
                  {l.bps === null || !isNum(l.bps) ? null : <BandChip band={poolBand(l.bps)} />}
                </span>
                {plan.length > 1 ? (
                  <button
                    type="button"
                    disabled={disabled}
                    className="min-h-8 rounded-control px-2 text-[13px] font-bold text-ink-2 hover:bg-surface-2"
                    onClick={() => {
                      remove(l.i);
                    }}
                  >
                    {t("remove")}
                    <span className="sr-only"> {t("level", { n: l.i })}</span>
                  </button>
                ) : null}
              </div>
              <div className="grid grid-cols-3 items-end gap-2">
                {LEVEL_FIELDS.map((f) => (
                  <Field
                    key={f}
                    label={t(`fields.${f}`)}
                    {...(issue?.field === f ? { error: " " } : {})}
                  >
                    {(p) => (
                      <input
                        {...p}
                        className={inputClassName}
                        inputMode={f === "Orders" || f === "Refills" ? "numeric" : "decimal"}
                        disabled={disabled}
                        placeholder={f === "Refills" ? t("noLimit") : undefined}
                        value={((v) => (typeof v === "string" ? v : ""))(values[`${id}${f}`])}
                        onChange={(e) => {
                          set(`${id}${f}`, e.target.value);
                        }}
                      />
                    )}
                  </Field>
                ))}
              </div>
              {issue === null ? (
                kids.length === 0 ? null : (
                  <p className="m-0 text-xs text-ink-2 tabular-nums">
                    {t("children", {
                      n: kids.length,
                      at: kids.map((b) => fmtBps(b.toString())).join(" · "),
                      bid: each(l.bid),
                      ask: each(l.ask),
                    })}
                  </p>
                )
              ) : (
                <p role="alert" className="m-0 text-xs font-semibold text-neg-ink">
                  {issue.message}
                </p>
              )}
              {issue === null && fromApi.length > 0 ? (
                <p role="alert" className="m-0 text-xs font-semibold text-neg-ink">
                  {fromApi.join(" ")}
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={disabled || plan.length >= POOL_MAX_LEVELS}
          className="flex min-h-tap items-center rounded-control border-[1.5px] border-dashed border-border-input px-4 text-sm font-bold disabled:cursor-not-allowed disabled:text-muted"
          onClick={() => {
            onChange({
              ...values,
              levelCount: String(plan.length + 1),
              [`l${String(plan.length + 1)}Orders`]: "1",
            });
          }}
        >
          {plan.length >= POOL_MAX_LEVELS ? t("max") : t("add")}
        </button>
        <span className="text-xs text-ink-2 tabular-nums">
          {t("total", {
            bid: usd(sum((l) => l.bid).toFixed(0)),
            ask: usd(sum((l) => l.ask).toFixed(0)),
            orders: perSide,
            max: POOL_MAX_ORDERS_PER_SIDE,
          })}
        </span>
      </div>
      {tooMany ? (
        <p role="alert" className="m-0 text-xs font-semibold text-neg-ink">
          {POOL_MESSAGES.tooMany(perSide)}
        </p>
      ) : shared.length > 0 ? (
        <p role="alert" className="m-0 text-xs font-semibold text-neg-ink">
          {shared.join(" ")}
        </p>
      ) : null}
      <div className="flex flex-col gap-1.5 rounded-[14px] bg-surface-2 px-3.5 py-3 text-xs leading-normal text-ink-2">
        <p className="m-0">{t("how")}</p>
        <p className="m-0">{t("ordersRule")}</p>
        <p className="m-0">{t("refillsRule")}</p>
      </div>
    </fieldset>
  );
}

/**
 * Sổ Ondo + các lệnh con sắp đặt (cộng vào mức cùng giá hoặc chèn mức mới), mỗi lệnh gắn YOU · L1·2. Giá = giá giữa ± bps
 * của lệnh con, làm tròn ra xa giá giữa theo tick (`poolChildPrice`, như engine). Bậc có lỗi thì không vẽ.
 */
export function withPlan(
  book: LadderBook,
  plan: readonly PlanLevel[],
  tick: string | null,
): { book: LadderBook; mine: BookMark[] } {
  const mid = midOf(book);
  if (mid === null || tick === null) return { book, mine: [] };
  const mine: BookMark[] = [];
  const bids = book.bids.map((l) => ({ ...l }));
  const asks = book.asks.map((l) => ({ ...l }));
  for (const l of plan) {
    if (l.bps === null || poolLevelIssue(l, mid, tick) !== null) continue;
    const kids = poolChildBps(l.bps, ordersOf(l));
    for (const side of ["buy", "sell"] as const) {
      const size = side === "buy" ? l.bid : l.ask;
      if (!isNum(size) || dec(size).lte(0)) continue;
      const each = dec(size).div(kids.length);
      for (const [k0, b] of kids.entries()) {
        const p = poolChildPrice(mid, b, side, tick);
        const price = p.toString();
        const rows = side === "buy" ? bids : asks;
        const at = rows.find((r) => dec(r.price).eq(p));
        const qty = each.div(p);
        if (at === undefined) rows.push({ price, size: qty.toString() });
        else at.size = dec(at.size).add(qty).toString();
        const tag = poolTag(l.i, k0 + 1);
        // Hai lệnh con cùng giá sau khi làm tròn: một dấu YOU, nhãn ghép.
        const same = mine.find((x) => x.side === side && dec(x.price).eq(p));
        if (same === undefined)
          mine.push({ id: `${tag}-${side}`, side, price, usd: each.toNumber(), tag });
        else {
          same.usd += each.toNumber();
          same.tag = `${same.tag ?? ""}+${tag}`;
        }
      }
    }
  }
  bids.sort((x, y) => dec(y.price).comparedTo(x.price));
  asks.sort((x, y) => dec(x.price).comparedTo(y.price));
  return { book: { bids, asks }, mine };
}

/** Số mức mỗi phía (lấy phía nhiều hơn) nằm trong `bps` tính từ giá giữa. */
function rowsWithin(book: LadderBook, bps: number): number {
  const mid = midOf(book);
  if (mid === null) return 0;
  const n = (rows: LadderBook["bids"]) =>
    rows.filter((r) => poolPriceBps(r.price, mid).lte(bps)).length;
  return Math.max(n(book.bids), n(book.asks));
}

/**
 * "Where your levels sit": sổ lệnh Ondo Perps trực tiếp với các lệnh con sắp đặt (YOU · L1·2…), vạch band 5 / 10 / 25
 * bps. Cùng bậc thang với Live quotes của Trading Agent.
 */
export function PoolPlanBook({
  market,
  values,
  markets,
}: {
  market: string;
  values: FormValues;
  markets: readonly OndoMarket[] | undefined;
}) {
  const t = useTranslations("pool.preview");
  const tq = useTranslations("agent.quotes");
  const book = useOndoBook(market);
  const tick = tickOf(
    markets?.find((m) => m.market === market),
    book.data,
  );
  const plan = planOf(values);
  const merged = book.data === undefined ? null : withPlan(book.data, plan, tick);
  // Đủ mức tới hết band 25 bps (cộng một mức ngoài band để thấy vạch 25 bps), để mọi lệnh của bot nằm trên bậc thang.
  const depth = merged === null ? 0 : rowsWithin(merged.book, 25) + 1;
  return (
    <section
      aria-labelledby="pool-preview-title"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="pool-preview-title" className="m-0 text-lg font-extrabold">
          {t("title")}
        </h2>
        {merged === null ? null : (
          <span className="text-xs text-muted tabular-nums">
            {t("summary", {
              bids: merged.mine.filter((m) => m.side === "buy").length,
              asks: merged.mine.filter((m) => m.side === "sell").length,
            })}
          </span>
        )}
      </div>
      <p className="m-0 text-xs text-ink-2">{t("sub")}</p>
      {market === "" ? (
        <p className="m-0 rounded-[10px] bg-surface-2 px-3 py-2 text-sm text-ink-2">
          {t("pickMarket")}
        </p>
      ) : merged === null ? (
        <p role="status" className="m-0 text-sm text-ink-2">
          {book.isError ? t("unavailable") : tq("loading")}
        </p>
      ) : merged.book.bids.length === 0 && merged.book.asks.length === 0 ? (
        <p role="status" className="m-0 rounded-[10px] bg-surface-2 px-3 py-2 text-sm text-ink-2">
          {t("unavailable")}
        </p>
      ) : (
        <QuoteLadder
          book={merged.book}
          mine={merged.mine}
          n={Math.max(10, depth)}
          bands={POOL_BAND_EDGES}
        />
      )}
    </section>
  );
}

// ---- Trading Agent ----

/** `GET /api/v1/bots/:id/pool` (DEC-447). Một query dùng chung cho thẻ "Levels now" và nhãn YOU của Live quotes. */
export function usePoolStatus(botId: string, enabled = true) {
  return useQuery({
    queryKey: ["bot-pool", botId],
    queryFn: () => api("GET", `/api/v1/bots/${botId}/pool`, poolStatusResponseSchema),
    refetchInterval: enabled ? 3_000 : false,
  });
}

/** Nhãn "L1·2" của lệnh có phía và giá trùng một lệnh con trong trạng thái Pool (lệnh đóng: không nhãn). */
export function poolTagOf(
  pool: PoolStatus | null | undefined,
): (side: "buy" | "sell", price: string) => string | undefined {
  return (side, price) => {
    if (pool == null) return undefined;
    const tags = pool.levels.flatMap((l) =>
      l.side !== side
        ? []
        : l.children.filter((c) => dec(c.price).eq(price)).map((c) => poolTag(l.level, c.index)),
    );
    return tags.length === 0 ? undefined : tags.join("+");
  };
}

/** Live quotes của Pool Bot: sổ Ondo, vạch band, YOU kèm nhãn bậc trên mọi lệnh con. */
export function PoolLiveQuotes({
  botId,
  market,
  stopped,
}: {
  botId: string;
  market: string;
  stopped: boolean;
}) {
  const q = usePoolStatus(botId, !stopped);
  return (
    <LiveQuotes
      botId={botId}
      market={market}
      venue="ondo"
      bands={POOL_BAND_EDGES}
      baseLevels={20}
      tagOf={poolTagOf(q.data?.pool)}
      stopped={stopped}
    />
  );
}

/** Ô "Inventory" của Pool Bot: khối lượng base kèm đơn vị, thêm USD theo giá giữa khi có. */
export function PoolInventory({
  botId,
  market,
  inventory,
}: {
  botId: string;
  market: string;
  inventory: string;
}) {
  const t = useTranslations("pool.agent");
  const pool = usePoolStatus(botId).data?.pool;
  const base = baseOf(market);
  const v = pool?.inventoryUsd ?? null;
  return (
    <>
      {v === null
        ? t("inventory", { qty: inventory, base })
        : t("inventoryUsd", { qty: inventory, base, usd: usd(dec(v).abs().toFixed(0)) })}
    </>
  );
}

const RESUMING: readonly PoolLevelStatusRow["status"][] = [
  "paused_refill_cap",
  "pulled_fast_move",
  "margin_wait",
];

/** Thẻ Pool Bot ở Trading Agent: "Levels now" và "Your share of the book". Không có số thưởng nào. */
export function PoolAgentCard({
  botId,
  market,
  stopped = false,
}: {
  botId: string;
  market: string;
  stopped?: boolean;
}) {
  const t = useTranslations("pool.agent");
  const tm = useTranslations("common.missing");
  const me = useMe();
  const q = usePoolStatus(botId, !stopped);
  const d = q.data?.pool ?? null;
  const na = tm("notAvailable");
  const tz = me.data?.timezone;
  const hhmm = (iso: string) => (formatDateTime(iso, tz).split(", ").at(-1) ?? "").slice(0, 5);
  const pct = (v: string) => `${dec(v).toDecimalPlaces(1).toString()}%`;
  const inBand = (l: PoolLevelStatusRow) =>
    l.inBand24hPct === null || l.inBandHours === 0 ? (
      na
    ) : l.inBandHours < 24 ? (
      // Bot chạy chưa đủ 24 giờ có mẫu (`inBandHours`): ghi cửa sổ đã đo ở dòng dưới.
      <span className="flex flex-col items-end">
        <span className="whitespace-nowrap">{pct(l.inBand24hPct)}</span>
        <span className="text-[11px] whitespace-nowrap text-ink-2">
          {t("inBandWindow", { h: l.inBandHours })}
        </span>
      </span>
    ) : (
      pct(l.inBand24hPct)
    );
  const range = (a: string | null, b: string | null, f: (x: string) => string) =>
    a === null || b === null ? na : dec(a).eq(b) ? f(a) : `${f(a)}–${f(b)}`;
  const bps1 = (x: string) => dec(x).toDecimalPlaces(1).toString();
  const sharePct = (v: string) => {
    const x = dec(v);
    return `${x.toDecimalPlaces(x.lt(1) ? 2 : 1).toString()}%`;
  };
  return (
    <section
      aria-labelledby="pool-title"
      className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-surface p-5"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id="pool-title" className="m-0 text-lg font-extrabold">
          {t("levelsTitle")}
        </h2>
        <p className="m-0 text-xs text-muted">{t("levelsSub")}</p>
      </div>
      <DataTable<PoolLevelStatusRow>
        caption={t("levelsTitle")}
        label={t("levelsTitle")}
        status={
          q.isPending
            ? "loading"
            : q.isError
              ? "error"
              : (d?.levels.length ?? 0) === 0
                ? "empty"
                : "ready"
        }
        empty={{ title: d === null ? t("noData") : t("levelsEmpty") }}
        error={{ title: t("error") }}
        rows={d?.levels ?? []}
        getRowKey={(l) => `${String(l.level)}-${l.side}`}
        columns={[
          {
            key: "level",
            header: t("cols.level"),
            cell: (l) => (
              <span className="flex flex-col items-start gap-1">
                <span className="flex items-center gap-1.5">
                  <strong>{`L${String(l.level)}`}</strong>
                  {l.bpsNear === null ? null : <BandChip band={poolBand(l.bpsNear)} />}
                </span>
                {l.status === "resting" ? null : (
                  <span className="rounded-full bg-warn-bg px-2 py-0.5 text-[11px] font-extrabold whitespace-nowrap text-warn">
                    {t(`status.${l.status}`)}
                  </span>
                )}
                {RESUMING.includes(l.status) && l.resumesAt !== null ? (
                  <span className="text-[11px] whitespace-nowrap text-ink-2">
                    {t("resumes", { time: hhmm(l.resumesAt) })}
                  </span>
                ) : null}
              </span>
            ),
          },
          {
            key: "side",
            header: t("cols.side"),
            cell: (l) => (
              <strong className={l.side === "buy" ? "text-pos" : "text-neg-ink"}>
                {t(l.side)}
              </strong>
            ),
          },
          {
            key: "orders",
            header: t("cols.orders"),
            numeric: true,
            cell: (l) => (
              <span className="flex flex-col items-end">
                <span className="whitespace-nowrap">
                  {t("ordersOf", { n: l.orders, set: l.ordersSet })}
                </span>
                <span className="text-[11px] whitespace-nowrap text-ink-2">
                  {t("usdLine", { v: usd(dec(l.sizeUsd).toFixed(0)) })}
                </span>
              </span>
            ),
          },
          {
            key: "price",
            header: t("cols.price"),
            numeric: true,
            cell: (l) =>
              l.priceNear === null ? (
                na
              ) : (
                <span className="flex flex-col items-end">
                  <span className="whitespace-nowrap">
                    {range(l.priceNear, l.priceFar, fmtPrice)}
                  </span>
                  <span className="text-[11px] whitespace-nowrap text-ink-2">
                    {l.bpsNear === null
                      ? na
                      : t("bpsRange", { bps: range(l.bpsNear, l.bpsFar, bps1) })}
                  </span>
                </span>
              ),
          },
          {
            key: "refills",
            header: t("cols.refills"),
            numeric: true,
            cell: (l) =>
              l.refillCap === null
                ? t("refillsNoCap", { n: l.refillsLastHour })
                : t("refillsOf", { n: l.refillsLastHour, cap: l.refillCap }),
          },
          {
            key: "inBand",
            header: t("cols.inBand"),
            numeric: true,
            cell: inBand,
          },
        ]}
      />
      {d === null || d.closing.length === 0 ? null : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs text-ink-2 tabular-nums">
          {d.closing.map((c) => (
            <li key={`${c.side}-${c.price}`}>
              {t("closing", {
                side: t(c.side),
                qty: dec(c.qty).sub(c.filled).toString(),
                base: baseOf(market),
                price: fmtPrice(c.price),
                bps: c.bps === null ? na : bps1(c.bps),
              })}
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-col gap-0.5 border-t border-border pt-4">
        <h3 className="m-0 text-[15px] font-extrabold">{t("shareTitle")}</h3>
        <p className="m-0 text-xs text-muted">{t("shareSub")}</p>
      </div>
      {q.isPending ? (
        <p role="status" className="m-0 text-sm text-ink-2">
          {t("loading")}
        </p>
      ) : q.isError ? (
        <p role="status" className="m-0 text-sm text-ink-2">
          {t("error")}
        </p>
      ) : d === null || d.share.length === 0 ? (
        <p role="status" className="m-0 rounded-[10px] bg-surface-2 px-3 py-2 text-sm text-ink-2">
          {t("shareNone")}
        </p>
      ) : (
        <div className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm tabular-nums">
          <span />
          <span className="text-xs font-bold text-pos">{t("bidSide")}</span>
          <span className="text-xs font-bold text-neg-ink">{t("askSide")}</span>
          {(["b1", "b2", "b3"] as const).map((band) => (
            <div key={band} className="contents">
              <span className="flex flex-col items-start gap-1 py-1">
                <BandChip band={band} />
                <span className="text-[11px] text-muted">{t(`poolShare.${band}`)}</span>
              </span>
              {(["buy", "sell"] as const).map((side) => {
                const s = d.share.find((x) => x.band === band && x.side === side);
                return (
                  <div
                    key={side}
                    className="flex min-w-0 flex-col gap-0.5 rounded-tile bg-surface-2 px-3 py-2"
                  >
                    <strong className="text-base font-extrabold">
                      {s?.sharePct == null ? na : sharePct(s.sharePct)}
                    </strong>
                    <span className="text-[11px] break-words text-ink-2">
                      {s === undefined
                        ? na
                        : s.bookUsd === null
                          ? t("ofUnknown", { you: usd(dec(s.yourUsd).toFixed(0)) })
                          : t("of", {
                              you: usd(dec(s.yourUsd).toFixed(0)),
                              book: usd(dec(s.bookUsd).toFixed(0)),
                            })}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
      <p className="m-0 rounded-[14px] bg-surface-2 px-3.5 py-3 text-xs leading-normal text-ink-2">
        {t("noForecast")}
      </p>
    </section>
  );
}
