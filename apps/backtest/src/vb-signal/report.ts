import { z } from "zod";

import {
  costPerM,
  deltaCost,
  ELIM_COST_DAYS,
  ELIM_VOLUME_DROP,
  marketVerdict,
  MTF_UNTESTED_FALLBACK,
  settingEliminated,
  settingName,
  TIER1_DAYS,
  TIER1_VARIANTS,
  volumePerHour,
  type CellResult,
  type MarketVerdict,
  type Setting,
} from "./study";

// Báo cáo markdown của tầng 1 (#655). Hàm thuần trên kết quả của `runCell`.

const cellSchema = z.object({
  market: z.string(),
  setting: z.object({ sideways: z.boolean(), fill: z.enum(["through", "touch"]) }),
  variant: z.string(),
  runs: z.number(),
  hours: z.number(),
  n: z.number(),
  net: z.string(),
  volume: z.string(),
  days: z.array(z.object({ n: z.number(), net: z.number(), volume: z.number() })),
  entryOrders: z.number(),
  signalEntryOrders: z.number(),
  mtfFallback: z.number(),
  mtfFlip: z.number(),
});
export const resultFileSchema = z.object({ cells: z.array(cellSchema) });

const f0 = (v: number | null) => (v === null || !Number.isFinite(v) ? "n/a" : v.toFixed(0));
const f1 = (v: number | null) => (v === null || !Number.isFinite(v) ? "n/a" : v.toFixed(1));
const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(0)}%`);
const sameSetting = (a: Setting, b: Setting) => a.sideways === b.sideways && a.fill === b.fill;

export function toMarkdown(cells: readonly CellResult[]): string {
  const markets = [...new Set(cells.map((c) => c.market))];
  const settings: Setting[] = [];
  for (const c of cells)
    if (!settings.some((s) => sameSetting(s, c.setting))) settings.push(c.setting);
  const find = (m: string, s: Setting, v: string) =>
    cells.find((c) => c.market === m && sameSetting(c.setting, s) && c.variant === v);
  const verdict = (m: string, s: Setting, v: string): MarketVerdict | null => {
    const a = find(m, s, "A");
    const x = find(m, s, v);
    return a === undefined || x === undefined ? null : marketVerdict(x, a);
  };
  const judged = TIER1_VARIANTS.filter((v) => v.key !== "A");
  const out: string[] = [];

  out.push("## Tiêu chí loại của tầng 1", "");
  out.push(
    `Một setting loại biến thể khi đa số market (≥ 3/4) có Δcost/1M > 0 ở ≥ ${String(ELIM_COST_DAYS)}/${String(TIER1_DAYS)} ngày, hoặc đa số market có volume/giờ giảm > ${String(ELIM_VOLUME_DROP * 100)}% so với A. Ô ghi \`còn\` / \`LOẠI\` kèm (số market trượt phí, số market trượt volume). Baseline ngẫu nhiên và các bản đo đà khác cũng được chấm để so: nếu hướng ngẫu nhiên cũng “còn” thì tiêu chí này không đủ để tách tín hiệu khỏi nhiễu. Ba cột cuối đếm trên mọi ô market × setting (khoảng chưa hiệu chỉnh cho so sánh nhiều lần).`,
    "",
  );
  out.push(
    `| Biến thể | ${settings.map(settingName).join(" | ")} | Số setting còn | Ô Δ < 0 | Ô khoảng 95% < 0 | Ô khoảng 95% > 0 |`,
    `|---|${settings.map(() => "---").join("|")}|---|---|---|---|`,
  );
  for (const v of judged) {
    let alive = 0;
    const all = settings.flatMap((s) =>
      markets.flatMap((m) => {
        const r = verdict(m, s, v.key);
        return r === null ? [] : [r.delta];
      }),
    );
    const cnt = (f: (d: (typeof all)[number]) => boolean) =>
      `${String(all.filter(f).length)}/${String(all.length)}`;
    const row = settings.map((s) => {
      const vs = markets.flatMap((m) => {
        const r = verdict(m, s, v.key);
        return r === null ? [] : [r];
      });
      const e = settingEliminated(vs);
      if (!e.eliminated) alive += 1;
      return `${e.eliminated ? "LOẠI" : "còn"} (${String(e.costFails)}, ${String(e.volumeFails)})`;
    });
    const tag = v.role === "main" ? "" : v.role === "baseline" ? " (tham chiếu)" : " (độ nhạy)";
    out.push(
      `| ${v.label}${tag} | ${row.join(" | ")} | ${String(alive)}/${String(settings.length)} | ${cnt((d) => (d.delta ?? 0) < 0)} | ${cnt((d) => d.ciHigh !== null && d.ciHigh < 0)} | ${cnt((d) => d.ciLow !== null && d.ciLow > 0)} |`,
    );
  }
  out.push("");

  out.push("## Δcost/1M so với A, gọn", "");
  out.push(
    "Mỗi ô: Δcost/1M (USD trên 1M volume, âm = rẻ hơn A) · số ngày Δ < 0 / số ngày có cả hai · volume/giờ so với A.",
    "",
  );
  for (const s of settings) {
    out.push(`### ${settingName(s)}`, "");
    out.push(
      `| Biến thể | ${markets.join(" | ")} |`,
      `|---|${markets.map(() => "---").join("|")}|`,
    );
    for (const v of TIER1_VARIANTS.filter((x) => x.key !== "A")) {
      const row = markets.map((m) => {
        const r = verdict(m, s, v.key);
        if (r === null) return "n/a";
        const vol =
          r.volumeDrop === null
            ? "n/a"
            : `${r.volumeDrop > 0 ? "−" : "+"}${pct(Math.abs(r.volumeDrop))}`;
        return `${f0(r.delta.delta)} · ${String(r.delta.daysNeg)}/${String(r.delta.daysBoth)} · vol ${vol}`;
      });
      out.push(`| ${v.label} | ${row.join(" | ")} |`);
    }
    out.push("");
  }

  out.push("## MTF-D: tỷ lệ lệnh vào rơi về luật M1 (đà trung tính) và tỷ lệ lật", "");
  out.push(
    `Mẫu số: lệnh vào không phải lượt cân. Tỷ lệ rơi về M1 > ${String(MTF_UNTESTED_FALLBACK * 100)}% thì MTF-D coi như chưa được kiểm tra.`,
    "",
  );
  out.push(
    `| Market | ${settings.map(settingName).join(" | ")} |`,
    `|---|${settings.map(() => "---").join("|")}|`,
  );
  for (const m of markets) {
    const row = settings.map((s) => {
      const c = find(m, s, "MTF-D");
      if (c === undefined || c.signalEntryOrders === 0) return "n/a";
      return `M1 ${pct(c.mtfFallback / c.signalEntryOrders)} · lật ${pct(c.mtfFlip / c.signalEntryOrders)} (${String(c.signalEntryOrders)})`;
    });
    out.push(`| ${m} | ${row.join(" | ")} |`);
  }
  out.push("");

  out.push("## Chi tiết từng ô", "");
  out.push(
    "Lượt = lượt đã đóng trong cửa sổ đếm (baseline ngẫu nhiên: gộp 3 seed). Vol/h = volume hai chiều mỗi giờ (USD, ngẫu nhiên: trung bình một seed). Net = tổng net sau phí (USD). Khoảng 95% bootstrap theo ngày ghép cặp; p = sign test hai phía theo ngày.",
    "",
  );
  for (const s of settings) {
    out.push(`### ${settingName(s)}`, "");
    for (const m of markets) {
      out.push(`#### ${m}`, "");
      out.push(
        "| Biến thể | Lượt | Vol/h | Net | cost/1M | Δcost/1M [95%] | Ngày Δ<0 | p | Vol/h so với A |",
        "|---|---|---|---|---|---|---|---|---|",
      );
      for (const v of TIER1_VARIANTS) {
        const c = find(m, s, v.key);
        if (c === undefined) continue;
        const cost = costPerM(Number(c.net), Number(c.volume));
        if (v.key === "A") {
          out.push(
            `| ${v.label} | ${String(c.n)} | ${f0(volumePerHour(c))} | ${f1(Number(c.net) / c.runs)} | ${f0(cost)} | — | — | — | — |`,
          );
          continue;
        }
        const a = find(m, s, "A");
        if (a === undefined) continue;
        const d = deltaCost(a.days, c.days);
        const va = volumePerHour(a);
        const vv = volumePerHour(c);
        const ratio = va === null || vv === null || va === 0 ? null : vv / va;
        out.push(
          `| ${v.label} | ${String(c.n)} | ${f0(vv)} | ${f1(Number(c.net) / c.runs)} | ${f0(cost)} | ${f0(d.delta)} [${f0(d.ciLow)}, ${f0(d.ciHigh)}] | ${String(d.daysNeg)}/${String(d.daysBoth)} | ${d.signP === null ? "n/a" : d.signP.toFixed(2)} | ${pct(ratio)} |`,
        );
      }
      out.push("");
    }
  }
  return out.join("\n");
}
