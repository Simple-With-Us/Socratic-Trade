// ST-4692: migrations 110-113 and the decision-join columns on llm_usage.  (They were 108-111 on
// the branch; main's ST-4693 migration 108 "llm_usage_run_id" landed first, already ran in
// production, and adds llm_usage.run_id, so this branch's four were renumbered to follow it as
// 109-112; then main's ST-4667 migration 109 "audit_events_user_index" landed too, so they
// follow that one as 110-113.)
//
// recordLlmUsage swallows every error (usage accounting must never break an LLM run), so a wrong
// column list or placeholder count would silently lose EVERY usage row.  These tests read the row
// back, which is the only way such a mistake shows up.
import RawDatabase from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelDecisionLedgerRow } from "../src/lib/model-decision-ledger";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-llm-usage-decision-join-${randomUUID()}.db`)}`;
});

type UsageRow = Record<string, unknown>;

async function latestRow(userId: string): Promise<UsageRow> {
  const { getDb } = await import("../src/lib/db");
  const row = getDb().prepare("SELECT * FROM llm_usage WHERE user_id = ? ORDER BY rowid DESC LIMIT 1").get(userId);
  expect(row, `no llm_usage row was written for ${userId}`).toBeTruthy();
  return row as UsageRow;
}

function columnsOf(db: RawDatabase.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

const DECISION_JOIN_COLUMNS = [
  "run_id",
  "seat",
  "reasoning_effort",
  "attempt_index",
  "selection_mode",
  "provider_request_id",
  "generation_time_ms",
  "provider_checked_at"
];

describe("migration 110: llm_usage decision-join columns", () => {
  it("numbers every migration once, in strictly increasing order, with main's 108 and 109 kept as is", async () => {
    const { listMigrationVersions } = await import("../src/lib/db");
    const migrations = listMigrationVersions();
    const versions = migrations.map((m) => m.version);
    // runMigrations skips every version at or below a database's user_version, so a reused number
    // would never run on a database that already ran the first migration with it.
    expect(new Set(versions).size).toBe(versions.length);
    // runMigrations sorts by version, so declaration order only matters for reading the list.
    // History has one out-of-order pair (27 and 28 are declared after 39); from there on every
    // migration is declared in strictly increasing order, and a new one is appended at the end.
    const afterHistoricalPair = versions.indexOf(28) + 1;
    expect(afterHistoricalPair).toBeGreaterThan(0);
    for (let i = afterHistoricalPair + 1; i < versions.length; i += 1) {
      expect(versions[i], `${migrations[i]!.name} after ${migrations[i - 1]!.name}`).toBeGreaterThan(versions[i - 1]!);
    }
    expect(versions.slice(-13)).toEqual([108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120]);
    const byVersion = new Map(migrations.map((m) => [m.version, m.name]));
    expect(byVersion.get(108)).toBe("llm_usage_run_id");
    expect(byVersion.get(109)).toBe("audit_events_user_index");
    expect(byVersion.get(110)).toBe("llm_usage_decision_join");
    expect(byVersion.get(111)).toBe("model_decision_ledger");
    expect(byVersion.get(112)).toBe("openrouter_activity_daily");
    expect(byVersion.get(113)).toBe("openrouter_model_hourly");
    expect(byVersion.get(114)).toBe("fill_events_account_broker_order_index");
    expect(byVersion.get(115)).toBe("fill_events_user_proposal_index");
    expect(byVersion.get(116)).toBe("trade_proposals_user_account_ref_index");
    expect(byVersion.get(117)).toBe("notification_events_fingerprint");
    expect(byVersion.get(118)).toBe("trade_proposals_side_column");
    expect(byVersion.get(119)).toBe("trade_proposals_red_team_columns");
    expect(byVersion.get(120)).toBe("audit_events_run_id_column");
    expect(Math.max(...versions)).toBe(120);
  });

  it("upgrades a database that already ran main's 109 (run_id present) to 120 with every column and table", async () => {
    const { applyVersionedMigrations } = await import("../src/lib/db");
    const prod = new RawDatabase(":memory:");
    // Production as main left it: the schema-107 table plus main's 108 run_id column, and main's
    // 109 audit index (idx_audit_events_user, on a minimal audit_events), stamped 109, with a late
    // reply already stamped with its run.  None of this branch's columns or tables.
    prod.exec(`
      CREATE TABLE llm_usage (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
        context TEXT NOT NULL DEFAULT 'unknown', key_source TEXT NOT NULL,
        prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER, cost_usd REAL,
        created_at TEXT NOT NULL, key_ref TEXT, connected_account_id TEXT, cost_source TEXT,
        latency_ms INTEGER, status TEXT, cached_prompt_tokens INTEGER, cache_creation_tokens INTEGER,
        cache_creation_1h_tokens INTEGER, reasoning_tokens INTEGER, served_model TEXT, request_count INTEGER,
        run_id TEXT
      );
      INSERT INTO llm_usage (id, user_id, provider, model, context, key_source, cost_usd, run_id, created_at)
        VALUES ('late-1', 'u1', 'openrouter', 'anthropic/claude-sonnet-5.5', 'red-team-late', 'user', 0.02, 'run-prod-1', '2026-11-30T08:00:00.000Z');
      CREATE TABLE audit_events (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL);
      CREATE INDEX idx_audit_events_user ON audit_events (user_id);
      PRAGMA user_version = 109;
    `);
    for (const name of DECISION_JOIN_COLUMNS.filter((c) => c !== "run_id")) expect(columnsOf(prod, "llm_usage")).not.toContain(name);
    expect(applyVersionedMigrations(prod)).toBe(120);
    const columns = columnsOf(prod, "llm_usage");
    for (const name of DECISION_JOIN_COLUMNS) expect(columns, name).toContain(name);
    // run_id is the one main added, not a second copy (SQLite refuses a duplicate column name).
    expect(columns.filter((c) => c === "run_id")).toHaveLength(1);
    for (const table of ["model_decision_ledger", "openrouter_activity_daily", "openrouter_model_hourly"]) {
      expect(columnsOf(prod, table).length, table).toBeGreaterThan(0);
    }
    const indexNames = (prod.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(indexNames).toEqual(expect.arrayContaining(["idx_llm_usage_run", "idx_llm_usage_provider_request"]));
    // The stamped late reply keeps its run id; the new columns are NULL on it.
    expect(prod.prepare("SELECT run_id, seat, provider_request_id FROM llm_usage WHERE id = 'late-1'").get()).toEqual({
      run_id: "run-prod-1",
      seat: null,
      provider_request_id: null
    });
    // A row naming every new column inserts (the recordLlmUsage column list), so the writer can
    // never fail on this database.
    expect(() =>
      prod
        .prepare(
          `INSERT INTO llm_usage (id, user_id, provider, model, context, key_source, run_id, seat, reasoning_effort, attempt_index, selection_mode, provider_request_id, created_at)
           VALUES ('new-1', 'u1', 'openrouter', 'gemini-4-carbon', 'red-team', 'user', 'run-prod-2', 'red', 'high', 1, 'single', 'gen-1', '2026-11-30T09:00:00.000Z')`
        )
        .run()
    ).not.toThrow();
    // main's 109 index is still the only one of its name (it is not created twice).
    expect(indexNames.filter((n) => n === "idx_audit_events_user")).toHaveLength(1);
    // Running again is a no-op.
    expect(applyVersionedMigrations(prod)).toBe(120);
    prod.close();
  });

  it("adds the nullable columns and the two partial indexes on a fresh database", async () => {
    const { getDb, getSchemaVersion } = await import("../src/lib/db");
    const db = getDb();
    expect(getSchemaVersion(db)).toBeGreaterThanOrEqual(113);
    const columns = db.prepare("PRAGMA table_info(llm_usage)").all() as Array<{ name: string; type: string; notnull: number }>;
    for (const name of DECISION_JOIN_COLUMNS) {
      const column = columns.find((c) => c.name === name);
      expect(column, name).toBeTruthy();
      expect(column!.notnull, name).toBe(0);
    }
    expect(columns.find((c) => c.name === "attempt_index")!.type).toBe("INTEGER");
    expect(columns.find((c) => c.name === "generation_time_ms")!.type).toBe("INTEGER");
    const indexSql = (name: string) =>
      (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) as { sql: string } | undefined)?.sql ?? "";
    expect(indexSql("idx_llm_usage_run")).toMatch(/WHERE run_id IS NOT NULL/);
    expect(indexSql("idx_llm_usage_provider_request")).toMatch(/WHERE provider_request_id IS NOT NULL/);
  });

  it("upgrades a legacy llm_usage table in place, keeps its rows, and is safe to run twice", async () => {
    const { applyVersionedMigrations } = await import("../src/lib/db");
    const legacy = new RawDatabase(":memory:");
    // The table as it stood at schema 107 (baseline + v2, v14, v86, v91, v99), before main's 108.
    legacy.exec(`
      CREATE TABLE llm_usage (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
        context TEXT NOT NULL DEFAULT 'unknown', key_source TEXT NOT NULL,
        prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER, cost_usd REAL,
        created_at TEXT NOT NULL, key_ref TEXT, connected_account_id TEXT, cost_source TEXT,
        latency_ms INTEGER, status TEXT, cached_prompt_tokens INTEGER, cache_creation_tokens INTEGER,
        cache_creation_1h_tokens INTEGER, reasoning_tokens INTEGER, served_model TEXT, request_count INTEGER
      );
      INSERT INTO llm_usage (id, user_id, provider, model, context, key_source, cost_usd, created_at)
        VALUES ('old-1', 'u1', 'openrouter', 'google/gemini-3.7-flash', 'strategy', 'user', 0.01, '2026-08-01T00:00:00.000Z');
      PRAGMA user_version = 107;
    `);
    expect(applyVersionedMigrations(legacy)).toBe(120);
    for (const name of DECISION_JOIN_COLUMNS) expect(columnsOf(legacy, "llm_usage"), name).toContain(name);
    // History is untouched: the old row is still there and the new columns are NULL on it.
    const old = legacy.prepare("SELECT * FROM llm_usage WHERE id = 'old-1'").get() as UsageRow;
    expect(old).toMatchObject({ model: "google/gemini-3.7-flash", cost_usd: 0.01, run_id: null, seat: null, provider_request_id: null });
    // Idempotent: a restore stamped below 108 that already has the columns (so 108 and 110 both
    // run again) must not fail.
    legacy.pragma("user_version = 107");
    expect(() => applyVersionedMigrations(legacy)).not.toThrow();
    expect(legacy.prepare("SELECT COUNT(*) AS n FROM llm_usage").get()).toEqual({ n: 1 });
    legacy.close();
  });
});

describe("recordLlmUsage: decision-join persistence", () => {
  it("persists run, seat, effort, attempt, selection mode and the provider request id", async () => {
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    recordLlmUsage({
      userId: "join-user",
      provider: "openrouter",
      model: "google/gemini-4-carbon",
      context: "red-team",
      keySource: "user",
      promptTokens: 1_000,
      completionTokens: 200,
      latencyMs: 4321,
      status: "success",
      runId: "  run-123  ",
      seat: "red",
      reasoningEffort: "high",
      attemptIndex: 2,
      selectionMode: "set-thin-history",
      providerRequestId: "gen-abc123"
    });
    const row = await latestRow("join-user");
    expect(row).toMatchObject({
      model: "google/gemini-4-carbon",
      context: "red-team",
      latency_ms: 4321,
      status: "success",
      run_id: "run-123",
      seat: "red",
      reasoning_effort: "high",
      attempt_index: 2,
      selection_mode: "set-thin-history",
      provider_request_id: "gen-abc123",
      // Filled later from the provider's own record, never at write time.
      generation_time_ms: null,
      provider_checked_at: null
    });
    // Carbon is estimated from the table at its Standard tier ($4 / $20 per 1M) when the
    // transport reports no cost.
    expect(row.cost_usd).toBeCloseTo((1_000 * 4 + 200 * 20) / 1_000_000, 10);
    expect(row.cost_source).toBe("estimated");
  });

  it("keeps writing rows for callers that pass none of the new fields", async () => {
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    recordLlmUsage({ userId: "legacy-caller", provider: "openai", model: "gpt-6-luna", context: "chat", keySource: "user", promptTokens: 10, completionTokens: 5 });
    const row = await latestRow("legacy-caller");
    expect(row).toMatchObject({
      model: "gpt-6-luna",
      context: "chat",
      run_id: null,
      seat: null,
      reasoning_effort: null,
      attempt_index: null,
      selection_mode: null,
      provider_request_id: null
    });
  });

  it("sanitises malformed values to NULL instead of losing the row", async () => {
    const { recordLlmUsage } = await import("../src/lib/llm-usage");
    recordLlmUsage({
      userId: "sanitise-user",
      provider: "openrouter",
      model: "gemini-4-neon",
      context: "strategy",
      keySource: "user",
      runId: "   ",
      seat: "purple" as never,
      reasoningEffort: 7 as never,
      attemptIndex: -1,
      selectionMode: "x".repeat(400),
      providerRequestId: `  gen-${"y".repeat(400)}  `
    });
    const row = await latestRow("sanitise-user");
    expect(row).toMatchObject({ run_id: null, seat: null, reasoning_effort: null, attempt_index: null });
    expect(String(row.selection_mode)).toHaveLength(160);
    expect(String(row.provider_request_id)).toHaveLength(160);
    expect(String(row.provider_request_id).startsWith("gen-")).toBe(true);

    recordLlmUsage({
      userId: "sanitise-user",
      provider: "openrouter",
      model: "gemini-4-neon",
      context: "strategy",
      keySource: "user",
      seat: "green",
      attemptIndex: 1.6,
      providerRequestId: 42 as never
    });
    const second = await latestRow("sanitise-user");
    expect(second).toMatchObject({ seat: "green", attempt_index: 2, provider_request_id: null });
    recordLlmUsage({ userId: "sanitise-user", provider: "openrouter", model: "gemini-4-neon", keySource: "user", attemptIndex: Number.NaN });
    expect(await latestRow("sanitise-user")).toMatchObject({ attempt_index: null });
  });
});

describe("getLlmUsageByStrategyRun with run ids on every Green / Red row (ST-4692 on ST-4693)", () => {
  it("charges a stamped row to its run inside the run or as a late reply, and leaves a later manual Red retry out", async () => {
    const { getDb } = await import("../src/lib/db");
    const { getLlmUsageByStrategyRun, recordLlmUsage } = await import("../src/lib/llm-usage");
    const db = getDb();
    const userId = "per-run-stamped-user";
    const run = (id: string, start: string, end: string | null) =>
      db
        .prepare("INSERT INTO strategy_runs (id, user_id, connected_account_id, started_at, finished_at, status) VALUES (?, ?, 'acct-s', ?, ?, 'completed')")
        .run(id, userId, start, end);
    run("sr1", "2026-11-01T10:00:00.000Z", "2026-11-01T10:05:00.000Z");
    run("sr2", "2026-11-01T10:06:00.000Z", null);
    const record = (model: string, context: string, at: string, runId: string, seat: "green" | "red") =>
      recordLlmUsage({
        userId,
        provider: "openrouter",
        model,
        context,
        keySource: "user",
        connectedAccountId: "acct-s",
        billedCostUsd: 0.01,
        runId,
        seat,
        createdAtOverride: at
      });
    // sr1's own Green and Red calls, stamped with sr1 (ST-4692 stamps every Green / Red row).
    record("gpt-6.1-sol", "strategy", "2026-11-01T10:01:00.000Z", "sr1", "green");
    record("claude-sonnet-latest", "red-team", "2026-11-01T10:03:00.000Z", "sr1", "red");
    // A manual Red Team retry of an sr1 proposal carries sr1's id (retry-red-team.ts) but is not
    // part of any run's cost:  between the runs, and again while sr2 is running.
    record("claude-sonnet-latest", "red-team", "2026-11-01T10:05:30.000Z", "sr1", "red");
    record("claude-sonnet-latest", "red-team", "2026-11-01T10:20:00.000Z", "sr1", "red");
    // sr1's late reviewer reply lands while sr2 is running:  still sr1's (ST-4693).
    record("claude-sonnet-latest", "red-team-late", "2026-11-01T10:30:00.000Z", "sr1", "red");
    // sr2 is still open:  its own stamped call counts.
    record("gpt-6-luna", "strategy", "2026-11-01T10:07:00.000Z", "sr2", "green");

    const owners = getLlmUsageByStrategyRun({ userId })
      .map((r) => `${r.runId} ${r.model} ${r.context} ${r.calls}`)
      .sort();
    expect(owners).toEqual([
      "sr1 claude-sonnet-latest red-team 1",
      "sr1 claude-sonnet-latest red-team-late 1",
      "sr1 gpt-6.1-sol strategy 1",
      "sr2 gpt-6-luna strategy 1"
    ]);
  });

  // Merge verifier V1.  A reviewer reply to a MANUAL Red retry that lands after the soft timeout is
  // written by red-team.ts (redLateReplyAttribution) with no run id under the non-run context
  // RED_TEAM_RETRY_LATE_USAGE_CONTEXT, so no run is charged for it: not the run that made the
  // proposal (a stamped red-team-late row is), and not, by time, the run that is newest on the
  // account (an unstamped red-team-late row is).
  it("leaves a manual Red retry's late reply out of every run", async () => {
    const { getDb } = await import("../src/lib/db");
    const { getLlmUsageByStrategyRun, recordLlmUsage } = await import("../src/lib/llm-usage");
    const { redLateReplyAttribution } = await import("../src/lib/red-team");
    const db = getDb();
    const userId = "per-run-manual-retry-late-user";
    const run = (id: string, start: string, end: string | null) =>
      db
        .prepare("INSERT INTO strategy_runs (id, user_id, connected_account_id, started_at, finished_at, status) VALUES (?, ?, 'acct-r', ?, ?, 'completed')")
        .run(id, userId, start, end);
    run("rr1", "2026-11-02T10:00:00.000Z", "2026-11-02T10:05:00.000Z");
    run("rr2", "2026-11-02T11:00:00.000Z", "2026-11-02T11:05:00.000Z");
    const record = (context: string, at: string, runId: string | undefined) =>
      recordLlmUsage({
        userId,
        provider: "openrouter",
        model: "claude-sonnet-latest",
        context,
        keySource: "user",
        connectedAccountId: "acct-r",
        billedCostUsd: 0.02,
        ...(runId ? { runId } : {}),
        seat: "red",
        createdAtOverride: at
      });
    // rr1's own review.
    record("red-team", "2026-11-02T10:02:00.000Z", "rr1");
    // The owner retries Red on an rr1 proposal after rr2 finished; the reviewer answers late.  The
    // late row is written exactly as debateProposal attributes a manual retry's late reply.
    const retry = redLateReplyAttribution({ runId: "rr1", manualRetry: true });
    expect(retry).toEqual({ usageContext: "red-team-retry-late" });
    record(retry.usageContext, "2026-11-02T12:00:00.000Z", retry.runId);

    const owners = getLlmUsageByStrategyRun({ userId })
      .map((r) => `${r.runId} ${r.model} ${r.context} ${r.calls}`)
      .sort();
    expect(owners).toEqual(["rr1 claude-sonnet-latest red-team 1"]);

    // The two shapes V1 rules out, for the record: stamped, it is charged to rr1; unstamped under
    // red-team-late, it is charged by time to rr2, the newest run on the account.
    record("red-team-late", "2026-11-02T12:00:00.000Z", "rr1");
    record("red-team-late", "2026-11-02T12:00:01.000Z", undefined);
    const withAlternatives = getLlmUsageByStrategyRun({ userId })
      .map((r) => `${r.runId} ${r.context} ${r.calls}`)
      .sort();
    expect(withAlternatives).toEqual(["rr1 red-team 1", "rr1 red-team-late 1", "rr2 red-team-late 1"]);
    // A review inside a run is unchanged (ST-4693): its late reply is charged to its run.
    expect(redLateReplyAttribution({ runId: "rr1" })).toEqual({ runId: "rr1", usageContext: "red-team-late" });
  });
});

describe("migration 111: model_decision_ledger", () => {
  it("creates the table with a column for every ledger field, and the three indexes", async () => {
    const { getDb } = await import("../src/lib/db");
    const { MODEL_DECISION_LEDGER_COLUMNS, MODEL_DECISION_LEDGER_TABLE } = await import("../src/lib/model-decision-ledger");
    const db = getDb();
    const columns = columnsOf(db, MODEL_DECISION_LEDGER_TABLE);
    // Same set AND same order as the contract, so SELECT * and the mapper can never drift.
    expect(columns).toEqual(Object.values(MODEL_DECISION_LEDGER_COLUMNS));
    const pk = (db.prepare(`PRAGMA table_info(${MODEL_DECISION_LEDGER_TABLE})`).all() as Array<{ name: string; pk: number }>).filter((c) => c.pk > 0);
    expect(pk.map((c) => c.name)).toEqual(["id"]);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?").all(MODEL_DECISION_LEDGER_TABLE) as Array<{ name: string }>).map((i) => i.name);
    for (const name of ["idx_model_decision_ledger_user_decided", "idx_model_decision_ledger_user_green_class", "idx_model_decision_ledger_user_red_class"]) {
      expect(indexes, name).toContain(name);
    }
  });

  // ST-4692 review (ledger-engine-9): this test checks the erasure LIST and the connected-account
  // purge only; the erasure itself (confirmAndDeleteAccount leaves no ledger row) is exercised in
  // test/model-decision-ledger.test.ts.
  it("is listed for account erasure and survives a connected-account purge", async () => {
    const { DELETE_TABLES_BY_USER_ID_FOR_TEST } = await import("../src/lib/account-deletion");
    expect(DELETE_TABLES_BY_USER_ID_FOR_TEST).toContain("model_decision_ledger");
    // The ledger outlives a disconnected broker account: purging one must leave its rows.
    const db = await import("../src/lib/db");
    const { listModelDecisionLedger, modelDecisionLedgerRowToDb } = await import("../src/lib/model-decision-ledger");
    const userId = "ledger-purge-user";
    const accountId = "ledger-purge-account";
    db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: "PA-LEDGER", label: "Ledger Purge", isActive: true });
    const values = modelDecisionLedgerRowToDb(sampleRow({ id: "proposal-purge", userId, connectedAccountId: accountId }));
    const names = Object.keys(values);
    db.getDb()
      .prepare(`INSERT INTO model_decision_ledger (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...Object.values(values));
    expect(db.purgeConnectedAccount(accountId, userId)).toBe(true);
    expect(listModelDecisionLedger(userId).map((row) => row.id)).toEqual(["proposal-purge"]);
  });
});

describe("model decision ledger contract (row mappers, list)", () => {
  it("round-trips a full row through the table", async () => {
    const { getDb } = await import("../src/lib/db");
    const { listModelDecisionLedger, modelDecisionLedgerRowToDb } = await import("../src/lib/model-decision-ledger");
    const userId = "ledger-roundtrip-user";
    const full = sampleRow({
      id: "proposal-full",
      userId,
      decidedAt: "2026-11-20T15:00:00.000Z",
      // The newer seat receipt fields travel through the table too (wave 1 handoff): the owner's own
      // set, members demoted for failing, the owner's explicit same-model pairing, and why a seat
      // had no model.
      greenSelection: {
        mode: "set-thin-history",
        set: ["gemini-4-carbon", "gemini-4-neon"],
        effort: "medium",
        attempt: 1,
        ownerSet: true,
        demotedForFailures: ["gemini-4-neon"]
      },
      redSelection: {
        mode: "single",
        effort: "high",
        failoverFrom: "claude-sonnet-latest",
        attempt: 2,
        ownerSet: false,
        ownerExplicitSameModel: true,
        unavailable: { reason: "others_unservable", message: "No Red Team model other than gemini-4-carbon can review it now." }
      },
      redVerdict: "approve-at-half",
      humanOverride: true,
      executed: true,
      outcomeBasis: "fill",
      outcomeStatus: "closed",
      returnPct: 1.25,
      alphaPct: -0.4,
      pnlUsd: 12.5,
      ret15m: 0.1,
      ret1h: 0.2,
      ret1d: 0.3,
      ret1w: 0.4,
      excess1d: -0.05,
      excess1w: 0.06,
      cfReturn5d: null,
      cfStatus: null,
      outcomeMeasuredAt: "2026-11-27T15:00:00.000Z",
      attribution: "inferred"
    });
    const sparse = sampleRow({ id: "proposal-sparse", userId, decidedAt: "2026-10-01T15:00:00.000Z" });
    const insert = (row: ReturnType<typeof sampleRow>) => {
      const values = modelDecisionLedgerRowToDb(row);
      const names = Object.keys(values);
      getDb()
        .prepare(`INSERT INTO model_decision_ledger (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
        .run(...Object.values(values));
    };
    insert(full);
    insert(sparse);
    // Oldest decision first; another user's rows never leak in.
    insert(sampleRow({ id: "proposal-other-user", userId: "someone-else" }));
    const rows = listModelDecisionLedger(userId);
    expect(rows.map((row) => row.id)).toEqual(["proposal-sparse", "proposal-full"]);
    expect(rows[1]).toEqual(full);
    expect(rows[0]).toEqual(sparse);
    // The window keeps decisions at or after sinceIso.
    expect(listModelDecisionLedger(userId, { sinceIso: "2026-11-01T00:00:00.000Z" }).map((row) => row.id)).toEqual(["proposal-full"]);
    expect(listModelDecisionLedger(userId, { sinceIso: "   " })).toHaveLength(2);
    expect(listModelDecisionLedger("nobody")).toEqual([]);
  });

  it("maps unknown or malformed stored values to honest defaults, never to a made-up verdict", async () => {
    const { modelDecisionLedgerRowFromDb, normalizeSeatModelSelection } = await import("../src/lib/model-decision-ledger");
    const mapped = modelDecisionLedgerRowFromDb({
      id: "p1",
      user_id: "u1",
      decided_at: "2026-11-01T00:00:00.000Z",
      symbol: "ACME",
      side: "buy",
      proposal_status: "rejected_by_red_team",
      red_verdict: "something-new",
      outcome_basis: "guess",
      attribution: "whatever",
      human_override: 0,
      executed: 0,
      green_selection: "{not json",
      red_selection: JSON.stringify({ mode: "roulette" }),
      return_pct: "1.5",
      first_recorded_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z"
    });
    expect(mapped).toMatchObject({
      id: "p1",
      instrument: "equity",
      redVerdict: "not-reviewed",
      outcomeBasis: null,
      // Never "recorded": an unrecognised value must not credit a model with the decision.
      attribution: "unknown",
      humanOverride: false,
      executed: false,
      greenSelection: null,
      redSelection: null,
      returnPct: null,
      greenModel: null,
      cfReturn5d: null
    });
    expect(normalizeSeatModelSelection(null)).toBeNull();
    expect(normalizeSeatModelSelection("")).toBeNull();
    expect(normalizeSeatModelSelection([])).toBeNull();
    expect(normalizeSeatModelSelection({ mode: "set-random", set: ["a", "", 3, "b"], attempt: 0, effort: "  " })).toEqual({ mode: "set-random", set: ["a", "b"] });
    expect(normalizeSeatModelSelection({ mode: "single", set: Array.from({ length: 60 }, (_, i) => `m${i}`) })?.set).toHaveLength(40);
  });

  it("keeps the newer seat receipt fields only in their exact shape, and drops junk (wave 1 handoff)", async () => {
    const { normalizeSeatModelSelection } = await import("../src/lib/model-decision-ledger");
    // Each field round-trips, from the parsed object and from its JSON text.
    const full = {
      mode: "set-random",
      set: ["gemini-4-carbon", "claude-sonnet-latest"],
      ownerSet: false,
      ownerExplicitSameModel: true,
      demotedForFailures: ["claude-sonnet-latest"],
      unavailable: { reason: "no_servable_member", message: "No model in the Red Team model set can run: acme/x (no API key)." }
    };
    expect(normalizeSeatModelSelection(full)).toEqual(full);
    expect(normalizeSeatModelSelection(JSON.stringify(full))).toEqual(full);
    expect(normalizeSeatModelSelection({ mode: "set-random", ownerSet: true })).toEqual({ mode: "set-random", ownerSet: true });
    for (const reason of ["only_proposer", "others_unservable", "no_servable_member", "no_eligible_model"]) {
      expect(normalizeSeatModelSelection({ mode: "single", unavailable: { reason, message: "Why." } })?.unavailable).toEqual({ reason, message: "Why." });
    }

    // Junk: wrong types, an unknown reason, a missing or blank message, a non-object, an empty list.
    expect(
      normalizeSeatModelSelection({
        mode: "single",
        ownerSet: "true",
        ownerExplicitSameModel: false,
        demotedForFailures: [3, "", "   ", null],
        unavailable: { reason: "made_up", message: "Something." }
      })
    ).toEqual({ mode: "single" });
    expect(normalizeSeatModelSelection({ mode: "single", ownerSet: 1, ownerExplicitSameModel: "true", demotedForFailures: "gemini-4-neon" })).toEqual({ mode: "single" });
    expect(normalizeSeatModelSelection({ mode: "single", unavailable: { reason: "no_eligible_model", message: 42 } })).toEqual({ mode: "single" });
    expect(normalizeSeatModelSelection({ mode: "single", unavailable: { reason: "no_eligible_model", message: "   " } })).toEqual({ mode: "single" });
    expect(normalizeSeatModelSelection({ mode: "single", unavailable: { reason: "no_eligible_model" } })).toEqual({ mode: "single" });
    expect(normalizeSeatModelSelection({ mode: "single", unavailable: ["no_eligible_model", "Why."] })).toEqual({ mode: "single" });
    expect(normalizeSeatModelSelection({ mode: "single", unavailable: "no_eligible_model" })).toEqual({ mode: "single" });
    expect(normalizeSeatModelSelection({ mode: "single", unavailable: { reason: "toString", message: "Inherited key." } })).toEqual({ mode: "single" });
    // Mixed lists keep only the strings; the list is capped like a stored set.
    expect(normalizeSeatModelSelection({ mode: "set-random", demotedForFailures: ["a", 7, "b"] })?.demotedForFailures).toEqual(["a", "b"]);
    expect(normalizeSeatModelSelection({ mode: "set-random", demotedForFailures: Array.from({ length: 60 }, (_, i) => `m${i}`) })?.demotedForFailures).toHaveLength(40);
    // Entries are trimmed, and an id longer than a saved set allows (64, marker excluded) is
    // dropped, for demoted members and for the set alike.
    const longId = "x".repeat(65);
    expect(
      normalizeSeatModelSelection({ mode: "set-random", demotedForFailures: [longId, "  gemini-4-neon  ", "x".repeat(64)] })?.demotedForFailures
    ).toEqual(["gemini-4-neon", "x".repeat(64)]);
    expect(
      normalizeSeatModelSelection({ mode: "set-random", set: [longId, " custom:gpt-5.6-sol ", `custom:${"y".repeat(64)}`, `custom:${"y".repeat(65)}`] })?.set
    ).toEqual(["custom:gpt-5.6-sol", `custom:${"y".repeat(64)}`]);
    // A message is trimmed, and an overlong one is cut, never dropped.
    expect(normalizeSeatModelSelection({ mode: "single", unavailable: { reason: "only_proposer", message: "  Held.  " } })?.unavailable?.message).toBe("Held.");
    // CHANGED EXPECTATION (owner ruling 7, Dec 2, 2026: "If no chosen model can run at all (no key,
    // no route), the chain starts at the named fallbacks"): a held seat's sentence now also names
    // every named fallback that could not start either, so the cap rose from 5,000 to 9,000 to
    // keep every real sentence whole.  Was: a 9,000-character message cut to 5,000.
    const long = normalizeSeatModelSelection({ mode: "single", unavailable: { reason: "only_proposer", message: "x".repeat(12000) } })?.unavailable;
    expect(long?.reason).toBe("only_proposer");
    expect(long?.message).toHaveLength(9000);
    expect(long?.message.endsWith("…")).toBe(true);
    // A real-length receipt (40 entries of 64-character ids, each with the longest reason, and 40
    // named fallbacks that could not start either) is kept whole.
    const entries = Array.from({ length: 40 }, (_, i) => `${`vendor/model-${i}-`.padEnd(64, "x")} (cooling down after an access error)`).join(", ");
    const named = Array.from({ length: 40 }, (_, i) => `${`vendor/named-${i}-`.padEnd(64, "y")} (same model line as the proposer)`).join(", ");
    const realLongest = `No model in the Red Model(s) list can run: ${entries}.  No named fallback can review either: ${named}.  Add an API key under Connections → API keys or change the Red Model(s) under Strategy → Models.  The opening is held for your approval.`;
    expect(realLongest.length).toBeLessThan(9000);
    expect(normalizeSeatModelSelection({ mode: "set-random", unavailable: { reason: "no_servable_member", message: realLongest } })?.unavailable?.message).toBe(realLongest);
  });

  it("keeps all five attributions apart: an owner-staged, rule-written or unattributed row is never read back as recorded", async () => {
    const { getDb } = await import("../src/lib/db");
    const { MODEL_DECISION_ATTRIBUTIONS, listModelDecisionLedger, modelDecisionLedgerRowFromDb, modelDecisionLedgerRowToDb } = await import(
      "../src/lib/model-decision-ledger"
    );
    const userId = "ledger-attribution-user";
    // Amendment A: `manual` = staged by the owner (run id mobile: / chat:), no model proposed it;
    // `system` = the app's own rules wrote it, so no model proposed it and nothing is missing;
    // `unknown` = a model proposed it, but none was recorded and none could be inferred.
    const system = sampleRow({
      id: "proposal-system",
      userId,
      decidedAt: "2026-11-12T15:00:00.000Z",
      side: "sell",
      thesisTag: "Risk-Exit",
      regime: "Active Risk Check",
      greenModel: null,
      greenModelCanonical: null,
      greenClass: null,
      greenEffort: null,
      attribution: "system"
    });
    const manual = sampleRow({
      id: "proposal-manual",
      userId,
      runId: "mobile:abc123",
      decidedAt: "2026-11-10T15:00:00.000Z",
      thesisTag: "Manual-Phone",
      greenModel: null,
      greenModelCanonical: null,
      greenClass: null,
      greenEffort: null,
      attribution: "manual"
    });
    const unknown = sampleRow({
      id: "proposal-unknown",
      userId,
      decidedAt: "2026-06-30T15:00:00.000Z",
      greenModel: null,
      greenModelCanonical: null,
      greenClass: null,
      greenEffort: null,
      attribution: "unknown"
    });
    for (const row of [manual, unknown, system]) {
      const values = modelDecisionLedgerRowToDb(row);
      expect(values.attribution).toBe(row.attribution);
      const names = Object.keys(values);
      getDb()
        .prepare(`INSERT INTO model_decision_ledger (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
        .run(...Object.values(values));
    }
    const rows = listModelDecisionLedger(userId);
    expect(rows.map((row) => [row.id, row.attribution])).toEqual([
      ["proposal-unknown", "unknown"],
      ["proposal-manual", "manual"],
      ["proposal-system", "system"]
    ]);
    expect(rows[2]).toEqual(system);
    expect(rows[1]).toEqual(manual);
    expect(rows[0]).toEqual(unknown);
    expect([...MODEL_DECISION_ATTRIBUTIONS]).toEqual(["recorded", "inferred", "manual", "system", "unknown"]);
    for (const attribution of MODEL_DECISION_ATTRIBUTIONS) {
      expect(modelDecisionLedgerRowFromDb({ attribution }).attribution).toBe(attribution);
    }
    // A missing or wrongly typed value is not a recorded decision either.
    for (const stored of [undefined, null, "", "RECORDED", 1]) {
      expect(modelDecisionLedgerRowFromDb({ attribution: stored }).attribution, String(stored)).toBe("unknown");
    }
  });

  it("a sync never rewrites or removes a ledger row whose source proposal is gone", async () => {
    const { getDb } = await import("../src/lib/db");
    const { listModelDecisionLedger, modelDecisionLedgerRowToDb, syncModelDecisionLedger } = await import("../src/lib/model-decision-ledger");
    // The ledger is the surviving record: this row has no trade_proposals row behind it (as after
    // a disconnected account's proposals were purged), so the sync has nothing to project.
    const userId = "ledger-orphan-user";
    const orphan = sampleRow({ id: "proposal-orphan", userId, decidedAt: "2026-09-01T15:00:00.000Z", outcomeStatus: "open" });
    const values = modelDecisionLedgerRowToDb(orphan);
    const names = Object.keys(values);
    getDb()
      .prepare(`INSERT INTO model_decision_ledger (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(...Object.values(values));

    // Full and incremental: nothing scanned, nothing written, the row byte-for-byte as it was.
    expect(syncModelDecisionLedger(userId, { full: true })).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(syncModelDecisionLedger(userId)).toEqual({ scanned: 0, inserted: 0, updated: 0 });
    expect(listModelDecisionLedger(userId)).toEqual([orphan]);
    // A blank user id is a no-op, never an error.
    expect(syncModelDecisionLedger("")).toEqual({ scanned: 0, inserted: 0, updated: 0 });
  });
});

describe("migration 112: openrouter_activity_daily", () => {
  it("creates the scope-keyed table (scope, day, permaslug, endpoint) and lists it for erasure by scope", async () => {
    const { getDb } = await import("../src/lib/db");
    const db = getDb();
    const info = db.prepare("PRAGMA table_info(openrouter_activity_daily)").all() as Array<{ name: string; pk: number; notnull: number }>;
    expect(info.map((c) => c.name)).toEqual([
      "scope",
      "date",
      "model",
      "model_permaslug",
      "endpoint_id",
      "provider_name",
      "usage_usd",
      "byok_usage_usd",
      "requests",
      "prompt_tokens",
      "completion_tokens",
      "reasoning_tokens",
      "cached_tokens",
      "fetched_at"
    ]);
    expect(info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name)).toEqual(["scope", "date", "model_permaslug", "endpoint_id"]);
    // A user's rows are keyed by scope = 'user:<userId>'; there is no user_id column, so the
    // generic user_id erasure loop cannot cover the table (it would fail on the missing column).
    // Account erasure removes the rows by scope instead: see the erasure test in
    // test/account-deletion.test.ts.
    expect(info.some((c) => c.name === "user_id")).toBe(false);
    const { DELETE_TABLES_BY_USER_ID_FOR_TEST, DELETE_TABLES_BY_USER_SCOPE_FOR_TEST } = await import("../src/lib/account-deletion");
    expect(DELETE_TABLES_BY_USER_ID_FOR_TEST).not.toContain("openrouter_activity_daily");
    expect(DELETE_TABLES_BY_USER_SCOPE_FOR_TEST).toContain("openrouter_activity_daily");
    // Re-syncing a day replaces the row instead of duplicating it.
    const upsert = db.prepare(
      `INSERT INTO openrouter_activity_daily (scope, date, model, model_permaslug, endpoint_id, usage_usd, requests, fetched_at)
       VALUES ('user:u-resync', '2026-11-28', 'google/gemini-4-carbon', 'google/gemini-4-carbon-20261120', 'ep-1', ?, ?, ?)
       ON CONFLICT(scope, date, model_permaslug, endpoint_id) DO UPDATE SET usage_usd = excluded.usage_usd, requests = excluded.requests, fetched_at = excluded.fetched_at`
    );
    upsert.run(1.5, 10, "2026-11-29T00:00:00.000Z");
    upsert.run(1.75, 12, "2026-11-29T06:00:00.000Z");
    expect(db.prepare("SELECT usage_usd, requests FROM openrouter_activity_daily WHERE date = '2026-11-28'").all()).toEqual([{ usage_usd: 1.75, requests: 12 }]);
  });

  it("applies 108-120 on a blank database with no baseline tables", async () => {
    const { applyVersionedMigrations } = await import("../src/lib/db");
    const blank = new RawDatabase(":memory:");
    expect(() => applyVersionedMigrations(blank)).not.toThrow();
    expect(Number(blank.pragma("user_version", { simple: true }))).toBe(120);
    // 108 and 110 skip a missing llm_usage and 109 a missing audit_events (the baseline creates
    // both); 111, 112 and 113 create their tables.
    expect(columnsOf(blank, "llm_usage")).toEqual([]);
    expect(columnsOf(blank, "model_decision_ledger").length).toBeGreaterThan(0);
    expect(columnsOf(blank, "openrouter_activity_daily").length).toBeGreaterThan(0);
    expect(columnsOf(blank, "openrouter_model_hourly").length).toBeGreaterThan(0);
    blank.close();
  });
});

/** A minimal valid ledger row; override any field.  The base is typed as the row itself and the
 *  overrides as a partial row, so tsc checks every field (no cast). */
function sampleRow(overrides: Partial<ModelDecisionLedgerRow> = {}): ModelDecisionLedgerRow {
  const base: ModelDecisionLedgerRow = {
    id: "proposal-1",
    userId: "u1",
    connectedAccountId: null,
    accountEnvironment: "paper",
    runId: "run-1",
    decidedAt: "2026-11-01T15:00:00.000Z",
    symbol: "ACME",
    side: "buy",
    instrument: "equity",
    orderType: "limit",
    thesisTag: "momentum",
    proposedThesisTag: null,
    regime: "risk-on",
    confidence: 0.7,
    notional: 500,
    promptVersion: "v-test",
    greenModel: "gemini-4-carbon",
    greenModelCanonical: "gemini-4-carbon",
    greenClass: "google-pro",
    greenEffort: "medium",
    greenSelection: null,
    redModel: "claude-sonnet-latest",
    redModelCanonical: "claude-sonnet-latest",
    redClass: "anthropic-sonnet",
    redEffort: null,
    redSelection: null,
    redVerdict: "reject",
    redTrigger: null,
    humanOverride: false,
    proposalStatus: "rejected_by_red_team",
    executed: false,
    outcomeBasis: "counterfactual",
    outcomeStatus: null,
    returnPct: null,
    alphaPct: null,
    pnlUsd: null,
    ret15m: null,
    ret1h: null,
    ret1d: null,
    ret1w: null,
    excess1d: null,
    excess1w: null,
    cfReturn5d: -2.5,
    cfStatus: "matured",
    outcomeMeasuredAt: null,
    attribution: "recorded",
    firstRecordedAt: "2026-11-01T15:00:05.000Z",
    updatedAt: "2026-11-01T15:00:05.000Z"
  };
  return { ...base, ...overrides };
}
