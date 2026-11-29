// Receipt-safe prune of junk / raw-HTML / duplicate / low-value Pinecone vectors.
// Never deletes experience-memory, lessons, or useful full-body vectors that are
// the only copy of that document.  Dry-run by default.

import { audit, getDb } from "../db";
import { pinBareSecAccession } from "./persist-local-complete";
import {
  bareSecAccession,
  isDoNotTouchDocType,
  isProcessedDocType,
  itemCodeOfChunk,
  parseItemCodeFromSection
} from "./pinecone-write-class";

export const PRUNE_CONFIRM_TOKEN = "prune-operational-junk";

export type PruneReason =
  | "raw-html"
  | "duplicate"
  | "low-value"
  | "junk"
  | "keep-do-not-touch"
  | "keep-processed"
  | "keep-signal"
  | "keep-useful-body"
  | "keep-only-copy";

export interface OperationalVectorRow {
  id: string;
  text?: string;
  metadata: Record<string, unknown>;
}

export interface PruneDecision {
  id: string;
  action: "delete" | "keep";
  reason: PruneReason;
  accession: string | null;
  docType: string;
}

export interface OperationalPrunePlan {
  deleteIds: string[];
  keepIds: string[];
  decisions: PruneDecision[];
  counts: Record<PruneReason, number>;
}

const LOW_VALUE_SECTION =
  /\b(exhibit\s+\d+|signatures?|certifications?|index to (?:consolidated )?financial|xml document)\b/i;

export function looksLikeRawHtml(text: string | undefined): boolean {
  const sample = String(text ?? "").slice(0, 4_000);
  if (!sample.trim()) return false;
  if (/<!DOCTYPE\s+html/i.test(sample) || /<html[\s>]/i.test(sample)) return true;
  if (/xmlns:ix=|<xbrl[\s>]|<ix:nonNumeric/i.test(sample)) return true;
  const tags = sample.match(/<\/?[a-zA-Z][^>]{0,80}>/g) ?? [];
  if (tags.length < 8) return false;
  const tagChars = tags.join("").length;
  return tagChars / sample.length > 0.12;
}

export function isLowValueSection(section: string | undefined, itemCode?: string): boolean {
  const code = (itemCode || parseItemCodeFromSection(section)).trim().toLowerCase();
  if (code === "8" || code === "15" || code === "operator" || code === "0") return true;
  const hay = `${section ?? ""} ${itemCode ?? ""}`;
  return LOW_VALUE_SECTION.test(hay);
}

export function isJunkText(text: string | undefined): boolean {
  const cleaned = String(text ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length < 40) return true;
  if (/^(page \d+ of \d+|table of contents)$/i.test(cleaned)) return true;
  return false;
}

export function accessionOfVector(row: OperationalVectorRow): string | null {
  const meta = row.metadata;
  const candidates = [
    meta.accession,
    meta.doc_id,
    meta.document_key,
    row.id
  ];
  for (const value of candidates) {
    const bare = bareSecAccession(String(value ?? ""));
    if (bare) return bare;
  }
  const raw = String(meta.accession ?? meta.doc_id ?? "").trim();
  return raw || null;
}

export function classifyOperationalVector(row: OperationalVectorRow): {
  action: "delete" | "keep";
  reason: Exclude<PruneReason, "duplicate" | "keep-only-copy">;
} {
  const docType = String(row.metadata.doc_type ?? "").trim().toLowerCase();
  if (isDoNotTouchDocType(docType)) {
    return { action: "keep", reason: "keep-do-not-touch" };
  }
  if (isProcessedDocType(docType)) {
    return { action: "keep", reason: "keep-processed" };
  }
  const text = row.text ?? String(row.metadata.text ?? row.metadata.parent_text ?? "");
  if (looksLikeRawHtml(text)) {
    return { action: "delete", reason: "raw-html" };
  }
  if (isJunkText(text)) {
    return { action: "delete", reason: "junk" };
  }
  const section = String(row.metadata.section ?? "");
  const itemCode = itemCodeOfChunk({
    itemCode: typeof row.metadata.itemCode === "string" ? row.metadata.itemCode : undefined,
    section
  });
  const documentKey = String(row.metadata.document_key ?? row.metadata.doc_id ?? row.id);
  if (documentKey.includes(":section:")) {
    return { action: "keep", reason: "keep-signal" };
  }
  if (isLowValueSection(section, itemCode)) {
    return { action: "delete", reason: "low-value" };
  }
  return { action: "keep", reason: "keep-useful-body" };
}

