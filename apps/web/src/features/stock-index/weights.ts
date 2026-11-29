import { dec, Decimal, DECIMAL_STRING_PATTERN } from "@drift/shared";

// Tỉ trọng của Stock Index (#613, DEC-406 mục 2, bản phác màn 02). Hàm thuần, không I/O.
// - Auto: theo độ sâu sổ spot (phía mỏng hơn của 10 mức), trần 30% / sàn 3%, làm tròn số nguyên, tổng 100.
// - Equal: chia đều.
// - My own: người dùng tự gõ mọi ô, không chia lại.
// Ở Auto và Equal, mã người dùng tự gõ số ("You set this") được giữ; các mã còn lại chia phần còn thiếu.
// Khi trần / sàn không khả thi với số mã (ví dụ 2 mã không thể cùng ≤ 30%), trần nâng lên ceil(phần còn / số mã) và
// sàn hạ xuống floor(phần còn / số mã), để tổng vẫn đúng 100.

export const AUTO_CAP_PCT = 30;
export const AUTO_FLOOR_PCT = 3;
/** Rebalancing S6: 2–10 tài sản. */
export const MIN_STOCKS = 2;
export const MAX_STOCKS = 10;

export type WeightMode = "auto" | "equal" | "own";

export interface IndexRow {
  /** Symbol spot SoDEX (`vNVDA_vUSDC`). */
  symbol: string;
  /** Chuỗi người dùng thấy trong ô (số nguyên ở Auto / Equal; có thể thập phân ở My own). */
  weight: string;
  /** Người dùng tự gõ số: Auto / Equal giữ nguyên. */
  locked: boolean;
}

/** Độ sâu dùng cho Auto: phía mỏng hơn của 10 mức (null = không đọc được sổ). */
export type DepthOf = (symbol: string) => string | null;

const validNumber = (s: string): boolean => DECIMAL_STRING_PATTERN.test(s.trim());

/** Tổng tỉ trọng (ô trống / sai = 0). */
export function totalOf(rows: readonly IndexRow[]): Decimal {
  return rows.reduce(
    (acc, r) => (validNumber(r.weight) ? acc.add(dec(r.weight.trim())) : acc),
    dec("0"),
  );
}

/**
 * Chia `remainder` (số nguyên ≥ 0) cho các điểm số `scores` (> 0) theo tỉ lệ, giữ mỗi phần trong [floor, cap] rồi làm
 * tròn số nguyên bằng phần dư lớn nhất (hoà thì mã đứng trước). Trả về số nguyên, tổng = remainder.
 */
export function boundedSplit(scores: readonly Decimal[], remainder: number): number[] {
  const n = scores.length;
  if (n === 0) return [];
  const cap = Math.max(AUTO_CAP_PCT, Math.ceil(remainder / n));
  const floor = Math.min(AUTO_FLOOR_PCT, Math.floor(remainder / n));
  const out: (Decimal | null)[] = scores.map(() => null);
  // Water-filling: phần nào vượt trần / dưới sàn thì ghim, phần còn lại chia lại theo tỉ lệ, tới khi không đổi nữa.
  for (let guard = 0; guard <= n; guard += 1) {
    const free = scores.map((s, i) => ({ s, i })).filter(({ i }) => out[i] === null);
    if (free.length === 0) break;
    const fixed = out.reduce<Decimal>((a, v) => (v === null ? a : a.add(v)), dec("0"));
    const left = new Decimal(remainder).sub(fixed);
    const sum = free.reduce((a, { s }) => a.add(s), dec("0"));
    const share = (s: Decimal) => (sum.isZero() ? left.div(free.length) : left.mul(s).div(sum));
    const over = free.filter(({ s }) => share(s).gt(cap));
    const under = free.filter(({ s }) => share(s).lt(floor));
    if (over.length === 0 && under.length === 0) {
      for (const { s, i } of free) out[i] = share(s);
      break;
    }
    // Ghim một phía mỗi vòng (phía vượt trần trước) để không ghim thừa.
    for (const { i } of over.length > 0 ? over : under)
      out[i] = new Decimal(over.length > 0 ? cap : floor);
  }
  const exact = out.map((v) => v ?? dec("0"));
  const base = exact.map((v) => v.floor().toNumber());
  let leftover = remainder - base.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, i) => ({ i, frac: v.sub(v.floor()) }))
    .sort((a, b) => b.frac.comparedTo(a.frac) || a.i - b.i);
  for (const { i } of order) {
    if (leftover <= 0) break;
    if ((base[i] ?? 0) + 1 > cap) continue;
    base[i] = (base[i] ?? 0) + 1;
    leftover -= 1;
  }
  return base;
}

