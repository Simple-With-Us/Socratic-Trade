/**
 * ST-4692: a LATE reply (one that arrived after the run had already failed over) is still paid
 * for, and its ledger row now carries the run and the seat, so abandoned spend joins to the run
 * like the fast-path rows do.  It carries no latency or status on purpose: the reply was not used,
 * and its true duration is on the `llm_call_latency` audit.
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

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-late-usage-join-${randomUUID()}.db`)}`;
});

function lateResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "gen-late-1",
      model: "google/gemini-4-hydrogen",
      choices: [{ message: { content: "{\"verdict\":\"approve\",\"reason\":\"late\"}" } }],
      usage: { prompt_tokens: 120, completion_tokens: 30 }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

async function rowsFor(userId: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return getDb()
    .prepare("SELECT context, run_id, seat, latency_ms, status, prompt_tokens, completion_tokens FROM llm_usage WHERE user_id = ? ORDER BY rowid ASC")
    .all(userId) as Array<Record<string, unknown>>;
}

async function audits(userId: string, kind: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return (getDb().prepare("SELECT payload FROM audit_events WHERE kind = ? AND user_id = ? ORDER BY rowid ASC").all(kind, userId) as Array<{ payload: string }>).map(
    (row) => JSON.parse(row.payload) as Record<string, unknown>
  );
}

describe("recordLlmCallOutcome: the late row joins to its run and seat", () => {
  it("writes run_id and seat on a late Red reply, and no latency or status", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const userId = `late-red-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;

    await recordLlmCallOutcome(
      { durationMs: 91_000, late: true, ok: true, status: 200, response: lateResponse() },
      {
        runId,
        seat: "red",
        userId,
        step: "red",
        provider: "openrouter",
        model: "google/gemini-4-hydrogen",
        softTimeoutMs: 60_000,
        keySource: "user",
        usageContext: "red-team-late"
      }
    );

    const rows = await rowsFor(userId);
    expect(rows).toEqual([
      { context: "red-team-late", run_id: runId, seat: "red", latency_ms: null, status: null, prompt_tokens: 120, completion_tokens: 30 }
    ]);
    // The duration lives on the latency audit, which carries the run id as well.
    const latency = await audits(userId, "llm_call_latency");
    expect(latency).toHaveLength(1);
    expect(latency[0]).toMatchObject({ runId, step: "red", durationMs: 91_000, late: true, ok: true });
    expect(await audits(userId, "llm_late_response")).toHaveLength(1);
  });

  it("a caller that names no seat or run still meters the late reply (columns stay empty)", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const userId = `late-plain-${randomUUID()}`;

    await recordLlmCallOutcome(
      { durationMs: 70_000, late: true, ok: true, status: 200, response: lateResponse() },
      { userId, step: "bull", provider: "openrouter", model: "google/gemini-4-hydrogen", softTimeoutMs: 60_000, keySource: "user", usageContext: "strategy-late" }
    );

    expect(await rowsFor(userId)).toEqual([
      { context: "strategy-late", run_id: null, seat: null, latency_ms: null, status: null, prompt_tokens: 120, completion_tokens: 30 }
    ]);
  });

  it("a fast reply writes only the latency audit: the run's own ledger row is the caller's", async () => {
    const { recordLlmCallOutcome } = await import("../src/lib/llm-late-usage");
    const userId = `late-fast-${randomUUID()}`;

    await recordLlmCallOutcome(
      { durationMs: 900, late: false, ok: true, status: 200, response: lateResponse() },
      { runId: "run-fast", seat: "green", userId, step: "bull", provider: "openrouter", model: "google/gemini-4-hydrogen", softTimeoutMs: 60_000, keySource: "user", usageContext: "strategy-late" }
    );

    expect(await rowsFor(userId)).toEqual([]);
    expect(await audits(userId, "llm_call_latency")).toHaveLength(1);
    expect(await audits(userId, "llm_late_response")).toEqual([]);
  });
});
