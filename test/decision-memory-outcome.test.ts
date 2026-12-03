/**
 * Decision memory for RAG (ST-4692).
 *
 * What these tests pin, and why each one exists:
 *  1. OUTCOME SURVIVES THE STORE LIMIT.  The vector store keeps the first 2,400 characters of a
 *     document and dedups on the cut text.  The old layout put `outcome:` near the end, so a long
 *     rationale dropped the outcome and the re-index after maturity was skipped as "unchanged".
 *  2. The mirror of the store's limit in socratic-memory.ts cannot drift from vector-db.ts.
 *  3. Model identity, the Red verdict (including a HALF veto) and the outcome ride in METADATA;
 *     model identity never enters the embedded text.
 *  4. READ-TIME HYDRATION: a vector written before this change gets the verdict, final action,
 *     outcome and model classes from SQLite, with one batched lookup and no lookahead.
 *  5. Analog cards say what happened, and COUNTEREXAMPLE means "differs from the majority".
 *  6. The reindex script's dry run counts exactly what the store would re-embed.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelDecisionLedgerRow } from "../src/lib/model-decision-ledger";
import type { SocraticDecisionCase } from "../src/lib/types";
import type { ContextDocument } from "../src/lib/vector-db";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

type StoredDocument = ContextDocument;
type StoreResult = Record<string, unknown> & { attempted: number; indexed: number };

const mocks = vi.hoisted(() => ({
  storeContexts: vi.fn(async (documents: StoredDocument[], ...rest: unknown[]) => {
    void rest; // (userId, options): only the documents matter to the default stub.
    return { attempted: documents.length, indexed: documents.length } as StoreResult;
  }),
  retrieveContextDetailed: vi.fn(async () => [] as unknown[])
}));

vi.mock("../src/lib/vector-db", () => ({
  managedVectorLedgerAuthority: () => "ledger:test",
  getCurrentVectorProviderAuthority: async () => "provider:test",
  storeContexts: mocks.storeContexts,
  retrieveContextDetailed: mocks.retrieveContextDetailed,
  defaultMinScore: () => 0.3,
  formatChunkWithProvenance: (chunk: { text: string; doc_type?: string }, symbol?: string) =>
    `[${(chunk.doc_type ?? "context").toUpperCase()}${symbol ? ` · ${symbol}` : ""}]\n${chunk.text}`
}));

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-decision-memory-${randomUUID()}.db`)}`;
});

afterEach(() => {
  // Spies first (the prepare spy of the batching tests), then the module mocks get their
  // default behaviour back so one test's store stub never leaks into the next.
  vi.restoreAllMocks();
  mocks.storeContexts.mockReset();
  mocks.storeContexts.mockImplementation(async (documents) => ({ attempted: documents.length, indexed: documents.length }));
  mocks.retrieveContextDetailed.mockReset();
  mocks.retrieveContextDetailed.mockResolvedValue([]);
  vi.unstubAllEnvs();
});

const LONG_RATIONALE = `Cloud capex demand is intact. ${"The order book, the guide and the channel checks all point the same way. ".repeat(60)}`;
const LONG_CRITIC = `Inventory buildup in the latest filing weakens the rebound thesis. ${"Days of inventory rose again and the guide leans on a second-half recovery. ".repeat(30)}`;

function decisionCase(overrides: Partial<SocraticDecisionCase> = {}): SocraticDecisionCase {
  return {
    id: "case-1",
    userId: "u1",
    runId: "run-1",
    proposalId: "proposal-1",
    createdAt: "2026-07-03T15:00:00.000Z",
    updatedAt: "2026-07-03T15:00:00.000Z",
    symbol: "AMD",
    side: "buy",
    status: "filled",
    authority: "decide",
    thesis: "Flash crash selling is overdone.",
    rationale: LONG_RATIONALE,
    action: "BUY AMD $5000",
    thesisTag: "Mean-Reversion",
    regime: "High-Vol",
    model: "google/gemini-4-neon",
    redTeamVerdict: {
      verdict: "approve-at-half",
      rejected: false,
      available: true,
      reason: LONG_CRITIC,
      model: "claude-sonnet-latest"
    },
    policyDecision: { approved: true, reasons: [] },
    evidence: Array.from({ length: 5 }, (_, i) => ({
      kind: "candidate" as const,
      title: `Evidence ${i}`,
      summary: "A long supporting observation about the setup. ".repeat(6)
    })),
    ragAttributions: Array.from({ length: 5 }, (_, i) => ({
      symbol: "AMD",
      source: "10-q",
      score: 0.8,
      text: "retrieved passage",
      contribution: `Retrieved passage ${i} ${"about inventory and demand. ".repeat(8)}`
    })),
    dissent: [],
    lessons: ["Check inventory before buying chip selloffs.", "Size down when breadth is thin."],
    coachNotes: ["Prefer a basket during broad semiconductor crashes."],
    ...overrides
  };
}

const MATURED_OUTCOME: NonNullable<SocraticDecisionCase["outcome"]> = {
  status: "won",
  returnPct: 4.2,
  pnlUsd: 210.5,
  alphaPct: 1.1,
  note: "Realized from the FIFO closed lot opened by this decision's fill.",
  measuredAt: "2026-07-10T20:05:00.000Z",
  outcomes: [
    { horizon: "15m", resolution: "unresolvable", reason: "no_intraday_source" },
    { horizon: "1h", resolution: "ok", returnPct: 0.5 },
    { horizon: "1d", resolution: "ok", returnPct: 1.2, spyExcessPct: 0.4 },
    { horizon: "1w", resolution: "ok", returnPct: 4.2, spyExcessPct: 1.1 }
  ]
};

describe("decision-case document: the outcome survives the store limit", () => {
  it("keeps the outcome and the Red verdict ahead of every long field, inside the limit", async () => {
    const { buildSocraticMemoryDocument, socraticMemoryStoreLimit, storedSocraticMemoryText } = await import(
      "../src/lib/socratic-memory"
    );
    const document = buildSocraticMemoryDocument(decisionCase({ outcome: MATURED_OUTCOME }));
    const stored = storedSocraticMemoryText(document);

    // The whole stored text fits: nothing is cut, so nothing can be silently lost.
    expect(stored.length).toBeLessThanOrEqual(socraticMemoryStoreLimit());
    expect(stored).not.toContain("[truncated for vector memory]");
    expect(stored.startsWith("[Published: 2026-07-03] Socratic institutional memory case")).toBe(true);

    const lines = document.text.split("\n");
    const lineIndex = (label: string) => lines.findIndex((line) => line.startsWith(`${label}:`));
    expect(lineIndex("red_verdict")).toBeGreaterThan(lineIndex("entry_market_regime"));
    expect(lineIndex("outcome")).toBeGreaterThan(lineIndex("red_verdict"));
    expect(lineIndex("broker_argument")).toBeGreaterThan(lineIndex("outcome"));
    expect(lineIndex("critic_counter_argument")).toBeGreaterThan(lineIndex("broker_argument"));

    expect(document.text).toContain("red_verdict: approve-at-half");
    expect(document.text).toContain(
      "outcome: won; basis=fill; return_pct=4.2; alpha_pct=1.1; pnl_usd=210.5; horizons: 15m unresolvable(no_intraday_source), 1h +0.5%, 1d +1.2% (vs bench +0.4%), 1w +4.2% (vs bench +1.1%); note=Realized from the FIFO closed lot"
    );
    // The long fields are capped, not dropped.
    expect(document.text).toContain("broker_argument: Flash crash selling is overdone. -- Cloud capex demand is intact.");
    expect(document.text).toContain("critic_counter_argument: Inventory buildup in the latest filing");
  });

  it("changes the stored text when the outcome arrives, so the content-hash dedup re-embeds", async () => {
    const { buildSocraticMemoryDocument, storedSocraticMemoryText } = await import("../src/lib/socratic-memory");
    const { hashContent } = await import("../src/lib/rag/chunk");
    const pending = storedSocraticMemoryText(buildSocraticMemoryDocument(decisionCase()));
    const open = storedSocraticMemoryText(
      buildSocraticMemoryDocument(decisionCase({ outcome: { status: "open", outcomes: [MATURED_OUTCOME.outcomes[1]!] } }))
    );
    const matured = storedSocraticMemoryText(buildSocraticMemoryDocument(decisionCase({ outcome: MATURED_OUTCOME })));
    const revised = storedSocraticMemoryText(
      buildSocraticMemoryDocument(decisionCase({ outcome: { ...MATURED_OUTCOME, status: "lost", returnPct: -2.5 } }))
    );

    expect(pending).toContain("outcome: pending");
    const hashes = [pending, open, matured, revised].map(hashContent);
    expect(new Set(hashes).size).toBe(4);
    // A maturation pass that only moves measuredAt must NOT re-embed an unchanged outcome.
    const laterStamp = storedSocraticMemoryText(
      buildSocraticMemoryDocument(decisionCase({ outcome: { ...MATURED_OUTCOME, measuredAt: "2026-07-11T20:05:00.000Z" } }))
    );
    expect(hashContent(laterStamp)).toBe(hashContent(matured));
  });

  it("gives up tail fields before anything else when the store limit is small, never the outcome", async () => {
    const { buildSocraticMemoryDocument, storedSocraticMemoryText, socraticMemoryStoreLimit } = await import(
      "../src/lib/socratic-memory"
    );
    vi.stubEnv("VECTOR_CONTEXT_MAX_CHARS", "900");
    expect(socraticMemoryStoreLimit()).toBe(900);
    const document = buildSocraticMemoryDocument(decisionCase({ outcome: MATURED_OUTCOME }));
    const stored = storedSocraticMemoryText(document);
    expect(stored.length).toBeLessThanOrEqual(900);
    expect(stored).not.toContain("[truncated for vector memory]");
    expect(document.text).toContain("red_verdict: approve-at-half");
    expect(document.text).toContain("1w +4.2% (vs bench +1.1%)");
    // The most valuable free text is still there, shortened; the lowest-value tail went first.
    expect(document.text).toContain("broker_argument: Flash crash selling is overdone.");
    expect(document.text).not.toContain("coach_notes:");

    // At the floor of the store's own clamp the document is down to its head: identity, the Red
    // verdict and the outcome.  Every free-text field went before any of those.
    vi.stubEnv("VECTOR_CONTEXT_MAX_CHARS", "10");
    expect(socraticMemoryStoreLimit()).toBe(256);
    const tiny = buildSocraticMemoryDocument(decisionCase({ outcome: MATURED_OUTCOME }));
    expect(tiny.text).toContain("outcome: won; basis=fill; return_pct=4.2");
    expect(tiny.text).not.toContain("broker_argument:");
    expect(tiny.text.split("\n").at(-1)!.startsWith("outcome:")).toBe(true);
  });

  it("uses spare room for the rationale when the other fields are short", async () => {
    const { buildSocraticMemoryDocument, socraticMemoryTextBudget } = await import("../src/lib/socratic-memory");
    const document = buildSocraticMemoryDocument(
      decisionCase({ redTeamVerdict: undefined, evidence: [], ragAttributions: [], lessons: [], coachNotes: [] })
    );
    const broker = document.text.split("\n").find((line) => line.startsWith("broker_argument:")) ?? "";
    expect(broker.length).toBeGreaterThan(900);
    expect(document.text.length).toBeLessThanOrEqual(socraticMemoryTextBudget());
    expect(document.text).toContain("red_verdict: not-reviewed");
  });

  it("keeps the newest coach note when the notes line is capped", async () => {
    const { buildSocraticMemoryDocument } = await import("../src/lib/socratic-memory");
    const notes = [...Array.from({ length: 12 }, (_, i) => `Older note ${i} ${"padding ".repeat(12)}`), "NEWEST NOTE: trim faster."];
    const document = buildSocraticMemoryDocument(decisionCase({ rationale: "Short.", coachNotes: notes }));
    expect(document.text).toContain("coach_notes: NEWEST NOTE: trim faster.");
  });
});

describe("store-limit mirror", () => {
  it("matches the constants and the prefix step in vector-db.ts", async () => {
    // socratic-memory.ts mirrors three facts of vector-db.ts that are not exported there.  This
    // pins them against the SOURCE so a change in the store cannot silently re-open the bug.
    const source = readFileSync(join(process.cwd(), "src/lib/vector-db.ts"), "utf8");
    expect(source).toContain("const DEFAULT_CONTEXT_MAX_CHARS = 2400;");
    expect(source).toContain('numericEnv("VECTOR_CONTEXT_MAX_CHARS", DEFAULT_CONTEXT_MAX_CHARS, 256)');
    expect(source).toContain("const prefix = `[Published: ${dateStr}]`;");
    expect(source).toContain("text = `${prefix} ${text}`;");
    expect(source).toContain("return `${trimmed.slice(0, maxChars).trimEnd()}\\n[truncated for vector memory]`;");

    const { socraticMemoryStoreLimit, socraticMemoryTextBudget } = await import("../src/lib/socratic-memory");
    expect(socraticMemoryStoreLimit()).toBe(2400);
    // 24 characters of "[Published: YYYY-MM-DD] " plus a small safety margin.
    expect(socraticMemoryTextBudget()).toBe(2400 - 24 - 8);
    // Same clamp as numericEnv: an empty value reads as 0 and lands on the 256 floor.
    vi.stubEnv("VECTOR_CONTEXT_MAX_CHARS", "");
    expect(socraticMemoryStoreLimit()).toBe(256);
    vi.stubEnv("VECTOR_CONTEXT_MAX_CHARS", "not-a-number");
    expect(socraticMemoryStoreLimit()).toBe(2400);
  });
});

describe("decision-case metadata", () => {
  it("carries model identity, the Red verdict and the outcome in metadata, and no model id in the text", async () => {
    const { buildSocraticMemoryDocument } = await import("../src/lib/socratic-memory");
    const { modelClassIdFor } = await import("../src/lib/model-classes");
    const document = buildSocraticMemoryDocument(decisionCase({ outcome: MATURED_OUTCOME }));

    expect(document.metadata).toMatchObject({
      green_model: "gemini-4-neon",
      green_model_class: "google-pro",
      red_model: "claude-sonnet-latest",
      red_model_class: modelClassIdFor("claude-sonnet-latest"),
      red_verdict: "approve-at-half",
      executed: true,
      outcome_status: "won",
      outcome_basis: "fill",
      return_pct: 4.2,
      alpha_pct: 1.1,
      outcome_measured_at: "2026-07-10T20:05:00.000Z"
    });
    // Identity in the embedded text would pull analogs toward "same model", not "same situation".
    expect(document.text.toLowerCase()).not.toMatch(/gemini|neon|claude|sonnet|google-pro/);
  });

  it("reports an untraded decision honestly: counterfactual basis, not executed, veto verdict", async () => {
    const { buildSocraticMemoryDocument } = await import("../src/lib/socratic-memory");
    const document = buildSocraticMemoryDocument(
      decisionCase({
        id: "red-veto:run-1:AMD:abc",
        status: "rejected",
        rationale: "Short rationale.",
        // A legacy verdict that predates the three-way enum.
        redTeamVerdict: { rejected: true, available: true, reason: "Too extended." },
        outcome: { status: "lost", returnPct: -3.2, outcomes: [{ horizon: "1w", resolution: "ok", returnPct: -3.2 }] }
      })
    );
    expect(document.metadata).toMatchObject({
      red_verdict: "reject",
      executed: false,
      outcome_status: "lost",
      outcome_basis: "counterfactual",
      return_pct: -3.2
    });
    expect(document.metadata.red_model).toBeUndefined();
    expect(document.text).toContain("red_verdict: reject");
    expect(document.text).toContain("outcome: lost; basis=counterfactual; return_pct=-3.2; horizons: 1w -3.2%");

    const unavailable = buildSocraticMemoryDocument(
      decisionCase({ redTeamVerdict: { rejected: false, available: false, reason: "Reviewer timed out." } })
    );
    expect(unavailable.metadata.red_verdict).toBe("unavailable");
    // The rotation sentinel is a setting, never a model that decided anything.
    const rotating = buildSocraticMemoryDocument(decisionCase({ model: "__rotate__" }));
    expect(rotating.metadata.green_model).toBeUndefined();
    expect(rotating.metadata.green_model_class).toBeUndefined();
  });

  it("re-embeds after the outcome write in the live path (end to end through the index function)", async () => {
    const { upsertSocraticDecisionCase, writeSocraticDecisionOutcome } = await import("../src/lib/db");
    const { indexSocraticDecisionMemory, storedSocraticMemoryText, socraticMemoryStoreLimit } = await import(
      "../src/lib/socratic-memory"
    );
    const userId = `u-live-${randomUUID().slice(0, 8)}`;
    const id = `case-${randomUUID().slice(0, 8)}`;
    const seeded = decisionCase({ id, userId, proposalId: id });
    upsertSocraticDecisionCase(seeded);
    await indexSocraticDecisionMemory(seeded);
    await writeSocraticDecisionOutcome(id, MATURED_OUTCOME, userId);

    const texts = mocks.storeContexts.mock.calls
      .filter((call) => (call[2] as { dedupKeyPrefix?: string } | undefined)?.dedupKeyPrefix === "socratic-decision")
      .map((call) => (call[0] as StoredDocument[])[0]!);
    expect(texts.length).toBeGreaterThanOrEqual(2);
    const before = storedSocraticMemoryText(texts[0]!);
    const after = storedSocraticMemoryText(texts.at(-1)!);
    expect(before).toContain("outcome: pending");
    expect(after).toContain("outcome: won; basis=fill; return_pct=4.2");
    expect(after).not.toBe(before);
    expect(after.length).toBeLessThanOrEqual(socraticMemoryStoreLimit());
    expect(texts.at(-1)!.metadata).toMatchObject({ outcome_status: "won", return_pct: 4.2, red_verdict: "approve-at-half" });
  });
});

// ── Read-time hydration ─────────────────────────────────────────────────────────────────────────

function ledgerRow(overrides: Partial<ModelDecisionLedgerRow> & Pick<ModelDecisionLedgerRow, "id" | "userId">): ModelDecisionLedgerRow {
  return {
    connectedAccountId: null,
    accountEnvironment: "paper",
    runId: "run-old",
    decidedAt: "2026-10-01T15:00:00.000Z",
    symbol: "AMD",
    side: "buy",
    instrument: "equity",
    orderType: "market",
    thesisTag: "Mean-Reversion",
    proposedThesisTag: null,
    regime: "High-Vol",
    confidence: 70,
    notional: 1000,
    promptVersion: null,
    greenModel: "gemini-4-neon",
    greenModelCanonical: "gemini-4-neon",
    greenClass: "google-pro",
    greenEffort: null,
    greenSelection: null,
    redModel: "claude-sonnet-latest",
    redModelCanonical: "claude-sonnet-latest",
    redClass: "anthropic-sonnet",
    redEffort: null,
    redSelection: null,
    redVerdict: "approve",
    redTrigger: null,
    humanOverride: false,
    proposalStatus: "filled",
    executed: true,
    outcomeBasis: null,
    outcomeStatus: null,
    returnPct: null,
    alphaPct: null,
    pnlUsd: null,
    ret15m: null,
    ret1h: null,
    ret1d: null,
    ret1w: null,
    excess1d: null,
    excess1w: null,
    cfReturn5d: null,
    cfStatus: null,
    outcomeMeasuredAt: null,
    attribution: "recorded",
    firstRecordedAt: "2026-10-01T15:00:05.000Z",
    // Far future: the ledger row is "synced after" any decision row a test writes now.
    updatedAt: "2099-01-01T00:00:00.000Z",
    ...overrides
  };
}

async function seedLedger(row: ModelDecisionLedgerRow): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  const { modelDecisionLedgerRowToDb } = await import("../src/lib/model-decision-ledger");
  const dbRow = modelDecisionLedgerRowToDb(row) as Record<string, string | number | null>;
  const columns = Object.keys(dbRow);
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO model_decision_ledger (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
    )
    .run(...columns.map((column) => dbRow[column]));
}

async function seedDecision(decision: SocraticDecisionCase): Promise<void> {
  const { upsertSocraticDecisionCase } = await import("../src/lib/db");
  upsertSocraticDecisionCase(decision);
}

interface TestChunk {
  id: string;
  score: number;
  source: string;
  doc_type: string;
  text: string;
  metadata: Record<string, unknown>;
}

/** A decision-case vector as it was written BEFORE ST-4692: old text order, no new metadata. */
function historicalDecisionChunk(input: {
  id: string;
  symbol: string;
  decisionId: string;
  proposalId?: string;
  finalAction?: string;
  score?: number;
  extraMetadata?: Record<string, unknown>;
}): TestChunk {
  return {
    id: input.id,
    score: input.score ?? 0.8,
    source: "socratic-memory",
    doc_type: "socratic-decision",
    text: [
      "[Published: 2026-10-01] Socratic institutional memory case",
      `ticker: ${input.symbol}`,
      "timestamp: 2026-10-01T15:00:00.000Z",
      `final_action: ${input.finalAction ?? "PROPOSED"}`,
      "side: buy",
      "authority: decide",
      "thesis_tag: Mean-Reversion",
      "entry_market_regime: High-Vol",
      "broker_argument: Mean-Reversion -- Selling looks overdone into support.",
      "critic_counter_argument: No explicit critic objection was recorded.",
      "policy_outcome: approved",
      "autonomy_override: none",
      "rag_contribution: No retrieved memory/context was attached to this case.",
      "evidence: No structured evidence was attached.",
      "outcome: pending",
      "lessons: pending",
      "coach_notes: none"
    ].join("\n"),
    metadata: {
      symbol: input.symbol,
      source: "socratic-memory",
      doc_type: "socratic-decision",
      decision_id: input.decisionId,
      accession: input.decisionId,
      ...(input.proposalId ? { proposal_id: input.proposalId } : {}),
      run_id: "run-old",
      side: "buy",
      thesis_tag: "Mean-Reversion",
      entry_market_regime: "High-Vol",
      final_action: input.finalAction ?? "PROPOSED",
      ...(input.extraMetadata ?? {})
    }
  };
}

