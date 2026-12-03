/**
 * ST-4692 (Part R5): token mirrors of the session model-stats view and the admin LLM stats view.
 * Each mirror must return exactly what its source route returns for the same user and window, so
 * an agent with the read token sees the numbers the owner sees.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  OPS_DIAGNOSTIC_TOKEN: process.env.OPS_DIAGNOSTIC_TOKEN,
  ADMIN_REINDEX_TOKEN: process.env.ADMIN_REINDEX_TOKEN
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const TOKEN = "ops-model-stats-test-token";
const ADMIN = "ops-model-stats-admin-token";
const NOW = "2026-11-30T18:00:00.000Z";

type Db = typeof import("../src/lib/db");
let db: Db;
let opsRuns: typeof import("../src/lib/ops-runs");
let opsModelStats: typeof import("../app/api/ops/model-stats/route");
let opsLlmStats: typeof import("../app/api/ops/llm-stats/route");
let sessionModelStats: typeof import("../app/api/llm-usage/model-stats/route");
let adminLlmStats: typeof import("../app/api/admin/llm-stats/route");
let resetModelStatsCache: () => void;

// A route body is JSON from outside the test: kept `unknown`, and each field an assertion reads is
// parsed against its shape first (never cast).  Loose objects keep every other key.
const JsonRecord = z.record(z.string(), z.unknown());
const StatsBody = z.looseObject({ stats: z.array(z.unknown()) });
const UserIdsBody = z.looseObject({ userIds: z.array(z.string()) });
const AllTimeBody = z.looseObject({ allTime: z.array(z.unknown()) });

async function json(response: Response): Promise<{ status: number; body: unknown }> {
  const body: unknown = await response.json();
  return { status: response.status, body };
}

const opsGet = (route: { GET: (r: Request) => Promise<Response> }, path: string, token: string | null = TOKEN) =>
  route.GET(new Request(`http://localhost${path}`, { headers: token ? { "x-ops-token": token } : {} })).then(json);

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-model-stats-${randomUUID()}.db`)}`;
  db = await import("../src/lib/db");
  opsRuns = await import("../src/lib/ops-runs");
  opsModelStats = await import("../app/api/ops/model-stats/route");
  opsLlmStats = await import("../app/api/ops/llm-stats/route");
  sessionModelStats = await import("../app/api/llm-usage/model-stats/route");
  adminLlmStats = await import("../app/api/admin/llm-stats/route");
  resetModelStatsCache = (await import("../src/lib/model-stats-report")).resetModelStatsReportCacheForTests;
  const { recordLlmUsage } = await import("../src/lib/llm-usage");

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  const rows: Array<[string, string, "green" | "red", number, "success" | "error" | "timeout"]> = [
    ["strategy", "anthropic/claude-sonnet-latest", "green", 3_000, "success"],
    ["strategy", "anthropic/claude-sonnet-latest", "green", 4_000, "error"],
    ["red-team", "google/gemini-pro", "red", 2_000, "success"],
    ["red-team", "google/gemini-pro", "red", 9_000, "timeout"]
  ];
  for (const [i, [context, model, seat, latencyMs, status]] of rows.entries()) {
    recordLlmUsage({
      userId: "local",
      provider: "openrouter",
      keySource: "user",
      model,
      context,
      seat,
      status,
      latencyMs,
      promptTokens: 1_000,
      completionTokens: 200,
      billedCostUsd: 0.01,
      createdAtOverride: new Date(Date.parse(NOW) - (i + 1) * 86_400_000).toISOString()
    });
  }
}, 300_000);

// The tokens set in beforeEach are put back to their captured values (or removed when they were
// unset) by the afterAll at the top of this file, never deleted here (Kody: restore, not delete).
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  opsRuns.resetOpsReadCacheForTests();
  resetModelStatsCache();
  vi.setSystemTime(new Date(NOW));
  process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
  process.env.ADMIN_REINDEX_TOKEN = ADMIN;
});

describe("GET /api/ops/model-stats", () => {
  it("refuses a caller without the token", async () => {
    expect((await opsGet(opsModelStats, "/api/ops/model-stats", null)).status).toBe(401);
  });

  it("returns exactly the session route's body when one user exists", async () => {
    for (const query of ["", "?sinceDays=30", "?sinceDays=90"]) {
      const session = await json(await sessionModelStats.GET(new Request(`http://localhost/api/llm-usage/model-stats${query}`)));
      const mirror = await opsGet(opsModelStats, `/api/ops/model-stats${query}`);
      expect(session.status).toBe(200);
      expect(mirror.status).toBe(200);
      expect(mirror.body).toEqual(session.body);
    }
    const mirror = await opsGet(opsModelStats, "/api/ops/model-stats");
    expect(StatsBody.parse(mirror.body).stats.length).toBeGreaterThan(0);
  });

  it("answers an unsupported window with 400, as the session route does", async () => {
    const mirror = await opsGet(opsModelStats, "/api/ops/model-stats?sinceDays=7");
    const session = await json(await sessionModelStats.GET(new Request("http://localhost/api/llm-usage/model-stats?sinceDays=7")));
    expect(mirror).toEqual(session);
    expect(mirror.status).toBe(400);
  });

  it("needs userId once several users exist, and answers 404 for an unknown one", async () => {
    db.upsertConnectedAccount({ id: `acct-local-${randomUUID()}`, userId: "local", broker: "alpaca", environment: "paper", accountNumber: "L-1", label: "Local", isActive: true });
    db.upsertConnectedAccount({ id: `acct-other-${randomUUID()}`, userId: "u_0123456789abcdef01234567", broker: "alpaca", environment: "paper", accountNumber: "O-1", label: "Other", isActive: true });
    const ambiguous = await opsGet(opsModelStats, "/api/ops/model-stats");
    expect(ambiguous.status).toBe(400);
    expect([...UserIdsBody.parse(ambiguous.body).userIds].sort()).toEqual(["local", "u_0123456789abcdef01234567"]);
    const chosen = await opsGet(opsModelStats, "/api/ops/model-stats?userId=local");
    const session = await json(await sessionModelStats.GET(new Request("http://localhost/api/llm-usage/model-stats")));
    expect(chosen.status).toBe(200);
    expect(chosen.body).toEqual(session.body);
    expect((await opsGet(opsModelStats, "/api/ops/model-stats?userId=nobody")).status).toBe(404);
  });
});

describe("GET /api/ops/llm-stats", () => {
  const admin = (query: string) =>
    adminLlmStats.GET(new Request(`http://localhost/api/admin/llm-stats${query}`, { headers: { "x-admin-token": ADMIN } })).then(json);
  const withoutTime = (body: unknown) => {
    const rest = { ...JsonRecord.parse(body) };
    delete rest.generatedAt;
    return rest;
  };

  it("refuses a caller without the token", async () => {
    expect((await opsGet(opsLlmStats, "/api/ops/llm-stats", null)).status).toBe(401);
  });

  it("returns the admin route's body for each role, user and custom window", async () => {
    for (const query of ["", "?role=green", "?role=red", "?role=all&userId=local", "?role=green&sinceIso=2026-11-27"]) {
      const source = await admin(query);
      const mirror = await opsGet(opsLlmStats, `/api/ops/llm-stats${query}`);
      expect(source.status, query).toBe(200);
      expect(mirror.status, query).toBe(200);
      expect(withoutTime(mirror.body), query).toEqual(withoutTime(source.body));
    }
    const green = await opsGet(opsLlmStats, "/api/ops/llm-stats?role=green");
    expect(AllTimeBody.parse(green.body).allTime.length).toBeGreaterThan(0);
  });

  it("answers a bad role or sinceIso with 400, as the admin route does", async () => {
    for (const query of ["?role=strategist", "?sinceIso=garbage"]) {
      const mirror = await opsGet(opsLlmStats, `/api/ops/llm-stats${query}`);
      expect(mirror).toEqual(await admin(query));
      expect(mirror.status).toBe(400);
    }
  });
});
