#!/usr/bin/env tsx
/**
 * Rebuild decision-case memory vectors from `socratic_decisions` (ST-4692).
 *
 * Why: the decision-case document changed shape.  The old layout put `outcome:` near the end of
 * a document the vector store cuts at 2,400 characters, so a long rationale silently dropped the
 * outcome, and the re-index after maturity was skipped as "unchanged".  The new layout keeps the
 * Red verdict and the outcome ahead of every long field and adds model / verdict / outcome
 * metadata.  A decision is re-embedded the next time its lifecycle changes; this script rebuilds
 * the ones that are already final, in bulk, from the SQLite rows that hold the source.
 * (Reads already show the richer card for old vectors: analog cards hydrate from SQLite.)
 *
 * It goes through the EXISTING index function (`indexSocraticDecisionMemory`), so the stable
 * vector id, the content-hash dedup, the FMP rights fence and every embed budget apply.  There is
 * no second write path.
 *
 * DRY RUN is the default: it builds every document locally, compares its stored-text hash with
 * the dedup ledger, and prints how many documents WOULD change.  No network call, no vector write.
 * It is not a read-only run of the database: opening it through the app's db module applies any
 * pending schema migrations (the same ones the app applies at boot), so run it against a database
 * the deployed app has already opened, or against a copy.  The banner says so.
 *
 * "Unchanged" means the dedup ledger (`document_chunks`, keyed on the content hash) already holds
 * this exact stored text: the store would skip it.  It does not prove the vector store still holds
 * the vector.  After a vector backend is rebuilt from scratch, the dedup ledger must be reset with
 * it before a re-index can send those documents again; this script has no second write path that
 * bypasses the ledger.
 *
 * `src/lib/db.ts` imports `server-only`, which resolves to an empty module only under the
 * react-server condition (same requirement as scripts/backfill-embed-rev.ts).  Run inside the
 * app's secret context for `--apply` (the embed and vector credentials come from there):
 *
 *   NODE_OPTIONS="--conditions react-server" npx tsx scripts/ops/reindex-decision-memory.ts --db <app.db>
 *   NODE_OPTIONS="--conditions react-server" npx tsx scripts/ops/reindex-decision-memory.ts --db <app.db> --apply
 *
 * Options:
 *   --db <path>        database file (required; there is no default path)
 *   --dry-run          print counts only (the default)
 *   --apply            re-index through the vector store
 *   --since <ISO>      only decisions created at or after this instant
 *   --limit <n>        at most n decisions this run (default 500); the summary prints where to resume
 *   --resume <cursor>  continue after this cursor (`<created_at>,<rowid>`, printed by the last run)
 *   --user <id>        only this user's decisions (default: every user)
 *   --delay-ms <n>     pause between re-indexed documents (default 250)
 *
 * `--apply` stops cleanly when an embed or write budget is spent and prints the `--resume` cursor:
 * the next run starts AT the document that was refused.  After a `--limit` cut the cursor points
 * just past the last decision scanned.  The cursor carries the row id as well as the timestamp, so
 * decisions that share one `created_at` are never skipped or re-scanned for ever.  Re-running is
 * safe: a document already in the dedup ledger is skipped.
 */
import fs from "node:fs";
import path from "node:path";

export interface DecisionMemoryReindexOptions {
  /** Only this user's decisions.  Undefined means every user. */
  userId?: string;
  /** Only decisions created at or after this ISO instant. */
  sinceIso?: string;
  /** Only decisions strictly after this cursor (`<created_at>,<rowid>`, see `resumeAfter`). */
  resumeAfter?: string;
  /** At most this many decisions in one run. */
  limit: number;
  /** False (the default at the CLI) is a dry run: counts only, no network, no vector write. */
  apply: boolean;
  /** Pause between documents that were actually re-indexed. */
  delayMs: number;
  log?: (line: string) => void;
}

