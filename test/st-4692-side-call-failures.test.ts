// ST-4692 W11: the learning-loop side calls record the SPECIFIC error, redacted.
//
//  - framework-review, the scheduled auto-tune, the interactive tune route
//    and the post-mortem reflection write one `llm_side_call_failed` audit
//    { job, context, model, provider, httpStatus, kind, detail, runId when known } instead of
//    logging to the console only.  (The post-mortem's HTTP failure keeps its existing
//    `post_mortem_reflection` failed row, now with httpStatus and the provider detail, so it is
//    counted once.)
//  - A lesson skip keeps `httpStatus` and `detail` on `socratic_lessons_skipped`.
//  - Every new field drops a key-shaped string from its source: an sk-or-v1 key, a Bearer token,
//    an api_key value and a long opaque run.
//  - proposal-revalidation is owner-gated (CODEOWNERS); its capture moves to that follow-up PR.
//  - What each job DOES is unchanged: the same skip reasons, the same 500, the same queue.
//  - The read side (src/lib/ops-runs.ts auditEventError) reads the rows as intended.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import type { OHLCBar } from "../src/lib/indicators";
import type { TradingPolicy } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_API_URL: process.env.OPENROUTER_API_URL
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-side-call-failures-${randomUUID()}.db`)}`;
  vi.setConfig({ testTimeout: 30_000 });
});

const tuning = vi.hoisted(() => ({ apply: vi.fn(), propose: vi.fn() }));
vi.mock("../src/lib/strategy-tuning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/strategy-tuning")>();
  return { ...actual, applyAutonomousWeightTuning: tuning.apply, proposeStrategyTuning: tuning.propose };
});

vi.mock("../src/lib/vector-db", () => ({
  getCurrentVectorProviderAuthority: async () => "provider:test",
  managedVectorLedgerAuthority: () => "ledger:test",
  storeContexts: async (documents: unknown[]) => ({ attempted: documents.length, indexed: documents.length })
}));

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_URL;
  tuning.apply.mockReset();
  tuning.propose.mockReset();
});

// Key-shaped strings (low-entropy test values) that must never survive into a stored field.
const SK_KEY = `sk-or-v1-${"testtest".repeat(4)}`;
const BEARER = "testbearertoken000000";
const OPAQUE = "A".repeat(44);
const API_KEY_VALUE = "supersecret12345";
const SECRET_FRAGMENTS = ["testtesttest", BEARER, OPAQUE, API_KEY_VALUE];
/** A provider error body carrying every key shape, separated so each redaction stands alone. */
const LEAKY_MESSAGE = `Upstream overloaded; key ${SK_KEY}; trace ${OPAQUE}; api_key=${API_KEY_VALUE}; Authorization: Bearer ${BEARER}`;
const leakyBody = (code: number) => JSON.stringify({ error: { code, message: LEAKY_MESSAGE } });

function expectNoSecrets(value: unknown): void {
  const json = JSON.stringify(value);
  for (const fragment of SECRET_FRAGMENTS) expect(json).not.toContain(fragment);
}

/** POSTs (the LLM call) get `onPost`; any other fetch (macro, quotes) gets an empty 404. */
function stubLlm(onPost: () => Promise<Response> | Response): void {
  vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() === "POST") return onPost();
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  });
}

function connectTimeoutError(): TypeError {
  const cause = Object.assign(new Error(`Connect Timeout Error token=${API_KEY_VALUE}`), { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" });
  return new TypeError("fetch failed", { cause });
}

interface AuditRow {
  kind: string;
  payload: Record<string, unknown>;
  connectedAccountId: string | null;
  createdAt: string;
}

async function auditRows(userId: string, kind: string): Promise<AuditRow[]> {
  const { getDb } = await import("../src/lib/db");
  return (
    getDb()
      .prepare("SELECT kind, payload, connected_account_id, created_at FROM audit_events WHERE user_id = ? AND kind = ? ORDER BY rowid ASC")
      .all(userId, kind) as Array<{ kind: string; payload: string; connected_account_id: string | null; created_at: string }>
  ).map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload), connectedAccountId: row.connected_account_id, createdAt: row.created_at }));
}

