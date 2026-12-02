// ST-4691 — the OD-7 census reads chunk text and filing form through keyed lookups instead of
// joins that scan the FTS5 virtual table once per occurrence row, and answers "has a local copy"
// for a whole census in a few set-based reads. The former join and the per-call
// hasLocalFilingCopy are the oracle: the census must classify exactly what it classified before,
// only in bounded time. NO network: a temp SQLite ledger only.
import { PRUNE_CONFIRM_TOKEN } from "../src/lib/rag/operational-index-prune";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalEncryptionKey = process.env.ENCRYPTION_KEY;
process.env.DATABASE_URL = `file:${join(tmpdir(), `socratic-prune-inventory-${randomUUID()}.db`)}`;
process.env.ENCRYPTION_KEY = "0".repeat(64);

beforeAll(async () => {
  const { getDb } = await import("../src/lib/db");
  getDb();
}, 180_000);

afterAll(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (originalEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEncryptionKey;
});

const HTML_TEXT = "<!DOCTYPE html><html><body>" + "<div>x</div>".repeat(20) + "</body></html>";
const BODY_TEXT = "We raised full-year revenue guidance to 12 percent growth on data-center demand.";
const EXHIBIT_TEXT = "Exhibit 31.1 Certification of Chief Executive Officer under Section 302.";

const FORM_4 = "0000009999-26-000001";
const FORM_10K = "0000002488-26-000018";
const FORM_10Q = "0000002488-26-000123";

async function db() {
  const { getDb } = await import("../src/lib/db");
  return getDb();
}

/** One FTS chunk plus its rowid side-index row, the way db-learning writes them. */
async function insertChunk(hash: string, symbol: string, source: string, accession: string, text: string): Promise<number> {
  const info = (await db()).prepare(`
    INSERT INTO document_chunks_fts (content_hash, symbol, source, accession, text) VALUES (?, ?, ?, ?, ?)
  `).run(hash, symbol, source, accession, text);
  const rowid = Number(info.lastInsertRowid);
  (await db()).prepare(`
    INSERT INTO document_chunks_fts_index (content_hash, symbol, source, accession, fts_rowid) VALUES (?, ?, ?, ?, ?)
  `).run(hash, symbol, source, accession, rowid);
  return rowid;
}

async function insertOccurrence(input: {
  id: string; hash: string; symbol: string; source?: string; accession: string; section?: string;
  /** The census only reads occurrences whose commit is committed and is the document head, so
   *  the fixture seeds one commit and one head per occurrence (ST-4696). */
  commit?: string;
  live?: boolean;
}): Promise<void> {
  const now = new Date().toISOString();
  const database = await db();
  const source = input.source ?? "sec-edgar";
  const commit = input.commit ?? `vcommit:test:${input.id}`;
  if (input.live !== false) {
    database.prepare(`
      INSERT OR REPLACE INTO vector_ingest_commits (
        id, tenant_scope, user_id, source, accession, document_key, content_version,
        retrieval_metadata_version, parser_revision, embed_revision, expected_vectors,
        vector_namespace, state, created_at, updated_at, committed_at
      ) VALUES (?, 'shared:operator', 'local', ?, ?, ?, 'cv-1', 'rmv-1', 'parser-v1',
        'v4-baai-bge-m3', 1, 'managed', 'committed', ?, ?, ?)
    `).run(commit, source, input.accession, input.accession, now, now, now);
    database.prepare(`
      INSERT OR REPLACE INTO vector_document_heads (tenant_scope, source, accession, commit_id, updated_at)
      VALUES ('shared:operator', ?, ?, ?, ?)
    `).run(source, input.accession, commit, now);
  }
  database.prepare(`
    INSERT INTO chunk_occurrences (
      vector_id, content_hash, symbol, source, accession, sequence, document_name, section,
      ordinal, accepted_at, created_at, tenant_scope, commit_id, receipt_state
    ) VALUES (?, ?, ?, ?, ?, 0, 'doc.htm', ?, 0, ?, ?, 'shared:operator', ?, 'committed')
  `).run(
    input.id, input.hash, input.symbol, source, input.accession,
    input.section ?? "body", now, now, commit
  );
}

