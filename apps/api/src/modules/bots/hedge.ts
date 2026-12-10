import { users, type Db, type DbTx } from "@drift/db";
import {
  AppError,
  ErrorCode,
  HedgeMode,
  HedgeVenue,
  Strategy,
  UserRole,
  hedgeMarkets,
} from "@drift/shared";
import { eq } from "drizzle-orm";

// Bot Hedge (S14, DEC-433) ở api: chỉ role team, sau công tắc `HEDGE_ENABLED` (mặc định tắt). Giai đoạn 1 (#712) chỉ
// `one_exchange` trên SoDEX; `two_exchanges` và Ondo mở ở #715 / #716. Ngoài các kiểm tra ở đây, Hedge đi đường chung của
// service.ts (schema, trần đòn bẩy theo từng market, "Before it starts").

/** Công tắc Hedge của api; thiếu (test cũ) = tắt. */
export type HedgeSwitch = (() => boolean) | undefined;

/** Hedge chỉ cho role team khi công tắc bật; ngoài ra như chiến lược không tồn tại (404, như Ondo). */
export async function assertHedgeAvailable(
  db: Db | DbTx,
  enabled: HedgeSwitch,
  userId: string,
): Promise<void> {
  if (enabled?.() === true) {
    const [u] = await db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (u?.role === UserRole.team) return;
  }
  throw new AppError(ErrorCode.notFound, "Strategy not available.");
}

function invalid(fieldErrors: Record<string, string[]>): AppError {
  return new AppError(ErrorCode.validationFailed, "Invalid bot settings.", { fieldErrors });
}

/** Giai đoạn 1: chỉ `one_exchange` trên SoDEX (config đã qua schema). */
export function assertHedgePhase(config: Record<string, unknown>): void {
  if (config.mode === HedgeMode.twoExchanges)
    throw invalid({ mode: ["Two exchanges is not available yet."] });
  if (config.venue === HedgeVenue.ondo)
    throw invalid({ venue: ["Hedge on Ondo Perps is not available yet."] });
}

/** Sửa bot Hedge: không đổi chế độ, sàn, hai market (như khoá market của mọi bot, SCREENS 8.4). */
export function assertHedgeLocks(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): void {
  const locked = (["mode", "venue", "marketA", "marketB"] as const).filter(
    (field) => (before[field] ?? null) !== (after[field] ?? null),
  );
  if (locked.length > 0) throw invalid(Object.fromEntries(locked.map((f) => [f, ["locked"]])));
}

/** Market SoDEX của bot Hedge (để đọc giá, quy tắc, đòn bẩy); chiến lược khác trả null. */
export function hedgeSodexMarkets(
  strategy: string,
  config: Record<string, unknown>,
): string[] | null {
  if (strategy !== Strategy.hedge) return null;
  const a = typeof config.marketA === "string" ? config.marketA : "";
  const b = typeof config.marketB === "string" ? config.marketB : undefined;
  return hedgeMarkets({ marketA: a, marketB: b }).filter((m) => m.length > 0);
}
