// ST-4692: OpenRouter's own records copied into our tables (src/lib/openrouter-records.ts).
//
// No test touches the network: every OpenRouter request goes through a mocked fetch that records
// what was asked.  The keys below are made-up strings, never real credentials.
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTHENTICATED_IDENTITY_SOURCE_HEADER, AUTHENTICATED_IDENTITY_SOURCES } from "../src/lib/auth/strip-identity";
import { AUTHENTICATED_EMAIL_HEADER } from "../src/lib/request-user";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  OPENROUTER_MANAGEMENT_KEY: process.env.OPENROUTER_MANAGEMENT_KEY,
  OPENROUTER_ADMIN_KEY: process.env.OPENROUTER_ADMIN_KEY
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const MANAGEMENT_KEY = "test-management-key";
const INFERENCE_KEY = "test-inference-key";
const API_KEY_ID = createHash("sha256").update(INFERENCE_KEY, "utf8").digest("hex");
const NOW = new Date("2026-11-29T15:30:20.500Z");
const DAY_MS = 86_400_000;
const FLASH = "google/gemini-3.8-flash-20260902";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-openrouter-records-${randomUUID()}.db`)}`;
});

beforeEach(() => {
  process.env.OPENROUTER_MANAGEMENT_KEY = MANAGEMENT_KEY;
  delete process.env.OPENROUTER_ADMIN_KEY;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function lib() {
  const db = await import("../src/lib/db");
  const records = await import("../src/lib/openrouter-records");
  return { db, records };
}

/** A fresh user with their own OpenRouter inference key. */
async function userWithKey(tag: string): Promise<string> {
  const { db } = await lib();
  const userId = `u_${tag}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  db.upsertUserApiKey(userId, "openrouter", INFERENCE_KEY);
  return userId;
}

interface AnalyticsBody {
  metrics: string[];
  dimensions: string[];
  filters: Array<{ field: string; operator: string; value: string }>;
  granularity: "day" | "hour";
  time_range: { start: string; end: string };
  limit: number;
}

interface Reply {
  status?: number;
  payload?: unknown;
  throws?: Error;
}

type QueryKind = "daily" | "latency" | "totals" | "cost";

function kindOf(body: AnalyticsBody): QueryKind {
  if (body.granularity === "day") return "daily";
  if (body.metrics.includes("p50_latency")) return "latency";
  if (body.metrics.includes("total_request_count")) return "totals";
  return "cost";
}

function rowsReply(data: Array<Record<string, unknown>>, truncated = false): Reply {
  return { payload: { data: { data, metadata: { row_count: data.length, truncated, query_time_ms: 4 } } } };
}

function mockFetch(reply: (body: AnalyticsBody, index: number) => Reply | undefined | Promise<Reply | undefined>) {
  const calls: Array<{ url: string; authorization: string | undefined; kind: QueryKind; body: AnalyticsBody }> = [];
  const fetcher = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as AnalyticsBody;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), authorization: headers.Authorization, kind: kindOf(body), body });
    const out = (await reply(body, calls.length - 1)) ?? rowsReply([]);
    if (out.throws) throw out.throws;
    const status = out.status ?? 200;
    return { ok: status === 200, status, json: async () => out.payload } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

/** One row per query, bucketed at the first day of whatever window was asked for. */
function standardReply(activeMonths: string[]) {
  return (body: AnalyticsBody): Reply => {
    const day = body.time_range.start.slice(0, 10);
    if (!activeMonths.includes(day.slice(0, 7))) return rowsReply([]);
    switch (kindOf(body)) {
      case "daily":
        return rowsReply([
          { date__day: `${day} 00:00:00`, model: FLASH, request_count: 4, total_usage: 0.12, tokens_prompt: 1000, tokens_completion: 200, reasoning_tokens: 50, cached_tokens: 10 }
        ]);
      case "latency":
        return rowsReply([
          { date__hour: `${day} 14:00:00`, model: FLASH, request_count: 4, p50_latency: 900, p90_latency: 1500, p50_generation_time: 41_000, p90_generation_time: 52_000, avg_generation_time: 43_000 }
        ]);
      case "totals":
        return rowsReply([{ date__hour: `${day} 14:00:00`, model: FLASH, total_request_count: 5 }]);
      case "cost":
        return rowsReply([{ date__hour: `${day} 14:00:00`, model: FLASH, total_usage: 0.03 }]);
    }
  };
}

/** Write this user's stored sync state directly (the row the sync keeps in durable_state). */
async function seedSyncState(userId: string, state: Record<string, unknown>) {
  const { db } = await lib();
  db.getDb()
    .prepare(
      `INSERT INTO durable_state (namespace, key, value, updated_at) VALUES ('openrouter-records-sync', ?, ?, ?)
       ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(
      db.accountSubjectToken(userId),
      JSON.stringify({ lastAttemptAt: "2026-11-20T12:00:00.000Z", lastStatus: "ok", lastStop: "done", backfillComplete: true, ...state }),
      new Date().toISOString()
    );
}

/** The stored sync-state row as JSON text, for "never stored" checks. */
async function storedSyncRow(userId: string): Promise<string> {
  const { db } = await lib();
  const row = db
    .getDb()
    .prepare("SELECT value FROM durable_state WHERE namespace = 'openrouter-records-sync' AND key = ?")
    .get(db.accountSubjectToken(userId)) as { value: string } | undefined;
  return row?.value ?? "";
}

async function tableRows(table: "openrouter_activity_daily" | "openrouter_model_hourly", userId: string) {
  const { db } = await lib();
  const order = table === "openrouter_activity_daily" ? "date, model_permaslug" : "hour, model_permaslug";
  return db.getDb().prepare(`SELECT * FROM ${table} WHERE scope = ? ORDER BY ${order}`).all(`user:${userId}`) as Array<Record<string, unknown>>;
}

describe("migration 113: openrouter_model_hourly", () => {
  it("creates the scope-keyed hourly table and lists it for erasure by scope", async () => {
    const { db } = await lib();
    const info = db.getDb().prepare("PRAGMA table_info(openrouter_model_hourly)").all() as Array<{ name: string; pk: number }>;
    expect(info.map((column) => column.name)).toEqual([
      "scope",
      "hour",
      "model_permaslug",
      "request_count",
      "p50_latency_ms",
      "p90_latency_ms",
      "p50_generation_ms",
      "p90_generation_ms",
      "avg_generation_ms",
      "total_request_count",
      "usage_usd",
      "fetched_at"
    ]);
    expect(info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name)).toEqual(["scope", "hour", "model_permaslug"]);
    // No user_id column, so the generic erasure loop cannot see it: it is erased by scope.
    const { DELETE_TABLES_BY_USER_ID_FOR_TEST, DELETE_TABLES_BY_USER_SCOPE_FOR_TEST } = await import("../src/lib/account-deletion");
    expect(DELETE_TABLES_BY_USER_ID_FOR_TEST).not.toContain("openrouter_model_hourly");
    expect(DELETE_TABLES_BY_USER_SCOPE_FOR_TEST).toEqual(["openrouter_activity_daily", "openrouter_model_hourly"]);
  });
});

describe("syncOpenRouterRecords: first run", () => {
  it("pages month by month, newest first, and stops at the first empty month after one with traffic", async () => {
    const { records } = await lib();
    const userId = await userWithKey("backfill");
    const { fetcher, calls } = mockFetch(standardReply(["2026-11", "2026-10", "2026-09"]));

    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });

    expect(result).toMatchObject({
      status: "ok",
      mode: "backfill",
      windows: 4,
      requests: 12,
      failedRequests: 0,
      dailyRows: 3,
      hourlyRows: 3,
      backfillComplete: true,
      lastSyncAt: NOW.toISOString()
    });
    expect(calls.map((call) => `${call.kind} ${call.body.time_range.start} ${call.body.time_range.end}`)).toEqual([
      "daily 2026-11-01T00:00:00Z 2026-11-29T15:30:20Z",
      "latency 2026-11-01T00:00:00Z 2026-11-29T15:30:20Z",
      "totals 2026-11-01T00:00:00Z 2026-11-29T15:30:20Z",
      "cost 2026-11-01T00:00:00Z 2026-11-29T15:30:20Z",
      "daily 2026-10-01T00:00:00Z 2026-10-31T23:59:59Z",
      "latency 2026-10-01T00:00:00Z 2026-10-31T23:59:59Z",
      "totals 2026-10-01T00:00:00Z 2026-10-31T23:59:59Z",
      // Hourly cost only exists for about the last month, so October is asked from Oct 30 on
      // and September is not asked at all.
      "cost 2026-10-30T00:00:00Z 2026-10-31T23:59:59Z",
      "daily 2026-09-01T00:00:00Z 2026-09-30T23:59:59Z",
      "latency 2026-09-01T00:00:00Z 2026-09-30T23:59:59Z",
      "totals 2026-09-01T00:00:00Z 2026-09-30T23:59:59Z",
      // August has no traffic: the daily query answers that, the hourly ones are skipped, and
      // the walk ends there.
      "daily 2026-08-01T00:00:00Z 2026-08-31T23:59:59Z"
    ]);
    for (const call of calls) {
      expect(call.url).toBe("https://openrouter.ai/api/v1/analytics/query");
      expect(call.authorization).toBe(`Bearer ${MANAGEMENT_KEY}`);
      expect(call.body.dimensions).toEqual(["model"]);
      expect(call.body.filters).toEqual([{ field: "api_key_id", operator: "eq", value: API_KEY_ID }]);
      expect(call.body.limit).toBe(10_000);
      // OpenRouter allows at most 31 days per hourly or latency request.
      expect(Date.parse(call.body.time_range.end) - Date.parse(call.body.time_range.start)).toBeLessThan(31 * DAY_MS);
    }
    // The failure-side metric is asked on its own (it cannot be combined with the others).
    expect(calls.find((call) => call.kind === "totals")?.body.metrics).toEqual(["total_request_count"]);

    const daily = await tableRows("openrouter_activity_daily", userId);
    expect(daily.map((row) => row.date)).toEqual(["2026-09-01", "2026-10-01", "2026-11-01"]);
    expect(daily[0]).toMatchObject({
      scope: `user:${userId}`,
      model: "google/gemini-3.8-flash",
      model_permaslug: FLASH,
      endpoint_id: "",
      provider_name: null,
      usage_usd: 0.12,
      requests: 4,
      prompt_tokens: 1000,
      completion_tokens: 200,
      reasoning_tokens: 50,
      cached_tokens: 10,
      fetched_at: NOW.toISOString()
    });
    const hourly = await tableRows("openrouter_model_hourly", userId);
    expect(hourly.map((row) => row.hour)).toEqual(["2026-09-01 14:00:00", "2026-10-01 14:00:00", "2026-10-30 14:00:00", "2026-11-01 14:00:00"]);
    // The three hourly queries each fill their own columns of one row.
    expect(hourly[3]).toMatchObject({
      request_count: 4,
      p50_latency_ms: 900,
      p90_latency_ms: 1500,
      p50_generation_ms: 41_000,
      p90_generation_ms: 52_000,
      avg_generation_ms: 43_000,
      total_request_count: 5,
      usage_usd: 0.03
    });
    // September is older than the hourly-cost history: timing yes, cost unknown.
    expect(hourly[0]).toMatchObject({ request_count: 4, total_request_count: 5, usage_usd: null });
    // October 30 only came from the cost query.
    expect(hourly[2]).toMatchObject({ request_count: null, p50_generation_ms: null, usage_usd: 0.03 });
  });

  it("keeps walking back through leading empty months and never past the 12-month cap", async () => {
    const { records } = await lib();
    const userId = await userWithKey("cap");
    const { fetcher, calls } = mockFetch(() => rowsReply([]));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(result).toMatchObject({ status: "ok", windows: 12, requests: 12, backfillComplete: true, dailyRows: 0 });
    expect(calls.every((call) => call.kind === "daily")).toBe(true);
    expect(calls[0].body.time_range.start).toBe("2026-11-01T00:00:00Z");
    expect(calls[11].body.time_range.start).toBe("2025-12-01T00:00:00Z");
  });

  it("reads both time-key spellings, string counts, and skips rows it cannot place", async () => {
    const { records } = await lib();
    const userId = await userWithKey("spellings");
    const sonnet = "anthropic/claude-sonnet-5-20261015";
    const { fetcher } = mockFetch((body) => {
      switch (kindOf(body)) {
        case "daily":
          return rowsReply([
            { date__day: "2026-11-28 00:00:00", model: FLASH, request_count: "12", total_usage: "1.25", tokens_prompt: "9000", tokens_completion: 700, reasoning_tokens: "0", cached_tokens: null },
            { created_at__day: "2026-11-27", model: sonnet, request_count: 3, total_usage: 0.5, tokens_prompt: 100, tokens_completion: 20 },
            { date__day: "2026-11-27 00:00:00", request_count: 9 }, // no model
            { date__day: "not a date", model: FLASH, request_count: 9 },
            { date__day: "2026-12-01 00:00:00", model: FLASH, request_count: 9 } // outside the window asked for
          ]);
        case "latency":
          return rowsReply([
            { created_at__hour: "2026-11-28 19:00:00", model: FLASH, request_count: "2", p50_latency: "850.5", p90_latency: 1200, p50_generation_time: "41000", p90_generation_time: 52_000, avg_generation_time: 43_000.25 },
            { date__hour: "2026-11-28T20:00:00Z", model: FLASH, request_count: 1, p50_latency: 700, p50_generation_time: 30_000 }
          ]);
        case "totals":
          return rowsReply([{ created_at__hour: "2026-11-28 19:00:00", model: FLASH, total_request_count: "3" }]);
        case "cost":
          return rowsReply([{ date__hour: "2026-11-28 19:00:00", model: FLASH, total_usage: "0.21" }]);
      }
    });

    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    expect(result).toMatchObject({ status: "ok", requests: 4, dailyRows: 2, hourlyRows: 2, backfillComplete: true });

    const daily = await tableRows("openrouter_activity_daily", userId);
    expect(daily).toHaveLength(2);
    expect(daily[0]).toMatchObject({ date: "2026-11-27", model: "anthropic/claude-sonnet-5", model_permaslug: sonnet, requests: 3, usage_usd: 0.5 });
    expect(daily[1]).toMatchObject({ date: "2026-11-28", model_permaslug: FLASH, requests: 12, usage_usd: 1.25, prompt_tokens: 9000, completion_tokens: 700, reasoning_tokens: 0, cached_tokens: null });
    const hourly = await tableRows("openrouter_model_hourly", userId);
    expect(hourly).toHaveLength(2);
    expect(hourly[0]).toMatchObject({ hour: "2026-11-28 19:00:00", request_count: 2, p50_latency_ms: 850.5, p50_generation_ms: 41_000, avg_generation_ms: 43_000.25, total_request_count: 3, usage_usd: 0.21 });
    expect(hourly[1]).toMatchObject({ hour: "2026-11-28 20:00:00", request_count: 1, p50_latency_ms: 700, p90_latency_ms: null, total_request_count: null });
  });

  it("re-asks a truncated reply in halves instead of keeping a cut-off month", async () => {
    const { records } = await lib();
    const userId = await userWithKey("truncated");
    const { fetcher, calls } = mockFetch((body) => {
      const day = body.time_range.start.slice(0, 10);
      const spanDays = (Date.parse(body.time_range.end) - Date.parse(body.time_range.start)) / DAY_MS;
      if (kindOf(body) === "daily") return rowsReply([{ date__day: day, model: FLASH, request_count: 1, total_usage: 0.01 }]);
      if (kindOf(body) !== "latency") return rowsReply([]);
      const row = { date__hour: `${day} 14:00:00`, model: FLASH, request_count: 1, p50_generation_time: 1000 };
      return spanDays > 15 ? rowsReply([{ ...row, request_count: 999 }], true) : rowsReply([row]);
    });
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    expect(result.status).toBe("ok");
    expect(calls.filter((call) => call.kind === "latency").map((call) => `${call.body.time_range.start} ${call.body.time_range.end}`)).toEqual([
      "2026-11-01T00:00:00Z 2026-11-29T15:30:20Z",
      "2026-11-01T00:00:00Z 2026-11-14T23:59:59Z",
      "2026-11-15T00:00:00Z 2026-11-29T15:30:20Z"
    ]);
    const hourly = await tableRows("openrouter_model_hourly", userId);
    // The rows of the truncated reply are not kept; the two halves are.
    expect(hourly.map((row) => [row.hour, row.request_count])).toEqual([
      ["2026-11-01 14:00:00", 1],
      ["2026-11-15 14:00:00", 1]
    ]);
  });
});

