/**
 * ST-4692 read side for `red_team_rereview_after_broker_minimum` (final-12 handoff, item 4).  Since
 * W2 the final-size Red re-review records the review's diagnostics when it could not run
 * (available: false).  The read side now:
 *  - lists the kind in the snapshot's recentAudit, with a headline and the W2 fields;
 *  - treats a row with available false as an error in a run's `errors` and as an llm-errors source;
 *  - never treats a served re-review (available true) as an error.
 * Every string passes the ops redaction.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

type Snapshot = typeof import("../src/lib/ops-snapshot");
type OpsRuns = typeof import("../src/lib/ops-runs");
type Db = typeof import("../src/lib/db");
let snapshot: Snapshot;
let ops: OpsRuns;
let db: Db;

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-rereview-read-side-${randomUUID()}.db`)}`;
  db = await import("../src/lib/db");
  snapshot = await import("../src/lib/ops-snapshot");
  ops = await import("../src/lib/ops-runs");
}, 120_000);

// Low-entropy, obviously fake credential shape (no real secret in this file).
const FAKE_KEY = ["sk-or-v1-", "aaaabbbb", "ccccdddd", "eeeeffff", "00001111", "22223333"].join("");
const KEY_BODY = "aaaabbbbccccddddeeeeffff0000111122223333";
const KIND = "red_team_rereview_after_broker_minimum";

const HOLD = "The final broker-adjusted size could not be re-reviewed by Red (provider error): Red Team LLM call failed.";

/** The run writer's shape (strategy.ts) for an unavailable re-review, diagnostics spread first. */
function unavailableRow(runId: string): Record<string, unknown> {
  return {
    triedModels: ["openai/gpt-6-sol", "anthropic/claude-opus-5"],
    model: "anthropic/claude-opus-5",
    provider: "openrouter",
    httpStatus: 503,
    providerDetail: `[provider detail: HTTP 503; message "upstream overloaded" Authorization: Bearer ${FAKE_KEY}]`,
    errorMessage: `TypeError: fetch failed api_key=${FAKE_KEY}`,
    timedOut: "soft",
    timeoutMs: 45_000,
    cause: "upstream overloaded",
    runId,
    symbol: "NVDA",
    side: "buy",
    fromNotional: 4,
    bumpedNotional: 5,
    finalNotional: 5,
    verdict: "approve",
    available: false,
    ownerApprovalRequired: true,
    ownerApprovalReason: HOLD
  };
}

/** A D1 hold: no independent reviewer, so no reviewer was called and no HTTP facts exist. */
function d1Row(runId: string): Record<string, unknown> {
  return {
    cause: "No Red model other than the proposer's line could review this proposal.",
    runId,
    symbol: "AAPL",
    side: "buy",
    fromNotional: 4,
    bumpedNotional: 5,
    finalNotional: 5,
    verdict: "approve",
    available: false,
    model: "openai/gpt-6-sol",
    ownerApprovalRequired: true,
    ownerApprovalReason:
      "The final broker-adjusted size could not be re-reviewed by Red (no independent reviewer): No Red model other than the proposer's line could review this proposal."
  };
}

function servedRow(runId: string): Record<string, unknown> {
  return {
    runId,
    symbol: "MSFT",
    side: "buy",
    fromNotional: 4,
    bumpedNotional: 5,
    finalNotional: 5,
    verdict: "approve",
    available: true,
    model: "anthropic/claude-opus-5",
    ownerApprovalRequired: false
  };
}

