import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyVersionedMigrations, deleteInternalSetting, getDb, getInternalSetting, setInternalSetting } from "../src/lib/db";
import { fetchInsiderBulkFilings, insiderBulkQuarterKeys, insiderBulkZipUrls } from "../src/lib/web-sources/insider-bulk";
import {
  insiderBulkRefreshMs,
  insiderBulkSkipQuarterKeys
} from "../src/lib/web-sources/sec";

// 2026-12-17: current quarter 2026q4; now-90d = 2026-09-18 -> 2026q3.
const NOW = Date.parse("2026-12-17T18:00:00.000Z");

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-insider-bulk-cadence-${randomUUID()}.db`)}`;
  applyVersionedMigrations(getDb());
});

beforeEach(() => {
  // Drop every per-quarter bulk marker (this quarter, prior, and neighbors).
  for (const ms of [NOW, NOW + 100 * 24 * 60 * 60_000, NOW - 100 * 24 * 60 * 60_000]) {
    for (const key of insiderBulkQuarterKeys(ms)) {
      deleteInternalSetting(`webSource:insider:bulkLoaded:${key}`);
    }
  }
  delete process.env.WEB_SOURCE_INSIDER_BULK_REFRESH_MS;
});

afterEach(() => vi.unstubAllGlobals());

describe("insider bulk ZIP quarterly cadence", () => {
  it("derives the natural quarter keys for a date", () => {
    expect(insiderBulkQuarterKeys(NOW)).toEqual(["2026q4", "2026q3"]);
    expect(insiderBulkZipUrls("2026q4")[0]).toContain("insider-transactions-data-sets/2026q4_form345.zip");
  });

  it("skips nothing before any quarter has been loaded", () => {
    expect(insiderBulkSkipQuarterKeys(NOW)).toEqual([]);
  });

  it("skips the prior quarter permanently and the current quarter until the interval lapses", () => {
    setInternalSetting("webSource:insider:bulkLoaded:2026q3", new Date(NOW).toISOString());
    setInternalSetting("webSource:insider:bulkLoaded:2026q4", new Date(NOW).toISOString());
    expect(insiderBulkSkipQuarterKeys(NOW)).toEqual(["2026q3", "2026q4"]);

    // Current quarter marker older than the refresh interval: only the prior quarter skips.
    process.env.WEB_SOURCE_INSIDER_BULK_REFRESH_MS = String(7 * 24 * 60 * 60_000);
    const weekLater = NOW + 8 * 24 * 60 * 60_000;
    expect(insiderBulkSkipQuarterKeys(weekLater)).toEqual(["2026q3"]);

    // Current quarter marker fresh: it skips without re-downloading.
    setInternalSetting("webSource:insider:bulkLoaded:2026q4", new Date(weekLater).toISOString());
    expect(insiderBulkSkipQuarterKeys(weekLater)).toEqual(["2026q3", "2026q4"]);
  });

  it("defaults the current-quarter refresh interval to weekly", () => {
    expect(insiderBulkRefreshMs()).toBe(7 * 24 * 60 * 60_000);
    process.env.WEB_SOURCE_INSIDER_BULK_REFRESH_MS = String(3 * 24 * 60 * 60_000);
    expect(insiderBulkRefreshMs()).toBe(3 * 24 * 60 * 60_000);
  });

  it("fetchInsiderBulkFilings honors skipQuarterKeys and reports what it loaded", async () => {
    // A skip of both quarters performs no network fetch at all.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const skipped = await fetchInsiderBulkFilings(NOW, 90, { skipQuarterKeys: ["2026q4", "2026q3"] });
    expect(skipped).toMatchObject({ filings: [], currentQuarterLoaded: false, loadedQuarters: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    // With no skips the downloader runs; both candidate URLs fail (offline) so the
    // quarter stays unloaded and no loadedQuarter is reported.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 503 })));
    const none = await fetchInsiderBulkFilings(NOW, 90);
    expect(none.loadedQuarters).toEqual([]);
    expect(none.currentQuarterLoaded).toBe(false);
  });

  it("scrapeRecentForm4s stamps markers so the next daily refresh skips the ZIPs", async () => {
    // Mock the bulk downloader (the unit under test is the marker flow in sec.ts) and
    // the EDGAR atom feed (via global fetch returning an empty feed).
    const bulkMod = await import("../src/lib/web-sources/insider-bulk");
    const bulkSpy = vi.spyOn(bulkMod, "fetchInsiderBulkFilings").mockResolvedValue({
      filings: [],
      currentQuarterLoaded: true,
      loadedQuarters: ["2026q4", "2026q3"]
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response('<feed xmlns="http://www.w3.org/2005/Atom"></feed>', { status: 200 })));
    const { refreshInsider } = await import("../src/lib/web-sources/sec");
    await refreshInsider(NOW, true);
    expect(bulkSpy).toHaveBeenCalledWith(NOW, expect.anything(), { skipQuarterKeys: expect.anything() });
    expect(getInternalSetting<string>("webSource:insider:bulkLoaded:2026q4")).toBeTruthy();
    expect(getInternalSetting<string>("webSource:insider:bulkLoaded:2026q3")).toBeTruthy();

    // Second refresh inside the weekly interval: the caller passes BOTH keys as skips,
    // so the quarterly ZIPs are not re-downloaded.
    await refreshInsider(NOW + 24 * 60 * 60_000, true);
    expect(bulkSpy).toHaveBeenLastCalledWith(NOW + 24 * 60 * 60_000, expect.anything(), {
      skipQuarterKeys: expect.arrayContaining(["2026q4", "2026q3"])
    });
    bulkSpy.mockRestore();
  });
});