describe("read-time hydration (no re-embedding)", () => {
  it("gives a historical Red-veto vector its verdict, counterfactual outcome, critic and model classes", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const { modelClassInfo, modelClassIdFor } = await import("../src/lib/model-classes");
    const userId = `u-veto-${randomUUID().slice(0, 8)}`;
    const proposalId = `p-veto-${randomUUID().slice(0, 8)}`;
    const decisionId = `red-veto:run-old:AMD:${randomUUID().slice(0, 6)}`;
    await seedLedger(
      ledgerRow({
        id: proposalId,
        userId,
        redVerdict: "reject",
        proposalStatus: "rejected_by_red_team",
        executed: false,
        outcomeBasis: "counterfactual",
        outcomeStatus: "lost",
        returnPct: -3.2,
        alphaPct: -1.1,
        ret1d: -1.2,
        ret1w: -3.2,
        excess1d: -0.4,
        excess1w: -1.1,
        cfReturn5d: -2.9,
        cfStatus: "matured",
        outcomeMeasuredAt: "2026-10-09T20:05:00.000Z"
      })
    );
    await seedDecision(
      decisionCase({
        id: decisionId,
        userId,
        proposalId,
        status: "rejected",
        rationale: "Selling looks overdone into support.",
        redTeamVerdict: {
          verdict: "reject",
          rejected: true,
          available: true,
          reason: "Inventory buildup in the latest filing weakens the rebound thesis.",
          model: "claude-sonnet-latest"
        }
      })
    );

    const chunk = historicalDecisionChunk({ id: "vec-veto", symbol: "AMD", decisionId, proposalId, finalAction: "REJECTED" });
    const [hydrated] = hydrateDecisionMemoryChunks([chunk], { userId, asOf: "2026-11-29T12:00:00.000Z" });
    expect(hydrated).not.toBe(chunk);
    // The vector itself is untouched: hydration lays keys over a copy.
    expect(chunk.metadata).not.toHaveProperty("red_verdict");
    expect(hydrated!.metadata).toMatchObject({
      red_verdict: "reject",
      executed: false,
      final_action: "REJECTED_BY_RED_TEAM",
      outcome_status: "lost",
      outcome_basis: "counterfactual",
      return_pct: -3.2,
      alpha_pct: -1.1,
      cf_return_5d: -2.9,
      green_model_class: "google-pro",
      memory_hydrated: "ledger+decision"
    });

    const reviewerLabel = modelClassInfo(modelClassIdFor("claude-sonnet-latest")).label;
    const card = formatAnalogCard(hydrated as never);
    expect(card.split("\n")).toEqual([
      "ANALOG AMD long | thesis Mean-Reversion | return_pct -3.2 | regime High-Vol",
      "action: VETOED BY RED (not traded)",
      "outcome: lost (counterfactual, not traded) | alpha_pct -1.1 | 1d -1.2% (vs bench -0.4%), 1w -3.2% (vs bench -1.1%) | 5d would-have return -2.9%",
      "critic: Inventory buildup in the latest filing weakens the rebound thesis.",
      `models: proposer Gemini Pro; reviewer ${reviewerLabel}`,
      "rationale: Mean-Reversion -- Selling looks overdone into support."
    ]);
    // Without hydration the same old vector says nothing about the veto or the outcome.
    const bare = formatAnalogCard(chunk as never);
    expect(bare).not.toContain("VETOED");
    expect(bare).not.toContain("outcome:");
  });

  it("shows a HALF veto on a closed lot and never replaces the lot's own realized return", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const userId = `u-half-${randomUUID().slice(0, 8)}`;
    const proposalId = `p-half-${randomUUID().slice(0, 8)}`;
    await seedLedger(
      ledgerRow({
        id: proposalId,
        userId,
        redVerdict: "approve-at-half",
        outcomeBasis: "fill",
        outcomeStatus: "won",
        // The DECISION-level headline; one entry can close as several lots with their own returns.
        returnPct: 9.9,
        outcomeMeasuredAt: "2026-10-09T20:05:00.000Z"
      })
    );
    const chunk: TestChunk = {
      id: "vec-lot",
      score: 0.8,
      source: "experience-memory",
      doc_type: "socratic-decision",
      text: [
        "[Published: 2026-10-08] Experience memory: closed lot with realized outcome",
        "ticker: NVDA",
        "side: long",
        "entry_rationale: Momentum breakout.",
        "realized_outcome: return_pct=4.1; holding_days=3; risk_exit=false; mae=-1.5; mfe=6.2"
      ].join("\n"),
      metadata: { symbol: "NVDA", memory_kind: "experience", proposal_id: proposalId, return_pct: 4.1, side: "long" }
    };
    const [hydrated] = hydrateDecisionMemoryChunks([chunk], { userId });
    expect(hydrated!.metadata).toMatchObject({ red_verdict: "approve-at-half", executed: true, return_pct: 4.1 });
    expect(hydrated!.metadata).not.toHaveProperty("outcome_status");
    const card = formatAnalogCard(hydrated as never);
    expect(card).toContain("ANALOG NVDA long | return_pct 4.1");
    expect(card).toContain("action: HALF SIZE (Red halved it)");
    expect(card).toContain("outcome: realized | mae -1.5 | mfe 6.2");
    expect(card).not.toContain("9.9");
  });

  it("falls back to socratic_decisions when the ledger has no row", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const userId = `u-fallback-${randomUUID().slice(0, 8)}`;
    const id = `case-${randomUUID().slice(0, 8)}`;
    await seedDecision(
      decisionCase({
        id,
        userId,
        proposalId: id,
        status: "filled",
        model: "gpt-5.5",
        rationale: "Short rationale.",
        redTeamVerdict: { verdict: "approve", rejected: false, available: true, reason: "Sizing is fine.", model: "claude-sonnet-latest" },
        outcome: MATURED_OUTCOME
      })
    );
    const [hydrated] = hydrateDecisionMemoryChunks([historicalDecisionChunk({ id: "vec-1", symbol: "AMD", decisionId: id })], {
      userId
    });
    expect(hydrated!.metadata).toMatchObject({
      memory_hydrated: "decision",
      red_verdict: "approve",
      executed: true,
      final_action: "FILLED",
      outcome_status: "won",
      outcome_basis: "fill",
      return_pct: 4.2,
      green_model_class: "openai-sol"
    });
    const card = formatAnalogCard(hydrated as never);
    expect(card).toContain("action: EXECUTED");
    // The card drops the unresolvable 15m row the document keeps for coverage honesty.
    expect(card).toContain("outcome: won (realized) | alpha_pct 1.1 | 1h +0.5%, 1d +1.2% (vs bench +0.4%), 1w +4.2% (vs bench +1.1%)");
    expect(card).toContain("critic: Sizing is fine.");
    expect(card).toContain("models: proposer GPT Sol; reviewer");
  });

  it("lets a decision row that changed after the last ledger sync speak for the lifecycle", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const userId = `u-fresh-${randomUUID().slice(0, 8)}`;
    const id = `case-${randomUUID().slice(0, 8)}`;
    // The ledger was last synced long ago, while the proposal was still awaiting approval.
    await seedLedger(ledgerRow({ id, userId, proposalStatus: "proposed", executed: false, updatedAt: "2026-01-01T00:00:00.000Z" }));
    await seedDecision(decisionCase({ id, userId, proposalId: id, status: "expired", rationale: "Short." }));
    const [hydrated] = hydrateDecisionMemoryChunks([historicalDecisionChunk({ id: "vec-1", symbol: "AMD", decisionId: id })], {
      userId
    });
    expect(hydrated!.metadata).toMatchObject({ final_action: "EXPIRED", executed: false, memory_hydrated: "ledger+decision" });
  });

  it("never hydrates an outcome measured after the retrieval's as-of stamp", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const userId = `u-asof-${randomUUID().slice(0, 8)}`;
    const id = `case-${randomUUID().slice(0, 8)}`;
    await seedLedger(
      ledgerRow({
        id,
        userId,
        outcomeBasis: "fill",
        outcomeStatus: "won",
        returnPct: 6,
        ret1w: 6,
        outcomeMeasuredAt: "2026-10-09T20:05:00.000Z"
      })
    );
    const chunk = historicalDecisionChunk({ id: "vec-1", symbol: "AMD", decisionId: id });
    const [replay] = hydrateDecisionMemoryChunks([chunk], { userId, asOf: "2026-10-03T12:00:00.000Z" });
    // The verdict was known at decision time; the return was not.
    expect(replay!.metadata).toMatchObject({ red_verdict: "approve" });
    expect(replay!.metadata).not.toHaveProperty("return_pct");
    expect(replay!.metadata).not.toHaveProperty("outcome_status");
    expect(replay!.metadata).not.toHaveProperty("outcome_horizons");
    const [live] = hydrateDecisionMemoryChunks([chunk], { userId, asOf: "2026-10-10T12:00:00.000Z" });
    expect(live!.metadata).toMatchObject({ return_pct: 6, outcome_status: "won", outcome_horizons: "1w +6%" });
  });

  it("treats an undated outcome as live-only, and shows a counterfactual only once it has matured", async () => {
    const { decisionMemoryOverlay } = await import("../src/lib/decision-memory-hydration");
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");
    const undated = ledgerRow({
      id: "p1",
      userId: "u1",
      redVerdict: "reject",
      proposalStatus: "rejected_by_red_team",
      executed: false,
      outcomeBasis: "counterfactual",
      outcomeStatus: "won",
      returnPct: 2,
      cfReturn5d: 1.5,
      cfStatus: "matured",
      outcomeMeasuredAt: null
    });
    // A live run stamps its as-of minutes before it retrieves.
    const live = decisionMemoryOverlay({ kind: "decision", ledger: undated, asOf: "2026-11-29T11:50:00.000Z", nowMs });
    expect(live).toMatchObject({ return_pct: 2, outcome_status: "won", cf_return_5d: 1.5, cf_status: "matured" });
    // A replay of last month cannot prove the outcome was known then, so it gets none of it.
    const replay = decisionMemoryOverlay({ kind: "decision", ledger: undated, asOf: "2026-10-20T12:00:00.000Z", nowMs });
    expect(replay).toMatchObject({ red_verdict: "reject", final_action: "REJECTED_BY_RED_TEAM", executed: false });
    expect(replay).not.toHaveProperty("return_pct");
    expect(replay).not.toHaveProperty("cf_return_5d");

    const pending = decisionMemoryOverlay({
      kind: "decision",
      ledger: { ...undated, outcomeStatus: null, returnPct: null, outcomeBasis: null, cfReturn5d: null, cfStatus: "pending" },
      nowMs
    });
    expect(pending).not.toHaveProperty("cf_return_5d");
    expect(pending).not.toHaveProperty("outcome_status");
    // Nothing known at all means nothing laid over the chunk.
    expect(decisionMemoryOverlay({ kind: "decision", nowMs })).toEqual({});
  });

  it("uses ONE batched statement per source table for a whole retrieval, never one per card", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { getDb } = await import("../src/lib/db");
    const userId = `u-batch-${randomUUID().slice(0, 8)}`;
    const ids = Array.from({ length: 9 }, () => `case-${randomUUID().slice(0, 8)}`);
    for (const id of ids) {
      await seedLedger(ledgerRow({ id, userId, outcomeBasis: "fill", outcomeStatus: "won", returnPct: 1 }));
      await seedDecision(decisionCase({ id, userId, proposalId: id, rationale: "Short." }));
    }
    const chunks = ids.map((id, index) => historicalDecisionChunk({ id: `vec-${index}`, symbol: "AMD", decisionId: id, proposalId: id }));
    const prepare = vi.spyOn(getDb(), "prepare");
    const hydrated = hydrateDecisionMemoryChunks(chunks, { userId });
    const statements = prepare.mock.calls.map((call) => String(call[0]));
    expect(statements.filter((sql) => sql.includes("model_decision_ledger"))).toHaveLength(1);
    expect(statements.filter((sql) => sql.includes("socratic_decisions"))).toHaveLength(1);
    expect(statements).toHaveLength(2);
    expect(hydrated).toHaveLength(9);
    expect(hydrated.every((chunk) => chunk.metadata.memory_hydrated === "ledger+decision")).toBe(true);
    // Order is preserved: hydration runs after every re-rank.
    expect(hydrated.map((chunk) => chunk.id)).toEqual(chunks.map((chunk) => chunk.id));
  });

  it("is tenant-scoped, leaves lessons and coach notes alone, and labels an owner-staged trade", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const { getDb } = await import("../src/lib/db");
    const userId = `u-scope-${randomUUID().slice(0, 8)}`;
    const id = `case-${randomUUID().slice(0, 8)}`;
    await seedLedger(
      ledgerRow({
        id,
        userId,
        runId: "mobile:buy:123",
        attribution: "manual",
        greenModel: null,
        greenModelCanonical: null,
        greenClass: null,
        redVerdict: "not-reviewed",
        redModel: null,
        redModelCanonical: null,
        redClass: null
      })
    );
    const chunk = historicalDecisionChunk({ id: "vec-1", symbol: "AMD", decisionId: id });

    // Another user's retrieval sees nothing of this row: the very same object comes back.
    const otherUser = hydrateDecisionMemoryChunks([chunk], { userId: "someone-else" });
    expect(otherUser[0]).toBe(chunk);

    const lesson: TestChunk = { ...chunk, id: "vec-lesson", doc_type: "lesson" };
    const coach: TestChunk = { ...chunk, id: "vec-coach", doc_type: "coach-note" };
    const noIds: TestChunk = {
      id: "vec-plain",
      score: 0.5,
      source: "socratic-memory",
      doc_type: "socratic-decision",
      text: "Plain analog.",
      metadata: { symbol: "MSFT" }
    };
    const prepare = vi.spyOn(getDb(), "prepare");
    const untouched = hydrateDecisionMemoryChunks([lesson, coach, noIds], { userId });
    expect(untouched[0]).toBe(lesson);
    expect(untouched[1]).toBe(coach);
    expect(untouched[2]).toBe(noIds);
    // Nothing to look up means no query at all.
    expect(prepare).not.toHaveBeenCalled();

    const [manual] = hydrateDecisionMemoryChunks([chunk], { userId });
    expect(manual!.metadata).toMatchObject({ green_attribution: "manual", red_verdict: "not-reviewed" });
    expect(manual!.metadata).not.toHaveProperty("green_model");
    expect(formatAnalogCard(manual as never)).toContain("models: proposer owner (manual trade)");
  });

  it("names an app rule as the proposer of a rule-written idea, never a model and never an unknown one", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const { isAppRuleWrittenIdea } = await import("../src/lib/decision-memory-facts");
    const userId = `u-system-${randomUUID().slice(0, 8)}`;
    const exitId = `case-${randomUUID().slice(0, 8)}`;
    const reviewedId = `case-${randomUUID().slice(0, 8)}`;
    const noProposer = { greenModel: null, greenModelCanonical: null, greenClass: null };
    const noReviewer = { redVerdict: "not-reviewed" as const, redModel: null, redModelCanonical: null, redClass: null };
    // A protective exit the risk rules wrote and filled.
    await seedLedger(
      ledgerRow({ id: exitId, userId, side: "sell", thesisTag: "Risk-Exit", regime: "Active Risk Check", attribution: "system", ...noProposer, ...noReviewer, outcomeBasis: "fill", outcomeStatus: "lost", returnPct: -6.1 })
    );
    // A rule-written exit the Red Team reviewed: the reviewer is still a model.
    await seedLedger(ledgerRow({ id: reviewedId, userId, side: "sell", thesisTag: "Sell-to-Fund", regime: "Funding", attribution: "system", ...noProposer }));

    const [exit, reviewed] = hydrateDecisionMemoryChunks(
      [
        historicalDecisionChunk({ id: "vec-exit", symbol: "AMD", decisionId: exitId, finalAction: "FILLED" }),
        historicalDecisionChunk({ id: "vec-reviewed", symbol: "MSFT", decisionId: reviewedId, finalAction: "FILLED" })
      ],
      { userId }
    );
    expect(exit!.metadata).toMatchObject({ green_attribution: "system", red_verdict: "not-reviewed", memory_hydrated: "ledger" });
    expect(exit!.metadata).not.toHaveProperty("green_model");
    expect(exit!.metadata).not.toHaveProperty("green_model_class");
    const exitCard = formatAnalogCard(exit as never);
    expect(exitCard.split("\n")).toContain("models: proposer app rule (no model)");
    expect(exitCard).not.toMatch(/unknown|unattributed/i);
    expect(formatAnalogCard(reviewed as never).split("\n")).toContain("models: proposer app rule (no model); reviewer Claude Sonnet");

    // A missing-model row is NOT an app rule: the card names no proposer rather than inventing one.
    const unknownId = `case-${randomUUID().slice(0, 8)}`;
    await seedLedger(ledgerRow({ id: unknownId, userId, attribution: "unknown", ...noProposer }));
    const [unknown] = hydrateDecisionMemoryChunks([historicalDecisionChunk({ id: "vec-unknown", symbol: "NVDA", decisionId: unknownId })], { userId });
    expect(unknown!.metadata).not.toHaveProperty("green_attribution");
    expect(formatAnalogCard(unknown as never).split("\n")).toContain("models: reviewer Claude Sonnet");

    // Before its ledger row exists, a rule-written case is recognised by its own tag and regime,
    // with the rule the ledger uses.  A model's own Risk-Exit sell (real regime) is not.
    const bareRule = formatAnalogCard({
      id: "vec-bare",
      score: 0.7,
      doc_type: "socratic-decision",
      text: "Socratic institutional memory case\nticker: AMD\nfinal_action: FILLED\nside: sell\nbroker_argument: Proactive stop-loss exit.",
      metadata: { symbol: "AMD", side: "sell", thesis_tag: "Risk-Exit", entry_market_regime: "Active Risk Check" }
    } as never);
    expect(bareRule.split("\n")).toContain("models: proposer app rule (no model)");
    const modelExit = formatAnalogCard({
      id: "vec-model-exit",
      score: 0.7,
      doc_type: "socratic-decision",
      text: "Socratic institutional memory case\nticker: AMD\nfinal_action: FILLED\nside: sell\nbroker_argument: Thesis broke; exit.",
      metadata: { symbol: "AMD", side: "sell", thesis_tag: "Risk-Exit", entry_market_regime: "Risk-Off", green_model_class: "google-pro" }
    } as never);
    expect(modelExit.split("\n")).toContain("models: proposer Gemini Pro");
    expect(isAppRuleWrittenIdea({ thesisTag: "Risk-Exit", regime: "Active Risk Check" })).toBe(true);
    expect(isAppRuleWrittenIdea({ thesisTag: "Risk-Exit", regime: "Risk-Off" })).toBe(false);
    expect(isAppRuleWrittenIdea({ thesisTag: "Risk-Exit" })).toBe(false);
    expect(isAppRuleWrittenIdea({ thesisTag: "Sell-to-Fund", regime: null })).toBe(true);
    expect(isAppRuleWrittenIdea({ thesisTag: "Synthetic Stop", regime: "Risk Exit" })).toBe(true);
    expect(isAppRuleWrittenIdea({ thesisTag: "Momentum-Breakout", regime: "Active Risk Check" })).toBe(false);
    expect(isAppRuleWrittenIdea({ thesisTag: null, regime: "Active Risk Check" })).toBe(false);
  });
});