export interface DecisionMemoryReindexResult {
  mode: "dry-run" | "apply";
  /** Decisions in range (after the cursor, before `limit`). */
  matched: number;
  /** Decisions this run looked at. */
  scanned: number;
  /** Documents whose stored text is not in the dedup ledger: a re-index would embed them. */
  wouldChange: number;
  /** Documents whose exact stored text the dedup LEDGER already holds (the store would skip them).
   *  It says nothing about whether the vector store still holds the vector. */
  unchanged: number;
  /** Documents that carry a measured outcome. */
  withOutcome: number;
  /** Apply only: vectors written. */
  indexed: number;
  /** Apply only: not sent, because the dedup ledger already holds this exact text. */
  skippedUnchanged: number;
  /** Apply only: sent, and the store wrote nothing without reporting an error (for example the
   *  licensed-transcript fence declining a derived document). */
  notStored: number;
  /** Apply only: documents the store reported an error for. */
  failed: number;
  /** Apply only: stopped because an embed or write budget is spent, or the store is not configured. */
  stoppedEarly?: "budget" | "unconfigured" | "errors";
  /**
   * Set when decisions remain: pass it as `--resume` and the next run starts with the first
   * decision this run did not finish.  `""` means "from the start of the range" (an apply run
   * refused at its very first document with no cursor of its own).
   */
  resumeAfter?: string;
}

const DEDUP_LOOKUP_BATCH = 200;
/** Consecutive store errors that end an apply run (a provider outage is not worth grinding on). */
const MAX_CONSECUTIVE_ERRORS = 5;

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/** `<created_at>,<rowid>`: the row's place in the scan order (created_at, then rowid). */
export function formatResumeCursor(createdAt: string, rowid: number): string {
  return `${createdAt},${rowid}`;
}

/** Parse a `--resume` cursor; undefined when it is not `<ISO instant>,<integer rowid>`. */
export function parseResumeCursor(cursor: string): { createdAt: string; rowid: number } | undefined {
  const split = cursor.lastIndexOf(",");
  if (split <= 0) return undefined;
  const createdAt = cursor.slice(0, split).trim();
  const rowid = Number(cursor.slice(split + 1).trim());
  if (!Number.isFinite(Date.parse(createdAt)) || !Number.isInteger(rowid) || rowid < 0) return undefined;
  return { createdAt, rowid };
}

/** The first line the CLI prints.  A dry run makes no vector write and no network call, but it is
 *  NOT read-only on the database file: the db module applies pending migrations when it opens it. */
export function reindexModeBanner(apply: boolean): string {
  return apply
    ? "APPLY (sequential, budget-bound; vector writes through the normal indexer)"
    : "DRY RUN (no vector writes, no network; opening the database applies pending migrations)";
}

/**
 * Plan (dry run) or perform (apply) the decision-memory rebuild.  Exported so the planning logic
 * is unit-tested; the CLI below only parses arguments and prints the result.
 */
