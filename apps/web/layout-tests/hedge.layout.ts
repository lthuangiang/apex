import { expect, test, type Page } from "@playwright/test";

// #713 / #714 (bản phác docs/mockups/hedge màn A, C, F, E): thẻ Hedge ở Strategy Lab, form One exchange, Trading Agent và
// pause "legs don’t match". Không cuộn ngang ở 1024 / 1280 / 1440 và 390. API DeskLabs giả (dữ liệu mẫu); không key thật.
// `HEDGE_SHOTS=dir` thì lưu ảnh.

const NOW = "2026-12-10T10:04:00.000Z";
const RUN_ID = "51111111-1111-4111-8111-111111111111";
const PAUSED_ID = "61111111-1111-4111-8111-111111111111";
// H6e (#730): bot `multi` (Two exchanges) đang vào phần, pause vì một sàn không phản hồi, và chờ vì lệch giá.
const TWO_ID = "71111111-1111-4111-8111-111111111111";
const TWO_DOWN_ID = "81111111-1111-4111-8111-111111111111";
const TWO_GAP_ID = "91111111-1111-4111-8111-111111111111";
// DEC-444: bot `multi` đang chờ Ondo không phản hồi (vẫn running).
const TWO_WAIT_ID = "a1111111-1111-4111-8111-111111111111";

const summary = (id: string, state: string, reasonCode: string | null) => ({
  id,
  name: "Hedge · BTC / ETH",
  strategy: "hedge",
  market: "BTC-USD",
  engine: "perps",
  state,
  reasonCode,
  needsAttention: false,
  activeVersion: 1,
  netPnl: "3.18",
  capital: null,
  capitalUnit: "quote",
  marketLabel: null,
  fills: 120,
  waiting: null,
  mode: "live",
  venue: "sodex",
  createdAt: NOW,
  updatedAt: NOW,
});

const two = (id: string, state: string, reasonCode: string | null) => ({
  ...summary(id, state, reasonCode),
  name: "Hedge · ETH-USD",
  market: "ETH-USD",
  netPnl: "-9.4",
  venue: "multi",
});

const BOTS = [
  summary(RUN_ID, "running", null),
  summary(PAUSED_ID, "paused", "HEDGE_LEGS_MISMATCH"),
  two(TWO_ID, "running", null),
  two(TWO_DOWN_ID, "paused", "HEDGE_VENUE_DOWN"),
  two(TWO_GAP_ID, "running", null),
  two(TWO_WAIT_ID, "running", null),
];

const TWO_CONFIG = {
  mode: "two_exchanges",
  venue: "sodex",
  marketA: "ETH-USD",
  marketOndo: "ETH-USD.P",
  sides: "funding",
  sizeUsdc: "2000",
  sliceUsdc: "200",
  leverage: 5,
  fillRetries: 3,
  retryWaitSec: 10,
  maxGapPct: "0.30",
  slPct: "3",
  tpPct: "3",
  holdMinMin: 5,
  holdMaxMin: 30,
  maxLossUsdc: "50",
  targetVolumeUsdc: "200000",
  marginGuardPct: "40",
};

// Market Two exchanges (dữ liệu mẫu như bản phác màn B): SoDEX cao hơn Ondo 0.6 bp.
const TWO_MARKETS = {
  asOf: NOW,
  markets: [
    ["BTC-USD", "91240.5", "91238.1"],
    ["ETH-USD", "1467.35", "1467.26"],
    ["SOL-USD", "212.41", null],
    // #744: market Ondo đã có bot team giữ → khoá kèm lý do trong ô chọn.
    ["XAU-USD", "4205.3", "4205.1"],
  ].map(([asset, sodex, ondo]) => ({
    asset,
    sodex: {
      market: asset,
      fundingRate: null,
      makerFee: "0.00012",
      takerFee: "0.0004",
      maxLeverage: 20,
    },
    ondo: {
      market: `${String(asset)}.P`,
      fundingRate: null,
      makerFee: "0.00019",
      takerFee: "0.000475",
      maxLeverage: 10,
    },
    sodexLast: sodex === null ? null : { price: sodex, at: NOW },
    ondoLast: ondo === null ? null : { price: ondo, at: NOW },
  })),
};

