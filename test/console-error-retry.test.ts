/** ST-4725 WC-08 — a failed load offers Retry, not a page reload.
 *
 *  The bug: the three Results cards (comparison, signal health, lookahead audit), the Audit
 *  Log row, the Decisions card and the Legal and Sharing failures each loaded once per mount,
 *  so their error message stayed until a full reload — which walks back through the brand
 *  intro and the first snapshot for what is usually a deploy restart or a flaky phone network.
 *
 *  The contract now: every one of those error states renders a small ghost "Retry" that bumps
 *  a reload tick in its own loader's effect dependencies, and the two "Reload to retry."
 *  strings are gone. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");

const RETRY_BTN = '<Btn size="sm" variant="ghost"';
const TICK = "setReloadTick((tick) => tick + 1)";

describe("every WC-08 error state offers a one-tap Retry", () => {
  it("the three Results cards each retry their own loader", () => {
    const source = read("app/console/results/page.tsx");
    // Three loaders, three ticks, three Retry buttons.
    expect(source.match(new RegExp(TICK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))?.length).toBe(3);
    expect(source.match(new RegExp(RETRY_BTN, "g"))?.length).toBe(3);
    for (const title of ["Comparison", "Signal Health", "Lookahead Audit"]) {
      // Each title renders several times (loading, error, ready); the error copy carries Retry.
      let at = source.indexOf(`<Card title="${title}"`);
      let sawRetry = false;
      while (at >= 0) {
        if (source.slice(at, at + 400).includes("Retry")) sawRetry = true;
        at = source.indexOf(`<Card title="${title}"`, at + 1);
      }
      expect(sawRetry, title).toBe(true);
    }
    // Each loader's effect re-runs on its tick.
    expect(source).toContain("}, [accountId, reloadTick]);");
    expect(source.match(/}, \[reloadTick\]\);/g)?.length).toBe(2);
    // The hook hands its retry up instead of exposing a setter.
    expect(source).toContain("retryComparison: () => setReloadTick((tick) => tick + 1)");
  });

  it("the audit log retries inside its error row", () => {
    const source = read("app/console/activity/audit-log.tsx");
    expect(source).toContain("}, [reloadTick]);");
    expect(source).toContain(TICK);
    expect(source).toContain("Retry");
  });

  it("the decisions card retries its load", () => {
    const source = read("app/console/decisions/page.tsx");
    expect(source).toContain("}, [load, reloadTick]);");
    expect(source).toContain(TICK);
    expect(source).toContain("Retry");
  });

  it("legal and sharing retry instead of asking for a reload", () => {
    for (const file of ["app/console/settings/legal.tsx", "app/console/settings/sharing.tsx"]) {
      const source = read(file);
      expect(source, file).toContain("}, [reloadTick]);");
      expect(source, file).toContain(TICK);
      expect(source, file).toContain("Retry");
    }
    // The reload instruction is gone from the console.
    expect(read("app/console/settings/legal.tsx") + read("app/console/settings/sharing.tsx")).not.toContain("Reload to retry");
  });
});
