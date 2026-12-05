// embed-rev-backfill.ts — ST-4682 (OD-6, owner 2026-11-24): planner + bounded resumable driver for
// re-embedding the corpus population whose embeddingText changed when ST-4664 added the structured
// `[TICKER | FORM PERIOD | SECTION]` header to every `storeDocument` filing/transcript chunk.
//
// Why a revision bump needs a backfill at all: the bump (vector-db.ts `MANAGED_CONTEXT_EMBED_REV`
// = 4) makes the new header-bearing text the CURRENT managed space, and `storeDocument`'s
// committed-receipt reuse (`reusedCommitted` short-circuit, keyed by a commit id that embeds the
// embedding-space revision) naturally stops matching pre-header commits — but only once a document
// is touched again by live ingestion. This module counts the stale rows ahead of time (dry-run,
// DB-only, NO network) and drives the re-embed in bounded slices through the EXISTING embed path
// (`runCorpusReembedAwaited` → per-candidate `storeDocument`/`storeContexts`, with all of its
// ledger receipts, daily budget fuses, and batch pacing intact — this module adds no second
// write path).
//
// Safety properties:
//   - Dry-run by default. The plan reads only the local SQLite ledger (vector_ingest_commits);
//     it never opens a vector-store client, so `npx tsx scripts/backfill-embed-rev.ts` is safe
//     against any database file.
//   - The entry script refuses to run without an explicit `--db` path (no default DB), so it can
//     never accidentally open `data/app.db` relative to whatever cwd it was invoked from.
//   - Per-run budget caps (rows + estimated embedding tokens) and a hard stop after N failed
//     candidates; both are env knobs on the script, arguments on the API.
//   - A durable watermark in the settings table (`embedRevBackfill:progress`) records lifetime
//     totals for the TARGET embedding-space revision. On revision change the watermark is
//     discarded (same rule corpus-reembed's own watermarks follow), so a bump never silently
//     resumes stale accounting.
//   - Retired Pinecone-only lanes are never touched: the script refuses --execute unless the
//     effective write backend is Qdrant.
//
// This file performs no embedding/provider calls itself; the injected `runner` (production: the
// bounded corpus-reembed slice) owns all network behavior, which also makes the driver testable
// with a mocked embed path and no network.

import { audit, getDb, getInternalSetting, setInternalSetting } from "../db";
import { normalizeSymbol } from "../money";
import { isSqliteBusy } from "../sqlite-event-loop";
import {
  activeEmbeddingModel,
  currentManagedEmbedRevisionForModel,
  managedContextEmbedRev
} from "../vector-db";

export const EMBED_REV_BACKFILL_WATERMARK_KEY = "embedRevBackfill:progress";

/** Sources whose candidates the existing corpus-reembed scan can reconstruct and re-embed from
 *  local tables (sec-filings + earningscalls-transcripts in its DEFAULT docTypes; insider-form4
 *  only when explicitly selected, mirroring `DOC_TYPE_SOURCE_TAG` in corpus-reembed.ts). */
export const DEFAULT_BACKFILL_COVERED_SOURCES = ["sec-edgar", "earningscalls-dev"] as const;
export const OPTIONAL_BACKFILL_COVERED_SOURCES = ["insider-filing"] as const;

/** Parse the numeric representation revision out of a stamped embedding-space revision string
 *  (`"v4-baai-bge-m3"` → 4). Missing/empty/non-`v` stamps — pre-tag vectors, hand-edited rows —
 *  parse to 0, i.e. maximally stale. Never throws: a stored older revision must stay READABLE
 *  (retrieval admission compares a vector against its own receipt), it is only stale to reuse. */