/** Phần tỉ trọng còn lại cho mã không khoá (số nguyên); null khi mã khoá không hợp lệ hoặc không phải số nguyên. */
function remainderOf(rows: readonly IndexRow[]): number | null {
  let sum = dec("0");
  for (const r of rows) {
    if (!r.locked) continue;
    if (!validNumber(r.weight)) return null;
    sum = sum.add(dec(r.weight.trim()));
  }
  const left = new Decimal(100).sub(sum);
  if (left.isNegative() || !left.isInteger()) return null;
  return left.toNumber();
}

export interface Distribution {
  rows: IndexRow[];
  /** Auto không có độ sâu của mọi mã không khoá: đã chia đều thay vì theo sổ. */
  autoFellBack: boolean;
}

/**
 * Chia lại tỉ trọng cho các mã không khoá theo `mode`. My own: giữ nguyên. Mã khoá luôn giữ. Phần còn lại không chia
 * được (mã khoá vượt 100, hoặc lẻ thập phân) thì mã không khoá để trống; tổng sẽ báo lỗi.
 */
export function distribute(
  rows: readonly IndexRow[],
  mode: WeightMode,
  depthOf: DepthOf,
): Distribution {
  if (mode === "own") return { rows: [...rows], autoFellBack: false };
  const free = rows.filter((r) => !r.locked);
  if (free.length === 0) return { rows: [...rows], autoFellBack: false };
  const left = remainderOf(rows);
  if (left === null)
    return {
      rows: rows.map((r) => (r.locked ? r : { ...r, weight: "" })),
      autoFellBack: false,
    };
  const depths = free.map((r) => depthOf(r.symbol));
  const byDepth =
    mode === "auto" &&
    depths.every((d) => d !== null && validNumber(d)) &&
    depths.some((d) => d !== null && dec(d).gt(0));
  const scores = free.map((_, i) => (byDepth ? dec(depths[i] ?? "0") : new Decimal(1)));
  const split =
    mode === "equal" || !byDepth ? evenSplit(free.length, left) : boundedSplit(scores, left);
  let k = 0;
  const out = rows.map((r) => {
    if (r.locked) return r;
    const w = split[k] ?? 0;
    k += 1;
    return { ...r, weight: String(w) };
  });
  return { rows: out, autoFellBack: mode === "auto" && !byDepth };
}

/** Chia đều số nguyên; phần lẻ cho các mã đầu. */
export function evenSplit(n: number, total: number): number[] {
  if (n === 0) return [];
  const base = Math.floor(total / n);
  const extra = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}

export type WeightProblem = "count" | "total" | "zero" | "invalid";

/** Lỗi đầu tiên của danh sách: số mã, ô sai, tỉ trọng 0, tổng khác 100. null = hợp lệ. */
export function weightProblem(rows: readonly IndexRow[]): WeightProblem | null {
  if (rows.length < MIN_STOCKS || rows.length > MAX_STOCKS) return "count";
  if (rows.some((r) => !validNumber(r.weight))) return "invalid";
  if (rows.some((r) => !dec(r.weight.trim()).gt(0))) return "zero";
  if (!totalOf(rows).eq(100)) return "total";
  return null;
}