function emptyCounts(): Record<PruneReason, number> {
  return {
    "raw-html": 0,
    duplicate: 0,
    "low-value": 0,
    junk: 0,
    "keep-do-not-touch": 0,
    "keep-processed": 0,
    "keep-signal": 0,
    "keep-useful-body": 0,
    "keep-only-copy": 0
  };
}

export function planOperationalIndexPrune(
  rows: readonly OperationalVectorRow[],
  localCopy?: (accession: string) => boolean
): OperationalPrunePlan {
  const hasCopy = localCopy ?? buildLocalFilingCopyLookup(
    rows.map((row) => accessionOfVector(row) ?? "")
  );
  const decisions: PruneDecision[] = [];
  const seenHash = new Map<string, string>();

  for (const row of rows) {
    const first = classifyOperationalVector(row);
    const accession = accessionOfVector(row);
    const docType = String(row.metadata.doc_type ?? "").trim().toLowerCase();
    const hash = String(row.metadata.content_hash ?? "").trim();
    if (first.action === "keep" && hash) {
      const prior = seenHash.get(hash);
      if (prior) {
        decisions.push({
          id: row.id,
          action: "delete",
          reason: "duplicate",
          accession,
          docType
        });
        continue;
      }
      seenHash.set(hash, row.id);
    }
    decisions.push({
      id: row.id,
      action: first.action,
      reason: first.reason,
      accession,
      docType
    });
  }

  const usefulByAccession = new Map<string, number>();
  for (const decision of decisions) {
    if (!decision.accession) continue;
    if (decision.action === "keep" && (
      decision.reason === "keep-useful-body" ||
      decision.reason === "keep-processed" ||
      decision.reason === "keep-signal"
    )) {
      usefulByAccession.set(decision.accession, (usefulByAccession.get(decision.accession) ?? 0) + 1);
    }
  }

  for (const decision of decisions) {
    if (decision.action !== "delete") continue;
    if (decision.reason === "raw-html" || decision.reason === "junk" || decision.reason === "duplicate") {
      continue;
    }
    if (decision.reason !== "low-value") continue;
    const accession = decision.accession;
    if (!accession) {
      decision.action = "keep";
      decision.reason = "keep-only-copy";
      continue;
    }
    const useful = usefulByAccession.get(accession) ?? 0;
    if (useful === 0 && !hasCopy(accession)) {
      decision.action = "keep";
      decision.reason = "keep-only-copy";
    }
  }

  const counts = emptyCounts();
  const deleteIds: string[] = [];
  const keepIds: string[] = [];
  for (const decision of decisions) {
    counts[decision.reason] += 1;
    if (decision.action === "delete") deleteIds.push(decision.id);
    else keepIds.push(decision.id);
  }

  return { deleteIds, keepIds, decisions, counts };
}

interface PruneOccurrenceRow {
  id: string;
  accession: string;
  section: string;
  content_hash: string;
  symbol: string;
  source: string;
}

// `document_chunks_fts` is an FTS5 virtual table: it answers MATCH and rowid lookups, and any
// other predicate is a scan of every chunk (7.6M rows in production). The census used to JOIN it
// and `sec_filings` (OR + GLOB) from `chunk_occurrences`, which is one full scan of each per
// occurrence row: the 2026-11-29 OD-7 dry run read 1.3 TB in 21 minutes without reaching 20,000
// rows (ST-4691). Both lookups below are keyed instead.

/**
 * Chunk text for an occurrence, through the FTS rowid side index. The side index is keyed on
 * (content_hash, symbol, source, accession), so the former join's three-column match is a
 * primary-key prefix. The live row is re-checked: FTS5 reuses rowids after a DELETE, and a stale
 * index row must read as "no text", never as another chunk's text.
 */
