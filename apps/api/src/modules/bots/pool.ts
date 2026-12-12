import { users, type Db, type DbTx } from "@drift/db";
import {
  AppError,
  dec,
  ErrorCode,
  isMarketDataStale,
  poolMakerConfigSchema,
  poolMarketIssues,
  Strategy,
  UserRole,
  Venue,
  type MdDepthValue,
} from "@drift/shared";
import { ondoMarketRules } from "@drift/strategies";
import { eq } from "drizzle-orm";

import type { HedgeSwitch } from "./hedge";
import type { OndoBotDeps } from "./ondo";

// Pool Bot (`pool_maker`, DEC-446, DEC-447, P2 #758) ở api: chỉ role team, chỉ Ondo Perps, sau công tắc `POOL_BOT_ENABLED`
// (main.ts gộp thêm `ONDO_ENABLED`). Ngoài các kiểm tra ở đây, Pool Bot đi đường chung của bot Ondo (`ondo.ts`: key Ondo,
// market có trên Ondo, trần đòn bẩy, một bot team mỗi market) và service.ts (schema, "Before it starts").

/** Công tắc Pool Bot của api (`POOL_BOT_ENABLED` và `ONDO_ENABLED`); thiếu = tắt. */
export type PoolSwitch = HedgeSwitch;

/** Pool Bot chỉ cho role team khi công tắc bật; ngoài ra như chiến lược không tồn tại (404, như Hedge). */
export async function assertPoolAvailable(
  db: Db | DbTx,
  enabled: PoolSwitch,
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

/** Pool Bot chỉ chạy trên Ondo Perps (DEC-446 mục 1): bot SoDEX (`venue` khác `ondo`) → lỗi ở ô `venue`. */
export function assertPoolVenue(strategy: string, venue: string): void {
  if (strategy === Strategy.poolMaker && venue !== Venue.ondo)
    throw invalid({ venue: ["Pick Ondo Perps."] });
}

/** Sổ cũ hơn mức này không dùng làm giá giữa để kiểm band (như sổ của danh sách market Ondo). */
export const POOL_MID_FRESH_MS = 60_000;

/** Giá giữa sổ Ondo (`md:depth`) nếu còn mới và không chéo; null khi không có. */
export function depthMid(depth: MdDepthValue | null, now: number): string | null {
  if (depth === null || isMarketDataStale(depth.at, now, POOL_MID_FRESH_MS)) return null;
  const bid = depth.bids[0];
  const ask = depth.asks[0];
  if (bid === undefined || ask === undefined || !dec(bid[0]).lt(ask[0])) return null;
  return dec(bid[0]).add(ask[0]).div(2).toString();
}

/**
 * Kiểm Pool Bot theo market thật (tạo, sửa, dry run): với tick, bước size, mức tối thiểu của Ondo (`md:instr`) và giá giữa
 * hiện tại (sổ `md:depth`, thiếu thì giá khớp gần nhất `md:last`, đều phải còn mới), mọi lệnh con phải nằm trong band của
 * bậc sau khi làm tròn và đạt mức tối thiểu (`poolMarketIssues`). Không có giá mới thì không kiểm được: lỗi ở ô `market`
 * (không cho tạo theo cấu hình chưa kiểm).
 */
export async function assertPoolMarket(
  ondo: OndoBotDeps,
  config: Record<string, unknown>,
  now: number,
): Promise<void> {
  const parsed = poolMakerConfigSchema.safeParse(config);
  if (!parsed.success) return; // schema đã kiểm ở service.ts
  const c = parsed.data;
  const instr = await ondo.instrument(c.market).catch(() => null);
  const rules = instr === null || instr.disabled ? undefined : ondoMarketRules(instr);
  if (rules === undefined) throw invalid({ market: ["Market not found on Ondo Perps."] });
  const fromBook = depthMid((await ondo.depth?.(c.market).catch(() => null)) ?? null, now);
  const last = fromBook === null ? await ondo.lastPrice(c.market).catch(() => null) : null;
  const mid =
    fromBook ??
    (last !== null && !isMarketDataStale(last.at, now, POOL_MID_FRESH_MS) ? last.price : null);
  if (mid === null)
    throw invalid({ market: ["No recent Ondo Perps price for this market. Try again shortly."] });
  const issues = poolMarketIssues(c, rules, mid);
  if (issues.length === 0) return;
  const fieldErrors: Record<string, string[]> = {};
  for (const i of issues) (fieldErrors[i.path.map(String).join(".")] ??= []).push(i.message);
  throw invalid(fieldErrors);
}
