/**
 * ST-4728 (BM-10): the proposal convergence pass used to examine the OLDEST 200 `placed` rows
 * every ten minutes (ORDER BY created_at ASC), and rows that never converge (no order id, an
 * unreconcilable receipt, a broker that no longer returns the order) stay `placed` forever — once
 * an account accumulated 200 of them, every newer placed proposal was starved behind them and its
 * fills were booked late or only by another path. The sweep now covers bounded slices from BOTH
 * ends (100 newest + 100 oldest by COALESCE(placed_at, created_at)), so recent work is always
 * covered AND the oldest stuck rows — including legacy rows whose placed_at is still NULL — stay
 * reachable (Kody review 4809901972).
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convergePlacedProposals } from "../src/lib/fill-reconciliation";
import { getDb, insertProposal } from "../src/lib/db";
import type { BrokerGateway } from "../src/lib/types";

const originalDatabaseUrl = process.env.DATABASE_URL;

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-converge-window-${randomUUID()}.db`)}`;
});

afterAll(() => {
  // Restore the process-wide override so it cannot leak into later test files
  // (Kody review 4809593482).
  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

const proposalBlob = {
  symbol: "AAPL",
  side: "buy",
  type: "market",
  quantity: 1,
  timeInForce: "gfd",
  marketHours: "regular_hours",
  rationale: "convergence window fixture",
  tradeThesisTag: "Momentum-Breakout",
  entryMarketRegime: "Neutral (Normal Volatility)"
};

function seedPlacedProposal(input: { orderId?: string; createdAtIso: string; placedAtIso?: string }): string {
  const id = randomUUID();
  insertProposal({
    id,
    runId: randomUUID(),
    accountNumber: ACCOUNT,
    userId: USER,
    proposal: proposalBlob,
    decision: { approved: true, reasons: [] },
    status: "placed",
    ...(input.orderId ? { orderId: input.orderId } : {})
  });
  const db = getDb();
  if (input.placedAtIso) {
    db.prepare(`UPDATE trade_proposals SET created_at = ?, placed_at = ? WHERE id = ?`).run(input.createdAtIso, input.placedAtIso, id);
  } else {
    // Rows placed before the placed_at column existed keep NULL — the legacy shape.
    db.prepare(`UPDATE trade_proposals SET created_at = ?, placed_at = NULL WHERE id = ?`).run(input.createdAtIso, id);
  }
  return id;
}

const USER = `converge-window-${randomUUID()}`;
const ACCOUNT = `ACC-WINDOW-${randomUUID()}`;

describe("convergePlacedProposals examines the newest placed proposals (ST-4728 BM-10)", () => {
  it("200 non-converging legacy rows do not starve a newer placed proposal out of the window", async () => {
    // 200 rows that can never converge: no order id and no receipts, so convergeOneProposal returns
    // on each without transitioning anything. All legacy-shaped (placed_at NULL).
    const oldBase = Date.parse("2026-01-01T00:00:00.000Z");
    for (let i = 0; i < 200; i++) {
      seedPlacedProposal({ createdAtIso: new Date(oldBase + i * 60_000).toISOString() });
    }
    // The NEW placed proposal: hours old at most, with an order the broker no longer returns
    // (getEquityOrder answers undefined) — its examination is observable through the
    // proposal_order_not_found audit row.
    const newId = seedPlacedProposal({
      orderId: "ord-new-target",
      createdAtIso: new Date(Date.now() - 60_000).toISOString(),
      placedAtIso: new Date(Date.now() - 60_000).toISOString()
    });

    const summary: Record<string, number> = {};
    await convergePlacedProposals({
      gateway: { getEquityOrder: async () => undefined } as unknown as BrokerGateway,
      accountNumber: ACCOUNT,
      userId: USER,
      budget: { remaining: 10 },
      ignoreThrottle: true,
      summary
    });

    // The new row was examined: exactly one broker order lookup, for its order id, with the
    // not-found receipt deduped onto that proposal.
    expect(summary.lookups).toBe(1);
    const rows = getDb()
      .prepare(`SELECT payload FROM audit_events WHERE kind = 'proposal_order_not_found' AND user_id = ?`)
      .all(USER) as Array<{ payload: string }>;
    const payloads = rows.map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    expect(payloads.map((payload) => payload.proposalId)).toContain(newId);
    // The legacy rows stayed put (still placed, never examined past the window).
    const placedCount = (
      getDb()
        .prepare(`SELECT COUNT(*) AS n FROM trade_proposals WHERE user_id = ? AND account_number = ? AND status = 'placed'`)
        .get(USER, ACCOUNT) as { n: number }
    ).n;
    expect(placedCount).toBe(201);
  });

  // Kody review 4809901972: a newest-only window would starve the OTHER end — the oldest stuck
  // rows (the legacy NULL-placed_at ones) fall outside every sweep once 200 newer rows exist, and
  // a fill that arrives late for one of them is never booked. The sweep covers both ends.
  it("200 newer placed rows do not starve an oldest legacy row out of the sweep", async () => {
    const oldBase = Date.parse("2025-01-01T00:00:00.000Z");
    // The oldest row carries an order id, so its examination is observable through the lookup.
    const legacyId = seedPlacedProposal({ orderId: "ord-legacy-target", createdAtIso: new Date(oldBase).toISOString() });
    for (let i = 0; i < 200; i++) {
      seedPlacedProposal({
        createdAtIso: new Date(oldBase + (i + 1) * 60_000).toISOString(),
        placedAtIso: new Date(Date.now() - 30_000 + i * 1000).toISOString()
      });
    }

    const summary: Record<string, number> = {};
    await convergePlacedProposals({
      gateway: { getEquityOrder: async () => undefined } as unknown as BrokerGateway,
      accountNumber: ACCOUNT,
      userId: USER,
      budget: { remaining: 10 },
      ignoreThrottle: true,
      summary
    });

    expect(summary.lookups).toBe(1);
    const rows = getDb()
      .prepare(`SELECT payload FROM audit_events WHERE kind = 'proposal_order_not_found' AND user_id = ?`)
      .all(USER) as Array<{ payload: string }>;
    const payloads = rows.map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    expect(payloads.map((payload) => payload.proposalId)).toContain(legacyId);
  });
});