function row(partial: { id: string; text?: string; metadata?: Record<string, unknown> }): {
  id: string;
  text?: string;
  metadata: Record<string, unknown>;
} {
  return { id: partial.id, text: partial.text, metadata: partial.metadata ?? {} };
}

async function insertFiling(accession: string, form: string): Promise<void> {
  const now = new Date().toISOString();
  (await db()).prepare(`
    INSERT INTO sec_filings (accession, cik, ticker, form, filed_at, accepted_at, created_at, updated_at)
    VALUES (?, '0000000000', 'TST', ?, ?, ?, ?, ?)
  `).run(accession, form, now, now, now, now);
}

/** The census query as it ran before ST-4691: the classification oracle. */
async function legacyInventory(limit: number): Promise<Map<string, { text: string | null; form: string | null }>> {
  const rows = (await db()).prepare(`
    SELECT o.vector_id AS id, f.text AS text, sf.form AS form
    FROM chunk_occurrences o
    JOIN vector_ingest_commits c ON c.id = o.commit_id
    JOIN vector_document_heads h
      ON h.commit_id = c.id
      AND h.tenant_scope = c.tenant_scope
      AND h.source = c.source
      AND h.accession = c.document_key
    LEFT JOIN document_chunks_fts f
      ON f.content_hash = o.content_hash
      AND f.symbol = o.symbol
      AND f.source = o.source
    LEFT JOIN sec_filings sf
      ON sf.accession = o.accession
      OR o.accession GLOB ('*:' || sf.accession || ':*')
      OR o.accession GLOB (sf.accession || ':*')
    WHERE c.state = 'committed'
      AND o.receipt_state IN ('pending', 'committed')
      AND o.source IN ('sec-edgar', 'sec-8k')
    LIMIT ?
  `).all(limit) as Array<{ id: string; text: string | null; form: string | null }>;
  const byId = new Map<string, { text: string | null; form: string | null }>();
  for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, { text: row.text, form: row.form });
  return byId;
}

beforeEach(async () => {
  const database = await db();
  for (const table of [
    "chunk_occurrences", "document_chunks_fts_index", "document_chunks_fts", "sec_filings",
    "document_abstracts", "sec_artifacts", "earningscalls_transcripts",
    "vector_document_heads", "vector_ingest_commits"
  ]) {
    database.prepare(`DELETE FROM ${table}`).run();
  }
});

async function seedCensus(): Promise<void> {
  await insertFiling(FORM_4, "4");
  await insertFiling(FORM_10K, "10-K");
  await insertFiling(FORM_10Q, "10-Q");
  await insertChunk("h1", "INSIDER", "sec-edgar", FORM_4, HTML_TEXT);
  await insertChunk("h3", "AMD", "sec-edgar", `${FORM_10K}:1:amd-20250628.htm`, BODY_TEXT);
  await insertChunk("h6", "AMD", "sec-edgar", `${FORM_10K}:2:amd-20250628.htm`, EXHIBIT_TEXT);
  await insertChunk("h6", "AMD", "sec-edgar", `${FORM_10K}:3:amd-20250628.htm`, EXHIBIT_TEXT);
  await insertChunk("h5", "NVDA", "sec-edgar", FORM_10Q, BODY_TEXT);

  await insertOccurrence({
    id: "f4-html", hash: "h1", symbol: "INSIDER", accession: FORM_4, commit: "vcommit:test:form4"
  });
  await insertOccurrence({
    id: "f4-html-notext", hash: "h2", symbol: "INSIDER", accession: FORM_4, commit: "vcommit:test:form4"
  });
  await insertOccurrence({
    id: "10k-colon", hash: "h3", symbol: "AMD", accession: `${FORM_10K}:1:amd-20250628.htm`,
    section: "7. Management's Discussion and Analysis"
  });
  await insertOccurrence({ id: "10k-trailing", hash: "h5", symbol: "NVDA", accession: `sec-edgar:${FORM_10Q}` });
  await insertOccurrence({ id: "10k-unknown-filing", hash: "h5", symbol: "NVDA", accession: "0000007777-26-000001" });
  await insertOccurrence({ id: "10k-shared-hash", hash: "h6", symbol: "AMD", accession: `${FORM_10K}:2:amd-20250628.htm` });
  await insertOccurrence({ id: "other-source", hash: "h3", symbol: "AMD", source: "earningscalls-dev", accession: FORM_10K });

  // Two side-index rows for one chunk triple. The first (by key) is left behind after FTS5
  // reused its rowid for a different chunk; the second still owns the chunk.
  const otherChunk = await insertChunk("h9", "AMD", "sec-edgar", FORM_10K, EXHIBIT_TEXT);
  (await db()).prepare(`
    INSERT INTO document_chunks_fts_index (content_hash, symbol, source, accession, fts_rowid)
    VALUES ('h5', 'STALE', 'sec-edgar', ?, ?)
  `).run(FORM_10K, otherChunk);
  await insertChunk("h5", "STALE", "sec-edgar", "zzz-live-copy.htm", BODY_TEXT);
  await insertOccurrence({ id: "stale-rowid", hash: "h5", symbol: "STALE", accession: FORM_10K });
}

