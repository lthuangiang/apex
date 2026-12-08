import { dec, MD_CANDLES_KEEP, type MdCandle } from "@drift/shared";

// Nến 1 phút của một market Ondo dựng từ trade WS (DEC-423): Ondo không có API nến, mà Volume Builder cần nến 1 phút như
// `candles_1m` của SoDEX. Chỉ dùng số sàn gửi (giá, khối lượng của từng trade), không đoán: phút không có trade là nến
// phẳng ở giá đóng trước (v = 0), như nến của sàn; trước trade đầu tiên thì không có nến nào.

const MINUTE = 60_000;
/** Số id trade gần nhất nhớ để bỏ trade gửi lại khi subscribe lại (`numPastTrades`). */
const SEEN_IDS = 64;

export class MinuteCandles {
  #cur: MdCandle | null = null;
  #closed: MdCandle[] = [];
  #lastClose: string | null = null;
  #seen: string[] = [];

  /** Một trade; trả true khi nến đã đóng thay đổi (đã cuộn qua phút mới). */
  trade(id: string, at: number, price: string, size: string): boolean {
    if (this.#seen.includes(id)) return false;
    this.#seen.push(id);
    if (this.#seen.length > SEEN_IDS) this.#seen.shift();
    const t = Math.floor(at / MINUTE) * MINUTE;
    // Trade của phút đã đóng (tới muộn / gửi lại): không sửa nến đã đóng.
    if (this.#cur !== null && t < this.#cur.t) return false;
    const last = this.#closed.at(-1);
    if (this.#cur === null && last !== undefined && t <= last.t) return false;
    const changed = this.roll(t);
    const cur = this.#cur;
    if (cur === null || cur.t !== t) {
      this.#cur = { t, o: price, h: price, l: price, c: price, v: size };
      return changed;
    }
    this.#cur = {
      t,
      o: cur.o,
      h: dec(price).gt(cur.h) ? price : cur.h,
      l: dec(price).lt(cur.l) ? price : cur.l,
      c: price,
      v: dec(cur.v).add(size).toString(),
    };
    return changed;
  }

  /**
   * Đóng mọi phút trước phút chứa `now` (nến đang chạy và các phút trống sau nó). Trả true khi có nến mới đóng.
   */
  roll(now: number): boolean {
    const t = Math.floor(now / MINUTE) * MINUTE;
    let changed = false;
    if (this.#cur !== null && this.#cur.t < t) {
      this.#push(this.#cur);
      this.#cur = null;
      changed = true;
    }
    const last = this.#closed.at(-1);
    if (last !== undefined && this.#lastClose !== null) {
      // Phút trống liền sau nến cuối, tới trước phút hiện tại. Chặn số vòng: khoảng trống dài hơn số nến giữ lại thì chỉ
      // cần đúng số nến giữ lại.
      let next = Math.max(last.t + MINUTE, t - MD_CANDLES_KEEP * MINUTE);
      if (next > last.t + MINUTE) this.#closed = [];
      const c = this.#lastClose;
      for (; next < t; next += MINUTE) {
        this.#push({ t: next, o: c, h: c, l: c, c, v: "0" });
        changed = true;
      }
    }
    return changed;
  }

  /** Nến đã đóng, cũ → mới, tối đa `MD_CANDLES_KEEP`. */
  closed(): readonly MdCandle[] {
    return this.#closed;
  }

  #push(k: MdCandle): void {
    this.#closed.push(k);
    this.#lastClose = k.c;
    if (this.#closed.length > MD_CANDLES_KEEP)
      this.#closed.splice(0, this.#closed.length - MD_CANDLES_KEEP);
  }
}
