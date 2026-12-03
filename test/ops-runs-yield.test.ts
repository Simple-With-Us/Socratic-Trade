/**
 * ST-4692 (Part R): the ops read paths run on the trading process, and better-sqlite3 blocks its
 * event loop while a statement runs.  The builders must hand the loop back between statements:
 * /api/ops/llm-errors after every source read, and the run readers after every statement that
 * returned rows.  `yieldEventLoop` is wrapped here so the yields can be counted.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const yields = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/lib/slow-sync-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/slow-sync-guard")>();
  return {
    ...actual,
    yieldEventLoop: () => {
      yields.count += 1;
      return actual.yieldEventLoop();
    }
  };
});

type Db = typeof import("../src/lib/db");
type Usage = typeof import("../src/lib/llm-usage");
type OpsRuns = typeof import("../src/lib/ops-runs");
let db: Db;
let usage: Usage;
let ops: OpsRuns;

const suffix = randomUUID().slice(0, 8);
const USER = `ops-yield-${suffix}`;
const ACCOUNT = `acct-yield-${suffix}`;
const RUN = randomUUID();

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-runs-yield-${randomUUID()}.db`)}`;
  db = await import("../src/lib/db");
  usage = await import("../src/lib/llm-usage");
  ops = await import("../src/lib/ops-runs");
  db.upsertConnectedAccount({ id: ACCOUNT, userId: USER, broker: "alpaca", environment: "paper", accountNumber: "PAPER-Y", label: "Yield", isActive: true });
  const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const finishedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  db.getDb()
    .prepare(
      `INSERT INTO strategy_runs (id, user_id, connected_account_id, account_number, started_at, finished_at, status, summary, origin, owner_instance)
       VALUES (?, ?, ?, 'PAPER-Y', ?, ?, 'completed', 'ok', 'autonomous', 'test-instance')`
    )
    .run(RUN, USER, ACCOUNT, startedAt, finishedAt);
  db.audit("llm_step", { runId: RUN, step: "bull", model: "m", status: "failed", reason: "boom" }, USER, ACCOUNT);
  db.audit("strategy_llm_failover", { runId: RUN, step: "bull", fromModel: "m", httpStatus: 503, toModel: "n" }, USER, ACCOUNT);
  db.audit("llm_call_latency", { runId: RUN, step: "bull", model: "m", ok: false, status: 503 }, USER, ACCOUNT);
  usage.recordLlmUsage({ userId: USER, provider: "openrouter", keySource: "user", model: "m", context: "strategy", seat: "green", status: "error", runId: RUN } as Parameters<Usage["recordLlmUsage"]>[0]);
}, 120_000);

describe("event-loop yields on the ops read paths", () => {
  it("llm-errors yields after every source read", async () => {
    yields.count = 0;
    const result = await ops.buildOpsLlmErrors({ sinceRaw: null, untilRaw: null });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.totals.receipts).toBe(4);
    // 15 audit sources plus one provider's three failed statuses: one yield after each read.
    expect(yields.count).toBeGreaterThanOrEqual(ops.OPS_LLM_ERROR_AUDIT_SOURCES.length + ops.OPS_LLM_USAGE_ERROR_STATUSES.length);
  });

  it("the run detail yields after every audit and usage statement that returned rows", async () => {
    yields.count = 0;
    const result = await ops.buildOpsRunDetail(RUN);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.timeline.map((event) => event.kind)).toEqual(["llm_step", "strategy_llm_failover", "llm_call_latency"]);
    // Three audit statements with rows and one usage read, on top of the builder's own two.
    expect(yields.count).toBeGreaterThanOrEqual(6);
  });
});