describe("the describers (db-socratic.ts)", () => {
  it("redacts before it caps, strips HTML, and keeps one line of at most 500 characters", async () => {
    const { cleanLlmFailureText, describeLlmThrownFailure, describeLlmHttpFailure } = await import("../src/lib/db-socratic");
    // A key that straddles the cap is redacted whole, never cut into an unredacted tail.
    const straddling = cleanLlmFailureText(`${"x ".repeat(240)}${SK_KEY}`);
    expect(straddling.length).toBeLessThanOrEqual(500);
    expectNoSecrets(straddling);
    expect(cleanLlmFailureText("<html><body><h1>502 Bad Gateway</h1>\n<p>cloudflare</p></body></html>")).toBe("502 Bad Gateway cloudflare");

    const thrown = describeLlmThrownFailure(connectTimeoutError());
    expect(thrown).toMatchObject({ kind: "timeout", errorName: "TypeError" });
    expect(thrown.detail).toContain("TypeError: fetch failed");
    expect(thrown.detail).toContain("UND_ERR_CONNECT_TIMEOUT ConnectTimeoutError: Connect Timeout Error");
    expectNoSecrets(thrown);

    expect(describeLlmThrownFailure(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) })).kind).toBe("network");
    expect(describeLlmThrownFailure(new SyntaxError("Unexpected token")).kind).toBe("parse");
    expect(describeLlmThrownFailure(new TypeError("Cannot read properties of undefined (reading 'x')")).kind).toBe("internal");
    expect(describeLlmThrownFailure(Object.assign(new Error("The operation was aborted."), { name: "AbortError" })).kind).toBe("timeout");
    expect(describeLlmThrownFailure("plain string").kind).toBe("error");

    const http = describeLlmHttpFailure(leakyBody(503), { status: 503, model: "openai/gpt-4.1-mini" });
    expect(http).toMatchObject({ kind: "http", httpStatus: 503 });
    expect(http.detail).toContain("HTTP 503");
    expect(http.detail).toContain("Upstream overloaded");
    expectNoSecrets(http);
  });

  it("never cuts a cause message before redacting it: no fragment of a token that straddles the old 300-character cut survives (review G-C-1)", async () => {
    const { describeLlmThrownFailure } = await import("../src/lib/db-socratic");
    // An unprefixed 64-character opaque token (a low-entropy test value).  In the cause text
    // "UND_ERR_SOCKET SocketError: <message>" it starts at offset 270, so a cut at 300 used to
    // leave its first 30 characters: under the redactor's 40-character threshold, stored as is.
    const token = ["01234567", "89abcdef"].join("").repeat(4);
    const prefix = "UND_ERR_SOCKET SocketError: ";
    const message = `${"y ".repeat(119)}tok ${token} end`;
    expect(prefix.length + message.indexOf(token)).toBe(270);
    const cause = Object.assign(new Error(message), { name: "SocketError", code: "UND_ERR_SOCKET" });
    const failure = describeLlmThrownFailure(new TypeError("fetch failed", { cause }));

    expect(failure.detail).toContain("TypeError: fetch failed");
    expect(failure.detail).toContain("UND_ERR_SOCKET SocketError:");
    expect(failure.detail).toContain("[redacted]");
    for (let start = 0; start + 20 <= token.length; start += 1) {
      expect(failure.detail).not.toContain(token.slice(start, start + 20));
    }
    expect(failure.detail.length).toBeLessThanOrEqual(500);
  });
});

