import { expect, test, type Page } from "@playwright/test";

// #678 phần A (bản phác docs/mockups/ondo-team 01, 02): Settings › Ondo Perps không làm trang cuộn ngang ở 1024 / 1280 /
// 1440 và 390. API DeskLabs giả; Key ID / Secret là chuỗi giả đúng định dạng. `ONDO_SHOTS=dir` thì lưu ảnh.

interface Key {
  environment: "mainnet" | "sandbox";
  last4: string;
  scopes: string[];
  whitelistedIps: string[] | null;
  connectedAt: string;
}

async function routes(page: Page, baseURL: string | undefined, keys: Key[]) {
  await page
    .context()
    .addCookies([{ name: "drift_session", value: "x", url: baseURL ?? "http://127.0.0.1" }]);
  await page.route("**/api/**", async (r) => {
    const p = new URL(r.request().url()).pathname;
    const json = (body: unknown, status = 200) =>
      r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (p === "/api/v1/team/venues/ondo/key") {
      if (r.request().method() === "POST")
        return json(
          {
            error: {
              code: "ONDO_KEY_SCOPE_INVALID",
              message: "refused",
              details: { reason: "transfer_scope" },
              traceId: "t",
            },
          },
          422,
        );
      return json({ keys });
    }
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
    if (p === "/api/v1/bots") return json({ items: [] });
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

const key = (whitelistedIps: string[] | null): Key => ({
  environment: "mainnet",
  last4: "4f2a",
  scopes: ["trade"],
  whitelistedIps,
  connectedAt: "2026-12-08T03:00:00.000Z",
});

for (const narrow of [false, true]) {
  const at = narrow ? " at 390" : "";

  test(`Ondo Perps add key, key refused${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL, []);
    await page.goto("/settings?tab=ondo");
    await page.getByLabel("Key ID").fill("ondoKeyId_layoutTestOnly4f2a");
    await page.getByLabel("Secret").fill("ondoApiSecret_layoutTestOnlyNotReal");
    await page.getByRole("button", { name: "Check and save key" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "This key can transfer funds" }),
    ).toBeVisible();
    await expect(page.getByLabel("Secret")).toHaveValue("");
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "ondo-01", narrow, info.project.name);
  });

  test(`Ondo Perps connected${at}: no side scroll`, async ({ page, baseURL }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL, [key(["192.0.2.10"])]);
    await page.goto("/settings?tab=ondo");
    await page.getByText("••4f2a").waitFor();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "ondo-02", narrow, info.project.name);
  });

  test(`Ondo Perps connected without IP whitelist${at}: no side scroll`, async ({
    page,
    baseURL,
  }, info) => {
    if (narrow) await page.setViewportSize({ width: 390, height: 844 });
    await routes(page, baseURL, [key([])]);
    await page.goto("/settings?tab=ondo");
    await expect(
      page.getByRole("alert").filter({ hasText: "No IP whitelist on this key." }),
    ).toBeVisible();
    expect.soft(await sideScroll(page), "page does not scroll sideways").toBeLessThanOrEqual(0);
    await shot(page, "ondo-02b", narrow, info.project.name);
  });
}
