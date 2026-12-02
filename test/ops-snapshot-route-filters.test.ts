/**
 * ST-4692 (R7, readside-05 handoff I2): GET /api/ops/snapshot applies the `recentRuns` filters
 * `account`, `status` and `since`.  The library side (parseOpsSnapshotRunFilters, the filtered
 * run read, the `recentRunsFilters` echo and the filter-keyed cache) already existed; the route
 * used to drop the query parameters, so a filtered request came back unfiltered with `{}`.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  OPS_DIAGNOSTIC_TOKEN: process.env.OPS_DIAGNOSTIC_TOKEN,
  OPS_READ_TOKEN: process.env.OPS_READ_TOKEN
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-snapshot-route-filters-${randomUUID()}.db`)}`;
  await import("../src/lib/ops-snapshot");
  await import("../app/api/ops/snapshot/route");
}, 120_000);

// The route never reaches the broker without orders=1; mock the gateway anyway so no test can.
vi.mock("../src/lib/broker", () => ({ getBrokerGateway: vi.fn(() => ({ getEquityOrders: vi.fn() })) }));

const TOKEN = "snapshot-filter-token";

// A fixed clock (Date only; timers stay real), so the `since` floor that a status or account filter
// gets is exact: 31 days before NOW is 2026-10-30T15:20:00Z, rounded UP to the hour.
const NOW = Date.parse("2026-11-30T15:20:00.000Z");
const FLOOR = "2026-10-30T16:00:00.000Z";

afterEach(() => {
  delete process.env.OPS_DIAGNOSTIC_TOKEN;
  delete process.env.OPS_READ_TOKEN;
  vi.useRealTimers();
});

function freezeClock(ms: number = NOW): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

type RunRow = { id: string; status: string };
type Body = {
  ok: boolean;
  error?: string;
  recentRunsFilters?: Record<string, unknown>;
  users?: Array<{ userId: string; recentRuns: RunRow[] }>;
  buildMeta?: { cacheHit: boolean };
};

async function seedTwoRuns(): Promise<{ userId: string; failedRun: string; completedRun: string }> {
  const db = await import("../src/lib/db");
  const userId = `snapshot-filter-${randomUUID()}`;
  const accountId = `acct-${randomUUID()}`;
  db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: `PF-${randomUUID().slice(0, 6)}`, label: "Filter", isActive: true });
  const failedRun = randomUUID();
  const completedRun = randomUUID();
  db.insertStrategyRun(failedRun, userId, accountId);
  db.finishStrategyRun(failedRun, "failed", "Green Team proposal failed.", userId);
  db.insertStrategyRun(completedRun, userId, accountId);
  db.finishStrategyRun(completedRun, "completed", "ok", userId);
  return { userId, failedRun, completedRun };
}

async function get(query: string): Promise<{ status: number; body: Body }> {
  const { GET } = await import("../app/api/ops/snapshot/route");
  const response = await GET(new Request(`http://localhost/api/ops/snapshot${query}`, { headers: { "x-ops-token": TOKEN } }));
  return { status: response.status, body: (await response.json()) as Body };
}

describe("GET /api/ops/snapshot run filters", () => {
  it("narrows recentRuns by status and echoes the filter it applied", async () => {
    process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
    freezeClock();
    const { resetOpsSnapshotCacheForTests } = await import("../src/lib/ops-snapshot");
    resetOpsSnapshotCacheForTests();
    const { userId, failedRun, completedRun } = await seedTwoRuns();

    const filtered = await get("?status=failed");
    expect(filtered.status).toBe(200);
    expect(filtered.body.ok).toBe(true);
    // A status filter also gets the 31-day `since` floor (GD-1), echoed like any filter.
    expect(filtered.body.recentRunsFilters).toEqual({ statuses: ["failed"], since: FLOOR });
    const runs = filtered.body.users?.find((user) => user.userId === userId)?.recentRuns ?? [];
    expect(runs.map((run) => run.id)).toEqual([failedRun]);
    expect(runs.every((run) => run.status === "failed")).toBe(true);

    // The cache is keyed by the filters: an unfiltered call right after is a separate build (not a
    // hit on the filtered entry) and lists both runs with an empty echo.
    const unfiltered = await get("");
    expect(unfiltered.status).toBe(200);
    expect(unfiltered.body.recentRunsFilters).toEqual({});
    expect(unfiltered.body.buildMeta?.cacheHit).toBe(false);
    const all = unfiltered.body.users?.find((user) => user.userId === userId)?.recentRuns.map((run) => run.id) ?? [];
    expect(all).toEqual(expect.arrayContaining([failedRun, completedRun]));

    // The same filtered call again is served from its own entry.
    const again = await get("?status=failed");
    expect(again.body.buildMeta?.cacheHit).toBe(true);
    expect(again.body.recentRunsFilters).toEqual({ statuses: ["failed"], since: FLOOR });
    resetOpsSnapshotCacheForTests();
  });

  it("floors a status or account filter at 31 days back, so the read cannot walk the whole run history", async () => {
    process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
    const { resetOpsSnapshotCacheForTests } = await import("../src/lib/ops-snapshot");
    resetOpsSnapshotCacheForTests();
    // A failed run 40 days ago, then one now, for the same user and account.
    freezeClock(NOW - 40 * 86_400_000);
    const db = await import("../src/lib/db");
    const userId = `snapshot-floor-${randomUUID()}`;
    const accountId = `acct-${randomUUID()}`;
    db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: `PF-${randomUUID().slice(0, 6)}`, label: "Floor", isActive: true });
    const oldFailed = randomUUID();
    db.insertStrategyRun(oldFailed, userId, accountId);
    db.finishStrategyRun(oldFailed, "failed", "old failure", userId);
    freezeClock();
    const newFailed = randomUUID();
    db.insertStrategyRun(newFailed, userId, accountId);
    db.finishStrategyRun(newFailed, "failed", "new failure", userId);
    const runsOf = (body: Body) => body.users?.find((user) => user.userId === userId)?.recentRuns.map((run) => run.id) ?? [];

    // The floor sits on a whole UTC hour, no more than 31 days back and less than an hour later.
    const floorMs = Date.parse(FLOOR);
    expect(floorMs % 3_600_000).toBe(0);
    expect(floorMs).toBeGreaterThanOrEqual(NOW - 31 * 86_400_000);
    expect(floorMs).toBeLessThan(NOW - 31 * 86_400_000 + 3_600_000);

    const byStatus = await get("?status=failed");
    expect(byStatus.body.recentRunsFilters).toEqual({ statuses: ["failed"], since: FLOOR });
    expect(runsOf(byStatus.body)).toEqual([newFailed]);

    const byAccount = await get("?account=Floor");
    expect(byAccount.body.recentRunsFilters).toEqual({ account: "Floor", since: FLOOR });
    expect(runsOf(byAccount.body)).toEqual([newFailed]);

    // An older `since` is raised to the floor (as /api/ops/runs keeps the newest end of its span).
    const old = await get(`?status=failed&since=${encodeURIComponent("2020-01-01T00:00:00Z")}`);
    expect(old.body.recentRunsFilters).toEqual({ statuses: ["failed"], since: FLOOR });
    expect(runsOf(old.body)).toEqual([newFailed]);

    // A newer `since` is kept as given.
    const newer = await get(`?status=failed&since=${encodeURIComponent("2026-11-30T15:00:00Z")}`);
    expect(newer.body.recentRunsFilters).toEqual({ statuses: ["failed"], since: "2026-11-30T15:00:00.000Z" });
    expect(runsOf(newer.body)).toEqual([newFailed]);

    // No status or account filter: no floor.  A `since`-only read keeps its own bound, and an
    // unfiltered read stays unfiltered (both a covering seek that stops at the row cap).
    const sinceOnly = await get(`?since=${encodeURIComponent("2020-01-01T00:00:00Z")}`);
    expect(sinceOnly.body.recentRunsFilters).toEqual({ since: "2020-01-01T00:00:00.000Z" });
    expect(runsOf(sinceOnly.body)).toEqual([newFailed, oldFailed]);
    const unfiltered = await get("");
    expect(unfiltered.body.recentRunsFilters).toEqual({});
    expect(runsOf(unfiltered.body)).toEqual([newFailed, oldFailed]);
    resetOpsSnapshotCacheForTests();
  });

  it("rounds the floor, so a repeated filtered call inside the cache window is still a hit", async () => {
    process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
    const { resetOpsSnapshotCacheForTests } = await import("../src/lib/ops-snapshot");
    resetOpsSnapshotCacheForTests();
    freezeClock();
    const first = await get("?status=failed");
    expect(first.body.buildMeta?.cacheHit).toBe(false);
    // 30 seconds later (inside the 45-second snapshot cache): an unrounded floor would have moved
    // by 30 seconds, changed the cache key and rebuilt the snapshot.
    freezeClock(NOW + 30_000);
    const second = await get("?status=failed");
    expect(second.body.buildMeta?.cacheHit).toBe(true);
    expect(second.body.recentRunsFilters).toEqual({ statuses: ["failed"], since: FLOOR });
    resetOpsSnapshotCacheForTests();
  });

  it("passes account and since through to the snapshot", async () => {
    process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
    const { resetOpsSnapshotCacheForTests } = await import("../src/lib/ops-snapshot");
    resetOpsSnapshotCacheForTests();
    const { userId } = await seedTwoRuns();
    const future = await get(`?since=${encodeURIComponent("2099-01-01T00:00:00Z")}&account=Filter`);
    expect(future.status).toBe(200);
    expect(future.body.recentRunsFilters).toEqual({ account: "Filter", since: "2099-01-01T00:00:00.000Z" });
    expect(future.body.users?.find((user) => user.userId === userId)?.recentRuns ?? []).toEqual([]);
    resetOpsSnapshotCacheForTests();
  });

  it("answers a malformed filter with 400, never a silent unfiltered list", async () => {
    process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
    const badStatus = await get("?status=failed;drop");
    expect(badStatus.status).toBe(400);
    expect(badStatus.body.ok).toBe(false);
    expect(badStatus.body.error).toMatch(/status/);
    const badSince = await get("?since=yesterday");
    expect(badSince.status).toBe(400);
    expect(badSince.body.error).toMatch(/since/);
  });

  it("checks the token before it reads the filters", async () => {
    process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
    const { GET } = await import("../app/api/ops/snapshot/route");
    const response = await GET(new Request("http://localhost/api/ops/snapshot?status=failed;drop"));
    expect(response.status).toBe(401);
  });
});
