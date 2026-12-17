import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyVersionedMigrations, getDb, setInternalSetting } from "../src/lib/db";
import {
  diffNasdaqMembership,
  getNasdaqMembershipDataset,
  getRecentlyDelistedSymbols,
  isNasdaqMembershipRefreshDue,
  parseNasdaqMembershipFile,
  refreshNasdaqMembership,
  resetNasdaqMembershipStateForTests,
  type NasdaqMembershipRow
} from "../src/lib/web-sources/nasdaq-membership";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-nasdaq-membership-${randomUUID()}.db`)}`;
  applyVersionedMigrations(getDb());
});

beforeEach(() => resetNasdaqMembershipStateForTests());

afterEach(() => vi.unstubAllGlobals());

// Real NasdaqTrader shapes (nasdaqtrader.com/dynamic/symdir), including a defunct
// listing's delinquent Financial Status row and the trailing creation-time footer.
const NASDAQ_LISTED = [
  "Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares",
  "AAPL|Apple Inc.|N|N|Normal|100.00|N|N",
  "ZYNE|Zynerba Pharmaceuticals, Inc.|Q|N|Deficient|100.00|N|N",
  "TESTY|Test Issue Co.|Q|Y|Normal|100.00|N|N",
  "AAAIF|iShares ETF Thing|P|N|Normal|100.00|Y|N",
  "File Creation Time|12/14/2026 04:30"
].join("\n");

const OTHER_LISTED = [
  "Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol",
  "A|Agilent Technologies Inc.|A|A|N|100.00|N|A",
  "AA|Alcoa Corporation, 8856|P|AA|N|100.00|N|AA",
  "BRK$A|Berkley Class A|N|BRK-A|N|100.00|N|BRK.A",
  "File Creation Time|12/14/2026 04:15"
].join("\n");

describe("NasdaqTrader membership parser (real file shape)", () => {
  it("parses both directory layouts and captures the creation footer", () => {
    const nasdaq = parseNasdaqMembershipFile(NASDAQ_LISTED, "nasdaqlisted");
    expect(nasdaq.fileCreationTime).toBe("12/14/2026 04:30");
    expect(nasdaq.rows.AAPL).toMatchObject({ name: "Apple Inc.", source: "nasdaqlisted", marketOrExchange: "N", etf: false });
    expect(nasdaq.rows.ZYNE.financialStatus).toBe("DEFICIENT"); // kept verbatim as a listing marker
    expect(nasdaq.rows.AAAIF.etf).toBe(true);
    expect(nasdaq.rows.TESTY).toBeUndefined(); // test issues never join membership

    const other = parseNasdaqMembershipFile(OTHER_LISTED, "otherlisted");
    expect(other.fileCreationTime).toBe("12/14/2026 04:15");
    expect(other.rows.A).toMatchObject({ source: "otherlisted", marketOrExchange: "A" });
    expect(other.rows.AA.name).toContain(", 8856"); // comma in name survives the pipe split
    expect(other.rows["BRK$A"]).toBeDefined();
  });

  it("returns nothing for a truncated file", () => {
    expect(parseNasdaqMembershipFile("Symbol|Security Name\n", "nasdaqlisted").rows).toEqual({});
  });
});

