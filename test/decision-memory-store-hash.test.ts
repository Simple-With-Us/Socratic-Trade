/**
 * ST-4692 decision-memory-9: the reindex dry run counts a decision document as "unchanged" when
 * the dedup ledger holds `hashContent(storedSocraticMemoryText(document))`.  That helper MIRRORS
 * what storeContexts does to a document before it hashes it (prefix the published date, trim to
 * the store's limit, add the truncation marker).  The reindex test checks the mirror against
 * itself; this file sends the same documents through the REAL storeContexts (vector-db.ts, with
 * the provider SDKs and the db module mocked, as in test/vector-db-backlog-c-integration.test.ts)
 * and compares the hash the real store asks the dedup ledger about with the mirror's.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SocraticDecisionCase } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  PINECONE_API_KEY: process.env.PINECONE_API_KEY,
  VOYAGE_API_KEY: process.env.VOYAGE_API_KEY,
  PINECONE_INDEX_READY_WAIT_MS: process.env.PINECONE_INDEX_READY_WAIT_MS,
  VECTOR_EMBED_BATCH_DELAY_MS: process.env.VECTOR_EMBED_BATCH_DELAY_MS,
  RAG_RUN_BUDGET_ENABLED: process.env.RAG_RUN_BUDGET_ENABLED
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(),
  query: vi.fn(),
  embed: vi.fn(),
  rerank: vi.fn(),
  listIndexes: vi.fn(),
  createIndex: vi.fn(),
  describeIndex: vi.fn(),
  resolveApiKey: vi.fn(),
  audit: vi.fn(),
  getInternalSetting: vi.fn(),
  setInternalSetting: vi.fn(),
  filterNewDocumentChunks: vi.fn(),
  insertDocumentChunks: vi.fn(),
  captureMessage: vi.fn(),
  withScope: vi.fn()
}));

vi.mock("@pinecone-database/pinecone", () => ({
  Pinecone: vi.fn(function Pinecone() {
    return {
      listIndexes: mocks.listIndexes,
      createIndex: mocks.createIndex,
      describeIndex: mocks.describeIndex,
      Index: vi.fn(() => ({ upsert: mocks.upsert, query: mocks.query }))
    };
  })
}));

vi.mock("voyageai", () => ({
  VoyageAIClient: vi.fn(function VoyageAIClient() {
    return { embed: mocks.embed, rerank: mocks.rerank };
  })
}));

vi.mock("../src/lib/db", () => ({
  resolveApiKey: mocks.resolveApiKey,
  audit: mocks.audit,
  getInternalSetting: mocks.getInternalSetting,
  setInternalSetting: mocks.setInternalSetting,
  filterNewDocumentChunks: mocks.filterNewDocumentChunks,
  insertDocumentChunks: mocks.insertDocumentChunks
}));

vi.mock("@sentry/nextjs", () => ({
  captureMessage: mocks.captureMessage,
  withScope: mocks.withScope
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  process.env.PINECONE_API_KEY = "pinecone-test";
  process.env.VOYAGE_API_KEY = "voyage-test";
  process.env.PINECONE_INDEX_READY_WAIT_MS = "0";
  process.env.VECTOR_EMBED_BATCH_DELAY_MS = "0";
  process.env.RAG_RUN_BUDGET_ENABLED = "off";
  mocks.resolveApiKey.mockImplementation((service: string) =>
    service === "pinecone" ? process.env.PINECONE_API_KEY : service === "voyage" ? process.env.VOYAGE_API_KEY : undefined
  );
  mocks.getInternalSetting.mockReturnValue(undefined);
  mocks.listIndexes.mockResolvedValue({ indexes: [{ name: "socratic-trade" }] });
  mocks.describeIndex.mockResolvedValue({ metric: "cosine" });
  // Every document is "already indexed": the real store must stop at its dedup step, before any
  // embedding call, so nothing here can reach a provider.
  mocks.filterNewDocumentChunks.mockImplementation(() => []);
});

function decision(overrides: Partial<SocraticDecisionCase> = {}): SocraticDecisionCase {
  return {
    id: "case-hash",
    userId: "local",
    runId: "run-1",
    proposalId: "proposal-hash",
    createdAt: "2026-07-03T15:00:00.000Z",
    updatedAt: "2026-07-03T15:00:00.000Z",
    symbol: "AMD",
    side: "buy",
    status: "filled",
    authority: "decide",
    thesis: "Flash crash selling is overdone.",
    rationale: `Cloud capex demand is intact. ${"The order book and the channel checks agree. ".repeat(80)}`,
    action: "BUY AMD $5000",
    thesisTag: "Mean-Reversion",
    regime: "High-Vol",
    redTeamVerdict: { verdict: "reject", rejected: true, available: true, reason: `Too extended. ${"Inventory rose. ".repeat(60)}` },
    policyDecision: { approved: true, reasons: [] },
    evidence: [],
    ragAttributions: [],
    dissent: [],
    lessons: [],
    coachNotes: [],
    outcome: {
      status: "won",
      returnPct: 4.2,
      pnlUsd: 210.5,
      measuredAt: "2026-07-10T20:05:00.000Z",
      outcomes: [{ horizon: "1w", resolution: "ok", returnPct: 4.2, spyExcessPct: 1.1, priceBasis: "fill->daily_close(2026-07-10)" }]
    },
    ...overrides
  };
}

async function realStoreHash(document: { text: string; metadata: Record<string, unknown> }): Promise<string> {
  const { storeContexts } = await import("../src/lib/vector-db");
  const result = await storeContexts([document as never], "local", { dedupKeyPrefix: "socratic-decision" });
  // Stopped at the dedup step: nothing embedded, nothing written.
  expect(result).toMatchObject({ attempted: 1, indexed: 0, skipped: true });
  expect(mocks.embed).not.toHaveBeenCalled();
  const asked = mocks.filterNewDocumentChunks.mock.calls.flatMap((call) => call[0] as Array<{ content_hash: string }>);
  expect(asked).toHaveLength(1);
  return asked[0]!.content_hash;
}

describe("the reindex dry run hashes a decision document exactly as the real store does", () => {
  it("at the default store limit (published-date prefix, no truncation)", async () => {
    const { buildSocraticMemoryDocument, storedSocraticMemoryText } = await import("../src/lib/socratic-memory");
    const { hashContent } = await import("../src/lib/rag/chunk");
    const document = buildSocraticMemoryDocument(decision());
    const mirror = storedSocraticMemoryText(document);
    expect(mirror.startsWith("[Published: 2026-07-03] ")).toBe(true);
    expect(await realStoreHash(document as never)).toBe(hashContent(mirror));
  });

  it("when the store's limit cuts the document (trim and truncation marker)", async () => {
    vi.stubEnv("VECTOR_CONTEXT_MAX_CHARS", "300");
    const { buildSocraticMemoryDocument, storedSocraticMemoryText } = await import("../src/lib/socratic-memory");
    const { hashContent } = await import("../src/lib/rag/chunk");
    const document = buildSocraticMemoryDocument(decision());
    const mirror = storedSocraticMemoryText(document);
    expect(mirror).toContain("[truncated for vector memory]");
    expect(await realStoreHash(document as never)).toBe(hashContent(mirror));
  });
});
