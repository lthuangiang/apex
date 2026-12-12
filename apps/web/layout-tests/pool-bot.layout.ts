import { expect, test, type Page } from "@playwright/test";

// Pool Bot (DEC-446, DEC-447, P3 #759; chỉ team, Ondo Perps): màn tạo bot (Levels + sổ lệnh xem trước) và Trading Agent
// (Levels now, phần của sổ, Live quotes có vạch band). Không cuộn ngang ở 1024 / 1280 / 1440 và 390. API DeskLabs giả
// theo đúng hình dạng thật (`packages/shared/src/api/pool.ts`), số tròn bịa; không key thật, không gọi sàn.
// `POOL_SHOTS=dir` thì lưu ảnh.

const NOW = "2026-12-12T03:00:00.000Z";
const POOL_ID = "51111111-1111-4111-8111-111111111111";
const MM_ID = "11111111-1111-4111-8111-111111111111";
const MARKET = "US500-USD.P";

// ---- Sổ lệnh mẫu quanh giá giữa 7,086.60: ask mỏng (~111K USD trong 5 bps), bid dày (~830K). ----
// [giá, USD của người khác]
const OTHERS_ASKS: [number, number][] = [
  [7087.0, 18_000],
  [7087.6, 14_000],
  [7088.2, 22_000],
  [7088.8, 9_000],
  [7089.5, 25_000],
  [7090.1, 18_000],
  [7090.9, 40_000],
  [7091.6, 35_000],
  [7092.3, 30_000],
  [7093.1, 45_000],
  [7093.9, 38_000],
  [7094.6, 52_000],
  [7095.4, 47_000],
  [7096.3, 61_000],
  [7097.2, 44_000],
  [7098.1, 58_000],
  [7098.8, 49_000],
  [7099.4, 60_000],
  [7100.3, 72_000],
  [7101.2, 55_000],
  [7102.0, 66_000],
  [7103.1, 80_000],
  [7104.0, 70_000],
  [7105.2, 90_000],
  [7106.3, 85_000],
];
const OTHERS_BIDS: [number, number][] = [
  [7086.2, 160_000],
  [7085.6, 120_000],
  [7085.0, 140_000],
  [7084.4, 115_000],
  [7083.8, 150_000],
  [7083.2, 142_000],
  [7082.5, 90_000],
  [7081.7, 70_000],
  [7080.9, 65_000],
  [7080.1, 80_000],
  [7079.3, 60_000],
  [7078.4, 75_000],
  [7077.6, 68_000],
  [7076.7, 82_000],
  [7075.8, 59_000],
  [7074.9, 77_000],
  [7073.8, 55_000],
  [7072.9, 90_000],
  [7072.0, 64_000],
  [7071.0, 88_000],
  [7070.1, 71_000],
  [7069.2, 95_000],
  [7068.6, 60_000],
  [7067.5, 84_000],
  [7066.4, 99_000],
];
// Lệnh của bot: L1 3 bps 3,000 / 5,000; L2 8 bps 1,000 / 1,000; L3 18 bps 500 / 500 (giá giữa 7,086.60, làm tròn ra xa).
const MID = 7086.6;
const TICK = 0.1;
/** Như `plannedPrice` của web: bid làm tròn xuống, ask lên. */
const priceAt = (bps: number, side: "buy" | "sell") => {
  const raw = side === "buy" ? MID * (1 - bps / 10_000) : MID * (1 + bps / 10_000);
  const steps = side === "buy" ? Math.floor(raw / TICK) : Math.ceil(raw / TICK);
  return Number((steps * TICK).toFixed(1));
};
const childBps = (bps: number, n: number) =>
  n <= 1 ? [bps] : Array.from({ length: n }, (_, k) => bps - 1 + (2 * k) / (n - 1));
