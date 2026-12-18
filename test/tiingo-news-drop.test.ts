import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TiingoEnrichmentProvider, clearEnrichmentCache } from "../src/lib/data-providers";
import { resetProviderQuotaState } from "../src/lib/provider-rate-limit";

/**
 * Tiingo news-drop default (improvement report item 4, Dec 2026 cascade pass):
 * /tiingo/news 403s on the free key and burns a third of the 50/hr budget for zero usable rows,
 * so dropping the news sub-call is now the DEFAULT (TIINGO_DROP_NEWS=off restores it). Every
 * behavior here fails without the change: unset env used to mean "fetch news".
 */
describe("TiingoEnrichmentProvider news-drop default (report item 4)", () => {
  const originalDropNews = process.env.TIINGO_DROP_NEWS;
  const originalDb = process.env.DATABASE_URL;

  beforeAll(() => {
    process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-tiingo-news-drop-${randomUUID()}.db`)}`;
    process.env.API_CIRCUIT_BREAKER_DISABLED = "1";
    // This file tests request COUNTS, not pacing.
    process.env.PROVIDER_RATE_LIMIT_DISABLED = "1";
  });

  beforeEach(() => {
    clearEnrichmentCache();
    resetProviderQuotaState("tiingo");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalDropNews !== undefined) process.env.TIINGO_DROP_NEWS = originalDropNews;
    else delete process.env.TIINGO_DROP_NEWS;
    if (originalDb !== undefined) process.env.DATABASE_URL = originalDb;
  });

  function fetchStub(): { urls: string[] } {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = typeof input === "string" ? input : String((input as Request).url ?? input);
      urls.push(url);
      if (url.includes("/iex/")) return new Response(JSON.stringify([{ last: 100.5, volume: 1000 }]), { status: 200 });
      if (url.includes("/tiingo/daily/")) {
        return new Response(JSON.stringify({ symbol: "AAPL", name: "APPLE INC" }), { status: 200 });
      }
      if (url.includes("/tiingo/news")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({}), { status: 404 });
    });
    return { urls };
  }

  it("DEFAULT: no TIINGO_DROP_NEWS env → the /tiingo/news call is dropped (2 calls/symbol, not 3)", async () => {
    delete process.env.TIINGO_DROP_NEWS;
    const { urls } = fetchStub();
    const provider = new TiingoEnrichmentProvider("test-key");
    await provider.enrich(["AAPL"]);
    expect(urls.some((u) => u.includes("/iex/aapl"))).toBe(true);
    expect(urls.some((u) => u.includes("/tiingo/daily/aapl"))).toBe(true);
    // The free-key news endpoint 403s and burned 1/3 of the 50/hr budget — it must not fire by default.
    expect(urls.some((u) => u.includes("/tiingo/news"))).toBe(false);
    expect(urls).toHaveLength(2);
  });

  it("empty-string TIINGO_DROP_NEWS counts as unset (default drop, not an accidental opt-in)", async () => {
    process.env.TIINGO_DROP_NEWS = "";
    const { urls } = fetchStub();
    const provider = new TiingoEnrichmentProvider("test-key");
    await provider.enrich(["AAPL"]);
    expect(urls.some((u) => u.includes("/tiingo/news"))).toBe(false);
  });

  it("TIINGO_DROP_NEWS=off restores the news sub-call (explicit opt-out keeps the flag's original semantics)", async () => {
    process.env.TIINGO_DROP_NEWS = "off";
    const { urls } = fetchStub();
    const provider = new TiingoEnrichmentProvider("test-key");
    await provider.enrich(["AAPL"]);
    expect(urls.some((u) => u.includes("/tiingo/news"))).toBe(true);
    expect(urls).toHaveLength(3);
  });

  it("the dropped mode still fills the price/meta fields from iex+daily (news was additive, not load-bearing)", async () => {
    delete process.env.TIINGO_DROP_NEWS;
    fetchStub();
    const provider = new TiingoEnrichmentProvider("test-key");
    const res = await provider.enrich(["AAPL"]);
    expect(res.AAPL?.price).toBeCloseTo(100.5, 2);
    expect(res.AAPL?.companyName).toBe("APPLE INC");
    expect(res.AAPL?.headlines).toBeUndefined();
    expect(res.AAPL?.sentiment).toBeUndefined();
  });
});
