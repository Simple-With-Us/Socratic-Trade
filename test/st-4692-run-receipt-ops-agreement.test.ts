/**
 * ST-4692 merge with main (R8): one strategy run, described by main's ST-4700 run receipts
 * (Strategy Runs, `attachRunModelReceipts` over `getLlmUsageByStrategyRun`) and by this branch's
 * run inspector (`GET /api/ops/runs` list fields `calls`, `failedAttempts`, `costUsd`,
 * `lateCostUsd`).  The two must agree:
 *
 *   - a usage row whose status is "error" is a failed attempt, not a call (lead decision D8): the
 *     inspector counts it in `failedAttempts`, the receipt does not count it as a call;
 *   - a call with no cost on record ($0 although tokens were used) is never summed as $0 (D9): the
 *     receipt reads "partial cost" and the picker shows no average for that model and team;
 *   - a late reply to a manual Red retry ("red-team-retry-late") is not charged to the run: it
 *     carries no run id, so neither view counts it;
 *   - an on-time manual Red retry stamped with the run's id but made after the run finished is
 *     not the run's spend in either view (the receipts' finish rule): the inspector shows it apart,
 *     in `afterRunCalls` / `afterRunCostUsd` (merge repair V4), never silently dropped;
 *   - the picker's runs and per-run average leave a paid failed attempt out, as the receipt does
 *     (merge repair V5).
 *
 * The identities asserted (the inspector's fields cover every context of the run, so the fixture
 * holds only Green and Red rows):
 *   receipt calls          = inspector calls - inspector failedAttempts - late replies of the run
 *   receipt cost           = inspector costUsd - inspector lateCostUsd - cost of the failed attempts
 *   receipt unpriced calls = inspector uncostedCalls - uncosted late replies of the run (V6)
 * The list fields carry neither the number of late replies nor the failed attempts' cost, so the
 * test states those figures from the fixture.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const suffix = randomUUID().slice(0, 8);
const USER = `receipt-ops-${suffix}`;
const ACCOUNT = `acct-receipt-ops-${suffix}`;
const RUN = randomUUID();
const RETRY_RUN = randomUUID();
// A second user with one run in which a paid failed attempt is the only row of its model (V5).
const PICKER_USER = `receipt-ops-picker-${suffix}`;
const PICKER_ACCOUNT = `acct-receipt-ops-picker-${suffix}`;
const PICKER_RUN = randomUUID();
const NOW = new Date("2026-11-30T18:00:00.000Z");

type Db = typeof import("../src/lib/db");
let db: Db;

function insertRun(id: string, startedAt: string, finishedAt: string, user = USER, account = ACCOUNT): void {
  db.getDb()
    .prepare(
      `INSERT INTO strategy_runs (id, user_id, connected_account_id, account_number, started_at, finished_at, status, summary, origin, owner_instance)
       VALUES (?, ?, ?, 'ACCT-NUM-HIDDEN', ?, ?, 'completed', 'Evaluated 1 proposal(s).', 'autonomous', 'test-instance')`
    )
    .run(id, user, account, startedAt, finishedAt);
}

function insertUsage(row: {
  at: string;
  runId: string | null;
  context: string;
  model: string;
  servedModel?: string;
  status: string | null;
  costUsd: number | null;
  totalTokens: number;
  user?: string;
  account?: string;
}): void {
  db.getDb()
    .prepare(
      `INSERT INTO llm_usage (id, user_id, provider, model, context, key_source, connected_account_id, prompt_tokens, completion_tokens, total_tokens, cost_usd, status, served_model, run_id, created_at)
       VALUES (?, ?, 'openrouter', ?, ?, 'user', ?, ?, 0, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      randomUUID(),
      row.user ?? USER,
      row.model,
      row.context,
      row.account ?? ACCOUNT,
      row.totalTokens,
      row.totalTokens,
      row.costUsd,
      row.status,
      row.servedModel ?? null,
      row.runId,
      row.at
    );
}

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-receipt-ops-${randomUUID()}.db`)}`;
  db = await import("../src/lib/db");
  db.getDb();

  // The run: 15:00 to 15:04.  The inspector reads its rows from 14:55 to 16:04.
  insertRun(RUN, "2026-11-30T15:00:00.000Z", "2026-11-30T15:04:00.000Z");
  // Green: a paid failed attempt and a free one (failed over), then the call that served.
  insertUsage({ at: "2026-11-30T15:00:20.000Z", runId: RUN, context: "strategy", model: "gpt-6-luna", status: "error", costUsd: 0.001, totalTokens: 40 });
  insertUsage({ at: "2026-11-30T15:00:25.000Z", runId: RUN, context: "strategy", model: "gpt-6-luna", status: "error", costUsd: 0, totalTokens: 0 });
  insertUsage({ at: "2026-11-30T15:00:30.000Z", runId: RUN, context: "strategy", model: "gpt-6.1-sol", servedModel: "openai/gpt-6.1-sol", status: "success", costUsd: 0.004, totalTokens: 120 });
  // Red: two reviews by one model; the second used tokens but has no cost on record (D9).
  insertUsage({ at: "2026-11-30T15:01:00.000Z", runId: RUN, context: "red-team", model: "claude-sonnet-latest", servedModel: "anthropic/claude-sonnet-latest", status: "success", costUsd: 0.01, totalTokens: 300 });
  insertUsage({ at: "2026-11-30T15:01:30.000Z", runId: RUN, context: "red-team", model: "claude-sonnet-latest", servedModel: "anthropic/claude-sonnet-latest", status: "success", costUsd: 0, totalTokens: 250 });
  // A late Green reply, metered after the run stopped waiting (an OK late reply keeps status NULL).
  insertUsage({ at: "2026-11-30T15:10:00.000Z", runId: RUN, context: "strategy-late", model: "gpt-6-luna", status: null, costUsd: 0.003, totalTokens: 90 });
  // A late reply to the owner's manual Red retry: written with no run id (red-team.ts
  // redLateReplyAttribution), so it is spend outside every run.
  insertUsage({ at: "2026-11-30T15:20:00.000Z", runId: null, context: "red-team-retry-late", model: "claude-sonnet-latest", status: null, costUsd: 0.02, totalTokens: 200 });

  // A second run, 16:30 to 16:34, whose proposal the owner re-reviewed by hand at 16:50 (an
  // on-time manual Red retry stamped with the run's id, after the run finished).
  insertRun(RETRY_RUN, "2026-11-30T16:30:00.000Z", "2026-11-30T16:34:00.000Z");
  insertUsage({ at: "2026-11-30T16:30:30.000Z", runId: RETRY_RUN, context: "strategy", model: "gpt-6.1-sol", status: "success", costUsd: 0.004, totalTokens: 120 });
  insertUsage({ at: "2026-11-30T16:50:00.000Z", runId: RETRY_RUN, context: "red-team", model: "claude-sonnet-latest", status: "success", costUsd: 0.05, totalTokens: 300 });

  // The verifier's picker probe (V5): Green's first model fails, billed, and fails over; that model
  // has no other row anywhere, so nothing but the failed attempt could make it a run it served.
  insertRun(PICKER_RUN, "2026-11-30T15:00:00.000Z", "2026-11-30T15:04:00.000Z", PICKER_USER, PICKER_ACCOUNT);
  insertUsage({ at: "2026-11-30T15:00:20.000Z", runId: PICKER_RUN, context: "strategy", model: "gpt-6-nova-failed-only", status: "error", costUsd: 0.002, totalTokens: 10, user: PICKER_USER, account: PICKER_ACCOUNT });
  insertUsage({ at: "2026-11-30T15:00:30.000Z", runId: PICKER_RUN, context: "strategy", model: "gpt-6.1-sol", status: "success", costUsd: 0.004, totalTokens: 10, user: PICKER_USER, account: PICKER_ACCOUNT });
}, 180_000);

async function inspectorRow(runId: string) {
  const { buildOpsRunsList } = await import("../src/lib/ops-runs");
  const result = await buildOpsRunsList({ mode: "list", userId: USER, sinceRaw: "2026-11-30T12:00:00.000Z", untilRaw: null, limit: 10 }, NOW);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  const run = result.payload.runs.find((row) => row.id === runId);
  expect(run, `the inspector lists ${runId}`).toBeTruthy();
  return run!.llm;
}

async function receiptsFor(runId: string) {
  const { getLlmUsageByStrategyRun } = await import("../src/lib/llm-usage");
  const { attachRunModelReceipts } = await import("../src/lib/strategy-run-model-receipts");
  const runs = [{ id: runId }] as Parameters<typeof attachRunModelReceipts>[0];
  const usage = getLlmUsageByStrategyRun({ userId: USER, connectedAccountId: ACCOUNT, includeReceiptDetails: true });
  return attachRunModelReceipts(runs, usage)[0]!.modelReceipts ?? [];
}

describe("run receipts and the run inspector describe the same run (R8)", () => {
  it("counts calls and failed attempts the same way", async () => {
    const llm = await inspectorRow(RUN);
    // Every row stamped with the run: 2 failed Green attempts, 1 Green call, 2 Red calls, 1 late
    // reply.  The manual retry's late reply has no run id and is not one of them.
    expect(llm).toMatchObject({ calls: 6, failedAttempts: 2, afterRunCalls: 0, afterRunCostUsd: null });
    const receipts = await receiptsFor(RUN);
    const receiptCalls = receipts.reduce((sum, receipt) => sum + receipt.calls, 0);
    const lateRepliesOfRun = 1;
    expect(receiptCalls).toBe(llm.calls! - llm.failedAttempts! - lateRepliesOfRun);
    expect(receipts.map((r) => [r.role, r.model, r.calls, r.pricedCalls])).toEqual([
      ["green", "openai/gpt-6.1-sol", 1, 1],
      ["red", "anthropic/claude-sonnet-latest", 2, 1]
    ]);
  });

  it("adds up to the same cost, with no uncosted call summed as $0 (D9)", async () => {
    const { runModelReceiptCost } = await import("../src/lib/strategy-run-model-receipts");
    const llm = await inspectorRow(RUN);
    expect(llm.costUsd).toBeCloseTo(0.018, 9);
    expect(llm.lateCostUsd).toBeCloseTo(0.003, 9);
    const receipts = await receiptsFor(RUN);
    const receiptCost = receipts.reduce((sum, receipt) => sum + receipt.recordedCostUsd, 0);
    const failedAttemptCost = 0.001;
    expect(receiptCost).toBeCloseTo(llm.costUsd! - llm.lateCostUsd! - failedAttemptCost, 9);
    // The Red review with tokens and a $0 cost is a cost not on record: partial, never "$0.01 recorded".
    const red = receipts.find((r) => r.role === "red")!;
    expect(runModelReceiptCost(red)).toBe("$0.01 recorded · partial cost");
    expect(runModelReceiptCost(receipts.find((r) => r.role === "green")!)).toBe("<$0.01 recorded");
    // V6: the inspector says the same thing, so its costUsd is read as a floor, not as complete.
    const receiptUnpriced = receipts.reduce((sum, receipt) => sum + receipt.calls - receipt.pricedCalls, 0);
    const uncostedLateRepliesOfRun = 0;
    expect(llm.uncostedCalls).toBe(1);
    expect(receiptUnpriced).toBe(llm.uncostedCalls! - uncostedLateRepliesOfRun);
  });

  it("gives the picker no Red average for that model, and Green's own average (D9)", async () => {
    const { getLlmUsageByStrategyRun } = await import("../src/lib/llm-usage");
    const { aggregateModelStats } = await import("../src/lib/model-stats");
    const stats = aggregateModelStats({
      usageRows: [],
      latencyEvents: [],
      benchmarkSummaries: [],
      closedLots: [],
      runUsageRows: getLlmUsageByStrategyRun({ userId: USER, includeReceiptDetails: true })
    });
    const stat = (model: string, role: string) => stats.find((s) => s.model === model && s.role === role);
    // One run: the manual retry after the second run finished is not that run's spend.
    expect(stat("claude-sonnet-latest", "red")?.runs).toBe(1);
    expect(stat("claude-sonnet-latest", "red")?.avgCostPerRunUsd).toBeNull();
    // gpt-6.1-sol served Green in both runs at $0.004 each.
    expect(stat("gpt-6.1-sol", "green")?.runs).toBe(2);
    expect(stat("gpt-6.1-sol", "green")?.avgCostPerRunUsd).toBeCloseTo(0.004, 9);
  });

  it("leaves the manual Red retry's late reply out of both views", async () => {
    const receipts = await receiptsFor(RUN);
    expect(receipts.some((r) => r.model === "claude-sonnet-latest" && r.recordedCostUsd >= 0.02)).toBe(false);
    const llm = await inspectorRow(RUN);
    expect(llm.costUsd).toBeLessThan(0.02);
  });

  // Merge repair V4 (was "differs on ...", which pinned the disagreement): the inspector applies
  // the receipts' finish rule, so an on-time manual Red retry stamped with the run but made after
  // the run finished is not the run's spend in either view.  The inspector still shows it, apart.
  it("agrees on an on-time manual Red retry stamped with the run after it finished", async () => {
    const llm = await inspectorRow(RETRY_RUN);
    expect(llm).toMatchObject({ calls: 1, failedAttempts: 0, uncostedCalls: 0, afterRunCalls: 1 });
    expect(llm.costUsd).toBeCloseTo(0.004, 9);
    expect(llm.afterRunCostUsd).toBeCloseTo(0.05, 9);
    const receipts = await receiptsFor(RETRY_RUN);
    expect(receipts.map((r) => [r.role, r.calls])).toEqual([["green", 1]]);
    expect(receipts.reduce((sum, receipt) => sum + receipt.calls, 0)).toBe(llm.calls! - llm.failedAttempts!);
    expect(receipts.reduce((sum, receipt) => sum + receipt.recordedCostUsd, 0)).toBeCloseTo(llm.costUsd!, 9);
  });

  // Merge repair V5: the picker credits a model with a run only when it answered in it, the same
  // rule as the receipt.  A paid failed attempt is not a run that model served.
  it("never counts a paid failed attempt as a run the model served", async () => {
    const { getLlmUsageByStrategyRun } = await import("../src/lib/llm-usage");
    const { aggregateModelStats } = await import("../src/lib/model-stats");
    const { attachRunModelReceipts } = await import("../src/lib/strategy-run-model-receipts");
    const rows = getLlmUsageByStrategyRun({ userId: PICKER_USER, includeReceiptDetails: true });
    const stats = aggregateModelStats({ usageRows: [], latencyEvents: [], benchmarkSummaries: [], closedLots: [], runUsageRows: rows });
    const stat = (model: string) => stats.find((s) => s.model === model && s.role === "green");
    expect(stat("gpt-6-nova-failed-only")?.runs ?? 0).toBe(0);
    expect(stat("gpt-6-nova-failed-only")?.avgCostPerRunUsd ?? null).toBeNull();
    expect(stat("gpt-6.1-sol")?.runs).toBe(1);
    expect(stat("gpt-6.1-sol")?.avgCostPerRunUsd).toBeCloseTo(0.004, 9);
    const receipts = attachRunModelReceipts([{ id: PICKER_RUN }] as Parameters<typeof attachRunModelReceipts>[0], rows)[0]!.modelReceipts ?? [];
    expect(receipts.map((r) => [r.role, r.model, r.calls])).toEqual([["green", "gpt-6.1-sol", 1]]);
  });
});