export function parseEmbedRevisionNumber(revision: unknown): number {
  if (typeof revision !== "string") return 0;
  const m = /^v(\d+)/.exec(revision.trim());
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export interface EmbedRevCollectionPlan {
  /** Qdrant collection/namespace grouping (`vector_ingest_commits.vector_namespace`). */
  vectorNamespace: string;
  source: string;
  totalCommits: number;
  totalRows: number;
  staleCommits: number;
  staleRows: number;
  /** True when the existing embed path can reconstruct candidates for this source locally. */
  runnerCovers: boolean;
}

export interface EmbedRevPlan {
  /** The managed embedding-space revision the backfill targets (e.g. `v4-baai-bge-m3`). */
  targetEmbedRevision: string;
  /** Its numeric part (4). Rows stamped below this are stale to reuse. */
  targetRev: number;
  embedModel: string;
  collections: EmbedRevCollectionPlan[];
  staleCommits: number;
  staleRows: number;
  coverableStaleRows: number;
  /** Stale COMMITS the covered runners can reach; the driver feeds this count (not vector rows)
   *  to the runner's maxDocs, because the embed path enforces its text budget per document. */
  coverableStaleCommits: number;
  /** Rows stale but only re-embeddable by their live ingestion path (reported, never forced). */
  uncoverableStaleRows: number;
  /** One embedding input per stale coverable row; actual API calls are batched by the embed path. */
  estimatedEmbedCalls: number;
  estimatedTokens: number;
  tokensPerRow: number;
}

/** Conservative average embed-input tokens per chunk row (header + body capped by
 *  DEFAULT_CONTEXT_MAX_CHARS ≈ 2400 chars ≈ 600 tokens at 4 chars/token). */
export const DEFAULT_EMBED_REV_TOKENS_PER_ROW = 600;

export interface PlanEmbedRevBackfillOptions {
  /** Extra/overriding set of source tags the runner covers (defaults to the sec-edgar +
   *  earningscalls-dev live-scan pair; pass a superset to account for `insider-form4` runs). */
  coveredSources?: readonly string[];
  /** Conservative average embed-input tokens per chunk row (header + body capped by
   *  DEFAULT_CONTEXT_MAX_CHARS ≈ 2400 chars ≈ 600 tokens at 4 chars/token). */
  tokensPerRow?: number;
  userId?: string;
}

/**
 * DB-only stale-population census. Groups `vector_ingest_commits` (state='committed') by
 * (vector_namespace, source) and flags rows whose stamped `embed_revision` numeric part is below
 * the managed target (rev 4). Reads no provider state, writes nothing.
 */
export function planEmbedRevBackfill(options: PlanEmbedRevBackfillOptions = {}): EmbedRevPlan {
  const userId = options.userId ?? "local";
  const targetRev = managedContextEmbedRev();
  const embedModel = activeEmbeddingModel(userId);
  const targetEmbedRevision = currentManagedEmbedRevisionForModel(embedModel);
  const covered = new Set<string>([
    ...DEFAULT_BACKFILL_COVERED_SOURCES,
    ...(options.coveredSources ?? [])
  ]);
  const tokensPerRow = Math.max(1, Math.floor(options.tokensPerRow ?? DEFAULT_EMBED_REV_TOKENS_PER_ROW));

  const rows = getDb().prepare(`
    SELECT vector_namespace AS vector_namespace, source AS source,
           COUNT(*) AS total_commits,
           SUM(expected_vectors) AS total_rows,
           SUM(CASE WHEN CAST(substr(embed_revision, 2) AS INTEGER) < ? THEN 1 ELSE 0 END) AS stale_commits,
           SUM(CASE WHEN CAST(substr(embed_revision, 2) AS INTEGER) < ? THEN expected_vectors ELSE 0 END) AS stale_rows
    FROM vector_ingest_commits
    WHERE state = 'committed'
    GROUP BY vector_namespace, source
    ORDER BY vector_namespace, source
  `).all(targetRev, targetRev) as Array<{
    vector_namespace: string;
    source: string;
    total_commits: number;
    total_rows: number;
    stale_commits: number;
    stale_rows: number;
  }>;

  const collections: EmbedRevCollectionPlan[] = rows.map((row) => ({
    vectorNamespace: row.vector_namespace,
    source: row.source,
    totalCommits: row.total_commits,
    totalRows: row.total_rows,
    staleCommits: row.stale_commits,
    staleRows: row.stale_rows,
    runnerCovers: covered.has(row.source)
  }));

  const staleRows = collections.reduce((sum, c) => sum + c.staleRows, 0);
  const coverableStaleRows = collections.reduce((sum, c) => sum + (c.runnerCovers ? c.staleRows : 0), 0);
  const coverableStaleCommits = collections.reduce((sum, c) => sum + (c.runnerCovers ? c.staleCommits : 0), 0);
  return {
    targetEmbedRevision,
    targetRev,
    embedModel,
    collections,
    staleCommits: collections.reduce((sum, c) => sum + c.staleCommits, 0),
    staleRows,
    coverableStaleRows,
    coverableStaleCommits,
    uncoverableStaleRows: staleRows - coverableStaleRows,
    estimatedEmbedCalls: coverableStaleRows,
    estimatedTokens: coverableStaleRows * tokensPerRow,
    tokensPerRow
  };
}

// ── Symbol scope semantics (ST-4682, OD-6) ─────────────────────────────────────

/** ST-4682 (OD-6): what a SYMBOL-SCOPED corpus re-embed means, in one tested place.
 *
 * A scoped run is a STATELESS top-up.  Under a symbol filter the corpus re-embed neither reads
 * nor writes the per-docType watermark (`isScopedPersist` in src/lib/rag/corpus-reembed.ts): a
 * watermark advanced by a scoped scan would leave the symbols that scan never visited permanently
 * skipped by a later full scan, and a completion stamp would let the purge gate believe the whole
 * docType was covered.  Two consequences the operator has to know:
 *
 *  1. The corpus watermark is NOT advanced by a scoped run, so a later FULL-corpus run resumes
 *     from its own cursor and needs no watermark cleared.
 *  2. A scoped run RESCANS the scope from the start on every invocation.  Idempotency comes from
 *     the embed path's committed-receipt reuse, not from a cursor: rows a previous invocation
 *     already embedded are re-visited and reused, and they still consume the invocation's row and
 *     token budget.  One invocation's caps must therefore cover the WHOLE scope, or the
 *     invocation ends having re-scanned the scope head and embedded nothing.
 */
export interface EmbedRevScopePlan {
  /** The scope, normalized (uppercase, unique, sorted). */
  symbols: string[];
  /** The docTypes the scoped run covers. */
  docTypes: string[];
  /** The covered docTypes whose watermark a scoped run DOES advance: the ones that ignore the
   *  symbol filter (`experience-memory` scans every account of every user, so it keeps its own
   *  per-docType cursor even under a scope). */
  watermarkDocTypes: string[];
  /** Rows one invocation visits under this scope (measured by a scoped dry run). */
  scopeRows: number;
  /** Rows under the scope that would still need an embed (the dry run's own count). */
  scopeEmbeds: number;
  /** True when AT LEAST ONE corpus watermark advances under this run: the covered docTypes that
   *  ignore the symbol filter keep their own cursor even under a scope.  False means the run
   *  advances no watermark at all. */
  advancesAnyCorpusWatermark: boolean;
  /** Every invocation restarts the scope scan at the beginning. */
  rescansFromStart: true;
  /** Row cap that lets ONE invocation cover the scope. */
  requiredMaxRows: number;
  /** Token cap that lets one invocation cover the scope (the driver charges tokens per row). */
  requiredMaxTokens: number;
  /** True when this invocation's caps cover the whole scope in one pass. */
  capsCoverScope: boolean;
  /** Operator-facing statements about the scope's semantics. */
  notes: string[];
}

export function planEmbedRevScope(input: {
  symbols: readonly string[];
  /** The docTypes the scoped run covers. */
  docTypes: readonly string[];
  /** The docTypes that IGNORE the symbol filter (they scan every account of every user, so they
   *  keep their own per-docType cursor even under a scope).  A covered docType from this list
   *  advances a watermark the scope never asked about. */
  unfilteredDocTypes?: readonly string[];
  /** Rows one invocation visits under the scope (a scoped dry run's candidate count). */
  scopeRows: number;
  /** Rows under the scope that still need an embed (defaults to every scope row). */
  scopeEmbeds?: number;
  /** This invocation's row cap. */
  maxRows: number;
  /** This invocation's token cap. */
  maxEstimatedTokens: number;
  tokensPerRow?: number;
}): EmbedRevScopePlan {
  const symbols = [...new Set(input.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))].sort();
  const docTypes = [...input.docTypes];
  const unfiltered = new Set(input.unfilteredDocTypes ?? []);
  const watermarkDocTypes = docTypes.filter((docType) => unfiltered.has(docType));
  const scopeRows = Math.max(0, Math.floor(input.scopeRows));
  const scopeEmbeds = Math.max(0, Math.floor(input.scopeEmbeds ?? scopeRows));
  const tokensPerRow = Math.max(1, Math.floor(input.tokensPerRow ?? DEFAULT_EMBED_REV_TOKENS_PER_ROW));
  // One row of slack: live ingestion commits filings continuously, so the candidate set can grow
  // by a row between the measurement and the run.  Without the slack the corpus re-embed would
  // abort one candidate short of the scope and the campaign would report INCOMPLETE, costing the
  // operator the whole scope again (Kody's finding on #5545).
  const requiredMaxRows = Math.max(1, scopeRows + 1);
  const requiredMaxTokens = Math.max(1, scopeRows * tokensPerRow + tokensPerRow);
  const capsCoverScope =
    scopeRows === 0 || (input.maxRows >= requiredMaxRows && input.maxEstimatedTokens >= requiredMaxTokens);
  const notes = [
    watermarkDocTypes.length === 0
      ? "a scoped run over these docTypes is a stateless top-up: it neither reads nor writes the corpus watermark, so a later full-corpus run resumes from its own cursor and needs no watermark cleared"
      : `a scoped run over these docTypes DOES advance the watermark of the docTypes that ignore the symbol filter (${watermarkDocTypes.join(", ")}): they scan every account of every user, so they keep their own cursor even under a scope`,
    "a scoped run rescans the scope from the start on every invocation (idempotency comes from the embed path's committed-receipt reuse), and the rows it re-visits still consume the invocation's row and token budget",
    `one invocation must therefore cover the whole scope, with one row of slack for a filing committed while the run is starting: BACKFILL_EMBED_REV_MAX_ROWS >= ${requiredMaxRows} and BACKFILL_EMBED_REV_MAX_TOKENS >= ${requiredMaxTokens} (${scopeRows} rows x ${tokensPerRow} tokens per row)`
  ];
  return {
    symbols,
    docTypes,
    watermarkDocTypes,
    scopeRows,
    scopeEmbeds,
    advancesAnyCorpusWatermark: watermarkDocTypes.length > 0,
    rescansFromStart: true,
    requiredMaxRows,
    requiredMaxTokens,
    capsCoverScope,
    notes
  };
}