// ── Analog cards and COUNTEREXAMPLE ─────────────────────────────────────────────────────────────

describe("analog cards", () => {
  it("stays inside the card caps and gives up rationale, not the outcome, when a card runs long", async () => {
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const long = "A very long sentence that keeps going and going with detail. ".repeat(40);
    const card = formatAnalogCard({
      id: "c1",
      score: 0.8,
      doc_type: "socratic-decision",
      text: [
        "Socratic institutional memory case",
        "ticker: AMD",
        "final_action: FILLED",
        "side: buy",
        "thesis_tag: Mean-Reversion",
        "entry_market_regime: High-Vol",
        "red_verdict: approve-at-half",
        "outcome: won; basis=fill; return_pct=4.2; alpha_pct=1.1; horizons: 15m unresolvable(no_intraday_source), 1h +0.5%, 1d +1.2% (vs bench +0.4%), 1w +4.2% (vs bench +1.1%); note=Realized.",
        `broker_argument: ${long}`,
        `critic_counter_argument: ${long}`,
        `evidence: ${long}`
      ].join("\n"),
      metadata: {
        symbol: "AMD",
        side: "buy",
        sector: "Semiconductors and Semiconductor Equipment",
        // Oversized header fields push the card past its cap, which is what this test is about.
        thesis_tag: `Mean-Reversion ${"x".repeat(280)}`,
        entry_market_regime: `High-Vol ${"y".repeat(280)}`,
        return_pct: 4.2,
        green_model_class: "google-pro",
        red_model_class: "anthropic-sonnet"
      }
    } as never);
    expect(card.length).toBeLessThanOrEqual(1500);
    const lines = card.split("\n");
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines[1]).toBe("action: HALF SIZE (Red halved it)");
    expect(lines[2]).toBe(
      "outcome: won (realized) | alpha_pct 1.1 | 1h +0.5%, 1d +1.2% (vs bench +0.4%), 1w +4.2% (vs bench +1.1%)"
    );
    expect(lines[3]!.startsWith("critic: A very long sentence")).toBe(true);
    expect(lines[3]!.length).toBeLessThanOrEqual("critic: ".length + 221);
    expect(lines[4]).toBe("models: proposer Gemini Pro; reviewer Claude Sonnet");
    // The trim took characters from the LAST line (the rationale: up to 300 + 1 beside a critic
    // line, up to 400 + 1 without one), and from nothing above it.
    expect(lines.at(-1)!.startsWith("rationale: ")).toBe(true);
    expect(lines.at(-1)!.length).toBeLessThan("rationale: ".length + 300);
    expect(lines.at(-1)!.length).toBeGreaterThan(80);
  });

  it("reads a document written in the new layout with no hydration at all (round trip)", async () => {
    const { buildSocraticMemoryDocument, storedSocraticMemoryText } = await import("../src/lib/socratic-memory");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const { caseAffinityMultiplier } = await import("../src/lib/past-decision-cases");
    const document = buildSocraticMemoryDocument(
      decisionCase({
        status: "rejected",
        rationale: "Selling looks overdone into support.",
        redTeamVerdict: { verdict: "reject", rejected: true, available: true, reason: "Too extended.", model: "claude-sonnet-latest" },
        outcome: {
          status: "won",
          returnPct: 2.4,
          measuredAt: "2026-07-10T20:05:00.000Z",
          outcomes: [
            { horizon: "1d", resolution: "ok", returnPct: 0.6, spyExcessPct: 0.1 },
            { horizon: "1w", resolution: "ok", returnPct: 2.4, spyExcessPct: 1.9 }
          ]
        }
      })
    );
    // What the store hands back: the stored text plus the metadata it was indexed with.
    const chunk = { id: "v1", score: 0.8, doc_type: "socratic-decision", text: storedSocraticMemoryText(document), metadata: document.metadata };
    const card = formatAnalogCard(chunk as never);
    expect(card).toContain("ANALOG AMD long | thesis Mean-Reversion | return_pct 2.4 | regime High-Vol");
    expect(card).toContain("action: VETOED BY RED (not traded)");
    // The veto was wrong here: the idea would have made money, and the card says so plainly.
    expect(card).toContain("outcome: won (counterfactual, not traded) | 1d +0.6% (vs bench +0.1%), 1w +2.4% (vs bench +1.9%)");
    expect(card).toContain("critic: Too extended.");
    expect(card).toContain("models: proposer Gemini Pro; reviewer Claude Sonnet");
    // The affinity re-rank still reads thesis, regime and ticker from the reordered document.
    expect(
      caseAffinityMultiplier(
        { doc_type: "socratic-decision", text: chunk.text, metadata: {} },
        { symbols: ["AMD"], thesisTags: ["Mean-Reversion"], regime: "High-Vol" }
      )
    ).toBeGreaterThan(1.4);
  });
});

