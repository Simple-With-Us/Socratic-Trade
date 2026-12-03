// ST-4692 review G-C-4: the scheduled auto-tune records `llm_side_call_failed` only for a failure
// of the tuner itself (where its LLM call runs), never for the policy, cadence or budget work
// around it, and never for a database error.  What the scheduler returns is unchanged.
//
// A file of its own: it wraps llm-budget's reservation, which the framework-review and lesson
// cases in st-4692-side-call-failures.test.ts must see unwrapped.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-auto-tune-scope-${randomUUID()}.db`)}`;
  vi.setConfig({ testTimeout: 30_000 });
});

const tuning = vi.hoisted(() => ({ apply: vi.fn() }));
vi.mock("../src/lib/strategy-tuning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/strategy-tuning")>();
  return { ...actual, applyAutonomousWeightTuning: tuning.apply };
});

const budget = vi.hoisted(() => ({ reserveError: undefined as Error | undefined }));
vi.mock("../src/lib/llm-budget", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/llm-budget")>();
  return {
    ...actual,
    reserveLlmRunBudget: (...args: Parameters<typeof actual.reserveLlmRunBudget>) => {
      if (budget.reserveError) throw budget.reserveError;
      return actual.reserveLlmRunBudget(...args);
    }
  };
});

afterEach(() => {
  tuning.apply.mockReset();
  budget.reserveError = undefined;
});

async function seedAccount(): Promise<{ userId: string; accountId: string }> {
  const db = await import("../src/lib/db");
  const userId = `autotune-scope-${randomUUID()}`;
  const accountId = `account-${randomUUID()}`;
  db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: "SCOPE-ACCT", label: "Scope", isActive: true });
  db.setPolicy({ ...DEFAULT_POLICY, connectedAccountId: accountId, accountNumber: "SCOPE-ACCT", tuning: { autoApplyWeights: true } }, userId, accountId);
  return { userId, accountId };
}

async function sideCallRows(userId: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return (
    getDb().prepare("SELECT payload FROM audit_events WHERE user_id = ? AND kind = 'llm_side_call_failed' ORDER BY rowid ASC").all(userId) as Array<{ payload: string }>
  ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
}

describe("auto-tune: what counts as a failed LLM side call (review G-C-4)", () => {
  it("records a failure the tuner throws (the control case)", async () => {
    const { userId, accountId } = await seedAccount();
    const { maybeAutoTuneWeights } = await import("../src/lib/auto-tune-scheduler");
    tuning.apply.mockRejectedValueOnce(new Error("Empty strategy tuning response returned from LLM API."));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await maybeAutoTuneWeights(userId, Date.now(), accountId)).toEqual({ ran: false, skippedReason: "error" });
    } finally {
      errorLog.mockRestore();
    }
    const rows = await sideCallRows(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ job: "auto-tune", context: "strategy-tuning", kind: "error" });
  });

  it("does not record a failure before the tuner starts (the budget reservation); the skip is unchanged", async () => {
    const { userId, accountId } = await seedAccount();
    const { maybeAutoTuneWeights } = await import("../src/lib/auto-tune-scheduler");
    budget.reserveError = new Error("reservation ledger unavailable");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await maybeAutoTuneWeights(userId, Date.now(), accountId)).toEqual({ ran: false, skippedReason: "error" });
    } finally {
      errorLog.mockRestore();
    }
    expect(tuning.apply).not.toHaveBeenCalled();
    expect(await sideCallRows(userId)).toHaveLength(0);
  });

  it("does not record a database error thrown inside the tuner; the skip is unchanged", async () => {
    const { userId, accountId } = await seedAccount();
    const { maybeAutoTuneWeights } = await import("../src/lib/auto-tune-scheduler");
    const { SqliteError } = await import("better-sqlite3");
    tuning.apply.mockRejectedValueOnce(new SqliteError("database is locked", "SQLITE_BUSY"));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await maybeAutoTuneWeights(userId, Date.now(), accountId)).toEqual({ ran: false, skippedReason: "error" });
    } finally {
      errorLog.mockRestore();
    }
    expect(await sideCallRows(userId)).toHaveLength(0);
  });
});