const CONFIG = {
  mode: "one_exchange",
  venue: "sodex",
  marketA: "BTC-USD",
  marketB: "ETH-USD",
  sides: "funding",
  sizeUsdc: "2000",
  sliceUsdc: "200",
  leverage: 5,
  fillRetries: 3,
  retryWaitSec: 10,
  maxGapPct: "0.30",
  slPct: "3",
  tpPct: "3",
  holdMinMin: 5,
  holdMaxMin: 30,
  maxLossUsdc: "50",
  marginGuardPct: "40",
};

const PAIRS = {
  venue: "sodex",
  windowDays: 30,
  asOf: NOW,
  markets: [
    ["BTC-USD", "-0.000009"],
    ["ETH-USD", "0.000013"],
    ["NVDA-USD", "0.000006"],
    ["AMD-USD", "-0.000024"],
    ["XAU-USD", null],
    ["XAG-USD", null],
  ].map(([market, fundingRate]) => ({
    market,
    fundingRate,
    makerFee: "0.00012",
    takerFee: "0.0004",
    maxLeverage: 20,
  })),
  pairs: [
    { marketA: "BTC-USD", marketB: "ETH-USD", together: "0.91", correlation: "0.88", hours: 712 },
    { marketA: "XAU-USD", marketB: "XAG-USD", together: "0.84", correlation: "0.81", hours: 690 },
    { marketA: "AMD-USD", marketB: "NVDA-USD", together: "0.78", correlation: "0.74", hours: 705 },
  ],
};

// #734: Hedge trên Ondo Perps: danh sách market Ondo, không cặp gợi ý, không funding.
const ONDO_PAIRS = {
  venue: "ondo",
  windowDays: 30,
  asOf: NOW,
  markets: ["AAPL-USD.P", "AMZN-USD.P", "NVDA-USD.P", "TSLA-USD.P"].map((market) => ({
    market,
    fundingRate: null,
    makerFee: "0.0002",
    takerFee: "0.0005",
    maxLeverage: 10,
  })),
  pairs: [],
};

const leg = (
  market: string,
  side: "long" | "short",
  size: string,
  extra: object,
  venue: "sodex" | "ondo" = "sodex",
) => ({
  market,
  venue,
  side,
  sizeUsdc: size,
  fundingRate: null,
  liquidationRoomPct: null,
  unrealizedPnl: null,
  real: null,
  entry: null,
  stopLoss: null,
  takeProfit: null,
  ...extra,
});

const VIEW = {
  mode: "one_exchange",
  sizeUsdc: "2000",
  gap: null,
  venueDown: null,
  phase: "holding",
  round: 12,
  sides: "funding",
  sidesWhy: "funding_lower",
  longMarket: "ETH-USD",
  slice: null,
  slicesPlanned: 10,
  holdStartedAt: "2026-12-10T10:00:00.000Z",
  holdUntil: "2026-12-10T10:13:00.000Z",
  holdMinMin: 13,
  holdMaxMin: 25,
  marginGuardPct: "40",
  stateAt: "2026-12-10T10:03:30.000Z",
  legs: [
    leg("BTC-USD", "short", "2000", {
      entry: "91240",
      stopLoss: "93977.2",
      takeProfit: "88502.8",
      fundingRate: "0.000013",
      liquidationRoomPct: "97.2",
      unrealizedPnl: "-0.85",
    }),
    leg("ETH-USD", "long", "2000", {
      entry: "1467.65",
      stopLoss: "1423.62",
      takeProfit: "1511.68",
      fundingRate: "-0.000008",
      liquidationRoomPct: "98.6",
      unrealizedPnl: "1.2",
    }),
  ],
  totals: {
    volume: "96000",
    fees: "25.1",
    net: "3.18",
    costPerMillion: "-33.13",
    targetVolume: null,
    maxLoss: "50",
  },
  rounds: [
    {
      round: 11,
      long: "BTC-USD",
      short: "ETH-USD",
      why: "funding_lower",
      heldMs: 1_080_000,
      volume: "8000",
      fees: "2.1",
      net: "0.62",
      ended: null,
    },
    {
      round: 10,
      long: "ETH-USD",
      short: "BTC-USD",
      why: "funding_tie",
      heldMs: 1_620_000,
      volume: "8000",
      fees: "2.08",
      net: "-1.4",
      ended: null,
    },
    {
      round: 9,
      long: "ETH-USD",
      short: "BTC-USD",
      why: "funding_lower",
      heldMs: 360_000,
      volume: "8000",
      fees: "2.12",
      net: "-4.95",
      ended: "Stop loss filled on BTC-USD short; closed ETH-USD long right away",
    },
  ],
};

