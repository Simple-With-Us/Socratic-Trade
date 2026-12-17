import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { applyVersionedMigrations, getDb } from "../src/lib/db";
import {
  BACKFILL_CORE_FIELDS,
  centralTimeParts,
  fundamentalsBackfillNightKey,
  isFundamentalsBackfillDue,
  isFundamentalsBackfillWindow,
  isSymbolFundamentalsFresh,
  noteFundamentalsBackfillFailure,
  resetFundamentalsBackfillStateForTests,
  runFundamentalsBackfill
} from "../src/lib/fundamentals-backfill";
import { getSymbolFieldLatest, upsertSymbolFieldLatest } from "../src/lib/db-fundamentals";

// Fixed instants. December 2026 is CST (UTC-6): 20:00 CT == 02:00 UTC next day,
// 08:00 CT == 14:00 UTC. Window under test: 20:00-08:00 CT (the default).
const NIGHT_START_UTC = Date.parse("2026-12-17T02:00:00.000Z"); // 20:00 CT Dec 16
const NIGHT_MORNING_UTC = Date.parse("2026-12-18T13:00:00.000Z"); // 07:00 CT Dec 18
const DAY_UTC = Date.parse("2026-12-17T18:00:00.000Z"); // 12:00 CT Dec 17

const fetchYahoo = vi.fn(async (_symbol: string): Promise<Record<string, unknown>> => ({
  peRatio: 20.5,
  eps: 2.1,
  sector: "Technology",
  sources: { peRatio: "yahoo-finance", eps: "yahoo-finance", sector: "yahoo-finance" }
}));

function opts() {
  return { symbols: ["AAPL", "MSFT", "NVDA", "TSLA"], fetchSymbol: fetchYahoo };
}

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-fund-backfill-${randomUUID()}.db`)}`;
  applyVersionedMigrations(getDb());
});

beforeEach(() => {
  resetFundamentalsBackfillStateForTests();
  // Tests share one SQLite file: drop durable field rows so freshness state from a
  // previous test cannot leak into the next run's freshness skip.
  getDb().prepare("DELETE FROM symbol_field_latest").run();
  fetchYahoo.mockClear();
  fetchYahoo.mockImplementation(async (_symbol: string) => ({
    peRatio: 20.5,
    eps: 2.1,
    sector: "Technology",
    sources: { peRatio: "yahoo-finance", eps: "yahoo-finance", sector: "yahoo-finance" }
  }));
  process.env.FUNDAMENTALS_BACKFILL_INTER_SYMBOL_DELAY_MS = "0";
  delete process.env.FUNDAMENTALS_BACKFILL_PER_TICK;
  delete process.env.FUNDAMENTALS_BACKFILL_MAX_PER_NIGHT;
  delete process.env.FUNDAMENTALS_BACKFILL_FRESH_TTL_MS;
});

afterEach(() => {
  resetFundamentalsBackfillStateForTests();
  delete process.env.FUNDAMENTALS_BACKFILL_INTER_SYMBOL_DELAY_MS;
});

describe("fundamentals backfill off-peak window (America/Chicago)", () => {
  it("computes CT wall-clock parts", () => {
    expect(centralTimeParts(NIGHT_START_UTC)).toMatchObject({ hour: 20, date: "2026-12-16" });
    expect(centralTimeParts(DAY_UTC)).toMatchObject({ hour: 12, date: "2026-12-17" });
  });

  it("treats 20:00-08:00 CT as in-window and midday as out", () => {
    expect(isFundamentalsBackfillWindow(NIGHT_START_UTC)).toBe(true);
    expect(isFundamentalsBackfillWindow(NIGHT_MORNING_UTC)).toBe(true);
    expect(isFundamentalsBackfillWindow(DAY_UTC)).toBe(false);
  });

  it("maps the morning side of one window to the previous date's night key", () => {
    // 20:00 CT Dec 16 evening and 07:00 CT Dec 17 morning share night 2026-12-16.
    expect(fundamentalsBackfillNightKey(NIGHT_START_UTC)).toBe("2026-12-16");
    expect(fundamentalsBackfillNightKey(Date.parse("2026-12-17T13:00:00.000Z"))).toBe("2026-12-16");
  });

  it("is not due midday even when enabled", () => {
    expect(isFundamentalsBackfillDue(DAY_UTC)).toBe(false);
  });

  it("is not due when disabled", () => {
    process.env.FUNDAMENTALS_BACKFILL_ENABLED = "off";
    try {
      expect(isFundamentalsBackfillDue(NIGHT_START_UTC)).toBe(false);
    } finally {
      delete process.env.FUNDAMENTALS_BACKFILL_ENABLED;
    }
  });

  it("is not due inside the failure backoff and recovers after it", () => {
    noteFundamentalsBackfillFailure(NIGHT_START_UTC);
    process.env.FUNDAMENTALS_BACKFILL_FAILURE_BACKOFF_MS = "60000";
    expect(isFundamentalsBackfillDue(NIGHT_START_UTC + 30_000)).toBe(false);
    expect(isFundamentalsBackfillDue(NIGHT_START_UTC + 120_000)).toBe(true);
    delete process.env.FUNDAMENTALS_BACKFILL_FAILURE_BACKOFF_MS;
  });
});

