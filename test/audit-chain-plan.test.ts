// ST-4667 (item 4) — the audit chain tip lookup must stay an index seek.
//
// `audit()` finds the previous chain hash by reading the newest CHAINED row of the user. That
// lookup is cheap while SQLite chooses the index that makes it a seek, and expensive if it ever
// stops: the plan decides whether a write walks one row or that user's whole history. The plan
// is not observable from a unit test of the chain, so this file pins it.
// NO network: a temp SQLite ledger only.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalEncryptionKey = process.env.ENCRYPTION_KEY;
process.env.DATABASE_URL = `file:${join(tmpdir(), `socratic-audit-chain-plan-${randomUUID()}.db`)}`;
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

/** The statement `audit()` uses to find the chain tip, exported by db.ts so the test plans the
 *  statement production runs and not a copy of it. */
async function tipQuery(): Promise<string> {
  const { AUDIT_CHAIN_TIP_QUERY } = await import("../src/lib/db");
  return AUDIT_CHAIN_TIP_QUERY;
}

async function db() {
  const { getDb } = await import("../src/lib/db");
  return getDb();
}

describe("audit chain tip plan (ST-4667)", () => {
  it("reads the tip with an index seek, never a scan of audit_events", async () => {
    const database = await db();
    // A fixture with enough rows that a plan change would show: one heavy user and a sparse one.
    const insert = database.prepare(
      "INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload, chain_hash, prev_chain_hash) VALUES (?, ?, NULL, ?, 'k', '{}', ?, NULL)"
    );
    const now = new Date().toISOString();
    const seed = database.transaction(() => {
      for (let index = 0; index < 6_000; index += 1) {
        insert.run(`heavy-${index}`, "heavy-user", now, `hash-heavy-${index}`);
      }
      for (let index = 0; index < 40; index += 1) {
        insert.run(`sparse-${index}`, "sparse-user", now, `hash-sparse-${index}`);
      }
    });
    seed();

    const plan = database.prepare(`EXPLAIN QUERY PLAN ${await tipQuery()}`).all("heavy-user") as Array<{
      detail: string;
    }>;
    const details = plan.map((row) => row.detail);
    expect(details.length).toBeGreaterThan(0);
    // The migration has to have created the index the seek depends on: a fresh database
    // without it falls back to an index that cannot answer the rowid order.
    const indexes = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_events'"
    ).all() as Array<{ name: string }>;
    expect(indexes.map((row) => row.name)).toContain("idx_audit_events_user");
    // The lookup has to be driven by an index. A scan of the table (or of the user's whole
    // index range) would make every audit write walk that user's history.
    expect(details.some((detail) => /USING (COVERING )?INDEX/i.test(detail))).toBe(true);
    expect(details.some((detail) => /SCAN audit_events/i.test(detail))).toBe(false);
    // The index has to be the one that provides the rowid order. Every other `user_id` index
    // in the schema is ordered by created_at or id, and SQLite then sorts the user's rows in
    // a temporary B-tree, which is the walk this test exists to prevent.
    expect(details.some((detail) => /idx_audit_events_user/i.test(detail))).toBe(true);
    expect(details.some((detail) => /TEMP B-TREE/i.test(detail))).toBe(false);
  });

  it("would fail the guard without that index: the plan then sorts the user's rows", async () => {
    const database = await db();
    // The control for the assertion above: with the index gone, the same statement falls back
    // to an index that cannot provide the rowid order and sorts the user's rows. The index is
    // rebuilt in a finally block: better-sqlite3 commits a transaction whose callback returns
    // normally, so a drop inside one would persist for the rest of the file.
    const query = await tipQuery();
    let details: string[];
    try {
      database.exec("DROP INDEX idx_audit_events_user");
      const plan = database.prepare(`EXPLAIN QUERY PLAN ${query}`).all("heavy-user") as Array<{
        detail: string;
      }>;
      details = plan.map((row) => row.detail);
    } finally {
      database.exec("CREATE INDEX IF NOT EXISTS idx_audit_events_user ON audit_events (user_id)");
    }
    expect(details.some((detail) => /TEMP B-TREE/i.test(detail))).toBe(true);
  });

  it("takes the newest chained row, skipping rows written before the chain columns existed", async () => {
    const database = await db();
    const now = new Date().toISOString();
    database.prepare("DELETE FROM audit_events").run();
    const insert = database.prepare(
      "INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload, chain_hash, prev_chain_hash) VALUES (?, ?, NULL, ?, 'k', '{}', ?, NULL)"
    );
    insert.run("chained-1", "user-x", now, "hash-1");
    insert.run("chained-2", "user-x", now, "hash-2");
    // A row without a chain hash: written before the chain columns existed.
    database.prepare(
      "INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload) VALUES (?, ?, NULL, ?, 'k', '{}')"
    ).run("unchained-3", "user-x", now);

    const tip = database.prepare(await tipQuery()).get("user-x") as { chain_hash: string } | undefined;
    expect(tip?.chain_hash).toBe("hash-2");
  });
});
