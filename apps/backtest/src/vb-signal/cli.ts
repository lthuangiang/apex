import { readFileSync, writeFileSync } from "node:fs";

import { builderFeeRateFor, feeRateToFraction, Strategy } from "@drift/shared";

import { studyConfig } from "../vb-counter-trend/load";

import { resultFileSchema, toMarkdown } from "./report";
import {
  parseCandles,
  rulesFileSchema,
  runCell,
  TIER1_VARIANTS,
  type CellResult,
  type Setting,
} from "./study";

// CLI tầng 1 nghiên cứu tín hiệu Volume Builder (#655). Chỉ đọc file nến JSON có sẵn ([t, o, h, l, c, v] mỗi nến 1 phút)
// và rules.json; không DB, không REST SoDEX, không đặt lệnh. Hai lệnh:
//   tsx apps/backtest/src/vb-signal/cli.ts run --dir <thư mục nến> --market ANT-USD --out ant.json [--variants A,M1]
//   tsx apps/backtest/src/vb-signal/cli.ts report --in ant.json,eth.json > tier1.md
// `run` chạy mọi biến thể × Sideways tắt/bật × through/touch cho một market (chạy song song nhiều market bằng nhiều
// process); `report` gộp kết quả thành bảng markdown. Config cố định của nghiên cứu: bot ANT tham chiếu (10×, 100–200
// USDC, SL 8% margin, giữ 600–3600 s, Early profit 5× phí, Reverse tắt).

export const STUDY_USER_CONFIG = {
  tpUsd: "0.5",
  leverage: 10,
  allowTaker: false,
  marginMode: "cross",
  takerAfter: 3,
  maxHoldSecs: 3600,
  minHoldSecs: 600,
  slMarginPct: "8",
  cooldownSecs: 60,
  exchangeStop: true,
  maxSpreadBps: "10",
  stopMoveFees: "3",
  earlyExitSecs: 10,
  reverseSignal: false,
  earlyProfitFees: "5",
  orderSizeMaxUsd: "200",
  orderSizeMinUsd: "100",
  maxLoss: "3",
  sidewaysOnly: false,
  blockedHoursUtc: [],
} as const;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

function fail(message: string): never {
  process.stderr.write(`vb-signal: ${message}\n`);
  process.exit(2);
}

const SETTINGS: readonly Setting[] = [false, true].flatMap((sideways) =>
  (["through", "touch"] as const).map((fill) => ({ sideways, fill })),
);

function run(): void {
  const dir = arg("dir");
  const market = arg("market");
  const out = arg("out");
  if (dir === undefined || market === undefined || out === undefined)
    fail("run needs --dir, --market and --out");
  if (!/^[A-Z0-9]{1,20}-USD$/.test(market)) fail(`--market: not a perps market: ${market}`);
  const only = arg("variants")?.split(",");
  const candles = parseCandles(JSON.parse(readFileSync(`${dir}/${market}.json`, "utf8")));
  const rules = rulesFileSchema.parse(JSON.parse(readFileSync(`${dir}/rules.json`, "utf8")))[
    market
  ];
  if (rules === undefined) fail(`rules.json has no ${market}`);
  const config = studyConfig(market, STUDY_USER_CONFIG);
  if (config === null) fail("study config does not parse");
  const fees = {
    spot: { maker: "0.00012", taker: "0.0004" },
    perps: { maker: rules.makerFee, taker: rules.takerFee },
    builder: feeRateToFraction(builderFeeRateFor(Strategy.volumeFarm)).toString(),
  };
  const cells: CellResult[] = [];
  for (const setting of SETTINGS)
    for (const variant of TIER1_VARIANTS) {
      if (only !== undefined && !only.includes(variant.key)) continue;
      const t0 = Date.now();
      const c = runCell({ market, candles, rules, config, fees, setting, variant });
      cells.push(c);
      process.stderr.write(
        `vb-signal: ${market} ${setting.sideways ? "sw-on" : "sw-off"} ${setting.fill} ${variant.key}: ${String(c.n)} trades, ${String(Date.now() - t0)} ms\n`,
      );
    }
  writeFileSync(out, JSON.stringify({ market, fees, config: STUDY_USER_CONFIG, cells }));
}

function report(): void {
  const files = arg("in")?.split(",");
  if (files === undefined || files.length === 0) fail("report needs --in a.json,b.json");
  const cells = files.flatMap(
    (f) => resultFileSchema.parse(JSON.parse(readFileSync(f, "utf8"))).cells,
  );
  process.stdout.write(toMarkdown(cells));
}

const cmd = process.argv[2];
if (cmd === "run") run();
else if (cmd === "report") report();
else fail("usage: cli.ts run|report …");
