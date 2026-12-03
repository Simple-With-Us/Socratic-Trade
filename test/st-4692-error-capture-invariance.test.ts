/**
 * ST-4692 addendum, Part W (group G-A): only what is RECORDED changes.
 *
 * Today's production shape (two Single Model seats, each with a named fallback, no rotation) runs
 * the real loop with only the network mocked.  A run where nothing fails must write exactly the same
 * audit kinds, the same number of times, as before the error-capture change, and none of the new
 * kinds or fields (W1 to W4, W9, W12) may appear on it.  The kind list below was captured from this
 * test on the unchanged code (lane HEAD 054634cb) before any Part W edit.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { openRouterSlugFor } from "../src/lib/llm-model-catalog";
import type { TradingPolicy } from "../src/lib/types";
import { parseJsonWith } from "./helpers/checked-json";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

vi.mock("../src/lib/vector-db", () => ({
  managedVectorLedgerAuthority: vi.fn(),
  getCurrentVectorProviderAuthority: vi.fn(),
  findRelevantExperiences: async () => [],
  upsertExperiences: async () => {},
  retrieveContext: async () => [],
  retrieveContextDetailed: async () => [],
  defaultMinScore: () => 0.3,
  defaultRelevanceFloor: () => 0.3,
  defaultDedupeSimilarity: () => 0.6,
  formatChunkWithProvenance: (chunk: { text: string }) => chunk.text,
  storeContext: async () => {},
  storeContexts: async () => {}
}));

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-error-capture-invariance-${randomUUID()}.db`)}`;
});

async function clearCooldowns(): Promise<void> {
  const { clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
  const { resetLlmProviderCooldownsForTests } = await import("../src/lib/llm-provider-cooldown");
  const { resetRotationFailureStreaksForTests } = await import("../src/lib/model-rotation-failure-streak");
  clearOpenRouterModelCooldowns();
  resetLlmProviderCooldownsForTests();
  resetRotationFailureStreaksForTests();
}

beforeEach(async () => {
  await clearCooldowns();
}, 120_000);

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await clearCooldowns();
});

const GREEN = "claude-haiku-latest";
const RED = "gpt-6-luna";
const RED_FALLBACK = "mistral-small-latest";
const GREEN_OTHER_FALLBACK = "gemini-4-hydrogen";
const wire = (model: string): string => openRouterSlugFor(model);

const PROPOSALS_JSON = JSON.stringify({
  proposals: [
    {
      symbol: "AAPL",
      side: "buy",
      type: "market",
      dollarAmount: 500,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "Production-shape proposal.",
      tradeThesisTag: "Breakout",
      confidenceScore: 55
    }
  ]
});

function nasdaqRow(): Response {
  return new Response(
    JSON.stringify({ data: { asof: "2026-06-15", table: { rows: [{ symbol: "AAPL", lastsale: "$200", pctchange: "1%", volume: "1000000", marketCap: "3000000000000", sector: "Technology", industry: "Consumer Electronics" }] } } }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function chat(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function stubNetwork(): { green: string[]; red: string[] } {
  const seen = { green: [] as string[], red: [] as string[] };
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
      let model = "";
      let feature = "";
      try {
        const parsed = JSON.parse(init?.body ? String(init.body) : "{}") as { model?: unknown; trace?: { feature?: unknown } };
        model = typeof parsed.model === "string" ? parsed.model : "";
        feature = typeof parsed.trace?.feature === "string" ? parsed.trace.feature : "";
      } catch {
        model = "";
      }
      if (model && feature === "red-team") {
        seen.red.push(model);
        return chat(JSON.stringify({ verdict: "approve", reason: "Size is fine." }));
      }
      if (model && feature === "green-team") {
        seen.green.push(model);
        return chat(PROPOSALS_JSON);
      }
      return model ? chat("{}") : new Response("not found", { status: 404 });
    }
    if (href.includes("nasdaq.com")) return nasdaqRow();
    return new Response("not found", { status: 404 });
  });
  return seen;
}

async function setup(policy: Partial<TradingPolicy>): Promise<void> {
  vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
  const { setPolicy, upsertConnectedAccount, setActiveConnectedAccount, upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey("local", "openrouter", "test-openrouter-key", "fixture");
  const accountId = randomUUID();
  upsertConnectedAccount({ id: accountId, userId: "local", broker: "test", environment: "paper", accountNumber: "TEST", label: "Production Shape", isActive: true });
  setActiveConnectedAccount(accountId);
  setPolicy({
    ...DEFAULT_POLICY,
    systemState: "active",
    includedIndices: [],
    additionalSymbols: ["AAPL"],
    strategyAuthority: "decide",
    llmModel: GREEN,
    redTeamLlmModel: RED,
    ...policy
  });
}

async function maxAuditRowid(): Promise<number> {
  const { getDb } = await import("../src/lib/db");
  const row = getDb().prepare("SELECT COALESCE(MAX(rowid), 0) AS id FROM audit_events").get() as { id: number };
  return row.id;
}

async function auditsAfter(rowid: number): Promise<Array<{ kind: string; payload: Record<string, unknown> }>> {
  const { getDb } = await import("../src/lib/db");
  // Stored rows and their JSON are checked, not cast: a row or payload of another shape fails
  // here with what was wrong.
  const rows = AuditRows.parse(getDb().prepare("SELECT kind, payload FROM audit_events WHERE rowid > ? ORDER BY rowid").all(rowid));
  return rows.map((row) => ({ kind: row.kind, payload: parseJsonWith(AuditPayload, row.payload, `a ${row.kind} audit payload`) }));
}

const AuditRows = z.array(z.object({ kind: z.string(), payload: z.string() }));
const AuditPayload = z.record(z.string(), z.unknown());

/** Kinds other groups add in the same change (G-B transport, G-C side jobs).  Excluded by name so
 *  this proof is about the Green and Red loops only. */