export async function reindexDecisionMemory(options: DecisionMemoryReindexOptions): Promise<DecisionMemoryReindexResult> {
  const log = options.log ?? (() => undefined);
  const { getDb, getSocraticDecisionCase, getConnectedAccount, filterNewDocumentChunks } = await import("../../src/lib/db");
  const { buildSocraticMemoryDocument, storedSocraticMemoryText, indexSocraticDecisionMemory } = await import(
    "../../src/lib/socratic-memory"
  );
  const { hashContent } = await import("../../src/lib/rag/chunk");

  const clauses: string[] = [];
  const args: Array<string | number> = [];
  if (options.userId) {
    clauses.push("user_id = ?");
    args.push(options.userId);
  }
  if (options.sinceIso) {
    clauses.push("created_at >= ?");
    args.push(options.sinceIso);
  }
  if (options.resumeAfter) {
    const cursor = parseResumeCursor(options.resumeAfter);
    if (!cursor) throw new Error(`resume cursor is not <created_at>,<rowid>: ${options.resumeAfter}`);
    // Strictly after the cursor in scan order, so rows that share one created_at are each visited
    // exactly once however small --limit is (decision-memory-9).
    clauses.push("(created_at > ? OR (created_at = ? AND rowid > ?))");
    args.push(cursor.createdAt, cursor.createdAt, cursor.rowid);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const db = getDb();
  const matched = (db.prepare(`SELECT COUNT(*) AS count FROM socratic_decisions ${where}`).get(...args) as { count: number }).count;
  const limit = Math.max(1, Math.floor(options.limit));
  const rows = db
    .prepare(`SELECT id, user_id, created_at, rowid AS row_id FROM socratic_decisions ${where} ORDER BY created_at ASC, rowid ASC LIMIT ?`)
    .all(...args, limit) as Array<{ id: string; user_id: string; created_at: string; row_id: number }>;

  const result: DecisionMemoryReindexResult = {
    mode: options.apply ? "apply" : "dry-run",
    matched,
    scanned: 0,
    wouldChange: 0,
    unchanged: 0,
    withOutcome: 0,
    indexed: 0,
    skippedUnchanged: 0,
    notStored: 0,
    failed: 0
  };

  // Build every document and ask the dedup ledger, in batches, which stored texts are new.  This
  // is the same hash the store computes (pinned against the real store path by
  // test/decision-memory-store-hash.test.ts), so "would change" here is "would embed" there.
  // `resumeFrom` is the cursor of the row BEFORE each entry: resuming from it restarts AT the entry.
  const planned: Array<{ id: string; userId: string; resumeFrom: string; changed: boolean }> = [];
  const cursorBefore = (index: number): string => {
    const previous = index > 0 ? rows[index - 1] : undefined;
    return previous ? formatResumeCursor(previous.created_at, previous.row_id) : options.resumeAfter ?? "";
  };
  for (let start = 0; start < rows.length; start += DEDUP_LOOKUP_BATCH) {
    const batch = rows.slice(start, start + DEDUP_LOOKUP_BATCH);
    const built = batch.flatMap((row, offset) => {
      const decision = getSocraticDecisionCase(row.id, row.user_id);
      if (!decision) return [];
      const accountEnvironment = decision.connectedAccountId
        ? getConnectedAccount(decision.connectedAccountId, decision.userId)?.environment
        : undefined;
      const document = buildSocraticMemoryDocument(decision, accountEnvironment);
      if (decision.outcome && decision.outcome.status !== "open") result.withOutcome += 1;
      return [{ row, resumeFrom: cursorBefore(start + offset), hash: hashContent(storedSocraticMemoryText(document)), symbol: document.metadata.symbol }];
    });
    const fresh = new Set(
      filterNewDocumentChunks(
        built.map((entry) => ({
          content_hash: entry.hash,
          symbol: entry.symbol,
          source: "socratic-decision:socratic-memory",
          chunk_id: entry.row.id
        }))
      ).map((entry) => entry.content_hash)
    );
    for (const entry of built) {
      const changed = fresh.has(entry.hash);
      if (changed) result.wouldChange += 1;
      else result.unchanged += 1;
      planned.push({ id: entry.row.id, userId: entry.row.user_id, resumeFrom: entry.resumeFrom, changed });
    }
  }
  result.scanned = planned.length;
  const last = rows[rows.length - 1];
  if (matched > rows.length && last) result.resumeAfter = formatResumeCursor(last.created_at, last.row_id);

  if (!options.apply) return result;

  let consecutiveErrors = 0;
  for (const entry of planned) {
    // Unchanged documents are skipped here rather than handed to the store: the store would skip
    // them too, after taking the per-user write claim for nothing.
    if (!entry.changed) {
      result.skippedUnchanged += 1;
      continue;
    }
    const decision = getSocraticDecisionCase(entry.id, entry.userId);
    if (!decision) continue;
    let stored: Awaited<ReturnType<typeof indexSocraticDecisionMemory>>;
    try {
      stored = await indexSocraticDecisionMemory(decision);
    } catch (err) {
      stored = { attempted: 1, indexed: 0, error: err instanceof Error ? err.message : String(err) };
    }
    const budgetSpent =
      stored.wuExhausted === true ||
      stored.ingestPointsBudgetExhausted === true ||
      stored.ingestTextBudgetExhausted === true ||
      (stored.budgetSkipped ?? 0) > 0 ||
      (stored.writeUnitBudgetSkipped ?? 0) > 0;
    if (budgetSpent || stored.unconfigured === true) {
      result.stoppedEarly = stored.unconfigured === true ? "unconfigured" : "budget";
      // Resume AT this document: it was refused, not stored.
      result.resumeAfter = entry.resumeFrom;
      break;
    }
    if (stored.error !== undefined) {
      result.failed += 1;
      consecutiveErrors += 1;
      log(`[reindex-decision-memory] ${entry.id}: ${stored.error.slice(0, 200)}`);
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        result.stoppedEarly = "errors";
        result.resumeAfter = entry.resumeFrom;
        break;
      }
    } else {
      consecutiveErrors = 0;
      if (stored.indexed > 0) result.indexed += 1;
      else result.notStored += 1;
    }
    await sleep(options.delayMs);
  }
  return result;
}