describe("inventoryPruneCandidatesFromLocal (ST-4691)", () => {
  it("classifies exactly what the former join classified", async () => {
    await seedCensus();
    const { inventoryPruneCandidatesFromLocal } = await import("../src/lib/rag/operational-index-prune");
    const inventory = inventoryPruneCandidatesFromLocal();
    const legacy = await legacyInventory(20_000);

    // The two FORM 4 chunks share one document (one commit, one head), so both are live.
    expect(legacy.size).toBe(7);
    expect(inventory.map((row) => row.id).sort()).toEqual([...legacy.keys()].sort());
    for (const row of inventory) {
      const before = legacy.get(row.id);
      expect(before, row.id).toBeDefined();
      expect(row.text ?? null, row.id).toBe(before?.text ?? null);
      expect(row.metadata.doc_type, row.id).toBe((before?.form ?? "").toLowerCase());
    }
    // One row per occurrence: the former join repeated an occurrence whose chunk text was
    // mirrored under two accessions.
    expect(new Set(inventory.map((row) => row.id)).size).toBe(inventory.length);
    expect(inventory.find((row) => row.id === "10k-shared-hash")?.text).toBe(EXHIBIT_TEXT);
    expect(inventory.find((row) => row.id === "other-source")).toBeUndefined();
  });

  it("covers the live generations only (ST-4696)", async () => {
    await seedCensus();
    // A superseded generation (its commit is not the document head) is not part of the
    // census: the provider no longer serves it.
    await insertOccurrence({
      id: "superseded-gen", hash: "h3", symbol: "AMD", accession: "0000006666-26-000001",
      commit: "vcommit:test:superseded", live: false
    });
    const { inventoryPruneCandidatesFromLocal, countLivePruneCandidates } = await import(
      "../src/lib/rag/operational-index-prune"
    );
    const inventory = inventoryPruneCandidatesFromLocal();
    expect(inventory.find((row) => row.id === "superseded-gen")).toBeUndefined();
    expect(countLivePruneCandidates()).toBe(inventory.length);
  });

  it("keeps a row whose text cannot be resolved instead of calling it junk (ST-4696)", async () => {
    await seedCensus();
    const { inventoryPruneCandidatesFromLocal, planOperationalIndexPrune } = await import(
      "../src/lib/rag/operational-index-prune"
    );
    const inventory = inventoryPruneCandidatesFromLocal();
    const plan = planOperationalIndexPrune(inventory, () => false);
    const unresolved = plan.decisions.filter((decision) => decision.reason === "keep-unresolved-text");
    expect(unresolved.length).toBeGreaterThan(0);
    // A missing local mirror is never a delete.
    for (const decision of unresolved) expect(decision.action).toBe("keep");
    expect(plan.deleteIds).not.toContain(unresolved[0]?.id);
  });

  it("resolves text through the rowid side index and form by filing accession", async () => {
    await seedCensus();
    const { inventoryPruneCandidatesFromLocal } = await import("../src/lib/rag/operational-index-prune");
    const byId = new Map(inventoryPruneCandidatesFromLocal().map((row) => [row.id, row]));

    expect(byId.get("f4-html")).toMatchObject({ text: HTML_TEXT, metadata: { doc_type: "4", accession: FORM_4 } });
    // The occurrence whose chunk text was never mirrored locally: no text, and the census
    // reports it as unresolved rather than as an empty chunk (ST-4696).
    expect(byId.get("f4-html-notext")).toMatchObject({ metadata: { doc_type: "4" } });
    expect(byId.get("f4-html-notext")?.text).toBeUndefined();
    expect(byId.get("10k-colon")).toMatchObject({ text: BODY_TEXT, metadata: { doc_type: "10-k" } });
    // The filing accession ends a multi-part key: the GLOB shapes never matched that, and the
    // census still does not.
    expect(byId.get("10k-trailing")?.metadata.doc_type).toBe("");
    expect(byId.get("10k-unknown-filing")?.metadata.doc_type).toBe("");
    // The first index rowid belongs to another chunk: its text is never read, and the live
    // row behind the second one is.
    expect(byId.get("stale-rowid")?.text).toBe(BODY_TEXT);
  });

  it("reads no text from an index row whose chunk is gone", async () => {
    const database = await db();
    await insertFiling(FORM_10K, "10-K");
    const otherChunk = await insertChunk("h9", "AMD", "sec-edgar", FORM_10K, EXHIBIT_TEXT);
    database.prepare(`
      INSERT INTO document_chunks_fts_index (content_hash, symbol, source, accession, fts_rowid)
      VALUES ('h5', 'NVDA', 'sec-edgar', ?, ?)
    `).run(FORM_10K, otherChunk);
    await insertOccurrence({ id: "stale-only", hash: "h5", symbol: "NVDA", accession: FORM_10K });

    const { inventoryPruneCandidatesFromLocal } = await import("../src/lib/rag/operational-index-prune");
    expect(inventoryPruneCandidatesFromLocal().find((row) => row.id === "stale-only")?.text).toBeUndefined();
  });

  it("honors the row limit", async () => {
    await seedCensus();
    const { inventoryPruneCandidatesFromLocal } = await import("../src/lib/rag/operational-index-prune");
    expect(inventoryPruneCandidatesFromLocal(3)).toHaveLength(3);
  });

  it("keeps the census a dry run that audits its counts", async () => {
    await seedCensus();
    const { applyOperationalIndexPrune } = await import("../src/lib/rag/operational-index-prune");
    const plan = await applyOperationalIndexPrune({ dryRun: true });
    expect(plan.dryRun).toBe(true);
    expect(plan.deleted).toBe(0);
    expect(plan.keepIds.length + plan.deleteIds.length).toBe(7);
    expect(plan.counts["raw-html"]).toBe(1);
    expect((await db()).prepare(
      "SELECT COUNT(*) AS n FROM audit_events WHERE kind = 'operational_index_prune'"
    ).get()).toEqual({ n: 1 });
  });
});

