import { expect, test } from "@playwright/test";

import { signUpConnectAnd2fa } from "../support/onboard";

// Tạm thời (#708): ảnh catalog cho PR. Không commit.
test("catalog screenshot", async ({ page }, info) => {
  await signUpConnectAnd2fa(page, info);
  await page.goto("/bots?tab=catalog");
  await expect(page.getByRole("link", { name: "Set up Spot Grid" })).toBeVisible();
  await page.waitForTimeout(1500);
  await page.screenshot({
    path: `/tmp/claude-501/s/898660175432/scratchpad/shots/catalog-${info.project.name}.png`,
    fullPage: true,
  });
  await page.goto("/bots/new/futures_grid");
  await expect(page).toHaveURL(/\/bots\?tab=catalog/);
  await page.goto("/");
  await page.screenshot({
    path: `/tmp/claude-501/s/898660175432/scratchpad/shots/landing-${info.project.name}.png`,
    fullPage: false,
  });
});
