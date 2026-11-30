import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Live 2026-11-30: two manual Run once runs completed (0 proposals) at 1:19am and 2:15am CT, then
// 500+ user-wide background ingest receipts (disclosure_rag_embed, roic_transcript_refresh, ...)
// filled the Audit Log's newest-100 window, so neither run's card reached Activity.

const previousDatabaseUrl = process.env.DATABASE_URL;

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-activity-audit-${randomUUID()}.db`)}`;
});

afterAll(() => {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
});

function insertAudit(
  db: typeof import("../src/lib/db"),
  input: { kind: string; payload: unknown; userId: string; accountId: string | null; createdAt: string }
): void {
  db.getDb()
    .prepare("INSERT INTO audit_events (id, created_at, kind, payload, user_id, connected_account_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), input.createdAt, input.kind, JSON.stringify(input.payload), input.userId, input.accountId);
}

describe("listActivityAudit", () => {
  it("keeps a run's audit rows in the Activity window after hundreds of background ops receipts", async () => {
    const db = await import("../src/lib/db");
    const { listActivityAudit, ACTIVITY_OPS_AUDIT_LIMIT } = await import("../src/lib/dashboard");
    db.getDb();
    const userId = `activity-${randomUUID()}`;
    const accountId = `acct-${randomUUID()}`;
    const runId = randomUUID();
    const base = Date.parse("2026-11-30T08:15:16.000Z");
    insertAudit(db, {
      kind: "strategy_run",
      payload: { runId, status: "completed", summary: "Evaluated 0 proposal(s). Manual run proposed 0 Trades.", proposals: [] },
      userId,
      accountId,
      createdAt: new Date(base).toISOString()
    });
    for (let i = 1; i <= 300; i += 1) {
      insertAudit(db, {
        kind: i % 2 ? "disclosure_rag_embed" : "roic_transcript_refresh",
        payload: { n: i },
        userId,
        accountId: null,
        createdAt: new Date(base + i * 1000).toISOString()
      });
    }

    // The old single window (what the Activity snapshot used to read) loses the run entirely.
    expect(db.listAudit(100, userId, accountId, true).some((e) => e.kind === "strategy_run")).toBe(false);

    const rows = listActivityAudit(userId, accountId);
    expect(rows.find((e) => e.kind === "strategy_run")?.payload).toMatchObject({ runId });
    const ops = rows.filter((e) => e.kind !== "strategy_run");
    expect(ops).toHaveLength(ACTIVITY_OPS_AUDIT_LIMIT);
    // Newest first, so the feed builders see the same ordering as before.
    const stamps = rows.map((e) => e.createdAt);
    expect([...stamps].sort().reverse()).toEqual(stamps);
  });

  it("keeps the newest run even when a non-ops telemetry flood fills the decisions window", async () => {
    const db = await import("../src/lib/db");
    const { listActivityAudit } = await import("../src/lib/dashboard");
    const userId = `activity-telemetry-${randomUUID()}`;
    const accountId = `acct-${randomUUID()}`;
    const runId = randomUUID();
    const base = Date.now() - 10 * 60 * 1000;
    insertAudit(db, { kind: "strategy_run", payload: { runId }, userId, accountId, createdAt: new Date(base).toISOString() });
    for (let i = 1; i <= 150; i += 1) {
      insertAudit(db, { kind: "llm_call_latency", payload: { n: i }, userId, accountId, createdAt: new Date(base + i * 1000).toISOString() });
    }
    const rows = listActivityAudit(userId, accountId);
    expect(rows.filter((e) => e.kind === "strategy_run").map((e) => (e.payload as { runId?: string }).runId)).toEqual([runId]);
    expect(new Set(rows.map((e) => e.id)).size).toBe(rows.length);
  });

  it("does not resurface a run older than the run window once the decisions window has moved on", async () => {
    const db = await import("../src/lib/db");
    const { listActivityAudit } = await import("../src/lib/dashboard");
    const userId = `activity-stale-${randomUUID()}`;
    const accountId = `acct-${randomUUID()}`;
    const base = Date.now() - 3 * 24 * 60 * 60 * 1000;
    insertAudit(db, { kind: "strategy_run", payload: { runId: "stale" }, userId, accountId, createdAt: new Date(base).toISOString() });
    for (let i = 1; i <= 150; i += 1) {
      insertAudit(db, { kind: "llm_call_latency", payload: { n: i }, userId, accountId, createdAt: new Date(base + i * 1000).toISOString() });
    }
    expect(listActivityAudit(userId, accountId).some((e) => e.kind === "strategy_run")).toBe(false);
  });

  it("does not leak another account's rows and still includes user-wide decision rows", async () => {
    const db = await import("../src/lib/db");
    const { listActivityAudit } = await import("../src/lib/dashboard");
    const userId = `activity-scope-${randomUUID()}`;
    const mine = `acct-${randomUUID()}`;
    const other = `acct-${randomUUID()}`;
    const now = Date.now();
    insertAudit(db, { kind: "strategy_run", payload: { runId: "mine" }, userId, accountId: mine, createdAt: new Date(now).toISOString() });
    insertAudit(db, { kind: "strategy_run", payload: { runId: "other" }, userId, accountId: other, createdAt: new Date(now + 1).toISOString() });
    insertAudit(db, { kind: "regime_flip", payload: { to: "risk-off" }, userId, accountId: null, createdAt: new Date(now + 2).toISOString() });

    const kindsAndRuns = listActivityAudit(userId, mine).map((e) => `${e.kind}:${(e.payload as { runId?: string }).runId ?? ""}`);
    expect(kindsAndRuns).toEqual(["regime_flip:", "strategy_run:mine"]);
  });
});