// Màn D (dữ liệu mẫu như bản phác): vòng 7, phần 7 / 10 lần thử 2 / 3, SoDEX Short 1,400, Ondo Perps Long 1,200.
const TWO_VIEW = {
  ...VIEW,
  // Đóng sớm (DEC-441): màn D hiện mục tiêu cạnh trạng thái vòng.
  earlyCloseUsdc: "5",
  mode: "two_exchanges",
  phase: "entering",
  round: 7,
  sidesWhy: "price_higher",
  longMarket: "ETH-USD.P",
  slice: { dir: "in", index: 7, of: 10, tries: 2, maxTries: 3 },
  holdStartedAt: null,
  holdUntil: null,
  gap: { pct: "0.01", limitPct: "0.30", waiting: false },
  legs: [
    leg("ETH-USD", "short", "1400", {
      entry: "1467.8",
      stopLoss: "1511.83",
      takeProfit: "1423.77",
      liquidationRoomPct: "18.9",
      unrealizedPnl: "0.42",
    }),
    leg(
      "ETH-USD.P",
      "long",
      "1200",
      {
        entry: "1467.65",
        stopLoss: "1423.62",
        takeProfit: "1511.68",
        unrealizedPnl: "-0.51",
      },
      "ondo",
    ),
  ],
  totals: {
    volume: "52400",
    fees: "14.82",
    net: "-9.4",
    costPerMillion: "283.4",
    targetVolume: "200000",
    maxLoss: "50",
  },
  rounds: [
    {
      round: 6,
      long: "ETH-USD.P",
      short: "ETH-USD",
      why: "price_higher",
      heldMs: 1_320_000,
      volume: "8000",
      fees: "2.31",
      net: "-0.86",
      ended: null,
    },
    {
      round: 4,
      long: "ETH-USD",
      short: "ETH-USD.P",
      why: "price_higher",
      heldMs: 540_000,
      volume: "8000",
      fees: "2.2",
      net: "-3.1",
      ended: "Stop loss filled on SoDEX short. Closed the Ondo Perps long right away.",
    },
  ],
};

