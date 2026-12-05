import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// BD-07 (ST-4726): groupedBarsCache and newsCache were only ever cleared by the test helper, so each
// expired entry — a full-market bar array for grouped bars — stayed in memory forever.   A stale
// hit now deletes the entry and the next call refetches.

beforeEach(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `massive-cache-bd07-${randomUUID()}.db`)}`;
  process.env.MASSIVE_API_KEY = "massive-bd07-test-key";
  const { clearMassiveRestBudgetForTests, clearMassiveTierClampCacheForTests } = await import(
    "../src/lib/market-signals/massive"
  );
  clearMassiveRestBudgetForTests();
  clearMassiveTierClampCacheForTests();
  const { resetApiCircuitBreaker } = await import("../src/lib/api-circuit-breaker");
  resetApiCircuitBreaker();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.MASSIVE_API_KEY;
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
});