describe("membership diff -> delisting markers", () => {
  const now = Date.parse("2026-12-17T12:00:00.000Z");
  const priorMembers: Record<string, NasdaqMembershipRow> = {
    GOING: { name: "Gone Inc.", source: "nasdaqlisted", testIssue: false },
    STAYS: { name: "Stays Inc.", source: "otherlisted", testIssue: false },
    BACK: { name: "Relisted Inc.", source: "nasdaqlisted", testIssue: false }
  };
  const freshMembers: Record<string, NasdaqMembershipRow> = {
    STAYS: priorMembers.STAYS,
    BACK: priorMembers.BACK,
    NEW: { name: "New Inc.", source: "nasdaqlisted", testIssue: false }
  };

  it("marks disappearances, keeps history, and retires re-listed markers", () => {
    const priorDelisted = [{ symbol: "BACK", observedAt: "2026-11-01", lastKnown: priorMembers.BACK }];
    const markers = diffNasdaqMembership(priorMembers, freshMembers, "2026-12-17", priorDelisted);
    const going = markers.find((m) => m.symbol === "GOING");
    expect(going).toMatchObject({ observedAt: "2026-12-17" });
    expect(going?.lastKnown.name).toBe("Gone Inc.");
    // BACK re-listed: its old marker is retired.
    expect(markers.find((m) => m.symbol === "BACK")).toBeUndefined();
    expect(markers.find((m) => m.symbol === "STAYS")).toBeUndefined();
  });

  it("reads recent delistings from the persisted dataset", async () => {
    setInternalSetting("webSource:nasdaqMembership:dataset", {
      members: freshMembers,
      delisted: [
        { symbol: "GOING", observedAt: new Date(now - 24 * 60 * 60_000).toISOString().slice(0, 10), lastKnown: priorMembers.GOING },
        { symbol: "ANCIENT", observedAt: "2020-01-01", lastKnown: priorMembers.GOING }
      ],
      fetchedAt: new Date(now).toISOString(),
      recordCount: 3
    });
    const recent = getRecentlyDelistedSymbols(now, 30);
    expect(recent.map((m) => m.symbol)).toEqual(["GOING"]);
  });
});

describe("refreshNasdaqMembership (mocked fetch)", () => {
  it("fetches both files, merges membership, and is due-gated daily", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes("nasdaqlisted")) return new Response(NASDAQ_LISTED, { status: 200 });
      if (target.includes("otherlisted")) return new Response(OTHER_LISTED, { status: 200 });
      return new Response("nope", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const now = Date.parse("2026-12-17T12:00:00.000Z");

    const result = await refreshNasdaqMembership(now);
    expect(result).toMatchObject({ id: "nasdaq-membership", ok: true });
    const dataset = getNasdaqMembershipDataset();
    expect(dataset?.members.AAPL).toBeDefined();
    expect(dataset?.members.A).toBeDefined();
    expect(dataset?.fileCreationTime).toBe("12/14/2026 04:30");
    // First run: no prior membership -> zero delisting markers.
    expect(dataset?.delisted).toHaveLength(0);

    expect(isNasdaqMembershipRefreshDue(now + 60_000)).toBe(false);
    expect(isNasdaqMembershipRefreshDue(now + 25 * 60 * 60_000)).toBe(true);
  });

  it("marks a symbol delisted when it drops out of the fresh files", async () => {
    const now = Date.parse("2026-12-17T12:00:00.000Z");
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes("nasdaqlisted")) return new Response(NASDAQ_LISTED, { status: 200 });
      return new Response(OTHER_LISTED, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await refreshNasdaqMembership(now);
    // ZYNE was listed (deficient); drop it from the next file.
    const withoutZyne = NASDAQ_LISTED.split("\n").filter((line) => !line.startsWith("ZYNE")).join("\n");
    fetchMock.mockImplementation(async (url: string | URL) =>
      String(url).includes("nasdaqlisted") ? new Response(withoutZyne, { status: 200 }) : new Response(OTHER_LISTED, { status: 200 })
    );
    await refreshNasdaqMembership(now + 25 * 60 * 60_000);
    const dataset = getNasdaqMembershipDataset();
    expect(dataset?.delisted.some((m) => m.symbol === "ZYNE")).toBe(true);
    expect(getRecentlyDelistedSymbols(now + 25 * 60 * 60_000, 30).map((m) => m.symbol)).toContain("ZYNE");
  });

  it("keeps the prior dataset untouched when both files fail", async () => {
    const now = Date.parse("2026-12-17T12:00:00.000Z");
    setInternalSetting("webSource:nasdaqMembership:dataset", {
      members: { AAPL: { name: "Apple Inc.", source: "nasdaqlisted", testIssue: false } },
      delisted: [],
      fetchedAt: new Date(now - 25 * 60 * 60_000).toISOString(),
      recordCount: 1
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    const result = await refreshNasdaqMembership(now, true);
    expect(result.ok).toBe(false);
    expect(result.recordCount).toBe(1);
    expect(getNasdaqMembershipDataset()?.members.AAPL).toBeDefined();
  });
});
