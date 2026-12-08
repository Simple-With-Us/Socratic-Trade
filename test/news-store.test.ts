import { beforeEach, describe, expect, it } from "vitest";
import { getStreamedHeadlines, newsStoreSize, recordStreamedArticle } from "../src/lib/streams/news-store";

// The store is a module-level globalThis-pinned Map with no reset hook; each test uses
// unique symbols so entries from other tests/files don't cross-contaminate assertions.

describe("news-store symbol normalization", () => {
  it("stores and retrieves headlines for a plain symbol", () => {
    recordStreamedArticle(["ZZZPLAIN"], "Plain symbol headline", "id-1");
    expect(getStreamedHeadlines("ZZZPLAIN", 60_000)).toEqual(["Plain symbol headline"]);
  });

  it("converts Alpaca's dot-notation share-class symbol to our hyphenated format on write", () => {
    // Regression: the news WebSocket stream tags articles with Alpaca's own dot notation
    // (BRK.B). Before this fix the store keyed on the raw dot symbol while
    // AlpacaNewsEnrichmentProvider always looks up the hyphenated internal symbol (BRK-B),
    // so streamed headlines for share-class tickers could never be found.
    recordStreamedArticle(["ZZZ.B"], "Share-class headline", "id-2");
    expect(getStreamedHeadlines("ZZZ-B", 60_000)).toEqual(["Share-class headline"]);
    expect(getStreamedHeadlines("ZZZ.B", 60_000)).toBeUndefined();
  });

  it("returns undefined for a symbol with no recorded headlines", () => {
    expect(getStreamedHeadlines("ZZZNEVER", 60_000)).toBeUndefined();
  });

  it("tracks store size as symbols are recorded", () => {
    const before = newsStoreSize();
    recordStreamedArticle(["ZZZUNIQUE"], "Unique headline", "id-3");
    expect(newsStoreSize()).toBe(before + 1);
  });
});

describe("news-store staleness and dedup", () => {
  beforeEach(() => {
    recordStreamedArticle(["ZZZSTALE"], "Original headline", "id-stale-1");
  });

  it("treats headlines older than maxAgeMs as absent", () => {
    expect(getStreamedHeadlines("ZZZSTALE", -1)).toBeUndefined();
  });

  it("dedups repeated article ids for the same symbol", () => {
    recordStreamedArticle(["ZZZSTALE"], "Original headline", "id-stale-1");
    expect(getStreamedHeadlines("ZZZSTALE", 60_000)?.length).toBe(1);
  });
});

// BD-07 (ST-4726): the stream subscribes to the whole market and records every tagged ticker, and
// nothing ever removed an entry.  The map is capped on write; a read that finds an entry stale
// for its own window leaves the shared entry in place (Kody review of PR #5556).
describe("news-store eviction (BD-07)", () => {
  it("keeps a symbol's entry when a read finds it stale for that caller's window", () => {
    const symbol = "ZZZEVICT";
    recordStreamedArticle([symbol], "Soon stale headline", "id-evict-1");
    const withEntry = newsStoreSize();
    expect(withEntry).toBeGreaterThan(0);
    // A short-window reader sees nothing, but the shared entry survives: a longer-window
    // reader still serves the headline, and the dedup set survives with it, so a re-delivered
    // article is not re-added.
    expect(getStreamedHeadlines(symbol, -1)).toBeUndefined();
    expect(newsStoreSize()).toBe(withEntry);
    expect(getStreamedHeadlines(symbol, 60_000)).toEqual(["Soon stale headline"]);
    recordStreamedArticle([symbol], "Soon stale headline", "id-evict-1");
    expect(getStreamedHeadlines(symbol, 60_000)?.length).toBe(1);
  });

  it("caps the map at 500 entries by dropping the oldest-updated symbols", () => {
    const before = newsStoreSize();
    for (let i = 0; i < 520; i++) {
      recordStreamedArticle([`ZZZBULK${String(i).padStart(3, "0")}`], `Bulk headline ${i}`, `id-bulk-${i}`);
    }
    expect(newsStoreSize()).toBeLessThanOrEqual(before + 500);
    // The oldest bulk symbols were the ones dropped.
    expect(getStreamedHeadlines("ZZZBULK000", 60_000)).toBeUndefined();
    expect(getStreamedHeadlines("ZZZBULK519", 60_000)).toBeDefined();
  });
});
