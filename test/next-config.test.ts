import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Next sends `X-Powered-By: Next.js <version>` on every response unless
 * `poweredByHeader: false` is set in next.config.mjs.<<GAP>> The config never
 * set it, so every production response advertised the framework for no
 * benefit (ST-4729).<<GAP>> The config cannot be imported here (tsconfig has
 * allowJs: false, and importing it would run the Sentry build wrapper), so
 * this pins the source the same way test/sentry-tunnel-middleware.test.ts
 * pins tunnelRoute.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(repoRoot, "next.config.mjs"), "utf8");

describe("next.config.mjs", () => {
  it("turns the X-Powered-By header off", () => {
    const key = source.match(/^\s*poweredByHeader:\s*(.+?),?\s*$/m);
    expect(key, "poweredByHeader is not set in next.config.mjs").not.toBeNull();
    expect(key?.[1]?.trim()).toBe("false");
  });

  it("sets it in the app config, not in a comment or the Sentry wrapper", () => {
    // Non-vacuity: the key must appear exactly once, inside the nextConfig
    // literal that withSentryConfig wraps, and not behind a line comment.
    const occurrences = source.match(/poweredByHeader/g) ?? [];
    expect(occurrences).toHaveLength(1);
    const appConfig = source.slice(
      source.indexOf("const nextConfig = {"),
      source.indexOf("export default withSentryConfig")
    );
    expect(appConfig).toMatch(/^\s*poweredByHeader:\s*false,\s*$/m);
    expect(appConfig).not.toMatch(/\/\/\s*poweredByHeader/);
  });
});
