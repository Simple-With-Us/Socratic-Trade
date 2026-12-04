// ST-4682 (OD-6, owner 2026-11-24 ~11:26 PM CT): bounded, resumable backfill for the managed
// embedding representation bump. ST-4664 gave every storeDocument filing/transcript chunk a
// structured `[TICKER | FORM PERIOD | SECTION]` header in its embeddingText; ST-4682 stamped the
// managed class with MANAGED_CONTEXT_EMBED_REV = 4 so already-committed headerless vectors stop
// being reused without a re-embed. This script is the OPERATOR ENTRY POINT for draining the
// stale corpus: DRY-RUN by default (local-DB census only, zero network), `--execute` runs bounded
// re-embed slices through the EXISTING embed path (corpus-reembed -> storeDocument/storeContexts,
// so every ledger receipt, daily budget fuse and batch-pacing rule applies - no second write path).
//
// Unlike the older scripts in this directory, this one intentionally does NOT read .env.local
// (strict-Infisical repo policy, 2026-09-18): run it inside the app's secret context (e.g.
// `node scripts/infisical-run.mjs -- npx tsx scripts/backfill-embed-rev.ts ...`) and pass the
// database explicitly.
//
// `src/lib/db.ts` imports `server-only`, whose exports map resolves to an empty module ONLY under
// the react-server condition (same requirement as scripts/eval/rag-production-eval.ts - see
// scripts/eval/golden/rag-production-golden-v1.json). Invoke as:
//
//   NODE_OPTIONS="--conditions react-server" npx tsx scripts/backfill-embed-rev.ts --db <path-to-app.db>
//       DRY RUN: per-(collection, source) stale counts + estimated embedding calls/tokens.
//   NODE_OPTIONS="--conditions react-server" npx tsx scripts/backfill-embed-rev.ts --db <path> --execute
//       Bounded execute: slices until budgets/watermark say stop. Resumable - the settings-table
//       watermark (`embedRevBackfill:progress`) tracks lifetime totals per target revision.
//
// Inside the app container the Infisical environment supplies its own NODE_OPTIONS, which
// replaces one passed from outside, and tsx relaunches node without forwarding a `--conditions`
// flag. Append the condition to the environment's value instead:
//
//   node scripts/infisical-run.mjs -- sh -c \
//     'NODE_OPTIONS="$NODE_OPTIONS --conditions=react-server" node_modules/.bin/tsx scripts/backfill-embed-rev.ts --db /app/data/app.db'
//
// A slice that loses the live database's write-lock race is retried, then stops with reason
// `sqlite-busy`; rerun to resume. The script waits up to 60s per write for that lock
// (src/lib/operator-sqlite.ts), so it never fails on a lock the serving process holds briefly.
//
// Env knobs (all optional; the DRY RUN prints the effective values):
//   BACKFILL_EMBED_REV_MAX_ROWS        max stale rows this invocation may consume (default 5000)
//   BACKFILL_EMBED_REV_MAX_TOKENS      max estimated embedding tokens this invocation (default 2000000)
//   BACKFILL_EMBED_REV_MAX_ERRORS      hard stop after this many failed candidates per invocation (default 5)
//   BACKFILL_EMBED_REV_BATCH_DOCS      candidates per slice handed to the embed path (default 100)
//   BACKFILL_EMBED_REV_TOKENS_PER_ROW  token estimate per stale chunk (default 600)
//   BACKFILL_EMBED_REV_USER            userId (default "local")
//   BACKFILL_EMBED_REV_COVER           extra source tags the runner covers (CSV, e.g. "insider-filing")
//   BACKFILL_EMBED_REV_SYMBOLS         symbol scope (CSV, e.g. "CVX,DIS").  A scoped run is a stateless
//                                       top-up: it never advances the corpus watermark, and it rescans the
//                                       scope from the start on every invocation, so the caps above must
//                                       cover the whole scope in ONE invocation.  The script measures the
//                                       scope with a scoped dry run and refuses an execute whose caps
//                                       cannot cover it.
//
// Guards: refuses without --db (no default database path); refuses --execute on a Pinecone write
// backend (the retired Pinecone-only lane must never be touched); never reads or writes secrets.
// The LIVE re-embed run against production data is a separate off-hours operator step (ST-4675
// daily-embed-cap raise first) - running this script with --execute against a live DB spends real
// embedding budget and is gated on that coordination.
import fs from "node:fs";
import path from "node:path";
import type { CorpusReembedDocType } from "../src/lib/rag/corpus-reembed";

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const args = process.argv.slice(2);
let dbPath: string | undefined;
let execute = false;
let help = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--db") dbPath = args[++i];
  else if (arg?.startsWith("--db=")) dbPath = arg.slice("--db=".length);
  else if (arg === "--execute") execute = true;
  else if (arg === "--help" || arg === "-h") help = true;
  else {
    console.error(`[backfill-embed-rev] unknown argument: ${arg}`);
    process.exit(2);
  }
}
if (help) {
  console.log("usage: npx tsx scripts/backfill-embed-rev.ts --db <app.db> [--execute] (see header comment for env knobs)");
  process.exit(0);
}
if (!dbPath) {
  console.error("[backfill-embed-rev] REFUSED: an explicit --db <path> is required (no default database path).");
  process.exit(2);
}
const resolvedDb = path.resolve(dbPath);
if (!fs.existsSync(resolvedDb)) {
  console.error(`[backfill-embed-rev] REFUSED: database file not found: ${resolvedDb}`);
  process.exit(2);
}
// Point the app's db module at the operator-named file BEFORE any src/lib import resolves getDb().
process.env.DATABASE_URL = `file:${resolvedDb}`;

