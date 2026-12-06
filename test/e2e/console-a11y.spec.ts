import { expect, test } from "@playwright/test";

test("console has a skip link and main landmark", async ({ page }) => {
  await page.goto("/console", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Socratic Trade").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("link", { name: "Skip to content" })).toHaveAttribute("href", "#console-main");
  await expect(page.locator("#console-main")).toHaveCount(1);
  await expect(page.getByRole("main")).toHaveCount(1);
});

test("login has a main landmark", async ({ page }) => {
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign In");

  // The Apple-only warning renders only when Apple is the configured provider;
  // when it is on screen its text must clear WCAG AA against the page background.
  const warning = page.getByText("Apple is your only sign-in method");
  if ((await warning.count()) > 0) {
    const ratio = await warning.evaluate((el) => {
      const channels = (color: string) => color.match(/\d+/g)!.slice(0, 3).map(Number);
      const luminance = ([r, g, b]: number[]) => {
        const srgb = (v: number) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
      };
      const fg = channels(getComputedStyle(el).color);
      let bg: number[] = [255, 255, 255];
      let node: Element | null = el;
      while (node) {
        const fill = getComputedStyle(node).backgroundColor;
        if (fill && fill !== "transparent" && !fill.startsWith("rgba(0, 0, 0, 0)")) {
          bg = channels(fill);
          break;
        }
        node = node.parentElement;
      }
      const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      return (light + 0.05) / (dark + 0.05);
    });
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  }
});

test("access-denied explains the not-admin reason and offers two named links", async ({ page }) => {
  await page.goto("/access-denied?reason=not-admin", { waitUntil: "domcontentloaded" });

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Access Denied");
  await expect(page.getByText(/limited to operators/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to Console" })).toHaveAttribute("href", "/console");
  await expect(page.getByRole("link", { name: "Switch Account" })).toHaveAttribute("href", "/logout");
});

test("access-denied keeps the allowlist copy for a not-allowlisted address", async ({ page }) => {
  await page.goto("/access-denied?reason=not-allowlisted", { waitUntil: "domcontentloaded" });

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Access Denied");
  await expect(page.getByText(/add your email to the allowlist/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Switch Account" })).toHaveAttribute("href", "/logout");
  await expect(page.getByRole("link", { name: "Request Access" })).toHaveAttribute("href", /^mailto:/);
  await expect(page.getByRole("link", { name: "Back to Console" })).toHaveCount(0);
});