/**
 * Whether a scoped run finished its scope.  An EMPTY scope is not a finished campaign: it matched
 * no corpus rows at all, so nothing was embedded and nothing was covered (Kody's finding on #5548).
 *
 * The verdict is the run's COVERED candidates, each counted once, not the pre-run embed count: the
 * pre-run count can be stale (a filing committed after the measurement), and it cannot distinguish
 * a scope that was already in the embedding space from one that was genuinely embedded (Kody's
 * finding on #5545).
 *
 * `visited` is NOT the sum of the run's `embedded` and `reused` totals.  A scoped run never resumes
 * from a watermark, so each of its slices rescans the scope from the start and a later slice
 * reports the rows an earlier one already covered a second time.  On 2026-12-04 two partial scans
 * of an 18,604-row scope summed to 18,605 and the script printed COMPLETE while its own measurement
 * said 7,342 rows still needed an embed.  `visited` therefore comes from
 * `embedRevScopeRowsCovered`, which keeps the furthest scan of each docType.
 *
 * A run is never COMPLETE while the FURTHEST scan of one of its docTypes ended on an error
 * (`EmbedRevRunOutcome.abortedDocTypes`), whatever its coverage says: that scan stopped wherever the
 * error struck, so nothing says it reached the end of that docType's candidate list, and the
 * operator rule takes a receipt that names `scan-aborted=` as unfinished (Kody's and Sentry's
 * findings on #5552).  The argument is optional only for a caller that has no aborted list to
 * pass; the operator script always passes the run's.
 */