describe("snapshot: the re-review kind is listed and rendered", () => {
  it("is one of the recentAudit kinds", () => {
    expect(snapshot.OPS_AUDIT_KINDS.has(KIND)).toBe(true);
  });

  it("renders an unavailable re-review with its headline and the W2 fields, redacted", () => {
    const line = snapshot.formatOpsAuditDetail(KIND, unavailableRow("run-rr"));
    expect(line.startsWith("buy NVDA: final-size Red re-review unavailable, held for owner approval")).toBe(true);
    for (const part of ["httpStatus=503", "providerDetail=[provider detail: HTTP 503", "errorMessage=TypeError: fetch failed", "timedOut=soft", "timeoutMs=45000", "model=anthropic/claude-opus-5", "triedModels=openai/gpt-6-sol, anthropic/claude-opus-5"]) {
      expect(line, part).toContain(part);
    }
    expect(line).toContain("(runId=run-rr)");
    expect(line).not.toContain(KEY_BODY);
    // The generic fallback headline would have read the bare kind name.
    expect(line).not.toContain(KIND);
  });

  it("renders a served re-review by its verdict, and the approval-time row by its proposal", () => {
    expect(snapshot.formatOpsAuditDetail(KIND, servedRow("run-ok"))).toBe("buy MSFT: final-size Red re-review approve · model=anthropic/claude-opus-5 (runId=run-ok)");
    const approval = snapshot.formatOpsAuditDetail(KIND, {
      proposalId: "prop-1",
      symbol: "AAPL",
      side: "buy",
      verdict: "approve",
      available: false,
      model: "m",
      ownerApprovalRequired: true,
      ownerApprovalReason: HOLD,
      action: "approval"
    });
    expect(approval).toBe("buy AAPL: final-size Red re-review unavailable, held for owner approval · model=m (proposalId=prop-1)");
  });
});

describe("ops-runs: an unavailable re-review is an error, a served one is not", () => {
  it("treats available false as an error even with no diagnostics (a D1 hold)", () => {
    const facts = ops.auditEventError(KIND, "2026-11-30T15:00:00.000Z", d1Row("run-d1"));
    expect(facts).not.toBeNull();
    expect(facts?.seat).toBe("red");
    expect(facts?.errorKind).toBe("unavailable");
    expect(facts?.httpStatus).toBeNull();
    expect(facts?.message).toContain("could not be re-reviewed by Red (no independent reviewer)");
    expect(facts?.runId).toBe("run-d1");
  });

  it("groups an HTTP failure as http_error and a timeout as timeout, redacted", () => {
    const http = ops.auditEventError(KIND, null, unavailableRow("run-http"));
    expect(http?.errorKind).toBe("http_error");
    expect(http?.httpStatus).toBe(503);
    expect(http?.message.startsWith(HOLD)).toBe(true);
    expect(http?.message).toContain("upstream overloaded");
    expect(http?.message).not.toContain(KEY_BODY);
    const timeout = ops.auditEventError(KIND, null, { ...d1Row("run-t"), timedOut: "hard", cause: "TimeoutError: aborted" });
    expect(timeout?.errorKind).toBe("timeout");
  });

  it("puts a thrown review's error name before the hold text, as every error message does", () => {
    // debateProposal threw or timed out: the run writer spreads errorName, errorMessage, timedOut,
    // timeoutMs and cause, and no HTTP facts.
    const thrown = ops.auditEventError(KIND, null, {
      triedModels: ["anthropic/claude-opus-5"],
      model: "anthropic/claude-opus-5",
      provider: "openrouter",
      errorName: "TimeoutError",
      errorMessage: `Strategy LLM hard timeout after 90000ms api_key=${FAKE_KEY}`,
      timedOut: "hard",
      timeoutMs: 90_000,
      cause: "hard timeout after 90000 ms: Strategy LLM hard timeout after 90000ms",
      runId: "run-thrown",
      symbol: "NVDA",
      side: "buy",
      verdict: "approve",
      available: false,
      ownerApprovalRequired: true,
      ownerApprovalReason: HOLD
    });
    expect(thrown?.errorKind).toBe("timeout");
    expect(thrown?.httpStatus).toBeNull();
    expect(thrown?.message.startsWith(`TimeoutError | ${HOLD}`)).toBe(true);
    expect(thrown?.message).toContain("hard timeout fired after 90000 ms");
    expect(thrown?.message).not.toContain(KEY_BODY);
  });

  it("redacts the approval-time row's hold text, which can quote a thrown error unredacted", () => {
    // strategy-execution.ts's writer records no diagnostics and no runId; its ownerApprovalReason can
    // carry a thrown error's raw message (final-12 handoff b).
    const approval = {
      proposalId: "prop-approval",
      symbol: "AAPL",
      side: "buy",
      fromNotional: 4,
      bumpedNotional: 5,
      finalNotional: 5,
      verdict: "approve",
      available: false,
      model: "anthropic/claude-opus-5",
      ownerApprovalRequired: true,
      ownerApprovalReason: `Final-size Red Team review threw unexpectedly: request failed Authorization: Bearer ${FAKE_KEY}`,
      action: "approval"
    };
    const facts = ops.auditEventError(KIND, null, approval);
    expect(facts?.errorKind).toBe("unavailable");
    expect(facts?.runId).toBeNull();
    expect(facts?.message.startsWith("Final-size Red Team review threw unexpectedly")).toBe(true);
    expect(facts?.message).not.toContain(KEY_BODY);
    expect(snapshot.formatOpsAuditDetail(KIND, approval)).not.toContain(KEY_BODY);
  });

  it("treats a served re-review, or one with no available flag, as a timeline row only", () => {
    expect(ops.auditEventError(KIND, null, servedRow("run-ok"))).toBeNull();
    expect(ops.auditEventError(KIND, null, { runId: "r", symbol: "X", side: "buy", verdict: "approve", model: "m" })).toBeNull();
  });

  it("reads the kind early in llm-errors, matched on available false", () => {
    const source = ops.OPS_LLM_ERROR_AUDIT_SOURCES.find((entry) => entry.kind === KIND);
    expect(source).toBeDefined();
    expect(source?.heavy).toBeUndefined();
    expect(source?.where).toBe("json_extract(payload, '$.available') = 0");
    expect(ops.OPS_LLM_ERROR_AUDIT_SOURCES.at(-1)?.kind).toBe("llm_call_latency");
  });
});

