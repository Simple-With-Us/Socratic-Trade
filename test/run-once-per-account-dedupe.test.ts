import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Live 2026-11-30 2:03am CT: a genuinely running Tradier Sandbox Run once made every Alpaca Paper
// Run once click return "A manual run is already queued or in progress" with the Sandbox run's id,
// because queueStrategyRunRequest deduped per USER.  Runs on different accounts serialize through
// the per-account strategy run lock, so the request dedupe is per account.

const previousDatabaseUrl = process.env.DATABASE_URL;

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-run-once-per-account-${randomUUID()}.db`)}`;
});

afterAll(() => {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
});

async function load() {
  const db = await import("../src/lib/db");
  const requests = await import("../src/lib/strategy-run-requests");
  db.getDb();
  return { db, ...requests };
}

function requestAccount(db: typeof import("../src/lib/db"), id: string): string | null {
  const row = db.getDb().prepare("SELECT connected_account_id FROM strategy_run_requests WHERE id = ?").get(id) as {
    connected_account_id: string | null;
  };
  return row.connected_account_id;
}

describe("Run once dedupe is per account", () => {
  it("a run in progress on one account does not swallow a Run once on another account", async () => {
    const { db, queueStrategyRunRequest } = await load();
    const userId = `per-acct-${randomUUID()}`;
    const sandbox = `tradier-sandbox-${randomUUID()}`;
    const alpacaPaper = `alpaca-paper-${randomUUID()}`;

    const first = queueStrategyRunRequest({ userId, manual: true, connectedAccountId: sandbox });
    expect(first.deduped).toBe(false);
    expect(requestAccount(db, first.request.id)).toBe(sandbox);
    // The worker claimed it and the run is live on the Sandbox account.
    db.getDb().prepare("UPDATE strategy_run_requests SET status = 'running', started_at = ? WHERE id = ?").run(new Date().toISOString(), first.request.id);
    db.insertStrategyRun(first.request.id, userId, sandbox, "VA-SANDBOX", undefined, "manual");

    const other = queueStrategyRunRequest({ userId, manual: true, connectedAccountId: alpacaPaper });
    expect(other.deduped).toBe(false);
    expect(other.request.id).not.toBe(first.request.id);
    expect(requestAccount(db, other.request.id)).toBe(alpacaPaper);
  });

  it("a second click on the SAME account still dedupes onto the live run", async () => {
    const { db, queueStrategyRunRequest } = await load();
    const userId = `same-acct-${randomUUID()}`;
    const account = `acct-${randomUUID()}`;
    const first = queueStrategyRunRequest({ userId, manual: true, connectedAccountId: account });
    db.getDb().prepare("UPDATE strategy_run_requests SET status = 'running', started_at = ? WHERE id = ?").run(new Date().toISOString(), first.request.id);
    db.insertStrategyRun(first.request.id, userId, account, "PA-1", undefined, "manual");

    const again = queueStrategyRunRequest({ userId, manual: true, connectedAccountId: account });
    expect(again.deduped).toBe(true);
    expect(again.request.id).toBe(first.request.id);
  });

  it("an unpinned (pre-upgrade) running request only dedupes clicks for the account its run is on", async () => {
    const { db, queueStrategyRunRequest } = await load();
    const userId = `legacy-${randomUUID()}`;
    const sandbox = `tradier-sandbox-${randomUUID()}`;
    const alpacaPaper = `alpaca-paper-${randomUUID()}`;
    const legacyId = randomUUID();
    const now = new Date().toISOString();
    // The live prod row shape: request has no connected_account_id; its run resolved the active account.
    db.getDb()
      .prepare(
        `INSERT INTO strategy_run_requests (id, user_id, manual, status, result, created_at, started_at, finished_at)
         VALUES (?, ?, 1, 'running', NULL, ?, ?, NULL)`
      )
      .run(legacyId, userId, now, now);
    db.insertStrategyRun(legacyId, userId, sandbox, "VA-SANDBOX", undefined, "manual");

    expect(queueStrategyRunRequest({ userId, manual: true, connectedAccountId: sandbox }).request.id).toBe(legacyId);
    const other = queueStrategyRunRequest({ userId, manual: true, connectedAccountId: alpacaPaper });
    expect(other.deduped).toBe(false);
    expect(other.request.id).not.toBe(legacyId);
  });

  it("an unpinned queued request with no run yet still dedupes (account unknown fails toward dedupe)", async () => {
    const { db, queueStrategyRunRequest } = await load();
    const userId = `legacy-queued-${randomUUID()}`;
    const legacyId = randomUUID();
    db.getDb()
      .prepare(
        `INSERT INTO strategy_run_requests (id, user_id, manual, status, result, created_at, started_at, finished_at)
         VALUES (?, ?, 1, 'queued', NULL, ?, NULL, NULL)`
      )
      .run(legacyId, userId, new Date().toISOString());
    const click = queueStrategyRunRequest({ userId, manual: true, connectedAccountId: `acct-${randomUUID()}` });
    expect(click.deduped).toBe(true);
    expect(click.request.id).toBe(legacyId);
  });

  it("without an account the dedupe stays per user (unchanged behavior)", async () => {
    const { queueStrategyRunRequest } = await load();
    const userId = `no-acct-${randomUUID()}`;
    const first = queueStrategyRunRequest({ userId, manual: true, connectedAccountId: `acct-${randomUUID()}` });
    const unscoped = queueStrategyRunRequest({ userId, manual: true });
    expect(unscoped.deduped).toBe(true);
    expect(unscoped.request.id).toBe(first.request.id);
  });
});