describe("syncOpenRouterRecords: later runs", () => {
  it("is idempotent, refreshes only the last days, and honours the six-hour guard", async () => {
    const { records } = await lib();
    const userId = await userWithKey("refresh");
    const first = mockFetch(standardReply(["2026-11"]));
    await records.syncOpenRouterRecords(userId, { fetcher: first.fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    const dailyBefore = await tableRows("openrouter_activity_daily", userId);
    const hourlyBefore = await tableRows("openrouter_model_hourly", userId);
    expect(dailyBefore).toHaveLength(1);
    expect(hourlyBefore).toHaveLength(1);

    // Two hours later, no force: nothing is asked of OpenRouter.
    const twoHoursLater = new Date(NOW.getTime() + 2 * 3_600_000);
    const guarded = mockFetch(() => rowsReply([]));
    const skipped = await records.syncOpenRouterRecords(userId, { fetcher: guarded.fetcher, now: twoHoursLater, requestDelayMs: 0 });
    expect(skipped).toMatchObject({ status: "skipped", reason: "recent", requests: 0, lastSyncAt: NOW.toISOString() });
    expect(guarded.calls).toHaveLength(0);
    expect(records.getOpenRouterSyncStatus(userId, { now: twoHoursLater })).toMatchObject({
      managementKeyConfigured: true,
      inferenceKeyConfigured: true,
      due: false,
      backfillComplete: true,
      lastStatus: "ok",
      nextSyncAt: new Date(NOW.getTime() + 6 * 3_600_000).toISOString()
    });

    // Forced: the same days again with one changed figure.  Same rows, new values.
    const forced = mockFetch((body) => {
      const day = "2026-11-28";
      if (kindOf(body) === "daily") return rowsReply([{ date__day: day, model: FLASH, request_count: 7, total_usage: 0.5, tokens_prompt: 10, tokens_completion: 5 }]);
      if (kindOf(body) === "latency") return rowsReply([{ date__hour: `${day} 09:00:00`, model: FLASH, request_count: 7, p50_generation_time: 20_000 }]);
      return rowsReply([]);
    });
    const refreshed = await records.syncOpenRouterRecords(userId, { fetcher: forced.fetcher, now: twoHoursLater, requestDelayMs: 0, force: true });
    expect(refreshed).toMatchObject({ status: "ok", mode: "refresh", windows: 1, requests: 4, backfillComplete: true });
    // The trailing window reaches back to the day before the last good copy, three days at least.
    expect(forced.calls.map((call) => `${call.kind} ${call.body.time_range.start}`)).toEqual([
      "daily 2026-11-26T00:00:00Z",
      "latency 2026-11-26T00:00:00Z",
      "totals 2026-11-26T00:00:00Z",
      "cost 2026-11-26T00:00:00Z"
    ]);
    const again = await records.syncOpenRouterRecords(userId, { fetcher: forced.fetcher, now: twoHoursLater, requestDelayMs: 0, force: true });
    expect(again.status).toBe("ok");
    const daily = await tableRows("openrouter_activity_daily", userId);
    expect(daily.map((row) => [row.date, row.requests, row.usage_usd])).toEqual([
      ["2026-11-01", 4, 0.12],
      ["2026-11-28", 7, 0.5]
    ]);
    expect(await tableRows("openrouter_model_hourly", userId)).toHaveLength(2);

    // Past six hours an unforced call runs again.
    const sevenHoursLater = new Date(twoHoursLater.getTime() + 7 * 3_600_000);
    expect(records.getOpenRouterSyncStatus(userId, { now: sevenHoursLater }).due).toBe(true);
    const due = mockFetch(() => rowsReply([]));
    const ran = await records.syncOpenRouterRecords(userId, { fetcher: due.fetcher, now: sevenHoursLater, requestDelayMs: 0 });
    expect(ran.status).toBe("ok");
    expect(due.calls.length).toBeGreaterThan(0);
  });

  it("does not let a later query blank the timing an earlier one stored", async () => {
    const { records } = await lib();
    const userId = await userWithKey("coalesce");
    await records.syncOpenRouterRecords(userId, { fetcher: mockFetch(standardReply(["2026-11"])).fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    // Next run: OpenRouter returns the same hour with a new count and no percentiles, and the
    // totals and cost queries return nothing for it.
    const later = new Date(NOW.getTime() + 3_600_000);
    const { fetcher } = mockFetch((body) => {
      if (kindOf(body) === "daily") return rowsReply([{ date__day: "2026-11-01", model: FLASH, request_count: 9 }]);
      if (kindOf(body) === "latency") return rowsReply([{ date__hour: "2026-11-01 14:00:00", model: FLASH, request_count: 9 }]);
      return rowsReply([]);
    });
    const rerun = await records.syncOpenRouterRecords(userId, { fetcher, now: later, requestDelayMs: 0, force: true, backfill: true, backfillMonths: 1 });
    expect(rerun).toMatchObject({ status: "ok", mode: "backfill" });
    const hourly = await tableRows("openrouter_model_hourly", userId);
    expect(hourly).toHaveLength(1);
    expect(hourly[0]).toMatchObject({
      hour: "2026-11-01 14:00:00",
      request_count: 9,
      p50_latency_ms: 900,
      p50_generation_ms: 41_000,
      total_request_count: 5,
      usage_usd: 0.03,
      fetched_at: later.toISOString()
    });
  });

  it("stops at the time budget and continues the history walk on the next call without waiting six hours", async () => {
    const { records } = await lib();
    const userId = await userWithKey("budget");
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const slow = mockFetch((body) => {
      clock += 30_000; // every request "takes" thirty seconds
      return standardReply(["2026-11", "2026-10"])(body);
    });
    const partial = await records.syncOpenRouterRecords(userId, { fetcher: slow.fetcher, now: NOW, requestDelayMs: 0, maxDurationMs: 60_000 });
    expect(partial).toMatchObject({ status: "partial", requests: 2, failedRequests: 0, backfillComplete: false });
    expect(partial.notes.join(" ")).toMatch(/time limit/);
    vi.restoreAllMocks();
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({ due: true, backfillComplete: false, backfillResumeMonth: "2026-11" });

    const rest = mockFetch(standardReply(["2026-11", "2026-10"]));
    const done = await records.syncOpenRouterRecords(userId, { fetcher: rest.fetcher, now: new Date(NOW.getTime() + 60_000), requestDelayMs: 0 });
    expect(done).toMatchObject({ status: "ok", backfillComplete: true });
    // It resumed at the month it had not finished.
    expect(rest.calls[0].body.time_range.start).toBe("2026-11-01T00:00:00Z");
    expect((await tableRows("openrouter_activity_daily", userId)).map((row) => row.date)).toEqual(["2026-10-01", "2026-11-01"]);
  });
});

describe("syncOpenRouterRecords: failures are soft", () => {
  it("records an HTTP 400 for one window and carries on with the rest", async () => {
    const { records } = await lib();
    const userId = await userWithKey("http400");
    const base = standardReply(["2026-11", "2026-10", "2026-09"]);
    const { fetcher, calls } = mockFetch((body) =>
      kindOf(body) === "latency" && body.time_range.start.startsWith("2026-09")
        ? { status: 400, payload: { error: { message: "time range not available for latency metrics" } } }
        : base(body)
    );
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(result).toMatchObject({ status: "partial", requests: 12, failedRequests: 1, backfillComplete: true, dailyRows: 3, hourlyRows: 2 });
    expect(result.notes).toEqual(["2026-09 hourly timing: HTTP 400 time range not available for latency metrics"]);
    // The September totals query and the August daily query still ran after the failure.
    expect(calls.slice(-2).map((call) => `${call.kind} ${call.body.time_range.start.slice(0, 7)}`)).toEqual(["totals 2026-09", "daily 2026-08"]);
    // The hole stays listed for the card, as timing only: September's daily figures are whole.
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({ incompleteMonths: ["2026-09"], dailyMissingMonths: [] });
    // A refusal is final for that window: the next run does not ask again.
    const next = mockFetch(() => rowsReply([]));
    await records.syncOpenRouterRecords(userId, { fetcher: next.fetcher, now: new Date(NOW.getTime() + 60_000), requestDelayMs: 0, force: true });
    expect(next.calls.every((call) => !call.body.time_range.start.startsWith("2026-09"))).toBe(true);
  });

  it("reaches back to the last daily copy, so a long pause never leaves an uncopied stretch (review 7)", async () => {
    const { records } = await lib();
    // An hourly query kept failing, so no full copy was ever recorded, but the daily figures were
    // copied up to ten days ago.  The next run must start from there, not from three days ago.
    const userId = await userWithKey("reachback");
    await seedSyncState(userId, { lastAttemptAt: new Date(NOW.getTime() - 10 * DAY_MS).toISOString(), lastSyncAt: null, dailyCopiedAt: new Date(NOW.getTime() - 10 * DAY_MS).toISOString() });
    const { fetcher, calls } = mockFetch(standardReply(["2026-11"]));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(result.mode).toBe("refresh");
    expect(calls[0]).toMatchObject({ kind: "daily" });
    expect(calls[0].body.time_range.start).toBe("2026-11-18T00:00:00Z");

    // Forty days back is more than one request may cover: the month walk restarts instead.
    const stale = await userWithKey("reachback-40");
    await seedSyncState(stale, { lastAttemptAt: new Date(NOW.getTime() - 40 * DAY_MS).toISOString(), lastSyncAt: null, dailyCopiedAt: new Date(NOW.getTime() - 40 * DAY_MS).toISOString() });
    const restart = mockFetch(standardReply(["2026-11"]));
    const restarted = await records.syncOpenRouterRecords(stale, { fetcher: restart.fetcher, now: NOW, requestDelayMs: 0 });
    expect(restarted.mode).toBe("backfill");
    expect(restart.calls[0].body.time_range.start).toBe("2026-11-01T00:00:00Z");
  });

  it("tells the card the daily figures reach now while an hourly query keeps failing (review vor-2)", async () => {
    const { records } = await lib();
    const { reconcileStatusLine } = await import("../app/admin/llm-usage/openrouter-reconcile");
    const userId = await userWithKey("daily-ahead");
    const base = standardReply(["2026-11"]);
    const { fetcher } = mockFetch((body) => (kindOf(body) === "cost" ? { status: 503, payload: null } : base(body)));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(result).toMatchObject({ status: "partial", lastSyncAt: null });
    const status = records.getOpenRouterSyncStatus(userId, { now: NOW });
    expect(status).toMatchObject({ lastSyncAt: null, dailyCopiedAt: NOW.toISOString() });
    const reconciliation = records.getOpenRouterReconciliation(userId, { sinceDays: 30, now: NOW });
    expect(reconciliation.comparedTo).toBe(NOW.toISOString());
    const line = reconcileStatusLine(status, reconciliation).replace(/ /g, " ");
    // Before the fix the line opened "The newest records have not been copied yet." above a span
    // that runs to today.
    expect(line).not.toContain("have not been copied yet");
    expect(line.startsWith("Daily figures copied Sun, Nov 29, 9:30 AM.  The newest hourly figures have not been fully copied yet.")).toBe(true);
    expect(line).toContain("Comparing Nov 1, 2026 to Nov 29, 2026.");
  });

  it("retries a month that failed for a passing reason on the next run", async () => {
    const { records } = await lib();
    const userId = await userWithKey("http503");
    const base = standardReply(["2026-11", "2026-10", "2026-09"]);
    let failOctober = true;
    const reply = (body: AnalyticsBody): Reply =>
      failOctober && kindOf(body) === "daily" && body.time_range.start.startsWith("2026-10") ? { status: 503, payload: null } : base(body);
    const first = mockFetch(reply);
    const result = await records.syncOpenRouterRecords(userId, { fetcher: first.fetcher, now: NOW, requestDelayMs: 0 });
    expect(result).toMatchObject({ status: "partial", failedRequests: 1, backfillComplete: true });
    expect(result.notes[0]).toBe("2026-10 daily usage: HTTP 503");
    expect((await tableRows("openrouter_activity_daily", userId)).map((row) => row.date)).toEqual(["2026-09-01", "2026-11-01"]);

    failOctober = false;
    const second = mockFetch(reply);
    const retried = await records.syncOpenRouterRecords(userId, { fetcher: second.fetcher, now: new Date(NOW.getTime() + 60_000), requestDelayMs: 0, force: true });
    expect(retried).toMatchObject({ status: "ok", mode: "refresh", failedRequests: 0 });
    expect(second.calls.some((call) => call.kind === "daily" && call.body.time_range.start === "2026-10-01T00:00:00Z")).toBe(true);
    expect((await tableRows("openrouter_activity_daily", userId)).map((row) => row.date)).toContain("2026-10-01");
  });

  it("gives up at once on a refused management key and never repeats a key in its notes", async () => {
    const { records } = await lib();
    const userId = await userWithKey("http401");
    const { fetcher, calls } = mockFetch(() => ({
      status: 401,
      payload: { error: { message: `invalid credentials for ${MANAGEMENT_KEY} (key id ${INFERENCE_KEY})` } }
    }));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ status: "failed", requests: 1, failedRequests: 1, dailyRows: 0, backfillComplete: false });
    const text = JSON.stringify(result);
    expect(text).toContain("HTTP 401");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(MANAGEMENT_KEY);
    expect(text).not.toContain(INFERENCE_KEY);
    // The failed attempt still counts for the six-hour guard, so a broken key is not hammered.
    const next = mockFetch(() => rowsReply([]));
    const skipped = await records.syncOpenRouterRecords(userId, { fetcher: next.fetcher, now: new Date(NOW.getTime() + 60_000), requestDelayMs: 0 });
    expect(skipped.status).toBe("skipped");
    expect(next.calls).toHaveLength(0);
  });

  it("stops after three unreachable requests and reports only the error name", async () => {
    const { records } = await lib();
    const userId = await userWithKey("network");
    const { fetcher, calls } = mockFetch(() => ({ throws: new TypeError(`fetch failed with header Bearer ${MANAGEMENT_KEY}`) }));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(calls).toHaveLength(3);
    expect(result).toMatchObject({ status: "failed", requests: 3, failedRequests: 3 });
    expect(result.notes[0]).toBe("2026-11 daily usage: TypeError");
    expect(JSON.stringify(result)).not.toContain(MANAGEMENT_KEY);
  });

  it("treats a reply in an unexpected shape as a failed request, not as empty history", async () => {
    const { records } = await lib();
    const userId = await userWithKey("shape");
    const { fetcher } = mockFetch(() => ({ payload: { rows: [] } }));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(result).toMatchObject({ status: "failed", failedRequests: 3, backfillComplete: false });
  });

  it("treats rows it cannot place as a failed read, never as a month with no traffic (review 10)", async () => {
    const { records } = await lib();
    const userId = await userWithKey("renamed");
    // OpenRouter renames the time key: every row still arrives, none can be placed in time.
    const { fetcher } = mockFetch(() => rowsReply([{ bucket_start: 1764374400, model: FLASH, request_count: 4, total_usage: 0.12 }]));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    // Before this fix every month read as empty: status ok, history declared complete, nothing copied.
    expect(result).toMatchObject({ status: "failed", failedRequests: 3, dailyRows: 0, backfillComplete: false });
    expect(result.notes[0]).toBe("2026-11 daily usage: rows could not be read (the reply format may have changed)");
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({ lastSyncAt: null, backfillResumeMonth: "2026-11", lastStatus: "failed" });
  });

  it("never blanks a stored figure when a later reply lacks it (review 10)", async () => {
    const { records } = await lib();
    const userId = await userWithKey("coalesce-daily");
    await records.syncOpenRouterRecords(userId, { fetcher: mockFetch(standardReply(["2026-11"])).fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    const later = new Date(NOW.getTime() + 3_600_000);
    const { fetcher } = mockFetch((body) => {
      switch (kindOf(body)) {
        case "daily":
          return rowsReply([{ date__day: "2026-11-01", model: FLASH, request_count: null, total_usage: null, tokens_prompt: 2000 }]);
        case "latency":
          return rowsReply([{ date__hour: "2026-11-01 14:00:00", model: FLASH, request_count: null, p50_latency: 950 }]);
        case "totals":
          return rowsReply([{ date__hour: "2026-11-01 14:00:00", model: FLASH, total_request_count: null }]);
        case "cost":
          return rowsReply([{ date__hour: "2026-11-01 14:00:00", model: FLASH, total_usage: null }]);
      }
    });
    const rerun = await records.syncOpenRouterRecords(userId, { fetcher, now: later, requestDelayMs: 0, force: true, backfill: true, backfillMonths: 1 });
    expect(rerun.status).toBe("ok");
    const daily = await tableRows("openrouter_activity_daily", userId);
    expect(daily).toHaveLength(1);
    expect(daily[0]).toMatchObject({ usage_usd: 0.12, requests: 4, prompt_tokens: 2000, completion_tokens: 200, fetched_at: later.toISOString() });
    const hourly = await tableRows("openrouter_model_hourly", userId);
    expect(hourly[0]).toMatchObject({ request_count: 4, total_request_count: 5, usage_usd: 0.03, p50_latency_ms: 950 });
  });

  it("gives up on a month in the run of its third failed attempt and keeps listing it as incomplete (review 7, vor-3)", async () => {
    const { records } = await lib();
    const userId = await userWithKey("gaveup");
    const base = standardReply(["2026-11", "2026-10", "2026-09"]);
    const reply = (body: AnalyticsBody): Reply =>
      kindOf(body) === "daily" && body.time_range.start.startsWith("2026-10") ? { status: 503, payload: null } : base(body);
    const asksOctober = (calls: ReturnType<typeof mockFetch>["calls"]) => calls.some((call) => call.body.time_range.start.startsWith("2026-10"));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await records.syncOpenRouterRecords(userId, { fetcher: mockFetch(reply).fetcher, now: new Date(NOW.getTime() + attempt * 60_000), requestDelayMs: 0, force: true });
      expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({ retryMonths: ["2026-10"], incompleteMonths: [], dailyMissingMonths: ["2026-10"] });
    }
    // Changed by review vor-3: the run of the last allowed attempt gives up on the month itself.
    // Before, the state still listed it as "asked again on the next sync" and the card said so,
    // while the next run dropped it without a request.
    const third = mockFetch(reply);
    const thirdRun = await records.syncOpenRouterRecords(userId, { fetcher: third.fetcher, now: new Date(NOW.getTime() + 2 * 60_000), requestDelayMs: 0, force: true });
    expect(asksOctober(third.calls)).toBe(true);
    expect(thirdRun.notes).toContain("2026-10: gave up after 3 failed attempts");
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({ retryMonths: [], incompleteMonths: ["2026-10"], dailyMissingMonths: ["2026-10"] });
    // The next run does not ask for it again, and the hole stays listed in the state.
    const last = mockFetch(reply);
    const fourth = await records.syncOpenRouterRecords(userId, { fetcher: last.fetcher, now: new Date(NOW.getTime() + 3 * 60_000), requestDelayMs: 0, force: true });
    expect(asksOctober(last.calls)).toBe(false);
    expect(fourth.notes).not.toContain("2026-10: gave up after 3 failed attempts");
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({ retryMonths: [], incompleteMonths: ["2026-10"], dailyMissingMonths: ["2026-10"] });
    // A later full copy of the month takes it off both lists.
    const healed = await records.syncOpenRouterRecords(userId, { fetcher: mockFetch(base).fetcher, now: new Date(NOW.getTime() + 5 * 60_000), requestDelayMs: 0, backfill: true });
    expect(healed.status).toBe("ok");
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({ incompleteMonths: [], dailyMissingMonths: [] });
  });

  it("lists as asked again only a month the next run really asks for (review vor-3)", async () => {
    const { records } = await lib();
    const userId = await userWithKey("retry-listing");
    // A state stored before the run gave up on its own: one month at the attempt cap, one now
    // older than the twelve months a sync asks for, and one the next run does ask for.
    await seedSyncState(userId, { retryMonths: { "2026-10": 3, "2025-10": 1, "2026-09": 1 }, incompleteMonths: ["2026-08"] });
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({
      retryMonths: ["2026-09"],
      incompleteMonths: ["2026-10", "2026-08", "2025-10"]
    });
    // And the next run does what the status said: it asks for September only.
    const { fetcher, calls } = mockFetch(standardReply(["2026-11", "2026-09"]));
    await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, force: true });
    const asked = new Set(calls.map((call) => call.body.time_range.start.slice(0, 7)));
    expect(asked.has("2026-09")).toBe(true);
    expect(asked.has("2026-10")).toBe(false);
    expect(asked.has("2025-10")).toBe(false);
  });

  it("never keeps or returns the key hash, even when OpenRouter echoes it in an error (review 5)", async () => {
    vi.stubEnv("ADMIN_USER_EMAILS", "admin@example.com");
    const { records } = await lib();
    const route = await import("../app/api/admin/openrouter-records/route");
    const userId = await userWithKey("echo");
    const base = standardReply(["2026-11"]);
    const { fetcher } = mockFetch((body) =>
      kindOf(body) === "latency"
        ? {
            status: 400,
            payload: { error: { message: `invalid value ${API_KEY_ID} for api_key_id (${API_KEY_ID.toUpperCase()}, ${API_KEY_ID.slice(0, 40)})` } }
          }
        : base(body)
    );
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    expect(result.notes[0]).toMatch(/^2026-11 hourly timing: HTTP 400 invalid value \[redacted\] for api_key_id/);
    const payload = await (
      await route.GET(
        new Request(`https://socratictrade.com/api/admin/openrouter-records?userId=${userId}`, {
          headers: {
            [AUTHENTICATED_EMAIL_HEADER]: "admin@example.com",
            [AUTHENTICATED_IDENTITY_SOURCE_HEADER]: AUTHENTICATED_IDENTITY_SOURCES.authJsSession
          }
        })
      )
    ).text();
    expect(payload).toContain("[redacted]");
    for (const text of [JSON.stringify(result), await storedSyncRow(userId), payload]) {
      const lower = text.toLowerCase();
      expect(lower).not.toContain(API_KEY_ID);
      expect(lower).not.toContain(API_KEY_ID.slice(0, 40));
      expect(text).not.toContain(MANAGEMENT_KEY);
      expect(text).not.toContain(INFERENCE_KEY);
    }
  });
});

describe("syncOpenRouterRecords: OpenRouter's BYOK split (D13)", () => {
  it("asks for byok_usage with the daily figures and copies it into byok_usage_usd", async () => {
    const { records } = await lib();
    const userId = await userWithKey("byok");
    const base = standardReply(["2026-11"]);
    const { fetcher, calls } = mockFetch((body) =>
      kindOf(body) === "daily"
        ? rowsReply([{ created_at__day: "2026-11-01", model: FLASH, request_count: 4, total_usage: 0.12, byok_usage: 0.1 }])
        : base(body)
    );
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    expect(result.status).toBe("ok");
    expect(calls.find((call) => call.kind === "daily")?.body.metrics).toEqual([
      "request_count",
      "total_usage",
      "tokens_prompt",
      "tokens_completion",
      "reasoning_tokens",
      "cached_tokens",
      "byok_usage"
    ]);
    expect((await tableRows("openrouter_activity_daily", userId))[0]).toMatchObject({ usage_usd: 0.12, byok_usage_usd: 0.1 });
    expect(records.getOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW }).totals.openRouterByokUsd).toBe(0.1);
  });

  it("asks once more without the split when a request with it is refused, and leaves it out for the rest of the run", async () => {
    const { records } = await lib();
    const userId = await userWithKey("byok-refused");
    const base = standardReply(["2026-11", "2026-10"]);
    const { fetcher, calls } = mockFetch((body) =>
      kindOf(body) === "daily" && body.metrics.includes("byok_usage") ? { status: 400, payload: { error: { message: "unknown metric byok_usage" } } } : base(body)
    );
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    // The refusal is not a failure: the daily copy went on without the split.  (Wording changed
    // by review vor-1: the note is written before the retry answers, so it cannot say "copied".)
    expect(result).toMatchObject({ status: "ok", failedRequests: 0, dailyRows: 2, backfillComplete: true });
    expect(result.notes).toEqual(["2026-11 daily usage: the BYOK split was refused (HTTP 400); asked again without it"]);
    expect(calls.filter((call) => call.kind === "daily").map((call) => call.body.metrics.includes("byok_usage"))).toEqual([true, false, false, false]);
    expect((await tableRows("openrouter_activity_daily", userId)).map((row) => row.byok_usage_usd)).toEqual([null, null]);
  });

  it("does not let a refused split make a run where everything failed read as partial", async () => {
    const { records } = await lib();
    const userId = await userWithKey("byok-allfail");
    const { fetcher, calls } = mockFetch((body) =>
      kindOf(body) === "daily" && body.metrics.includes("byok_usage") ? { status: 400, payload: { error: { message: "unknown metric" } } } : { status: 503, payload: null }
    );
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(calls).toHaveLength(4);
    expect(result).toMatchObject({ status: "failed", requests: 4, failedRequests: 3, dailyRows: 0 });
  });

  it("names the real failure first, and the refused split last, on the card too (review vor-1)", async () => {
    const { records } = await lib();
    const { reconcileStatusLine, syncSummary } = await import("../app/admin/llm-usage/openrouter-reconcile");
    const userId = await userWithKey("byok-first-note");
    const { fetcher } = mockFetch((body) =>
      kindOf(body) === "daily" && body.metrics.includes("byok_usage") ? { status: 400, payload: { error: { message: "unknown metric" } } } : { status: 503, payload: null }
    );
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(result.status).toBe("failed");
    // Before the fix the split note came first and the card gave it as the reason nothing was copied.
    expect(result.notes[0]).toBe("2026-11 daily usage: HTTP 503");
    expect(result.notes.at(-1)).toBe("2026-11 daily usage: the BYOK split was refused (HTTP 400); asked again without it");
    expect(syncSummary(result)).toContain("could not be read.  2026-11 daily usage: HTTP 503.");
    expect(syncSummary(result)).not.toContain("BYOK");
    const line = reconcileStatusLine(records.getOpenRouterSyncStatus(userId, { now: NOW }), null);
    expect(line).toContain("copied nothing: 2026-11 daily usage: HTTP 503.");
    expect(line).not.toContain("BYOK");
  });

  it("names a failed hourly query, not the refused split, as what a partial run did not finish (review vor-1)", async () => {
    const { records } = await lib();
    const { reconcileStatusLine, syncSummary } = await import("../app/admin/llm-usage/openrouter-reconcile");
    const userId = await userWithKey("byok-partial");
    const base = standardReply(["2026-11"]);
    const { fetcher } = mockFetch((body) => {
      if (kindOf(body) === "daily" && body.metrics.includes("byok_usage")) return { status: 400, payload: { error: { message: "unknown metric" } } };
      return kindOf(body) === "latency" ? { status: 503, payload: null } : base(body);
    });
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(result).toMatchObject({ status: "partial", failedRequests: 1, dailyRows: 1 });
    expect(result.notes).toEqual([
      "2026-11 hourly timing: HTTP 503",
      "2026-11 daily usage: the BYOK split was refused (HTTP 400); asked again without it"
    ]);
    expect(syncSummary(result)).toContain("1 of 6 requests to OpenRouter failed.  2026-11 hourly timing: HTTP 503.");
    const line = reconcileStatusLine(records.getOpenRouterSyncStatus(userId, { now: NOW }), null);
    expect(line).toContain("did not finish everything: 2026-11 hourly timing: HTTP 503.");
    expect(line).not.toContain("BYOK");
  });
});

