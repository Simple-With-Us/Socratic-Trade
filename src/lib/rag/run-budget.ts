/**
 * Per-run RAG budget ceiling with graceful degradation (R16, 2026-07-01 RAG backlog).
 *
 * Rerank is on by default and the strategy scan fans out per candidate symbol; on a large
 * universe (especially with a paid Voyage key and VECTOR_EMBED_BATCH_DELAY_MS=0) this is an
 * effectively unbounded embed+rerank+query volume per process. This module implements a
 * default-ON (owner enablement 2026-07-24), VERY-HIGH-ceiling rolling-window counter of
 * retrieval "operations" (embed/rerank calls tallied via `recordRagOperation`). Deliberately
 * process-global (not threaded through
 * every call signature via a `runId`) — a per-run accounting scheme is a natural follow-up once
 * R5 telemetry shows a real, specific cost problem worth the wiring cost.
 *
 * On trip: the budget ceiling DEGRADES retrieval by skipping rerank/hybrid ONLY (both stages the
 * pipeline already treats as optional/fail-open-capable) — it NEVER blocks core dense-cosine
 * recall, and emits exactly one audit row per trip (not one per call, which would itself be a
 * cost/log-volume problem under sustained load).
 *
 * Default ON via RAG_RUN_BUDGET_ENABLED — set it off and `shouldDegradeForBudget()` always
 * returns false and `recordRagOperation()` is a no-op, so retrieval is completely unaffected.
 */

import { audit } from "../db";
import { resolveSourceBool, resolveSourceNumber } from "../source-settings";
import { envFlagOn } from "./env-flag";

const DEFAULT_CEILING = 5000; // "very high" — many multiples of a normal single-user session's call volume
const DEFAULT_WINDOW_MS = 60 * 60_000; // 1 hour rolling window

/** Returns true when the per-user (or env) RAG run budget is on. Default ON. */
export function runBudgetEnabled(userId?: string): boolean {
  if (userId) {
    try {
      return resolveSourceBool("RAG_RUN_BUDGET_ENABLED", userId);
    } catch {
      // Settings store unavailable — env/default still bind.
    }
  }
  return envFlagOn("RAG_RUN_BUDGET_ENABLED", true);
}

function ceiling(userId?: string): number {
  if (userId) {
    try {
      const n = resolveSourceNumber("RAG_RUN_BUDGET_CEILING", userId);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    } catch {
      // fall through to env
    }
  }
  const parsed = Number(process.env.RAG_RUN_BUDGET_CEILING ?? DEFAULT_CEILING);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_CEILING;
}

function windowMs(userId?: string): number {
  if (userId) {
    try {
      const n = resolveSourceNumber("RAG_RUN_BUDGET_WINDOW_MS", userId);
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      // fall through to env
    }
  }
  const parsed = Number(process.env.RAG_RUN_BUDGET_WINDOW_MS ?? DEFAULT_WINDOW_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WINDOW_MS;
}

declare global {
  // eslint-disable-next-line no-var
  var __ragRunBudgetState: { opTimestamps: number[]; hasAuditedTrip: boolean } | undefined;
}

// Rolling-window operation timestamps. Process-global by design (see module doc) and pinned on
// globalThis, so duplicate Next.js bundle copies of this module share one counter and one trip
// flag instead of enforcing divergent ceilings (Kody review of PR #5556).
const runBudgetState =
  globalThis.__ragRunBudgetState ??
  (globalThis.__ragRunBudgetState = { opTimestamps: [], hasAuditedTrip: false });

/** Prune timestamps outside the current rolling window. */
function pruneWindow(now: number, userId?: string): void {
  const cutoff = now - windowMs(userId);
  if (runBudgetState.opTimestamps.length === 0 || runBudgetState.opTimestamps[0]! >= cutoff) return;
  runBudgetState.opTimestamps = runBudgetState.opTimestamps.filter((t) => t >= cutoff);
}

/**
 * Record one RAG "operation" (an embed or rerank call) against the rolling-window counter.
 * No-op when RAG_RUN_BUDGET_ENABLED is off — the counter never grows when disabled.
 */
export function recordRagOperation(now: number = Date.now(), userId?: string): void {
  if (!runBudgetEnabled(userId)) return;
  pruneWindow(now, userId);
  runBudgetState.opTimestamps.push(now);
}

/**
 * Returns true when the rolling-window operation count is AT/OVER the ceiling — the caller
 * (retrieveContextDetailed) should then DEGRADE by skipping rerank/hybrid only, never core
 * recall. Emits exactly one `rag_run_budget_tripped` audit row the FIRST time the ceiling is
 * crossed per process lifetime (not once per call) — best-effort, never throws.
 */
export function shouldDegradeForBudget(now: number = Date.now(), userId?: string): boolean {
  if (!runBudgetEnabled(userId)) return false;
  pruneWindow(now, userId);
  const tripped = runBudgetState.opTimestamps.length >= ceiling(userId);
  if (tripped && !runBudgetState.hasAuditedTrip) {
    runBudgetState.hasAuditedTrip = true;
    try {
      audit(
        "rag_run_budget_tripped",
        { ceiling: ceiling(userId), windowMs: windowMs(userId), count: runBudgetState.opTimestamps.length },
        userId ?? "local"
      );
    } catch {
      // best-effort telemetry only
    }
  }
  return tripped;
}

/** Test-only: reset the rolling-window state so tests don't leak counters across cases/files. */
export function resetRunBudget(): void {
  runBudgetState.opTimestamps = [];
  runBudgetState.hasAuditedTrip = false;
}