// Mức: L1 3 bps, 3 lệnh, 3,000 / 5,000, 20 refills / h; L2 8 bps, 2 lệnh, 1,000 / 1,000, 10 / h; L3 18 bps, 1 lệnh,
// 500 / 500, 5 / h (đang nghỉ vì đủ 5 lần khớp trong giờ, không có lệnh trên sổ).
const LEVELS = [
  { level: 1, bps: 3, orders: 3, bid: 3_000, ask: 5_000, refills: 20, filled: 7, paused: false },
  { level: 2, bps: 8, orders: 2, bid: 1_000, ask: 1_000, refills: 10, filled: 4, paused: false },
  { level: 3, bps: 18, orders: 1, bid: 500, ask: 500, refills: 5, filled: 5, paused: true },
];
const MINE: { level: number; k: number; side: "buy" | "sell"; price: number; usd: number }[] =
  LEVELS.filter((l) => !l.paused).flatMap((l) =>
    (["buy", "sell"] as const).flatMap((side) =>
      childBps(l.bps, l.orders).map((b, k0) => ({
        level: l.level,
        k: k0 + 1,
        side,
        price: priceAt(b, side),
        usd: (side === "buy" ? l.bid : l.ask) / l.orders,
      })),
    ),
  );
const bpsOf = (price: number) => (Math.abs(price - MID) / MID) * 10_000;

function book(withMine: boolean) {
  const side = (rows: [number, number][], s: "buy" | "sell") => {
    const all = new Map(rows.map(([p, u]) => [p, u]));
    if (withMine)
      for (const m of MINE.filter((x) => x.side === s))
        all.set(m.price, (all.get(m.price) ?? 0) + m.usd);
    return [...all.entries()]
      .sort(([a], [b]) => (s === "buy" ? b - a : a - b))
      .map(([price, usd]) => ({ price: price.toFixed(1), size: (usd / price).toFixed(10) }));
  };
  return {
    market: MARKET,
    at: Date.parse(NOW),
    bids: side(OTHERS_BIDS, "buy"),
    asks: side(OTHERS_ASKS, "sell"),
  };
}

/** Phần của sổ theo dải (đo trên sổ mẫu, gồm lệnh của bot). */
function share() {
  const bands = [
    ["b1", 0, 5],
    ["b2", 5, 10],
    ["b3", 10, 25],
  ] as const;
  return bands.flatMap(([band, lo, hi]) =>
    (["buy", "sell"] as const).map((s) => {
      const rows = s === "buy" ? OTHERS_BIDS : OTHERS_ASKS;
      const inBand = (p: number) => bpsOf(p) > lo && bpsOf(p) <= hi;
      const others = rows.filter(([p]) => inBand(p)).reduce((a, [, u]) => a + u, 0);
      const you = MINE.filter((m) => m.side === s && inBand(m.price)).reduce(
        (a, m) => a + m.usd,
        0,
      );
      const book = others + you;
      return {
        band,
        side: s,
        yourUsd: String(you),
        bookUsd: String(book),
        sharePct: book === 0 ? null : ((you / book) * 100).toFixed(4),
      };
    }),
  );
}

const RESUMES = new Date(Date.parse(NOW) + 42 * 60_000).toISOString();
const POOL_STATUS = {
  at: NOW,
  mid: String(MID),
  bookAt: NOW,
  stateAt: NOW,
  levels: LEVELS.flatMap((l) =>
    (["buy", "sell"] as const).map((side) => {
      const kids = MINE.filter((m) => m.level === l.level && m.side === side);
      const near = kids[0];
      const far = kids.at(-1);
      return {
        level: l.level,
        side,
        status: l.paused ? "paused_refill_cap" : "resting",
        resumesAt: l.paused ? RESUMES : null,
        orders: kids.length,
        ordersSet: l.orders,
        priceNear: near === undefined ? null : near.price.toFixed(1),
        priceFar: far === undefined ? null : far.price.toFixed(1),
        bpsNear: near === undefined ? null : bpsOf(near.price).toFixed(2),
        bpsFar: far === undefined ? null : bpsOf(far.price).toFixed(2),
        sizeUsd: String(kids.reduce((a, m) => a + m.usd, 0)),
        refillsLastHour: l.filled,
        refillCap: l.refills,
        // L2: bot chạy chưa đủ 24 giờ có mẫu → "last 6 h" dưới số %.
        inBandHours: l.level === 2 ? 6 : 24,
        children: kids.map((m) => ({
          index: m.k,
          price: m.price.toFixed(1),
          qty: (m.usd / m.price).toFixed(4),
          filled: "0",
          bps: bpsOf(m.price).toFixed(2),
          inBand: true,
        })),
        // L3 ask: chưa đủ 24 giờ dữ liệu → "Not available".
        inBand24hPct:
          l.level === 3 && side === "sell"
            ? null
            : l.level === 1
              ? "92.4"
              : l.level === 2
                ? "97.1"
                : "99.6",
      };
    }),
  ),
  closing: [],
  share: share(),
  inventory: "0.07",
  inventoryUsd: "496.06",
  maxInventoryUsd: "5000",
  volume: "1500",
  cost: "6.4",
  costBudget: "150",
};

