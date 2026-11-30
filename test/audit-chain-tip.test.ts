// ST-4667 (item 4) — the per-user audit chain tip. `audit()` used to find the previous chain
// hash by walking that user's audit rows backwards, a plan that depended on how SQLite chose
// the index and got worse as the audit table grew. `audit_chain_tip` holds the tip directly.
// NO network: a temp SQLite ledger only.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalEncryptionKey = process.env.ENCRYPTION_KEY;
process.env.DATABASE_URL = `file:${join(tmpdir(), `socratic-audit-chain-tip-${randomUUID()}.db`)}`;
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

async function db() {
  const { getDb } = await import("../src/lib/db");
  return getDb();
}

beforeEach(async () => {
  const database = await db();
  database.prepare("DELETE FROM audit_events").run();
  database.prepare("DELETE FROM audit_chain_tip").run();
});

describe("audit chain tip (ST-4667)", () => {
  it("keeps the tip of the last row per user and the chain verifies", async () => {
    const { audit, verifyAuditChain } = await import("../src/lib/db");
    audit("first", { a: 1 }, "user-a");
    audit("second", { a: 2 }, "user-a");
    audit("other", { a: 3 }, "user-b");

    const database = await db();
    const tips = database.prepare(
      "SELECT user_id, chain_hash FROM audit_chain_tip ORDER BY user_id"
    ).all() as Array<{ user_id: string; chain_hash: string }>;
    expect(tips.map((tip) => tip.user_id)).toEqual(["user-a", "user-b"]);

    const rows = database.prepare(
      "SELECT chain_hash FROM audit_events WHERE user_id = 'user-a' ORDER BY rowid"
    ).all() as Array<{ chain_hash: string }>;
    expect(tips[0].chain_hash).toBe(rows[rows.length - 1].chain_hash);

    const verified = verifyAuditChain("user-a");
    expect(verified.ok).toBe(true);
    expect(verified.checked).toBe(2);
  });

  it("points the next row at the tip, not at an older row", async () => {
    const { audit } = await import("../src/lib/db");
    audit("first", { a: 1 }, "user-a");
    const second = audit("second", { a: 2 }, "user-a");
    const database = await db();
    const first = database.prepare(
      "SELECT chain_hash FROM audit_events WHERE user_id = 'user-a' ORDER BY rowid LIMIT 1"
    ).get() as { chain_hash: string };
    const row = database.prepare(
      "SELECT prev_chain_hash, chain_hash FROM audit_events WHERE id = ?"
    ).get(second) as { prev_chain_hash: string | null; chain_hash: string };
    // The second row continues the first one's chain, and the tip now holds the second row.
    expect(row.prev_chain_hash).toBe(first.chain_hash);
    expect(row.chain_hash).not.toBe(row.prev_chain_hash);
    const tip = database.prepare(
      "SELECT chain_hash FROM audit_chain_tip WHERE user_id = 'user-a'"
    ).get() as { chain_hash: string };
    expect(tip.chain_hash).toBe(row.chain_hash);
  });

  it("falls back to the audit history when the user has no tip row yet", async () => {
    const { audit, verifyAuditChain } = await import("../src/lib/db");
    audit("first", { a: 1 }, "user-a");
    const database = await db();
    // A user that existed before the table was created: no tip row, but a chain in history.
    database.prepare("DELETE FROM audit_chain_tip").run();

    const second = audit("second", { a: 2 }, "user-a");
    const secondRow = database.prepare(
      "SELECT prev_chain_hash, chain_hash FROM audit_events WHERE id = ?"
    ).get(second) as { prev_chain_hash: string | null; chain_hash: string };
    const row = secondRow;
    const first = database.prepare(
      "SELECT chain_hash FROM audit_events WHERE user_id = 'user-a' ORDER BY rowid LIMIT 1"
    ).get() as { chain_hash: string };
    expect(row.prev_chain_hash).toBe(first.chain_hash);

    const tip = database.prepare(
      "SELECT chain_hash FROM audit_chain_tip WHERE user_id = 'user-a'"
    ).get() as { chain_hash: string };
    expect(tip.chain_hash).toBe(secondRow.chain_hash);
    expect(verifyAuditChain("user-a").ok).toBe(true);
  });

  it("starts a fresh chain for a user with no history", async () => {
    const { audit, verifyAuditChain } = await import("../src/lib/db");
    const id = audit("first", { a: 1 }, "user-c");
    const database = await db();
    const row = database.prepare(
      "SELECT prev_chain_hash FROM audit_events WHERE id = ?"
    ).get(id) as { prev_chain_hash: string | null };
    expect(row.prev_chain_hash).toBeNull();
    expect(verifyAuditChain("user-c").ok).toBe(true);
  });

  it("is deleted with the account that owns it", async () => {
    const { audit } = await import("../src/lib/db");
    const { DELETE_TABLES_BY_USER_ID_FOR_TEST } = await import("../src/lib/account-deletion");
    expect(DELETE_TABLES_BY_USER_ID_FOR_TEST).toContain("audit_chain_tip");
    audit("first", { a: 1 }, "user-d");
    const database = await db();
    expect(database.prepare("SELECT COUNT(*) AS n FROM audit_chain_tip WHERE user_id = 'user-d'").get())
      .toEqual({ n: 1 });
  });
});
