import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

// ST-4692 R7: the ops snapshot surfaces the LLM and Red Team receipts with their specific error
// text, redacted and capped, and recentRuns takes account, status and since filters.

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-llm-kinds-${randomUUID()}.db`)}`;
});
// ../src/lib/ops-snapshot pulls in ./db and a long chain; warm it with its own budget (same reason
// as test/ops-snapshot.test.ts).
beforeAll(async () => {
  await import("../src/lib/ops-snapshot");
}, 120_000);

afterEach(() => {
  vi.useRealTimers();
});

// Key-shaped fixtures (the same shapes test/llm-errors.test.ts uses).  None is a real credential.
const FAKE_SK = "sk-or-v1-abcdef1234567890abcdef1234567890";
const FAKE_BEARER = "Authorization: Bearer abcdef1234567890XYZ";
const FAKE_API_KEY = "api_key=zzzzzzzzzzzz1234";
const FAKE_LONG = "A".repeat(45);

function expectNoSecrets(text: string): void {
  expect(text).not.toContain("abcdef1234567890");
  expect(text).not.toContain("zzzzzzzzzzzz1234");
  expect(text).not.toContain(FAKE_LONG);
}

async function seedAccount(label = "Main Account") {
  const db = await import("../src/lib/db");
  const userId = `ops-llm-${randomUUID()}`;
  const accountId = `acct-${randomUUID()}`;
  db.upsertConnectedAccount({
    id: accountId,
    userId,
    broker: "alpaca",
    environment: "paper",
    accountNumber: `PAPER-${randomUUID()}`,
    label,
    isActive: true
  });
  return { db, userId, accountId };
}

describe("OPS_AUDIT_KINDS", () => {
  it("lists every LLM and Red Team kind of ST-4692 R7 and keeps the earlier kinds", async () => {
    const { OPS_AUDIT_KINDS } = await import("../src/lib/ops-snapshot");
    for (const kind of [
      "strategy_run_crashed",
      "llm_step",
      "strategy_llm_failover",
      "red_team_llm_failover",
      "strategy_red_team_unavailable",
      "red_team_self_review_skipped",
      "proposal_rejected_by_red_team",
      "llm_provider_cooldown_set",
      "llm_late_response",
      "strategy_bull_unparseable",
      "llm_side_call_failed",
      // earlier kinds stay
      "strategy_run",
      "recoverable_issue",
      "order_rejected_by_broker",
      "benchmark_unavailable"
    ]) {
      expect(OPS_AUDIT_KINDS.has(kind), kind).toBe(true);
    }
  });
});