describe("COUNTEREXAMPLE means: outcome sign differs from the majority of the analogs shown", () => {
  const analog = (id: string, symbol: string, returnPct: number | undefined, score: number) => ({
    id,
    score,
    source: "socratic-memory",
    doc_type: "socratic-decision",
    text: `Socratic institutional memory case\nticker: ${symbol}`,
    metadata: { symbol, run_id: `old-${id}`, ...(returnPct === undefined ? {} : { return_pct: returnPct }) }
  });

  async function retrieve(k?: number) {
    const { retrieveDecisionExperiences } = await import("../src/lib/experience-memory");
    return retrieveDecisionExperiences({
      userId: "local",
      runId: "run-current",
      regime: "Risk-On",
      candidates: [{ symbol: "NVDA" }],
      ...(k ? { k } : {})
    });
  }

  it("labels nothing when every analog lost: there is no opposite sign to point at", async () => {
    vi.stubEnv("PAST_DECISION_CASE_AFFINITY", "off");
    vi.stubEnv("RAG_MEMORY_DECAY_WEIGHTING", "off");
    mocks.retrieveContextDetailed.mockResolvedValue([analog("a", "MSFT", -2, 0.9), analog("b", "AMD", -4, 0.8), analog("c", "TSM", -1, 0.7)]);
    const result = await retrieve();
    expect(result.analogChunks).toHaveLength(3);
    expect(result.analogsBlock).not.toContain("[COUNTEREXAMPLE");
    expect(result.injected.some((ref) => ref.counterexample)).toBe(false);
  });

  it("labels the lone WINNER when most analogs lost", async () => {
    vi.stubEnv("PAST_DECISION_CASE_AFFINITY", "off");
    vi.stubEnv("RAG_MEMORY_DECAY_WEIGHTING", "off");
    mocks.retrieveContextDetailed.mockResolvedValue([
      analog("a", "MSFT", -2, 0.9),
      analog("b", "AMD", -4, 0.8),
      analog("w", "TSM", 5, 0.7),
      analog("d", "INTC", -1, 0.6)
    ]);
    const result = await retrieve();
    expect(result.injected.filter((ref) => ref.counterexample).map((ref) => ref.id)).toEqual(["w"]);
    // "outcome sign", not "realized sign" (decision-memory-7): a vetoed idea's outcome is a counterfactual.
    expect(result.analogsBlock).toContain("[COUNTEREXAMPLE — opposite outcome sign]\nANALOG TSM");
    expect(result.analogsBlock).toContain("OPPOSITE outcome sign from most analogs shown");
  });

  it("reserves a WINNER from the over-ask set when the window is all losers", async () => {
    vi.stubEnv("PAST_DECISION_CASE_AFFINITY", "off");
    vi.stubEnv("RAG_MEMORY_DECAY_WEIGHTING", "off");
    const losers = Array.from({ length: 6 }, (_, i) => analog(`l${i}`, "MSFT", -1 - i, 0.9 - i * 0.01));
    mocks.retrieveContextDetailed.mockResolvedValue([...losers, analog("reserved-winner", "AMD", 6.5, 0.4)]);
    const result = await retrieve(5);
    expect(result.analogChunks.map((chunk) => chunk.id)).toEqual(["l0", "l1", "l2", "l3", "reserved-winner"]);
    expect(result.injected.find((ref) => ref.id === "reserved-winner")?.counterexample).toBe(true);
  });

  it("reserves nothing when no analog in the window has a measured outcome", async () => {
    vi.stubEnv("PAST_DECISION_CASE_AFFINITY", "off");
    vi.stubEnv("RAG_MEMORY_DECAY_WEIGHTING", "off");
    const ungraded = Array.from({ length: 6 }, (_, i) => analog(`u${i}`, "MSFT", undefined, 0.9 - i * 0.01));
    mocks.retrieveContextDetailed.mockResolvedValue([...ungraded, analog("late-loser", "AMD", -6, 0.4)]);
    const result = await retrieve(5);
    expect(result.analogChunks.map((chunk) => chunk.id)).toEqual(["u0", "u1", "u2", "u3", "u4"]);
    expect(result.analogsBlock).not.toContain("[COUNTEREXAMPLE");
  });

  it("labels a decision case from its HYDRATED outcome, and the block carries the card verbatim", async () => {
    vi.stubEnv("PAST_DECISION_CASE_AFFINITY", "off");
    vi.stubEnv("RAG_MEMORY_DECAY_WEIGHTING", "off");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const userId = `u-cx-${randomUUID().slice(0, 8)}`;
    const winners = [`w-${randomUUID().slice(0, 6)}`, `w-${randomUUID().slice(0, 6)}`];
    const loser = `l-${randomUUID().slice(0, 6)}`;
    for (const id of winners) {
      await seedLedger(
        ledgerRow({ id, userId, outcomeBasis: "fill", outcomeStatus: "won", returnPct: 3, outcomeMeasuredAt: "2026-10-09T20:05:00.000Z" })
      );
    }
    await seedLedger(
      ledgerRow({
        id: loser,
        userId,
        redVerdict: "reject",
        proposalStatus: "rejected_by_red_team",
        executed: false,
        outcomeBasis: "counterfactual",
        outcomeStatus: "lost",
        returnPct: -4.5,
        outcomeMeasuredAt: "2026-10-09T20:05:00.000Z"
      })
    );
    // Old vectors: no return_pct in metadata at all (a decision case never had one before).
    mocks.retrieveContextDetailed.mockResolvedValue([
      historicalDecisionChunk({ id: "vec-w0", symbol: "MSFT", decisionId: winners[0]!, score: 0.9 }),
      historicalDecisionChunk({ id: "vec-w1", symbol: "TSM", decisionId: winners[1]!, score: 0.8 }),
      historicalDecisionChunk({ id: "vec-l", symbol: "AMD", decisionId: loser, score: 0.7 })
    ]);
    const { retrieveDecisionExperiences } = await import("../src/lib/experience-memory");
    const result = await retrieveDecisionExperiences({
      userId,
      runId: "run-current",
      regime: "Risk-On",
      candidates: [{ symbol: "NVDA" }]
    });
    expect(result.injected.filter((ref) => ref.counterexample).map((ref) => ref.id)).toEqual(["vec-l"]);
    expect(result.analogsBlock).toContain("[COUNTEREXAMPLE — opposite outcome sign]\nANALOG AMD long");
    expect(result.analogsBlock).toContain("action: VETOED BY RED (not traded)");
    expect(result.analogsBlock).toContain("action: EXECUTED");
    // The strategy loop re-renders each returned chunk to prove the prompt consumed it; that
    // only holds if the returned chunks ARE the hydrated ones.
    for (const chunk of result.analogChunks) {
      expect(result.analogsBlock).toContain(formatAnalogCard(chunk));
    }
  });
});

// ── Review round 1: every word on a card is what the record proves ───────────────────────────────

/** A chunk exactly as the store hands back a document the indexer writes today. */
async function chunkFromDecision(id: string, overrides: Partial<SocraticDecisionCase>): Promise<TestChunk> {
  const { buildSocraticMemoryDocument, storedSocraticMemoryText } = await import("../src/lib/socratic-memory");
  const document = buildSocraticMemoryDocument(decisionCase({ rationale: "Short rationale.", ...overrides }));
  return {
    id,
    score: 0.8,
    source: "socratic-memory",
    doc_type: "socratic-decision",
    text: storedSocraticMemoryText(document),
    metadata: document.metadata as Record<string, unknown>
  };
}