describe("framework-review (W11)", () => {
  async function seed(): Promise<string> {
    const { createSocraticFrameworkProposal, setPolicy } = await import("../src/lib/db");
    const userId = `fw-fail-${randomUUID()}`;
    process.env.OPENROUTER_API_KEY = "test-key";
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "FW-FAIL", llmModel: "openai/gpt-4.1", redTeamLlmModel: "openai/gpt-4.1-mini" }, userId);
    createSocraticFrameworkProposal({ userId, subsystem: "sizing", title: "A", rationale: "r", proposedChange: "raise size" });
    return userId;
  }

  it("an HTTP error writes llm_side_call_failed with the status and the provider's redacted detail; the skip reason is unchanged", async () => {
    const userId = await seed();
    const { reviewPendingFrameworkProposals } = await import("../src/lib/framework-review");
    stubLlm(() => new Response(leakyBody(503), { status: 503, headers: { "content-type": "application/json" } }));

    const result = await reviewPendingFrameworkProposals(userId);
    expect(result).toMatchObject({ reviewed: 0, skippedReason: "llm_empty" });

    const rows = await auditRows(userId, "llm_side_call_failed");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ job: "framework-review", context: "framework-review", kind: "http", httpStatus: 503, provider: "openrouter" });
    expect(String(rows[0]!.payload.model)).toContain("gpt-4.1-mini");
    expect(String(rows[0]!.payload.detail)).toContain("HTTP 503");
    expect(String(rows[0]!.payload.detail)).toContain("Upstream overloaded");
    expectNoSecrets(rows[0]!.payload);
    // Never a key reference, a key source or a request body.
    expect(Object.keys(rows[0]!.payload).sort()).toEqual(["context", "detail", "httpStatus", "job", "kind", "model", "provider"]);

    // The read side groups it under the job's context with its HTTP status.
    const { auditEventError } = await import("../src/lib/ops-runs");
    const facts = auditEventError("llm_side_call_failed", rows[0]!.createdAt, rows[0]!.payload)!;
    expect(facts).toMatchObject({ context: "framework-review", errorKind: "http", httpStatus: 503 });
    expect(facts.message).toContain("Upstream overloaded");
    expectNoSecrets(facts);
  });

  it("a thrown request writes the error name, the cause code and a redacted message", async () => {
    const userId = await seed();
    const { reviewPendingFrameworkProposals } = await import("../src/lib/framework-review");
    stubLlm(() => Promise.reject(connectTimeoutError()));

    const result = await reviewPendingFrameworkProposals(userId);
    expect(result).toMatchObject({ reviewed: 0, skippedReason: "llm_error" });
    const rows = await auditRows(userId, "llm_side_call_failed");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ job: "framework-review", kind: "timeout", errorName: "TypeError" });
    expect(String(rows[0]!.payload.detail)).toContain("UND_ERR_CONNECT_TIMEOUT");
    expectNoSecrets(rows[0]!.payload);
  });

  it("an empty and an unparseable reply are recorded without the reply text", async () => {
    const userId = await seed();
    const { reviewPendingFrameworkProposals } = await import("../src/lib/framework-review");
    stubLlm(() => new Response(JSON.stringify({ output_text: `not json, echoing ${SK_KEY}` }), { status: 200, headers: { "content-type": "application/json" } }));
    expect(await reviewPendingFrameworkProposals(userId)).toMatchObject({ skippedReason: "unparseable_llm_response" });
    const rows = await auditRows(userId, "llm_side_call_failed");
    expect(rows.map((row) => row.payload.kind)).toEqual(["parse"]);
    expect(String(rows[0]!.payload.detail)).not.toContain("echoing");
    expectNoSecrets(rows[0]!.payload);
  });
});