describe("formatOpsAuditDetail: LLM and Red Team formats", () => {
  it("Green HTTP failover keeps from, to, httpStatus and providerDetail", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    const detail = formatOpsAuditDetail("strategy_llm_failover", {
      runId: "run-1",
      step: "bull",
      fromModel: "mistralai/mistral-small-2603",
      fromProvider: "openrouter",
      httpStatus: 402,
      providerDetail: '[provider detail: HTTP 402; code 402; upstream Mistral; message "Please resolve your last payment failure to restore access."]',
      toModel: "~google/gemini-flash-latest",
      toProvider: "openrouter"
    });
    expect(detail).toBe(
      "bull: mistralai/mistral-small-2603 (openrouter) -> ~google/gemini-flash-latest (openrouter) · httpStatus=402 · " +
        'providerDetail=[provider detail: HTTP 402; code 402; upstream Mistral; message "Please resolve your last payment failure to restore access."] (runId=run-1)'
    );
  });

  it("Green skipped-fallback receipt (no runId) names the model and the reason", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    expect(
      formatOpsAuditDetail("strategy_llm_failover", {
        reason: "model_unavailable",
        detail: "Llama 4 Maverick was removed",
        model: "llama-4-maverick",
        action: "skip"
      })
    ).toBe("skipped fallback llama-4-maverick · reason=model_unavailable · detail=Llama 4 Maverick was removed");
  });

  it("Red transport failover keeps the Part W errorMessage, retryAfter and request id", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    expect(
      formatOpsAuditDetail("red_team_llm_failover", {
        runId: "run-2",
        step: "red",
        fromModel: "openai/gpt-5.5",
        fromProvider: "openrouter",
        reason: "transport_or_timeout",
        errorMessage: "TypeError: fetch failed (UND_ERR_CONNECT_TIMEOUT Connect Timeout Error)",
        retryAfter: "30",
        providerRequestId: "gen-12345",
        toModel: "anthropic/claude-sonnet",
        toProvider: "openrouter"
      })
    ).toBe(
      "red: openai/gpt-5.5 (openrouter) -> anthropic/claude-sonnet (openrouter) · reason=transport_or_timeout · " +
        "errorMessage=TypeError: fetch failed (UND_ERR_CONNECT_TIMEOUT Connect Timeout Error) · retryAfter=30 · providerRequestId=gen-12345 (runId=run-2)"
    );
  });

  it("Red unavailable keeps the hold, failure kind, tried models, status and cause", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    expect(
      formatOpsAuditDetail("strategy_red_team_unavailable", {
        runId: "run-3",
        symbol: "CVS",
        side: "buy",
        reason: "Red Team review errored out.",
        failureKind: "timeout",
        heldForHuman: true,
        httpStatus: 504,
        triedModels: ["openai/gpt-5.5", "anthropic/claude-sonnet"],
        cause: "TimeoutError: Strategy LLM soft timeout after 150000ms"
      })
    ).toBe(
      "buy CVS, Red Team unavailable, held for a human · reason=Red Team review errored out. · failureKind=timeout · httpStatus=504 · " +
        "cause=TimeoutError: Strategy LLM soft timeout after 150000ms · triedModels=openai/gpt-5.5, anthropic/claude-sonnet (runId=run-3)"
    );
  });

  it("Red veto and skipped self-review", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    expect(
      formatOpsAuditDetail("proposal_rejected_by_red_team", {
        runId: "run-4",
        symbol: "NVDA",
        side: "buy",
        thesisTag: "Momentum",
        reason: "Extended above the 50-day average into earnings.",
        model: "openai/gpt-5.5"
      })
    ).toBe("buy NVDA rejected by Red Team (openai/gpt-5.5) · reason=Extended above the 50-day average into earnings. · thesisTag=Momentum (runId=run-4)");
    expect(
      formatOpsAuditDetail("red_team_self_review_skipped", {
        runId: "run-5",
        step: "red",
        symbol: "AAPL",
        side: "sell",
        proposerModel: "openai/gpt-5.5",
        primarySkipped: true,
        skipped: ["openai/gpt-5.5"]
      })
    ).toBe("red: sell AAPL: Red skipped reviewing its own proposer openai/gpt-5.5 · skipped=openai/gpt-5.5 · primarySkipped=true (runId=run-5)");
  });

  it("cooldown keeps kind, until, status, model and providerDetail and never shows keySource", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    const detail = formatOpsAuditDetail("llm_provider_cooldown_set", {
      provider: "openrouter",
      keySource: "user",
      kind: "billing",
      ttlMs: 3_600_000,
      until: "2026-10-15T20:42:18.959Z",
      httpStatus: 402,
      model: "mistralai/mistral-small-2603",
      step: "bull",
      runId: "run-6",
      providerDetail: "[provider detail: HTTP 402; upstream Mistral]"
    });
    expect(detail).toBe(
      "bull: openrouter billing cooldown until 2026-10-15T20:42:18.959Z · httpStatus=402 · providerDetail=[provider detail: HTTP 402; upstream Mistral] · " +
        "model=mistralai/mistral-small-2603 (runId=run-6)"
    );
    expect(detail).not.toContain("keySource");
  });

  it("late reply keeps duration, HTTP status and error, and never the model's reply text", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    const detail = formatOpsAuditDetail("llm_late_response", {
      runId: "run-7",
      step: "bull",
      provider: "openrouter",
      model: "~google/gemini-flash-latest",
      durationMs: 183466,
      late: true,
      ok: false,
      status: 400,
      providerDetail: "[provider detail: HTTP 400; type INVALID_ARGUMENT]",
      textSnippet: "the model reply text that must not appear",
      usage: {},
      metered: true
    });
    expect(detail).toBe(
      "bull: late reply from ~google/gemini-flash-latest (openrouter) after 183466ms, not ok, HTTP 400 · providerDetail=[provider detail: HTTP 400; type INVALID_ARGUMENT] (runId=run-7)"
    );
    expect(detail).not.toContain("model reply text");
  });

  it("crash receipt, failed step, unparseable reply and failed side call", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    expect(
      formatOpsAuditDetail("strategy_run_crashed", {
        runId: "run-8",
        startedAt: "2026-11-27T16:50:01.274Z",
        reason: "process_restarted_mid_run",
        haltExempt: true,
        processStartedAt: "2026-11-27T17:01:48.913Z",
        lastStep: { step: "bull", status: "started", model: "MiniMax-M3", apiKey: "should-not-appear" }
      })
    ).toBe("process_restarted_mid_run, run started 2026-11-27T16:50:01.274Z · lastStep=step bull, status started, model MiniMax-M3 · haltExempt=true (runId=run-8)");
    expect(
      formatOpsAuditDetail("llm_step", {
        runId: "run-9",
        step: "bull",
        label: "Green Team proposal",
        provider: "minimax",
        model: "MiniMax-M3",
        transport: "chat",
        keySource: "operator",
        status: "failed",
        finishReason: "length",
        truncated: true,
        wireOutputCap: 12000,
        completionTokens: 12000,
        reason: "Green Team returned empty content after output truncation at the 12000-token cap."
      })
    ).toBe(
      "bull: failed MiniMax-M3 (minimax) · reason=Green Team returned empty content after output truncation at the 12000-token cap. · " +
        "finishReason=length · truncated=true · wireOutputCap=12000 · completionTokens=12000 (runId=run-9)"
    );
    expect(
      formatOpsAuditDetail("strategy_bull_unparseable", {
        runId: "run-10",
        provider: "openrouter",
        model: "x-ai/grok-build-0.1",
        finishReason: "stop",
        textSnippet: "not json"
      })
    ).toBe("unparseable reply from x-ai/grok-build-0.1 (openrouter) · finishReason=stop (runId=run-10)");
    expect(
      formatOpsAuditDetail("llm_side_call_failed", {
        job: "framework-review",
        context: "framework-review",
        model: "openai/gpt-5.5",
        provider: "openrouter",
        httpStatus: 429,
        kind: "http",
        detail: "[provider detail: HTTP 429; message \"Rate limit exceeded\"]"
      })
    ).toBe(
      'framework-review failed using openai/gpt-5.5 (openrouter) · kind=http · httpStatus=429 · detail=[provider detail: HTTP 429; message "Rate limit exceeded"] · context=framework-review'
    );
  });

  it("strategy_run detail summarizes its LLM steps and the Part W failure phase, HTML stripped", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    expect(
      formatOpsAuditDetail("strategy_run", {
        runId: "run-11",
        status: "failed",
        summary: "Green Team proposal failed using OpenRouter grok-build-0.1: <b>no access</b>",
        proposals: [],
        phase: "green",
        errorName: "StrategyLlmStepFailure",
        llmSteps: [
          { step: "bull", status: "started", provider: "openrouter", model: "x-ai/grok-build-0.1" },
          {
            step: "bull",
            status: "failed",
            provider: "openrouter",
            model: "x-ai/grok-build-0.1",
            finishReason: "length",
            reason: "Failover chain exhausted (2 Green Team endpoints)."
          }
        ]
      })
    ).toBe(
      "failed · Green Team proposal failed using OpenRouter grok-build-0.1: no access · phase=green errorName=StrategyLlmStepFailure · " +
        "LLM steps: bull failed x-ai/grok-build-0.1 (openrouter) (finishReason=length; Failover chain exhausted (2 Green Team endpoints).)"
    );
    // The pre-ST-4692 shape is unchanged for a run with no steps.
    expect(formatOpsAuditDetail("strategy_run", { status: "completed", summary: "Evaluated 2 proposal(s).", proposals: [{}, {}] })).toBe(
      "completed · Evaluated 2 proposal(s). · 2 proposal(s)"
    );
  });

  it("a key-shaped string in any field never reaches the detail, while the rest of the text does", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    const secretText = `Bad key ${FAKE_SK} sent with ${FAKE_BEARER}; ${FAKE_API_KEY}; blob ${FAKE_LONG}`;
    const kinds: Array<[string, Record<string, unknown>]> = [
      ["strategy_llm_failover", { runId: "r", step: "bull", fromModel: "a", toModel: "b", httpStatus: 401, providerDetail: `[provider detail: HTTP 401; message "${secretText}"]` }],
      ["red_team_llm_failover", { runId: "r", step: "red", fromModel: "a", toModel: "b", errorMessage: secretText }],
      ["strategy_red_team_unavailable", { runId: "r", symbol: "X", side: "buy", reason: secretText, cause: secretText }],
      ["llm_provider_cooldown_set", { provider: "openrouter", kind: "billing", providerDetail: secretText, apiKey: FAKE_SK, token: FAKE_SK }],
      ["llm_late_response", { step: "bull", model: "m", ok: false, error: secretText }],
      ["strategy_run_crashed", { reason: "process_restarted_mid_run", lastStep: { reason: secretText, secret: FAKE_SK } }],
      ["llm_side_call_failed", { job: "post-mortem", detail: secretText }],
      ["strategy_run", { status: "failed", summary: secretText, llmSteps: [{ step: "bull", status: "failed", model: "m", reason: secretText }] }],
      ["recoverable_issue", { operation: "op", message: secretText }],
      ["order_rejected_by_broker", { symbol: "X", reason: secretText }]
    ];
    for (const [kind, payload] of kinds) {
      const detail = formatOpsAuditDetail(kind, payload);
      expectNoSecrets(detail);
      expect(detail, kind).toContain("[redacted]");
      expect(detail, kind).toContain("Bad key");
    }
  });

  it("caps each field at 500 characters and the line at 2,000, and strips HTML pages", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    const longWords = "word ".repeat(400);
    const detail = formatOpsAuditDetail("red_team_llm_failover", {
      runId: "r",
      step: "red",
      fromModel: "a",
      toModel: "b",
      providerDetail: `<html><head><title>502 Bad Gateway</title><style>body{color:red}</style></head><body><h1>502</h1> ${longWords}</body></html>`
    });
    const field = detail.split("providerDetail=")[1].split(" (runId=")[0];
    expect(field.startsWith("502 Bad Gateway 502 word word")).toBe(true);
    expect(field.length).toBe(503);
    expect(field.endsWith("...")).toBe(true);
    expect(detail).not.toContain("<");
    expect(detail).not.toContain("color:red");

    const many = Object.fromEntries(
      ["providerDetail", "errorMessage", "error", "cause", "detail", "bodySnippet"].map((name) => [name, longWords])
    );
    const capped = formatOpsAuditDetail("llm_step", { step: "bull", status: "failed", model: "m", ...many });
    expect(capped.length).toBe(2_003);
    expect(capped.endsWith("...")).toBe(true);
  });

  it("an odd payload never throws", async () => {
    const { formatOpsAuditDetail } = await import("../src/lib/ops-snapshot");
    const cyclic: Record<string, unknown> = { step: "bull", status: "failed" };
    cyclic.lastStep = cyclic;
    expect(() => formatOpsAuditDetail("llm_step", cyclic)).not.toThrow();
    expect(formatOpsAuditDetail("llm_step", null)).toBe("");
    expect(formatOpsAuditDetail("strategy_run", { status: 7, llmSteps: "nope" })).toBe("unknown");
  });
});

