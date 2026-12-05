import { expect, test, type Page } from "@playwright/test";
import { installPlaywrightAdminSession } from "./playwright-session";

async function setupDeterministicPage(page: Page): Promise<void> {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, (route) => route.abort());
}

async function freezeMotion(page: Page): Promise<void> {
  await page.addStyleTag({
    content: [
      "*, *::before, *::after {",
      "  animation: none !important;",
      "  transition: none !important;",
      "  caret-color: transparent !important;",
      "}",
      "html { scroll-behavior: auto !important; }",
    ].join("\n"),
  });
}

test("admin enrichment coverage retired lanes footnote", async ({ page, context }) => {
  await installPlaywrightAdminSession(context);
  await setupDeterministicPage(page);
  await page.route("**/api/admin/enrichment-coverage**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        available: true,
        history: [],
        report: {
          asOf: "2026-10-15T12:00:00.000Z",
          symbolCount: 2,
          retiredLaneFields: [
            "congressTradesQuiver",
            "insiderTradesQuiver",
            "govContractsQuiver",
            "lobbyingQuiver",
            "patentsQuiver"
          ],
          fields: [
            {
              field: "peRatio",
              filledCount: 2,
              totalSymbols: 2,
              fillRate: 1,
              winningSources: { "yahoo-finance": 2 },
              mostFrequentSource: "yahoo-finance",
              missingSymbols: []
            }
          ],
          missingFields: ["eps"],
          partialFields: [],
          sourceWinTotals: { "yahoo-finance": 2 },
          providerFailures: [],
          contributingSources: ["yahoo-finance"],
          headlines: {
            field: "headlines",
            filledCount: 1,
            totalSymbols: 2,
            fillRate: 0.5,
            winningSources: { "alpaca-news": 1 },
            mostFrequentSource: "alpaca-news",
            missingSymbols: ["MSFT"]
          }
        }
      })
    });
  });

  await page.goto("/admin/enrichment-coverage", { waitUntil: "domcontentloaded" });
  const footnote = page.getByTestId("enrichment-coverage-retired-lanes");
  await expect(footnote).toBeVisible({ timeout: 30_000 });
  await expect(footnote).toContainText("congressTradesQuiver");
  await freezeMotion(page);
  await expect(footnote).toHaveScreenshot("enrichment-coverage-retired-lanes-footnote.png", {
    animations: "disabled",
    maxDiffPixelRatio: 0.01
  });
});

test("admin navigation drawer traps focus and closes on Escape", async ({ page, context }) => {
  await installPlaywrightAdminSession(context);
  await setupDeterministicPage(page);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/admin/enrichment-coverage", { waitUntil: "domcontentloaded" });

  const toggle = page.getByRole("button", { name: "Toggle admin navigation" });
  await toggle.click();

  const drawer = page.getByRole("dialog", { name: "Admin navigation" });
  await expect(drawer).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");

  // Focus starts inside the drawer, and Tab keeps cycling through the drawer's links.
  const focusIsInsideDrawer = () =>
    page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
  await expect.poll(focusIsInsideDrawer).toBe(true);
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press("Tab");
    expect(await focusIsInsideDrawer(), `focus left the drawer on Tab ${i + 1}`).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
});

test("admin data catalog names its search field", async ({ page, context }) => {
  await installPlaywrightAdminSession(context);
  await setupDeterministicPage(page);
  await page.goto("/admin/data-catalog", { waitUntil: "domcontentloaded" });

  await expect(page.getByRole("searchbox", { name: "Filter fields" })).toBeVisible({ timeout: 30_000 });
  // ST-4724: the tab names the page (a page title renders bare here, without
  // the root template's suffix) and the outline starts at one h1.
  await expect(page).toHaveTitle("Data Catalog");
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
});

test("an admin page error keeps the admin rail and links back into admin", async ({ page, context }) => {
  await installPlaywrightAdminSession(context);
  await setupDeterministicPage(page);
  await page.goto("/admin/enrichment-coverage", { waitUntil: "domcontentloaded" });
  const rail = page.locator('aside[aria-label="Admin navigation"]');
  await expect(rail).toBeVisible({ timeout: 30_000 });

  // A failed client chunk on the next navigation throws inside React, which the
  // admin error boundary catches without unmounting the shell around it.
  await page.route("**/_next/static/chunks/**", (route) => route.abort());
  await page.getByRole("link", { name: "Server Stats" }).click();

  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText("Something Went Wrong", { timeout: 30_000 });
  await expect(heading).toBeFocused();
  await expect(page.getByRole("link", { name: "Back to Admin" })).toHaveAttribute("href", "/admin");
  await expect(rail).toBeVisible();
});
