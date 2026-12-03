import { dec, Decimal, stockTokenOf, stockSpotSymbol, type StockHolding } from "@drift/shared";

// Phép tính hiển thị của bảng thành phần Stock Index (My Wealth v3, trang chi tiết index; #641, #642, DEC-417).
// Chỉ tính từ số API trả; thiếu dữ liệu → null (quy tắc 8), không bao giờ 0.

/**
 * "Now" của từng mã = giá trị mã / tổng giá trị cổ phiếu (không tính tiền mặt), theo phần trăm. null cho mọi mã khi thiếu
 * giá trị của bất kỳ mã nào hoặc tổng bằng 0 (không chia được).
 */
export function nowPcts(
  stocks: readonly Pick<StockHolding, "ticker" | "value">[],
): Map<string, number | null> {
  const out = new Map<string, number | null>();
  const known = stocks.every((s) => s.value !== null);
  const total = known
    ? stocks.reduce((acc, s) => acc.add(dec(s.value ?? "0")), new Decimal(0))
    : null;
  for (const s of stocks) {
    out.set(
      s.ticker,
      total === null || total.isZero() || s.value === null
        ? null
        : Number(dec(s.value).div(total).mul(100).toDecimalPlaces(1)),
    );
  }
  return out;
}

/** Lãi / lỗ của một mã = giá trị − giá vốn đang giữ (gồm phí mua); null khi thiếu một trong hai. */
export function stockResult(s: Pick<StockHolding, "value" | "costHeld">): string | null {
  if (s.value === null || s.costHeld === null) return null;
  return dec(s.value).sub(dec(s.costHeld)).toString();
}

/** Kết quả theo % của số đã bỏ vào; null khi thiếu kết quả hoặc số bỏ vào bằng 0. */
export function resultPct(result: string | null, putIn: string | null): number | null {
  if (result === null || putIn === null || dec(putIn).isZero()) return null;
  return Number(dec(result).div(dec(putIn)).mul(100).toDecimalPlaces(1));
}

/** Tên công ty của mã (`NVDA` → "NVIDIA"); null khi mã không có trong danh sách cổ phiếu token. */
export function stockName(ticker: string): string | null {
  return stockTokenOf(stockSpotSymbol(ticker))?.name ?? null;
}

/** Hai chữ cái đầu của tên index cho ô biểu tượng ("Big Tech" → "BT"). */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => w !== "");
  const letters =
    words.length >= 2 ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}` : name.trim().slice(0, 2);
  return letters.toUpperCase();
}

/** Cộng các số tiền; null nếu bất kỳ số nào null (không cộng thiếu). */
export function sumOrNull(values: readonly (string | null)[]): string | null {
  let acc = new Decimal(0);
  for (const v of values) {
    if (v === null) return null;
    acc = acc.add(dec(v));
  }
  return acc.toString();
}
