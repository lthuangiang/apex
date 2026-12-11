import { dec, Decimal, type HedgeConfig, type HedgeLegView, type HedgeView } from "@drift/shared";

import { netPnl } from "../core/ledger";
import type { MarketRules } from "../core/types";

import { hedgeLiquidationRoomPct } from "./guards";
import type { HedgeLeg } from "./sides";

import { HEDGE_ROUNDS_KEPT, hedgeMarketOf, type HedgeState } from ".";

// Màn Trading Agent của bot Hedge (#714, bản phác docs/mockups/hedge màn F): đổi state engine đã lưu thành
// `HedgeView`. Thuần, không I/O. Số lấy thẳng từ sổ cái của từng leg (cập nhật theo fill thật) và giá / funding engine
// đọc gần nhất; thiếu dữ liệu thì null, không bao giờ 0 (quy tắc 8).

const LEGS: readonly HedgeLeg[] = ["A", "B"];

/** Chuỗi thập phân không mũ, không "-0". */
function str(d: Decimal): string {
  return d.isZero() ? "0" : d.toFixed();
}

function str2(d: Decimal): string {
  return str(d.toDecimalPlaces(2));
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/**
 * `rules`: rules market (cần `marginTiers`) như engine dùng cho chốt ký quỹ. null hoặc thiếu market = không đọc được danh
 * sách market của sàn: `liquidationRoomPct` null (không ước tính bằng MMR dự phòng khi sàn không trả lời). Market có trong
 * danh sách mà sàn không trả `marginTiers` thì dùng MMR dự phòng như engine.
 */
export function hedgeView(
  c: HedgeConfig,
  s: HedgeState,
  rules: Readonly<Record<string, MarketRules | undefined>> | null,
  /** Lúc state được ghi (ms), từ `bot_runtime.updated_at`; null khi không biết. */
  stateAt: number | null = null,
): HedgeView {
  const legs: HedgeLegView[] = LEGS.map((leg) => {
    const market = hedgeMarketOf(c, leg);
    const l = s.ledgers[leg];
    const pos = dec(l.position);
    const flat = pos.isZero();
    const price = s.prices[market];
    const side = flat ? null : pos.isPositive() ? "long" : "short";
    const p = s.prot[leg];
    const r = rules?.[market];
    // "To liquidation": % khoảng thanh lý lúc vào còn lại, đúng số chốt ký quỹ của engine so với `marginGuardPct` (PM,
    // review #723: cùng đơn vị với "Low margin guard").
    const room =
      side === null || price === undefined || r === undefined || !dec(price).gt(0)
        ? null
        : hedgeLiquidationRoomPct({
            side,
            entry: l.avgCost,
            qty: l.position,
            leverage: c.leverage,
            rules: r,
            price,
          });
    const real = s.real[market];
    const venue = c.mode === "two_exchanges" ? (leg === "A" ? "sodex" : "ondo") : c.venue;
    const realSize = real === undefined ? null : dec(real.size);
    return {
      market,
      venue,
      side,
      sizeUsdc: flat ? "0" : str2(pos.abs().mul(l.avgCost)),
      entry: flat ? null : str(dec(l.avgCost)),
      stopLoss: p.slPrice,
      takeProfit: p.tpPrice,
      fundingRate: s.funding[market] ?? null,
      liquidationRoomPct: room === null ? null : str2(room),
      unrealizedPnl: flat || price === undefined ? null : str(pos.mul(dec(price).sub(l.avgCost))),
      real:
        real === undefined || realSize === null
          ? null
          : {
              side: realSize.isZero() ? null : realSize.isPositive() ? "long" : "short",
              sizeUsdc: realSize.isZero() ? "0" : str2(realSize.abs().mul(real.entryPrice)),
              at: new Date(real.at).toISOString(),
            },
    };
  });

  // Giống `totalNet` / `totalFees` của engine: net gồm phần chưa chốt theo giá trong state; leg đang mở thiếu giá → null.
  let net: Decimal | null = new Decimal(0);
  for (const leg of LEGS) {
    const l = s.ledgers[leg];
    const price = s.prices[hedgeMarketOf(c, leg)];
    if (price === undefined && !dec(l.position).isZero()) {
      net = null;
      break;
    }
    net = net.add(netPnl(l, price ?? "0"));
  }
  const fees = dec(s.ledgers.A.fees).add(s.ledgers.B.fees);
  const volume = dec(s.volume);
  const costPerMillion =
    net === null || volume.isZero() ? null : str2(net.neg().div(volume).mul(1_000_000));

  const slice = s.slice;
  // `two_exchanges` (màn E): lệch giá giữa hai sàn theo giá engine đọc gần nhất, cùng công thức với cổng vào phần
  // (`hedgeEntryGate`: |a − b| / giá nhỏ hơn).
  let gap: HedgeView["gap"] = null;
  if (c.mode === "two_exchanges") {
    const pa = s.prices[hedgeMarketOf(c, "A")];
    const pb = s.prices[hedgeMarketOf(c, "B")];
    const pct =
      pa === undefined || pb === undefined || !dec(pa).gt(0) || !dec(pb).gt(0)
        ? null
        : str2(dec(pa).sub(pb).abs().div(Decimal.min(pa, pb)).mul(100));
    gap = { pct, limitPct: c.maxGapPct, waiting: s.gapWaiting === true };
  }
  return {
    mode: c.mode,
    phase: s.phase,
    round: s.round,
    sides: c.sides,
    sidesWhy: s.sidesWhy,
    longMarket: s.longLeg === null ? null : hedgeMarketOf(c, s.longLeg),
    slice:
      slice === null
        ? null
        : {
            dir: slice.dir,
            index: slice.index,
            of: s.slicesPlanned,
            tries: slice.tries,
            maxTries: c.fillRetries,
          },
    slicesPlanned: s.slicesPlanned,
    sizeUsdc: c.sizeUsdc,
    gap,
    venueDown: s.venueDown ?? null,
    venueWaiting:
      s.venueWaiting == null
        ? null
        : {
            venue: s.venueWaiting.venue,
            cause: s.venueWaiting.cause,
            since: new Date(s.venueWaiting.since).toISOString(),
          },
    holdStartedAt: iso(s.holdStartedAt),
    holdUntil: iso(s.holdUntil),
    holdMinMin: c.holdMinMin,
    holdMaxMin: c.holdMaxMin,
    earlyCloseUsdc: c.earlyCloseUsdc ?? null,
    marginGuardPct: c.marginGuardPct,
    stateAt: iso(stateAt),
    legs,
    totals: {
      volume: str(volume),
      fees: str(fees),
      net: net === null ? null : str(net),
      costPerMillion,
      targetVolume: c.targetVolumeUsdc ?? null,
      maxLoss: c.maxLossUsdc,
    },
    // State giữ vòng mới nhất trước (`[row, ...rounds]`); long / short đã là tên market.
    rounds: s.rounds.slice(0, HEDGE_ROUNDS_KEPT).map((r) => ({
      round: r.round,
      long: r.long,
      short: r.short,
      why: r.why,
      heldMs: r.heldMs === null ? null : Math.round(r.heldMs),
      volume: str(dec(r.volume)),
      fees: str(dec(r.fees)),
      net: str(dec(r.net)),
      ended: r.ended,
    })),
  };
}
