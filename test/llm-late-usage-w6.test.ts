/**
 * ST-4692 W5 / W6 in src/lib/llm-late-usage.ts.
 *
 * - The latency audit carries the new outcome fields (errorName, timedOut, retryAfter,
 *   providerRequestId) only when the call reported them.
 * - A LATE NON-OK reply: `llm_late_response` gets the provider's own words (`providerDetail`,
 *   redacted) and the envelope's request id; its usage row is written with status "error", which is
 *   how the statistics count a failed attempt (D8) — the admin LLM stats count it as a failed call,
 *   not a successful one.  A late OK reply keeps its NULL status.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LateLlmCallContext } from "../src/lib/llm-late-usage";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const FAKE_KEY = "sk-or-v1-FAKEFAKEFAKEFAKE0000";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-late-usage-w6-${randomUUID()}.db`)}`;
});

async function rowsFor(userId: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return getDb()
    .prepare("SELECT context, run_id, seat, status, prompt_tokens, total_tokens, model FROM llm_usage WHERE user_id = ? ORDER BY rowid ASC")
    .all(userId) as Array<Record<string, unknown>>;
}

async function audits(userId: string, kind: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return (getDb().prepare("SELECT payload FROM audit_events WHERE kind = ? AND user_id = ? ORDER BY rowid ASC").all(kind, userId) as Array<{ payload: string }>).map(
    (row) => JSON.parse(row.payload) as Record<string, unknown>
  );
}

function ctx(userId: string, runId: string): LateLlmCallContext {
  return {
    runId,
    seat: "green",
    userId,
    step: "bull",
    provider: "openrouter",
    model: "google/gemini-flash-latest",
    softTimeoutMs: 150_000,
    keySource: "user",
    usageContext: "strategy-late"
  };
}

function lateErrorResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "gen-1732912345-TestOnlyId",
      error: { code: 400, message: `Request contains an invalid argument (key ${FAKE_KEY})`, metadata: { provider_name: "Google AI Studio" } }
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

describe("recordLlmCallOutcome: a late NON-OK reply (W6)", () => {
  it("keeps the provider's words on llm_late_response, redacted, with the envelope request id", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const userId = `late-w6-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    await recordLlmCallOutcome({ durationMs: 183_466, late: true, ok: false, status: 400, response: lateErrorResponse() }, ctx(userId, runId));

    const late = await audits(userId, "llm_late_response");
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ runId, ok: false, status: 400, metered: true, providerRequestId: "gen-1732912345-TestOnlyId" });
    const detail = String(late[0]!.providerDetail);
    expect(detail).toContain("[provider detail: HTTP 400; model google/gemini-flash-latest; code 400; upstream Google AI Studio;");
    expect(detail).toContain("Request contains an invalid argument");
    expect(JSON.stringify(late[0])).not.toContain("FAKEFAKEFAKE");
  });

  it("writes the late row with status 'error', which the admin LLM stats count as a failed attempt", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const { aggregateLlmStats } = await import("../src/lib/llm-stats");
    const userId = `late-w6-stats-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    await recordLlmCallOutcome({ durationMs: 183_466, late: true, ok: false, status: 400, response: lateErrorResponse() }, ctx(userId, runId));

    expect(await rowsFor(userId)).toEqual([
      { context: "strategy-late", run_id: runId, seat: "green", status: "error", prompt_tokens: null, total_tokens: null, model: "google/gemini-flash-latest" }
    ]);
    const stats = aggregateLlmStats({ userId, role: "green" });
    const calls = stats.reduce((sum, row) => sum + row.calls, 0);
    const failed = stats.reduce((sum, row) => sum + row.failedCalls, 0);
    const errors = stats.reduce((sum, row) => sum + row.errorCalls, 0);
    expect({ calls, failed, errors }).toEqual({ calls: 0, failed: 1, errors: 1 });
  });

  it("a late OK reply keeps a NULL status (unchanged)", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const userId = `late-w6-ok-${randomUUID()}`;
    const ok = new Response(JSON.stringify({ id: "gen-ok", choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
    await recordLlmCallOutcome({ durationMs: 160_000, late: true, ok: true, status: 200, response: ok }, ctx(userId, "run-ok"));
    const rows = await rowsFor(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBeNull();
    expect((await audits(userId, "llm_late_response"))[0]!.providerDetail).toBeUndefined();
  });

  it("an HTML (non-JSON) late error gets a de-tagged detail and, as before, no ledger row", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const userId = `late-w6-html-${randomUUID()}`;
    const html = new Response("<html><head><title>502 Bad Gateway</title></head><body>cloudflare</body></html>", { status: 502 });
    await recordLlmCallOutcome({ durationMs: 200_000, late: true, ok: false, status: 502, response: html }, ctx(userId, "run-html"));
    expect(await rowsFor(userId)).toEqual([]);
    const late = await audits(userId, "llm_late_response");
    expect(late[0]).toMatchObject({ metered: false, providerDetail: '[provider detail: HTTP 502; model google/gemini-flash-latest; body "502 Bad Gateway cloudflare"]' });
  });

  it("caps a long provider detail at 500 characters, still redacted (second pass, verifier GB-3)", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const { PROVIDER_ERROR_DETAIL_MAX } = await import("../src/lib/llm-errors");
    const userId = `late-w6-long-${randomUUID()}`;
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 10}`).join(" ");
    const body = JSON.stringify({
      error: { code: words(40), status: words(40), message: `key ${FAKE_KEY} ${words(400)}`, metadata: { provider_name: words(40), reasons: [words(80)], raw: words(200) } }
    });
    await recordLlmCallOutcome({ durationMs: 190_000, late: true, ok: false, status: 400, response: new Response(body, { status: 400 }) }, ctx(userId, "run-long"));
    const detail = String((await audits(userId, "llm_late_response"))[0]!.providerDetail);
    expect(detail.length).toBeLessThanOrEqual(PROVIDER_ERROR_DETAIL_MAX);
    expect(detail).toMatch(/^\[provider detail: HTTP 400; .*\.\.\.\]$/);
    expect(detail).not.toContain("FAKEFAKEFAKE");
  });
});

describe("recordLlmCallOutcome: the latency audit's W5 fields", () => {
  it("carries errorName, timedOut, retryAfter and providerRequestId when the outcome has them", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const userId = `late-w5-${randomUUID()}`;
    await recordLlmCallOutcome(
      { durationMs: 300_000, late: true, ok: false, error: "TimeoutError: The operation was aborted due to timeout", errorName: "TimeoutError", timedOut: "hard" },
      ctx(userId, "run-hard")
    );
    await recordLlmCallOutcome(
      { durationMs: 1_200, late: false, ok: false, status: 429, retryAfter: "17", providerRequestId: "req_TestOnly123" },
      ctx(userId, "run-429")
    );
    const latency = await audits(userId, "llm_call_latency");
    expect(latency[0]).toMatchObject({ errorName: "TimeoutError", timedOut: "hard", error: "TimeoutError: The operation was aborted due to timeout" });
    expect(latency[1]).toMatchObject({ status: 429, retryAfter: "17", providerRequestId: "req_TestOnly123" });
    // The hard-cut late call had no reply: an audit, no ledger row.
    expect((await audits(userId, "llm_late_response"))[0]).toMatchObject({ errorName: "TimeoutError", timedOut: "hard", metered: false });
  });

  it("an ordinary successful row has none of the new fields", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const userId = `late-w5-plain-${randomUUID()}`;
    await recordLlmCallOutcome({ durationMs: 900, late: false, ok: true, status: 200 }, ctx(userId, "run-plain"));
    const latency = await audits(userId, "llm_call_latency");
    expect(Object.keys(latency[0]!).sort()).toEqual(["durationMs", "late", "model", "ok", "provider", "runId", "softTimeoutMs", "status", "step"]);
  });
});