function occurrenceTextLookup(db: ReturnType<typeof getDb>): (row: PruneOccurrenceRow) => string | null {
  const indexed = db.prepare(`
    SELECT fts_rowid
    FROM document_chunks_fts_index
    WHERE content_hash = ? AND symbol = ? AND source = ?
    LIMIT 1
  `);
  const chunk = db.prepare(`
    SELECT text, content_hash, symbol, source
    FROM document_chunks_fts
    WHERE rowid = ?
  `);
  return (row) => {
    const hit = indexed.get(row.content_hash, row.symbol, row.source) as { fts_rowid: number } | undefined;
    if (!hit) return null;
    const live = chunk.get(hit.fts_rowid) as
      | { text: string | null; content_hash: string; symbol: string; source: string }
      | undefined;
    if (!live || live.content_hash !== row.content_hash || live.symbol !== row.symbol || live.source !== row.source) {
      return null;
    }
    return live.text ?? null;
  };
}

/**
 * `sec_filings.form` for an occurrence accession. The bare accession is the table's primary
 * key, so look up each colon segment. Which segments qualify mirrors the former GLOB shapes
 * exactly: the whole string, a leading segment, or a middle one. A filing accession that ends a
 * multi-part key (`source:accession`) was never matched by those shapes and still is not.
 */
function filingFormLookup(db: ReturnType<typeof getDb>): (accession: string) => string | null {
  const byAccession = db.prepare("SELECT form FROM sec_filings WHERE accession = ?");
  return (accession) => {
    const segments = accession.split(":");
    for (let index = 0; index < segments.length; index += 1) {
      if (index > 0 && index === segments.length - 1) break;
      const row = byAccession.get(segments[index]) as { form: string } | undefined;
      if (row) return row.form;
    }
    return null;
  };
}

/**
 * `hasLocalFilingCopy` for a whole census in a handful of set-based reads. The per-call form
 * scans the full FTS table once per accession, which is hours at census size. Same four sources
 * and the same three FTS accession shapes; the shapes come from the rowid side index (a narrow
 * B-tree) rather than the virtual table. A side-index row whose FTS row is gone can only answer
 * "has a copy", which keeps a vector: the safe direction. Resolved on first use, so a census
 * with nothing to check never pays for the reads.
 */
export function buildLocalFilingCopyLookup(
  accessions: Iterable<string>
): (accession: string) => boolean {
  let resolved: ((accession: string) => boolean) | undefined;
  return (accession) => {
    resolved ??= resolveLocalFilingCopies(accessions);
    return resolved(accession);
  };
}