describe("buildLocalFilingCopyLookup (ST-4691)", () => {
  const EXACT = "0000001111-26-000001";
  const LEADING = "0000002222-26-000002";
  const MIDDLE = "0000003333-26-000003";
  const TRAILING = "0000004444-26-000004";
  const ABSTRACT_ONLY = "0000005555-26-000005";
  const ARTIFACT_ONLY = "0000006666-26-000006";
  const TRANSCRIPT_ONLY = "0000007777-26-000007";
  const NOWHERE = "0000008888-26-000008";
  const STALE_INDEX_ONLY = "0000009999-26-000009";
  const COLON_VALUE = "evt:42";

  beforeEach(async () => {
    const database = await db();
    const now = new Date().toISOString();
    await insertChunk("c1", "AAA", "sec-edgar", EXACT, BODY_TEXT);
    await insertChunk("c2", "BBB", "sec-edgar", `${LEADING}:1:bbb-20250630.htm`, BODY_TEXT);
    await insertChunk("c3", "CCC", "sec-edgar", `sec-edgar:${MIDDLE}:body`, BODY_TEXT);
    await insertChunk("c4", "DDD", "sec-edgar", `sec-edgar:${TRAILING}`, BODY_TEXT);
    database.prepare(`
      INSERT INTO document_abstracts (
        id, source_type, ticker, accession_or_event_id, headline, summary_text, source_chunk_ids,
        created_at, model_used
      ) VALUES ('abs-1', 'sec-edgar', 'EEE', ?, 'Headline', 'Summary text for the filing.', '[]', ?, 'test')
    `).run(ABSTRACT_ONLY, now);
    database.prepare(`
      INSERT INTO sec_artifacts (accession, sequence, document_name, sha256, type, byte_count, raw_uri, parser_version, created_at)
      VALUES (?, 1, 'filing.htm', 'sha', '10-k', 10, 'memory://filing.htm', 'v1', ?)
    `).run(ARTIFACT_ONLY, now);
    database.prepare(`
      INSERT INTO earningscalls_transcripts (symbol, fiscal_year, fiscal_quarter, content, fetched_at, source_meta, plaintext_length)
      VALUES ('FFF', 2026, 2, ?, ?, ?, 500)
    `).run("Call transcript body.".repeat(30), now, `provider:earningscalls id=42 accession=${TRANSCRIPT_ONLY}`);
    // Below the plaintext floor: a transcript too short to count as a copy.
    database.prepare(`
      INSERT INTO earningscalls_transcripts (symbol, fiscal_year, fiscal_quarter, content, fetched_at, source_meta, plaintext_length)
      VALUES ('GGG', 2026, 2, 'short', ?, ?, 10)
    `).run(now, `provider:earningscalls accession=${NOWHERE}`);
    // A side-index row whose chunk is gone. It is not a copy: in the planner this answer
    // licenses a DELETE.
    database.prepare(`
      INSERT INTO document_chunks_fts_index (content_hash, symbol, source, accession, fts_rowid)
      VALUES ('h-stale', 'III', 'sec-edgar', ?, 999999)
    `).run(STALE_INDEX_ONLY);
    await insertChunk("c5", "JJJ", "sec-edgar", `sec:${COLON_VALUE}:body`, BODY_TEXT);
  });

  it("agrees with hasLocalFilingCopy across every source and accession shape", async () => {
    const { buildLocalFilingCopyLookup } = await import("../src/lib/rag/operational-index-prune");
    const { hasLocalFilingCopy } = await import("../src/lib/rag/persist-local-complete");
    const candidates = [
      EXACT, LEADING, MIDDLE, TRAILING, ABSTRACT_ONLY, ARTIFACT_ONLY, TRANSCRIPT_ONLY, NOWHERE,
      STALE_INDEX_ONLY, COLON_VALUE
    ];
    const hasCopy = buildLocalFilingCopyLookup(candidates);
    for (const candidate of candidates) {
      expect(hasCopy(candidate), candidate).toBe(hasLocalFilingCopy(candidate));
    }
    expect(hasCopy(EXACT)).toBe(true);
    expect(hasCopy(LEADING)).toBe(true);
    expect(hasCopy(MIDDLE)).toBe(true);
    expect(hasCopy(TRAILING)).toBe(false);
    expect(hasCopy(ABSTRACT_ONLY)).toBe(true);
    expect(hasCopy(ARTIFACT_ONLY)).toBe(true);
    expect(hasCopy(TRANSCRIPT_ONLY)).toBe(true);
    expect(hasCopy(NOWHERE)).toBe(false);
    expect(hasCopy(STALE_INDEX_ONLY)).toBe(false);
    expect(hasCopy(COLON_VALUE)).toBe(true);
    // The planner hands over whatever accessionOfVector pinned, in either shape.
    expect(hasCopy(`sec-edgar:${LEADING}:body`)).toBe(true);
    expect(hasCopy(`${TRAILING}:1:x.htm`)).toBe(false);
  });

  it("answers false for everything when the census has no accessions", async () => {
    const { buildLocalFilingCopyLookup } = await import("../src/lib/rag/operational-index-prune");
    const hasCopy = buildLocalFilingCopyLookup([]);
    expect(hasCopy(EXACT)).toBe(false);
  });

  it("is what the planner consults, so a low-value only-copy is still kept", async () => {
    const { applyOperationalIndexPrune } = await import("../src/lib/rag/operational-index-prune");
    await insertFiling(NOWHERE, "10-K");
    await insertFiling(ABSTRACT_ONLY, "10-K");
    // Chunk text has to resolve for the section rules to run: no text reads as junk, which is
    // deleted without ever asking for a local copy. The text resolves through the content hash,
    // so it can be mirrored under another accession than the occurrence's.
    await insertChunk("h-low-1", "HHH", "sec-edgar", `${FORM_10K}:9:other.htm`, EXHIBIT_TEXT);
    await insertChunk("h-low-2", "HHH", "sec-edgar", `${FORM_10K}:9:other.htm`, EXHIBIT_TEXT + " As to subsidiary.");
    await insertOccurrence({ id: "only-exhibit", hash: "h-low-1", symbol: "HHH", accession: NOWHERE, section: "15. Exhibits" });
    await insertOccurrence({ id: "copy-exhibit", hash: "h-low-2", symbol: "HHH", accession: ABSTRACT_ONLY, section: "15. Exhibits" });
    const plan = await applyOperationalIndexPrune({ dryRun: true });
    const reasonOf = (id: string) => plan.decisions.find((decision) => decision.id === id)?.reason;
    expect(reasonOf("only-exhibit")).toBe("keep-only-copy");
    expect(reasonOf("copy-exhibit")).toBe("low-value");
  });
});