describe("buildOpsSnapshot: recentAudit with the LLM and Red Team kinds", () => {
  it("shows failovers, Red outages, cooldowns and crashes with their error text, redacted", async () => {
    const { db, userId, accountId } = await seedAccount();
    db.audit(
      "strategy_llm_failover",
      { runId: "run-a", step: "bull", fromModel: "m1", fromProvider: "openrouter", httpStatus: 402, providerDetail: `[provider detail: HTTP 402; message "out of credits ${FAKE_SK}"]`, toModel: "m2", toProvider: "openrouter" },
      userId,
      accountId
    );
    db.audit("red_team_llm_failover", { runId: "run-a", step: "red", fromModel: "r1", toModel: "r2", httpStatus: 503 }, userId, accountId);
    db.audit("strategy_red_team_unavailable", { runId: "run-a", symbol: "CVS", side: "buy", reason: "Red Team review errored out.", failureKind: "timeout", heldForHuman: true }, userId, accountId);
    db.audit("llm_provider_cooldown_set", { provider: "openrouter", keySource: "user", kind: "billing", until: "2026-10-15T20:42:18.959Z", httpStatus: 402, runId: "run-a" }, userId, accountId);
    db.audit("strategy_run_crashed", { runId: "run-b", startedAt: "2026-11-27T16:50:01.274Z", reason: "process_restarted_mid_run", haltExempt: true }, userId, accountId);

    const { buildOpsSnapshot } = await import("../src/lib/ops-snapshot");
    const snapshot = await buildOpsSnapshot({ runsPerUser: 5, auditPerUser: 20 });
    const rows = snapshot.users.find((u) => u.userId === userId)?.recentAudit ?? [];
    const byKind = (kind: string) => rows.find((row) => row.kind === kind);
    expect(byKind("strategy_llm_failover")?.detail).toContain("httpStatus=402 · providerDetail=[provider detail: HTTP 402; message \"out of credits sk-[redacted]");
    expect(byKind("strategy_llm_failover")?.accountLabel).toBe("Main Account");
    expect(byKind("red_team_llm_failover")?.detail).toBe("red: r1 -> r2 · httpStatus=503 (runId=run-a)");
    expect(byKind("strategy_red_team_unavailable")?.detail).toContain("buy CVS, Red Team unavailable, held for a human · reason=Red Team review errored out. · failureKind=timeout");
    expect(byKind("llm_provider_cooldown_set")?.detail).toContain("openrouter billing cooldown until 2026-10-15T20:42:18.959Z");
    expect(byKind("strategy_run_crashed")?.detail).toContain("process_restarted_mid_run, run started 2026-11-27T16:50:01.274Z");
    for (const row of rows) expectNoSecrets(row.detail);
    // Newest first across kinds.
    const times = rows.map((row) => row.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it("shows failed and fallback llm_step rows from the last 7 days only", async () => {
    const { db, userId, accountId } = await seedAccount();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() - 10 * 24 * 60 * 60 * 1_000));
    db.audit("llm_step", { runId: "old", step: "bull", status: "failed", model: "old-model", reason: "ten days ago" }, userId, accountId);
    vi.useRealTimers();
    db.audit("llm_step", { runId: "r1", step: "bull", status: "started", model: "m" }, userId, accountId);
    db.audit("llm_step", { runId: "r1", step: "bull", status: "completed", model: "m" }, userId, accountId);
    db.audit("llm_step", { runId: "r2", step: "bull", status: "fallback", model: "fb-model", reason: "primary failed" }, userId, accountId);
    db.audit("llm_step", { runId: "r3", step: "bull", status: "failed", model: "bad-model", reason: "chain exhausted" }, userId, accountId);

    const { buildOpsSnapshot } = await import("../src/lib/ops-snapshot");
    const snapshot = await buildOpsSnapshot({ runsPerUser: 1, auditPerUser: 20 });
    const steps = (snapshot.users.find((u) => u.userId === userId)?.recentAudit ?? []).filter((row) => row.kind === "llm_step");
    expect(steps.map((row) => row.detail)).toEqual([
      "bull: failed bad-model · reason=chain exhausted (runId=r3)",
      "bull: fallback fb-model · reason=primary failed (runId=r2)"
    ]);
  });

  it("marks the list truncated when an older failed llm_step is cut at exactly the cap", async () => {
    const { db, userId, accountId } = await seedAccount();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() - 60 * 60 * 1_000));
    db.audit("llm_step", { runId: "r-old", step: "bull", status: "failed", model: "m" }, userId, accountId);
    vi.useRealTimers();
    for (let i = 0; i < 3; i += 1) db.audit("recoverable_issue", { operation: "op", message: `issue ${i}` }, userId, accountId);
    const { buildOpsSnapshot } = await import("../src/lib/ops-snapshot");
    const user = (await buildOpsSnapshot({ runsPerUser: 1, auditPerUser: 3 })).users.find((u) => u.userId === userId);
    expect(user?.recentAudit.map((row) => row.detail)).toEqual(["op · issue 2", "op · issue 1", "op · issue 0"]);
    expect(user?.recentAuditTruncated).toBe(true);
  });

  it("keeps the audit cap, newest first, and says when it cut the list", async () => {
    const { db, userId, accountId } = await seedAccount();
    for (let i = 0; i < 4; i += 1) {
      db.audit("recoverable_issue", { operation: "op", message: `issue ${i}` }, userId, accountId);
      db.audit("red_team_llm_failover", { runId: `run-${i}`, step: "red", fromModel: "a", toModel: "b", httpStatus: 500 + i }, userId, accountId);
    }
    const { buildOpsSnapshot } = await import("../src/lib/ops-snapshot");
    const capped = (await buildOpsSnapshot({ runsPerUser: 1, auditPerUser: 3 })).users.find((u) => u.userId === userId);
    expect(capped?.recentAudit.map((row) => row.detail)).toEqual([
      "red: a -> b · httpStatus=503 (runId=run-3)",
      "op · issue 3",
      "red: a -> b · httpStatus=502 (runId=run-2)"
    ]);
    expect(capped?.recentAuditTruncated).toBe(true);
    const all = (await buildOpsSnapshot({ runsPerUser: 1, auditPerUser: 20 })).users.find((u) => u.userId === userId);
    expect(all?.recentAudit).toHaveLength(8);
    expect(all?.recentAuditTruncated).toBe(false);
  });
});