describe("syncOpenRouterRecords: keys and the account write fence", () => {
  it("reports a missing management key without contacting OpenRouter", async () => {
    const { records } = await lib();
    const userId = await userWithKey("nomgmt");
    delete process.env.OPENROUTER_MANAGEMENT_KEY;
    const { fetcher, calls } = mockFetch(() => rowsReply([]));
    expect(await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, force: true })).toMatchObject({ status: "no-key", missingKey: "management", requests: 0 });
    expect(calls).toHaveLength(0);
    expect(records.getOpenRouterSyncStatus(userId)).toMatchObject({ managementKeyConfigured: false, inferenceKeyConfigured: true, due: false });
    // The admin key is the second name the management key may be stored under.
    process.env.OPENROUTER_ADMIN_KEY = MANAGEMENT_KEY;
    expect(records.getOpenRouterSyncStatus(userId).managementKeyConfigured).toBe(true);
  });

  it("skips a user with no OpenRouter key of their own, operator-funded failover included", async () => {
    const { records } = await lib();
    const userId = `u_nokey_${randomUUID().slice(0, 8)}`;
    // The operator's key would resolve for this user through the failover; it carries every
    // tenant's traffic, so it must not be copied under one user's scope.
    vi.stubEnv("LLM_OPERATOR_FALLBACK", "1");
    vi.stubEnv("OPENROUTER_API_KEY", "test-operator-key");
    const { fetcher, calls } = mockFetch(() => rowsReply([]));
    expect(await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, force: true })).toMatchObject({ status: "no-key", missingKey: "inference" });
    expect(calls).toHaveLength(0);
    expect(records.getOpenRouterSyncStatus(userId)).toMatchObject({ inferenceKeyConfigured: false, due: false });
  });

  it("refuses to write for an account whose deletion is prepared", async () => {
    const { db, records } = await lib();
    const { markUserDeletionPrepared } = await import("../src/lib/user-write-fence");
    const userId = await userWithKey("fenced");
    const database = db.getDb();
    database.transaction(() => markUserDeletionPrepared(database, userId, randomUUID(), new Date().toISOString())).immediate();
    const { fetcher, calls } = mockFetch(standardReply(["2026-11"]));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, force: true });
    expect(result).toMatchObject({ status: "fenced", requests: 0 });
    expect(calls).toHaveLength(0);
    expect(await tableRows("openrouter_activity_daily", userId)).toHaveLength(0);
  });

  it("refuses an erased account for good, even while it still has a key, before anything else (review 13)", async () => {
    const { db, records } = await lib();
    const { markUserDeletionCompleted, markUserDeletionPrepared } = await import("../src/lib/user-write-fence");
    const userId = await userWithKey("erased");
    const database = db.getDb();
    const generation = randomUUID();
    const at = new Date().toISOString();
    database
      .transaction(() => {
        markUserDeletionPrepared(database, userId, generation, at);
        markUserDeletionCompleted(database, userId, generation, at);
      })
      .immediate();
    const { fetcher, calls } = mockFetch(standardReply(["2026-11"]));
    expect(await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, force: true })).toMatchObject({ status: "fenced", requests: 0 });
    // The completed fence is the reason even when a key is missing too.
    delete process.env.OPENROUTER_MANAGEMENT_KEY;
    expect((await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, force: true })).status).toBe("fenced");
    expect(calls).toHaveLength(0);
    expect(await tableRows("openrouter_activity_daily", userId)).toHaveLength(0);
    expect(await storedSyncRow(userId)).toBe("");
  });

  it("stops writing the moment deletion is prepared in the middle of a sync", async () => {
    const { db, records } = await lib();
    const { markUserDeletionPrepared } = await import("../src/lib/user-write-fence");
    const userId = await userWithKey("midfence");
    const base = standardReply(["2026-11"]);
    const { fetcher, calls } = mockFetch((body, index) => {
      if (index === 1) {
        // Erasure is prepared while the second request is in flight.
        const database = db.getDb();
        database.transaction(() => markUserDeletionPrepared(database, userId, randomUUID(), new Date().toISOString())).immediate();
      }
      return base(body);
    });
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    expect(result.status).toBe("fenced");
    expect(calls).toHaveLength(2);
    // The rows of the request that came back after the fence were not written, and no sync
    // state was recorded for the account.
    expect(await tableRows("openrouter_model_hourly", userId)).toHaveLength(0);
    expect(records.getOpenRouterSyncStatus(userId).lastAttemptAt).toBeNull();
  });

  it("never returns or stores key material", async () => {
    const { db, records } = await lib();
    const userId = await userWithKey("secrets");
    const { fetcher } = mockFetch(standardReply(["2026-11", "2026-10"]));
    const result = await records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0 });
    const returned = JSON.stringify([
      result,
      records.getOpenRouterSyncStatus(userId, { now: NOW }),
      records.getOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW }),
      records.attributeHourlyToSeats(userId),
      records.listOpenRouterSeatLatency(userId)
    ]);
    const stored = JSON.stringify([
      await tableRows("openrouter_activity_daily", userId),
      await tableRows("openrouter_model_hourly", userId),
      db.getDb().prepare("SELECT namespace, key, value FROM durable_state WHERE namespace = 'openrouter-records-sync'").all()
    ]);
    for (const text of [returned, stored]) {
      expect(text).not.toContain(MANAGEMENT_KEY);
      expect(text).not.toContain(INFERENCE_KEY);
      expect(text).not.toContain(API_KEY_ID);
    }
    // Sync state is keyed by the opaque account token, not the user id.
    expect(stored).not.toContain(`"key":"${userId}"`);
    expect(records.openRouterApiKeyId(INFERENCE_KEY)).toBe(API_KEY_ID);
  });
});