async function routes(page: Page, baseURL: string | undefined) {
  await page
    .context()
    .addCookies([{ name: "drift_session", value: "x", url: baseURL ?? "http://127.0.0.1" }]);
  await page.route("**/api/**", async (r) => {
    const p = new URL(r.request().url()).pathname;
    const method = r.request().method();
    const json = (body: unknown, status = 200) =>
      r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (p === "/api/v1/features")
      return json({
        volumeMaker: true,
        volumeFarm: true,
        aiDesk: true,
        hedgeTeam: true,
        ondoTeam: true,
      });
    if (p === "/api/v1/me")
      return json({
        id: "00000000-0000-4000-8000-0000000000aa",
        email: "tester@drift.test",
        displayName: null,
        timezone: "UTC",
        numberFormat: "en-US",
        twoFactorEnabled: false,
        role: "team",
      });
    if (p === "/api/v1/sodex/connection") return json({ connection: null });
    if (p === "/api/v1/notifications") return json({ items: [], unread: 0 });
    if (p === "/api/v1/markets") return json({ items: [] });
    if (p === "/api/v1/team/hedge/pairs")
      return json(
        new URL(r.request().url()).searchParams.get("venue") === "ondo" ? ONDO_PAIRS : PAIRS,
      );
    if (p === "/api/v1/team/hedge/two-markets") return json(TWO_MARKETS);
    if (p === "/api/v1/team/venues/ondo/markets")
      return json({
        items: ["BTC-USD.P", "ETH-USD.P", "SOL-USD.P", "XAU-USD.P", "NVDA-USD.P", "AAPL-USD.P"].map(
          (market) => ({
            market,
            disabled: false,
            maxLeverage: "10",
            last: null,
            tickSize: null,
            spreadBps: null,
            bidDepth: null,
            askDepth: null,
            takenBy: market === "XAU-USD.P" ? { botId: "t1", mine: false, name: null } : null,
          }),
        ),
      });
    if (p === "/api/v1/team/venues/ondo/key")
      return json({
        keys: [
          {
            environment: "mainnet",
            last4: "ab12",
            scopes: ["trade"],
            whitelistedIps: null,
            connectedAt: NOW,
          },
        ],
      });
    if (p === "/api/v1/bots/checks" && method === "POST")
      return json({
        allOk: true,
        checks: [
          { key: "api_key", ok: true, detail: null },
          // Ondo không có builder fee (DEC-421 mục 5): api không trả check này.
          ...((r.request().postDataJSON() as { venue?: string } | null)?.venue === "ondo"
            ? []
            : [{ key: "builder_fee", ok: true, detail: null }]),
          { key: "balance", ok: true, detail: null },
          { key: "min_size", ok: true, detail: null },
          // Bot multi (Two exchanges): giới hạn của bot, không theo account (review #740).
          {
            key: "risk_limits",
            ok: true,
            detail:
              (r.request().postDataJSON() as { config?: { mode?: string } } | null)?.config
                ?.mode === "two_exchanges"
                ? "bot_only"
                : null,
          },
          { key: "fresh_price", ok: true, detail: NOW },
        ],
      });
    if (p === "/api/v1/bots") return json({ items: BOTS });
    const hedge = BOTS.find((b) => p === `/api/v1/bots/${b.id}/hedge`);
    if (hedge?.id === TWO_ID) return json({ view: TWO_VIEW });
    if (hedge?.id === TWO_DOWN_ID)
      return json({
        view: {
          ...TWO_VIEW,
          phase: "halted",
          slice: null,
          venueDown: { venue: "ondo", cause: "rest" },
          stateAt: "2026-12-10T10:03:30.000Z",
        },
      });
    if (hedge?.id === TWO_WAIT_ID)
      return json({
        view: {
          ...TWO_VIEW,
          phase: "holding",
          slice: null,
          venueWaiting: { venue: "ondo", cause: "rest", since: "2026-12-10T10:01:30.000Z" },
        },
      });
    if (hedge?.id === TWO_GAP_ID)
      return json({
        view: { ...TWO_VIEW, gap: { pct: "0.42", limitPct: "0.30", waiting: true } },
      });
    if (hedge !== undefined)
      return json({
        view:
          hedge.id === PAUSED_ID
            ? {
                ...VIEW,
                phase: "halted",
                legs: [
                  {
                    ...VIEW.legs[0],
                    real: { side: "short", sizeUsdc: "1400", at: "2026-12-10T10:03:10.000Z" },
                  },
                  {
                    ...VIEW.legs[1],
                    real: { side: "long", sizeUsdc: "1200", at: "2026-12-10T10:03:12.000Z" },
                  },
                ],
              }
            : VIEW,
      });
    const bot = BOTS.find((b) => p === `/api/v1/bots/${b.id}`);
    if (bot !== undefined)
      return json({
        bot,
        versions: [
          {
            id: "44444444-4444-4444-8444-444444444444",
            version: 1,
            config: bot.venue === "multi" ? TWO_CONFIG : CONFIG,
            paramSource: "manual",
            status: "active",
            appliedAt: NOW,
            createdAt: NOW,
          },
        ],
        events: [],
        openOrders: 4,
        serverTime: NOW,
      });
    return json({ error: { code: "NOT_FOUND", message: "Not found." } }, 404);
  });
}