describe("fundamentals backfill cap + resume", () => {
  it("enforces the nightly cap and resumes the cursor the next night", async () => {
    process.env.FUNDAMENTALS_BACKFILL_MAX_PER_NIGHT = "2";
    process.env.FUNDAMENTALS_BACKFILL_PER_TICK = "10";

    const first = await runFundamentalsBackfill(NIGHT_START_UTC, opts());
    expect(first).toMatchObject({
      attempted: 2,
      refreshed: 2,
      attemptedTonight: 2,
      completed: true,
      night: "2026-12-16",
      cursor: 2
    });
    expect(fetchYahoo).toHaveBeenCalledTimes(2);

    // Cap satisfied: nothing more runs tonight even though the universe has 4 names.
    expect(await runFundamentalsBackfill(NIGHT_START_UTC, opts())).toBeNull();

    // Next night resumes where it left off: 2 more fetches, then the cursor wraps at 0.
    const nextNight = NIGHT_START_UTC + 24 * 60 * 60_000;
    const second = await runFundamentalsBackfill(nextNight, opts());
    expect(second).toMatchObject({ attempted: 2, refreshed: 2, attemptedTonight: 2, completed: true, cursor: 0 });
    expect(fetchYahoo).toHaveBeenCalledTimes(4);
  });

  it("advances the resume cursor across ticks inside one night", async () => {
    process.env.FUNDAMENTALS_BACKFILL_PER_TICK = "1";

    const first = await runFundamentalsBackfill(NIGHT_START_UTC, opts());
    expect(first).toMatchObject({ attempted: 1, cursor: 1, completed: false, attemptedTonight: 1 });
    const second = await runFundamentalsBackfill(NIGHT_START_UTC + 60_000, opts());
    expect(second).toMatchObject({ attempted: 1, cursor: 2, attemptedTonight: 2, completed: false });
    expect(fetchYahoo).toHaveBeenCalledTimes(2);
  });

  it("skips symbols whose durable fundamentals rows are fresh without fetching", async () => {
    process.env.FUNDAMENTALS_BACKFILL_PER_TICK = "10";
    upsertSymbolFieldLatest([
      {
        symbol: "AAPL",
        field: "peRatio",
        valueJson: JSON.stringify(21),
        source: "yahoo-finance",
        asOf: new Date(NIGHT_START_UTC).toISOString(),
        fetchedAt: new Date(NIGHT_START_UTC).toISOString()
      }
    ]);

    const summary = await runFundamentalsBackfill(NIGHT_START_UTC + 60_000, opts());
    expect(summary).not.toBeNull();
    expect(summary!.skippedFresh).toBe(1);
    expect(summary!.refreshed).toBe(3);
    // The fresh symbol cost no Yahoo call; the other three did.
    expect(fetchYahoo).toHaveBeenCalledTimes(3);
    expect(summary!.attemptedTonight).toBe(3);
  });

  it("counts an empty/failed Yahoo row as an attempt but writes nothing", async () => {
    process.env.FUNDAMENTALS_BACKFILL_PER_TICK = "10";
    fetchYahoo.mockImplementationOnce(async () => ({}));

    const summary = await runFundamentalsBackfill(NIGHT_START_UTC, opts());
    expect(summary).toMatchObject({ attempted: 4, refreshed: 3, empty: 1 });
    expect(getSymbolFieldLatest(["AAPL"]).filter((r) => r.field === "peRatio")).toHaveLength(0);
  });

  it("writes durable rows with per-field stamps and provider sources", async () => {
    process.env.FUNDAMENTALS_BACKFILL_PER_TICK = "10";
    await runFundamentalsBackfill(NIGHT_START_UTC, opts());
    const rows = getSymbolFieldLatest(["MSFT"]);
    const pe = rows.find((r) => r.field === "peRatio");
    expect(pe).toBeDefined();
    expect(pe!.source).toBe("yahoo-finance");
    expect(pe!.value).toBe(20.5);
    expect(Number.isFinite(Date.parse(pe!.fetchedAt))).toBe(true);
  });

  it("honors a caller-supplied symbol list (injected universe)", async () => {
    process.env.FUNDAMENTALS_BACKFILL_PER_TICK = "10";
    const summary = await runFundamentalsBackfill(NIGHT_START_UTC, { symbols: ["ZM", "NFLX"], fetchSymbol: fetchYahoo });
    expect(summary).toMatchObject({ attempted: 2, refreshed: 2, universe: 2, completed: true, cursor: 0 });
  });
});

describe("fundamentals freshness predicate", () => {
  it("is fresh only when a core field was written inside the TTL", () => {
    const now = Date.parse("2026-12-17T08:00:00.000Z");
    const fresh = {
      peRatio: {
        symbol: "A",
        field: "peRatio",
        value: 1,
        source: "yahoo-finance",
        asOf: new Date(now - 3600_000).toISOString(),
        fetchedAt: new Date(now - 3600_000).toISOString()
      }
    };
    expect(isSymbolFundamentalsFresh(fresh, now)).toBe(true);
    expect(isSymbolFundamentalsFresh(fresh, now + 7 * 60 * 60_000)).toBe(false);
    expect(isSymbolFundamentalsFresh(undefined, now)).toBe(false);
    // A non-core field alone (e.g. a headline) does not make fundamentals fresh.
    const nonCore = {
      headlines: { symbol: "A", field: "headlines", value: [], source: "x", asOf: new Date(now).toISOString(), fetchedAt: new Date(now).toISOString() }
    };
    expect(isSymbolFundamentalsFresh(nonCore, now)).toBe(false);
  });

  it("covers the fields the Yahoo quoteSummary call writes", () => {
    expect(BACKFILL_CORE_FIELDS).toContain("peRatio");
    expect(BACKFILL_CORE_FIELDS).toContain("daysToEarnings");
    expect(BACKFILL_CORE_FIELDS).toContain("institutionOwnershipPct");
  });
});