describe("syncOpenRouterRecords: one run per account (review 6)", () => {
  async function seedLease(userId: string, leaseUntil: string, leaseId = "another-process") {
    const { db } = await lib();
    db.getDb()
      .prepare(
        `INSERT INTO durable_state (namespace, key, value, updated_at) VALUES ('openrouter-records-sync', ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(db.accountSubjectToken(userId), JSON.stringify({ leaseId, leaseUntil }), new Date().toISOString());
  }

  it("leaves an account alone while another process holds its lease, and takes over a lease that ran out", async () => {
    const { records } = await lib();
    const userId = await userWithKey("lease");
    await seedLease(userId, new Date(Date.now() + 60_000).toISOString());
    const held = mockFetch(standardReply(["2026-11"]));
    const skipped = await records.syncOpenRouterRecords(userId, { fetcher: held.fetcher, now: NOW, requestDelayMs: 0, force: true, backfillMonths: 1 });
    expect(skipped).toMatchObject({ status: "skipped", reason: "running", requests: 0 });
    expect(held.calls).toHaveLength(0);
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW })).toMatchObject({ running: true, due: false });

    // The other process died: its lease ran out, so this run takes the account over.
    await seedLease(userId, new Date(Date.now() - 1_000).toISOString(), "dead-process");
    const taken = mockFetch(standardReply(["2026-11"]));
    const ran = await records.syncOpenRouterRecords(userId, { fetcher: taken.fetcher, now: NOW, requestDelayMs: 0, force: true, backfillMonths: 1 });
    expect(ran.status).toBe("ok");
    expect(taken.calls.length).toBeGreaterThan(0);
    // Saving the state dropped this run's lease.
    const stored = JSON.parse(await storedSyncRow(userId)) as Record<string, unknown>;
    expect(stored).toMatchObject({ lastStatus: "ok", backfillComplete: true });
    expect(stored.leaseId).toBeUndefined();
    expect(records.getOpenRouterSyncStatus(userId, { now: NOW }).running).toBe(false);
  });

  it("builds on the state another process saved, not on a copy read before it", async () => {
    const { records } = await lib();
    const userId = await userWithKey("fresh-state");
    await records.syncOpenRouterRecords(userId, { fetcher: mockFetch(standardReply(["2026-11"])).fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    // Another process finishes a later run and stores its state behind this process's back.
    await seedSyncState(userId, { lastAttemptAt: new Date(NOW.getTime() + 60_000).toISOString(), lastSyncAt: new Date(NOW.getTime() + 60_000).toISOString() });
    const guarded = mockFetch(standardReply(["2026-11"]));
    const skipped = await records.syncOpenRouterRecords(userId, { fetcher: guarded.fetcher, now: new Date(NOW.getTime() + 2 * 3_600_000), requestDelayMs: 0 });
    expect(skipped).toMatchObject({ status: "skipped", reason: "recent", lastSyncAt: new Date(NOW.getTime() + 60_000).toISOString() });
    expect(guarded.calls).toHaveLength(0);
  });

  it("joins the running sync across module instances (the route and the scheduler bundles)", async () => {
    const { records } = await lib();
    const userId = await userWithKey("join");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { fetcher, calls } = mockFetch(async (body) => {
      await gate;
      return standardReply(["2026-11"])(body);
    });
    const first = records.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1 });
    vi.resetModules();
    const other = await import("../src/lib/openrouter-records");
    expect(other).not.toBe(records);
    const second = other.syncOpenRouterRecords(userId, { fetcher, now: NOW, requestDelayMs: 0, backfillMonths: 1, force: true });
    open();
    const [a, b] = await Promise.all([first, second]);
    expect(b).toBe(a);
    expect(a.status).toBe("ok");
    // One run's requests only.
    expect(calls).toHaveLength(4);
  });
});

describe("attributeOpenRouterHoursToSeats", () => {
  const hour = (hourKey: string, requestCount: number, modelPermaslug = FLASH) => ({
    hour: hourKey,
    modelPermaslug,
    requestCount,
    p50LatencyMs: 800,
    p50GenerationMs: 40_000,
    p90GenerationMs: 55_000
  });
  const call = (context: string, createdAt: string, model = "~google/gemini-flash-latest", latencyMs?: number) => ({ model, context, createdAt, latencyMs });

  it("gives an hour to the one seat every ledger row of the class has", async () => {
    const { records } = await lib();
    const out = records.attributeOpenRouterHoursToSeats(
      [hour("2026-08-10 14:00:00", 2), hour("2026-08-10 16:00:00", 1, "x-ai/grok-build-0.1-20260701")],
      [
        // The ledger knows the call by its alias; OpenRouter by the dated version.  Same class.
        call("strategy", "2026-08-10T14:05:00.000Z"),
        call("strategy-late", "2026-08-10T14:40:00.000Z", "google/gemini-3.7-flash"),
        call("strategy-bear", "2026-08-10T16:20:00.000Z", "x-ai/grok-build-0.1"),
        // Another class in the same hour does not disturb it.
        call("red-team", "2026-08-10T14:10:00.000Z", "anthropic/claude-sonnet-latest")
      ]
    );
    expect(out.mixed).toEqual([]);
    expect(out.unmatched).toEqual([]);
    expect(out.attributed).toEqual([
      { classId: "google-flash", seat: "green", hour: "2026-08-10 14:00:00", requestCount: 2, p50GenerationMs: 40_000, p90GenerationMs: 55_000, p50LatencyMs: 800, modelPermaslug: FLASH },
      { classId: "xai-grok", seat: "red", hour: "2026-08-10 16:00:00", requestCount: 1, p50GenerationMs: 40_000, p90GenerationMs: 55_000, p50LatencyMs: 800, modelPermaslug: "x-ai/grok-build-0.1-20260701" }
    ]);
  });

  it("reports an hour both seats used, or that other traffic shared, as mixed and never guesses", async () => {
    const { records } = await lib();
    const out = records.attributeOpenRouterHoursToSeats(
      [hour("2026-08-10 14:00:00", 2), hour("2026-08-10 15:00:00", 3)],
      [
        call("strategy", "2026-08-10T14:05:00.000Z"),
        call("red-team", "2026-08-10T14:25:00.000Z"),
        call("red-team-late", "2026-08-10T15:30:00.000Z"),
        // Query expansion on the same class: OpenRouter's percentile for the hour blends it in.
        call("rag-hyde", "2026-08-10T15:31:00.000Z"),
        call("chat", "2026-08-10T15:32:00.000Z")
      ]
    );
    expect(out.attributed).toEqual([]);
    expect(out.mixed).toEqual([
      { classId: "google-flash", hour: "2026-08-10 14:00:00", modelPermaslug: FLASH, requestCount: 2, seats: ["green", "red"], otherContexts: [] },
      { classId: "google-flash", hour: "2026-08-10 15:00:00", modelPermaslug: FLASH, requestCount: 3, seats: ["red"], otherContexts: ["chat", "rag-hyde"] }
    ]);
  });

  it("reports an hour with no ledger row of the class as unmatched", async () => {
    const { records } = await lib();
    const out = records.attributeOpenRouterHoursToSeats(
      [hour("2026-08-10 14:00:00", 2), hour("2026-08-10 09:00:00", 0)],
      [
        call("strategy", "2026-08-10T14:05:00.000Z", "anthropic/claude-sonnet-latest"),
        // Recorded half an hour into the next hour: too late to have started in this one.
        call("strategy", "2026-08-10T15:30:00.000Z")
      ]
    );
    expect(out.attributed).toEqual([]);
    expect(out.mixed).toEqual([]);
    // The zero-request hour is not a call at all, so it is not reported either.
    expect(out.unmatched).toEqual([{ classId: "google-flash", hour: "2026-08-10 14:00:00", modelPermaslug: FLASH, requestCount: 2 }]);
  });

  it("matches a call recorded just after the hour turned to the hour it started in", async () => {
    const { records } = await lib();
    // OpenRouter counts the call in hour 14 (when it started); the ledger stamped it at 15:02.
    const spill = records.attributeOpenRouterHoursToSeats([hour("2026-08-10 14:00:00", 1)], [call("red-team", "2026-08-10T15:02:10.000Z")]);
    expect(spill.attributed.map((row) => [row.hour, row.seat])).toEqual([["2026-08-10 14:00:00", "red"]]);

    // The hour's own rows already account for every request OpenRouter counted, so the early
    // row of the next hour belongs to that next hour and does not make this one mixed.
    const accounted = records.attributeOpenRouterHoursToSeats(
      [hour("2026-08-10 14:00:00", 1), hour("2026-08-10 15:00:00", 1)],
      [call("strategy", "2026-08-10T14:20:00.000Z"), call("red-team", "2026-08-10T15:02:10.000Z")]
    );
    expect(accounted.attributed.map((row) => [row.hour, row.seat])).toEqual([
      ["2026-08-10 14:00:00", "green"],
      ["2026-08-10 15:00:00", "red"]
    ]);

    // OpenRouter counted more than the hour's own rows explain and the only other candidate is
    // the other seat: mixed, not guessed.
    const unexplained = records.attributeOpenRouterHoursToSeats(
      [hour("2026-08-10 14:00:00", 2)],
      [call("strategy", "2026-08-10T14:20:00.000Z"), call("red-team", "2026-08-10T15:02:10.000Z")]
    );
    expect(unexplained.attributed).toEqual([]);
    expect(unexplained.mixed.map((row) => row.seats)).toEqual([["green", "red"]]);
  });

  it("does not give an hour to a seat when OpenRouter counted calls the ledger never recorded (review 1)", async () => {
    const { records } = await lib();
    // OpenRouter: three deepseek-r1 requests and one v4-pro request in the hour.  The ledger: one
    // Red call.  The three others have no ledger row, so their seat is unknown.
    const out = records.attributeOpenRouterHoursToSeats(
      [hour("2026-07-29 18:00:00", 3, "deepseek/deepseek-r1"), hour("2026-07-29 18:00:00", 1, "deepseek/deepseek-v4-pro-20260423")],
      [call("red-team", "2026-07-29T18:20:00.000Z", "deepseek/deepseek-v4-pro")]
    );
    expect(out.attributed).toEqual([]);
    expect(out.unexplained.map((row) => [row.classId, row.modelPermaslug, row.seat, row.classRequests, row.ledgerCalls])).toEqual([
      ["deepseek-pro", "deepseek/deepseek-r1", "red", 4, 1],
      ["deepseek-pro", "deepseek/deepseek-v4-pro-20260423", "red", 4, 1]
    ]);

    // Borrowing from the next hour explains only as many requests as that hour can spare.
    const short = records.attributeOpenRouterHoursToSeats([hour("2026-08-10 14:00:00", 2)], [call("red-team", "2026-08-10T15:02:10.000Z")]);
    expect(short.attributed).toEqual([]);
    expect(short.unexplained.map((row) => [row.hour, row.seat, row.classRequests, row.ledgerCalls])).toEqual([["2026-08-10 14:00:00", "red", 2, 1]]);
  });

  it("never lets one ledger row explain a request in two hours (review 1)", async () => {
    const { records } = await lib();
    // One Red call recorded at 15:02.  OpenRouter has a request at 14:00 (never recorded) and one
    // at 15:00.  The 15:02 row is the 15:00 request; it cannot also be the 14:00 one.
    const out = records.attributeOpenRouterHoursToSeats(
      [hour("2026-08-10 14:00:00", 1), hour("2026-08-10 15:00:00", 1)],
      [call("red-team", "2026-08-10T15:02:10.000Z")]
    );
    expect(out.attributed.map((row) => [row.hour, row.seat])).toEqual([["2026-08-10 15:00:00", "red"]]);
    expect(out.unmatched.map((row) => row.hour)).toEqual(["2026-08-10 14:00:00"]);
  });

  it("moves a call with a measured latency back to its start hour", async () => {
    const { records } = await lib();
    // Recorded at 15:00:30 after 45 s: it started at 14:59:45.
    const out = records.attributeOpenRouterHoursToSeats(
      [hour("2026-11-20 14:00:00", 1), hour("2026-11-20 15:00:00", 1)],
      [call("strategy", "2026-11-20T15:00:30.000Z", "~google/gemini-flash-latest", 45_000), call("red-team", "2026-11-20T15:20:00.000Z", "~google/gemini-flash-latest", 12_000)]
    );
    expect(out.attributed.map((row) => [row.hour, row.seat])).toEqual([
      ["2026-11-20 14:00:00", "green"],
      ["2026-11-20 15:00:00", "red"]
    ]);
  });
});

describe("listOpenRouterSeatLatency", () => {
  it("joins the stored hours to the user's ledger and honours sinceIso", async () => {
    const { db, records } = await lib();
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const userId = `u_seat_${randomUUID().slice(0, 8)}`;
    const insert = db.getDb().prepare(
      `INSERT INTO openrouter_model_hourly (scope, hour, model_permaslug, request_count, p50_latency_ms, p50_generation_ms, p90_generation_ms, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '2026-11-29T00:00:00.000Z')`
    );
    insert.run(`user:${userId}`, "2026-08-10 14:00:00", FLASH, 1, 800, 40_000, 55_000);
    insert.run(`user:${userId}`, "2026-08-12 09:00:00", "anthropic/claude-sonnet-5-20260801", 2, 600, 20_000, null);
    insert.run(`user:${userId}`, "2026-08-12 10:00:00", FLASH, 1, 700, 30_000, 31_000); // nothing in the ledger
    insert.run("user:someone-else", "2026-08-10 14:00:00", FLASH, 9, 1, 1, 1);
    const record = (context: string, model: string, createdAtOverride: string, user = userId) =>
      recordLlmUsage({ userId: user, provider: "openrouter", model, context, keySource: "user", promptTokens: 10, completionTokens: 5, createdAtOverride } as never);
    record("strategy", "~google/gemini-flash-latest", "2026-08-10T14:30:00.000Z");
    record("red-team", "anthropic/claude-sonnet-latest", "2026-08-12T09:10:00.000Z");
    record("red-team", "anthropic/claude-sonnet-latest", "2026-08-12T09:40:00.000Z");
    // Another user's ledger never attributes this user's hours.
    record("red-team", "~google/gemini-flash-latest", "2026-08-12T10:30:00.000Z", "someone-else");

    expect(records.listOpenRouterSeatLatency(userId)).toEqual([
      { classId: "google-flash", seat: "green", hour: "2026-08-10 14:00:00", requestCount: 1, p50GenerationMs: 40_000, p90GenerationMs: 55_000, p50LatencyMs: 800, modelPermaslug: FLASH },
      { classId: "anthropic-sonnet", seat: "red", hour: "2026-08-12 09:00:00", requestCount: 2, p50GenerationMs: 20_000, p90GenerationMs: null, p50LatencyMs: 600, modelPermaslug: "anthropic/claude-sonnet-5-20260801" }
    ]);
    expect(records.listOpenRouterSeatLatency(userId, { sinceIso: "2026-08-11T00:00:00.000Z" }).map((row) => row.hour)).toEqual(["2026-08-12 09:00:00"]);
    const report = records.attributeHourlyToSeats(userId);
    expect(report.unmatched).toEqual([{ classId: "google-flash", hour: "2026-08-12 10:00:00", modelPermaslug: FLASH, requestCount: 1 }]);
    expect(records.listOpenRouterSeatLatency("nobody")).toEqual([]);
  });

  it("counts only ledger rows sent through OpenRouter (review 4)", async () => {
    const { db, records } = await lib();
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const userId = `u_route_${randomUUID().slice(0, 8)}`;
    db.getDb()
      .prepare(
        `INSERT INTO openrouter_model_hourly (scope, hour, model_permaslug, request_count, p50_latency_ms, p50_generation_ms, p90_generation_ms, fetched_at)
         VALUES (?, '2026-08-10 14:00:00', ?, 1, 800, 40000, 55000, '2026-11-29T00:00:00.000Z')`
      )
      .run(`user:${userId}`, FLASH);
    // A Green call of the same class made on the direct Google route, not through OpenRouter:
    // it cannot be inside OpenRouter's figure for the hour.
    recordLlmUsage({
      userId,
      provider: "gemini",
      model: "gemini-flash-latest",
      context: "strategy",
      keySource: "user",
      promptTokens: 10,
      completionTokens: 5,
      createdAtOverride: "2026-08-10T14:30:00.000Z"
    } as never);
    expect(records.listOpenRouterSeatLatency(userId)).toEqual([]);
    expect(records.attributeHourlyToSeats(userId).unmatched.map((row) => row.hour)).toEqual(["2026-08-10 14:00:00"]);
  });
});

describe("OpenRouter reconciliation", () => {
  it("groups both sides by model class and computes the gap", async () => {
    const { records } = await lib();
    const { classes, totals } = records.buildOpenRouterReconciliation({
      openRouter: [
        { modelPermaslug: "google/gemini-3.7-flash-20260715", requests: 40, usd: 2.5, firstDate: "2026-07-20", lastDate: "2026-08-30" },
        // 2.5 of the 6.5 went through the account's own provider key (BYOK).
        { modelPermaslug: FLASH, requests: 100, usd: 6.5, byokUsd: 2.5, firstDate: "2026-09-02", lastDate: "2026-11-28" },
        { modelPermaslug: "google/gemini-flash-lite-20260801", requests: 10, usd: 0.1, firstDate: "2026-08-01", lastDate: "2026-08-02" },
        { modelPermaslug: "baai/bge-m3", requests: 500, usd: 0.4, firstDate: "2026-07-20", lastDate: "2026-11-28" }
      ],
      llm: [
        { model: "~google/gemini-flash-latest", calls: 120, usd: 3.02, billedUsd: 3.02 },
        // No billed amount: a price-table estimate.
        { model: "google/gemini-3.7-flash", calls: 10, usd: 1, billedUsd: 0 },
        { model: "anthropic/claude-sonnet-latest", calls: 6, usd: 0.9, billedUsd: 0.9 }
      ],
      rag: [{ model: "baai/bge-m3", calls: 480, usd: 0.35 }]
    });

    const byId = new Map(classes.map((row) => [row.classId, row]));
    // Flash: two dated versions on OpenRouter's side, two spellings on ours, one class.
    expect(byId.get("google-flash")).toMatchObject({
      classLabel: "Gemini Flash",
      openRouterRequests: 140,
      openRouterUsd: 9,
      openRouterByokUsd: 2.5,
      recordedCalls: 130,
      recordedUsd: 4.02,
      // Recorded USD keeps the billed and the estimated part apart (review 2).
      recordedBilledUsd: 3.02,
      recordedEstimatedUsd: 1,
      recordedLlmCalls: 130,
      recordedRagCalls: 0,
      requestGap: 10,
      usdGap: 4.98
    });
    expect(byId.get("google-flash")?.versions.map((version) => [version.modelPermaslug, version.model, version.requests])).toEqual([
      [FLASH, "google/gemini-3.8-flash", 100],
      ["google/gemini-3.7-flash-20260715", "google/gemini-3.7-flash", 40]
    ]);
    expect(byId.get("google-flash")?.recordedModels).toEqual([
      { model: "~google/gemini-flash-latest", calls: 120, usd: 3.02 },
      { model: "google/gemini-3.7-flash", calls: 10, usd: 1 }
    ]);
    // Flash Lite is its own class and is never folded into Flash.
    expect(byId.get("google-flash-lite")).toMatchObject({ openRouterRequests: 10, recordedCalls: 0, requestGap: 10, usdGap: 0.1 });
    // Recorded here but absent from OpenRouter's records: a minus gap.
    expect(byId.get("anthropic-sonnet")).toMatchObject({ openRouterRequests: 0, recordedCalls: 6, requestGap: -6, usdGap: -0.9, versions: [] });
    // Embeddings are metered in rag_usage, and count as recorded.
    const embedding = classes.find((row) => row.versions.some((version) => version.modelPermaslug === "baai/bge-m3"));
    // Embedding and rerank amounts are always estimates.
    expect(embedding).toMatchObject({
      openRouterRequests: 500,
      recordedCalls: 480,
      recordedRagCalls: 480,
      recordedLlmCalls: 0,
      recordedBilledUsd: 0,
      recordedEstimatedUsd: 0.35,
      requestGap: 20,
      usdGap: 0.05
    });
    // Largest OpenRouter spend first.
    expect(classes[0].classId).toBe("google-flash");
    expect(totals).toEqual({
      openRouterRequests: 650,
      openRouterUsd: 9.5,
      openRouterByokUsd: 2.5,
      recordedCalls: 616,
      recordedUsd: 5.27,
      recordedBilledUsd: 3.92,
      recordedEstimatedUsd: 1.35,
      requestGap: 34,
      usdGap: 4.23
    });
    expect(totals.requestGap).toBe(classes.reduce((sum, row) => sum + row.requestGap, 0));
  });

  it("compares the same span on both sides and windows by sinceDays", async () => {
    const { db, records } = await lib();
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const userId = `u_recon_${randomUUID().slice(0, 8)}`;
    expect(records.getOpenRouterReconciliation(userId, { sinceDays: 30, now: NOW })).toMatchObject({ hasOpenRouterRecords: false, classes: [], comparedFrom: null });

    const fetchedAt = "2026-11-29T12:00:00.000Z";
    const insert = db.getDb().prepare(
      `INSERT INTO openrouter_activity_daily (scope, date, model, model_permaslug, endpoint_id, usage_usd, byok_usage_usd, requests, fetched_at)
       VALUES (?, ?, 'google/gemini-3.8-flash', ?, '', ?, ?, ?, ?)`
    );
    insert.run(`user:${userId}`, "2026-09-10", FLASH, 2, null, 20, fetchedAt);
    insert.run(`user:${userId}`, "2026-11-20", FLASH, 3, 1.2, 30, fetchedAt);
    insert.run(`user:${userId}`, "2026-11-21", "google/gemini-3.9-flash-20261115", 1, null, 5, fetchedAt);
    insert.run("user:someone-else", "2026-11-20", FLASH, 99, null, 990, fetchedAt);
    // The last copy that reached "now" was at fetchedAt.
    await seedSyncState(userId, { lastSyncAt: fetchedAt, dailyCopiedAt: fetchedAt });
    const record = (createdAtOverride: string, extra: Record<string, unknown> = {}) =>
      recordLlmUsage({
        userId,
        provider: "openrouter",
        model: "~google/gemini-flash-latest",
        context: "strategy",
        keySource: "user",
        promptTokens: 1000,
        completionTokens: 100,
        billedCostUsd: 0.5,
        createdAtOverride,
        ...extra
      } as never);
    record("2026-08-01T10:00:00.000Z"); // before the first copied day: not compared
    record("2026-09-15T10:00:00.000Z");
    record("2026-11-20T10:00:00.000Z");
    record("2026-11-20T11:00:00.000Z", { requestCount: 3 }); // one row covering three requests
    record("2026-11-29T13:00:00.000Z"); // after the last copy: not compared yet
    record("2026-11-20T12:00:00.000Z", { provider: "gemini", model: "gemini-flash-latest", billedCostUsd: undefined }); // not routed through OpenRouter
    // A ledger row written before cost_source existed: its amount is a price-table estimate.
    db.getDb()
      .prepare(
        `INSERT INTO llm_usage (id, user_id, provider, model, context, key_source, cost_usd, created_at)
         VALUES (?, ?, 'openrouter', '~google/gemini-flash-latest', 'strategy', 'user', 0.25, '2026-11-20T09:00:00.000Z')`
      )
      .run(randomUUID(), userId);
    // An embedding call: metered in rag_usage, always an estimate.
    db.getDb()
      .prepare(
        `INSERT INTO rag_usage (id, user_id, operation, provider, model, cost_est_usd, created_at)
         VALUES (?, ?, 'embed', 'openrouter', 'baai/bge-m3', 0.01, '2026-11-20T09:30:00.000Z')`
      )
      .run(randomUUID(), userId);

    const allTime = records.getOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW });
    expect(allTime).toMatchObject({
      sinceDays: 0,
      hasOpenRouterRecords: true,
      comparedFrom: "2026-09-10T00:00:00.000Z",
      comparedTo: fetchedAt,
      copyOlderThanWindow: false,
      coverage: { firstDate: "2026-09-10", lastDate: "2026-11-21", fetchedAt }
    });
    const flashRow = allTime.classes.find((row) => row.classId === "google-flash");
    expect(flashRow).toMatchObject({
      openRouterRequests: 55,
      openRouterUsd: 6,
      openRouterByokUsd: 1.2,
      recordedCalls: 6,
      recordedUsd: 1.75,
      recordedBilledUsd: 1.5,
      recordedEstimatedUsd: 0.25,
      requestGap: 49,
      usdGap: 4.25
    });
    expect(flashRow?.versions.map((version) => [version.modelPermaslug, version.requests, version.firstDate, version.lastDate])).toEqual([
      [FLASH, 50, "2026-09-10", "2026-11-20"],
      ["google/gemini-3.9-flash-20261115", 5, "2026-11-21", "2026-11-21"]
    ]);
    expect(allTime.classes.find((row) => row.recordedRagCalls === 1)).toMatchObject({ recordedBilledUsd: 0, recordedEstimatedUsd: 0.01, openRouterRequests: 0 });
    expect(allTime.totals).toMatchObject({
      openRouterRequests: 55,
      openRouterByokUsd: 1.2,
      recordedCalls: 7,
      recordedUsd: 1.76,
      recordedBilledUsd: 1.5,
      recordedEstimatedUsd: 0.26,
      usdGap: 4.24
    });

    // Thirty days: the September day and the September call drop out on both sides.
    const month = records.getOpenRouterReconciliation(userId, { sinceDays: 30, now: NOW });
    expect(month.comparedFrom).toBe("2026-10-30T00:00:00.000Z");
    expect(month.classes.find((row) => row.classId === "google-flash")).toMatchObject({
      openRouterRequests: 35,
      openRouterUsd: 4,
      recordedCalls: 5,
      recordedUsd: 1.25,
      requestGap: 30,
      usdGap: 2.75
    });
  });

  it("ends the compared span at the last copy that reached now, not at the newest write (review 7c)", async () => {
    const { db, records } = await lib();
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const userId = `u_span_${randomUUID().slice(0, 8)}`;
    const insert = db.getDb().prepare(
      `INSERT INTO openrouter_activity_daily (scope, date, model, model_permaslug, endpoint_id, usage_usd, requests, fetched_at)
       VALUES (?, ?, 'google/gemini-3.8-flash', ?, '', 1, 10, ?)`
    );
    insert.run(`user:${userId}`, "2026-11-01", FLASH, "2026-11-20T12:00:00.000Z");
    insert.run(`user:${userId}`, "2026-11-20", FLASH, "2026-11-20T12:00:00.000Z");
    await seedSyncState(userId, { lastSyncAt: "2026-11-20T12:00:00.000Z", dailyCopiedAt: "2026-11-20T12:00:00.000Z" });
    // A later run's trailing query failed, but its retry of an older month stamped a fresh
    // fetched_at on that month's rows.  OpenRouter's figures still stop at Nov 20, 12:00.
    db.getDb().prepare("UPDATE openrouter_activity_daily SET fetched_at = '2026-11-29T15:00:00.000Z' WHERE scope = ? AND date = '2026-11-01'").run(`user:${userId}`);
    const record = (createdAtOverride: string) =>
      recordLlmUsage({ userId, provider: "openrouter", model: "~google/gemini-flash-latest", context: "strategy", keySource: "user", promptTokens: 10, completionTokens: 5, billedCostUsd: 0.1, createdAtOverride } as never);
    record("2026-11-20T10:00:00.000Z");
    record("2026-11-25T10:00:00.000Z"); // after the last good copy: OpenRouter's side has no record of it yet

    const out = records.getOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW });
    expect(out.comparedTo).toBe("2026-11-20T12:00:00.000Z");
    expect(out.classes[0]).toMatchObject({ openRouterRequests: 20, recordedCalls: 1, requestGap: 19 });

    // A window that starts after the copy ends compares nothing and says so.
    const stale = records.getOpenRouterReconciliation(userId, { sinceDays: 2, now: NOW });
    expect(stale).toMatchObject({ copyOlderThanWindow: true, classes: [], comparedFrom: "2026-11-27T00:00:00.000Z", comparedTo: "2026-11-20T12:00:00.000Z" });
    expect(stale.totals.recordedCalls).toBe(0);

    // With no record of any copy (rows written another way), the end of the newest copied day.
    const other = `u_nostate_${randomUUID().slice(0, 8)}`;
    insert.run(`user:${other}`, "2026-11-21", FLASH, "2026-11-29T15:00:00.000Z");
    expect(records.getOpenRouterReconciliation(other, { sinceDays: 0, now: NOW }).comparedTo).toBe("2026-11-22T00:00:00.000Z");
  });

  it("reads the recorded side once per span, in day slices that sum to the single read (review 3)", async () => {
    const { db, records } = await lib();
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    const userId = `u_cache_${randomUUID().slice(0, 8)}`;
    db.getDb()
      .prepare(
        `INSERT INTO openrouter_activity_daily (scope, date, model, model_permaslug, endpoint_id, usage_usd, requests, fetched_at)
         VALUES (?, '2026-11-25', 'google/gemini-3.8-flash', ?, '', 1, 10, '2026-11-28T12:00:00.000Z')`
      )
      .run(`user:${userId}`, FLASH);
    await seedSyncState(userId, { lastSyncAt: "2026-11-28T12:00:00.000Z", dailyCopiedAt: "2026-11-28T12:00:00.000Z" });
    const ragInsert = db.getDb().prepare(
      `INSERT INTO rag_usage (id, user_id, operation, provider, model, cost_est_usd, created_at) VALUES (?, ?, ?, 'openrouter', 'baai/bge-m3', 0.01, ?)`
    );
    // Three days of calls, including both edges of a day and the span's last instant.
    for (const at of ["2026-11-25T00:00:00.000Z", "2026-11-25T23:59:59.999Z", "2026-11-26T12:00:00.000Z", "2026-11-28T12:00:00.000Z"]) {
      ragInsert.run(randomUUID(), userId, "embed", at);
      recordLlmUsage({ userId, provider: "openrouter", model: "~google/gemini-flash-latest", context: "strategy", keySource: "user", promptTokens: 10, completionTokens: 5, billedCostUsd: 0.1, createdAtOverride: at } as never);
    }
    ragInsert.run(randomUUID(), userId, "rerank", "2026-11-27T08:00:00.000Z");
    ragInsert.run(randomUUID(), userId, "query", "2026-11-27T08:00:00.000Z"); // not an OpenRouter bill
    ragInsert.run(randomUUID(), userId, "embed", "2026-11-28T13:00:00.000Z"); // after the span

    const sliced = await records.loadOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW });
    const shape = (out: typeof sliced) => out.classes.map((row) => [row.classId, row.recordedLlmCalls, row.recordedLlmUsd, row.recordedRagCalls, row.recordedRagUsd]).sort();
    expect(sliced.totals).toMatchObject({ recordedCalls: 9, recordedBilledUsd: 0.4, recordedEstimatedUsd: 0.05 });

    // A row added inside the span after the first read is not seen while the cached read is fresh,
    // so a page that reloads or toggles windows does not re-read rag_usage ...
    ragInsert.run(randomUUID(), userId, "embed", "2026-11-26T13:00:00.000Z");
    expect((await records.loadOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW })).totals.recordedCalls).toBe(9);
    expect(records.getOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW }).totals.recordedCalls).toBe(9);
    // ... and a new copy (a new end of span) reads again: the single statement and the day slices agree.
    await seedSyncState(userId, { lastSyncAt: "2026-11-28T12:00:00.000Z", dailyCopiedAt: "2026-11-28T12:00:00.500Z" });
    const single = records.getOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW });
    await seedSyncState(userId, { lastSyncAt: "2026-11-28T12:00:00.000Z", dailyCopiedAt: "2026-11-28T12:00:00.600Z" });
    const slicedAgain = await records.loadOpenRouterReconciliation(userId, { sinceDays: 0, now: NOW });
    expect(single.totals.recordedCalls).toBe(10);
    expect(shape(slicedAgain)).toEqual(shape(single));
    expect(slicedAgain.totals).toEqual(single.totals);
  });
});

describe("admin OpenRouter records route", () => {
  const adminRequest = (path: string, init?: RequestInit) =>
    new Request(`https://socratictrade.com${path}`, {
      ...init,
      headers: {
        [AUTHENTICATED_EMAIL_HEADER]: "admin@example.com",
        [AUTHENTICATED_IDENTITY_SOURCE_HEADER]: AUTHENTICATED_IDENTITY_SOURCES.authJsSession,
        ...(init?.headers ?? {})
      }
    });

  it("is admin only", async () => {
    const route = await import("../app/api/admin/openrouter-records/route");
    const anonymous = new Request("https://socratictrade.com/api/admin/openrouter-records");
    expect((await route.GET(anonymous)).status).toBe(403);
    expect((await route.POST(new Request(anonymous.url, { method: "POST" }))).status).toBe(403);
  });

  it("returns the reconciliation and sync status without contacting OpenRouter or exposing a key", async () => {
    vi.stubEnv("ADMIN_USER_EMAILS", "admin@example.com");
    const { db } = await lib();
    const route = await import("../app/api/admin/openrouter-records/route");
    const userId = await userWithKey("route");
    db.getDb()
      .prepare(
        `INSERT INTO openrouter_activity_daily (scope, date, model, model_permaslug, endpoint_id, usage_usd, requests, fetched_at)
         VALUES (?, '2026-11-20', 'google/gemini-3.8-flash', ?, '', 1.5, 10, ?)`
      )
      .run(`user:${userId}`, FLASH, new Date().toISOString());

    const response = await route.GET(adminRequest(`/api/admin/openrouter-records?userId=${userId}&sinceDays=0`));
    expect(response.status).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      userId,
      sync: { managementKeyConfigured: true, inferenceKeyConfigured: true, lastSyncAt: null, due: true },
      reconciliation: { sinceDays: 0, hasOpenRouterRecords: true, totals: { openRouterRequests: 10, openRouterUsd: 1.5 } }
    });
    // An unknown window falls back to thirty days.
    const fallback = await (await route.GET(adminRequest(`/api/admin/openrouter-records?userId=${userId}&sinceDays=7`))).json();
    expect(fallback.reconciliation.sinceDays).toBe(30);
    for (const secret of [MANAGEMENT_KEY, INFERENCE_KEY, API_KEY_ID]) expect(text).not.toContain(secret);

    // POST with no management key: an honest "no-key" result, still no network.
    delete process.env.OPENROUTER_MANAGEMENT_KEY;
    const posted = await route.POST(adminRequest(`/api/admin/openrouter-records?userId=${userId}`, { method: "POST", body: JSON.stringify({ force: true }) }));
    expect(posted.status).toBe(200);
    expect(await posted.json()).toMatchObject({
      ok: true,
      result: { status: "no-key", missingKey: "management", requests: 0 },
      sync: { managementKeyConfigured: false, due: false }
    });
  });
});
