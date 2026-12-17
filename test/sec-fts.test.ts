import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyVersionedMigrations, getDb } from "../src/lib/db";
import {
  buildEdgarFtsUrl,
  collectEdgarCatalystContext,
  edgarFtsCacheKey,
  edgarFtsTtlMs,
  parseEdgarFtsResponse,
  resetEdgarFtsCacheForTests,
  searchEdgarFilingsForSymbol
} from "../src/lib/web-sources/sec-fts";
import { getInternalSetting } from "../src/lib/db";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-sec-fts-${randomUUID()}.db`)}`;
  applyVersionedMigrations(getDb());
});

const NOW = Date.parse("2026-12-17T00:00:00.000Z");
const TICKER_CIK = { AAPL: "0000320193", C: "0000831001" };

beforeEach(() => {
  resetEdgarFtsCacheForTests("AAPL");
  resetEdgarFtsCacheForTests("C");
  resetEdgarFtsCacheForTests("ZZZZ");
  delete process.env.EDGAR_FTS_TTL_MS;
});

afterEach(() => vi.unstubAllGlobals());

// Real response shape captured live from efts.sec.gov/LATEST/search-index (2026-12-17),
// trimmed; the second entry carries a broken source so parse-level drops are proven.
const FTS_JSON = JSON.stringify({
  took: 343,
  hits: {
    total: { value: 43, relation: "eq" },
    hits: [
      {
        _index: "edgar_file",
        _id: "0001104659-26-136290:c-ex99d1.htm",
        _score: 9.4,
        _source: {
          ciks: ["0000831001"],
          display_names: ["CITIGROUP INC  (C, C-PN, C-PR)  (CIK 0000831001)"],
          root_forms: ["8-K"],
          file_date: "2026-12-10",
          form: "8-K",
          adsh: "0001104659-26-136290",
          file_type: "EX-99.1",
          file_description: "EX-99.1",
          items: ["5.02", "9.01"]
        }
      },
      {
        _index: "edgar_file",
        _id: "0001493152-26-055904:form8-k.htm",
        _source: { ciks: [], form: "", file_date: "", adsh: "" }
      }
    ]
  }
});

describe("EDGAR FTS URL builder", () => {
  it("scopes the query by CIK, forms, and the custom date window", () => {
    const url = buildEdgarFtsUrl({ q: "press release", ciks: ["0000320193"], forms: ["8-K"], startdt: "2026-12-03", enddt: "2026-12-17" });
    expect(url).toContain("efts.sec.gov/LATEST/search-index?q=press+release");
    expect(url).toContain("dateRange=custom");
    expect(url).toContain("ciks=0000320193");
    expect(url).toContain("forms=8-K");
    expect(url).toContain("startdt=2026-12-03");
    expect(url).toContain("enddt=2026-12-17");
  });
});

describe("EDGAR FTS response parser (live shape)", () => {
  it("extracts typed hits, drops malformed rows, and keeps the total", () => {
    const { total, hits } = parseEdgarFtsResponse(JSON.parse(FTS_JSON));
    expect(total).toBe(43);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      accession: "0001104659-26-136290",
      form: "8-K",
      fileType: "EX-99.1",
      fileDate: "2026-12-10",
      cik: "0000831001",
      description: "EX-99.1"
    });
    expect(hits[0].displayNames).toContain("CITIGROUP");
  });

  it("tolerates an empty or broken payload", () => {
    expect(parseEdgarFtsResponse({})).toEqual({ total: 0, hits: [] });
    expect(parseEdgarFtsResponse({ hits: { hits: "nope" } }).hits).toEqual([]);
  });
});

describe("searchEdgarFilingsForSymbol (cached, symbol-scoped)", () => {
  it("resolves the symbol's CIK, fetches, parses, and caches for 6h", async () => {
    const fetchText = vi.fn(async (_url: string) => FTS_JSON);
    const first = await searchEdgarFilingsForSymbol("AAPL", { tickerCik: TICKER_CIK, now: NOW, fetchText });
    expect(first).toBeDefined();
    expect(first!.hits).toHaveLength(1);
    expect(first!.cached).toBe(false);
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(fetchText.mock.calls[0][0]).toContain("ciks=0000320193");
    // Persisted in the settings KV under the deterministic content key.
    expect(getInternalSetting(edgarFtsCacheKey("AAPL", "press release", ["8-K"], 14))).toBeTruthy();

    // Second call inside the 6h TTL: served from cache, no second request.
    const second = await searchEdgarFilingsForSymbol("AAPL", { tickerCik: TICKER_CIK, now: NOW + 3600_000, fetchText });
    expect(second?.cached).toBe(true);
    expect(fetchText).toHaveBeenCalledTimes(1);

    // After the TTL: refetch.
    await searchEdgarFilingsForSymbol("AAPL", { tickerCik: TICKER_CIK, now: NOW + edgarFtsTtlMs() + 1000, fetchText });
    expect(fetchText).toHaveBeenCalledTimes(2);
  });

  it("returns undefined for a symbol with no CIK mapping (never fabricates)", async () => {
    const fetchText = vi.fn(async (_url: string) => FTS_JSON);
    const result = await searchEdgarFilingsForSymbol("ZZZZ", { tickerCik: TICKER_CIK, now: NOW, fetchText });
    expect(result).toBeUndefined();
    expect(fetchText).not.toHaveBeenCalled();
  });

  it("falls back to the cached copy when a refresh request fails", async () => {
    const good = vi.fn(async (_url: string) => FTS_JSON);
    await searchEdgarFilingsForSymbol("AAPL", { tickerCik: TICKER_CIK, now: NOW, fetchText: good });
    const bad = vi.fn(async (_url: string) => {
      throw new Error("efts down");
    });
    const result = await searchEdgarFilingsForSymbol("AAPL", { tickerCik: TICKER_CIK, now: NOW + edgarFtsTtlMs() + 1000, fetchText: bad });
    expect(result?.cached).toBe(true);
    expect(result?.hits).toHaveLength(1);
  });
});

describe("collectEdgarCatalystContext (bounded pool)", () => {
  it("returns entries only for symbols with hits and bounds the pool", async () => {
    const fetchText = vi.fn(async (url: string) => {
      // Only Citi's CIK has hits in the fixture; every other CIK returns an empty set.
      if (url.includes("ciks=0000831001")) return FTS_JSON;
      return JSON.stringify({ hits: { total: { value: 0 }, hits: [] } });
    });
    const many = Array.from({ length: 40 }, (_, i) => `SYM${i}`);
    const wideCikMap: Record<string, string> = { ...TICKER_CIK };
    for (const sym of many) wideCikMap[sym] = "0000000099";
    const out = await collectEdgarCatalystContext([...many, "AAPL", "C"], { tickerCik: wideCikMap, now: NOW, fetchText });
    // Pool is bounded to the first 25 symbols (SYM0..SYM24) — none of them is Citi,
    // so no hits anywhere, and AAPL/C never got searched (outside the bound).
    expect(Object.keys(out)).toHaveLength(0);
    expect(fetchText).toHaveBeenCalledTimes(25);
    const searched = fetchText.mock.calls.map((c) => String(c[0]));
    expect(searched.every((u) => u.includes("ciks=0000000099"))).toBe(true);

    // Inside the bound: Citi has hits, Apple does not.
    const two = await collectEdgarCatalystContext(["AAPL", "C"], { tickerCik: TICKER_CIK, now: NOW + 60_000, fetchText });
    expect(Object.keys(two)).toEqual(["C"]);
    expect(two.C.hits).toHaveLength(1);
  });
});