const summary = (id: string, name: string, strategy: string, market: string, state: string) => ({
  id,
  name,
  strategy,
  market,
  engine: "perps",
  state,
  reasonCode: null,
  needsAttention: false,
  activeVersion: 1,
  netPnl: strategy === "pool_maker" ? "-6.42" : null,
  capital: null,
  capitalUnit: "quote",
  marketLabel: null,
  fills: strategy === "pool_maker" ? 14 : 0,
  waiting: null,
  mode: "live",
  venue: "ondo",
  createdAt: "2026-12-11T09:00:00.000Z",
  updatedAt: NOW,
});

const BOTS = [
  summary(POOL_ID, "Pool Bot", "pool_maker", MARKET, "running"),
  summary(MM_ID, "Market Making", "volume_maker", "DRAM-USD.P", "running"),
];

const CONFIG = {
  market: MARKET,
  leverage: 5,
  levels: [
    { bps: "3", bidUsd: "3000", askUsd: "5000", orders: 3, refillsPerHour: 20 },
    { bps: "8", bidUsd: "1000", askUsd: "1000", orders: 2, refillsPerHour: 10 },
    { bps: "18", bidUsd: "500", askUsd: "500", orders: 1, refillsPerHour: 5 },
  ],
  maxInventoryUsd: "5000",
  costBudget: "150",
  pullOnFastMoves: true,
  repriceBps: "1",
  refreshSeconds: 3,
  onStop: "close_inventory",
};

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ago = (sec: number) => new Date(Date.parse(NOW) - sec * 1000).toISOString();
const decision = (n: number, sec: number, d: string, why: string) => ({
  id: uuid(n),
  type: "decision",
  decision: d,
  why,
  result: null,
  outcome: null,
  order: null,
  entryTry: null,
  rejectCode: null,
  fillPrice: null,
  occurredAt: ago(sec),
});
const EVENTS = [
  decision(0, 2, "L3 paused", "L3 paused: 5 refills in the last hour. Resumes 10:42."),
  decision(
    1,
    4,
    "Rest levels",
    "Mid 7,086.60. L1: 3 orders at 2 / 3 / 4 bps, L2: 2 orders at 7 / 9 bps, both sides. L3 paused.",
  ),
  decision(2, 95, "Requote", "Mid moved 2.4 bps. Levels moved to stay at 3 / 8 / 18 bps."),
  decision(3, 410, "Pull quotes", "Price moved 6 ticks in 2 s. All levels cancelled for 5 s."),
  decision(
    4,
    640,
    "Reduce inventory",
    "Long 0.07 US500 after an L1 bid fill. Ask sizes kept, bid sizes cut.",
  ),
];

const FILLS = [
  { n: 11, sec: 660, side: "buy", price: "7084.4", size: "0.0705", close: false },
  { n: 12, sec: 1800, side: "sell", price: "7091.0", size: "0.0706", close: true },
  { n: 13, sec: 2400, side: "buy", price: "7083.9", size: "0.0706", close: false },
].map((f) => ({
  id: uuid(f.n),
  filledAt: ago(f.sec),
  side: f.side,
  price: f.price,
  size: f.size,
  value: (Number(f.price) * Number(f.size)).toFixed(2),
  fee: (Number(f.price) * Number(f.size) * 0.0002).toFixed(4),
  liquidity: "maker",
  close: f.close,
}));

const ORDERS = MINE.map((m, i) => ({
  id: uuid(100 + i),
  botId: POOL_ID,
  // clOrdID thật là hash (`clOrdId` của strategies): nhãn L1·2 lấy từ lệnh con của `/bots/:id/pool` theo phía + giá.
  clOrdId: `d1a2b3c-1-${String(1000 + i)}-0`,
  market: MARKET,
  side: m.side,
  type: "limit",
  price: m.price.toFixed(1),
  size: (m.usd / m.price).toFixed(8),
  filledSize: "0",
  status: "open",
  rejectCode: null,
  rejectMessage: null,
  submittedAt: ago(4),
}));