/** A filled SELL as the outcome engine leaves it: "open" for good, horizons priced from the fill. */
const EXIT_OUTCOME: NonNullable<SocraticDecisionCase["outcome"]> = {
  status: "open",
  note: "Position still open; horizon returns measured from the entry fill.",
  measuredAt: "2026-10-10T20:05:00.000Z",
  outcomes: [
    { horizon: "15m", resolution: "ok", returnPct: -0.18, priceBasis: "fill->live_quote(+15m)" },
    { horizon: "1h", resolution: "ok", returnPct: -0.18, priceBasis: "fill->live_quote(+60m)" },
    { horizon: "1d", resolution: "ok", returnPct: 0.63, spyExcessPct: 0.32, priceBasis: "fill->daily_close(2026-10-02)" },
    { horizon: "1w", resolution: "ok", returnPct: 0.59, spyExcessPct: 1.14, priceBasis: "fill->daily_close(2026-10-09)" }
  ]
};

describe("exits, sign convention and what is not graded (decision-memory-1, D10)", () => {
  it("an executed exit reads 'exit filled, not graded', never 'position still open', in the card and the document", async () => {
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const chunk = await chunkFromDecision("vec-exit", {
      side: "sell",
      status: "filled",
      thesisTag: "Risk-Exit",
      regime: "Risk-Off",
      redTeamVerdict: undefined,
      outcome: EXIT_OUTCOME
    });
    // The engine's note is false for an exit: the sale closed the position.
    expect(chunk.text).not.toContain("Position still open");
    expect(chunk.text).toContain("note=Exit filled; not graded; horizons are the move after the exit (positive = the exit was right).");
    const lines = formatAnalogCard(chunk as never).split("\n");
    expect(lines[0]).toBe("ANALOG AMD sell | thesis Risk-Exit | regime Risk-Off");
    expect(lines[1]).toBe("action: EXECUTED");
    expect(lines[2]).toBe(
      "outcome: exit filled, not graded | after the exit: 15m -0.18%, 1h -0.18%, 1d +0.63% (vs bench +0.32%), 1w +0.59% (vs bench +1.14%)"
    );
    expect(lines.join("\n")).not.toMatch(/position still open/i);
  });

  it("names a cover as a cover, and an exit order still working as sent, not filled", async () => {
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const cover = formatAnalogCard((await chunkFromDecision("vec-cover", { side: "cover", status: "filled", redTeamVerdict: undefined, outcome: EXIT_OUTCOME })) as never);
    // A cover CLOSES a short: labelled "short" it read like an open short position.
    expect(cover.split("\n")[0]!.startsWith("ANALOG AMD cover")).toBe(true);
    expect(cover).toContain("outcome: exit filled, not graded");
    const placed = formatAnalogCard((await chunkFromDecision("vec-placed-exit", { side: "sell", status: "placed", redTeamVerdict: undefined, outcome: EXIT_OUTCOME })) as never);
    expect(placed).toContain("outcome: exit order sent, not graded");
    expect(placed).not.toMatch(/position still open/i);
  });

  it("hydrates an old exit vector to the same truthful line", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const userId = `u-exit-${randomUUID().slice(0, 8)}`;
    const id = `case-${randomUUID().slice(0, 8)}`;
    await seedLedger(
      ledgerRow({ id, userId, side: "sell", redVerdict: "not-reviewed", redModel: null, redModelCanonical: null, redClass: null, outcomeBasis: "fill", outcomeStatus: "open", ret1d: 0.63, excess1d: 0.32, outcomeMeasuredAt: "2026-10-10T20:05:00.000Z" })
    );
    const chunk = historicalDecisionChunk({ id: "vec-old-exit", symbol: "AMD", decisionId: id, finalAction: "FILLED", extraMetadata: { side: "sell" } });
    const [hydrated] = hydrateDecisionMemoryChunks([chunk], { userId });
    const card = formatAnalogCard(hydrated as never);
    expect(card).toContain("outcome: exit filled, not graded | after the exit: 1d +0.63% (vs bench +0.32%)");
    expect(card).not.toMatch(/position still open/i);
  });

  it("says 'not measurable' with no realized or counterfactual word, and 'not graded' for an idea never placed", async () => {
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const unresolvable = formatAnalogCard(
      (await chunkFromDecision("vec-unres", {
        status: "placed",
        redTeamVerdict: undefined,
        outcome: { status: "unresolvable", note: "No fill event ever joined this placed decision (no entry basis).", outcomes: [] }
      })) as never
    );
    expect(unresolvable).toContain("outcome: not measurable");
    expect(unresolvable).not.toContain("(realized)");
    const expired = formatAnalogCard((await chunkFromDecision("vec-expired", { status: "expired", redTeamVerdict: undefined })) as never);
    expect(expired.split("\n")).toEqual(expect.arrayContaining(["action: EXPIRED (not traded)", "outcome: not graded"]));
    // A proposal still waiting for approval is not finished: no outcome line at all.
    const pending = formatAnalogCard((await chunkFromDecision("vec-proposed", { status: "proposed", redTeamVerdict: undefined })) as never);
    expect(pending).not.toContain("outcome:");
  });

  it("states the side convention and what is not graded once, in the block header", async () => {
    vi.stubEnv("PAST_DECISION_CASE_AFFINITY", "off");
    vi.stubEnv("RAG_MEMORY_DECAY_WEIGHTING", "off");
    mocks.retrieveContextDetailed.mockResolvedValue([
      await chunkFromDecision("vec-exit-block", { side: "sell", status: "filled", redTeamVerdict: undefined, outcome: EXIT_OUTCOME, runId: "run-old-exit" })
    ]);
    const { retrieveDecisionExperiences } = await import("../src/lib/experience-memory");
    const result = await retrieveDecisionExperiences({ userId: "local", runId: "run-current", regime: "Risk-On", candidates: [{ symbol: "NVDA" }] });
    const block = result.analogsBlock ?? "";
    expect(block).toContain("Returns are side-adjusted: positive means the decided direction worked (for a sell or a short, the price fell).");
    expect(block).toContain("Filled exits, and ideas that expired, were withdrawn or were never placed, are not graded.");
    expect(block.match(/side-adjusted/g)).toHaveLength(1);
  });
});

describe("the action line says only what the stored flags prove (decision-memory-2)", () => {
  it("label matrix", async () => {
    const { decisionActionLabel } = await import("../src/lib/decision-memory-facts");
    // The proposer's override request let a rejected opening through; the owner did nothing.
    expect(decisionActionLabel({ executed: true, redVerdict: "reject", agentOverride: true })).toBe(
      "EXECUTED (Red rejected it; an override was applied)"
    );
    // Nothing recorded who overrode: the label does not name the owner.
    expect(decisionActionLabel({ executed: true, redVerdict: "reject" })).toBe("EXECUTED (Red rejected it; an override was applied)");
    expect(decisionActionLabel({ executed: true, redVerdict: "reject", ownerOverride: true })).toBe(
      "EXECUTED (owner approved it over a Red veto)"
    );
    // Half size could not be placed: the owner approved the FULL size.
    expect(decisionActionLabel({ executed: true, redVerdict: "approve-at-half", halfNotApplied: true })).toBe(
      "EXECUTED AT FULL SIZE (Red asked for half; owner approved full size)"
    );
    expect(decisionActionLabel({ executed: true, redVerdict: "approve-at-half", ownerOverride: true })).toBe(
      "EXECUTED AT FULL SIZE (Red asked for half; owner approved full size)"
    );
    expect(decisionActionLabel({ executed: true, redVerdict: "approve-at-half" })).toBe("HALF SIZE (Red halved it)");
    expect(decisionActionLabel({ finalAction: "placed", redVerdict: "approve-at-half", halfNotApplied: true })).toBe(
      "PLACED AT FULL SIZE (Red asked for half; owner approved full size)"
    );
    // An overridden rejection that ended in an error was not stopped by the veto.
    expect(decisionActionLabel({ finalAction: "error", redVerdict: "reject", agentOverride: true })).toBe("ERROR (not traded; Red had rejected it)");
    expect(decisionActionLabel({ finalAction: "rejected_by_broker", redVerdict: "reject", agentOverride: true })).toBe(
      "REJECTED BY BROKER (not traded; Red had rejected it)"
    );
    // A real veto stays a veto.
    expect(decisionActionLabel({ finalAction: "error", redVerdict: "reject" })).toBe("VETOED BY RED (not traded)");
    expect(decisionActionLabel({ finalAction: "rejected_by_red_team", redVerdict: "reject", agentOverride: true })).toBe("VETOED BY RED (not traded)");
    expect(decisionActionLabel({ finalAction: "expired", redVerdict: "approve-at-half", halfNotApplied: true })).toBe(
      "EXPIRED (not traded; Red had asked for half)"
    );
    // decision-memory-3: an executed idea nobody reviewed says so.
    expect(decisionActionLabel({ executed: true, redVerdict: "unavailable" })).toBe("EXECUTED (Red review unavailable)");
  });

  it("derives the flags from the stored verdict, the half-size marker and the owner's consent", async () => {
    const { redReviewFlags, HALF_SIZE_UNPLACEABLE_MARKER } = await import("../src/lib/decision-memory-facts");
    const half = { verdict: "approve-at-half" as const, rejected: false, available: true, reason: "Size down." };
    expect(redReviewFlags({ verdict: half })).toEqual({ agentOverride: false, ownerOverride: false, halfNotApplied: false });
    expect(redReviewFlags({ verdict: half, rationale: `Buy. ⚠ ${HALF_SIZE_UNPLACEABLE_MARKER} (sub-share limit order); routed to human approval.` }).halfNotApplied).toBe(true);
    expect(redReviewFlags({ verdict: { ...half, humanOverrideApplied: true } })).toMatchObject({ ownerOverride: true, halfNotApplied: true });
    // The marker means nothing on a later verdict that is not a half (a re-review replaced it).
    expect(redReviewFlags({ verdict: { ...half, verdict: "approve" }, rationale: HALF_SIZE_UNPLACEABLE_MARKER }).halfNotApplied).toBe(false);
    expect(redReviewFlags({ verdict: { verdict: "reject", rejected: true, available: true, reason: "No.", overridden: true } })).toMatchObject({
      agentOverride: true,
      ownerOverride: false
    });
  });

  it("writes the flags into decision-case metadata, and the card reads them with no hydration", async () => {
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const overridden = await chunkFromDecision("vec-override", {
      status: "filled",
      redTeamVerdict: { verdict: "reject", rejected: true, available: true, reason: "Too extended.", overridden: true, model: "claude-sonnet-latest" }
    });
    expect(overridden.metadata).toMatchObject({ red_agent_override: true });
    expect(overridden.metadata).not.toHaveProperty("red_owner_override");
    expect(formatAnalogCard(overridden as never)).toContain("action: EXECUTED (Red rejected it; an override was applied)");

    const fullSize = await chunkFromDecision("vec-full", {
      status: "filled",
      rationale: "Buy the dip.\n\nRed Team review — approved at half size: Size down.\n\n⚠ Half-size is not placeable (sub-share limit order); routed to human approval instead of proceeding at full size.",
      redTeamVerdict: { verdict: "approve-at-half", rejected: false, available: true, reason: "Size down.", model: "claude-sonnet-latest" }
    });
    expect(fullSize.metadata).toMatchObject({ red_half_not_applied: true });
    const card = formatAnalogCard(fullSize as never);
    expect(card).toContain("action: EXECUTED AT FULL SIZE (Red asked for half; owner approved full size)");
    expect(card).not.toContain("HALF SIZE (Red halved it)");
  });

  it("hydrates the flags from SQLite for an old vector (one batched statement still)", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const { getDb } = await import("../src/lib/db");
    const userId = `u-flags-${randomUUID().slice(0, 8)}`;
    const errored = `case-${randomUUID().slice(0, 8)}`;
    const halfFull = `case-${randomUUID().slice(0, 8)}`;
    const ownerOver = `case-${randomUUID().slice(0, 8)}`;
    await seedDecision(
      decisionCase({
        id: errored,
        userId,
        proposalId: errored,
        status: "error",
        rationale: "Short.",
        redTeamVerdict: { verdict: "reject", rejected: true, available: true, reason: "Too extended.", overridden: true }
      })
    );
    await seedDecision(
      decisionCase({
        id: halfFull,
        userId,
        proposalId: halfFull,
        status: "filled",
        rationale: "Buy.\n\n⚠ Half-size is not placeable (bracket); routed to human approval instead of proceeding at full size.",
        redTeamVerdict: { verdict: "approve-at-half", rejected: false, available: true, reason: "Size down." }
      })
    );
    // Ledger-only: the owner's applied override is the ledger's human_override.
    await seedLedger(ledgerRow({ id: ownerOver, userId, redVerdict: "reject", humanOverride: true }));
    const chunks = [
      historicalDecisionChunk({ id: "vec-err", symbol: "AMD", decisionId: errored }),
      historicalDecisionChunk({ id: "vec-half", symbol: "MSFT", decisionId: halfFull }),
      historicalDecisionChunk({ id: "vec-owner", symbol: "TSM", decisionId: ownerOver, finalAction: "FILLED" })
    ];
    const prepare = vi.spyOn(getDb(), "prepare");
    const [err, half, owner] = hydrateDecisionMemoryChunks(chunks, { userId });
    expect(prepare.mock.calls.filter((call) => String(call[0]).includes("socratic_decisions"))).toHaveLength(1);
    expect(err!.metadata).toMatchObject({ red_agent_override: true, red_owner_override: false });
    expect(formatAnalogCard(err as never)).toContain("action: ERROR (not traded; Red had rejected it)");
    expect(half!.metadata).toMatchObject({ red_half_not_applied: true });
    expect(formatAnalogCard(half as never)).toContain("action: EXECUTED AT FULL SIZE (Red asked for half; owner approved full size)");
    expect(owner!.metadata).toMatchObject({ red_owner_override: true });
    expect(formatAnalogCard(owner as never)).toContain("action: EXECUTED (owner approved it over a Red veto)");
  });

  it("never replaces a flag the vector recorded with a guess from a ledger-only row", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const userId = `u-lotflag-${randomUUID().slice(0, 8)}`;
    const proposalId = `p-lot-${randomUUID().slice(0, 8)}`;
    // The ledger records the verdict and the owner's override (none), but not the half-size
    // marker; the closed lot was indexed from its fill snapshot, which had it.
    await seedLedger(ledgerRow({ id: proposalId, userId, redVerdict: "approve-at-half", humanOverride: false }));
    const lot: TestChunk = {
      id: "vec-lot-flag",
      score: 0.8,
      source: "experience-memory",
      doc_type: "socratic-decision",
      text: "Experience memory: closed lot with realized outcome\nticker: NVDA\nside: long\nrealized_outcome: return_pct=4.1; holding_days=3; risk_exit=false",
      metadata: { symbol: "NVDA", memory_kind: "experience", proposal_id: proposalId, return_pct: 4.1, side: "long", red_half_not_applied: true }
    };
    const [hydrated] = hydrateDecisionMemoryChunks([lot], { userId });
    expect(hydrated!.metadata).toMatchObject({ red_verdict: "approve-at-half", red_half_not_applied: true, red_owner_override: false });
    expect(formatAnalogCard(hydrated as never)).toContain("action: EXECUTED AT FULL SIZE (Red asked for half; owner approved full size)");
  });

  it("carries the flags on a closed lot", async () => {
    const { buildClosedLotExperienceDocument, formatAnalogCard } = await import("../src/lib/experience-memory");
    const doc = buildClosedLotExperienceDocument({
      userId: "local",
      accountNumber: "ANY",
      symbol: "NVDA",
      side: "long",
      returnPct: 4,
      pnl: 40,
      exitAt: "2026-10-08T15:00:00.000Z",
      riskExit: false,
      entryRedVerdict: "approve-at-half",
      entryRedReviewFlags: { agentOverride: false, ownerOverride: true, halfNotApplied: true }
    });
    expect(doc.metadata).toMatchObject({ red_owner_override: true, red_half_not_applied: true });
    expect(doc.metadata).not.toHaveProperty("red_agent_override");
    expect(formatAnalogCard({ id: "v", score: 0.8, doc_type: "socratic-decision", text: doc.text, metadata: doc.metadata } as never)).toContain(
      "action: EXECUTED AT FULL SIZE (Red asked for half; owner approved full size)"
    );
  });
});

