// ST-4691 — operator scripts are a second writer on the live database. They share getDb() with
// the serving process and must not inherit its 100 ms busy pin: the first OD-6 bounded re-embed
// died on "database is locked" in audit() while the serving process held the lock.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalEncryptionKey = process.env.ENCRYPTION_KEY;
process.env.DATABASE_URL = `file:${join(tmpdir(), `socratic-operator-sqlite-${randomUUID()}.db`)}`;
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

async function busyTimeout(): Promise<number> {
  const { getDb } = await import("../src/lib/db");
  return Number(getDb().pragma("busy_timeout", { simple: true }));
}

describe("applyOperatorSqliteLockBudget", () => {
  it("replaces the serving process's busy pin with the 60 s lock budget", async () => {
    const { SQLITE_BUSY_PIN_MS, SQLITE_BUSY_RETRY_BUDGET_MS } = await import("../src/lib/sqlite-event-loop");
    const { applyOperatorSqliteLockBudget } = await import("../src/lib/operator-sqlite");
    expect(await busyTimeout()).toBe(SQLITE_BUSY_PIN_MS);

    applyOperatorSqliteLockBudget();
    expect(await busyTimeout()).toBe(SQLITE_BUSY_RETRY_BUDGET_MS);
  });

  it("accepts an explicit budget, and refuses one that is not a positive number", async () => {
    const { applyOperatorSqliteLockBudget } = await import("../src/lib/operator-sqlite");

    applyOperatorSqliteLockBudget(5_000);
    expect(await busyTimeout()).toBe(5_000);
    applyOperatorSqliteLockBudget(1_500.9);
    expect(await busyTimeout()).toBe(1_500);

    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => applyOperatorSqliteLockBudget(invalid)).toThrow(/positive number/);
    }
    expect(await busyTimeout()).toBe(1_500);
  });
});
