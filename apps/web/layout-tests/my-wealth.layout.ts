import type { StockIndexPortfolioResponse, WealthMeResponse } from "@drift/shared";
import { expect, test, type Page } from "@playwright/test";

import { quote, wealthOk } from "../src/features/us-market/__tests__/fixtures";

// #634: Portfolio › My Wealth có Stock Index (bản phác wealth-v2 màn 12) không cuộn ngang ở 1024 / 1280 / 1440 (project)
// và 390; bảng look-through hiện đủ cột (Share) ở 1440 và cuộn trong khung riêng ở 390. Dữ liệu: một index đang chạy, một
// đang "Sell and stop", một đã dừng, và một quỹ Wealth có số cổ phần rất nhỏ. API giả (page.route).
// `MY_WEALTH_SHOTS=dir` thì lưu ảnh để đối chiếu.

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${String(n)}`;

const wealth = (): WealthMeResponse => {
  const base = wealthOk();
  if (base.status !== "ok") throw new Error("fixture");
  const [cxmt] = base.holdings;
  if (cxmt === undefined) throw new Error("fixture");
  return {
    ...base,
    holdings: [
      cxmt,
      {
        ...cxmt,
        fundId: "qqq",
        name: "QQQ FUND",
        shares: "0.004042",
        price: "520.1",
        marketValue: "2.1023",
        avgCost: "520.2",
        unrealizedPnl: "-0.0004",
        pnl24h: "-0.0004",
        quote: quote(),
      },
    ],
  };
};

const stock = (
  ticker: string,
  holding: string,
  targetPct: number,
  price: string,
): StockIndexPortfolioResponse["indexes"][number]["stocks"][number] => ({
  ticker,
  holding,
  targetPct,
  avgCost: price,
  costHeld: String(Number(holding) * Number(price)),
  price,
  value: String(Number(holding) * Number(price)),
});

const indexes = (): StockIndexPortfolioResponse => ({
  indexes: [
    {
      botId: ID(1),
      name: "GAFA",
      state: "running",
      selling: false,
      stocks: [
        stock("GOOGL", "0.05", 25, "275.37"),
        stock("AMZN", "0.049", 25, "254.32"),
        stock("META", "0.02", 25, "625.21"),
        stock("AAPL", "0.035", 25, "358.52"),
      ],
      value: "49.71",
      cost: "50",
      feesTotal: "0.05",
      result: "-0.29",
      nextAction: { type: "rebalance", threshold: 5 },
      cash: null,
      rules: null,
      lastRebalanceAt: null,
    },
    {
      botId: ID(2),
      name: "AI leaders",
      state: "stopping",
      selling: true,
      stocks: [
        stock("NVDA", "0.402", 30, "148.12"),
        stock("ANT", "0.541", 25, "91.73"),
        stock("MSFT", "0.092", 25, "493.34"),
        stock("GOOGL", "0.153", 20, "275.37"),
      ],
      value: "198.6",
      cost: "200",
      feesTotal: "0.07",
      result: "-1.4",
      nextAction: null,
      cash: null,
      rules: null,
      lastRebalanceAt: null,
    },
  ],
  stopped: [
    {
      botId: ID(3),
      name: "Chips",
      tickers: ["NVDA", "AMD", "TSM"],
      stoppedAt: "2026-11-30T05:00:00.000Z",
      holdingsAtStop: 3,
      stocks: [],
      cash: null,
      rules: null,
      lastRebalanceAt: null,
    },
  ],
  stocks: [
    ["NVDA", "NVIDIA", ["AI leaders"], "0.402", "148.12", "59.54", "149.2", "-0.43", 24],
    [
      "GOOGL",
      "Alphabet",
      ["GAFA", "AI leaders"],
      "0.203",
      "275.37",
      "55.9",
      "276.8",
      "-0.29",
      22.5,
    ],
    ["ANT", "Anthropic", ["AI leaders"], "0.541", "91.73", "49.63", "92.4", "-0.36", 20],
    ["MSFT", "Microsoft", ["AI leaders"], "0.092", "493.34", "45.39", "496.1", "-0.25", 18.3],
    ["AMZN", "Amazon", ["GAFA"], "0.049", "254.32", "12.46", "255.1", "-0.04", 5],
    ["META", "Meta", ["GAFA"], "0.004042", "625.21", "12.5", null, null, 5],
    ["AAPL", "Apple", ["GAFA"], "0.035", "358.52", "12.55", "359.9", "-0.0004", 5.1],
  ].map(([ticker, name, inIndexes, quantity, price, value, avgCost, result, sharePct]) => ({
    ticker: ticker as string,
    name: name as string,
    inIndexes: inIndexes as string[],
    quantity: quantity as string,
    price: price as string,
    value: value as string,
    avgCost: avgCost as string | null,
    result: result as string | null,
    sharePct: sharePct as number,
  })),
  activity: [],
  total: { value: "248.31", cost: "250", result: "-1.69", feesTotal: "0.12" },
});

async function mockApi(page: Page, baseURL: string | undefined) {
  await page
    .context()
    .addCookies([{ name: "drift_session", value: "x", url: baseURL ?? "http://127.0.0.1" }]);
  await page.route("**/api/**", async (r) => {
    const p = new URL(r.request().url()).pathname;
    const json = (body: unknown, status = 200) =>
      r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (p === "/api/v1/features")
      return json({
        volumeMaker: true,
        volumeFarm: true,
        aiDesk: true,
        adaptiveDca: false,
        signalResearch: true,
        usMarket: true,
        depthCapMarkets: [],
      });
    if (p === "/api/v1/me")
      return json({
        id: "00000000-0000-4000-8000-0000000000aa",
        email: "tester@drift.test",
        displayName: null,
        timezone: "UTC",
        numberFormat: "en-US",
        twoFactorEnabled: false,
        role: "user",
      });
    if (p === "/api/v1/sodex/connection") return json({ connection: null });
    if (p === "/api/v1/notifications") return json({ items: [], unread: 0 });
    if (p === "/api/v1/bots") return json({ items: [] });
    if (p === "/api/v1/wealth/me") return json(wealth());
    if (p === "/api/v1/portfolio/stock-indexes") return json(indexes());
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

for (const narrow of [false, true]) {
  test(`My Wealth with stock indexes${narrow ? " at 390" : ""}: no side scroll, all columns`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await mockApi(page, baseURL);
    await page.goto("/portfolio?tab=wealth");
    await page.getByRole("heading", { name: "Your stock indexes" }).waitFor();
    await page.getByText("QQQ FUND").first().waitFor();
    await expect(page.getByText("Selling…")).toBeVisible();
    await expect(page.getByText("Stopped indexes")).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);

    const table = page.getByRole("table", { name: "All stocks you hold through indexes" });
    const share = table.getByRole("columnheader", { name: "Share" });
    // Khung cuộn của bảng (thẻ cha gần nhất có overflow-x auto).
    const overflow = await table.evaluate((el) => {
      let box: HTMLElement | null = el.parentElement;
      while (box !== null && getComputedStyle(box).overflowX !== "auto") box = box.parentElement;
      return box === null ? null : box.scrollWidth - box.clientWidth;
    });
    if (!narrow && info.project.name !== "w1024") {
      // 1280 / 1440: đủ cột, không cuộn trong khung, cột Share nằm trọn trong khung nhìn.
      expect.soft(overflow, "look-through table fits its box").toBeLessThanOrEqual(0);
      await expect(share).toBeInViewport({ ratio: 1 });
    }
    const dir = process.env.MY_WEALTH_SHOTS;
    if (dir !== undefined && dir !== "")
      await page.screenshot({
        path: `${dir}/12-${narrow ? "390" : info.project.name}.png`,
        fullPage: true,
      });
  });
}
