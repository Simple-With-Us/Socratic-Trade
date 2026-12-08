import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// BD-07 (ST-4726): groupedBarsCache and newsCache were only ever cleared by the test helper, so each
// expired entry — a full-market bar array for grouped bars — stayed in memory forever.   A stale
// hit now deletes the entry and the next call refetches.

let originalDatabaseUrl: string | undefined;
let originalMassiveApiKey: string | undefined;
let originalMassiveRestMax: string | undefined;

beforeEach(async () => {
  originalDatabaseUrl = process.env.DATABASE_URL;
  originalMassiveApiKey = process.env.MASSIVE_API_KEY;
  originalMassiveRestMax = process.env.MASSIVE_REST_MAX_CALLS_PER_MINUTE; => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `massive-cache-bd07-${randomUUID()}.db`)}`;
  process.env.MASSIVE_API_KEY = "massive-bd07-test-key";
  const { clearMassiveRestBudgetForTests, clearMassiveTierClampCacheForTests } = await import(
    "../src/lib/market-signals/massive"
  );
  clearMassiveRestBudgetForTests();
  clearMassiveTierClampCacheForTests();
  const { resetApiCircuitBreaker } = await import("../src/lib/api-circuit-breaker");
  resetApiCircuitBreaker();
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // Restore every variable this file overrides, so nothing leaks into later tests (Kody review
  // of PR #5556).
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (originalMassiveApiKey === undefined) delete process.env.MASSIVE_API_KEY;
  else process.env.MASSIVE_API_KEY = originalMassiveApiKey; // scan:allow(restore of the test-fixture value this file overwrote; no real credential)
  if (originalMassiveRestMax === undefined) delete process.env.MASSIVE_REST_MAX_CALLS_PER_MINUTE;
  else process.env.MASSIVE_REST_MAX_CALLS_PER_MINUTE = originalMassiveRestMax;
});;
});

describe("massive cache eviction (BD-07)", () => {
  it("refetches grouped bars after the TTL lapses instead of serving a dead entry forever", async () => {
    let payload = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ status: "ok", results: [{ T: "AAPL", c: 100 + payload, v: 1_000 }] })
      }))
    );
    const { fetchGroupedBarsRest } = await import("../src/lib/market-signals/massive");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();

    const first = await fetchGroupedBarsRest("2026-12-03", "bd07-user");
    expect(first?.[0]?.close).toBe(100);
    // Inside the 30-minute TTL the cached entry is served without a second call.
    vi.setSystemTime(start + 10 * 60_000);
    expect((await fetchGroupedBarsRest("2026-12-03", "bd07-user"))?.length ?? 0).toBeGreaterThan(0);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);

    // Past the TTL the stale entry is gone and the next call refetches the new payload.
    payload = 1;
    vi.setSystemTime(start + 31 * 60_000);
    const refreshed = await fetchGroupedBarsRest("2026-12-03", "bd07-user");
    expect(refreshed?.[0]?.close).toBe(101);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2);
  });

  it("refetches news after its TTL lapses instead of serving a dead entry forever", async () => {
    let batch = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ results: [{ title: `headline ${batch}`, article_url: "https://example.com/a" }] })
      }))
    );
    const { fetchMassiveNews } = await import("../src/lib/market-signals/massive");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();

    expect((await fetchMassiveNews(8, "bd07-news-user"))[0]?.title).toBe("headline 0");
    vi.setSystemTime(start + 10 * 60_000);
    expect((await fetchMassiveNews(8, "bd07-news-user"))[0]?.title).toBe("headline 0");
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);

    batch = 1;
    vi.setSystemTime(start + 31 * 60_000);
    expect((await fetchMassiveNews(8, "bd07-news-user"))[0]?.title).toBe("headline 1");
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2);
  });

  it("drops an expired grouped-bars entry even when the refresh itself fails", async () => {
    let fail = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (fail) return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, json: async () => ({ status: "ok", results: [{ T: "AAPL", c: 100, v: 1_000 }] }) };
      })
    );
    const massive = await import("../src/lib/market-signals/massive");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();

    await massive.fetchGroupedBarsRest("2026-12-04", "bd07-drop-user");
    expect(massive.massiveCacheSizeForTests().groupedBars).toBe(1);

    // Past the TTL the refresh fails: the stale hit has already dropped the dead entry.
    fail = true;
    vi.setSystemTime(start + 31 * 60_000);
    expect(await massive.fetchGroupedBarsRest("2026-12-04", "bd07-drop-user")).toBeNull();
    expect(massive.massiveCacheSizeForTests().groupedBars).toBe(0);
  });

  it("drops an expired news entry even when the refresh itself fails", async () => {
    let fail = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (fail) return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, json: async () => ({ results: [{ title: "kept then dropped" }] }) };
      })
    );
    const massive = await import("../src/lib/market-signals/massive");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();

    await massive.fetchMassiveNews(8, "bd07-drop-news-user");
    expect(massive.massiveCacheSizeForTests().news).toBe(1);

    fail = true;
    vi.setSystemTime(start + 31 * 60_000);
    expect(await massive.fetchMassiveNews(8, "bd07-drop-news-user")).toEqual([]);
    expect(massive.massiveCacheSizeForTests().news).toBe(0);
  });

  // Kody finding on PR #5556: the BD-07 eviction ran BEFORE the REST-budget check, so a caller
  // arriving with the budget exhausted deleted the entry and then returned [] — the stale data
  // the budget fallback is supposed to serve was gone for every later caller too.
  it("serves stale headlines to budget-exhausted callers and keeps the entry across two calls", async () => {
    process.env.MASSIVE_REST_MAX_CALLS_PER_MINUTE = "1";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ results: [{ title: "kept through exhaustion" }] })
      }))
    );
    const massive = await import("../src/lib/market-signals/massive");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();

    // The one allowed refresh of this window caches the headlines.
    expect((await massive.fetchMassiveNews(8, "bd07-budget-user"))[0]?.title).toBe("kept through exhaustion");
    expect(massive.massiveCacheSizeForTests().news).toBe(1);

    // Past the TTL the old timestamp has left the rolling window; exhaust the fresh window's
    // single slot before any news caller arrives.
    vi.setSystemTime(start + 31 * 60_000);
    expect(massive.reserveMassiveRestCall(Date.now())).toBe(true);

    // Both budget-refused callers get the stale headlines, and the entry survives both.
    expect((await massive.fetchMassiveNews(8, "bd07-budget-user"))[0]?.title).toBe("kept through exhaustion");
    expect((await massive.fetchMassiveNews(8, "bd07-budget-user"))[0]?.title).toBe("kept through exhaustion");
    expect(massive.massiveCacheSizeForTests().news).toBe(1);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("keeps an expired grouped-bars entry when the budget refuses the refresh", async () => {
    process.env.MASSIVE_REST_MAX_CALLS_PER_MINUTE = "1";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ status: "ok", results: [{ T: "AAPL", c: 100, v: 1_000 }] })
      }))
    );
    const massive = await import("../src/lib/market-signals/massive");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();

    await massive.fetchGroupedBarsRest("2026-12-05", "bd07-budget-bars");
    expect(massive.massiveCacheSizeForTests().groupedBars).toBe(1);

    vi.setSystemTime(start + 31 * 60_000);
    expect(massive.reserveMassiveRestCall(Date.now())).toBe(true);
    // Budget refused: null either way, but the expired entry must stay for a later caller.
    expect(await massive.fetchGroupedBarsRest("2026-12-05", "bd07-budget-bars")).toBeNull();
    expect(massive.massiveCacheSizeForTests().groupedBars).toBe(1);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });
});
