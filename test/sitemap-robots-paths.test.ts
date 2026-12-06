import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import robots from "../app/robots";
import sitemap from "../app/sitemap";

// ST-4724: crawlers were pointed at /design/socratic-trade, a page deleted in
// July 2026, because nothing checked the advertised paths against the tree.

const APP_DIR = join(process.cwd(), "app");

/** A sitemap URL or robots path is real only when its app folder exists. */
function appFolderFor(pathname: string): string {
  return join(APP_DIR, pathname === "/" ? "." : pathname);
}

describe("crawler metadata paths exist (ST-4724)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("every sitemap URL has a matching folder under app/", () => {
    vi.stubEnv("LANDING_PAGE_ENABLED", "");
    for (const entry of sitemap()) {
      expect(existsSync(appFolderFor(new URL(entry.url).pathname)), entry.url).toBe(true);
    }
  });

  it("every robots allow entry has a matching folder under app/", () => {
    vi.stubEnv("NEXT_PUBLIC_ALLOW_INDEXING", "true");
    const rules = robots().rules;
    const allow = (Array.isArray(rules) ? rules : [rules]).find((rule) => rule.userAgent === "*")?.allow ?? [];
    expect(allow.length).toBeGreaterThan(0);
    for (const path of allow) {
      expect(existsSync(appFolderFor(path)), path).toBe(true);
    }
    expect(allow).not.toContain("/design/socratic-trade");
  });
});