describe("post-mortem reflection (W11)", () => {
  async function seed(): Promise<{ userId: string; accountNumber: string; accountId: string }> {
    const { insertFillEvent, setActiveConnectedAccount, setPolicy, upsertConnectedAccount } = await import("../src/lib/db");
    const userId = `pm-fail-${randomUUID()}`;
    const accountId = randomUUID();
    const accountNumber = `PM-${accountId.slice(0, 6)}`;
    process.env.OPENROUTER_API_KEY = "test-key";
    process.env.OPENROUTER_API_URL = "https://openrouter.ai/v1/responses";
    upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber, label: "Alpaca Paper", isActive: true });
    setActiveConnectedAccount(accountId, userId);
    setPolicy({ ...DEFAULT_POLICY, accountNumber, activeBroker: "alpaca", llmModel: "openai/gpt-4.1-mini" }, userId);
    insertFillEvent({ userId, accountNumber, source: "paper", executionMode: "broker/paper", symbol: "AAPL", side: "buy", quantity: 1, price: 100, notional: 100, status: "filled" });
    return { userId, accountNumber, accountId };
  }

  it("an HTTP error keeps ONE record: the post_mortem_reflection failed row, now with the status and the redacted provider detail", async () => {
    const { userId, accountNumber } = await seed();
    const { generateReflectionSummary } = await import("../src/lib/post-mortem");
    stubLlm(() => new Response(leakyBody(503), { status: 503, headers: { "content-type": "application/json" } }));
    await generateReflectionSummary(accountNumber, userId);

    const failed = (await auditRows(userId, "post_mortem_reflection")).filter((row) => row.payload.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.payload).toMatchObject({ status: "failed", httpStatus: 503 });
    expect(String(failed[0]!.payload.providerDetail)).toContain("Upstream overloaded");
    expect(String(failed[0]!.payload.reason).length).toBeLessThanOrEqual(500);
    expectNoSecrets(failed[0]!.payload);
    // Not counted twice.
    expect((await auditRows(userId, "llm_side_call_failed")).filter((row) => row.payload.job === "post-mortem")).toHaveLength(0);
  });

  it("a thrown reflection call writes llm_side_call_failed (it used to reach the console only)", async () => {
    const { userId, accountNumber, accountId } = await seed();
    const { generateReflectionSummary } = await import("../src/lib/post-mortem");
    stubLlm(() => Promise.reject(connectTimeoutError()));
    await generateReflectionSummary(accountNumber, userId);

    const rows = (await auditRows(userId, "llm_side_call_failed")).filter((row) => row.payload.job === "post-mortem");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ context: "post-mortem", kind: "timeout", errorName: "TypeError", provider: "openrouter" });
    expect(String(rows[0]!.payload.model)).toContain("gpt-4.1-mini");
    expect(rows[0]!.connectedAccountId).toBe(accountId);
    expectNoSecrets(rows[0]!.payload);
  });

  it("an answered reflection call with no text writes one llm_side_call_failed of kind empty (review G-C-3)", async () => {
    const { userId, accountNumber, accountId } = await seed();
    const { generateReflectionSummary } = await import("../src/lib/post-mortem");
    const { getUserSetting } = await import("../src/lib/db");
    stubLlm(() => new Response(JSON.stringify({ id: "gen-empty", output: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    await generateReflectionSummary(accountNumber, userId);

    const rows = (await auditRows(userId, "llm_side_call_failed")).filter((row) => row.payload.job === "post-mortem");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ context: "post-mortem", kind: "empty", detail: "The reflection reply held no text.", provider: "openrouter" });
    expect(String(rows[0]!.payload.model)).toContain("gpt-4.1-mini");
    expect(rows[0]!.connectedAccountId).toBe(accountId);
    // Nothing else changed: no failed reflection row (that one is the HTTP failure's) and no summary.
    expect((await auditRows(userId, "post_mortem_reflection")).filter((row) => row.payload.status === "failed")).toHaveLength(0);
    expect(getUserSetting<string | null>(userId, `reflection_summary:${accountNumber}`, null)).toBeNull();
  });
});