export function embedRevScopeCompleted(
  plan: EmbedRevScopePlan,
  visited: number,
  scanAborted: readonly string[] = []
): boolean {
  return plan.scopeRows > 0 && visited >= plan.scopeRows && scanAborted.length === 0;
}

/**
 * A scoped run's operator receipt, as one line.
 *
 * The receipt names the scope it covered, because a receipt that does not say WHICH symbols and
 * docTypes it covered cannot be read back: the same completion line is otherwise indistinguishable
 * from any other scope's.  It carries the RATE the run worked at, because the rate is how an
 * operator sizes the rest of the corpus (a campaign's remaining issuers are costed by how fast
 * the last run moved).
 *
 * `elapsedMs` is the embedding run itself (the corpus re-embed call), not the whole invocation:
 * the scope measurement in front of it is a database scan that spends nothing, so charging it to
 * the rate would understate the rate the operator has to plan with.  `invocationMs` carries the
 * whole invocation separately, so both numbers are visible.
 */
export function formatEmbedRevScopeReceipt(input: {
  /** The scope the run covered. */
  plan: EmbedRevScopePlan;
  /** Rows the run COVERED, each counted once (`embedRevScopeRowsCovered`).  It is deliberately not
   *  `embedded + reused`: those are the invocation's totals, and in a run of more than one slice
   *  they count a row once for every slice that visited it. */
  visited: number;
  /** Rows the run embedded: the invocation's total across its slices. */
  embedded: number;
  /** Rows the run found already embedded in the target space: the invocation's total across its
   *  slices. */
  reused: number;
  /** How many driver slices the invocation ran.  Printed only when given. */
  slices?: number;
  /** Wall-clock milliseconds of the embedding run itself. */
  elapsedMs: number;
  /** Wall-clock milliseconds of the whole invocation, including the scope measurement. */
  invocationMs?: number;
  /** Whether the run covered the whole scope. */
  complete: boolean;
  /** Whether the run's terminal record (the watermark and the run audit) was persisted.  A run
   *  whose terminal record could not land is NOT a clean run, so its receipt must not claim to
   *  be one however completely it covered the scope (Sentry's finding on #5549). */
  terminalRecordPersisted?: boolean;
  /** Why the run stopped (the driver's own reason). */
  reason?: string;
  /** docTypes whose furthest scan ended on an error rather than on its candidate list
   *  (`EmbedRevRunOutcome.abortedDocTypes`).  Printed only when the list is not empty, because a
   *  scan that stopped early can have left rows of the scope unreached whatever the totals say. */
  scanAborted?: string[];
}): string {
  const elapsedMs = Math.max(0, Math.floor(input.elapsedMs));
  const minutes = elapsedMs / 60_000;
  // A run with no measurable time has no rate to report: zero is honest, Infinity is not.
  const textsPerMinute = minutes > 0 ? Math.round(input.embedded / minutes) : 0;
  // The receipt and the exit code must agree: the exit code is 0 only when the scope was
  // covered AND the terminal record landed AND no furthest scan was cut short, so the verdict is
  // exactly that.  The abort term is repeated here so that no caller can print COMPLETE on a line
  // that also names an aborted scan.
  const terminalRecordPersisted = input.terminalRecordPersisted ?? true;
  const scanAborted = input.scanAborted ?? [];
  const clean = input.complete && terminalRecordPersisted && scanAborted.length === 0;
  const parts = [
    `scope ${clean ? "COMPLETE" : "INCOMPLETE"}`,
    `symbols=${input.plan.symbols.join(",")}`,
    `docTypes=${input.plan.docTypes.join(",")}`,
    `visited=${input.visited}`,
    `embedded=${input.embedded}`,
    `reused=${input.reused}`,
    `scope-rows=${input.plan.scopeRows}`,
    `scope-needed-an-embed=${input.plan.scopeEmbeds}`,
    `elapsedMs=${elapsedMs}`,
    `textsPerMinute=${textsPerMinute}`
  ];
  if (input.slices !== undefined) {
    parts.push(`slices=${Math.max(0, Math.floor(input.slices))}`);
  }
  if (input.invocationMs !== undefined) {
    parts.push(`invocationMs=${Math.max(0, Math.floor(input.invocationMs))}`);
  }
  parts.push(`terminalRecord=${terminalRecordPersisted ? "persisted" : "missing"}`);
  if (input.reason !== undefined) parts.push(`reason=${input.reason}`);
  if (input.scanAborted !== undefined && input.scanAborted.length > 0) {
    parts.push(`scan-aborted=${input.scanAborted.join(",")}`);
  }
  return parts.join(" ");
}

// ── Watermark (settings table, durable across restarts) ─────────────────────────

