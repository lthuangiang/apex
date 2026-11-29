import {
  NEW_LISTINGS_INTERVAL_MIN_DEFAULT,
  NEW_LISTINGS_INTERVAL_MIN_MAX,
  NEW_LISTINGS_INTERVAL_MIN_MIN,
} from "@drift/shared";
import { z } from "zod";

// #618 (DEC-411): chu kỳ của job radar tài sản mới (`NEW_LISTINGS_INTERVAL_MIN`, phút). Mặc định 15, cấu hình được 5–60.
// Mỗi lượt: danh sách symbol spot + perps (REST công khai, `marketInfo`, qua cache TTL dùng chung với các job khác) + một
// lần `GET /wealth/funds` (20 weight trên trần Wealth chung, chỉ khi trần còn > 50%) + sổ lệnh 10 mức của market mới bắt
// đầu giao dịch (tối đa `NEW_LISTING_ALERT_MAX_PER_TICK`).

const schema = z.coerce
  .number()
  .int()
  .min(NEW_LISTINGS_INTERVAL_MIN_MIN)
  .max(NEW_LISTINGS_INTERVAL_MIN_MAX);

export interface NewListingsInterval {
  minutes: number;
  /** Biến có đặt nhưng không hợp lệ (người gọi log warn một lần lúc khởi động). Không đặt / trống thì `null`. */
  invalid: { received: string } | null;
}

/** Sai giá trị thì dùng mặc định, không bao giờ làm scheduler dừng (như `WEALTH_WATCH_INTERVAL_MIN`). */
export function parseNewListingsInterval(raw: string | undefined): NewListingsInterval {
  if (raw === undefined || raw.trim() === "")
    return { minutes: NEW_LISTINGS_INTERVAL_MIN_DEFAULT, invalid: null };
  const r = schema.safeParse(raw.trim());
  if (r.success) return { minutes: r.data, invalid: null };
  return { minutes: NEW_LISTINGS_INTERVAL_MIN_DEFAULT, invalid: { received: raw.slice(0, 32) } };
}
