import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * WR-01: the /welcome splash kept a transparent, full-viewport layer over the page
 * from the moment its backdrop dissolved until the fade ended, so the first tap on
 * "Sign In" only skipped the animation and the visitor had to tap again.
 *
 * A fresh Playwright context has an empty sessionStorage and the default motion
 * preference, so the intro plays.  The tap goes through `page.mouse` on purpose:
 * Playwright's `locator.click()` retries until the link is the hit target, which
 * would quietly wait out the very overlay this test is about.
 */

/** The splash overlay: the only aria-hidden div with a canvas as a direct child. */
const OVERLAY_SELECTOR = 'div[aria-hidden="true"]:has(> canvas)';

/** One real tap at the centre of `target`, whatever element sits on top of it. */
async function tapOnce(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
}

test("welcome splash stops taking the pointer once the page shows through", async ({ page }) => {
  await page.goto("/welcome", { waitUntil: "domcontentloaded" });
  const overlay = page.locator(OVERLAY_SELECTOR);
  // The splash is in the server HTML, so it is mounted before hydration runs.
  await expect(overlay).toHaveCount(1);

  // The backdrop dissolves at LIFT and fades over 0.9 s; wait for it to be clear.
  const backdrop = overlay.locator(":scope > div").first();
  await expect
    .poll(() => backdrop.evaluate((el) => getComputedStyle(el).opacity), { timeout: 30_000 })
    .toBe("0");
  // The page is visible now, so the overlay must let the pointer through to it.
  await expect(overlay).toHaveCSS("pointer-events", "none");

  // One tap on the call to action has to land on the link, not on the overlay.
  await tapOnce(page, page.getByRole("link", { name: "Sign In", exact: true }));
  await expect(page).toHaveURL(/\/login$/);
});
