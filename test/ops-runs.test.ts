/**
 * ST-4692 (Part R): GET /api/ops/runs against a seeded database.
 *
 * Seeded runs (all times UTC, "now" = 2026-11-30 18:00):
 *   run1  user A, completed 15:00-15:04.  Green failed over (HTTP 402 with a provider detail that
 *         carries a fake key) from gpt-5.5 to mistral-large; Red failed over once, approved AAPL at
 *         half, approved MSFT (held for a human) and rejected TSLA (audit only).  Two decoys: a
 *         run1 receipt 2.5 hours after the finish (outside its window) and a row under USER B that
 *         names run1's id (another user's data).
 *   run2  user A, failed 16:00-16:03, origin manual.  Red was unavailable (soft timeout), NVDA held
 *         for a human, the run summary is an HTML broker page with a fake key.
 *   run3  user A, completed 17:00-17:02.  Green failed over on a timeout; the abandoned attempt
 *         replied late at 17:12 and was metered ($0.05).
 *   run4  user B, completed 15:01-15:03.
 *   run5  user A, four days earlier (outside the default window), 4,100 latency receipts and one
 *         unparseable-reply receipt (timeline cap and read order).
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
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

const TOKEN = "ops-runs-test-token";
const NOW = "2026-11-30T18:00:00.000Z";
// Built at runtime from parts so the source text holds no key-shaped literal (secret scanners).
const FAKE_KEY = ["sk-or-v1-", "aaaabbbb", "ccccdddd", "eeeeffff", "00001111", "22223333"].join("");

type Db = typeof import("../src/lib/db");
type Usage = typeof import("../src/lib/llm-usage");
type OpsRuns = typeof import("../src/lib/ops-runs");
type Route = typeof import("../app/api/ops/runs/route");
let db: Db;
let usage: Usage;
let ops: OpsRuns;
let route: Route;

const suffix = randomUUID().slice(0, 8);
const USER_A = `ops-runs-a-${suffix}`;
const USER_B = `ops-runs-b-${suffix}`;
const ACCOUNT_A = `acct-a-${suffix}`;
const ACCOUNT_B = `acct-b-${suffix}`;
const LABEL_A = `Ops Runs Paper A ${suffix}`;
const RUN1 = randomUUID();
const RUN2 = randomUUID();
const RUN3 = randomUUID();
const RUN4 = randomUUID();
const RUN5 = randomUUID();
const RUN6 = randomUUID();
const RUN7 = randomUUID();
const RUN8 = randomUUID();
const RUN9 = randomUUID();

function auditAt(at: string, kind: string, payload: Record<string, unknown>, userId = USER_A, accountId: string | undefined = ACCOUNT_A): void {
  vi.setSystemTime(new Date(at));
  db.audit(kind, payload, userId, accountId);
}

function insertRun(row: { id: string; userId: string; accountId: string; startedAt: string; finishedAt: string | null; status: string; summary: string; origin?: string }): void {
  db.getDb()
    .prepare(
      `INSERT INTO strategy_runs (id, user_id, connected_account_id, account_number, started_at, finished_at, status, summary, origin, owner_instance)
       VALUES (?, ?, ?, 'ACCT-NUM-HIDDEN', ?, ?, ?, ?, ?, 'test-instance')`
    )
    .run(row.id, row.userId, row.accountId, row.startedAt, row.finishedAt, row.status, row.summary, row.origin ?? "autonomous");
}

function insertProposal(row: { id: string; runId: string; userId: string; createdAt: string; status: string; proposal: Record<string, unknown>; errorMessage?: string }): void {
  db.getDb()
    .prepare(
      `INSERT INTO trade_proposals (id, run_id, user_id, account_number, created_at, proposal, decision, status, trade_thesis_tag, symbol, error_message)
       VALUES (?, ?, ?, 'ACCT-NUM-HIDDEN', ?, ?, '{}', ?, ?, ?, ?)`
    )
    .run(row.id, row.runId, row.userId, row.createdAt, JSON.stringify(row.proposal), row.status, String(row.proposal.tradeThesisTag ?? "momentum"), String(row.proposal.symbol), row.errorMessage ?? null);
}

function usageAt(at: string, entry: Partial<Parameters<Usage["recordLlmUsage"]>[0]>): void {
  usage.recordLlmUsage({
    userId: USER_A,
    provider: "openrouter",
    keySource: "user",
    connectedAccountId: ACCOUNT_A,
    promptTokens: 100,
    completionTokens: 50,
    createdAtOverride: at,
    ...entry
  });
}

// A route body is JSON from outside the test: checked to be an object at run time (never cast).
// Its deep run-detail fields are left open for the assertions below, which fail on any missing one.
const JsonBody = z.record(z.string(), z.any());
type JsonBody = z.infer<typeof JsonBody>;

async function get(query: string, token: string | null = TOKEN): Promise<{ status: number; body: JsonBody }> {
  const headers: Record<string, string> = token ? { "x-ops-token": token } : {};
  const response = await route.GET(new Request(`http://localhost/api/ops/runs${query}`, { headers }));
  return { status: response.status, body: JsonBody.parse(await response.json()) };
}

const P1 = randomUUID();
const P2 = randomUUID();
const P3 = randomUUID();
const P7 = randomUUID();
const P8 = randomUUID();

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-runs-${randomUUID()}.db`)}`;
  db = await import("../src/lib/db");
  usage = await import("../src/lib/llm-usage");
  ops = await import("../src/lib/ops-runs");
  route = await import("../app/api/ops/runs/route");

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-25T00:00:00.000Z"));
  db.upsertConnectedAccount({ id: ACCOUNT_A, userId: USER_A, broker: "alpaca", environment: "paper", accountNumber: "PAPER-A", label: LABEL_A, isActive: true });
  db.upsertConnectedAccount({ id: ACCOUNT_B, userId: USER_B, broker: "alpaca", environment: "paper", accountNumber: "PAPER-B", label: "Ops Runs Paper B", isActive: true });

  // ── run1 ──
  insertRun({ id: RUN1, userId: USER_A, accountId: ACCOUNT_A, startedAt: "2026-11-30T15:00:00.000Z", finishedAt: "2026-11-30T15:04:00.000Z", status: "completed", summary: "Evaluated 3 proposal(s). Scheduled run proposed 3 Trades." });
  auditAt("2026-11-30T15:00:01.000Z", "model_rotation_pick", { runId: RUN1, outcome: "picked", green: "openai/gpt-5.5" });
  auditAt("2026-11-30T15:00:02.000Z", "llm_step", { runId: RUN1, step: "bull", label: "Green Team proposal", provider: "openrouter", model: "openai/gpt-5.5", status: "started" });
  auditAt("2026-11-30T15:00:10.000Z", "llm_call_latency", { runId: RUN1, step: "bull", provider: "openrouter", model: "openai/gpt-5.5", durationMs: 800, late: false, ok: false, status: 402 });
  auditAt("2026-11-30T15:00:11.000Z", "strategy_llm_failover", {
    runId: RUN1,
    step: "bull",
    fromModel: "openai/gpt-5.5",
    fromProvider: "openrouter",
    httpStatus: 402,
    providerDetail: `[provider detail: HTTP 402; model openai/gpt-5.5; message "credits exhausted for ${FAKE_KEY}"]`,
    toModel: "mistralai/mistral-large",
    toProvider: "openrouter"
  });
  auditAt("2026-11-30T15:00:30.000Z", "llm_step", { runId: RUN1, step: "bull", provider: "openrouter", model: "mistralai/mistral-large", status: "completed", proposalCount: 3 });
  auditAt("2026-11-30T15:01:00.000Z", "red_team_llm_failover", { runId: RUN1, step: "red", fromModel: "anthropic/claude-opus", fromProvider: "openrouter", httpStatus: 503, toModel: "google/gemini-pro", toProvider: "openrouter" });
  auditAt("2026-11-30T15:01:05.000Z", "red_team_approved_at_half", { runId: RUN1, symbol: "AAPL", side: "buy", thesisTag: "momentum", reason: "trim size", model: "google/gemini-pro", haircut: "0.5x" });
  auditAt("2026-11-30T15:01:10.000Z", "proposal_rejected_by_red_team", { runId: RUN1, symbol: "TSLA", side: "buy", thesisTag: "momentum", reason: "valuation stretched", model: "google/gemini-pro" });
  auditAt("2026-11-30T15:03:59.000Z", "strategy_run", {
    runId: RUN1,
    status: "completed",
    summary: "Evaluated 3 proposal(s).",
    accountNumber: "ACCT-NUM-HIDDEN",
    proposals: [{ id: P1, status: "placed", reasons: [], proposal: { symbol: "AAPL" } }],
    llmSteps: [{ step: "bull", status: "completed", model: "mistralai/mistral-large", responseAttempts: [] }],
    marketScan: { omitted: true, source: "test", scannedSymbols: 10, topSymbols: ["AAPL", "MSFT"] }
  });
  // Decoy 1: a run1 receipt 2.5 hours after its finish (outside start-5min .. finish+60min).
  auditAt("2026-11-30T17:30:00.000Z", "llm_call_latency", { runId: RUN1, step: "bull", model: "decoy-outside-window", ok: false, status: 500 });
  // Decoy 2: another user's row that names run1's id.
  auditAt("2026-11-30T15:02:00.000Z", "strategy_llm_failover", { runId: RUN1, step: "bull", fromModel: "decoy-other-user", httpStatus: 400, toModel: "x" }, USER_B, ACCOUNT_B);
  insertProposal({
    id: P1,
    runId: RUN1,
    userId: USER_A,
    createdAt: "2026-11-30T15:01:06.000Z",
    status: "placed",
    proposal: {
      symbol: "AAPL",
      side: "buy",
      tradeThesisTag: "momentum",
      proposedByModel: "mistralai/mistral-large",
      reviewedByModel: "google/gemini-pro",
      greenServedByFallback: { fromModel: "openai/gpt-5.5", reason: "HTTP 402", attempt: 2, attempts: 3 },
      redTeamVerdict: { verdict: "approve-at-half", rejected: false, available: true, reason: "trim size", model: "google/gemini-pro", trigger: "all_openings" },
      modelSelection: { green: { mode: "set", set: ["openai/gpt-5.5", "mistralai/mistral-large"], attempt: 2, failoverFrom: "openai/gpt-5.5", ownerSet: true }, red: { mode: "single", effort: "high" } }
    }
  });
  insertProposal({
    id: P2,
    runId: RUN1,
    userId: USER_A,
    createdAt: "2026-11-30T15:01:20.000Z",
    status: "proposed",
    proposal: {
      symbol: "MSFT",
      side: "buy",
      reviewedByModel: "google/gemini-pro",
      redTeamVerdict: { verdict: "approve", rejected: false, available: true, reason: "fine", model: "google/gemini-pro" },
      holdReason: "other",
      humanReviewReasons: [{ code: "rationale_diversity", title: "Rationale collapse", summary: "Every idea cited the same catalyst." }]
    }
  });
  db.getDb()
    .prepare(
      `INSERT INTO model_decision_ledger (id, user_id, connected_account_id, run_id, decided_at, symbol, side, proposal_status, executed, outcome_basis, outcome_status, return_pct, red_verdict, first_recorded_at, updated_at)
       VALUES (?, ?, ?, ?, '2026-11-30T15:01:06.000Z', 'AAPL', 'buy', 'placed', 1, 'position', 'open', 1.5, 'approve-at-half', '2026-11-30T15:05:00.000Z', '2026-11-30T15:05:00.000Z')`
    )
    .run(P1, USER_A, ACCOUNT_A, RUN1);
  usageAt("2026-11-30T15:00:30.000Z", { runId: RUN1, seat: "green", model: "mistralai/mistral-large", context: "strategy", status: "success", billedCostUsd: 0.01, attemptIndex: 2, selectionMode: "set", reasoningEffort: "medium", providerRequestId: "gen-1764514830-abcDEF123", latencyMs: 2000 });
  usageAt("2026-11-30T15:01:00.000Z", { runId: RUN1, seat: "red", model: "google/gemini-pro", context: "red-team", status: "success", billedCostUsd: 0.002 });
  usageAt("2026-11-30T15:01:05.000Z", { runId: RUN1, seat: "red", model: "google/gemini-pro", context: "red-team", status: "success", billedCostUsd: 0.002 });
  usageAt("2026-11-30T17:30:00.000Z", { runId: RUN1, seat: "green", model: "decoy-outside-window", context: "strategy-late", billedCostUsd: 1 });
  usageAt("2026-11-30T15:02:00.000Z", { userId: USER_B, connectedAccountId: ACCOUNT_B, runId: RUN1, seat: "green", model: "decoy-other-user", context: "strategy", status: "error", billedCostUsd: 5 });

  // ── run2 ──
  insertRun({
    id: RUN2,
    userId: USER_A,
    accountId: ACCOUNT_A,
    startedAt: "2026-11-30T16:00:00.000Z",
    finishedAt: "2026-11-30T16:03:00.000Z",
    status: "failed",
    origin: "manual",
    summary: `Broker cannot place orders: Tradier HTTP 502: <html><head><title>502 Bad Gateway</title></head><body><h1>bad gateway</h1></body></html> key=${FAKE_KEY}`
  });
  auditAt("2026-11-30T16:00:05.000Z", "llm_step", { runId: RUN2, step: "bull", model: "m-green", status: "started" });
  auditAt("2026-11-30T16:00:20.000Z", "llm_step", { runId: RUN2, step: "bull", model: "m-green", status: "completed", proposalCount: 1 });
  auditAt("2026-11-30T16:01:00.000Z", "llm_call_latency", { runId: RUN2, step: "red", provider: "openrouter", model: "anthropic/claude-opus", durationMs: 90000, late: false, ok: false, error: "Strategy LLM soft timeout after 90000ms" });
  auditAt("2026-11-30T16:01:01.000Z", "strategy_red_team_unavailable", { runId: RUN2, symbol: "NVDA", side: "buy", reason: "Red Team review errored out.", failureKind: "timeout", heldForHuman: true });
  auditAt("2026-11-30T16:02:59.000Z", "strategy_run", { runId: RUN2, status: "failed", summary: "Broker cannot place orders", llmSteps: [{ step: "bull", status: "completed", model: "m-green" }] });
  insertProposal({
    id: P3,
    runId: RUN2,
    userId: USER_A,
    createdAt: "2026-11-30T16:01:02.000Z",
    status: "proposed",
    errorMessage: `placing failed: HTTP 403 ${FAKE_KEY}`,
    proposal: {
      symbol: "NVDA",
      side: "buy",
      holdReason: "red_team_unavailable",
      humanReviewReasons: [{ code: "initial_red_team", title: "Red Team review unavailable", summary: "The adversarial review could not run (timeout)." }],
      redTeamVerdict: { rejected: false, available: false, reason: "Red Team review errored out.", failureKind: "timeout", model: "anthropic/claude-opus" },
      modelSelection: { red: { mode: "set", ownerSet: true, unavailable: { reason: "others_unservable", message: "No other reviewer can be served." } } }
    }
  });
  // A timed-out call has no tokens, so no cost.
  usageAt("2026-11-30T16:01:00.000Z", { runId: RUN2, seat: "red", model: "anthropic/claude-opus", context: "red-team", status: "timeout", attemptIndex: 1, promptTokens: undefined, completionTokens: undefined });

  // ── run3 ──
  insertRun({ id: RUN3, userId: USER_A, accountId: ACCOUNT_A, startedAt: "2026-11-30T17:00:00.000Z", finishedAt: "2026-11-30T17:02:00.000Z", status: "completed", summary: "Evaluated 1 proposal(s)." });
  auditAt("2026-11-30T17:00:05.000Z", "llm_step", { runId: RUN3, step: "bull", model: "m3", status: "started" });
  auditAt("2026-11-30T17:01:00.000Z", "llm_call_latency", { runId: RUN3, step: "bull", model: "m3", ok: false, late: false, error: "Strategy LLM soft timeout after 60000ms" });
  auditAt("2026-11-30T17:01:01.000Z", "strategy_llm_failover", { runId: RUN3, step: "bull", fromModel: "m3", reason: "transport_or_timeout", toModel: "m4" });
  auditAt("2026-11-30T17:01:30.000Z", "llm_step", { runId: RUN3, step: "bull", model: "m4", status: "completed", proposalCount: 1 });
  auditAt("2026-11-30T17:01:58.000Z", "strategy_run", { runId: RUN3, status: "completed", summary: "Evaluated 1 proposal(s)." });
  auditAt("2026-11-30T17:12:00.000Z", "llm_call_latency", { runId: RUN3, step: "bull", model: "m3", ok: true, late: true, status: 200, durationMs: 720000 });
  auditAt("2026-11-30T17:12:00.500Z", "llm_late_response", { runId: RUN3, step: "bull", model: "m3", ok: true, late: true, status: 200, textSnippet: "[]", metered: true });
  usageAt("2026-11-30T17:01:30.000Z", { runId: RUN3, seat: "green", model: "m4", context: "strategy", status: "success", billedCostUsd: 0.02 });
  usageAt("2026-11-30T17:12:00.000Z", { runId: RUN3, seat: "green", model: "m3", context: "strategy-late", billedCostUsd: 0.05 });

  // ── run4 (user B) ──
  insertRun({ id: RUN4, userId: USER_B, accountId: ACCOUNT_B, startedAt: "2026-11-30T15:01:00.000Z", finishedAt: "2026-11-30T15:03:00.000Z", status: "completed", summary: "Evaluated 0 proposal(s)." });
  auditAt("2026-11-30T15:01:30.000Z", "llm_step", { runId: RUN4, step: "bull", model: "b-model", status: "completed" }, USER_B, ACCOUNT_B);

  // ── run5: 2,050 receipts, written straight to the table (the read path is what is under test) ──
  insertRun({ id: RUN5, userId: USER_A, accountId: ACCOUNT_A, startedAt: "2026-11-26T10:00:00.000Z", finishedAt: "2026-11-26T10:05:00.000Z", status: "completed", summary: "busy run" });
  const insert = db.getDb().prepare("INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload) VALUES (?, ?, ?, ?, 'llm_call_latency', ?)");
  db.getDb().transaction(() => {
    // More latency receipts than the detail read takes (4,000), so the read order matters.
    for (let i = 0; i < 4_100; i += 1) {
      const at = new Date(Date.parse("2026-11-26T10:00:00.000Z") + i * 100).toISOString();
      insert.run(randomUUID(), USER_A, ACCOUNT_A, at, JSON.stringify({ runId: RUN5, step: "bull", model: "m5", ok: true, status: 200, durationMs: i }));
    }
  })();
  db.getDb()
    .prepare("INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload) VALUES (?, ?, ?, '2026-11-26T10:00:00.050Z', 'strategy_bull_unparseable', ?)")
    .run(randomUUID(), USER_A, ACCOUNT_A, JSON.stringify({ runId: RUN5, provider: "openrouter", model: "m5", finishReason: "stop", textSnippet: "Sure! Here are some trades" }));

  // ── run6: 205 Red rejections (audit-only proposals), more than the 200-proposal detail cap ──
  insertRun({ id: RUN6, userId: USER_A, accountId: ACCOUNT_A, startedAt: "2026-11-26T12:00:00.000Z", finishedAt: "2026-11-26T12:05:00.000Z", status: "completed", summary: "many rejections" });
  const insertRejection = db
    .getDb()
    .prepare("INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload) VALUES (?, ?, ?, ?, 'proposal_rejected_by_red_team', ?)");
  db.getDb().transaction(() => {
    for (let i = 0; i < 205; i += 1) {
      const at = new Date(Date.parse("2026-11-26T12:01:00.000Z") + i * 1_000).toISOString();
      insertRejection.run(randomUUID(), USER_A, ACCOUNT_A, at, JSON.stringify({ runId: RUN6, symbol: `S${i}`, side: "buy", reason: "no edge", model: "google/gemini-pro" }));
    }
  })();

  // ── run7: one Red rejection stored as a row AND audited (strategy.ts writes both), one audit-only ──
  insertRun({ id: RUN7, userId: USER_A, accountId: ACCOUNT_A, startedAt: "2026-11-26T14:00:00.000Z", finishedAt: "2026-11-26T14:05:00.000Z", status: "completed", summary: "stored and audited rejection" });
  auditAt("2026-11-26T14:01:00.000Z", "proposal_rejected_by_red_team", { runId: RUN7, symbol: "ABBV", side: "buy", thesisTag: "momentum", reason: "stale quote", model: "openai/gpt-6.1-sol" });
  insertProposal({
    id: P7,
    runId: RUN7,
    userId: USER_A,
    createdAt: "2026-11-26T14:01:00.100Z",
    status: "rejected_by_red_team",
    proposal: { symbol: "ABBV", side: "buy", tradeThesisTag: "momentum", redTeamVerdict: { verdict: "reject", reason: "stale quote", model: "openai/gpt-6.1-sol" } }
  });
  auditAt("2026-11-26T14:02:00.000Z", "proposal_rejected_by_red_team", { runId: RUN7, symbol: "MSFT", side: "buy", thesisTag: "momentum", reason: "no edge", model: "openai/gpt-6.1-sol" });

  // ── run8: a stored rejection whose JSON is longer than the detail read's 400,000-character cut, so
  // the detail path cannot parse it; it must still pair with its audit (review finding, ST-4733) ──
  insertRun({ id: RUN8, userId: USER_A, accountId: ACCOUNT_A, startedAt: "2026-11-26T16:00:00.000Z", finishedAt: "2026-11-26T16:05:00.000Z", status: "completed", summary: "long stored rejection" });
  auditAt("2026-11-26T16:01:00.000Z", "proposal_rejected_by_red_team", { runId: RUN8, symbol: "NVDA", side: "sell", thesisTag: "momentum", reason: "no edge", model: "openai/gpt-6.1-sol" });
  insertProposal({
    id: P8,
    runId: RUN8,
    userId: USER_A,
    createdAt: "2026-11-26T16:01:00.100Z",
    status: "rejected_by_red_team",
    proposal: { symbol: "NVDA", side: "sell", tradeThesisTag: "momentum", rationale: "x".repeat(400_100) }
  });

  // ── run9: an approval-time Red re-review failure recorded after the run finished (ST-4715) ──
  insertRun({ id: RUN9, userId: USER_A, accountId: ACCOUNT_A, startedAt: "2026-11-26T18:00:00.000Z", finishedAt: "2026-11-26T18:05:00.000Z", status: "completed", summary: "clean run, later re-review failure" });
  auditAt("2026-11-26T18:30:00.000Z", "red_team_rereview_after_broker_minimum", { runId: RUN9, symbol: "ABBV", side: "buy", available: false, timedOut: true, ownerApprovalReason: "Red re-review timed out at approval." });

  vi.setSystemTime(new Date(NOW));
  process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
}, 300_000);

// The token set above is put back to its captured value (or removed when it was unset) by the
// afterAll at the top of this file, never deleted here (Kody: restore, not delete).
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  ops.resetOpsReadCacheForTests();
  vi.setSystemTime(new Date(NOW));
  process.env.OPS_DIAGNOSTIC_TOKEN = TOKEN;
});

describe("GET /api/ops/runs: list", () => {
  it("refuses a caller without the token", async () => {
    expect((await get("", null)).status).toBe(401);
    expect((await get("", "wrong-token")).status).toBe(401);
  });

  it("lists every user's runs in the last 48 hours, newest first", async () => {
    const { status, body } = await get("");
    expect(status).toBe(200);
    expect(body.mode).toBe("list");
    expect(body.window).toEqual({ since: "2026-11-28T18:00:00.000Z", until: NOW, clamped: false });
    expect(body.runs.map((run: { id: string }) => run.id)).toEqual([RUN3, RUN2, RUN4, RUN1]);
    expect(body.truncated).toEqual({ runs: false, audits: false, usage: false, proposals: false });
  });

  it("summarizes the run with a Green failover and a Red approve at half", async () => {
    const { body } = await get(`?userId=${USER_A}`);
    const run = body.runs.find((r: { id: string }) => r.id === RUN1);
    expect(run).toMatchObject({
      userId: USER_A,
      connectedAccountId: ACCOUNT_A,
      accountLabel: LABEL_A,
      origin: "autonomous",
      ownerInstance: "test-instance",
      startedAt: "2026-11-30T15:00:00.000Z",
      finishedAt: "2026-11-30T15:04:00.000Z",
      durationMs: 240_000,
      status: "completed"
    });
    expect(run.proposals).toMatchObject({ total: 3, placed: 1, heldForHuman: 1, proposed: 0, rejectedByRed: 1 });
    expect(run.llm.green).toEqual({ triedModels: ["openai/gpt-5.5", "mistralai/mistral-large"], servedModel: "mistralai/mistral-large", attempts: 2, failovers: 1, lastStatus: "completed" });
    expect(run.llm.red).toEqual({ reviews: 3, verdicts: { approve: 1, approveAtHalf: 1, reject: 1, unavailable: 0 }, failovers: 1, selfReviewSkips: 0, models: ["google/gemini-pro"] });
    // Usage: three rows of run1 inside its window; the decoys (2.5 h later, and user B's row) are out.
    expect(run.llm).toMatchObject({ calls: 3, failedAttempts: 0, costUsd: 0.014, lateCostUsd: 0 });
    expect(run.llm.phaseReached).toEqual({ step: "bull", status: "completed", model: "mistralai/mistral-large", at: "2026-11-30T15:00:30.000Z" });
    expect(run.firstError).toMatchObject({ at: "2026-11-30T15:00:10.000Z", source: "audit", kind: "llm_call_latency", model: "openai/gpt-5.5", httpStatus: 402 });
    expect(JSON.stringify(body)).not.toContain("decoy");
    expect(JSON.stringify(body)).not.toContain("aaaabbbb");
    expect(JSON.stringify(body)).not.toContain("ACCT-NUM-HIDDEN");
  });

  it("summarizes the failed run whose Red seat was unavailable", async () => {
    const { body } = await get(`?userId=${USER_A}&status=failed`);
    expect(body.runs.map((r: { id: string }) => r.id)).toEqual([RUN2]);
    const run = body.runs[0];
    expect(run.status).toBe("failed");
    expect(run.origin).toBe("manual");
    expect(run.summary).not.toMatch(/[<>]/);
    expect(run.summary).toContain("502 Bad Gateway");
    expect(run.summary).not.toContain("aaaabbbb");
    expect(run.proposals).toMatchObject({ total: 1, heldForHuman: 1 });
    expect(run.llm.red.verdicts).toEqual({ approve: 0, approveAtHalf: 0, reject: 0, unavailable: 1 });
    expect(run.llm).toMatchObject({ calls: 1, failedAttempts: 1, costUsd: null, lateCostUsd: null });
    expect(run.firstError).toMatchObject({ kind: "llm_call_latency", model: "anthropic/claude-opus", message: "Strategy LLM soft timeout after 90000ms" });
  });

  it("counts late replies after the finish as late cost", async () => {
    const { body } = await get(`?userId=${USER_A}`);
    const run = body.runs.find((r: { id: string }) => r.id === RUN3);
    expect(run.llm).toMatchObject({ calls: 2, costUsd: 0.07, lateCostUsd: 0.05 });
    expect(run.llm.green).toMatchObject({ triedModels: ["m3", "m4"], servedModel: "m4", failovers: 1 });
  });

  it("scopes to one user when userId is given (no cross-user rows)", async () => {
    const a = await get(`?userId=${USER_A}`);
    expect(a.body.runs.map((r: { id: string }) => r.id)).toEqual([RUN3, RUN2, RUN1]);
    expect(a.body.runs.every((r: { userId: string }) => r.userId === USER_A)).toBe(true);
    const b = await get(`?userId=${USER_B}`);
    expect(b.body.runs.map((r: { id: string }) => r.id)).toEqual([RUN4]);
    expect(b.body.runs[0].llm.green.servedModel).toBe("b-model");
    // The body carries user ids only: no e-mail, no name.
    expect(JSON.stringify(b.body)).not.toMatch(/@/);
  });

  it("filters by account label or id, status and origin, and caps the limit", async () => {
    expect((await get(`?account=${encodeURIComponent(LABEL_A.toLowerCase())}`)).body.runs.map((r: { id: string }) => r.id)).toEqual([RUN3, RUN2, RUN1]);
    expect((await get(`?account=${ACCOUNT_B}`)).body.runs.map((r: { id: string }) => r.id)).toEqual([RUN4]);
    expect((await get("?origin=manual")).body.runs.map((r: { id: string }) => r.id)).toEqual([RUN2]);
    const limited = await get("?limit=1");
    expect(limited.body.runs).toHaveLength(1);
    expect(limited.body.truncated.runs).toBe(true);
    expect((await get("?account=no-such-account")).status).toBe(404);
    expect((await get("?status=bogus")).status).toBe(400);
    expect((await get("?since=not-a-date")).status).toBe(400);
  });

  it("caps the window at 31 days and reaches older runs with since", async () => {
    const { body } = await get(`?userId=${USER_A}&since=2026-09-01T00:00:00Z`);
    expect(body.window).toEqual({ since: "2026-10-30T18:00:00.000Z", until: NOW, clamped: true });
    expect(body.runs.map((r: { id: string }) => r.id)).toContain(RUN5);
  });

  it("caches a parameter set for 30 seconds", async () => {
    const first = await get(`?userId=${USER_B}`);
    expect(first.body.buildMeta).toEqual({ cacheHit: false, cacheTtlSeconds: 30 });
    const second = await get(`?userId=${USER_B}`);
    expect(second.body.buildMeta.cacheHit).toBe(true);
  });
});

describe("GET /api/ops/runs: detail", () => {
  it("returns the run's timeline, oldest first, without another user's rows or rows outside the window", async () => {
    const { status, body } = await get(`?runId=${RUN1}`);
    expect(status).toBe(200);
    expect(body.mode).toBe("detail");
    expect(body.run.id).toBe(RUN1);
    const kinds = body.timeline.map((event: { kind: string }) => event.kind);
    expect(kinds).toEqual([
      "model_rotation_pick",
      "llm_step",
      "llm_call_latency",
      "strategy_llm_failover",
      "llm_step",
      "red_team_llm_failover",
      "red_team_approved_at_half",
      "proposal_rejected_by_red_team",
      "strategy_run"
    ]);
    const ats = body.timeline.map((event: { at: string }) => event.at);
    expect([...ats].sort()).toEqual(ats);
    const failover = body.timeline[3];
    expect(failover.fields).toMatchObject({ fromModel: "openai/gpt-5.5", httpStatus: 402, toModel: "mistralai/mistral-large" });
    expect(String(failover.fields.providerDetail)).toContain("credits exhausted");
    const runEvent = body.timeline[8];
    expect(runEvent.fields).not.toHaveProperty("accountNumber");
    expect(runEvent.fields.llmSteps).toEqual([{ step: "bull", status: "completed", model: "mistralai/mistral-large", responseAttempts: [] }]);
    expect(runEvent.fields["marketScan.topSymbols"]).toEqual(["AAPL", "MSFT"]);
    const text = JSON.stringify(body);
    expect(text).not.toContain("decoy");
    expect(text).not.toContain("aaaabbbb");
    expect(text).not.toContain("ACCT-NUM-HIDDEN");
    expect(body.truncated).toEqual({ timeline: false, llmCalls: false, proposals: false, errors: false });
    // A finished run's detail is cached for 5 minutes.
    expect(body.buildMeta).toEqual({ cacheHit: false, cacheTtlSeconds: 300 });
  });

  it("returns the llm_usage rows of the run", async () => {
    const { body } = await get(`?runId=${RUN1}`);
    expect(body.llmCalls).toHaveLength(3);
    expect(body.llmCalls[0]).toEqual({
      createdAt: "2026-11-30T15:00:30.000Z",
      context: "strategy",
      seat: "green",
      model: "mistralai/mistral-large",
      servedModel: null,
      status: "success",
      latencyMs: 2000,
      costUsd: 0.01,
      costSource: "billed",
      tokensIn: 100,
      tokensOut: 50,
      attemptIndex: 2,
      selectionMode: "set",
      reasoningEffort: "medium",
      providerRequestId: "gen-1764514830-abcDEF123"
    });
  });

  it("returns each proposal with its Red verdict, holds, selection receipts and ledger outcome", async () => {
    const { body } = await get(`?runId=${RUN1}`);
    const bySymbol = Object.fromEntries(body.proposals.map((p: { symbol: string }) => [p.symbol, p]));
    expect(bySymbol.AAPL).toMatchObject({
      id: P1,
      source: "trade_proposals",
      status: "placed",
      thesisTag: "momentum",
      proposedByModel: "mistralai/mistral-large",
      reviewedByModel: "google/gemini-pro",
      redVerdict: { verdict: "approve-at-half", reason: "trim size", model: "google/gemini-pro", trigger: "all_openings" },
      greenServedByFallback: { fromModel: "openai/gpt-5.5", reason: "HTTP 402", attempt: 2, attempts: 3 },
      modelSelection: {
        green: { mode: "set", set: ["openai/gpt-5.5", "mistralai/mistral-large"], attempt: 2, failoverFrom: "openai/gpt-5.5", ownerSet: true, unavailable: null },
        red: { mode: "single", effort: "high" }
      },
      ledger: { executed: true, outcomeBasis: "position", outcomeStatus: "open", returnPct: 1.5, redVerdict: "approve-at-half" }
    });
    expect(bySymbol.MSFT).toMatchObject({
      status: "proposed",
      holdReason: "other",
      humanReviewReasons: [{ code: "rationale_diversity", title: "Rationale collapse", summary: "Every idea cited the same catalyst." }],
      redVerdict: { verdict: "approve" },
      ledger: null
    });
    // The Red rejection never became a trade_proposals row; it is listed from its audit.
    expect(bySymbol.TSLA).toMatchObject({ id: null, source: "audit", status: "rejected_by_red_team", redVerdict: { verdict: "reject", reason: "valuation stretched", model: "google/gemini-pro" } });
  });

  it("lists every error of the failed run, the summary included, redacted", async () => {
    const { body } = await get(`?runId=${RUN2}`);
    const errors = body.errors as Array<Record<string, unknown>>;
    expect(errors.map((e) => `${e.source}:${e.kind}`)).toEqual([
      "audit:llm_call_latency",
      "llm_usage:timeout",
      "audit:strategy_red_team_unavailable",
      "proposal:proposal_error",
      "audit:strategy_run",
      "run:run_failed"
    ]);
    expect(errors[2]).toMatchObject({ seat: "red", message: "Red Team review errored out." });
    expect(errors[1]).toMatchObject({ seat: "red", model: "anthropic/claude-opus" });
    const runFailed = String(errors[5].message);
    expect(runFailed).toContain("502 Bad Gateway");
    expect(runFailed).not.toMatch(/[<>]/);
    const text = JSON.stringify(body);
    expect(text).not.toContain("aaaabbbb");
    const nvda = body.proposals.find((p: { symbol: string }) => p.symbol === "NVDA");
    expect(nvda).toMatchObject({
      holdReason: "red_team_unavailable",
      redVerdict: { verdict: "unavailable", failureKind: "timeout" },
      modelSelection: { red: { unavailable: { reason: "others_unservable", message: "No other reviewer can be served." } } }
    });
  });

  it("keeps late replies after the finish in the timeline and llmCalls", async () => {
    const { body } = await get(`?runId=${RUN3}`);
    expect(body.timeline.map((e: { kind: string }) => e.kind)).toContain("llm_late_response");
    expect(body.llmCalls.map((c: { context: string }) => c.context)).toEqual(["strategy", "strategy-late"]);
    expect(body.errors.map((e: { kind: string }) => e.kind)).toEqual(["llm_call_latency", "strategy_llm_failover"]);
  });

  it("caps the timeline at 2,000 events, says so, and a latency flood never hides an error kind", async () => {
    const { body } = await get(`?runId=${RUN5}`);
    expect(body.timeline).toHaveLength(2_000);
    expect(body.truncated.timeline).toBe(true);
    expect(body.timeline[0].fields.durationMs).toBe(0);
    expect(body.timeline[1].kind).toBe("strategy_bull_unparseable");
    expect(body.timeline[1_999].fields.durationMs).toBe(1_998);
    // llm_call_latency is read last, so the rare error kind is read before the cap is reached.
    expect(body.errors).toEqual([
      {
        at: "2026-11-26T10:00:00.050Z",
        source: "audit",
        kind: "strategy_bull_unparseable",
        seat: "green",
        model: "m5",
        httpStatus: null,
        message: "finish_reason=stop | text: Sure! Here are some trades"
      }
    ]);
  });

  it("caps the combined proposals list at 200 and says so, while the counts stay whole", async () => {
    const { body } = await get(`?runId=${RUN6}`);
    expect(body.proposals).toHaveLength(200);
    expect(body.proposals.every((p: { source: string }) => p.source === "audit")).toBe(true);
    // Oldest first: the five newest rejections are the ones left out.
    expect(body.proposals[0].symbol).toBe("S0");
    expect(body.proposals[199].symbol).toBe("S199");
    expect(body.truncated.proposals).toBe(true);
    expect(body.run.proposals).toMatchObject({ total: 205, rejectedByRed: 205 });
  });

  it("lists and counts a Red rejection once when it is both stored and audited", async () => {
    const { body } = await get(`?runId=${RUN7}`);
    const listed = (body.proposals as Array<{ symbol: string; source: string; id: string | null }>).map((p) => `${p.symbol}:${p.source}`);
    // ABBV comes from its stored row only; MSFT's row was never written, so its audit lists it.
    expect(listed).toEqual(["ABBV:trade_proposals", "MSFT:audit"]);
    expect(body.run.proposals).toMatchObject({ total: 2, rejectedByRed: 2, other: 0, byStatus: { rejected_by_red_team: 1 } });
    expect(body.run.llm.red).toMatchObject({ reviews: 2, verdicts: { approve: 0, approveAtHalf: 0, reject: 2, unavailable: 0 } });
  });

  it("pairs a stored rejection with its audit even when the stored JSON is too long to parse in detail", async () => {
    const { body } = await get(`?runId=${RUN8}`);
    const proposals = body.proposals as Array<{ id: string | null; source: string; status: string }>;
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ id: P8, source: "trade_proposals", status: "rejected_by_red_team" });
    expect(body.run.proposals).toMatchObject({ total: 1, rejectedByRed: 1, other: 0 });
    // Its verdict object could not be read, so the reject comes from the stored status.
    expect(body.run.llm.red).toMatchObject({ reviews: 1, verdicts: { reject: 1 } });
  });

  it("keeps a post-run Red re-review failure out of the run's first error (ST-4715)", async () => {
    const { body } = await get(`?runId=${RUN9}`);
    expect(body.run.firstError).toBeNull();
    // The failure is not hidden: the detail error list still carries it (ST-4692 read side).
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]).toMatchObject({ kind: "red_team_rereview_after_broker_minimum" });
    expect((body.timeline as Array<{ kind: string }>).map((e) => e.kind)).toContain("red_team_rereview_after_broker_minimum");
  });

  it("answers an unknown run with 404", async () => {
    expect((await get(`?runId=${randomUUID()}`)).status).toBe(404);
  });
});

describe("query plans (no new index; every read is index-served)", () => {
  const plan = (sql: string, params: unknown[]): string[] =>
    (db.getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((row) => row.detail);
  const forbidden = /^SCAN (audit_events|llm_usage|strategy_runs|trade_proposals|model_decision_ledger)\b/;

  it("serves every statement from an index", () => {
    const columns = ops.llmUsageSelectList()!.columns;
    const since = "2026-11-28T18:00:00.000Z";
    const statements: Array<[string, string, unknown[]]> = [
      ["runsForUser", ops.OPS_SQL.runsForUser({ accounts: 0, statuses: 0, origin: false }), [USER_A, since, NOW, 21]],
      ["runsForUser+filters", ops.OPS_SQL.runsForUser({ accounts: 1, statuses: 2, origin: true }), [USER_A, since, NOW, ACCOUNT_A, "failed", "completed", "manual", 21]],
      ["runById", ops.OPS_SQL.runById, [RUN1]],
      ["accountLabels", ops.OPS_SQL.accountLabels(2), [ACCOUNT_A, ACCOUNT_B]],
      ["proposalFacts", ops.OPS_SQL.proposalFacts(3), [RUN1, RUN2, RUN3, 5001]],
      ["proposalsOfRun", ops.OPS_SQL.proposalsOfRun, [RUN1, 201]],
      ["ledgerByIds", ops.OPS_SQL.ledgerByIds(2), [P1, P2]],
      ["runAuditsOfKind", ops.OPS_SQL.runAuditsOfKind(3), ["llm_step", USER_A, since, NOW, RUN1, RUN2, RUN3, 2001]],
      ["usageOfRuns", ops.OPS_SQL.usageOfRuns(columns, 3), [USER_A, since, NOW, RUN1, RUN2, RUN3, 20001]],
      ["errorAuditsOfKind", ops.OPS_SQL.errorAuditsOfKind({ user: false }), ["strategy_llm_failover", since, NOW, 20001]],
      ["errorAuditsOfKind+user+where", ops.OPS_SQL.errorAuditsOfKind({ user: true, where: "json_extract(payload, '$.ok') = 0" }), ["llm_call_latency", USER_A, since, NOW, 20001]],
      ["usageProviderFirst", ops.OPS_SQL.usageProviderFirst, []],
      ["usageProviderNext", ops.OPS_SQL.usageProviderNext, ["openrouter"]],
      ["usageErrorsOfProvider", ops.OPS_SQL.usageErrorsOfProvider(columns), ["openrouter", "error", since, NOW, 20000]]
    ];
    const report: string[] = [];
    for (const [name, sql, params] of statements) {
      const lines = plan(sql, params);
      report.push(`${name}: ${lines.join(" | ")}`);
      for (const line of lines) expect(line, `${name}: ${line}`).not.toMatch(forbidden);
    }
    // Every R4 source statement, with and without a user, including the kind-specific filters.
    for (const source of ops.OPS_LLM_ERROR_AUDIT_SOURCES) {
      for (const user of [false, true]) {
        const params: unknown[] = user ? [source.kind, USER_A, since, NOW, 20001] : [source.kind, since, NOW, 20001];
        const lines = plan(ops.OPS_SQL.errorAuditsOfKind({ user, where: source.where }), params);
        if (source.where) report.push(`errorAuditsOfKind ${source.kind}${user ? "+user" : ""}: ${lines.join(" | ")}`);
        for (const line of lines) expect(line, `${source.kind}: ${line}`).not.toMatch(forbidden);
      }
    }
    // connected_accounts is a handful of rows per user: the label lookup scans it by design.
    report.push(`accountByIdOrLabel (allowed scan of a tiny table): ${plan(ops.OPS_SQL.accountByIdOrLabel, [LABEL_A, LABEL_A]).join(" | ")}`);
    // Opt-in receipt of the plans (unset in CI): OPS_RUNS_PLAN_OUT=<file> npx vitest run ...
    if (process.env.OPS_RUNS_PLAN_OUT) writeFileSync(process.env.OPS_RUNS_PLAN_OUT, `${report.join("\n")}\n`);
    expect(plan(ops.OPS_SQL.runAuditsOfKind(1), ["llm_step", USER_A, since, NOW, RUN1, 2001]).join(" ")).toContain("idx_audit_events_kind_user_created");
    expect(plan(ops.OPS_SQL.errorAuditsOfKind({ user: false }), ["llm_step", since, NOW, 20001]).join(" ")).toContain("idx_audit_events_kind_created");
    // The R4 source filter is a SELECT-list flag, never part of the index range: the statement's
    // LIMIT then bounds the rows it examines, and the range is a plain index SEARCH with no sort.
    for (const source of ops.OPS_LLM_ERROR_AUDIT_SOURCES) {
      const sql = ops.OPS_SQL.errorAuditsOfKind({ user: true, where: source.where });
      expect(sql.slice(sql.indexOf("WHERE kind"))).not.toContain("json_extract");
      expect(plan(sql, [source.kind, USER_A, since, NOW, 20001]).join(" ")).not.toContain("TEMP B-TREE");
    }
    // Failed llm_usage rows come straight off idx_llm_usage_provider_status, newest first, unsorted.
    const usagePlan = plan(ops.OPS_SQL.usageErrorsOfProvider(columns), ["openrouter", "error", since, NOW, 20000]).join(" ");
    expect(usagePlan).toContain("idx_llm_usage_provider_status");
    expect(usagePlan).not.toContain("TEMP B-TREE");
    expect(plan(ops.OPS_SQL.usageProviderNext, ["openrouter"]).join(" ")).toContain("idx_llm_usage_provider_status");
  });

  it("still serves the usage read from idx_llm_usage_user when idx_llm_usage_run is absent (main's v108)", () => {
    const columns = ops.llmUsageSelectList()!.columns;
    db.getDb().exec("DROP INDEX IF EXISTS idx_llm_usage_run");
    try {
      const lines = plan(ops.OPS_SQL.usageOfRuns(columns, 2), [USER_A, "2026-11-30T14:55:00.000Z", NOW, RUN1, RUN2, 501]);
      if (process.env.OPS_RUNS_PLAN_OUT) appendFileSync(process.env.OPS_RUNS_PLAN_OUT, `usageOfRuns without idx_llm_usage_run: ${lines.join(" | ")}\n`);
      expect(lines.join(" ")).toContain("idx_llm_usage_user");
    } finally {
      db.getDb().exec("CREATE INDEX IF NOT EXISTS idx_llm_usage_run ON llm_usage (run_id) WHERE run_id IS NOT NULL");
    }
  });
});