describe("an unavailable review names no reviewer and puts no failure text in memory (decision-memory-3, -8)", () => {
  const UNAVAILABLE = {
    rejected: false,
    available: false,
    reason:
      "Red Team review unavailable — Your OpenRouter account hit a rate limit or is out of quota/credits. Tried 3 reviewer models: mistralai/mistral-large-2512, ~google/gemini-flash-latest, mistralai/mistral-medium-3-5.",
    model: "mistral-medium-latest",
    failureKind: "rate_limited" as const
  };

  it("keeps red_model for statistics, but the card says the review was unavailable and names no class", async () => {
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const chunk = await chunkFromDecision("vec-unavail", { status: "filled", redTeamVerdict: UNAVAILABLE });
    expect(chunk.metadata).toMatchObject({ red_verdict: "unavailable", red_model: "mistral-medium-latest" });
    const card = formatAnalogCard(chunk as never);
    expect(card).toContain("action: EXECUTED (Red review unavailable)");
    expect(card).toContain("models: proposer Gemini Pro; reviewer unavailable");
    expect(card).not.toMatch(/mistral/i);
  });

  it("does the same through hydration from the ledger", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const userId = `u-unavail-${randomUUID().slice(0, 8)}`;
    const id = `case-${randomUUID().slice(0, 8)}`;
    await seedLedger(ledgerRow({ id, userId, redVerdict: "unavailable", redModel: "mistral-medium-latest", redModelCanonical: "mistral-medium-latest", redClass: "mistral-medium" }));
    const [hydrated] = hydrateDecisionMemoryChunks([historicalDecisionChunk({ id: "vec-u", symbol: "AMD", decisionId: id, finalAction: "FILLED" })], { userId });
    expect(hydrated!.metadata).toMatchObject({ red_verdict: "unavailable", red_model_class: "mistral-medium" });
    const card = formatAnalogCard(hydrated as never);
    expect(card).toContain("models: proposer Gemini Pro; reviewer unavailable");
    expect(card).not.toContain("Mistral");
  });

  it("never embeds the provider failure text or model slugs, in the critic field or the legacy rationale", async () => {
    const { buildSocraticMemoryDocument } = await import("../src/lib/socratic-memory");
    const document = buildSocraticMemoryDocument(
      decisionCase({
        status: "filled",
        greenTeamRationale: undefined,
        // A legacy rationale: the routing note was appended to it, failure text and all.
        rationale: `Breakout with volume.\n\n⚠ RED TEAM FAILED (rate limited): review required but unavailable (${UNAVAILABLE.reason}); routed to human approval.`,
        redTeamVerdict: UNAVAILABLE
      })
    );
    expect(document.text).toContain("critic_counter_argument: Red review unavailable (no reviewer argument).");
    expect(document.text).toContain("broker_argument: Flash crash selling is overdone. -- Breakout with volume.");
    expect(document.text.toLowerCase()).not.toMatch(/mistral|gemini|openrouter|tried 3 reviewer models|red team failed/);
    expect(document.metadata.red_verdict).toBe("unavailable");
  });

  /** Anything that would put an outage or a model id into the embedded text. */
  const LEAK = /mistral|gemini|openrouter|tried \d+ reviewer models|red team failed|quota/i;

  /** A decision case exactly as the live builder makes it from what strategy.ts stores. */
  async function liveCase(input: {
    status: "filled" | "expired";
    rationale: string;
    redTeamVerdict: Record<string, unknown>;
    decision: Record<string, unknown>;
  }) {
    const { buildSocraticDecisionCase } = await import("../src/lib/socratic-runtime");
    const built = buildSocraticDecisionCase({
      userId: "u-e2e",
      runId: "run-e2e",
      proposalId: "p-e2e",
      // A legacy proposal: no greenTeamRationale, so the rationale (notes and all) is the argument.
      proposal: {
        symbol: "AMD",
        side: "buy",
        type: "limit",
        dollarAmount: 500,
        referencePrice: 100,
        timeInForce: "gfd",
        marketHours: "regular_hours",
        rationale: input.rationale,
        tradeThesisTag: "Momentum-Breakout",
        entryMarketRegime: "Risk-On",
        proposedByModel: "google/gemini-4-neon",
        redTeamVerdict: input.redTeamVerdict
      } as never,
      status: input.status,
      authority: "decide",
      decision: input.decision as never
    });
    return { ...built, createdAt: "2026-10-01T15:00:00.000Z", updatedAt: "2026-10-01T15:00:00.000Z" };
  }

  function line(text: string, label: string): string | undefined {
    return text.split("\n").find((row) => row.startsWith(`${label}: `));
  }

  it("end to end: what strategy.ts stores for an unavailable review embeds no failure text or slug (filled)", async () => {
    const { routeOnAdversaryUnavailable, describeRedTeamFailureKind } = await import("../src/lib/red-team-routing");
    const { buildSocraticMemoryDocument } = await import("../src/lib/socratic-memory");
    const routing = routeOnAdversaryUnavailable("buy", "rate_limited", UNAVAILABLE.reason);
    // strategy.ts (the Red-unavailable block before every insert path) appends this reason and the
    // adversary flags, and never flips `approved`.
    const stored = `Red Team review unavailable (${describeRedTeamFailureKind("rate_limited")}): ${UNAVAILABLE.reason}`;
    const decision = await liveCase({
      status: "filled",
      rationale: `Breakout with volume.${routing.note}`,
      redTeamVerdict: UNAVAILABLE,
      decision: { approved: true, reasons: [stored], adversaryUnavailable: true, adversaryUnavailableReason: UNAVAILABLE.reason }
    });
    // The failure reason did reach the dissent rows: this is the path that leaked.
    expect(decision.dissent.map((item) => item.summary)).toContain(stored);
    const document = buildSocraticMemoryDocument(decision);
    expect(document.text).toContain("broker_argument: Momentum-Breakout -- Breakout with volume.");
    // The failure row is not an objection, so there is no "Other objections" tail.
    expect(line(document.text, "critic_counter_argument")).toBe("critic_counter_argument: Red review unavailable (no reviewer argument).");
    expect(line(document.text, "policy_outcome")).toBe("policy_outcome: approved");
    expect(document.text).not.toMatch(LEAK);
  });

  it("end to end: an expired decision's policy line and evidence say only that the review was unavailable", async () => {
    const { describeRedTeamFailureKind } = await import("../src/lib/red-team-routing");
    const { buildSocraticMemoryDocument } = await import("../src/lib/socratic-memory");
    const stored = `Red Team review unavailable (${describeRedTeamFailureKind("rate_limited")}): ${UNAVAILABLE.reason}`;
    const decision = await liveCase({
      status: "expired",
      rationale: "Breakout with volume.",
      redTeamVerdict: UNAVAILABLE,
      decision: {
        approved: false,
        reasons: ["Daily notional cap reached.", stored],
        adversaryUnavailable: true,
        adversaryUnavailableReason: UNAVAILABLE.reason
      }
    });
    const document = buildSocraticMemoryDocument(decision);
    expect(line(document.text, "policy_outcome")).toBe("policy_outcome: blocked: Daily notional cap reached. | Red Team review unavailable");
    // A real objection survives; the failure row does not.
    expect(line(document.text, "critic_counter_argument")).toBe(
      "critic_counter_argument: Red review unavailable (no reviewer argument). Other objections: Policy counterargument: Daily notional cap reached."
    );
    expect(line(document.text, "evidence")).toContain("Policy blocked BUY AMD $500: Daily notional cap reached. | Red Team review unavailable");
    expect(document.text).not.toMatch(LEAK);
  });

  it("end to end: a final-size re-review that could not run is scrubbed too, whatever the entry verdict", async () => {
    const { describeRedTeamFailureKind } = await import("../src/lib/red-team-routing");
    const { buildSocraticMemoryDocument } = await import("../src/lib/socratic-memory");
    // strategy-execution.ts: the reason, the adversary flags and the rationale note it writes when
    // the final broker-adjusted size could not be re-reviewed.  The entry verdict was an approve.
    const finalReason = `The final broker-adjusted size could not be re-reviewed by Red (${describeRedTeamFailureKind("provider_error")}): Final-size Red Team review threw unexpectedly: OpenRouter 502 from mistralai/mistral-large-2512`;
    const decision = await liveCase({
      status: "expired",
      rationale: `Breakout with volume.\n\nRed Team review — final broker-adjusted size requires owner approval: ${finalReason}`,
      redTeamVerdict: { verdict: "approve", rejected: false, available: true, reason: "Fine at this size.", model: "claude-sonnet-latest" },
      decision: { approved: false, reasons: [finalReason], adversaryUnavailable: true, adversaryUnavailableReason: finalReason }
    });
    const document = buildSocraticMemoryDocument(decision);
    expect(line(document.text, "critic_counter_argument")).toBe("critic_counter_argument: Fine at this size.");
    expect(line(document.text, "policy_outcome")).toBe("policy_outcome: blocked: Red Team review unavailable");
    expect(line(document.text, "broker_argument")).toBe(
      "broker_argument: Momentum-Breakout -- Breakout with volume. Red Team review — final broker-adjusted size requires owner approval: Red Team review unavailable"
    );
    expect(document.text).not.toMatch(LEAK);
  });

  it("the lifecycle-synced shape (db-proposals.ts: Policy refusal rows, error suffix) is scrubbed too", async () => {
    const { buildSocraticMemoryDocument } = await import("../src/lib/socratic-memory");
    const finalReason =
      "The final broker-adjusted size could not be re-reviewed by Red (rate limited): Red Team review unavailable — Your OpenRouter account hit a rate limit or is out of quota/credits. Tried 2 reviewer models: mistralai/mistral-large-2512, ~google/gemini-flash-latest.";
    const document = buildSocraticMemoryDocument(
      decisionCase({
        status: "not_placed",
        outcome: undefined,
        redTeamVerdict: { rejected: false, available: false, reason: finalReason.split("): ")[1]!, model: "mistral-large-latest" },
        policyDecision: { approved: false, reasons: [finalReason], adversaryUnavailable: true, adversaryUnavailableReason: finalReason },
        // What syncSocraticDecisionLifecycle writes: the lifecycle evidence row with the proposal's
        // error message as its suffix, and one "Policy refusal" dissent row per reason.
        evidence: [
          { kind: "policy", title: "Order not placed", summary: `No broker order was confirmed for BUY AMD $5000: ${finalReason}.` }
        ],
        dissent: [{ kind: "policy", title: "Policy refusal", summary: finalReason }]
      })
    );
    expect(line(document.text, "evidence")).toBe("evidence: Order not placed: No broker order was confirmed for BUY AMD $5000: Red Team review unavailable.");
    expect(line(document.text, "critic_counter_argument")).toBe("critic_counter_argument: Red review unavailable (no reviewer argument).");
    expect(line(document.text, "policy_outcome")).toBe("policy_outcome: blocked: Red Team review unavailable");
    expect(document.text).not.toMatch(LEAK);
  });

  it("a card read from a vector written before the scrub shows no failure text or slug", async () => {
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const stored = `Red Team review unavailable (rate limited): ${UNAVAILABLE.reason}`;
    const text = [
      "Socratic institutional memory case",
      "ticker: AMD",
      "timestamp: 2026-10-01T15:00:00.000Z",
      "final_action: EXPIRED",
      "side: buy",
      "authority: decide",
      "thesis_tag: Momentum-Breakout",
      "entry_market_regime: Risk-On",
      "red_verdict: not-reviewed",
      "outcome: pending",
      `broker_argument: Momentum-Breakout -- Breakout with volume. ⚠ RED TEAM FAILED (rate limited): review required but unavailable (${UNAVAILABLE.reason}); routed to human approval.`,
      `critic_counter_argument: Policy counterargument: ${stored}`,
      `evidence: Expired decision: Policy blocked BUY AMD $500: ${stored} | AMD scan evidence: Volume surge.`
    ].join("\n");
    const card = formatAnalogCard({ id: "vec-old", score: 0.8, doc_type: "socratic-decision", text, metadata: { symbol: "AMD" } } as never);
    expect(card).toContain("situation: Expired decision: Policy blocked BUY AMD $500: Red Team review unavailable | AMD scan evidence: Volume surge.");
    expect(card).toContain("critic: Policy counterargument: Red Team review unavailable");
    // The routing note ran to the end of the (one-line) argument; it reads as the bare fact.
    expect(card).toContain("rationale: Momentum-Breakout -- Breakout with volume. Red Team review unavailable");
    expect(card).not.toMatch(LEAK);
  });
});