async function sideScroll(page: Page) {
  await page.evaluate(
    () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))),
  );
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

async function shot(page: Page, name: string, narrow: boolean, project: string) {
  const dir = process.env.HEDGE_SHOTS;
  if (dir !== undefined && dir !== "")
    await page.screenshot({
      path: `${dir}/${name}-${narrow ? "390" : project}.png`,
      fullPage: true,
    });
}

/**
 * Chọn trong ô market dùng chung (`Picker`, #744). Desktop: gõ vào ô rồi bấm dòng trong danh sách thả xuống. 390: ô chỉ đọc,
 * bấm mở bottom sheet có ô tìm riêng.
 */
async function openPicker(page: Page, label: string, narrow: boolean, query = "") {
  const input = page.getByLabel(label, { exact: true });
  await input.click();
  if (query !== "")
    await (narrow ? page.getByRole("combobox", { name: "Search markets" }) : input).fill(query);
  return page.getByRole("listbox", { name: "Choose a market" });
}

async function pick(page: Page, label: string, narrow: boolean, query: string, option: RegExp) {
  const list = await openPicker(page, label, narrow, query);
  await list.getByRole("option", { name: option }).click();
}

for (const narrow of [false, true]) {
  const at = narrow ? " at 390" : "";

  test(`Strategy Lab Hedge card${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto("/bots?tab=catalog");
    await expect(
      page.getByRole("link", { name: /Opens a long and a short of the same size/ }),
    ).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-a-card", narrow, info.project.name);
  });

  test(`New Hedge bot, one exchange${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto("/bots/new/hedge");
    await page.getByRole("button", { name: /Long BTC · Short ETH/ }).click();
    await page.getByRole("textbox", { name: /Size per leg/ }).fill("2000");
    await page.getByRole("textbox", { name: /Slice size/ }).fill("200");
    await page.getByRole("textbox", { name: /Max loss/ }).fill("50");
    await page.getByRole("textbox", { name: /Close early at/ }).fill("5");
    await expect(
      page.getByText(/When both legs together are up this much after all fees/),
    ).toBeVisible();
    await expect(page.getByText("8,000.00 USDC")).toBeVisible();
    await expect(page.getByText("Slice size", { exact: true }).last()).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-c-new", narrow, info.project.name);
  });

  test(`New Hedge bot on Ondo Perps${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto("/bots/new/hedge");
    await page.getByRole("radio", { name: "Ondo Perps", exact: true }).click();
    await expect(page.getByText(/Ondo Perps has no pair suggestions/)).toBeVisible();
    await pick(page, "Market A", narrow, "NVDA", /^NVDA-USD\.P/);
    await pick(page, "Market B", narrow, "AAPL", /^AAPL-USD\.P/);
    await page.getByRole("textbox", { name: /Size per leg/ }).fill("400");
    await page.getByRole("textbox", { name: /Slice size/ }).fill("200");
    await page.getByRole("textbox", { name: /Max loss/ }).fill("50");
    await expect(page.getByText(/DeskLabs builder fee: none\. Slippage/)).toBeVisible();
    await expect(page.getByText("Ondo Perps API key")).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-c-ondo", narrow, info.project.name);
  });

  test(`Trading Agent for a Hedge bot${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto(`/agent/${RUN_ID}`);
    await expect(page.getByRole("region", { name: "Rounds" })).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-f-agent", narrow, info.project.name);
  });

  test(`Hedge paused, legs don’t match${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto(`/agent/${PAUSED_ID}`);
    await expect(page.getByText("BTC-USD shows 1,400 short")).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-e-paused", narrow, info.project.name);
  });

  test(`New Hedge bot, two exchanges${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto("/bots/new/hedge");
    await page.getByRole("radio", { name: /Two exchanges/ }).click();
    await pick(page, "Market", narrow, "ETH", /^ETH-USD/);
    await expect(page.getByText(/higher by 0\.6 bp/)).toBeVisible();
    await page.getByRole("textbox", { name: /Size per leg/ }).fill("2000");
    await page.getByRole("textbox", { name: /Slice size/ }).fill("200");
    await page.getByRole("textbox", { name: /Max loss/ }).fill("50");
    await page.getByRole("textbox", { name: /Target volume/ }).fill("200000");
    await expect(page.getByText("1.64 USDC")).toBeVisible();
    await expect(page.getByText("SoDEX and Ondo Perps keys")).toBeVisible();
    await expect(page.getByText("Bot limits only (max loss, low margin guard)")).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-b-two", narrow, info.project.name);
  });

  test(`New Hedge bot, two exchanges, market list open${at}: shared picker, no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto("/bots/new/hedge");
    await page.getByRole("radio", { name: /Two exchanges/ }).click();
    // Ô trống: "Required." thay cho câu zod; "To start" gọi tên ô "Market" (một ô ở chế độ này).
    const size = page.getByRole("textbox", { name: /Size per leg/ });
    await size.fill("1");
    await size.fill("");
    await expect(page.getByText("Expected a decimal string")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "fill in Market", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "fill in Market A" })).toHaveCount(0);
    await expect(page.getByLabel("Market", { exact: true })).not.toHaveJSProperty(
      "tagName",
      "SELECT",
    );
    const list = await openPicker(page, "Market", narrow);
    await expect(list.getByRole("group", { name: "Popular" })).toBeVisible();
    await expect(list.getByRole("option", { name: /^ETH-USD/ })).toContainText(
      "SoDEX 1,467.35 · Ondo 1,467.26",
    );
    await expect(list.getByRole("option", { name: /^SOL-USD/ })).toContainText("on both exchanges");
    const xau = list.getByRole("option", { name: /^XAU-USD/ });
    await expect(xau).toHaveAttribute("aria-disabled", "true");
    await expect(xau).toContainText("Taken by a teammate");
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    // Ảnh khung nhìn (không fullPage) để thấy danh sách đang mở.
    const dir = process.env.HEDGE_SHOTS;
    if (dir !== undefined && dir !== "")
      await page.screenshot({
        path: `${dir}/hedge-b-two-picker-${narrow ? "390" : info.project.name}.png`,
      });
  });

  test(`Trading Agent, two exchanges${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto(`/agent/${TWO_ID}`);
    await expect(page.getByRole("region", { name: "Round 7 · slices" })).toBeVisible();
    await expect(page.getByText(/Slice 7 is waiting for Ondo Perps to fill/)).toBeVisible();
    await expect(page.getByText(/Close early at \+5\.00 USDC/)).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-d-two", narrow, info.project.name);
  });

  test(`Hedge two exchanges, one exchange down${at}: no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto(`/agent/${TWO_DOWN_ID}`);
    await expect(page.getByText(/Ondo Perps didn’t answer for 15 min/)).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-e-venue-down", narrow, info.project.name);
  });

  test(`Hedge two exchanges, prices too far apart${at}: no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto(`/agent/${TWO_GAP_ID}`);
    await expect(page.getByText("Waiting: prices too far apart.")).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-e-gap", narrow, info.project.name);
  });

  test(`Hedge two exchanges, waiting for an exchange${at}: no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto(`/agent/${TWO_WAIT_ID}`);
    await expect(page.getByText("Waiting: Ondo Perps is not responding.")).toBeVisible();
    await expect(page.getByText(/or pauses after 15 min/)).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "hedge-d-venue-wait", narrow, info.project.name);
  });
}