export interface EmbedRevWatermark {
  /** Lifetime totals for the target embedding-space revision that produced this record. */
  targetEmbedRevision: string;
  slices: number;
  rowsConsumed: number;
  estimatedTokensConsumed: number;
  embeddedTotal: number;
  reusedTotal: number;
  failedTotal: number;
  lastReason: string;
  updatedAt: string;
}

export function readEmbedRevWatermark(targetEmbedRevision: string): EmbedRevWatermark | undefined {
  const stored = getInternalSetting<EmbedRevWatermark>(EMBED_REV_BACKFILL_WATERMARK_KEY);
  if (!stored || typeof stored !== "object") return undefined;
  if (stored.targetEmbedRevision !== targetEmbedRevision) return undefined; // discarded, stale chain
  if (
    typeof stored.slices !== "number" ||
    typeof stored.rowsConsumed !== "number" ||
    typeof stored.estimatedTokensConsumed !== "number"
  ) return undefined;
  return stored;
}

/**
 * The corpus scope for a backfill invocation, as a symbol list.
 *
 * ST-4682: the SEC filing corpus holds 2.57M chunks across 764 issuers and 99.6% of them
 * have no filing-date row, so a date bound cannot select a slice; the issuer is the only value
 * signal the corpus carries.  A CSV of symbols therefore scopes a campaign to the names an
 * account holds or watches.  Empty means the whole corpus, as before.
 */
export function parseEmbedRevSymbolScope(raw: string | undefined | null): string[] {
  const seen = new Set<string>();
  for (const part of String(raw ?? "").split(",")) {
    // The corpus's own symbol normalizer, not a second copy of it: a scope that normalizes
    // differently from the corpus would match no rows at all (Kody's finding on #5545).
    const symbol = normalizeSymbol(part);
    if (symbol) seen.add(symbol);
  }
  return [...seen].sort();
}

export function clearEmbedRevBackfillWatermark(): void {
  getDb().prepare("DELETE FROM settings WHERE key = ?").run(EMBED_REV_BACKFILL_WATERMARK_KEY);
}

// ── Bounded driver ──────────────────────────────────────────────────────────────

/** Outcome of ONE bounded corpus-reembed slice. `completed` = every scanned docType reached the
 *  end of its candidate list; `stoppedForBudget` = a shared daily fuse refused further writes;
 *  `stoppedForCap` = the runner reached the document budget it was handed and stopped on its own
 *  cap, which is a slice ending, not a reason to end the run. */
export interface EmbedRevSliceResult {
  embedded: number;
  reused: number;
  failed: number;
  completed: boolean;
  stoppedForBudget: boolean;
  stoppedForCap?: boolean;
  /** Rows ONE continuous scan classified as embedded or already in the target space, per docType.
   *  A runner whose scan can stop before the end of a docType's candidate list reports it here, so
   *  the driver can tell what a slice covered from what the run's totals added up to. */
  coveredByDocType?: Record<string, number>;
  /** docTypes whose scan in THIS slice ended on an error rather than on its candidate list. */
  abortedDocTypes?: string[];
}

/** `(maxDocs, remainingDocs) => Promise<sliceResult | null>`; returning null means the durable
 *  lease was busy (another RAG_REINDEX operation owns it) and the driver must stop, not
 *  retry-loop. `maxDocs` is how many documents the slice may hand to the embed path at once and
 *  `remainingDocs` is how many the WHOLE invocation may still consume, so a runner that can do
 *  more than one slice in one call (the corpus-reembed does, under its own document cap) is not
 *  held to the slice size. A runner that aborts on a SQLite busy error MAY attach `partialSlice`
 *  — the embedded / reused / failed counts it had already made durable — to the thrown error; the
 *  driver carries those into the run totals so they stay reconciled with the rowsConsumed
 *  ledger movement. */
export type EmbedRevSliceRunner = (
  maxDocs: number,
  remainingDocs: number
) => Promise<EmbedRevSliceResult | null>;

export interface EmbedRevRunBudget {
  /** Max stale rows this invocation may consume (lifetime enforcement is the embed path's
   *  shared daily fuse, which this driver never bypasses). */
  maxRows: number;
  /** Max estimated embedding tokens this invocation may spend (rows × tokensPerRow). */
  maxEstimatedTokens: number;
  /** Hard stop once cumulative FAILED candidates across this invocation reach this count. */
  maxEmbedErrors: number;
  /** Candidates handed to the embed path per slice. */
  batchDocs: number;
  /** Times a slice that lost a SQLite write-lock race is retried before the error is raised. */
  sliceBusyRetries: number;
  /** Base delay before the first retry; grows linearly with each retry. */
  sliceBusyRetryDelayMs: number;
}

export interface RunEmbedRevBackfillOptions {
  execute: boolean;
  runner: EmbedRevSliceRunner;
  budget?: Partial<EmbedRevRunBudget>;
  planOptions?: PlanEmbedRevBackfillOptions;
  userId?: string;
  onSlice?: (info: {
    slice: number;
    result: EmbedRevSliceResult;
    rowsConsumedThisSlice: number;
    plan: EmbedRevPlan;
  }) => void;
}