describe("the routes' payloads", () => {
  it("lists an unavailable re-review in the run's errors, in llm-errors and in recentAudit; never a served one", async () => {
    const suffix = randomUUID().slice(0, 8);
    const userId = `rereview-${suffix}`;
    const accountId = `acct-rr-${suffix}`;
    db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: `RR-${suffix}`, label: "Re-review", isActive: true });
    const runId = randomUUID();
    const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const finishedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    db.getDb()
      .prepare(
        `INSERT INTO strategy_runs (id, user_id, connected_account_id, account_number, started_at, finished_at, status, summary, origin, owner_instance)
         VALUES (?, ?, ?, ?, ?, ?, 'completed', 'ok', 'autonomous', 'test-instance')`
      )
      .run(runId, userId, accountId, `RR-${suffix}`, startedAt, finishedAt);
    db.audit(KIND, d1Row(runId), userId, accountId);
    db.audit(KIND, servedRow(runId), userId, accountId);

    const detail = await ops.buildOpsRunDetail(runId);
    expect(detail.ok).toBe(true);
    if (!detail.ok) return;
    expect(detail.payload.timeline.filter((event) => event.kind === KIND)).toHaveLength(2);
    const runErrors = detail.payload.errors.filter((error) => error.kind === KIND);
    expect(runErrors).toHaveLength(1);
    expect(runErrors[0]?.message).toContain("(no independent reviewer)");

    const llmErrors = await ops.buildOpsLlmErrors({ userId, sinceRaw: null, untilRaw: null });
    expect(llmErrors.ok).toBe(true);
    if (!llmErrors.ok) return;
    const groups = llmErrors.payload.groups.filter((group) => (group.sources[KIND] ?? 0) > 0);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ context: "red-team", seat: "red", errorKind: "unavailable", count: 1, sampleRunIds: [runId] });
    expect(groups[0]?.sources[KIND]).toBe(1);

    snapshot.resetOpsSnapshotCacheForTests();
    const built = await snapshot.buildOpsSnapshot({ runsPerUser: 5, auditPerUser: 40 });
    const audit = built.users.find((user) => user.userId === userId)?.recentAudit ?? [];
    const rows = audit.filter((row) => row.kind === KIND);
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.detail.startsWith("buy AAPL: final-size Red re-review unavailable, held for owner approval"))).toBe(true);
    expect(rows.some((row) => row.detail.startsWith("buy MSFT: final-size Red re-review approve"))).toBe(true);
    expect(JSON.stringify(built)).not.toContain(KEY_BODY);
  });
});