function resolveLocalFilingCopies(accessions: Iterable<string>): (accession: string) => boolean {
  const db = getDb();
  const wanted = new Set<string>();
  for (const value of accessions) {
    const bare = pinBareSecAccession(value);
    if (bare) wanted.add(bare);
  }
  const found = new Set<string>();
  if (wanted.size === 0) return () => false;

  const whole = new Set<string>();
  const leading = new Set<string>();
  const middle = new Set<string>();
  for (const row of db.prepare("SELECT DISTINCT symbol, source, accession FROM document_chunks_fts_index").iterate()) {
    const accession = String((row as { accession: unknown }).accession ?? "");
    if (!accession) continue;
    whole.add(accession);
    const segments = accession.split(":");
    for (let index = 0; index < segments.length; index += 1) {
      if (index === 0 && segments.length > 1) leading.add(segments[index]);
      else if (index > 0 && index < segments.length - 1) middle.add(segments[index]);
    }
  }
  for (const bare of wanted) {
    // A wanted value that is not a bare SEC accession can itself hold colons, where the GLOB
    // shapes matched substrings rather than segments.
    const literal = bare.includes(":")
      ? [...whole].some((value) => value === bare || value.startsWith(`${bare}:`) || value.includes(`:${bare}:`))
      : false;
    if (literal || whole.has(bare) || leading.has(bare) || middle.has(bare)) found.add(bare);
  }

  const remaining = () => [...wanted].filter((bare) => !found.has(bare));
  const markMatches = (sql: (placeholders: string) => string, batch = 500): void => {
    let pending = remaining();
    while (pending.length > 0) {
      const slice = pending.slice(0, batch);
      const rows = db.prepare(sql(slice.map(() => "?").join(", "))).all(...slice) as Array<{ value: unknown }>;
      for (const row of rows) {
        const value = String(row.value ?? "");
        if (wanted.has(value)) found.add(value);
      }
      pending = pending.slice(batch);
    }
  };
  try {
    // abstracts table may be absent in very old test DBs
    markMatches((placeholders) => `
      SELECT DISTINCT accession_or_event_id AS value FROM document_abstracts
      WHERE accession_or_event_id IN (${placeholders})
    `);
  } catch {
    // optional source
  }
  try {
    // artifacts table may be absent
    markMatches((placeholders) => `
      SELECT DISTINCT accession AS value FROM sec_artifacts
      WHERE accession IN (${placeholders})
    `);
  } catch {
    // optional source
  }
  try {
    // transcript cache may be absent. LIKE is case-insensitive for ASCII, so the substring
    // test is too.
    const pending = remaining();
    if (pending.length > 0) {
      const rows = db.prepare(`
        SELECT lower(symbol) AS symbol, source_meta
        FROM earningscalls_transcripts
        WHERE content IS NOT NULL
          AND (
            plaintext_length > 80
            OR (plaintext_length IS NULL AND length(content) > 80)
          )
      `).all() as Array<{ symbol: string | null; source_meta: string | null }>;
      for (const bare of pending) {
        const needle = bare.toLowerCase();
        const hit = rows.some(
          (row) => row.symbol === needle || String(row.source_meta ?? "").toLowerCase().includes(needle)
        );
        if (hit) found.add(bare);
      }
    }
  } catch {
    // optional source
  }

  return (accession) => found.has(pinBareSecAccession(accession));
}

export function inventoryPruneCandidatesFromLocal(limit = 20_000): OperationalVectorRow[] {
  const db = getDb();
  const occurrences = db.prepare(`
    SELECT
      o.vector_id AS id,
      o.accession AS accession,
      o.section AS section,
      o.content_hash AS content_hash,
      o.symbol AS symbol,
      o.source AS source
    FROM chunk_occurrences o
    WHERE o.source IN ('sec-edgar', 'sec-8k')
    LIMIT ?
  `).all(limit) as PruneOccurrenceRow[];
  const textOf = occurrenceTextLookup(db);
  const formOf = filingFormLookup(db);
  return occurrences.map((row) => ({
    id: row.id,
    text: textOf(row) ?? undefined,
    metadata: {
      accession: row.accession,
      section: row.section,
      content_hash: row.content_hash,
      source: row.source,
      doc_type: (formOf(row.accession) ?? "").toLowerCase()
    }
  }));
}

export async function applyOperationalIndexPrune(options: {
  dryRun?: boolean;
  confirm?: string;
  rows?: OperationalVectorRow[];
  userId?: string;
  deleteIds?: (ids: string[]) => Promise<number>;
}): Promise<OperationalPrunePlan & { deleted: number; dryRun: boolean }> {
  const dryRun = options.dryRun !== false;
  const rows = options.rows ?? inventoryPruneCandidatesFromLocal();
  const plan = planOperationalIndexPrune(rows);
  if (dryRun || plan.deleteIds.length === 0) {
    audit("operational_index_prune", {
      dryRun: true,
      deleteCount: plan.deleteIds.length,
      keepCount: plan.keepIds.length,
      counts: plan.counts
    });
    return { ...plan, deleted: 0, dryRun: true };
  }
  if (options.confirm !== PRUNE_CONFIRM_TOKEN) {
    throw new Error(`Refusing live prune: confirm must be ${PRUNE_CONFIRM_TOKEN}`);
  }
  const deleted = options.deleteIds
    ? await options.deleteIds(plan.deleteIds)
    : 0;
  audit("operational_index_prune", {
    dryRun: false,
    deleteCount: plan.deleteIds.length,
    deleted,
    keepCount: plan.keepIds.length,
    counts: plan.counts
  });
  return { ...plan, deleted, dryRun: false };
}
