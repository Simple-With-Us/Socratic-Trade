// Operator scripts share getDb() with the serving process, whose busy_timeout is the 100 ms
// SQLITE_BUSY_PIN_MS: a contended writer must never sleep on the event loop that serves
// /api/live. A script serves nothing, so waiting for the write lock is free. The first OD-6
// bounded re-embed (2026-11-29, ST-4691) embedded 15 filings and then died on
// "database is locked" in audit() while the serving process held the lock.
//
// This gives the script's own connection the historical 60 s lock budget. The pragma is
// per-connection and cannot reach the serving process. Same pattern as
// scripts/rotate-encryption-key.ts.

import { getDb } from "./db";
import { SQLITE_BUSY_RETRY_BUDGET_MS } from "./sqlite-event-loop";

/** Call once at script start, before the first write. Idempotent. */
export function applyOperatorSqliteLockBudget(budgetMs: number = SQLITE_BUSY_RETRY_BUDGET_MS): void {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw new Error(`applyOperatorSqliteLockBudget: budgetMs must be a positive number, got ${String(budgetMs)}`);
  }
  getDb().pragma(`busy_timeout = ${Math.floor(budgetMs)}`);
}