function printResult(result: DecisionMemoryReindexResult): void {
  console.log(
    `[reindex-decision-memory] ${result.mode}: matched=${result.matched} scanned=${result.scanned} ` +
      `wouldChange=${result.wouldChange} unchanged=${result.unchanged} withOutcome=${result.withOutcome}`
  );
  console.log(
    "[reindex-decision-memory] unchanged = the dedup ledger already holds that exact text (the store would skip it); " +
      "it does not check the vector store itself."
  );
  if (result.mode === "apply") {
    console.log(
      `[reindex-decision-memory] apply: indexed=${result.indexed} skippedUnchanged=${result.skippedUnchanged} ` +
        `notStored=${result.notStored} failed=${result.failed}${result.stoppedEarly ? ` stoppedEarly=${result.stoppedEarly}` : ""}`
    );
  }
  if (result.resumeAfter !== undefined) {
    console.log(
      result.resumeAfter
        ? `[reindex-decision-memory] more remain; resume with --resume ${result.resumeAfter} (and the same --user / --since)`
        : "[reindex-decision-memory] more remain; re-run with the same options to resume from the start of the range"
    );
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let dbPath: string | undefined;
  let apply = false;
  let sinceIso: string | undefined;
  let resumeAfter: string | undefined;
  let limit = 500;
  let userId: string | undefined;
  let delayMs = 250;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db") dbPath = argv[++i];
    else if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = false;
    else if (arg === "--since") sinceIso = argv[++i];
    else if (arg === "--resume") resumeAfter = argv[++i];
    else if (arg === "--limit") limit = Number(argv[++i]);
    else if (arg === "--user") userId = argv[++i];
    else if (arg === "--delay-ms") delayMs = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: npx tsx scripts/ops/reindex-decision-memory.ts --db <app.db> [--apply] [--since <ISO>] [--resume <created_at>,<rowid>] [--limit <n>] [--user <id>] [--delay-ms <n>]"
      );
      return;
    } else {
      console.error(`[reindex-decision-memory] unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!dbPath) {
    console.error("[reindex-decision-memory] REFUSED: an explicit --db <path> is required (no default database path).");
    process.exit(2);
  }
  const resolvedDb = path.resolve(dbPath);
  if (!fs.existsSync(resolvedDb)) {
    console.error(`[reindex-decision-memory] REFUSED: database file not found: ${resolvedDb}`);
    process.exit(2);
  }
  if (sinceIso !== undefined && !Number.isFinite(Date.parse(sinceIso))) {
    console.error(`[reindex-decision-memory] REFUSED: --since is not a date: ${sinceIso}`);
    process.exit(2);
  }
  if (resumeAfter !== undefined && !parseResumeCursor(resumeAfter)) {
    console.error(`[reindex-decision-memory] REFUSED: --resume is not <created_at>,<rowid>: ${resumeAfter}`);
    process.exit(2);
  }
  if (!Number.isFinite(limit) || limit < 1 || !Number.isFinite(delayMs) || delayMs < 0) {
    console.error("[reindex-decision-memory] REFUSED: --limit must be at least 1 and --delay-ms must not be negative.");
    process.exit(2);
  }
  // Point the app's db module at the operator-named file BEFORE any src/lib import resolves getDb().
  process.env.DATABASE_URL = `file:${resolvedDb}`;
  console.log(
    `[reindex-decision-memory] ${reindexModeBanner(apply)} ` +
      `db=${resolvedDb} user=${userId ?? "all"} since=${sinceIso ?? "start"} resume=${resumeAfter ?? "none"} limit=${limit} delayMs=${delayMs}`
  );
  const result = await reindexDecisionMemory({
    ...(userId ? { userId } : {}),
    ...(sinceIso ? { sinceIso } : {}),
    ...(resumeAfter ? { resumeAfter } : {}),
    limit,
    apply,
    delayMs,
    log: (line) => console.log(line)
  });
  printResult(result);
  if (apply && result.stoppedEarly) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("[reindex-decision-memory] failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