const OTHER_GROUP_KINDS = new Set(["rag_hyde_skipped", "openrouter_slug_cooldown_set", "llm_side_call_failed"]);

/** The new kinds of this group: none may appear on a run where nothing fails. */
const GROUP_A_NEW_KINDS = ["strategy_bull_unparseable", "llm_fallback_skipped"];

/** The new fields of this group, per kind: none may appear on a run where nothing fails. */
const GROUP_A_NEW_FIELDS = ["providerDetail", "errorMessage", "bodySnippet", "textSnippet", "retryAfter", "triedModels", "billing", "errorName", "phase", "stackHead", "cause", "timedOut"];

/**
 * Captured three times on the unchanged code (lane HEAD 054634cb), identical each time.  The two
 * reflection kinds come from the run's fire-and-forget post-mortem and are compared only for
 * presence, not count, so a slow reflection cannot make this flaky.
 */
const BASELINE_KIND_COUNTS: Record<string, number> = {
  alternative_data_analysis: 1,
  candidates_considered: 1,
  connection_health_alert: 1,
  economic_calendar_ingest: 1,
  llm_call_latency: 2,
  llm_step: 2,
  notification: 2,
  "notification.delivery": 2,
  "polymarket.context": 1,
  rag_doc_type_coverage_empty: 1,
  rag_retrieval_status: 1,
  rationale_diversity: 1,
  signal_snapshot: 1,
  strategy_evidence_pack: 1,
  strategy_rag_prompt_consumption: 1,
  strategy_run: 1,
  strategy_source_coverage: 1,
  stress_receipt: 1,
  thesis_tag_assigned: 1
};
const ASYNC_REFLECTION_KINDS = new Set(["post_mortem_reflection", "reflection_lesson_vectors_written"]);

function kindCounts(rows: Array<{ kind: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    if (OTHER_GROUP_KINDS.has(row.kind)) continue;
    counts[row.kind] = (counts[row.kind] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

describe("production shape: a run where nothing fails records exactly what it did before Part W", () => {
  it("writes the same audit kinds the same number of times, and none of the new kinds or fields", async () => {
    const seen = stubNetwork();
    await setup({ llmFallbackModels: [GREEN_OTHER_FALLBACK], redTeamFallbackModels: [RED_FALLBACK] });
    const { runStrategyOnce } = await import("../src/lib/strategy");
    const before = await maxAuditRowid();

    const result = await runStrategyOnce();
    // Fire-and-forget writes (latency audits, late-capture promises) settle before the read.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const rows = await auditsAfter(before);

    expect(result.status).toBe("completed");
    expect(seen.green).toEqual([wire(GREEN)]);
    expect(seen.red.length).toBe(result.proposals.length);
    const counts = kindCounts(rows);
    const synchronous = Object.fromEntries(Object.entries(counts).filter(([kind]) => !ASYNC_REFLECTION_KINDS.has(kind)));
    expect(synchronous).toEqual(BASELINE_KIND_COUNTS);
    for (const kind of GROUP_A_NEW_KINDS) expect(counts[kind]).toBeUndefined();
    // The run's own records keep their old shape: the Green step completed without a reason, and
    // the strategy_run audit of a completed run carries no failure facts.
    const steps = rows.filter((row) => row.kind === "llm_step").map((row) => row.payload);
    expect(steps.map((step) => step.status)).toEqual(["started", "completed"]);
    expect(steps[1]).not.toHaveProperty("reason");
    const runAudit = rows.find((row) => row.kind === "strategy_run")?.payload ?? {};
    expect(runAudit.status).toBe("completed");
    for (const row of rows) {
      for (const field of GROUP_A_NEW_FIELDS) {
        if (row.kind === "llm_late_response" && field === "textSnippet") continue;
        expect(Object.keys(row.payload), `${row.kind}.${field}`).not.toContain(field);
      }
    }
  }, 120_000);
});