const userId = process.env.BACKFILL_EMBED_REV_USER?.trim() || "local";
const coveredExtra = (process.env.BACKFILL_EMBED_REV_COVER ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const { planEmbedRevBackfill, runEmbedRevBackfill, defaultEmbedRevBudget, parseEmbedRevSymbolScope, planEmbedRevScope, embedRevScopeCompleted, embedRevScopeRowsCovered, formatEmbedRevScopeReceipt, DEFAULT_EMBED_REV_TOKENS_PER_ROW } =
  await import("../src/lib/rag/embed-rev-backfill");
const { vectorWriteBackendOrNull } = await import("../src/lib/vector-store/qdrant-write");

const backend = vectorWriteBackendOrNull();
if (execute && backend !== "qdrant") {
  console.error(
    `[backfill-embed-rev] REFUSED: --execute requires the Qdrant write backend (detected: ${backend ?? "qdrant-misconfigured"}). ` +
      "The retired Pinecone-only lane must never be touched."
  );
    process.exit(2);
  }

// This script is a second writer on a live database: wait for the serving process's write
// lock instead of failing on it (src/lib/operator-sqlite.ts).
const { applyOperatorSqliteLockBudget } = await import("../src/lib/operator-sqlite");
applyOperatorSqliteLockBudget();

const budget = {
  ...defaultEmbedRevBudget(),
  maxRows: envInt("BACKFILL_EMBED_REV_MAX_ROWS", defaultEmbedRevBudget().maxRows),
  maxEstimatedTokens: envInt("BACKFILL_EMBED_REV_MAX_TOKENS", defaultEmbedRevBudget().maxEstimatedTokens),
  maxEmbedErrors: envInt("BACKFILL_EMBED_REV_MAX_ERRORS", defaultEmbedRevBudget().maxEmbedErrors),
  batchDocs: envInt("BACKFILL_EMBED_REV_BATCH_DOCS", defaultEmbedRevBudget().batchDocs)
};

// ST-4682: the corpus scope, as a symbol list.  The SEC filing corpus holds 2.57M chunks across
// 764 issuers and 99.6% of them have no filing-date row at all, so a date bound cannot select a
// slice; the issuer is the only value signal the corpus carries.  A symbol list therefore scopes
// the campaign to the names the account actually holds or watches, which is the slice whose
// retrieval the account can feel.  Unset means the whole corpus, as before.
//
// What a scope DOES to the run (src/lib/rag/corpus-reembed.ts, `isScopedPersist`): a scoped run
// is a STATELESS top-up.  It neither reads nor writes the corpus watermark, so a later
// full-corpus run resumes from its own cursor and needs no watermark cleared.  And it RESCANS
// the scope from the start on every invocation, because idempotency comes from the embed path's
// committed-receipt reuse rather than from a cursor.  The rows a previous invocation already
// embedded are re-visited and still consume this invocation's row and token budget, so one
// invocation's caps have to cover the WHOLE scope - otherwise the run ends having re-scanned the
// scope head and embedded nothing.  The scoped dry run below measures the scope, and an execute
// run whose caps cannot cover it is refused rather than silently wasted.
const symbols = parseEmbedRevSymbolScope(process.env.BACKFILL_EMBED_REV_SYMBOLS);

console.log(
  `[backfill-embed-rev] ${execute ? "EXECUTE (bounded, resumable)" : "DRY RUN (no writes, no network)"} ` +
    `db=${resolvedDb} user=${userId} backend=${backend ?? "qdrant-misconfigured"}`
);
console.log(
  `[backfill-embed-rev] budgets: maxRows=${budget.maxRows} maxEstimatedTokens=${budget.maxEstimatedTokens} ` +
    `maxErrors=${budget.maxEmbedErrors} batchDocs=${budget.batchDocs}`
);
console.log(
  `[backfill-embed-rev] scope: ${symbols.length > 0 ? `symbols=${symbols.join(",")}` : "whole corpus"}`
);

// The scope plan, when a scope is set: it carries the scope's own completion rule and the
// caps the invocation must cover.  The docTypes the scoped run covers are the ones that honour
// the symbol filter; `experience-memory` ignores it, so it is excluded (it would both visit rows
// the scope never asked for and advance a watermark the scope never asked about).
let scopePlan: ReturnType<typeof planEmbedRevScope> | undefined;
let scopedDocTypes: CorpusReembedDocType[] | undefined;
// The invocation's wall clock: the scope measurement in front of the run is a database scan that
// spends nothing, so it is reported separately from the embedding run's own rate.
const invocationStartedAt = Date.now();
if (symbols.length > 0) {
  const {
    runCorpusReembedDryRun,
    DEFAULT_CORPUS_REEMBED_DOC_TYPES,
    corpusReembedDocTypeHonorsSymbolFilter
  } = await import("../src/lib/rag/corpus-reembed");
  // A scoped run covers ONLY the docTypes that honour the symbol filter.  `experience-memory`
  // ignores the filter (it scans every connected account of every user), so including it would
  // both visit rows the scope never asked for and advance a watermark the scope never asked
  // about (Kody's findings on #5545).  The dry run and the runner use the SAME docTypes, so the
  // measurement is exactly what the run will visit.
  scopedDocTypes = DEFAULT_CORPUS_REEMBED_DOC_TYPES.filter(corpusReembedDocTypeHonorsSymbolFilter);
  const unfilteredDocTypes = DEFAULT_CORPUS_REEMBED_DOC_TYPES.filter(
    (docType) => !corpusReembedDocTypeHonorsSymbolFilter(docType)
  );
  if (!execute) {
    // The scope measurement reads the scoped candidate corpus and holds the RAG_REINDEX lease
    // while it does, which delays the report and blocks an admin re-embed; a plain dry run must
    // not do that (Kody's finding on #5545).  The execute path measures it, and its refusal
    // below names the caps the scope needs.
    console.log(
      "[backfill-embed-rev] scope not measured in dry-run mode (the measurement scans the scoped " +
        "candidate corpus under the RAG_REINDEX lease).  Run with --execute to measure it; the " +
        "refusal below names the caps the scope needs."
    );
  } else {
    console.log(`[backfill-embed-rev] measuring the scope with a scoped dry run (no writes, no provider calls)...`);
    const dry = await runCorpusReembedDryRun({ userId, symbols, docTypes: scopedDocTypes });
    if (!dry.acquired || !dry.result) {
      console.error(
        "[backfill-embed-rev] REFUSED: the scoped dry run could not take the RAG_REINDEX lease " +
          "(another corpus re-embed holds it).  Rerun when the lease is free."
      );
      process.exit(2);
    }
    const scopeRows = dry.result.docTypes.reduce((sum, d) => sum + d.candidatesSeen, 0);
    const scopeEmbeds = dry.result.docTypes.reduce((sum, d) => sum + d.embedded, 0);
    scopePlan = planEmbedRevScope({
      symbols,
      docTypes: scopedDocTypes,
      unfilteredDocTypes,
      scopeRows,
      scopeEmbeds,
      maxRows: budget.maxRows,
      maxEstimatedTokens: budget.maxEstimatedTokens,
      tokensPerRow: DEFAULT_EMBED_REV_TOKENS_PER_ROW
    });
    console.log(
      `[backfill-embed-rev] scope measured: rows=${scopePlan.scopeRows} needing-an-embed=${scopePlan.scopeEmbeds} ` +
        `reused-in-space=${scopeRows - scopeEmbeds}`
    );
    for (const note of scopePlan.notes) console.log(`[backfill-embed-rev] scope note: ${note}`);
    if (!scopePlan.capsCoverScope) {
      console.error(
        `[backfill-embed-rev] REFUSED: this invocation's caps do not cover the scope of ${scopePlan.scopeRows} rows. ` +
          `BACKFILL_EMBED_REV_MAX_ROWS=${budget.maxRows} (needs >= ${scopePlan.requiredMaxRows}), ` +
          `BACKFILL_EMBED_REV_MAX_TOKENS=${budget.maxEstimatedTokens} (needs >= ${scopePlan.requiredMaxTokens}). ` +
          "A scoped run rescans the scope from the start, so a smaller cap would re-visit rows that are " +
          "already embedded and embed nothing."
      );
      process.exit(2);
    }
    // The scope must actually match rows: an empty scope would report COMPLETE without embedding
    // anything (Kody's finding on #5545).
    if (scopePlan.scopeRows === 0) {
      console.error(
        `[backfill-embed-rev] REFUSED: the symbol scope matched no corpus rows at all ` +
          `(symbols=${symbols.join(",")}).  A scope that matches nothing is a typo or a symbol the ` +
          "corpus does not hold, not a finished campaign."
      );
      process.exit(2);
    }
    // The daily text budget is a rolling 24-hour window, so off-hours do not create headroom: the
    // scope's texts are measured against what the window has LEFT right now (Kody's finding on
    // #5545).  The cap is RAG_INGEST_MAX_TEXTS_PER_DAY (Admin > Operations override > env > 40,000).
    const { ingestMaxTextsPerDay } = await import("../src/lib/vector-db");
    const { usedIngestEmbedWindowsLast24h } = await import("../src/lib/rag-metering");
    const sinceIso = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const used = usedIngestEmbedWindowsLast24h(userId, sinceIso);
    const limit = ingestMaxTextsPerDay();
    const headroom = Math.max(0, limit - used);
    console.log(
      `[backfill-embed-rev] daily text budget: used=${used} limit=${limit} headroom=${headroom} ` +
        `(rolling 24h; the scope needs ${scopePlan.scopeEmbeds})`
    );
    if (scopePlan.scopeEmbeds > headroom) {
      console.error(
        `[backfill-embed-rev] REFUSED: the scope needs ${scopePlan.scopeEmbeds} embedded texts and the rolling ` +
          `24-hour budget has ${headroom} left (used ${used} of ${limit}).  Off-hours do not create headroom in a ` +
          "rolling window.  Raise RAG_INGEST_MAX_TEXTS_PER_DAY (Admin > Operations > server knob, or the env) " +
          "and rerun, or run the scope when the window has rolled."
      );
      process.exit(2);
    }
  }
}

function printPlan(plan: Awaited<ReturnType<typeof planEmbedRevBackfill>>): void {
  console.log(
    `[backfill-embed-rev] target managed embed revision = ${plan.targetEmbedRevision} ` +
      `(rev ${plan.targetRev}, model ${plan.embedModel})`
  );
  if (plan.collections.length === 0) {
    console.log("[backfill-embed-rev] no committed vector_ingest_commits rows found.");
    return;
  }
  console.log("[backfill-embed-rev] collection           | source                  | commits stale/total | rows stale/total | runner");
  for (const c of plan.collections) {
    const key = `${c.vectorNamespace.padEnd(20)}| ${c.source.padEnd(22)}| ${(String(c.staleCommits) + "/" + c.totalCommits).padEnd(19)}| ${(String(c.staleRows) + "/" + c.totalRows).padEnd(17)}| ${c.runnerCovers ? "re-embeds" : "live-touch only"}`;
    console.log(`[backfill-embed-rev] ${key}`);
  }
  console.log(
    `[backfill-embed-rev] totals: staleCommits=${plan.staleCommits} staleRows=${plan.staleRows} ` +
      `(coverable=${plan.coverableStaleRows}, live-touch-only=${plan.uncoverableStaleRows})`
  );
  console.log(
    `[backfill-embed-rev] estimate: embeddingInputs=${plan.estimatedEmbedCalls} ` +
      `estimatedTokens=${plan.estimatedTokens} (${plan.tokensPerRow}/row)`
  );
}

const runStartedAt = Date.now();
const outcome = await runEmbedRevBackfill({
  execute,
  userId,
  // A scoped run is bounded by the SCOPE's own required caps, not by the operator's larger ones:
  // the driver would otherwise re-list the scope from the start after the first pass and charge
  // the re-visited rows against the invocation's budget until the caps tripped (Kody's finding on
  // #5545).  With the scope's exact caps the invocation makes ONE pass and ends.
  budget: scopePlan
    ? { ...budget, maxRows: scopePlan.requiredMaxRows, maxEstimatedTokens: scopePlan.requiredMaxTokens }
    : budget,
  planOptions: { coveredSources: coveredExtra },
  runner: execute
    ? async (maxDocs, remainingDocs) => {
        const { runCorpusReembedAwaited } = await import("../src/lib/rag/corpus-reembed");
        // ST-4697: the corpus-reembed gets the invocation's REMAINING document budget, not the
        // slice size. Handing it the slice size made it stop on its own document cap after one
        // slice, and that cap was then reported as the shared budget fuse, so the drain could
        // never do more than 100 documents per invocation. Its own per-docType watermarks keep
        // the work resumable, so one call may now carry the whole invocation.
        const out = await runCorpusReembedAwaited({
          userId,
          maxTexts: Math.max(1, remainingDocs),
          ...(symbols.length > 0 && scopedDocTypes ? { symbols, docTypes: scopedDocTypes } : {})
        });
        if (!out.acquired || !out.result) return null;
        const result = out.result;
        const embedded = result.docTypes.reduce((s, d) => s + d.embedded, 0);
        const reused = result.docTypes.reduce((s, d) => s + d.reusedInSpace, 0);
        const failed = result.docTypes.reduce((s, d) => s + d.failed, 0);
        const completed = result.docTypes.length > 0 && result.docTypes.every((d) => d.completed);
        // What THIS scan covered, per docType. A scoped run never resumes from a watermark, so the
        // driver's next slice rescans the scope from rowid 0 and reports these same rows again.
        // The driver keeps the furthest scan per docType, and the verdict below sums those counts:
        // never embedded plus reused, which add the slices up. A docType whose scan the corpus
        // re-embed cut short on an error is named as well: that run carries on to its next docType
        // and returns an ordinary-looking result, so nothing else says the scan stopped partway.
        // On 2026-12-04 two partial scans of an 18,604-row scope were added up to 18,605 and the
        // receipt called the scope COMPLETE.
        const coveredByDocType: Record<string, number> = {};
        for (const d of result.docTypes) coveredByDocType[d.docType] = d.embedded + d.reusedInSpace;
        const abortedDocTypes = result.docTypes
          .filter((d) => d.abortedReason !== undefined)
          .map((d) => d.docType);
        return {
          embedded,
          reused,
          failed,
          completed,
          // ST-4697: the runner's own document cap and the shared daily fuse are DIFFERENT
          // things. Reporting the cap as the fuse ended the run after one slice; only the
          // shared fuse may end the campaign early.
          stoppedForBudget: result.stoppedForBudget,
          stoppedForCap: result.stoppedForCap,
          coveredByDocType,
          abortedDocTypes
        };
      }
    : async () => null
});

printPlan(outcome.finalPlan);
if (outcome.watermark) {
  console.log(`[backfill-embed-rev] watermark: ${JSON.stringify(outcome.watermark)}`);
}
console.log(
  `[backfill-embed-rev] ${execute ? "execute" : "dry-run"} finished: reason=${outcome.reason} ` +
    `slices=${outcome.slices} embedded=${outcome.embedded} reused=${outcome.reused} failed=${outcome.failed} ` +
    `rowsConsumed=${outcome.rowsConsumed} estTokensConsumed=${outcome.estimatedTokensConsumed} ` +
    `remainingCoverableStaleRows=${outcome.finalPlan.coverableStaleRows}`
);
// A scoped run's completion is the SCOPE's, not the whole corpus's: the driver's "exhausted"
// reason means the full-corpus plan has no stale rows left, which a scoped run never reaches.
// The scope is done when the run COVERED every row the scoped dry run measured, each counted
// once, so that is what decides the exit code for a scoped run.
if (execute && scopePlan) {
  // The verdict is the rows the run covered ONCE, not the pre-run embed count and not the run's
  // totals. The pre-run count can be stale (a filing committed after the measurement), and it
  // cannot tell a scope that was already in the embedding space from one that was genuinely
  // embedded (Kody's finding on #5545). The totals are not the coverage: every slice of a scoped
  // run rescans the scope from the start, so a second slice reports the first slice's rows a
  // second time. On 2026-12-04 two partial scans of an 18,604-row scope were added up to 18,605
  // and the receipt said COMPLETE while the measurement had said 7,342 rows still needed an
  // embed. The driver keeps the furthest scan per docType; those counts are summed here.
  // A scan that ended on an error is never COMPLETE, whatever the coverage: nothing says that
  // scan reached the end of its docType's candidate list (Kody's finding on #5552).
  const covered = embedRevScopeRowsCovered(outcome);
  const scopeCovered = embedRevScopeCompleted(scopePlan, covered, outcome.abortedDocTypes);
  // Two notes an operator has to read before the receipt, each saying why its numbers are not
  // what they look like. Log lines carry plain spaces.
  if (outcome.slices > 1) {
    console.log(
      `[backfill-embed-rev] scope note: ${outcome.slices} slices ran and each one rescans the scope ` +
        "from the start, so embedded and reused are the invocation's totals while visited counts each row once"
    );
  }
  if (outcome.abortedDocTypes.length > 0) {
    console.log(
      `[backfill-embed-rev] scope note: the scan of ${outcome.abortedDocTypes.join(",")} ended on an error ` +
        "(see the corpus-reembed lines above), so it covered less than the scope"
    );
  }
  // The receipt names the scope it covered and the rate it worked at, so the run can be read
  // back without the operator holding the invocation's arguments.  The verdict it prints is the
  // run's own cleanliness: a run whose terminal record did not land is not a clean run, whatever
  // it covered, and the exit code says the same thing (Sentry's finding on #5549).
  console.log(
    `[backfill-embed-rev] ${formatEmbedRevScopeReceipt({
      plan: scopePlan,
      visited: covered,
      embedded: outcome.embedded,
      reused: outcome.reused,
      slices: outcome.slices,
      elapsedMs: Date.now() - runStartedAt,
      invocationMs: Date.now() - invocationStartedAt,
      complete: scopeCovered,
      terminalRecordPersisted: outcome.terminalRecordPersisted,
      reason: outcome.reason,
      scanAborted: outcome.abortedDocTypes
    })}`
  );
  if (!scopeCovered) process.exitCode = 1;
} else if (execute && outcome.reason !== "exhausted") {
  process.exitCode = 1;
}
// The receipt IS the terminal watermark plus the run audit. A run whose terminal record could
// not land is not a clean run, whatever its reason says.
if (execute && !outcome.terminalRecordPersisted) process.exitCode = 1;
