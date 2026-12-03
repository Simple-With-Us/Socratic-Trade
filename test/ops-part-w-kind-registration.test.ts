/**
 * ST-4692 Part W registration on the read side (readside-05 handoff 3, readside-06 handoff 1).
 *
 * The write side adds five audit kinds (strategy_bull_unparseable W4, llm_side_call_failed W11,
 * llm_fallback_skipped, openrouter_slug_cooldown_set and rag_hyde_skipped W9) and new fields on
 * existing kinds (providerDetail, errorMessage, cause, timedOut, triedModels, stackHead...).  The
 * snapshot's recentAudit, the run timeline and the llm-errors sources only surface kinds they list,
 * and the detail lines only show fields they know.  Every new string passes the ops redaction: a
 * key-shaped value in any of them never reaches a response.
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-part-w-kinds-${randomUUID()}.db`)}`;
  db = await import("../src/lib/db");
  snapshot = await import("../src/lib/ops-snapshot");
  ops = await import("../src/lib/ops-runs");
}, 120_000);

// Low-entropy, obviously fake credential shape (no real secret in this file).
// Built at runtime from parts so the source text holds no key-shaped literal (secret scanners).
const KEY_BODY = ["aaaabbbb", "ccccdddd", "eeeeffff", "00001111", "22223333"].join("");
const FAKE_KEY = `sk-or-v1-${KEY_BODY}`;

const W9_KINDS = ["llm_fallback_skipped", "openrouter_slug_cooldown_set", "rag_hyde_skipped"] as const;
const FAILURE_KINDS = ["strategy_bull_unparseable", "llm_side_call_failed"] as const;

describe("Part W kind lists", () => {
  it("lists all five new kinds in the snapshot's recentAudit kinds", () => {
    for (const kind of [...FAILURE_KINDS, ...W9_KINDS]) expect(snapshot.OPS_AUDIT_KINDS.has(kind), kind).toBe(true);
  });

  it("lists all five in the run timeline, with the per-call latency receipt still read last", () => {
    for (const kind of [...FAILURE_KINDS, ...W9_KINDS]) expect(ops.OPS_RUN_TIMELINE_KINDS, kind).toContain(kind);
    expect(ops.OPS_RUN_TIMELINE_KINDS.at(-1)).toBe("llm_call_latency");
    expect(ops.OPS_RUN_SUMMARY_KINDS.at(-1)).toBe("llm_call_latency");
  });

  it("reads the two failure kinds early in llm-errors, and the three W9 kinds not at all", () => {
    const sources = new Map(ops.OPS_LLM_ERROR_AUDIT_SOURCES.map((source) => [source.kind, source]));
    for (const kind of FAILURE_KINDS) {
      expect(sources.get(kind), kind).toBeDefined();
      expect(sources.get(kind)?.heavy, kind).toBeUndefined();
    }
    for (const kind of W9_KINDS) expect(sources.has(kind), kind).toBe(false);
    expect(ops.OPS_LLM_ERROR_AUDIT_SOURCES.at(-1)?.kind).toBe("llm_call_latency");
  });
});

describe("snapshot detail lines for the new kinds and fields", () => {
  it("renders a skipped fallback with its seat, model, reason and run, never a key", () => {
    const line = snapshot.formatOpsAuditDetail("llm_fallback_skipped", {
      runId: "run-w9",
      seat: "red",
      step: "red",
      model: "gpt-6-sol",
      reason: "no_key",
      providerDetail: `key ${FAKE_KEY} not found`
    });
    expect(line).toContain("red: red skipped gpt-6-sol without a call (no_key)");
    expect(line).toContain("providerDetail=");
    expect(line).toContain("runId=run-w9");
    expect(line).not.toContain(KEY_BODY);
    // An unknown generic headline would have read "red: llm_fallback_skipped".
    expect(line).not.toContain("llm_fallback_skipped");
  });

  it("renders an OpenRouter slug cooldown with its HTTP status, until and provider detail", () => {
    const line = snapshot.formatOpsAuditDetail("openrouter_slug_cooldown_set", {
      userId: "u1",
      model: "openai/gpt-6-sol",
      status: 404,
      until: "2026-11-30T16:00:00.000Z",
      scope: "catalog",
      providerDetail: `HTTP 404; message "No endpoints found" Authorization: Bearer ${FAKE_KEY}`
    });
    expect(line).toContain("OpenRouter slug openai/gpt-6-sol cooling down (catalog-wide) after HTTP 404 until 2026-11-30T16:00:00.000Z");
    // A cooldown with no HTTP status recorded (status: null) still reads cleanly.
    expect(snapshot.formatOpsAuditDetail("openrouter_slug_cooldown_set", { model: "m", status: null, until: "2026-11-30T16:00:00.000Z", scope: "user" })).toBe(
      "OpenRouter slug m cooling down (this user only) until 2026-11-30T16:00:00.000Z"
    );
    expect(line).toContain("providerDetail=HTTP 404");
    expect(line).not.toContain(KEY_BODY);
  });

  it("redacts a key-shaped value in every field the new kinds render, headline fields included", () => {
    const leaky = { runId: "run-k", seat: FAKE_KEY, step: FAKE_KEY, model: FAKE_KEY, provider: FAKE_KEY, reason: FAKE_KEY, until: FAKE_KEY, scope: FAKE_KEY, status: 404, providerDetail: FAKE_KEY, detail: FAKE_KEY };
    for (const kind of [...W9_KINDS, ...FAILURE_KINDS]) {
      const line = snapshot.formatOpsAuditDetail(kind, leaky);
      expect(line.length, kind).toBeGreaterThan(0);
      expect(line, kind).not.toContain(KEY_BODY);
    }
    const run = snapshot.formatOpsAuditDetail("strategy_red_team_unavailable", { triedModels: ["m1", FAKE_KEY], cause: FAKE_KEY, timedOut: FAKE_KEY, errorName: FAKE_KEY });
    expect(run).toContain("triedModels=m1, sk-[redacted]");
    expect(run).not.toContain(KEY_BODY);
  });

  it("renders a skipped HyDE rewrite with its reason and model", () => {
    const line = snapshot.formatOpsAuditDetail("rag_hyde_skipped", { runId: "run-h", reason: "over_budget", provider: "openrouter", model: "gemini-flash" });
    expect(line).toBe("HyDE rewrite skipped (over_budget) for gemini-flash (openrouter) (runId=run-h)");
  });

  it("shows the W2 and W12 fields (cause, timedOut, triedModels, stackHead) on the LLM kinds", () => {
    const line = snapshot.formatOpsAuditDetail("strategy_red_team_unavailable", {
      runId: "run-r",
      side: "buy",
      symbol: "NVDA",
      heldForHuman: true,
      failureKind: "timeout",
      httpStatus: 504,
      errorMessage: `TypeError: fetch failed (UND_ERR_CONNECT_TIMEOUT) api_key=${FAKE_KEY}`,
      cause: "UND_ERR_CONNECT_TIMEOUT",
      timedOut: "hard",
      timeoutMs: 90_000,
      triedModels: ["claude-opus-5", "gpt-6-sol"],
      providerDetail: `Gateway Timeout ${FAKE_KEY}`
    });
    for (const part of ["failureKind=timeout", "httpStatus=504", "errorMessage=TypeError: fetch failed", "cause=UND_ERR_CONNECT_TIMEOUT", "timedOut=hard", "timeoutMs=90000", "triedModels=claude-opus-5, gpt-6-sol"]) {
      expect(line, part).toContain(part);
    }
    expect(line).not.toContain(KEY_BODY);
  });

  it("adds a failed run's cause and stack head to the strategy_run detail, redacted", () => {
    // The W12 writer (src/lib/strategy.ts strategyRunFailureFacts) records errorName, phase, cause
    // and a stack head string.
    const line = snapshot.formatOpsAuditDetail("strategy_run", {
      status: "failed",
      summary: "Green Team proposal failed.",
      phase: "green",
      errorName: "TypeError",
      cause: `TypeError: k.warnings is not iterable (api_key=${FAKE_KEY})`,
      stackHead: "strategy.ts:812 | llm-request.ts:301"
    });
    expect(line).toContain("phase=green errorName=TypeError cause=TypeError: k.warnings is not iterable");
    expect(line).toContain("stackHead=strategy.ts:812 | llm-request.ts:301");
    expect(line).not.toContain(KEY_BODY);
    const listed = snapshot.formatOpsAuditDetail("strategy_run", { status: "failed", stackHead: ["strategy.ts:812", "llm-request.ts:301", `token=${FAKE_KEY}`] });
    expect(listed).toContain("stackHead=strategy.ts:812, llm-request.ts:301");
    expect(listed).not.toContain(KEY_BODY);
    // Model reply text never renders in the snapshot.
    expect(snapshot.formatOpsAuditDetail("strategy_bull_unparseable", { model: "m", textSnippet: "MODEL REPLY TEXT" })).not.toContain("MODEL REPLY TEXT");
  });
});

describe("run error messages carry the new fields", () => {
  it("assembles cause, the timeout that fired and the models tried into the message", () => {
    const facts = ops.auditEventError("strategy_red_team_unavailable", "2026-11-30T15:00:00.000Z", {
      runId: "run-r",
      reason: "Red Team review errored out.",
      failureKind: "provider_error",
      httpStatus: 402,
      billing: true,
      cause: { code: "UND_ERR_SOCKET", message: `socket closed key=${FAKE_KEY}` },
      timedOut: "soft",
      timeoutMs: 45_000,
      triedModels: [{ model: "claude-opus-5", provider: "openrouter" }, "gpt-6-sol", FAKE_KEY],
      providerDetail: `HTTP 402; Insufficient credits; Bearer ${FAKE_KEY}`
    });
    expect(facts?.httpStatus).toBe(402);
    expect(facts?.errorKind).toBe("billing");
    expect(facts?.message).toContain("Red Team review errored out.");
    expect(facts?.message).toContain("Insufficient credits");
    expect(facts?.message).toContain("cause: code UND_ERR_SOCKET, message socket closed");
    expect(facts?.message).toContain("soft timeout fired after 45000 ms");
    expect(facts?.message).toContain("tried: claude-opus-5 openrouter, gpt-6-sol");
    expect(facts?.message).not.toContain(KEY_BODY);
  });

  it("puts a failed run's phase, error name and stack head in its message", () => {
    const facts = ops.auditEventError("strategy_run", "2026-11-30T15:00:00.000Z", {
      runId: "run-f",
      status: "failed",
      summary: "Strategy run failed.",
      phase: "red",
      errorName: "TypeError",
      stackHead: `red-team.ts:1631 | strategy.ts:3350 | secret=${FAKE_KEY}`
    });
    expect(facts?.message).toContain("[red] TypeError");
    expect(facts?.message).toContain("at: red-team.ts:1631 | strategy.ts:3350");
    expect(facts?.message).not.toContain(KEY_BODY);
  });

  it("treats a skipped fallback or HyDE rewrite as a timeline row, not an error", () => {
    expect(ops.auditEventError("llm_fallback_skipped", null, { runId: "r", seat: "green", model: "m", reason: "cooling" })).toBeNull();
    expect(ops.auditEventError("rag_hyde_skipped", null, { runId: "r", reason: "no_key" })).toBeNull();
  });

  it("counts a slug cooldown caused by an HTTP error as an error, with its status and provider detail", () => {
    const facts = ops.auditEventError("openrouter_slug_cooldown_set", null, {
      runId: "r",
      model: "openai/gpt-6-sol",
      status: 404,
      until: "2026-11-30T16:00:00.000Z",
      scope: "catalog",
      providerDetail: `HTTP 404; No endpoints found; key=${FAKE_KEY}`
    });
    expect(facts?.httpStatus).toBe(404);
    expect(facts?.model).toBe("openai/gpt-6-sol");
    expect(facts?.message).toContain("No endpoints found");
    expect(facts?.message).not.toContain(KEY_BODY);
  });
});

describe("the new kinds reach the routes' payloads", () => {
  it("shows a W9 receipt in recentAudit and in the run's detail timeline, redacted", async () => {
    const suffix = randomUUID().slice(0, 8);
    const userId = `part-w-${suffix}`;
    const accountId = `acct-w-${suffix}`;
    db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: `PW-${suffix}`, label: "Part W", isActive: true });
    const runId = randomUUID();
    const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const finishedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    db.getDb()
      .prepare(
        `INSERT INTO strategy_runs (id, user_id, connected_account_id, account_number, started_at, finished_at, status, summary, origin, owner_instance)
         VALUES (?, ?, ?, ?, ?, ?, 'completed', 'ok', 'autonomous', 'test-instance')`
      )
      .run(runId, userId, accountId, `PW-${suffix}`, startedAt, finishedAt);
    // `detail` is not part of the W9 payload; it carries a key-shaped value here to prove redaction
    // on both routes without making the row look like an error (a providerDetail would).
    db.audit("llm_fallback_skipped", { runId, seat: "red", step: "red", model: "gpt-6-sol", reason: "no_key", detail: `lookup of ${FAKE_KEY} skipped` }, userId, accountId);
    db.audit("rag_hyde_skipped", { runId, reason: "over_budget", provider: "openrouter", model: "gemini-flash" }, userId, accountId);
    // A slug cooldown set during this run (stamped runId) and one set outside any run.
    db.audit("openrouter_slug_cooldown_set", { userId, runId, model: "openai/gpt-6-sol", status: 404, until: finishedAt, scope: "catalog" }, userId);
    db.audit("openrouter_slug_cooldown_set", { userId, model: "openai/gpt-6-luna", status: 403, until: finishedAt, scope: "user" }, userId);

    snapshot.resetOpsSnapshotCacheForTests();
    const built = await snapshot.buildOpsSnapshot({ runsPerUser: 5, auditPerUser: 40 });
    const audit = built.users.find((user) => user.userId === userId)?.recentAudit ?? [];
    const skipped = audit.find((row) => row.kind === "llm_fallback_skipped");
    expect(skipped?.detail).toContain("red skipped gpt-6-sol without a call (no_key)");
    expect(skipped?.detail).toContain("detail=lookup of sk-[redacted] skipped");
    expect(skipped?.detail).not.toContain(KEY_BODY);
    expect(audit.some((row) => row.kind === "rag_hyde_skipped")).toBe(true);

    const detail = await ops.buildOpsRunDetail(runId);
    expect(detail.ok).toBe(true);
    if (!detail.ok) return;
    const kinds = detail.payload.timeline.map((event) => event.kind);
    expect(kinds).toEqual(expect.arrayContaining(["llm_fallback_skipped", "rag_hyde_skipped", "openrouter_slug_cooldown_set"]));
    expect(JSON.stringify(detail.payload)).not.toContain(KEY_BODY);
    // Only the cooldown stamped with this run reaches it; the other has no runId.
    const cooldowns = detail.payload.timeline.filter((event) => event.kind === "openrouter_slug_cooldown_set");
    expect(cooldowns.map((event) => event.fields.model)).toEqual(["openai/gpt-6-sol"]);
    // The skips are not errors of the run; the cooldown (HTTP 404) is.
    expect(detail.payload.errors.some((error) => error.kind === "llm_fallback_skipped" || error.kind === "rag_hyde_skipped")).toBe(false);
    expect(detail.payload.errors.filter((error) => error.kind === "openrouter_slug_cooldown_set").map((error) => error.httpStatus)).toEqual([404]);
    // Both cooldowns are in the user's recentAudit.
    expect(audit.filter((row) => row.kind === "openrouter_slug_cooldown_set").length).toBe(2);
  });
});