describe("a counterfactual number is never shown as realized (decision-memory-x1)", () => {
  /** Measured from the reference price while the decision was blocked; the order filled later. */
  const COUNTERFACTUAL_THEN_FILLED: NonNullable<SocraticDecisionCase["outcome"]> = {
    status: "won",
    returnPct: 0.38,
    note: "Counterfactual — this decision was not executed; returns are hypothetical forward moves from the reference price. Headline horizon: 1w.",
    measuredAt: "2026-09-25T20:05:00.000Z",
    outcomes: [
      { horizon: "1d", resolution: "ok", returnPct: -0.2, priceBasis: "ref_price->daily_close(2026-09-19)" },
      { horizon: "1w", resolution: "ok", returnPct: 0.38, priceBasis: "ref_price->daily_close(2026-09-25)" }
    ]
  };

  it("derives the basis from the outcome's own measurement, in the text, the metadata and the card", async () => {
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const chunk = await chunkFromDecision("vec-x1", { status: "filled", redTeamVerdict: undefined, outcome: COUNTERFACTUAL_THEN_FILLED });
    expect(chunk.text).toContain("outcome: won; basis=counterfactual; return_pct=0.38");
    expect(chunk.metadata).toMatchObject({ outcome_basis: "counterfactual", executed: true });
    const card = formatAnalogCard(chunk as never);
    expect(card).toContain("action: EXECUTED");
    expect(card).toContain("outcome: won (counterfactual, measured from the reference price, not the fill) | 1d -0.2%, 1w +0.38%");
    expect(card).not.toContain("(realized)");
    // A real fill still reads as realized (pnl on the outcome), and a legacy outcome with no
    // price basis at all keeps the status rule.
    const real = formatAnalogCard((await chunkFromDecision("vec-real", { status: "filled", redTeamVerdict: undefined, outcome: MATURED_OUTCOME })) as never);
    expect(real).toContain("outcome: won (realized)");
  });

  it("lets the decision row's horizon rows win over a ledger row that says fill", async () => {
    const { hydrateDecisionMemoryChunks } = await import("../src/lib/decision-memory-hydration");
    const { formatAnalogCard } = await import("../src/lib/experience-memory");
    const userId = `u-x1-${randomUUID().slice(0, 8)}`;
    const filled = `case-${randomUUID().slice(0, 8)}`;
    const placed = `case-${randomUUID().slice(0, 8)}`;
    await seedLedger(ledgerRow({ id: filled, userId, outcomeBasis: "fill", outcomeStatus: "won", returnPct: 0.38, ret1w: 0.38, outcomeMeasuredAt: "2026-09-25T20:05:00.000Z" }));
    await seedDecision(decisionCase({ id: filled, userId, proposalId: filled, status: "filled", rationale: "Short.", outcome: COUNTERFACTUAL_THEN_FILLED }));
    // The mirror case: the decision says blocked, the proposal was placed later.
    await seedLedger(ledgerRow({ id: placed, userId, proposalStatus: "placed", executed: false, outcomeBasis: null }));
    await seedDecision(decisionCase({ id: placed, userId, proposalId: placed, status: "blocked", rationale: "Short.", outcome: COUNTERFACTUAL_THEN_FILLED }));
    const [a, b] = hydrateDecisionMemoryChunks(
      [
        historicalDecisionChunk({ id: "vec-a", symbol: "MFC", decisionId: filled, finalAction: "FILLED" }),
        historicalDecisionChunk({ id: "vec-b", symbol: "AMD", decisionId: placed })
      ],
      { userId }
    );
    expect(a!.metadata).toMatchObject({ outcome_basis: "counterfactual", executed: true });
    expect(formatAnalogCard(a as never)).toContain("outcome: won (counterfactual, measured from the reference price, not the fill)");
    const cardB = formatAnalogCard(b as never);
    expect(cardB).toContain("action: PLACED (order sent, fill not confirmed)");
    expect(cardB).toContain("(counterfactual, measured from the reference price, not the fill)");
    expect(cardB).not.toContain("not traded)");
  });
});

// ── Analog block size ───────────────────────────────────────────────────────────────────────────

