/**
 * ST-4692 (Part R4): GET /api/ops/llm-errors against a seeded database.  Every LLM failure in a
 * window, grouped by (context, model, error kind, HTTP status), redacted, user-scoped on request,
 * and bounded at 20,000 rows read.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = { DATABASE_URL: process.env.DATABASE_URL, OPS_DIAGNOSTIC_TOKEN: process.env.OPS_DIAGNOSTIC_TOKEN };
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const TOKEN = "ops-llm-errors-test-token";
const NOW = "2026-11-30T18:00:00.000Z";
// Built at runtime from parts so the source text holds no key-shaped literal (secret scanners).
const FAKE_KEY = ["sk-or-v1-", "aaaabbbb", "ccccdddd", "eeeeffff", "00001111", "22223333"].join("");

type Db = typeof import("../src/lib/db");
type Usage = typeof import("../src/lib/llm-usage");
type OpsRuns = typeof import("../src/lib/ops-runs");
type Route = typeof import("../app/api/ops/llm-errors/route");
let db: Db;
let usage: Usage;
let ops: OpsRuns;
let route: Route;

const suffix = randomUUID().slice(0, 8);
const USER_A = `ops-errors-a-${suffix}`;
const USER_B = `ops-errors-b-${suffix}`;
const USER_C = `ops-errors-c-${suffix}`;
const USER_D = `ops-errors-d-${suffix}`;

function auditAt(at: string, kind: string, payload: Record<string, unknown>, userId = USER_A): void {
  vi.setSystemTime(new Date(at));
  db.audit(kind, payload, userId);
}

// A route body is JSON from outside the test: kept `unknown` until `getOk` parses it against the
// fields the assertions read (never cast).  Loose objects keep every other key, so a `toEqual`
// still sees the whole object.
async function get(query: string, token: string | null = TOKEN): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const response = await route.GET(new Request(`http://localhost/api/ops/llm-errors${query}`, { headers }));
  const body: unknown = await response.json();
  return { status: response.status, body };
}

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-llm-errors-${randomUUID()}.db`)}`;
  db = await import("../src/lib/db");
  usage = await import("../src/lib/llm-usage");
  ops = await import("../src/lib/ops-runs");
  route = await import("../app/api/ops/llm-errors/route");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-25T00:00:00.000Z"));
  for (const [id, userId] of [
    [`acct-a-${suffix}`, USER_A],
    [`acct-b-${suffix}`, USER_B],
    [`acct-c-${suffix}`, USER_C]
  ] as const) {
    db.upsertConnectedAccount({ id, userId, broker: "alpaca", environment: "paper", accountNumber: `N-${id}`, label: id, isActive: true });
  }

  // User A, inside the default 24-hour window.
  auditAt("2026-11-30T15:00:00.000Z", "llm_call_latency", { runId: "run-1", step: "bull", model: "openai/gpt-5.5", ok: false, status: 402 });
  for (let i = 1; i <= 7; i += 1) {
    auditAt(`2026-11-30T15:0${i}:00.000Z`, "strategy_llm_failover", {
      runId: `run-${i}`,
      step: "bull",
      fromModel: "openai/gpt-5.5",
      httpStatus: 402,
      providerDetail: `[provider detail: HTTP 402; message "credits exhausted ${i % 6} for ${FAKE_KEY}"]`,
      toModel: "mistralai/mistral-large"
    });
  }
  auditAt("2026-11-30T15:10:00.000Z", "llm_call_latency", { runId: "run-ok", step: "bull", model: "openai/gpt-5.5", ok: true, status: 200 });
  auditAt("2026-11-30T15:20:00.000Z", "strategy_red_team_unavailable", { runId: "run-2", symbol: "CVS", side: "buy", reason: "Red Team review errored out.", failureKind: "timeout", heldForHuman: true });
  auditAt("2026-11-30T15:21:00.000Z", "red_team_llm_failover", { runId: "run-2", step: "red", fromModel: "anthropic/claude-opus", reason: "malformed_response", toModel: "google/gemini-pro" });
  auditAt("2026-11-30T15:30:00.000Z", "llm_step", { runId: "run-3", step: "bull", model: "minimax/m3", status: "completed" });
  auditAt("2026-11-30T15:31:00.000Z", "llm_step", { runId: "run-3", step: "bull", model: "minimax/m3", status: "failed", reason: "Green Team returned empty content after output truncation." });
  // W4: a completed step with a reason (an unparseable reply) counts as a failure.
  auditAt("2026-11-30T15:32:00.000Z", "llm_step", { runId: "run-4", step: "bull", model: "minimax/m3", status: "completed", proposalCount: 0, reason: "The reply was not valid JSON." });
  auditAt("2026-11-30T15:40:00.000Z", "rag_hyde_failed", { reason: "HTTP 404", provider: "openrouter", model: "google/gemini-flash" });
  auditAt("2026-11-30T15:41:00.000Z", "socratic_lessons_skipped", { reason: "llm_error", decisionIds: ["d1"] });
  auditAt("2026-11-30T15:42:00.000Z", "socratic_lessons_skipped", { reason: "batch_cap", decisionIds: ["d2"] });
  auditAt("2026-11-30T15:43:00.000Z", "post_mortem_reflection", { status: "failed", model: "openai/gpt-5.6", provider: "openrouter", reason: "Your OpenRouter key doesn't have access to this model." });
  auditAt("2026-11-30T15:44:00.000Z", "post_mortem_reflection", { status: "written", model: "openai/gpt-5.6" });
  auditAt("2026-11-30T15:45:00.000Z", "llm_side_call_failed", { job: "framework-review", context: "framework-review", model: "x/model", kind: "http", httpStatus: 429, detail: "<html><body>Too Many Requests</body></html>" });
  // User A, three days earlier (outside the default window).
  auditAt("2026-11-27T12:00:00.000Z", "strategy_llm_failover", { runId: "run-old", step: "bull", fromModel: "old/model", httpStatus: 500, toModel: "x" });
  // User B.
  auditAt("2026-11-30T16:00:00.000Z", "llm_provider_cooldown_set", { provider: "openrouter", kind: "billing", ttlMs: 3_600_000, httpStatus: 402, model: "mistralai/mistral-small", step: "bull", runId: "run-b" }, USER_B);

  const record = (at: string, entry: Partial<Parameters<Usage["recordLlmUsage"]>[0]>) =>
    usage.recordLlmUsage({ userId: USER_A, provider: "openrouter", keySource: "user", createdAtOverride: at, ...entry });
  record("2026-11-30T16:10:00.000Z", { model: "anthropic/claude-opus", context: "red-team", seat: "red", status: "error", runId: "run-1" });
  record("2026-11-30T16:11:00.000Z", { model: "anthropic/claude-opus", context: "red-team", seat: "red", status: "success", runId: "run-1" });
  record("2026-11-30T16:12:00.000Z", { model: "anthropic/claude-opus", context: "red-team", seat: "red", runId: "run-1" });
  record("2026-11-30T16:13:00.000Z", { userId: USER_B, model: "google/gemini-pro", context: "strategy", seat: "green", status: "timeout", runId: "run-b" });

  // User C, Nov 28: 20,005 failed latency receipts (for the row cap), written straight to the
  // table, plus one rare cooldown and one failed llm_usage row that a latency flood must not hide.
  const insert = db.getDb().prepare("INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload) VALUES (?, ?, NULL, ?, ?, ?)");
  db.getDb().transaction(() => {
    for (let i = 0; i < 20_005; i += 1) {
      const at = new Date(Date.parse("2026-11-28T00:00:00.000Z") + i * 1_000).toISOString();
      insert.run(randomUUID(), USER_C, at, "llm_call_latency", JSON.stringify({ runId: `c-${i}`, step: "bull", model: "c/model", ok: false, status: 503 }));
    }
    // User D, Nov 26: 20,005 successful latency receipts and, older than all of them, one failure.
    for (let i = 0; i < 20_005; i += 1) {
      const at = new Date(Date.parse("2026-11-26T01:00:00.000Z") + i * 1_000).toISOString();
      insert.run(randomUUID(), USER_D, at, "llm_call_latency", JSON.stringify({ runId: `d-${i}`, step: "bull", model: "d/model", ok: true, status: 200 }));
    }
    insert.run(randomUUID(), USER_D, "2026-11-26T00:30:00.000Z", "llm_call_latency", JSON.stringify({ runId: "d-old", step: "bull", model: "d/model", ok: false, status: 500 }));
  })();
  auditAt("2026-11-28T12:00:00.000Z", "llm_provider_cooldown_set", { provider: "openrouter", kind: "rate_limit", ttlMs: 60_000, httpStatus: 429, model: "c/model", step: "bull", runId: "c-cool" }, USER_C);
  record("2026-11-28T12:01:00.000Z", { userId: USER_C, model: "c/model", context: "strategy", seat: "green", status: "error", runId: "c-usage" });
  // User D, Nov 25: 20,005 successes newer than one failure; only the failure is an error.
  db.getDb().transaction(() => {
    for (let i = 0; i < 20_005; i += 1) {
      const at = new Date(Date.parse("2026-11-25T01:00:00.000Z") + i * 1_000).toISOString();
      insert.run(randomUUID(), USER_D, at, "llm_call_latency", JSON.stringify({ runId: `e-${i}`, step: "bull", model: "e/model", ok: true, status: 200 }));
    }
    insert.run(randomUUID(), USER_D, "2026-11-25T12:00:00.000Z", "llm_call_latency", JSON.stringify({ runId: "e-new", step: "bull", model: "e/model", ok: false, status: 502 }));
  })();
  vi.setSystemTime(new Date(NOW));
}, 300_000);

// The token set in beforeEach is put back to its captured value (or removed when it was unset) by
// the afterAll at the top of this file, never deleted here (Kody: restore, not delete).
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  ops.resetOpsReadCacheForTests();
  vi.setSystemTime(new Date(NOW));
  process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
});

const GroupSchema = z.looseObject({
  context: z.string(),
  model: z.string().nullable(),
  errorKind: z.string(),
  httpStatus: z.number().nullable(),
  count: z.number(),
  sources: z.record(z.string(), z.number()),
  sampleRunIds: z.array(z.string()),
  messages: z.array(z.string()),
  firstAt: z.string(),
  lastAt: z.string()
});
type Group = z.infer<typeof GroupSchema>;
const LlmErrorsBody = z.looseObject({
  window: z.looseObject({ since: z.string(), until: z.string(), clamped: z.boolean() }),
  groups: z.array(GroupSchema),
  totals: z.looseObject({ receipts: z.number(), byContext: z.record(z.string(), z.number()) }),
  rowsRead: z.number(),
  truncated: z.boolean(),
  truncatedSources: z.array(z.string()),
  buildMeta: z.looseObject({ cacheHit: z.boolean() })
});
type LlmErrorsBody = z.infer<typeof LlmErrorsBody>;

/** GET a query the route answers with 200, and its body parsed against what the assertions read. */
async function getOk(query: string): Promise<LlmErrorsBody> {
  const { status, body } = await get(query);
  expect(status, query).toBe(200);
  return LlmErrorsBody.parse(body);
}