const MARKETS = [
  [MARKET, "1.1", "830000", "111000", "7086.6", "0.1", null],
  [
    "DRAM-USD.P",
    "3.1",
    "84000",
    "79000",
    "41.27",
    "0.01",
    { botId: MM_ID, mine: true, name: "Market Making" },
  ],
  ["NDX-USD.P", "1.4", "412000", "198000", "25210.4", "0.1", null],
  ["NVDA-USD.P", null, null, null, null, null, null],
].map(([market, spreadBps, bidDepth, askDepth, last, tickSize, takenBy]) => ({
  market,
  disabled: false,
  maxLeverage: "20",
  last,
  tickSize,
  spreadBps,
  bidDepth,
  askDepth,
  takenBy,
}));

async function routes(page: Page, baseURL: string | undefined, withMine: boolean) {
  await page
    .context()
    .addCookies([{ name: "drift_session", value: "x", url: baseURL ?? "http://127.0.0.1" }]);
  await page.route("**/api/**", async (r) => {
    const p = new URL(r.request().url()).pathname;
    const method = r.request().method();
    const json = (body: unknown, status = 200) =>
      r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (p === "/api/v1/team/venues/ondo/key")
      return json({
        keys: [
          {
            environment: "mainnet",
            last4: "4f2a",
            scopes: ["trade"],
            whitelistedIps: ["192.0.2.10"],
            connectedAt: NOW,
          },
        ],
      });
    if (p === "/api/v1/team/venues/ondo/markets") return json({ items: MARKETS });
    if (p === `/api/v1/team/venues/ondo/markets/${encodeURIComponent(MARKET)}/orderbook`)
      return json(book(withMine));
    if (p === "/api/v1/features")
      return json({
        volumeMaker: true,
        volumeFarm: true,
        aiDesk: true,
        ondoTeam: true,
        poolTeam: true,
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
    if (p === "/api/v1/bots/checks" && method === "POST")
      return json({
        allOk: true,
        checks: [
          { key: "api_key", ok: true, detail: null },
          { key: "min_size", ok: true, detail: null },
          { key: "risk_limits", ok: true, detail: null },
          { key: "fresh_price", ok: true, detail: NOW },
        ],
      });
    if (p === "/api/v1/bots") return json({ items: BOTS });
    if (p === "/api/v1/orders")
      return json({
        items: ORDERS,
        counts: {
          open: ORDERS.length,
          partiallyFilled: 0,
          filledToday: 3,
          rejectedToday: 0,
          lastRejectCode: null,
          lastRejectMessage: null,
          total: ORDERS.length,
        },
      });
    if (p === `/api/v1/bots/${POOL_ID}/fills`)
      return json({ items: FILLS, page: 1, pageSize: 10, total: FILLS.length });
    if (p === `/api/v1/bots/${POOL_ID}/pool`) return json({ pool: POOL_STATUS });
    if (p === `/api/v1/bots/${POOL_ID}`)
      return json({
        bot: BOTS[0],
        versions: [
          {
            id: "44444444-4444-4444-8444-444444444444",
            version: 1,
            config: CONFIG,
            paramSource: "manual",
            status: "active",
            appliedAt: "2026-12-11T09:00:00.000Z",
            createdAt: "2026-12-11T09:00:00.000Z",
          },
        ],
        events: EVENTS,
        openOrders: ORDERS.length,
        serverTime: NOW,
        runningSince: "2026-12-11T09:00:00.000Z",
        volumeMaker: {
          volume: "1500",
          volumeTarget: null,
          cost: "6.4",
          costBudget: "150",
          costPerMillion: null,
          makerSharePct: "100",
          inventory: "0.07",
          selfTradeBlocked: 0,
          sodexFees: "0.30",
          builderFees: "0",
          pricePnl: "-5.46",
          openPnl: "-0.66",
          funding: "0",
        },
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
  const dir = process.env.POOL_SHOTS;
  if (dir !== undefined && dir !== "")
    await page.screenshot({
      path: `${dir}/${name}-${narrow ? "390" : project.replace(/^w/, "")}.png`,
      fullPage: true,
    });
}

for (const narrow of [false, true]) {
  const at = narrow ? " at 390" : "";

  test(`New Pool Bot on Ondo Perps${at}: levels on the book, no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL, false);
    await page.goto("/bots/new/pool_maker");
    await expect(page.getByText("••4f2a")).toBeVisible();
    await page
      .getByRole("button", { name: `Use ${MARKET}` })
      .first()
      .click();
    // Bid / Ask USD và Refills / hour không điền sẵn (PM review #762): chưa có cỡ thì chưa có lệnh nào trên sổ xem trước.
    for (const l of LEVELS)
      for (const f of ["Bid, USD", "Ask, USD", "Refills / hour"])
        await expect(page.locator(`[data-level="l${String(l.level)}"]`).getByLabel(f)).toHaveValue(
          "",
        );
    await expect(
      page
        .getByRole("region", { name: "Where your levels sit" })
        .getByText("YOU", { exact: true })
        .filter({ visible: true }),
    ).toHaveCount(0);
    for (const l of LEVELS) {
      const card = page.locator(`[data-level="l${String(l.level)}"]`);
      await card.getByLabel("Bid, USD").fill(String(l.bid));
      await card.getByLabel("Ask, USD").fill(String(l.ask));
      await card.getByLabel("Refills / hour").fill(String(l.refills));
    }
    const preview = page.getByRole("region", { name: "Where your levels sit" });
    await expect(preview.getByText("L1").filter({ visible: true }).first()).toBeVisible();
    await expect(preview.getByText("YOU", { exact: true }).filter({ visible: true })).toHaveCount(
      12,
    );
    await expect(page.getByText("Above Ondo Perps minimum")).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "p3-new", narrow, info.project.name);
    // Kiểm hợp lệ: lệnh con ra ngoài dải, và quá 10 lệnh mỗi phía.
    const l1 = page.locator('[data-level="l1"]');
    await l1.getByLabel("Mid ± bps").fill("5");
    await expect(l1.getByRole("alert")).toContainText("outside 0–5 bps");
    await l1.getByLabel("Mid ± bps").fill("3");
    await l1.getByLabel("Orders").fill("5");
    await page.locator('[data-level="l2"]').getByLabel("Orders").fill("5");
    await expect(page.getByText("11 orders per side. The most is 10")).toBeVisible();
  });

  test(`Trading Agent for a Pool Bot${at}: YOU on every child order, no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL, true);
    await page.goto(`/agent/${POOL_ID}`);
    await expect(page.getByRole("heading", { name: "Levels now" })).toBeVisible();
    await expect(
      page
        .getByRole("region", { name: "Live quotes" })
        .getByText("YOU", { exact: true })
        .filter({ visible: true }),
    ).toHaveCount(10);
    await expect(page.getByText("Paused · refill cap").first()).toBeVisible();
    const quotes = page.getByRole("region", { name: "Live quotes" });
    await expect(quotes.getByText("L1·2").filter({ visible: true }).first()).toBeVisible();
    // Ô của Market Making không hợp với Pool Bot thì ẩn; Inventory có đơn vị; In band chưa đủ 24 giờ ghi số giờ đo.
    await expect(page.getByText("Quotes blocked as self-trades")).toHaveCount(0);
    await expect(page.getByText("0.07 US500 · 496 USD")).toBeVisible();
    await expect(page.getByText("last 6 h").first()).toBeVisible();
    await expect(page.getByText("check on Ondo Perps").first()).toBeVisible();
    if (!narrow && info.project.name === "w1440") {
      // 1440: bảng "Levels now" vừa thẻ. Hẹp hơn thì cuộn ngang trong thẻ như bảng Fills (trang không cuộn ngang).
      const inner = await page
        .getByRole("region", { name: "Levels now" })
        .locator(".overflow-x-auto")
        .first()
        .evaluate((el) => el.scrollWidth - el.clientWidth);
      expect.soft(inner, "Levels now table fits its card").toBeLessThanOrEqual(0);
    }
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "p3-agent", narrow, info.project.name);
  });
}
