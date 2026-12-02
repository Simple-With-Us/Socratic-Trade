/**
 * ST-4692 main-merge verifier, V2: GET /api/llm-usage/model-picker-stats (the Strategy page's Green
 * and Red picker labels) read every closed lot and every veto record, uncached, on every Strategy
 * page load.  Two loads inside MODEL_STATS_REPORT_CACHE_MS now read them once; the drawer's fresh
 * cache is reused; the picker never syncs the decision ledger; and one user's memo never serves
 * another user.  The reads are counted by wrapping the functions behind them.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const calls = vi.hoisted(() => ({ efficacy: 0, pnl: 0, ledgerSync: 0 }));

vi.mock("../src/lib/performance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/performance")>();
  return {
    ...actual,
    getRedTeamEfficacy: (...args: Parameters<typeof actual.getRedTeamEfficacy>) => {
      calls.efficacy += 1;
      return actual.getRedTeamEfficacy(...args);
    },
    calculatePnl: (...args: Parameters<typeof actual.calculatePnl>) => {
      calls.pnl += 1;
      return actual.calculatePnl(...args);
    }
  };
});

vi.mock("../src/lib/model-decision-ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/model-decision-ledger")>();
  return {
    ...actual,
    syncModelDecisionLedger: (...args: Parameters<typeof actual.syncModelDecisionLedger>) => {
      calls.ledgerSync += 1;
      return actual.syncModelDecisionLedger(...args);
    }
  };
});

// The route's session check is not under test: the caller's user id comes from a test header.
vi.mock("../src/lib/request-user", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/request-user")>();
  return { ...actual, resolveRequestUserIdOrResponse: (request: Request) => request.headers.get("x-test-user") ?? "local" };
});

type Db = typeof import("../src/lib/db");
type Report = typeof import("../src/lib/model-stats-report");
let db: Db;
let report: Report;

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-model-picker-cache-${randomUUID()}.db`)}`;
  db = await import("../src/lib/db");
  report = await import("../src/lib/model-stats-report");
  await import("../app/api/llm-usage/model-picker-stats/route");
}, 120_000);

beforeEach(() => {
  report.resetModelStatsReportCacheForTests();
  calls.efficacy = 0;
  calls.pnl = 0;
  calls.ledgerSync = 0;
});

function seedUser(): string {
  const suffix = randomUUID().slice(0, 8);
  const userId = `picker-cache-${suffix}`;
  db.upsertConnectedAccount({ id: `acct-${suffix}`, userId, broker: "alpaca", environment: "paper", accountNumber: `PC-${suffix}`, label: "Picker", isActive: true });
  return userId;
}

async function load(userId: string): Promise<unknown> {
  const { GET } = await import("../app/api/llm-usage/model-picker-stats/route");
  const response = await GET(new Request("http://localhost/api/llm-usage/model-picker-stats", { headers: { "x-test-user": userId } }));
  expect(response.status).toBe(200);
  return response.json();
}

describe("model picker stats cache (V2)", () => {
  it("reads the closed lots and the veto records once for two loads inside the cache window", async () => {
    const userId = seedUser();
    const first = await load(userId);
    expect(calls.efficacy).toBe(1);
    expect(calls.pnl).toBe(1);
    const second = await load(userId);
    expect(calls.efficacy).toBe(1);
    expect(calls.pnl).toBe(1);
    expect(second).toEqual(first);
    // The picker never brings the decision ledger up to date (that is the stats sheet's job).
    expect(calls.ledgerSync).toBe(0);
  });

  it("reads again once the window has passed", () => {
    const userId = seedUser();
    const t0 = Date.parse("2026-11-30T15:00:00.000Z");
    report.readPickerModelStatsInputs(userId, t0);
    report.readPickerModelStatsInputs(userId, t0 + report.MODEL_STATS_REPORT_CACHE_MS - 1);
    expect(calls.efficacy).toBe(1);
    report.readPickerModelStatsInputs(userId, t0 + report.MODEL_STATS_REPORT_CACHE_MS);
    expect(calls.efficacy).toBe(2);
    // A clock that went backwards never trusts the memo.
    report.readPickerModelStatsInputs(userId, t0 - 1);
    expect(calls.efficacy).toBe(3);
  });

  it("reuses the stats sheet's fresh cache instead of reading again", async () => {
    const userId = seedUser();
    report.buildModelStatsReport({ userId, sinceDays: 0, benchmarkSummaries: [] });
    expect(calls.efficacy).toBe(1);
    expect(calls.ledgerSync).toBe(1);
    await load(userId);
    expect(calls.efficacy).toBe(1);
    expect(calls.pnl).toBe(1);
    expect(calls.ledgerSync).toBe(1);
  });

  it("keeps one memo per user", async () => {
    const userA = seedUser();
    const userB = seedUser();
    await load(userA);
    await load(userB);
    expect(calls.efficacy).toBe(2);
    await load(userA);
    await load(userB);
    expect(calls.efficacy).toBe(2);
  });
});
