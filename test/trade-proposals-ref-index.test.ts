/**
 * ST-4728 (BM-09): the order-provenance probe chain's first lookup
 * (`SELECT 1 FROM trade_proposals WHERE user_id = ? AND account_number = ? AND ref_id = ?`) and the
 * order-role match (`SELECT ref_id FROM trade_proposals WHERE user_id = ? AND account_number = ?`)
 * stopped on the (user_id, account_number) prefix of the existing indexes and read every proposal
 * the account has — per working order per replacement-pump tick, and per Orders dashboard refresh.
 * Migration 116 adds idx_trade_proposals_user_account_ref so both stop at ref_id. Purely additive:
 * narrowing loadOrderRoleContexts to the working orders' ref ids is deliberately deferred.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

const originalDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-tp-ref-index-${randomUUID()}.db`)}`;
});

afterAll(() => {
  // Restore the process-wide override so it cannot leak into later test files
  // (Kody review 4809902134).
  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

describe("trade_proposals (user_id, account_number, ref_id) index (ST-4728 BM-09)", () => {
  it("the provenance probe and order-role statements use idx_trade_proposals_user_account_ref", async () => {
    const { getDb, insertProposal } = await import("../src/lib/db");
    const userId = `explain-ref-${randomUUID()}`;
    const accountNumber = `ACC-${randomUUID()}`;
    // Enough rows that sqlite_stat1 (production keeps it fresh via the scheduled ANALYZE pass)
    // shows the three-column lookup as the selective plan rather than the sort-avoiding prefix.
    for (let i = 0; i < 40; i++) {
      insertProposal({
        id: randomUUID(),
        runId: randomUUID(),
        accountNumber,
        userId,
        proposal: {
          symbol: "AAPL",
          side: "buy",
          type: "market",
          quantity: 1,
          timeInForce: "gfd",
          marketHours: "regular_hours",
          rationale: "ref index fixture",
          tradeThesisTag: "Momentum-Breakout",
          entryMarketRegime: "Neutral (Normal Volatility)"
        },
        decision: { approved: true, reasons: [] },
        status: "placed",
        refId: i === 0 ? "ref-target" : `ref-${randomUUID()}`
      });
    }
    const db = getDb();
    db.pragma("analysis_limit=400");
    db.exec("ANALYZE");

    // The exact statement shape hasTrackedAppOrderIntent runs (order-provenance.ts).
    const probePlan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM trade_proposals WHERE user_id = ? AND account_number = ? AND ref_id = ?`)
      .all(userId, accountNumber, "ref-target") as Array<{ detail: string }>;
    expect(probePlan.map((row) => row.detail).join(" | ")).toContain("idx_trade_proposals_user_account_ref");

    // The exact statement shape loadOrderRoleContexts runs (order-role-context.ts).
    const rolePlan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT ref_id FROM trade_proposals WHERE user_id = ? AND account_number = ?`)
      .all(userId, accountNumber) as Array<{ detail: string }>;
    expect(rolePlan.map((row) => row.detail).join(" | ")).toContain("idx_trade_proposals_user_account_ref");
  });

  it("the index exists after migration", async () => {
    const { getDb } = await import("../src/lib/db");
    const names = (
      getDb()
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'trade_proposals'`)
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(names).toContain("idx_trade_proposals_user_account_ref");
  });
});