export interface EmbedRevRunOutcome {
  dryRun: boolean;
  /** Why the driver stopped: nothing-to-do | lease-busy | sqlite-busy | budget-rows |
   *  budget-tokens | embed-error-limit | no-progress | exhausted | error. `sqlite-busy`: a
   *  slice kept losing the live database's write-lock race after its retries. */
  reason: string;
  slices: number;
  embedded: number;
  reused: number;
  failed: number;
  rowsConsumed: number;
  estimatedTokensConsumed: number;
  /** Lifetime totals including prior resumptions under the same target revision. */
  watermark: EmbedRevWatermark | undefined;
  finalPlan: EmbedRevPlan;
  /** False when the terminal watermark or the run audit could not be persisted because the live
   *  database kept the write lock. The run still reports its reason; the operator script exits
   *  non-zero, because the receipt is exactly that watermark and that audit row. */
  terminalRecordPersisted: boolean;
  /** For each docType, the FURTHEST single slice's covered-row count: a per-key maximum across the
   *  slices, never a sum.  A scoped run never resumes from a watermark, so every slice rescans the
   *  scope from the start and the run's `embedded` and `reused` totals count a row once per slice
   *  that visited it.  Only the furthest continuous scan of a docType is what the run covered, so
   *  `embedRevScopeRowsCovered` sums these and a completion verdict must never use the totals.
   *  Empty when no slice reported one (a dry run, a lease-busy stop, a runner that predates the
   *  field). */
  coveredByDocType: Record<string, number>;
  /** docTypes whose FURTHEST scan ended on an error rather than on its candidate list, sorted and
   *  unique.  The flag belongs to the same scan as the coverage: an earlier slice's aborted scan
   *  says nothing about a docType that a later slice scanned to the end of its list, so a docType
   *  is listed only when the scan that got furthest into it stopped on an error (a tie between an
   *  aborted scan and one that ended on its list goes to the one that ended on its list).  Such a
   *  docType can have rows of the scope unreached whatever the totals say. */
  abortedDocTypes: string[];
}

/**
 * The rows a run COVERED, each counted once: the per-docType coverage of the run, summed over its
 * docTypes. Falls back to the run's `embedded + reused` totals only when no slice reported a
 * per-docType coverage at all (the runner returned null because the lease was busy, or it predates
 * the field), because then those totals are everything the run knows.
 */
export function embedRevScopeRowsCovered(
  outcome: Pick<EmbedRevRunOutcome, "coveredByDocType" | "embedded" | "reused">
): number {
  const covered = Object.values(outcome.coveredByDocType);
  if (covered.length === 0) return outcome.embedded + outcome.reused;
  return covered.reduce((sum, rows) => sum + rows, 0);
}

/**
 * Run one write that can lose the live database's write-lock race. A lock error is retried and
 * then reported as false, so the caller keeps the stop reason instead of losing it: the terminal
 * watermark and the run audit are the only record of why a run stopped. Any other error is a
 * fault, not contention, and is raised: a swallowed fault would leave an exhausted run looking
 * successful (the same contract as sqliteYieldRetry).
 */
export async function persistWithBusyRetry(
  write: () => void,
  options: { retries: number; delayMs: number; label: string }
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      write();
      return true;
    } catch (err) {
      if (!isSqliteBusy(err)) throw err;
      if (attempt >= options.retries) {
        console.error(
          `[backfill-embed-rev] could not persist ${options.label}: ` +
            `${err instanceof Error ? err.message : String(err)}`
        );
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, options.delayMs * (attempt + 1)));
    }
  }
}

export function defaultEmbedRevBudget(): EmbedRevRunBudget {
  return {
    maxRows: 5_000,
    maxEstimatedTokens: 2_000_000,
    maxEmbedErrors: 5,
    batchDocs: 100,
    sliceBusyRetries: 5,
    sliceBusyRetryDelayMs: 2_000
  };
}

/**
 * Dry-run (returns the plan, runs nothing) or bounded execute loop: each slice re-plans from the
 * local ledger after the previous one so consumption/budgets are counted against OBSERVED stale
 * rows, not a one-time estimate. All embed network work happens inside `runner`; this function is
 * pure orchestration + settings watermark accounting, and is fully unit-testable with a mock.
 */
