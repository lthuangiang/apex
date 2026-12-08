import { expect, test, type Page } from "@playwright/test";

// #678 phần B (bản phác docs/mockups/ondo-team 02, 03, 04): tạo bot trên Ondo Perps (ô chọn Exchange, bảng market), nhãn sàn ở Strategy Lab và Trading Agent, thẻ bot Ondo ở Settings. Không cuộn ngang ở
// 1024 / 1280 / 1440 và 390. API DeskLabs giả (dữ liệu mẫu); không key thật. `ONDO_SHOTS=dir` thì lưu ảnh.

const NOW = "2026-12-08T03:00:00.000Z";
const MM_ID = "11111111-1111-4111-8111-111111111111";
const VB_ID = "21111111-1111-4111-8111-111111111111";
const SODEX_ID = "31111111-1111-4111-8111-111111111111";

const summary = (
  id: string,
  name: string,
  strategy: string,
  market: string,
  venue: "sodex" | "ondo",
  state: string,
) => ({
  id,
  name,
  strategy,
  market,
  engine: "perps",
  state,
  reasonCode: null,
  needsAttention: false,
  activeVersion: 1,
  netPnl: null,
  capital: null,
  capitalUnit: "quote",
  marketLabel: null,
  fills: 0,
  waiting: null,
  mode: "live",
  venue,
  createdAt: NOW,
  updatedAt: NOW,
});

const BOTS = [
  summary(SODEX_ID, "Market Making", "volume_maker", "ETH-USD", "sodex", "running"),
  summary(MM_ID, "Market Making", "volume_maker", "DRAM-USD.P", "ondo", "running"),
  summary(VB_ID, "Volume Builder", "volume_farm", "MSTR-USD.P", "ondo", "paused"),
];

const MARKETS = [
  ["DRAM-USD.P", "3.1", "84000", "79000", null],
  ["MSTR-USD.P", "2.4", "212000", "198000", { botId: VB_ID, mine: false, name: null }],
  ["SOXL-USD.P", "4.8", "61000", "58000", null],
  ["NVDA-USD.P", null, null, null, null],
].map(([market, spreadBps, bidDepth, askDepth, takenBy]) => ({
  market,
  disabled: false,
  maxLeverage: "10",
  spreadBps,
  bidDepth,
  askDepth,
  takenBy,
}));

async function routes(page: Page, baseURL: string | undefined) {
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
    if (p === "/api/v1/features")
      return json({ volumeMaker: true, volumeFarm: true, aiDesk: true, ondoTeam: true });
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
    const bot = BOTS.find((b) => p === `/api/v1/bots/${b.id}`);
    if (bot !== undefined)
      return json({
        bot,
        versions: [
          {
            id: "44444444-4444-4444-8444-444444444444",
            version: 1,
            config: { market: bot.market },
            paramSource: "manual",
            status: "active",
            appliedAt: NOW,
            createdAt: NOW,
          },
        ],
        events: [],
        openOrders: 0,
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
  const dir = process.env.ONDO_SHOTS;
  if (dir !== undefined && dir !== "")
    await page.screenshot({
      path: `${dir}/${name}-${narrow ? "390" : project}.png`,
      fullPage: true,
    });
}

for (const narrow of [false, true]) {
  const at = narrow ? " at 390" : "";

  test(`New Market Making bot on Ondo Perps${at}: no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto("/bots/new/volume_maker");
    await page.getByRole("radio", { name: "Ondo Perps · Team" }).click();
    await expect(page.getByText("••4f2a")).toBeVisible();
    await page.getByRole("button", { name: "Use DRAM-USD.P" }).first().click();
    await expect(
      page
        .getByTestId("ondo-markets")
        .getByText("Taken by a teammate")
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "ondo-03-new-mm", narrow, info.project.name);
  });

  test(`Strategy Lab with exchange badges${at}: no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto("/bots?tab=mine");
    await expect(page.locator("[data-venue=ondo]").first()).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "ondo-04-strategy-lab", narrow, info.project.name);
  });

  test(`Trading Agent for an Ondo bot${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto(`/agent/${MM_ID}`);
    await expect(page.getByText("check on Ondo Perps")).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "ondo-04b-agent", narrow, info.project.name);
  });

  test(`Settings › Ondo Perps bots card${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL);
    await page.goto("/settings?tab=ondo");
    await expect(page.getByRole("region", { name: "Ondo Perps bots" })).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "ondo-02-bots-card", narrow, info.project.name);
  });
}