describe("buildOpsSnapshot: recentRuns summaries and filters", () => {
  it("strips HTML, redacts and caps run summaries", async () => {
    const { db, userId, accountId } = await seedAccount();
    const runId = randomUUID();
    db.insertStrategyRun(runId, userId, accountId);
    db.finishStrategyRun(
      runId,
      "skipped_broker_unhealthy",
      `Broker connectivity failure: Tradier HTTP 502: <html><head><title>502 Bad Gateway</title></head><body>nginx ${FAKE_SK}</body></html> ${"x ".repeat(1_500)}`,
      userId
    );
    const { buildOpsSnapshot } = await import("../src/lib/ops-snapshot");
    const run = (await buildOpsSnapshot({ runsPerUser: 5, auditPerUser: 1 })).users.find((u) => u.userId === userId)?.recentRuns.find((r) => r.id === runId);
    expect(run?.summary?.startsWith("Broker connectivity failure: Tradier HTTP 502: 502 Bad Gateway nginx sk-[redacted] x x")).toBe(true);
    expect(run?.summary).not.toContain("<");
    expectNoSecrets(run?.summary ?? "");
    expect(run?.summary?.length).toBe(2_003);
  });

  it("filters by account id or label, by status list and by since, and flags truncation", async () => {
    const { db, userId, accountId } = await seedAccount("Roth IRA");
    const twinId = `acct-${randomUUID()}`;
    const otherId = `acct-${randomUUID()}`;
    db.upsertConnectedAccount({ id: twinId, userId, broker: "tradier", environment: "live", accountNumber: `T-${randomUUID()}`, label: "roth ira", isActive: true });
    db.upsertConnectedAccount({ id: otherId, userId, broker: "alpaca", environment: "paper", accountNumber: `O-${randomUUID()}`, label: "Taxable", isActive: true });
    const runs: Record<string, string> = {};
    const add = (name: string, account: string, status: "completed" | "failed") => {
      const id = randomUUID();
      db.insertStrategyRun(id, userId, account);
      db.finishStrategyRun(id, status, name, userId);
      runs[name] = id;
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T15:00:00.000Z"));
    add("old-failed", accountId, "failed");
    vi.setSystemTime(new Date("2026-11-20T15:00:00.000Z"));
    add("roth-completed", accountId, "completed");
    vi.setSystemTime(new Date("2026-11-21T15:00:00.000Z"));
    add("twin-failed", twinId, "failed");
    vi.setSystemTime(new Date("2026-11-22T15:00:00.000Z"));
    add("taxable-failed", otherId, "failed");
    vi.useRealTimers();

    const { buildOpsSnapshot } = await import("../src/lib/ops-snapshot");
    const list = async (runFilters: Record<string, unknown>, runsPerUser = 10) => {
      const user = (await buildOpsSnapshot({ runsPerUser, auditPerUser: 1, runFilters })).users.find((u) => u.userId === userId);
      return { names: user?.recentRuns.map((r) => r.summary), truncated: user?.recentRunsTruncated };
    };
    expect((await list({})).names).toEqual(["taxable-failed", "twin-failed", "roth-completed", "old-failed"]);
    // A label matches every account with that label, case-insensitively.
    expect((await list({ account: "ROTH IRA" })).names).toEqual(["twin-failed", "roth-completed", "old-failed"]);
    expect((await list({ account: otherId })).names).toEqual(["taxable-failed"]);
    expect((await list({ account: "no-such-account" })).names).toEqual([]);
    expect((await list({ statuses: ["failed"] })).names).toEqual(["taxable-failed", "twin-failed", "old-failed"]);
    expect((await list({ since: "2026-11-15T00:00:00Z" })).names).toEqual(["taxable-failed", "twin-failed", "roth-completed"]);
    expect((await list({ account: "Roth IRA", statuses: ["failed"], since: "2026-11-15T00:00:00Z" })).names).toEqual(["twin-failed"]);
    expect(await list({ statuses: ["failed"] }, 2)).toEqual({ names: ["taxable-failed", "twin-failed"], truncated: true });
    expect((await list({ statuses: ["failed"] }, 3)).truncated).toBe(false);
  });

  it("keys the cache by the run filters", async () => {
    const { db, userId, accountId } = await seedAccount();
    const failedId = randomUUID();
    db.insertStrategyRun(failedId, userId, accountId);
    db.finishStrategyRun(failedId, "failed", "boom", userId);
    const okId = randomUUID();
    db.insertStrategyRun(okId, userId, accountId);
    db.finishStrategyRun(okId, "completed", "fine", userId);
    const { getOrBuildOpsSnapshot, resetOpsSnapshotCacheForTests } = await import("../src/lib/ops-snapshot");
    resetOpsSnapshotCacheForTests();
    const filtered = await getOrBuildOpsSnapshot({ runsPerUser: 5, auditPerUser: 1, runFilters: { statuses: ["failed"] } });
    expect(filtered.users.find((u) => u.userId === userId)?.recentRuns.map((r) => r.id)).toEqual([failedId]);
    const unfiltered = await getOrBuildOpsSnapshot({ runsPerUser: 5, auditPerUser: 1 });
    expect(unfiltered.buildMeta?.cacheHit).toBe(false);
    // Both runs started in the same millisecond, so compare membership, not order.
    expect(unfiltered.users.find((u) => u.userId === userId)?.recentRuns.map((r) => r.id).sort()).toEqual([okId, failedId].sort());
    const again = await getOrBuildOpsSnapshot({ runsPerUser: 5, auditPerUser: 1, runFilters: { statuses: ["failed"] } });
    expect(again.buildMeta?.cacheHit).toBe(true);
  });

  it("echoes the run filters it applied, normalized, and {} when none", async () => {
    await seedAccount();
    const { buildOpsSnapshot } = await import("../src/lib/ops-snapshot");
    const filtered = await buildOpsSnapshot({
      runsPerUser: 1,
      auditPerUser: 1,
      runFilters: { account: " Roth IRA ", statuses: ["failed", "completed", "failed"], since: "2026-11-30T08:00:00-06:00" }
    });
    expect(filtered.recentRunsFilters).toEqual({ account: "Roth IRA", statuses: ["completed", "failed"], since: "2026-11-30T14:00:00.000Z" });
    const unfiltered = await buildOpsSnapshot({ runsPerUser: 1, auditPerUser: 1 });
    expect(unfiltered.recentRunsFilters).toEqual({});
    // scripts/fetch-prod-ops-snapshot.sh greps the compact JSON for a non-empty echo; pin both shapes.
    expect(JSON.stringify(filtered)).toMatch(/"recentRunsFilters":\{"/);
    expect(JSON.stringify(unfiltered)).toContain('"recentRunsFilters":{}');
  });
});

describe("snapshot cache bound", () => {
  it("storeBoundedCacheEntry keeps the newest entries up to the cap and sweeps expired ones", async () => {
    const { storeBoundedCacheEntry } = await import("../src/lib/ops-snapshot");
    const cache = new Map<string, { expiresAt: number; value: number }>();
    for (let i = 0; i < 300; i += 1) storeBoundedCacheEntry(cache, `since-${i}`, { expiresAt: 10_000, value: i }, 16, 0);
    expect(cache.size).toBe(16);
    expect([...cache.keys()]).toEqual(Array.from({ length: 16 }, (_, i) => `since-${284 + i}`));

    // Re-storing a key makes it the newest, so the next eviction takes the oldest other key.
    const lru = new Map<string, { expiresAt: number; value: string }>();
    for (const key of ["a", "b", "c"]) storeBoundedCacheEntry(lru, key, { expiresAt: 10_000, value: key }, 3, 0);
    storeBoundedCacheEntry(lru, "a", { expiresAt: 10_000, value: "a2" }, 3, 0);
    storeBoundedCacheEntry(lru, "d", { expiresAt: 10_000, value: "d" }, 3, 0);
    expect([...lru.keys()]).toEqual(["c", "a", "d"]);
    expect(lru.get("a")?.value).toBe("a2");

    // Expired entries go on the next store, even while the cache is under its cap.
    const ttl = new Map<string, { expiresAt: number; value: string }>();
    storeBoundedCacheEntry(ttl, "old", { expiresAt: 100, value: "old" }, 16, 0);
    storeBoundedCacheEntry(ttl, "live", { expiresAt: 1_000, value: "live" }, 16, 0);
    storeBoundedCacheEntry(ttl, "new", { expiresAt: 2_000, value: "new" }, 16, 500);
    expect([...ttl.keys()]).toEqual(["live", "new"]);

    // A cap below 1 still keeps the entry just stored.
    const tiny = new Map<string, { expiresAt: number; value: number }>();
    storeBoundedCacheEntry(tiny, "x", { expiresAt: 10_000, value: 1 }, 0, 0);
    expect([...tiny.keys()]).toEqual(["x"]);
  });

  it("getOrBuildOpsSnapshot holds at most OPS_SNAPSHOT_CACHE_MAX_ENTRIES snapshots while since keeps moving", async () => {
    await seedAccount();
    const { getOrBuildOpsSnapshot, resetOpsSnapshotCacheForTests, opsSnapshotCacheSizeForTests, OPS_SNAPSHOT_CACHE_MAX_ENTRIES } = await import(
      "../src/lib/ops-snapshot"
    );
    resetOpsSnapshotCacheForTests();
    const since = (i: number) => new Date(Date.UTC(2026, 10, 30, 12, 0, 0) + i * 60_000).toISOString();
    const polls = OPS_SNAPSHOT_CACHE_MAX_ENTRIES + 4;
    for (let i = 0; i < polls; i += 1) {
      await getOrBuildOpsSnapshot({ runsPerUser: 1, auditPerUser: 1, runFilters: { since: since(i) } });
    }
    expect(opsSnapshotCacheSizeForTests()).toBe(OPS_SNAPSHOT_CACHE_MAX_ENTRIES);
    const newest = await getOrBuildOpsSnapshot({ runsPerUser: 1, auditPerUser: 1, runFilters: { since: since(polls - 1) } });
    expect(newest.buildMeta?.cacheHit).toBe(true);
    const evicted = await getOrBuildOpsSnapshot({ runsPerUser: 1, auditPerUser: 1, runFilters: { since: since(0) } });
    expect(evicted.buildMeta?.cacheHit).toBe(false);
    expect(opsSnapshotCacheSizeForTests()).toBe(OPS_SNAPSHOT_CACHE_MAX_ENTRIES);
    resetOpsSnapshotCacheForTests();
  });
});

describe("parseOpsSnapshotRunFilters", () => {
  it("parses account, a status list and an ISO since, and refuses malformed values", async () => {
    const { parseOpsSnapshotRunFilters } = await import("../src/lib/ops-snapshot");
    expect(parseOpsSnapshotRunFilters(new URLSearchParams(""))).toEqual({ filters: {} });
    expect(
      parseOpsSnapshotRunFilters(new URLSearchParams({ account: " Roth IRA ", status: "failed, completed,failed", since: "2026-11-30T08:00:00-06:00" }))
    ).toEqual({ filters: { account: "Roth IRA", statuses: ["failed", "completed"], since: "2026-11-30T14:00:00.000Z" } });
    expect(parseOpsSnapshotRunFilters(new URLSearchParams({ since: "yesterday" })).error).toMatch(/since must be an ISO 8601 time/);
    expect(parseOpsSnapshotRunFilters(new URLSearchParams({ status: "failed;drop table" })).error).toMatch(/status must be a comma list/);
    expect(parseOpsSnapshotRunFilters(new URLSearchParams({ account: "x".repeat(201) })).error).toMatch(/account must be at most 200/);
  });
});