export async function runEmbedRevBackfill(opts: RunEmbedRevBackfillOptions): Promise<EmbedRevRunOutcome> {
  const budget: EmbedRevRunBudget = { ...defaultEmbedRevBudget(), ...(opts.budget ?? {}) };
  const userId = opts.userId ?? "local";
  let plan = planEmbedRevBackfill({ ...opts.planOptions, userId });
  const watermarkKey = plan.targetEmbedRevision;

  let rowsConsumed = 0;
  let estimatedTokensConsumed = 0;
  let embedded = 0;
  let reused = 0;
  let failed = 0;
  let slices = 0;
  let reason = "nothing-to-do";

  if (!opts.execute) {
    return {
      dryRun: true,
      reason: plan.coverableStaleRows === 0 ? "nothing-to-do" : "dry-run",
      slices: 0, embedded: 0, reused: 0, failed: 0,
      rowsConsumed: 0, estimatedTokensConsumed: 0,
      watermark: readEmbedRevWatermark(watermarkKey),
      finalPlan: plan,
      terminalRecordPersisted: true,
      coveredByDocType: {},
      abortedDocTypes: []
    };
  }

  // Watermark totals are CUMULATIVE across resumed runs under the same target revision (same
  // accounting rule corpus-reembed's own progress state follows), so a restart after a crash adds
  // to the prior chain instead of forgetting previously-paid work.
  const prior = readEmbedRevWatermark(watermarkKey);
  const cumulative = (reasonStr: string): EmbedRevWatermark => ({
    targetEmbedRevision: watermarkKey,
    slices: (prior?.slices ?? 0) + slices,
    rowsConsumed: (prior?.rowsConsumed ?? 0) + rowsConsumed,
    estimatedTokensConsumed: (prior?.estimatedTokensConsumed ?? 0) + estimatedTokensConsumed,
    embeddedTotal: (prior?.embeddedTotal ?? 0) + embedded,
    reusedTotal: (prior?.reusedTotal ?? 0) + reused,
    failedTotal: (prior?.failedTotal ?? 0) + failed,
    lastReason: reasonStr,
    updatedAt: new Date().toISOString()
  });

  // What the run COVERED, per docType, kept apart from the totals above. A scoped run never
  // resumes from a watermark (src/lib/rag/corpus-reembed.ts, `priorIsCurrentRevision`), so each
  // slice rescans the scope from the start and reports the rows an earlier slice already covered
  // again: on 2026-12-04 two partial scans of an 18,604-row scope summed to 18,605 "visited" rows
  // and the scope was called COMPLETE while 7,342 of its rows had never been reached. The run
  // covered the FURTHEST continuous scan of each docType, so each docType keeps a per-key MAXIMUM.
  // The aborted flag belongs to that same scan: an earlier slice's aborted scan says nothing about
  // a docType that a later slice scanned to the end of its candidate list, so the flag is replaced
  // together with the coverage, and a tie goes to the scan that ended on its list.
  const coverage = new Map<string, { covered: number; aborted: boolean }>();
  const coverageOutcome = (): Pick<EmbedRevRunOutcome, "coveredByDocType" | "abortedDocTypes"> => {
    const entries = [...coverage].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return {
      coveredByDocType: Object.fromEntries(entries.map(([docType, scan]) => [docType, scan.covered])),
      abortedDocTypes: entries.filter(([, scan]) => scan.aborted).map(([docType]) => docType)
    };
  };

  for (;;) {
    if (plan.coverableStaleRows === 0) {
      reason = "exhausted";
      break;
    }
    if (rowsConsumed >= budget.maxRows) { reason = "budget-rows"; break; }
    if (estimatedTokensConsumed >= budget.maxEstimatedTokens) { reason = "budget-tokens"; break; }

    // maxDocs is a DOCUMENT count: budget.batchDocs bounds docs, so cap by coverable
    // COMMITS, never by vector rows (one commit can carry many vectors, which would
    // overshoot the docs budget and skew the token estimate; Kody 68AxaW).
    const maxDocs = Math.min(budget.batchDocs, plan.coverableStaleCommits);
    // How many documents the WHOLE invocation may still consume, under both of its own
    // budgets. A runner that can do more than one slice per call (the corpus-reembed can, under
    // its own document cap) is handed this, so the invocation's bounds are what stop the run
    // rather than the slice size.
    let remainingDocs = Math.max(
      0,
      Math.min(
        budget.maxRows - rowsConsumed,
        Math.floor((budget.maxEstimatedTokens - estimatedTokensConsumed) / Math.max(1, plan.tokensPerRow))
      )
    );
    const staleBefore = plan.coverableStaleRows;
    let slice: EmbedRevSliceResult | null = null;
    let lockExhausted = false;
    // Documents a FAILED attempt of this slice already dealt with. They are durable, and the
    // retry must not be handed a budget that still counts them.
    let slicePartialWork = 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        slice = await opts.runner(maxDocs, remainingDocs);
        break;
      } catch (err) {
        // The operator script is a second writer on the live database. One write that loses
        // the lock race used to reject the whole run, although every item the slice finished
        // is already durable and the next slice resumes from it. Retry, then stop cleanly with
        // the partial slice's progress counted. Anything that is not a lock error is raised.
        if (!isSqliteBusy(err)) throw err;
        // The aborted attempt's finished items are durable; carry any partial counts the runner
        // reported on the error into the run totals before retrying or stopping, and take them
        // OFF the budget the retry is handed, so a retry cannot spend the invocation's row or
        // token limit twice on the same documents.
        const partial = (err as { partialSlice?: Partial<EmbedRevSliceResult> }).partialSlice;
        if (partial) {
          embedded += partial.embedded ?? 0;
          reused += partial.reused ?? 0;
          failed += partial.failed ?? 0;
          slicePartialWork += (partial.embedded ?? 0) + (partial.reused ?? 0);
          remainingDocs = Math.max(0, remainingDocs - (partial.embedded ?? 0) - (partial.reused ?? 0));
        }
        if (attempt >= budget.sliceBusyRetries) {
          lockExhausted = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, budget.sliceBusyRetryDelayMs * (attempt + 1)));
      }
    }
    slices += 1;

    plan = planEmbedRevBackfill({ ...opts.planOptions, userId });
    // How much work this slice actually did. The plan's ledger movement (the stale count before
    // minus the stale count now) measures the same thing, but it only moves for a re-embed that
    // replaces the very commit the plan counted: the corpus re-embed writes per-CHUNK commits
    // (documentKey accession:content_hash) while the plan counts the expected vectors of
    // per-DOCUMENT commits, so on the real corpus the ledger movement stays 0 and the
    // invocation's own budgets would never trip. Count the documents the slice dealt with
    // (embedded plus confirmed in-space) and keep the ledger movement as the floor, so the two
    // measures agree wherever they both move.
    const ledgerMovement = Math.max(0, staleBefore - plan.coverableStaleRows);
    if (slice === null) {
      // The lease or the write lock ended the run. The work that landed before the abort is
      // durable, so it counts against the invocation's budget: the persisted watermark must not
      // undercount it, or a later run can spend the same budget again. The ledger movement
      // counts it when the re-embed replaced the commit the plan counted; the partial work the
      // runner reported counts it when it did not (per-chunk commits).
      const chargedRows = Math.max(ledgerMovement, slicePartialWork);
      rowsConsumed += chargedRows;
      estimatedTokensConsumed += chargedRows * plan.tokensPerRow;
      reason = lockExhausted ? "sqlite-busy" : "lease-busy";
      break;
    }
    const rowsConsumedThisSlice = Math.max(
      ledgerMovement,
      slice.embedded + slice.reused + slicePartialWork
    );
    rowsConsumed += rowsConsumedThisSlice;
    estimatedTokensConsumed += rowsConsumedThisSlice * plan.tokensPerRow;
    embedded += slice.embedded;
    reused += slice.reused;
    failed += slice.failed;
    const sliceAborted = new Set(slice.abortedDocTypes ?? []);
    for (const [docType, rows] of Object.entries(slice.coveredByDocType ?? {})) {
      const covered = Math.max(0, Math.floor(rows));
      const aborted = sliceAborted.has(docType);
      const furthest = coverage.get(docType);
      if (!furthest || covered > furthest.covered || (covered === furthest.covered && !aborted)) {
        coverage.set(docType, { covered, aborted });
      }
    }
    opts.onSlice?.({ slice: slices, result: slice, rowsConsumedThisSlice, plan });

    await persistWithBusyRetry(
      () => setInternalSetting(EMBED_REV_BACKFILL_WATERMARK_KEY, cumulative("running")),
      { retries: budget.sliceBusyRetries, delayMs: budget.sliceBusyRetryDelayMs, label: "the running watermark" }
    );

    if (slice.failed > 0 && failed >= budget.maxEmbedErrors) { reason = "embed-error-limit"; break; }
    // No ledger movement AND no per-candidate accounting → the runner cannot make progress on
    // what remains (e.g. candidates its scans do not cover, or an all-skipped space). Stop loudly
    // instead of spinning; report says exactly what is left.
    if (slice.stoppedForBudget) { reason = "embed-path-budget-fuse"; break; }
    if (rowsConsumedThisSlice === 0 && slice.embedded + slice.reused === 0) {
      // Nothing moved. A runner that completed its candidate lists has nothing left to do;
      // one that did not is stuck, and both must stop rather than spin.
      reason = slice.completed ? "exhausted" : "no-progress";
      break;
    }
    // A slice that stopped on the runner's OWN document cap is a slice ending, not the run
    // ending: the shared daily fuse is the only thing that may end the campaign early, and the
    // invocation's own row and token budgets (checked at the top of this loop) decide when the
    // operator's slice is done.
    if (plan.coverableStaleRows === 0) { reason = "exhausted"; break; }
  }

  // Persist the terminal reason (a loop that never reached a successful slice still records why,
  // under this revision only). A locked ledger must not erase the reason: the writes retry, and
  // a write that still cannot land is reported and the run returns its outcome anyway.
  // Each terminal write is guarded on its own, so a fault in one cannot suppress the other: the
  // run audit IS the receipt, and it must still be attempted when the watermark write fails. The
  // captured fault is raised after both attempts, so the operator sees it and the exit code is
  // non-zero.
  let terminalFault: unknown;
  let hasTerminalFault = false;
  const terminalWrite = async (write: () => void, label: string): Promise<boolean> => {
    try {
      return await persistWithBusyRetry(write, {
        retries: budget.sliceBusyRetries,
        delayMs: budget.sliceBusyRetryDelayMs,
        label
      });
    } catch (err) {
      if (!hasTerminalFault) {
        hasTerminalFault = true;
        terminalFault = err;
      }
      return false;
    }
  };
  const terminalPersisted = await terminalWrite(
    () => setInternalSetting(EMBED_REV_BACKFILL_WATERMARK_KEY, cumulative(reason)),
    "the terminal watermark"
  );
  const audited = await terminalWrite(
    () => audit("embed_rev_backfill_run", {
      slices, rowsConsumed, estimatedTokensConsumed, embedded, reused, failed, reason,
      targetEmbedRevision: watermarkKey, remainingCoverableStaleRows: plan.coverableStaleRows
    }, userId),
    "the run audit"
  );
  if (hasTerminalFault) throw terminalFault;
  if (!terminalPersisted || !audited) {
    console.error(
      `[backfill-embed-rev] the run stopped (reason=${reason}) but its terminal record could not be ` +
        "persisted; the numbers above are what this run did."
    );
  }
  return {
    dryRun: false,
    reason,
    slices,
    embedded,
    reused,
    failed,
    rowsConsumed,
    estimatedTokensConsumed,
    watermark: readEmbedRevWatermark(watermarkKey),
    finalPlan: plan,
    terminalRecordPersisted: terminalPersisted && audited,
    ...coverageOutcome()
  };
}
