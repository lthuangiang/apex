import { ONDO_PERPS_MARKET_PATTERN, ONDO_PROD } from "@drift/ondo";
import { z } from "zod";

// Cấu hình dữ liệu thị trường Ondo Perps của marketdata (DEC-421, #676). Chỉ dữ liệu public: không key, không lệnh.

/** `ONDO_MARKETS` trống hoặc `all`: ghi mọi market Ondo niêm yết (DEC-431). */
export const ONDO_ALL_MARKETS = "all";

const marketList = z
  .string()
  .default("")
  .transform((raw) => {
    const list = [
      ...new Set(
        raw
          .split(",")
          .map((m) => m.trim())
          .filter((m) => m !== ""),
      ),
    ];
    if (list.length === 0 || (list.length === 1 && list[0]?.toLowerCase() === ONDO_ALL_MARKETS))
      return ONDO_ALL_MARKETS;
    return list;
  })
  .pipe(
    z.union([
      z.literal(ONDO_ALL_MARKETS),
      z.array(
        z.string().regex(ONDO_PERPS_MARKET_PATTERN, "Expected an Ondo market like NVDA-USD.P"),
      ),
    ]),
  );

/** Trống (compose `${X:-}`) = dùng mặc định. */
const urlOr = (fallback: string) =>
  z.preprocess((v) => (v === "" ? undefined : v), z.url().default(fallback));

export const ondoMarketdataConfigSchema = z.object({
  /** Công tắc chung của Ondo (api + engine + marketdata). Mặc định tắt: marketdata không mở gì tới Ondo. */
  ONDO_ENABLED: z.stringbool().default(false),
  /**
   * Market cần ghi, phân cách dấu phẩy (`DRAM-USD.P,NVDA-USD.P`) = chỉ những market đó. Trống hoặc `all` (không phân biệt
   * hoa thường) = mọi market Ondo niêm yết, kể cả market niêm yết sau này (DEC-431).
   */
  ONDO_MARKETS: marketList,
  /** Mặc định production (DEC-421 mục 7: không dùng sandbox). */
  ONDO_REST_URL: urlOr(ONDO_PROD.restUrl),
  ONDO_WS_URL: urlOr(ONDO_PROD.wsUrl),
});
export type OndoMarketdataConfig = z.infer<typeof ondoMarketdataConfigSchema>;

export function loadOndoMarketdataConfig(env: Record<string, string | undefined>) {
  return ondoMarketdataConfigSchema.parse(env);
}

/** Có chạy phần Ondo không: chỉ theo công tắc (danh sách trống = mọi market, DEC-431). */
export function ondoIngestEnabled(config: OndoMarketdataConfig): boolean {
  return config.ONDO_ENABLED;
}