const find = (groups: Group[], match: Partial<Group>) =>
  groups.find((g) => {
    const fields: Record<string, unknown> = g;
    return Object.entries(match).every(([k, v]) => fields[k] === v);
  });
/** The group that matches, or a failure that names the match (instead of a non-null assertion). */
const findOne = (groups: Group[], match: Partial<Group>): Group => {
  const group = find(groups, match);
  if (!group) throw new Error(`no group matches ${JSON.stringify(match)}`);
  return group;
};

describe("GET /api/ops/llm-errors", () => {
  it("refuses a caller without the token", async () => {
    expect((await get("", null)).status).toBe(401);
  });

  it("groups every failure of the last 24 hours, redacted", async () => {
    const body = await getOk(`?userId=${USER_A}`);
    expect(body.window).toEqual({ since: "2026-11-29T18:00:00.000Z", until: NOW, clamped: false });
    const groups = body.groups;
    const credits = findOne(groups, { context: "strategy", model: "openai/gpt-5.5", errorKind: "http_error", httpStatus: 402 });
    expect(credits).toMatchObject({ count: 8, sources: { strategy_llm_failover: 7, llm_call_latency: 1 }, firstAt: "2026-11-30T15:00:00.000Z", lastAt: "2026-11-30T15:07:00.000Z" });
    expect(credits.sampleRunIds).toHaveLength(5);
    expect(credits.messages).toHaveLength(5);
    expect(new Set(credits.messages).size).toBe(5);
    // Newest first: run-7's message ("credits exhausted 1") leads.
    expect(credits.messages[0]).toContain("credits exhausted 1");
    expect(find(groups, { context: "red-team", errorKind: "timeout" })).toMatchObject({ count: 1, messages: ["Red Team review errored out."] });
    expect(find(groups, { context: "red-team", model: "anthropic/claude-opus", errorKind: "malformed_response" })).toMatchObject({ count: 1 });
    expect(find(groups, { context: "red-team", model: "anthropic/claude-opus", errorKind: "error" })).toMatchObject({ count: 1, sources: { llm_usage: 1 }, sampleRunIds: ["run-1"] });
    expect(find(groups, { context: "strategy", model: "minimax/m3", errorKind: "step_failed" })).toMatchObject({ count: 2 });
    expect(find(groups, { context: "rag-hyde" })).toMatchObject({ count: 1, model: "google/gemini-flash" });
    expect(find(groups, { context: "outcome-postmortem", errorKind: "llm_error" })).toMatchObject({ count: 1 });
    expect(find(groups, { context: "post-mortem" })).toMatchObject({ count: 1, model: "openai/gpt-5.6" });
    expect(find(groups, { context: "framework-review" })).toMatchObject({ errorKind: "http", httpStatus: 429, messages: ["Too Many Requests"] });
    // Successes, the batch-cap skip, a written post-mortem and the old row are not failures in this window.
    expect(body.totals.receipts).toBe(17);
    expect(body.totals.byContext).toMatchObject({ strategy: 10, "red-team": 3 });
    expect(find(groups, { model: "old/model" })).toBeUndefined();
    const text = JSON.stringify(body);
    expect(text).not.toContain("aaaabbbb");
    expect(text).not.toContain(USER_B);
    expect(body.truncated).toBe(false);
    expect(body.truncatedSources).toEqual([]);
    // rowsRead counts every row the statements examined, not only the failures: 15 rows of the
    // rare kinds (the batch-cap skip and the written post-mortem included), 2 failed llm_usage
    // rows (user B's is examined, then dropped by the userId match), 3 llm_step rows and 2
    // latency receipts (the OK one included).
    expect(body.rowsRead).toBe(22);
  });

  it("isolates users when userId is given, and covers every user without it", async () => {
    const b = await getOk(`?userId=${USER_B}`);
    expect(b.groups.map((g) => `${g.context}|${g.model}|${g.errorKind}`).sort()).toEqual([
      "strategy|google/gemini-pro|timeout",
      "strategy|mistralai/mistral-small|cooldown_billing"
    ]);
    const all = await getOk("");
    expect(all.totals.receipts).toBe(19);
  });

  it("filters by context or seat, model and kind", async () => {
    const red = await getOk(`?userId=${USER_A}&context=red`);
    expect(red.groups.every((g) => g.context === "red-team")).toBe(true);
    expect(red.totals.receipts).toBe(3);
    const model = await getOk(`?userId=${USER_A}&model=OPENAI/GPT-5.5`);
    expect(model.totals.receipts).toBe(8);
    const kind = await getOk(`?kind=cooldown_billing`);
    expect(kind.totals.receipts).toBe(1);
    const source = await getOk(`?userId=${USER_A}&kind=strategy_llm_failover`);
    expect(source.totals.receipts).toBe(7);
  });

  it("reaches older failures with since and caps the span at 31 days", async () => {
    const older = await getOk(`?userId=${USER_A}&since=2026-11-27T00:00:00Z`);
    expect(find(older.groups, { model: "old/model" })).toMatchObject({ count: 1, httpStatus: 500 });
    const long = await getOk(`?userId=${USER_A}&since=2026-01-01T00:00:00Z`);
    expect(long.window.clamped).toBe(true);
    expect((await get("?until=garbage")).status).toBe(400);
  });

  it("stops at 20,000 rows read, says which source was cut, and a latency flood never hides a rare failure", async () => {
    const body = await getOk(`?userId=${USER_C}&since=2026-11-28T00:00:00Z&until=2026-11-29T00:00:00Z`);
    expect(body.rowsRead).toBe(20_000);
    expect(body.truncated).toBe(true);
    expect(body.truncatedSources).toEqual(["llm_call_latency"]);
    // The rare cooldown and the failed llm_usage row are read before the flood.
    expect(find(body.groups, { context: "strategy", model: "c/model", errorKind: "cooldown_rate_limit" })).toMatchObject({ count: 1, httpStatus: 429, sampleRunIds: ["c-cool"] });
    expect(find(body.groups, { context: "strategy", model: "c/model", errorKind: "error" })).toMatchObject({ count: 1, sources: { llm_usage: 1 }, sampleRunIds: ["c-usage"] });
    // The latency read gets the 19,998 rows left; its last row only proves there were more.
    const latency = findOne(body.groups, { context: "strategy", model: "c/model", httpStatus: 503 });
    expect(latency.count).toBe(19_997);
    // Newest first: the oldest eight latency rows are the ones left out.
    expect(latency.firstAt).toBe(new Date(Date.parse("2026-11-28T00:00:00.000Z") + 8_000).toISOString());
  });

  it("counts the rows examined toward the cap, not only the failures among them", async () => {
    // 20,005 successful receipts are newer than the one failure: the cap is spent on them.
    const hidden = await getOk(`?userId=${USER_D}&since=2026-11-26T00:00:00Z&until=2026-11-27T00:00:00Z`);
    expect(hidden.rowsRead).toBe(20_000);
    expect(hidden.truncated).toBe(true);
    expect(hidden.truncatedSources).toEqual(["llm_call_latency"]);
    expect(hidden.groups).toEqual([]);
    // The failure is newer than 20,005 successes: it is read, and the cut is still reported.
    const found = await getOk(`?userId=${USER_D}&since=2026-11-25T00:00:00Z&until=2026-11-26T00:00:00Z`);
    expect(found.rowsRead).toBe(20_000);
    expect(found.truncatedSources).toEqual(["llm_call_latency"]);
    expect(found.groups).toEqual([expect.objectContaining({ model: "e/model", httpStatus: 502, count: 1, sampleRunIds: ["e-new"] })]);
  });

  it("caches a parameter set for 30 seconds", async () => {
    expect((await getOk(`?userId=${USER_B}`)).buildMeta).toEqual({ cacheHit: false, cacheTtlSeconds: 30 });
    expect((await getOk(`?userId=${USER_B}`)).buildMeta.cacheHit).toBe(true);
  });
});