describe("strategy tuning: the scheduled auto-tune and the interactive route (W11)", () => {
  async function seedAccount(prefix: string): Promise<{ userId: string; accountId: string }> {
    const db = await import("../src/lib/db");
    const userId = `${prefix}-${randomUUID()}`;
    const accountId = `account-${randomUUID()}`;
    db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: `${prefix.toUpperCase()}-ACCT`, label: "Tune", isActive: true });
    db.setPolicy({ ...DEFAULT_POLICY, connectedAccountId: accountId, accountNumber: `${prefix.toUpperCase()}-ACCT`, tuning: { autoApplyWeights: true } }, userId, accountId);
    return { userId, accountId };
  }

  const TUNER_ERROR = `OpenRouter rejected the API key. Add or update the OpenRouter key in Connections.  [provider detail: HTTP 401; message "bad key ${SK_KEY}; Authorization: Bearer ${BEARER}"]`;

  it("the scheduled auto-tune records a failed tuning call with the account; the skip result is unchanged", async () => {
    const { userId, accountId } = await seedAccount("autotune");
    const { maybeAutoTuneWeights } = await import("../src/lib/auto-tune-scheduler");
    tuning.apply.mockRejectedValueOnce(new Error(TUNER_ERROR));
    expect(await maybeAutoTuneWeights(userId, Date.now(), accountId)).toEqual({ ran: false, skippedReason: "error" });
    const rows = await auditRows(userId, "llm_side_call_failed");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ job: "auto-tune", context: "strategy-tuning", kind: "error", errorName: "Error" });
    expect(String(rows[0]!.payload.detail)).toContain("HTTP 401");
    expect(rows[0]!.connectedAccountId).toBe(accountId);
    expectNoSecrets(rows[0]!.payload);
  });

  it("a lease handed to another owner is a plain skip, not a recorded failure", async () => {
    const { userId, accountId } = await seedAccount("autotune-lease");
    const { maybeAutoTuneWeights } = await import("../src/lib/auto-tune-scheduler");
    const { StrategyLockOwnershipLostError } = await import("../src/lib/strategy-lock-guard");
    tuning.apply.mockRejectedValueOnce(new StrategyLockOwnershipLostError());
    expect(await maybeAutoTuneWeights(userId, Date.now(), accountId)).toEqual({ ran: false, skippedReason: "lease_lost" });
    expect(await auditRows(userId, "llm_side_call_failed")).toHaveLength(0);
  });

  it("POST /api/strategy/tune records the failure and still fails exactly as before", async () => {
    const { resolveRequestUserFromEmail } = await import("../src/lib/request-user");
    const { setActiveConnectedAccount, setPolicy, upsertConnectedAccount } = await import("../src/lib/db");
    const { POST } = await import("../app/api/strategy/tune/route");
    const email = `tune-fail-${randomUUID()}@example.com`;
    const userId = resolveRequestUserFromEmail(email).userId;
    const accountId = `acct-${randomUUID()}`;
    upsertConnectedAccount({ id: accountId, userId, broker: "test", environment: "paper", accountNumber: "TUNE-FAIL", label: "Tune Fail", isActive: true });
    setActiveConnectedAccount(accountId, userId);
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "TUNE-FAIL" }, userId, accountId);
    tuning.propose.mockRejectedValueOnce(new Error(TUNER_ERROR));

    // Unchanged: the handler returns withTuningSingleFlight's promise from inside its try, so a
    // tuner failure rejects the handler (the framework answers 500); its own catch never sees it.
    await expect(
      POST(
        new Request("http://localhost/api/strategy/tune", {
          method: "POST",
          headers: { "content-type": "application/json", "x-authenticated-user-email": email },
          body: JSON.stringify({ model: "openai/gpt-4.1", targetConnectedAccountId: accountId })
        })
      )
    ).rejects.toThrow(TUNER_ERROR);

    const rows = await auditRows(userId, "llm_side_call_failed");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ job: "strategy-tune", context: "strategy-tuning", model: "openai/gpt-4.1", kind: "error" });
    expect(rows[0]!.connectedAccountId).toBe(accountId);
    expectNoSecrets(rows[0]!.payload);

    // The model comes from the request body, which the user controls: a key pasted there is redacted too.
    tuning.propose.mockRejectedValueOnce(new Error("Empty strategy tuning response returned from LLM API."));
    await expect(
      POST(
        new Request("http://localhost/api/strategy/tune", {
          method: "POST",
          headers: { "content-type": "application/json", "x-authenticated-user-email": email },
          body: JSON.stringify({ model: `openai/gpt-4.1 ${SK_KEY}`, targetConnectedAccountId: accountId })
        })
      )
    ).rejects.toThrow("Empty strategy tuning response");
    const second = (await auditRows(userId, "llm_side_call_failed"))[1]!;
    expect(String(second.payload.model)).toContain("openai/gpt-4.1");
    expectNoSecrets(second.payload);
  });

  it("POST /api/strategy/tune does not record a database error as an LLM failure, and still fails exactly as before (review G-C-4)", async () => {
    const { resolveRequestUserFromEmail } = await import("../src/lib/request-user");
    const { setActiveConnectedAccount, setPolicy, upsertConnectedAccount } = await import("../src/lib/db");
    const { POST } = await import("../app/api/strategy/tune/route");
    const { SqliteError } = await import("better-sqlite3");
    const email = `tune-db-${randomUUID()}@example.com`;
    const userId = resolveRequestUserFromEmail(email).userId;
    const accountId = `acct-${randomUUID()}`;
    upsertConnectedAccount({ id: accountId, userId, broker: "test", environment: "paper", accountNumber: "TUNE-DB", label: "Tune DB", isActive: true });
    setActiveConnectedAccount(accountId, userId);
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "TUNE-DB" }, userId, accountId);
    const busy = new SqliteError("database is locked", "SQLITE_BUSY");
    tuning.propose.mockRejectedValueOnce(busy);

    await expect(
      POST(
        new Request("http://localhost/api/strategy/tune", {
          method: "POST",
          headers: { "content-type": "application/json", "x-authenticated-user-email": email },
          body: JSON.stringify({ targetConnectedAccountId: accountId })
        })
      )
    ).rejects.toBe(busy);
    expect(await auditRows(userId, "llm_side_call_failed")).toHaveLength(0);
  });
});