describe("applyOperationalIndexPrune (ST-4696)", () => {
  it("keeps an unresolved row out of the content-hash deduplication (ST-4696)", async () => {
    const { planOperationalIndexPrune } = await import("../src/lib/rag/operational-index-prune");
    const unresolved = row({
      id: "unreadable",
      metadata: { doc_type: "10-k", accession: "0000001111-26-000001", content_hash: "shared-hash" }
    });
    const readable = row({
      id: "readable",
      text: BODY_TEXT,
      metadata: { doc_type: "10-k", accession: "0000001111-26-000002", content_hash: "shared-hash" }
    });
    const plan = planOperationalIndexPrune([unresolved, readable], () => true);
    const reasonOf = (id: string) => plan.decisions.find((decision) => decision.id === id)?.reason;
    // The unreadable row never vouches for the readable one, and it is never deleted as a
    // duplicate of a copy nobody could read.
    expect(reasonOf("unreadable")).toBe("keep-unresolved-text");
    expect(reasonOf("readable")).toBe("keep-useful-body");
    expect(plan.deleteIds).toEqual([]);
  });

  it("deletes only the ids the provider still serves (ST-4696)", async () => {
    const { applyOperationalIndexPrune } = await import("../src/lib/rag/operational-index-prune");
    const html = row({
      id: "live-html",
      text: HTML_TEXT,
      metadata: { doc_type: "4", accession: "0000009999-26-000001" }
    });
    const gone = row({
      id: "already-gone",
      text: HTML_TEXT,
      metadata: { doc_type: "4", accession: "0000009999-26-000002" }
    });
    const existing = new Set(["live-html"]);
    const deletedIds: string[] = [];
    const outcome = await applyOperationalIndexPrune({
      dryRun: false,
      confirm: PRUNE_CONFIRM_TOKEN,
      rows: [html, gone],
      existingIds: async (ids) => ids.filter((id) => existing.has(id)),
      deleteIds: async (ids) => {
        deletedIds.push(...ids);
        return ids.length;
      }
    });
    expect(deletedIds).toEqual(["live-html"]);
    expect(outcome.deleted).toBe(1);
    expect(outcome.absentIds).toEqual(["already-gone"]);
    expect(outcome.dryRun).toBe(false);
  });

  it("refuses a live delete without the confirm token, before touching the provider (ST-4696)", async () => {
    const { applyOperationalIndexPrune } = await import("../src/lib/rag/operational-index-prune");
    let providerCalled = false;
    await expect(
      applyOperationalIndexPrune({
        dryRun: false,
        confirm: "nope",
        rows: [row({ id: "x", text: HTML_TEXT, metadata: { doc_type: "4" } })],
        existingIds: async () => {
          providerCalled = true;
          return [];
        },
        deleteIds: async () => 0
      })
    ).rejects.toThrow(PRUNE_CONFIRM_TOKEN);
    expect(providerCalled).toBe(false);
  });
});