describe("analog block: eight full cards fit (ST-4692)", () => {
  const SYMBOLS = ["AMD", "MSFT", "TSM", "INTC", "NVDA", "AVGO", "MU", "QCOM"];

  /** A decision-case vector exactly as the indexer writes it today, from a closed case whose
   *  rationale, critic argument and evidence are all longer than a card shows (the usual case). */
  async function fullDecisionChunk(
    index: number,
    returnPct: number,
    outcome: NonNullable<SocraticDecisionCase["outcome"]> = { ...MATURED_OUTCOME, status: returnPct > 0 ? "won" : "lost", returnPct }
  ): Promise<TestChunk> {
    const { buildSocraticMemoryDocument, storedSocraticMemoryText } = await import("../src/lib/socratic-memory");
    const document = buildSocraticMemoryDocument(
      decisionCase({
        id: `case-full-${index}`,
        proposalId: `proposal-full-${index}`,
        runId: `run-old-${index}`,
        symbol: SYMBOLS[index]!,
        outcome
      })
    );
    return {
      id: `vec-full-${index}`,
      score: 0.9 - index * 0.01,
      source: "socratic-memory",
      doc_type: "socratic-decision",
      text: storedSocraticMemoryText(document),
      metadata: document.metadata as Record<string, unknown>
    };
  }

  async function retrieve() {
    vi.stubEnv("PAST_DECISION_CASE_AFFINITY", "off");
    vi.stubEnv("RAG_MEMORY_DECAY_WEIGHTING", "off");
    const { retrieveDecisionExperiences } = await import("../src/lib/experience-memory");
    return retrieveDecisionExperiences({ userId: "local", runId: "run-current", regime: "Risk-On", candidates: [{ symbol: "NVDA" }] });
  }

  it("keeps all eight analogs in the block when every card is a full one", async () => {
    const { ANALOG_BLOCK_MAX_CHARS, formatAnalogCard } = await import("../src/lib/experience-memory");
    // Five winners and three losers, so the three minority cards also carry a COUNTEREXAMPLE label.
    const chunks = await Promise.all([4.2, 3.1, -2.4, 5.5, -1.2, 2.2, -3.3, 1.8].map((returnPct, index) => fullDecisionChunk(index, returnPct)));
    mocks.retrieveContextDetailed.mockResolvedValue(chunks);
    const result = await retrieve();

    expect(result.analogChunks).toHaveLength(8);
    const block = result.analogsBlock ?? "";
    const cards = result.analogChunks.map((chunk) => formatAnalogCard(chunk));
    // The size the cap was derived from: a full card is a little over 1,000 characters (it was
    // about 650 before the action / outcome / critic / models lines).  If this moves, re-derive
    // ANALOG_BLOCK_MAX_CHARS.
    for (const card of cards) {
      expect(card.split("\n").map((line) => line.split(":")[0])).toEqual([expect.stringMatching(/^ANALOG /), "action", "outcome", "critic", "models", "situation", "rationale"]);
      expect(card.length).toBeGreaterThan(980);
      expect(card.length).toBeLessThan(1100);
    }
    // Every one of the eight is in the block, whole.
    for (const card of cards) expect(block).toContain(card);
    expect(block.match(/^ANALOG /gm)).toHaveLength(8);
    expect(block.match(/^\[COUNTEREXAMPLE/gm)).toHaveLength(3);
    // Eight full cards do not fit in the 6,000 the block had, nor in 8,000; they fit under the cap.
    expect(block.length).toBeGreaterThan(8500);
    expect(block.length).toBeLessThanOrEqual(ANALOG_BLOCK_MAX_CHARS);
  });

  it("keeps eight longer cards when the labels they really carry fit (no label room reserved on every card)", async () => {
    const { ANALOG_BLOCK_MAX_CHARS, COUNTEREXAMPLE_LABEL, formatAnalogCard } = await import("../src/lib/experience-memory");
    // The production shape with the longest outcome wording: an executed idea measured from its
    // reference price before the order filled (decision-memory-x1).  Five winners, three losers.
    const measuredBeforeFill = (returnPct: number): NonNullable<SocraticDecisionCase["outcome"]> => ({
      status: returnPct > 0 ? "won" : "lost",
      returnPct,
      alphaPct: MATURED_OUTCOME.alphaPct,
      note: MATURED_OUTCOME.note,
      measuredAt: MATURED_OUTCOME.measuredAt,
      outcomes: MATURED_OUTCOME.outcomes.map((row) =>
        row.resolution === "ok" ? { ...row, priceBasis: "ref_price->daily_close(2026-07-10)" } : row
      )
    });
    const returns = [4.2, 3.1, -2.4, 5.5, -1.2, 2.2, -3.3, 1.8];
    const chunks = await Promise.all(returns.map((returnPct, index) => fullDecisionChunk(index, returnPct, measuredBeforeFill(returnPct))));
    mocks.retrieveContextDetailed.mockResolvedValue(chunks);
    const result = await retrieve();
    const block = result.analogsBlock ?? "";
    const cards = chunks.map((chunk) => formatAnalogCard(chunk as never));
    for (const card of cards) {
      expect(card).toContain("(counterfactual, measured from the reference price, not the fill)");
      expect(card.length).toBeGreaterThan(1080);
    }
    // Reserving a label's room on all eight cards would not have fit; the three real labels do.
    const header = block.split("\n\n")[0]!;
    const separators = 2 * cards.length;
    const total = cards.reduce((sum, card) => sum + card.length, 0);
    expect(header.length + separators + total + cards.length * (COUNTEREXAMPLE_LABEL.length + 1)).toBeGreaterThan(ANALOG_BLOCK_MAX_CHARS);
    expect(result.analogChunks).toHaveLength(8);
    for (const card of cards) expect(block).toContain(card);
    expect(block.match(/^\[COUNTEREXAMPLE/gm)).toHaveLength(3);
    expect(block.length).toBe(header.length + separators + total + 3 * (COUNTEREXAMPLE_LABEL.length + 1));
    expect(block.length).toBeLessThanOrEqual(ANALOG_BLOCK_MAX_CHARS);
  });

  it("still stops at the cap: oversized cards cost the block its last analogs, never the cap", async () => {
    const { ANALOG_BLOCK_MAX_CHARS, formatAnalogCard } = await import("../src/lib/experience-memory");
    const chunks = await Promise.all(SYMBOLS.map((_, index) => fullDecisionChunk(index, 2 + index)));
    for (const chunk of chunks) {
      // Oversized header fields push each card to the 1,500-character card cap.
      chunk.metadata = { ...chunk.metadata, thesis_tag: `Mean-Reversion ${"x".repeat(300)}`, entry_market_regime: `High-Vol ${"y".repeat(300)}` };
    }
    mocks.retrieveContextDetailed.mockResolvedValue(chunks);
    const result = await retrieve();
    const block = result.analogsBlock ?? "";
    for (const chunk of result.analogChunks) expect(formatAnalogCard(chunk).length).toBeGreaterThan(1400);
    const kept = block.match(/^ANALOG /gm)?.length ?? 0;
    expect(kept).toBeGreaterThanOrEqual(5);
    expect(kept).toBeLessThan(8);
    expect(block.length).toBeLessThanOrEqual(ANALOG_BLOCK_MAX_CHARS);
  });

  it("labels the minority of the cards actually SHOWN, and returns only those (decision-memory-7)", async () => {
    const { ANALOG_BLOCK_MAX_CHARS, formatAnalogCard } = await import("../src/lib/experience-memory");
    // Over all eight the three winners are the minority; the cap admits five of these oversized
    // cards, and the five shown are three winners and two losers.  Labelling before the cut called
    // the shown majority the dissent.
    const signs = [3, -2, 4, -1, 5, -3, -4, -5];
    const chunks = await Promise.all(signs.map((returnPct, index) => fullDecisionChunk(index, returnPct)));
    for (const chunk of chunks) {
      chunk.metadata = { ...chunk.metadata, thesis_tag: `Mean-Reversion ${"x".repeat(300)}`, entry_market_regime: `High-Vol ${"y".repeat(300)}` };
    }
    mocks.retrieveContextDetailed.mockResolvedValue(chunks);
    const result = await retrieve();
    const block = result.analogsBlock ?? "";
    expect(block.length).toBeLessThanOrEqual(ANALOG_BLOCK_MAX_CHARS);
    const shown = result.analogChunks.map((chunk) => chunk.id);
    expect(shown).toEqual(["vec-full-0", "vec-full-1", "vec-full-2", "vec-full-3", "vec-full-4"]);
    // Only what entered the prompt is recorded as injected, and every returned card is in the block.
    expect(result.injected.filter((ref) => ref.kind === "analog").map((ref) => ref.id)).toEqual(shown);
    for (const chunk of result.analogChunks) expect(block).toContain(formatAnalogCard(chunk));
    // The two losers shown are the minority shown.
    expect(result.injected.filter((ref) => ref.counterexample).map((ref) => ref.id)).toEqual(["vec-full-1", "vec-full-3"]);
    expect(block.match(/^\[COUNTEREXAMPLE/gm)).toHaveLength(2);
  });

  it("keeps the one dissenting card when the block has to drop cards", async () => {
    const { ANALOG_BLOCK_MAX_CHARS } = await import("../src/lib/experience-memory");
    // Seven winners and one loser last: the cut removes winners, never the only loser.
    const chunks = await Promise.all([2, 3, 4, 5, 6, 7, 8, -2].map((returnPct, index) => fullDecisionChunk(index, returnPct)));
    for (const chunk of chunks) {
      chunk.metadata = { ...chunk.metadata, thesis_tag: `Mean-Reversion ${"x".repeat(300)}`, entry_market_regime: `High-Vol ${"y".repeat(300)}` };
    }
    mocks.retrieveContextDetailed.mockResolvedValue(chunks);
    const result = await retrieve();
    expect((result.analogsBlock ?? "").length).toBeLessThanOrEqual(ANALOG_BLOCK_MAX_CHARS);
    expect(result.analogChunks.length).toBeLessThan(8);
    expect(result.analogChunks.at(-1)!.id).toBe("vec-full-7");
    expect(result.injected.filter((ref) => ref.counterexample).map((ref) => ref.id)).toEqual(["vec-full-7"]);
  });

  it("fits the prompt budget that contains it (strategy.ts learning family)", async () => {
    const { ANALOG_BLOCK_MAX_CHARS } = await import("../src/lib/experience-memory");
    // The block is one of four items in the "learning" evidence family (owner coaching, learned
    // context, analogs, reflection).  Pin the family quota it was sized against, so a later cut
    // to the quota fails here instead of silently truncating the analogs.
    const strategySource = readFileSync(join(process.cwd(), "src/lib/strategy.ts"), "utf8");
    const quota = strategySource.match(/learning:\s*\{\s*maxCharacters:\s*([\d_]+)\s*,\s*maxTokenEstimate:\s*([\d_]+)\s*\}/);
    expect(quota, "the learning family quota in strategy.ts").not.toBeNull();
    const maxCharacters = Number(quota![1]!.replaceAll("_", ""));
    const maxTokens = Number(quota![2]!.replaceAll("_", ""));
    expect(maxCharacters).toBe(28_000);
    // Four characters per token is the budget's own estimate: the two limits are the same size.
    expect(maxTokens * 4).toBe(maxCharacters);
    // The analog block may take about a third of the family, never half.
    expect(ANALOG_BLOCK_MAX_CHARS).toBe(9600);
    expect(ANALOG_BLOCK_MAX_CHARS).toBeLessThanOrEqual(maxCharacters * 0.4);
    // The analogs enter that budget ahead of the reflection summary and after coaching and
    // learned context (their priorities in the same file).
    expect(strategySource).toMatch(/key: "analogs",\s*text: containedExperienceAnalogs,\s*priority: 85/);
    expect(strategySource).toMatch(/key: "reflection",\s*text: containedReflection,\s*priority: 80/);
  });
});

// ── Reindex script ──────────────────────────────────────────────────────────────────────────────

describe("scripts/ops/reindex-decision-memory", () => {
  /** Make the mocked store behave like the real one's dedup: remember what it stored. */
  async function storeLikeTheRealOne(): Promise<void> {
    const { insertDocumentChunks } = await import("../src/lib/db");
    const { storedSocraticMemoryText } = await import("../src/lib/socratic-memory");
    const { hashContent } = await import("../src/lib/rag/chunk");
    mocks.storeContexts.mockImplementation(async (documents) => {
      insertDocumentChunks(
        documents.map((document) => ({
          content_hash: hashContent(storedSocraticMemoryText(document)),
          symbol: document.metadata.symbol,
          source: "socratic-decision:socratic-memory",
          chunk_id: document.metadata.accession ?? ""
        }))
      );
      return { attempted: documents.length, indexed: documents.length };
    });
  }

  it("dry run counts what would re-embed without touching the store; apply is idempotent", async () => {
    const { reindexDecisionMemory } = await import("../scripts/ops/reindex-decision-memory");
    const userId = `u-reindex-${randomUUID().slice(0, 8)}`;
    const ids = Array.from({ length: 3 }, () => `case-${randomUUID().slice(0, 8)}`);
    for (const id of ids) await seedDecision(decisionCase({ id, userId, proposalId: id, outcome: MATURED_OUTCOME }));
    mocks.storeContexts.mockClear();

    const dryRun = await reindexDecisionMemory({ userId, limit: 500, apply: false, delayMs: 0 });
    expect(dryRun).toMatchObject({ mode: "dry-run", matched: 3, scanned: 3, wouldChange: 3, unchanged: 0, withOutcome: 3, indexed: 0 });
    expect(mocks.storeContexts).not.toHaveBeenCalled();

    await storeLikeTheRealOne();
    const applied = await reindexDecisionMemory({ userId, limit: 500, apply: true, delayMs: 0 });
    expect(applied).toMatchObject({ mode: "apply", scanned: 3, indexed: 3, skippedUnchanged: 0, notStored: 0, failed: 0 });
    expect(applied.stoppedEarly).toBeUndefined();
    expect(mocks.storeContexts).toHaveBeenCalledTimes(3);

    // Second pass: every document is already stored byte for byte, so nothing is sent.
    mocks.storeContexts.mockClear();
    const again = await reindexDecisionMemory({ userId, limit: 500, apply: true, delayMs: 0 });
    expect(again).toMatchObject({ wouldChange: 0, unchanged: 3, indexed: 0, skippedUnchanged: 3 });
    expect(mocks.storeContexts).not.toHaveBeenCalled();

    // A changed outcome is exactly one document that would change.
    await seedDecision(
      decisionCase({ id: ids[1]!, userId, proposalId: ids[1]!, outcome: { ...MATURED_OUTCOME, status: "lost", returnPct: -1 } })
    );
    const afterChange = await reindexDecisionMemory({ userId, limit: 500, apply: false, delayMs: 0 });
    expect(afterChange).toMatchObject({ wouldChange: 1, unchanged: 2 });
  });

  it("honours --limit and --since, and stops cleanly when the embed budget is spent", async () => {
    const { reindexDecisionMemory } = await import("../scripts/ops/reindex-decision-memory");
    const userId = `u-budget-${randomUUID().slice(0, 8)}`;
    const ids = Array.from({ length: 4 }, () => `case-${randomUUID().slice(0, 8)}`);
    for (const id of ids) await seedDecision(decisionCase({ id, userId, proposalId: id }));

    const limited = await reindexDecisionMemory({ userId, limit: 2, apply: false, delayMs: 0 });
    expect(limited).toMatchObject({ matched: 4, scanned: 2, wouldChange: 2 });
    // decision-memory-9: the cursor is `<created_at>,<rowid>` (was a bare created_at).
    expect(limited.resumeAfter).toMatch(/^\d{4}-\d{2}-\d{2}T[^,]+,\d+$/);

    const future = await reindexDecisionMemory({ userId, sinceIso: "2099-01-01T00:00:00.000Z", limit: 500, apply: false, delayMs: 0 });
    expect(future).toMatchObject({ matched: 0, scanned: 0, wouldChange: 0 });

    mocks.storeContexts.mockClear();
    const budgetResult: StoreResult = { attempted: 1, indexed: 0, skipped: true, ingestTextBudgetExhausted: true };
    mocks.storeContexts.mockResolvedValue(budgetResult);
    const stopped = await reindexDecisionMemory({ userId, limit: 500, apply: true, delayMs: 0 });
    expect(stopped.stoppedEarly).toBe("budget");
    expect(stopped.indexed).toBe(0);
    // Refused at the very first document with no cursor of its own: resume from the start.
    expect(stopped.resumeAfter).toBe("");
    // It stopped at the first refusal instead of grinding through the rest.
    expect(mocks.storeContexts).toHaveBeenCalledTimes(1);
  });

  it("resumes past rows that share one created_at, however small --limit is (decision-memory-9)", async () => {
    const { reindexDecisionMemory } = await import("../scripts/ops/reindex-decision-memory");
    const { getDb } = await import("../src/lib/db");
    const userId = `u-cursor-${randomUUID().slice(0, 8)}`;
    const ids = Array.from({ length: 5 }, () => `case-${randomUUID().slice(0, 8)}`);
    for (const id of ids) await seedDecision(decisionCase({ id, userId, proposalId: id }));
    // Production stamps are unique today; the cursor must not depend on it.
    getDb().prepare("UPDATE socratic_decisions SET created_at = ? WHERE user_id = ?").run("2026-10-01T15:00:00.000Z", userId);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pass = 0; pass < 5; pass += 1) {
      const result = await reindexDecisionMemory({ userId, limit: 2, apply: false, delayMs: 0, ...(cursor ? { resumeAfter: cursor } : {}) });
      seen.push(...Array.from({ length: result.scanned }, () => "row"));
      if (pass === 0) expect(result).toMatchObject({ matched: 5, scanned: 2 });
      if (pass === 1) expect(result).toMatchObject({ matched: 3, scanned: 2 });
      cursor = result.resumeAfter;
      if (cursor === undefined) break;
    }
    // Every row exactly once (2 + 2 + 1), and the run ends: no cursor after the last slice.
    expect(seen).toHaveLength(5);
    expect(cursor).toBeUndefined();
  });

  it("resumes an apply run AT the document the store refused, not after it", async () => {
    const { reindexDecisionMemory } = await import("../scripts/ops/reindex-decision-memory");
    const userId = `u-resume-${randomUUID().slice(0, 8)}`;
    const ids = Array.from({ length: 3 }, () => `case-${randomUUID().slice(0, 8)}`);
    // Three DISTINCT documents: since ST-4692 F5 the writer keeps a case's own createdAt on insert,
    // and the stored text carries it, so identical fixtures (here, or in an earlier test of this
    // file, which shares the dedup ledger) would be one document.  Times no other test uses.
    for (const [index, id] of ids.entries()) {
      await seedDecision(decisionCase({ id, userId, proposalId: id, outcome: MATURED_OUTCOME, createdAt: `2026-08-21T10:4${index}:17.000Z` }));
    }
    let calls = 0;
    mocks.storeContexts.mockImplementation(async (documents) => {
      calls += 1;
      // The second document hits the embed budget.
      return calls === 2
        ? { attempted: documents.length, indexed: 0, skipped: true, budgetSkipped: documents.length }
        : { attempted: documents.length, indexed: documents.length };
    });
    const stopped = await reindexDecisionMemory({ userId, limit: 500, apply: true, delayMs: 0 });
    expect(stopped).toMatchObject({ stoppedEarly: "budget", indexed: 1 });
    // The cursor is the FIRST document's: a resume starts at the refused second one.
    const resumed = await reindexDecisionMemory({ userId, limit: 500, apply: false, delayMs: 0, resumeAfter: stopped.resumeAfter! });
    expect(resumed).toMatchObject({ matched: 2, scanned: 2 });
  });

  it("says what a dry run does to the database file, and what 'unchanged' means", async () => {
    const { reindexModeBanner, parseResumeCursor } = await import("../scripts/ops/reindex-decision-memory");
    // The old banner said "no writes", while opening the database applies pending migrations.
    expect(reindexModeBanner(false)).toBe("DRY RUN (no vector writes, no network; opening the database applies pending migrations)");
    expect(reindexModeBanner(false)).not.toContain("no writes,");
    expect(reindexModeBanner(true)).toContain("APPLY");
    expect(parseResumeCursor("2026-10-01T15:00:00.000Z,42")).toEqual({ createdAt: "2026-10-01T15:00:00.000Z", rowid: 42 });
    expect(parseResumeCursor("2026-10-01T15:00:00.000Z")).toBeUndefined();
    expect(parseResumeCursor("not-a-date,4")).toBeUndefined();
    const source = readFileSync(join(process.cwd(), "scripts/ops/reindex-decision-memory.ts"), "utf8");
    expect(source).toContain("unchanged = the dedup ledger already holds that exact text");
  });
});
