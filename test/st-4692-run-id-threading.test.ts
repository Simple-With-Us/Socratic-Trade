/**
 * ST-4692 (GB-2 and the G-C handoff): the strategy run passes its run id to two recording-only
 * side paths, so their audits join the run's timeline (ops-runs matches `$.runId`):
 *  - generateHydePassages (rag_hyde_failed / rag_hyde_skipped);
 *  - recordOpenRouterModelNotFound on a Green 403 (openrouter_slug_cooldown_set).
 * revalidatePendingProposals is owner-gated (CODEOWNERS), so passing it the run id moves to that
 * follow-up PR; this test still mocks it so the run makes no revalidation LLM call.
 * The run id never changes routing: the same Green failover serves the run either way.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { isRecord } from "../src/lib/is-record";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const hydeCalls: Array<{ queries: string[]; opts: { runId?: string; userId?: string } | undefined }> = [];
const revalidationCalls: Array<{ runId?: string; userId: string }> = [];

vi.mock("../src/lib/rag/multi-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/rag/multi-query")>();
  return {
    ...actual,
    multiQueryEnabled: () => true,
    hydeEnabled: () => true,
    deriveQueryVariants: () => ["AAPL guidance and risk factors"],
    generateHydePassages: vi.fn(async (queries: string[], opts?: { runId?: string; userId?: string }) => {
      hydeCalls.push({ queries, opts });
      return [];
    })
  };
});

vi.mock("../src/lib/proposal-revalidation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/proposal-revalidation")>();
  return {
    ...actual,
    revalidatePendingProposals: vi.fn(async (input: { runId?: string; userId: string }) => {
      revalidationCalls.push({ runId: input.runId, userId: input.userId });
      return { checked: 0, reaffirmed: 0, withdrawn: 0, skipped: true };
    })
  };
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-run-id-threading-${randomUUID()}.db`)}`;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const PROPOSALS_JSON = JSON.stringify({
  proposals: [
    {
      symbol: "AAPL",
      side: "buy",
      type: "market",
      dollarAmount: 500,
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "Green served after an OpenRouter access-denied failover.",
      tradeThesisTag: "Breakout",
      confidenceScore: 55
    }
  ]
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function nasdaqRow(): Response {
  return json({
    data: {
      asof: "2026-06-15",
      table: {
        rows: [
          {
            symbol: "AAPL",
            lastsale: "$200",
            pctchange: "1%",
            volume: "1000000",
            marketCap: "3000000000000",
            sector: "Technology",
            industry: "Consumer Electronics"
          }
        ]
      }
    }
  });
}

function requestedModel(init?: RequestInit): string {
  try {
    // The request body is JSON: checked at run time, never cast.
    const parsed: unknown = JSON.parse(init?.body ? String(init.body) : "{}");
    return isRecord(parsed) && typeof parsed.model === "string" ? parsed.model : "";
  } catch {
    return "";
  }
}

describe("ST-4692: the strategy run's id reaches HyDE and the Green slug cooldown audit", () => {
  it("passes the run id to both, and the Green failover still serves the run", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
    const greenModels: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("openrouter.ai") || href.includes("api.openai.com")) {
        const bodyStr = init?.body ? String(init.body) : "";
        if (bodyStr.includes("red_team_verdict")) {
          return json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ verdict: "approve", reason: "ok" }) } }] });
        }
        const model = requestedModel(init);
        greenModels.push(model);
        // The primary Green slug is access-denied (403); the fallback serves.
        if (greenModels.length === 1) {
          return json({ error: { message: "Your OpenRouter key doesn't have access to this model or region." } }, 403);
        }
        return json({ choices: [{ finish_reason: "stop", message: { content: PROPOSALS_JSON } }] });
      }
      if (href.includes("nasdaq.com")) return nasdaqRow();
      return new Response("not found", { status: 404 });
    });

    const { setPolicy, upsertConnectedAccount, setActiveConnectedAccount, upsertUserApiKey, listAuditByKind } = await import("../src/lib/db");
    upsertUserApiKey("local", "openrouter", "test-openrouter-key", "fixture");
    const accountId = randomUUID();
    upsertConnectedAccount({
      id: accountId,
      userId: "local",
      broker: "test",
      environment: "paper",
      accountNumber: "TEST",
      label: "Run id threading",
      isActive: true
    });
    setActiveConnectedAccount(accountId);
    setPolicy({
      ...DEFAULT_POLICY,
      systemState: "active",
      llmModel: "mistralai/mistral-medium-3.5",
      llmFallbackModels: ["openai/gpt-4.1-mini"],
      redTeamLlmModel: "google/gemini-flash-latest",
      includedIndices: [],
      additionalSymbols: ["AAPL"],
      strategyAuthority: "decide"
    });

    const { runStrategyOnce } = await import("../src/lib/strategy");
    const result = await runStrategyOnce();

    expect(result.runId).toBeTruthy();
    // Routing is unchanged: the 403'd primary handed off and the fallback served.
    expect(greenModels.length).toBeGreaterThanOrEqual(2);
    expect(result.status).toBe("completed");

    // HyDE: every call carries this run's id.
    expect(hydeCalls.length).toBeGreaterThan(0);
    for (const call of hydeCalls) expect(call.opts?.runId).toBe(result.runId);

    // Revalidation still runs once for the user (its run id joins in the owner-gated follow-up).
    expect(revalidationCalls).toHaveLength(1);
    expect(revalidationCalls[0]?.userId).toBe("local");

    // The Green slug cooldown audit joins the run's timeline.
    const slugRows = listAuditByKind("openrouter_slug_cooldown_set", 100, "local");
    expect(slugRows.length).toBeGreaterThan(0);
    for (const row of slugRows) expect((row.payload as { runId?: string }).runId).toBe(result.runId);
  }, 60_000);
});