describe("lesson skips keep httpStatus and detail (W11)", () => {
  const BARS: Record<string, OHLCBar[]> = {
    MSFT: [
      { time: "2026-06-10", close: 50 },
      { time: "2026-06-11", close: 51 },
      { time: "2026-06-17", close: 55 }
    ],
    SPY: [
      { time: "2026-06-10", close: 500 },
      { time: "2026-06-11", close: 505 },
      { time: "2026-06-17", close: 510 }
    ]
  };

  async function seedDecision(policy: Partial<TradingPolicy>): Promise<string> {
    const { insertSkippedCounterfactualCandidate, setPolicy, upsertSocraticDecisionCase, upsertUserApiKey } = await import("../src/lib/db");
    const userId = `lesson-fail-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    upsertUserApiKey(userId, "openrouter", "sk-test", "test");
    setPolicy({ ...DEFAULT_POLICY, ...policy }, userId);
    upsertSocraticDecisionCase({
      userId,
      runId,
      proposalId: `prop-${randomUUID()}`,
      symbol: "MSFT",
      side: "buy",
      status: "blocked",
      authority: "decide",
      thesis: "Value",
      rationale: "Cheap on FCF.",
      action: "BUY MSFT $500"
    });
    insertSkippedCounterfactualCandidate({ userId, runId, symbol: "MSFT", snapshotAt: "2026-06-10T14:30:00.000Z", refPrice: 50, horizonDays: 5, targetDate: "2026-06-17" });
    return userId;
  }

  async function mature(userId: string) {
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    return matureSocraticDecisionOutcomes(userId, {
      now: Date.parse("2026-06-20T00:00:00.000Z"),
      fetchOHLC: async (symbol: string) => BARS[symbol] ?? null,
      fetchQuote: async () => undefined
    });
  }

  it("Model Set: every member's call failed -> llm_error with the last member's status, detail and model", async () => {
    const userId = await seedDecision({ llmModel: "__rotate__", llmRotationModels: ["mistral-medium-latest", "gemini-4-neon"] });
    stubLlm(() => new Response(leakyBody(503), { status: 503, headers: { "content-type": "application/json" } }));
    const result = await mature(userId);
    expect(result.lessonsWritten).toBe(0);
    const skips = await auditRows(userId, "socratic_lessons_skipped");
    expect(skips).toHaveLength(1);
    expect(skips[0]!.payload).toMatchObject({ reason: "llm_error", httpStatus: 503, provider: "openrouter" });
    expect(String(skips[0]!.payload.model)).toContain("gemini-4-neon");
    expect(String(skips[0]!.payload.detail)).toContain("HTTP 503");
    expectNoSecrets(skips[0]!.payload);
    // No second record of the same failure.
    expect(await auditRows(userId, "llm_side_call_failed")).toHaveLength(0);

    const { auditEventError } = await import("../src/lib/ops-runs");
    const facts = auditEventError("socratic_lessons_skipped", skips[0]!.createdAt, skips[0]!.payload)!;
    expect(facts).toMatchObject({ context: "outcome-postmortem", errorKind: "llm_error", httpStatus: 503 });
    expect(facts.message).toContain("Upstream overloaded");
  });

  it("Model Set: a thrown request keeps the cause code and the member it went to", async () => {
    const userId = await seedDecision({ llmModel: "__rotate__", llmRotationModels: ["mistral-medium-latest"] });
    stubLlm(() => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`socket reset api_key=${API_KEY_VALUE}`), { code: "ECONNRESET" }) })));
    await mature(userId);
    const skips = await auditRows(userId, "socratic_lessons_skipped");
    expect(skips).toHaveLength(1);
    expect(skips[0]!.payload).toMatchObject({ reason: "llm_error", provider: "openrouter" });
    expect(skips[0]!.payload.httpStatus).toBeUndefined();
    expect(String(skips[0]!.payload.detail)).toContain("ECONNRESET");
    expect(String(skips[0]!.payload.model)).toContain("mistral");
    expectNoSecrets(skips[0]!.payload);
  });

  it("whole-pool rotation, two proposers: a decision that makes no request reports ITS model's failure, never the pass's last one (review G-C-2)", async () => {
    // A Model Set with no members chosen: each decision is served by its own proposer only.
    const { insertSkippedCounterfactualCandidate, setPolicy, upsertSocraticDecisionCase, upsertUserApiKey } = await import("../src/lib/db");
    const userId = `lesson-two-${randomUUID()}`;
    upsertUserApiKey(userId, "openrouter", "sk-test", "test");
    setPolicy({ ...DEFAULT_POLICY, llmModel: "__rotate__" }, userId);
    // Oldest first (the queue is created_at, rowid): Opus, then Neon, then Opus again.
    const ids: string[] = [];
    for (const [index, model] of ["claude-opus-latest", "gemini-4-neon", "claude-opus-latest"].entries()) {
      const runId = `run-${randomUUID()}`;
      const proposalId = `prop-${index}-${randomUUID()}`;
      upsertSocraticDecisionCase({
        userId,
        runId,
        proposalId,
        symbol: "MSFT",
        side: "buy",
        status: "blocked",
        authority: "decide",
        thesis: "Value",
        rationale: "Cheap on FCF.",
        action: "BUY MSFT $500",
        model,
        createdAt: `2026-06-10T14:0${index}:00.000Z`
      });
      insertSkippedCounterfactualCandidate({ userId, runId, symbol: "MSFT", snapshotAt: "2026-06-10T14:30:00.000Z", refPrice: 50, horizonDays: 5, targetDate: "2026-06-17" });
      ids.push(proposalId);
    }
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() !== "POST") return new Response("{}", { status: 404 });
      const model = String((JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "");
      requested.push(model);
      const status = model.includes("opus") ? 402 : 503;
      return new Response(leakyBody(status), { status, headers: { "content-type": "application/json" } });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect((await mature(userId)).lessonsWritten).toBe(0);
    } finally {
      warn.mockRestore();
    }
    // Opus and Neon are each asked once; the second Opus decision makes no request.
    expect(requested.map((model) => (model.includes("opus") ? "opus" : "neon"))).toEqual(["opus", "neon"]);

    const skips = await auditRows(userId, "socratic_lessons_skipped");
    const byDecision = new Map(skips.map((row) => [(row.payload.decisionIds as string[])[0], row.payload]));
    expect(byDecision.size).toBe(3);
    expect(byDecision.get(ids[0])).toMatchObject({ reason: "llm_error", httpStatus: 402 });
    expect(String(byDecision.get(ids[0])!.model)).toContain("opus");
    expect(byDecision.get(ids[1])).toMatchObject({ reason: "llm_error", httpStatus: 503 });
    expect(String(byDecision.get(ids[1])!.model)).toContain("neon");
    // The exhausted one: Opus's own 402, not Neon's 503 (the pass's last failure).
    expect(byDecision.get(ids[2])).toMatchObject({ reason: "llm_error", httpStatus: 402 });
    expect(String(byDecision.get(ids[2])!.model)).toContain("opus");
    expect(String(byDecision.get(ids[2])!.detail)).toContain("HTTP 402");
    for (const payload of byDecision.values()) expectNoSecrets(payload);
  });

  it("Single Model: an HTTP error keeps its old reason (it ends the batch) and now says what failed", async () => {
    const userId = await seedDecision({ llmModel: "openai/gpt-4.1-mini" });
    stubLlm(() => new Response(leakyBody(401), { status: 401, headers: { "content-type": "application/json" } }));
    await mature(userId);
    const skips = await auditRows(userId, "socratic_lessons_skipped");
    expect(skips).toHaveLength(1);
    expect(skips[0]!.payload).toMatchObject({ reason: "no_llm_key", httpStatus: 401 });
    expect(String(skips[0]!.payload.detail)).toContain("HTTP 401");
    expectNoSecrets(skips[0]!.payload);
  });
});
