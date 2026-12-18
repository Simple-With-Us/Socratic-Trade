// ST-4741 backend-reliability batch (report 2026-12-16 section 2, items 2.2-2.8):
//
//   117  notification_events.fingerprint  — repeat-dedup seek at insert (report 2.4)
//   118  trade_proposals.side             — daily/notional caps aggregate in SQL (report 2.3)
//   119  trade_proposals.red_team_*       — dashboard critic stats aggregate in SQL (report 2.7)
//   120  audit_events.run_id              — stale-run sweep liveness as an index seek (report 2.8)
//
// Plus the fire-and-forget notification helper the mutation-lease callbacks now use (report 2.2),
// the sector-cap sector prefetch (report 2.9), and the scheduler lane wiring (report 2.6).
// Every column is ADDITIVE: NULL keeps the pre-column reader (JSON fallback) authoritative, and
// each test below pins one of those fallbacks so a future rewrite cannot drop it silently.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import type { EquityPosition, MarketScan, NotificationEventType, NotifyChannelResult, TradingPolicy } from "../src/lib/types";

beforeEach(() => {
  vi.resetModules();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-st4741-${randomUUID()}.db`)}`;
});

function policyFor(type: NotificationEventType): TradingPolicy {
  return {
    ...DEFAULT_POLICY,
    notificationSettings: {
      ...DEFAULT_POLICY.notificationSettings,
      enabledEvents: [type],
      webhookUrl: ""
    }
  };
}

function okNotifier() {
  return vi.fn(async (): Promise<NotifyChannelResult[]> => [{ channel: "email", ok: true }]);
}

describe("migrations 117-120 (additive columns + indexes)", () => {
  it("adds the four column sets and their indexes without touching existing ones", async () => {
    const { getDb, listMigrationVersions } = await import("../src/lib/db");
    getDb();
    const versions = listMigrationVersions().map((entry) => entry.version);
    for (const version of [117, 118, 119, 120]) {
      expect(versions).toContain(version);
    }
    const columns = (table: string): string[] =>
      (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
    expect(columns("notification_events")).toContain("fingerprint");
    expect(columns("trade_proposals")).toEqual(
      expect.arrayContaining(["side", "red_team_available", "red_team_failure_kind", "red_team_model"])
    );
    expect(columns("audit_events")).toContain("run_id");
    const indexes = (getDb().prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map((row) => row.name);
    expect(indexes).toContain("idx_notification_events_user_fingerprint");
    expect(indexes).toContain("idx_audit_events_run_created");
  });

  it("the migration backfill statements lift side/red-team out of existing JSON blobs (self-guarding WHERE)", async () => {
    const { getDb } = await import("../src/lib/db");
    // A row written by a PRE-118 build: the data lives only in the blob. (Migrations already ran
    // at boot; this insert reproduces the pre-column row, then we re-run the backfill UPDATEs
    // verbatim from migrations 118/119 — they are self-guarding and safe to re-run at any time.)
    getDb()
      .prepare(
        `INSERT INTO trade_proposals (id, user_id, run_id, account_number, created_at, proposal, decision, status)
         VALUES ('legacy-1', 'u1', 'r1', 'ACC', ?, ?, '{}', 'placed')`
      )
      .run(
        new Date().toISOString(),
        JSON.stringify({ side: "buy", redTeamVerdict: { available: false, failureKind: "timeout", model: "m-1" } })
      );
    getDb()
      .prepare(
        "UPDATE trade_proposals SET side = json_extract(proposal, '$.side') WHERE side IS NULL AND json_extract(proposal, '$.side') IS NOT NULL"
      )
      .run();
    getDb()
      .prepare(
        `UPDATE trade_proposals SET
           red_team_available = CASE WHEN json_extract(proposal, '$.redTeamVerdict.available') IN (0, 1)
             THEN json_extract(proposal, '$.redTeamVerdict.available') ELSE NULL END,
           red_team_failure_kind = CASE WHEN json_extract(proposal, '$.redTeamVerdict.available') IN (0, 1)
             THEN json_extract(proposal, '$.redTeamVerdict.failureKind') ELSE NULL END,
           red_team_model = CASE WHEN json_extract(proposal, '$.redTeamVerdict.available') IN (0, 1)
             THEN json_extract(proposal, '$.redTeamVerdict.model') ELSE NULL END
         WHERE json_extract(proposal, '$.redTeamVerdict.available') IN (0, 1)
           AND (red_team_available IS NULL AND red_team_failure_kind IS NULL AND red_team_model IS NULL)`
      )
      .run();
    const row = getDb().prepare("SELECT side, red_team_available, red_team_failure_kind, red_team_model FROM trade_proposals WHERE id = 'legacy-1'").get() as {
      side: string;
      red_team_available: number;
      red_team_failure_kind: string;
      red_team_model: string;
    };
    expect(row.side).toBe("buy");
    expect(row.red_team_available).toBe(0);
    expect(row.red_team_failure_kind).toBe("timeout");
    expect(row.red_team_model).toBe("m-1");
  });
});

describe("repeat-dedup fingerprint column (migration 117)", () => {
  const blockInput = (reason: string, symbol = "AAPL") => ({
    type: "block" as const,
    title: `Sell ${symbol} blocked`,
    payload: { proposal: { symbol, side: "sell" }, decision: { reasons: [reason] } }
  });

  it("stamps the fingerprint at insert so an identical repeat dedupes WITHOUT re-deriving from payloads", async () => {
    const userId = `u-${randomUUID()}`;
    const { sendNotification } = await import("../src/lib/notifications");
    const { getDb, listNotificationEvents } = await import("../src/lib/db");

    const first = await sendNotification(blockInput("Only 0 of 6 shares available to sell"), { policy: policyFor("block"), userId, notifyImpl: okNotifier() as never });
    expect(first.status).toBe("sent");
    const stamped = getDb().prepare("SELECT fingerprint FROM notification_events WHERE id = ?").get(first.id) as { fingerprint: string | null };
    expect(stamped.fingerprint).toBeTruthy();

    const notifier = okNotifier();
    const second = await sendNotification(blockInput("Only 0 of 6 shares available to sell"), { policy: policyFor("block"), userId, notifyImpl: notifier as never });
    expect(second.status).toBe("skipped");
    expect(second.error).toMatch(/repeat-dedup/i);
    expect(notifier).not.toHaveBeenCalled(); // suppressed before any channel delivery
    expect(listNotificationEvents(userId)).toHaveLength(1); // dedupe writes no second feed row
  });

  it("a non-dedup-eligible type keeps fingerprint NULL and never matches the seek", async () => {
    const userId = `u-${randomUUID()}`;
    const { sendNotification } = await import("../src/lib/notifications");
    const { getDb } = await import("../src/lib/db");
    const first = await sendNotification({ type: "fill", title: "Bought AAPL", payload: {} }, { policy: policyFor("fill"), userId, notifyImpl: okNotifier() as never });
    expect(first.status).toBe("sent");
    const row = getDb().prepare("SELECT fingerprint FROM notification_events WHERE id = ?").get(first.id) as { fingerprint: string | null };
    expect(row.fingerprint).toBeNull();
  });

  it("a legacy row with fingerprint NULL still dedupes through the bounded fallback scan", async () => {
    const userId = `u-${randomUUID()}`;
    const { insertNotificationEvent } = await import("../src/lib/db");
    const { sendNotification, repeatNotificationFingerprint } = await import("../src/lib/notifications");
    const seeded = insertNotificationEvent({
      userId,
      type: "block",
      title: "Sell AAPL blocked",
      status: "sent",
      payload: { proposal: { symbol: "AAPL", side: "sell" }, decision: { reasons: ["Only 0 of 6 shares available to sell"] } }
      // no fingerprint — exactly a pre-migration-117 row
    });
    expect(seeded).toBeTruthy();
    expect(repeatNotificationFingerprint({ type: "block", payload: blockInput("Only 0 of 6 shares available to sell").payload, title: "Sell AAPL blocked" })).toBeTruthy();
    const second = await sendNotification(blockInput("Only 0 of 6 shares available to sell"), { policy: policyFor("block"), userId, notifyImpl: okNotifier() as never });
    expect(second.status).toBe("skipped");
    expect(second.error).toMatch(/repeat-dedup/i);
  });
});

describe("cap-window SQL aggregates (migration 118)", () => {
  const ACCOUNT = "ACC-1";
  const MINUTES_AGO = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  async function insertCapRow(
    id: string,
    opts: {
      sideColumn: string | null;
      json: Record<string, unknown>;
      estimatedNotional?: number | null;
      status?: string;
      accountNumber?: string;
    }
  ): Promise<void> {
    const { getDb, scopeAccount } = await import("../src/lib/db");
    getDb()
      .prepare(
        `INSERT INTO trade_proposals (id, user_id, run_id, account_number, created_at, proposal, decision, status, estimated_notional, side, placed_at)
         VALUES (?, 'local', 'run-1', ?, ?, ?, '{}', ?, ?, ?, ?)`
      )
      .run(
        id,
        scopeAccount(opts.accountNumber ?? ACCOUNT),
        MINUTES_AGO(5),
        JSON.stringify(opts.json),
        opts.status ?? "placed",
        opts.estimatedNotional ?? null,
        opts.sideColumn,
        MINUTES_AGO(5)
      );
  }

  it("counts an opening row through the side column even when estimated_notional is NULL, using the JSON dollarAmount fallback (cap undercount guard)", async () => {
    await insertCapRow("cap-1", { sideColumn: "buy", json: { side: "buy", dollarAmount: 500 } });
    const { dailyExecutionStats, notionalInLastMinutes } = await import("../src/lib/db-execution");
    const stats = dailyExecutionStats(ACCOUNT, new Date(), "local");
    expect(stats.orderCount).toBe(1);
    expect(stats.openingOrderCount).toBe(1);
    expect(stats.notional).toBe(500); // COALESCE(estimated_notional, $.dollarAmount, qty*limit) — 0 would silently loosen the cap
    expect(notionalInLastMinutes(ACCOUNT, 60)).toEqual(stats);
  });

  it("a legacy row with side still NULL in the column falls back to the JSON derivation", async () => {
    await insertCapRow("cap-2", { sideColumn: null, json: { side: "buy", quantity: 2, limitPrice: 50 } });
    const { dailyExecutionStats } = await import("../src/lib/db-execution");
    const stats = dailyExecutionStats(ACCOUNT, new Date(), "local");
    expect(stats.orderCount).toBe(1);
    expect(stats.openingOrderCount).toBe(1);
    expect(stats.notional).toBe(100);
  });

  it("closing sides still count toward orderCount but stay exempt from the notional cap", async () => {
    await insertCapRow("cap-3", { sideColumn: "sell", json: { side: "sell" }, estimatedNotional: 999 });
    const { dailyExecutionStats } = await import("../src/lib/db-execution");
    const stats = dailyExecutionStats(ACCOUNT, new Date(), "local");
    expect(stats.orderCount).toBe(1);
    expect(stats.openingOrderCount).toBe(0);
    expect(stats.notional).toBe(0);
  });
});

describe("red-team verdict columns (migration 119)", () => {
  type RedTeamVerdict = NonNullable<import("../src/lib/types").TradeProposal["redTeamVerdict"]>;
  const verdict = (over: Partial<RedTeamVerdict>): RedTeamVerdict =>
    ({ rejected: false, available: true, reason: "fine", ...over }) as RedTeamVerdict;

  function proposalWith(verdict?: RedTeamVerdict): import("../src/lib/types").TradeProposal {
    return {
      symbol: "T",
      side: "buy",
      type: "market",
      timeInForce: "gfd",
      marketHours: "regular_hours",
      rationale: "test",
      tradeThesisTag: "test",
      entryMarketRegime: "test",
      ...(verdict ? { redTeamVerdict: verdict } : {})
    };
  }

  it("insertProposal stamps the columns and getRedTeamCriticFailureStats aggregates them in SQL", async () => {
    const { insertProposal, getRedTeamCriticFailureStats, getDb } = await import("../src/lib/db");
    const userId = `u-${randomUUID()}`;
    insertProposal({
      userId,
      id: "fail-1",
      runId: "r1",
      accountNumber: "A1",
      proposal: proposalWith(verdict({ available: false, failureKind: "timeout", model: "m-1" })),
      decision: { approved: true, reasons: [] },
      status: "proposed"
    });
    insertProposal({
      userId,
      id: "ok-1",
      runId: "r1",
      accountNumber: "A1",
      proposal: proposalWith(verdict({ available: true })),
      decision: { approved: true, reasons: [] },
      status: "proposed"
    });
    const stamped = getDb().prepare("SELECT red_team_available, red_team_failure_kind, red_team_model FROM trade_proposals WHERE id IN ('fail-1','ok-1') ORDER BY id").all() as Array<{
      red_team_available: number;
      red_team_failure_kind: string | null;
      red_team_model: string | null;
    }>;
    expect(stamped).toEqual([
      { red_team_available: 0, red_team_failure_kind: "timeout", red_team_model: "m-1" },
      { red_team_available: 1, red_team_failure_kind: null, red_team_model: null }
    ]);
    const stats = getRedTeamCriticFailureStats(userId);
    expect(stats.reviews).toBe(2);
    expect(stats.failures).toBe(1);
  });

  it("updatePendingProposalReprice re-stamps the columns from the NEW blob (red-team retry path)", async () => {
    const { insertProposal, updatePendingProposalReprice, getRedTeamCriticFailureStats } = await import("../src/lib/db");
    const userId = `u-${randomUUID()}`;
    insertProposal({
      userId,
      id: "p1",
      runId: "r1",
      accountNumber: "A1",
      proposal: proposalWith(),
      decision: { approved: true, reasons: [] },
      status: "proposed"
    });
    expect(getRedTeamCriticFailureStats(userId).reviews).toBe(0);

    // retryProposalRedTeam attaches a verdict post-insert through exactly this write path.
    expect(
      updatePendingProposalReprice(
        "p1",
        { proposal: proposalWith(verdict({ available: false, rejected: true, reason: "too thin", failureKind: "timeout", model: "m-1" })) },
        userId
      )
    ).toBe(true);
    const afterRetry = getRedTeamCriticFailureStats(userId);
    expect(afterRetry.reviews).toBe(1);
    expect(afterRetry.failures).toBe(1);

    // A new blob WITHOUT a verdict must not inherit the stale columns.
    expect(updatePendingProposalReprice("p1", { proposal: proposalWith() }, userId)).toBe(true);
    expect(getRedTeamCriticFailureStats(userId).reviews).toBe(0);
  });
});

describe("audit run_id stamping (migration 120)", () => {
  it("stamps run_id from the payload object and leaves non-run payloads NULL", async () => {
    const { audit, getDb } = await import("../src/lib/db");
    const runRow = audit("llm_step", { runId: "run-abc", step: "plan" }, "u1");
    const otherRow = audit("other", { noRun: true }, "u1");
    const stringRow = audit("legacy", "plain string", "u1");
    const rows = getDb()
      .prepare("SELECT id, run_id FROM audit_events WHERE id IN (?, ?, ?)")
      .all(runRow, otherRow, stringRow) as Array<{ id: string; run_id: string | null }>;
    const byId = new Map(rows.map((row) => [row.id, row.run_id]));
    expect(byId.get(runRow)).toBe("run-abc");
    expect(byId.get(otherRow)).toBeNull();
    expect(byId.get(stringRow)).toBeNull();
  });
});

describe("sendNotificationFireAndForget (report 2.2)", () => {
  it("returns before delivery settles and still records the event", async () => {
    const userId = `u-${randomUUID()}`;
    const { sendNotificationFireAndForget } = await import("../src/lib/notifications");
    const { getDb, listNotificationEvents } = await import("../src/lib/db");
    getDb(); // warm the synchronous schema boot so it cannot pollute the timing assertion
    const slowNotify = vi.fn(async (): Promise<NotifyChannelResult[]> => {
      await new Promise((resolve) => setTimeout(resolve, 75));
      return [{ channel: "email", ok: true }];
    });
    const started = Date.now();
    sendNotificationFireAndForget(
      { type: "fill", title: "Bought AAPL", payload: {} },
      { policy: policyFor("fill"), userId, notifyImpl: slowNotify as never },
      { proposalId: "p1", path: "approval" }
    );
    // The whole point: the caller (inside the account-mutation lease) is not held for delivery.
    expect(Date.now() - started).toBeLessThan(30);
    await vi.waitFor(() => expect(listNotificationEvents(userId)).toHaveLength(1), { timeout: 2000 });
    expect(slowNotify).toHaveBeenCalledOnce();
  });

  it("a rejected delivery is logged with the caller context instead of escaping as an unhandled rejection", async () => {
    const userId = `u-${randomUUID()}`;
    const logError = vi.fn();
    vi.doMock("../src/lib/sentry-metrics", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/lib/sentry-metrics")>();
      return { ...actual, logError };
    });
    const { sendNotificationFireAndForget } = await import("../src/lib/notifications");
    const rejection = new Error("lease lost mid-send");
    expect(() =>
      sendNotificationFireAndForget(
        { type: "run_failed", title: "x", payload: {} },
        { userId, assertActive: () => { throw rejection; } },
        { proposalId: "p2", path: "autonomous", runId: "r9" }
      )
    ).not.toThrow();
    await vi.waitFor(
      () => expect(logError).toHaveBeenCalledWith("notification.send", expect.objectContaining({ type: "run_failed", proposalId: "p2", path: "autonomous", runId: "r9" })),
      { timeout: 2000 }
    );
  });
});

describe("sector-cap sector prefetch (report 2.9)", () => {
  function sectorTestContext(positions: EquityPosition[], marketScan: MarketScan | undefined) {
    return {
      policy: { ...DEFAULT_POLICY, systemState: "active" as const, accountNumber: "A1", defaultSectorCapPct: 30 },
      portfolio: { totalMarketValue: 10_000 },
      positions,
      dailyNotionalUsed: 0,
      dailyOrderCount: 0,
      marketScan,
      washSaleLockedSymbols: new Set<string>()
    };
  }

  it("resolves every position's sector from ONE batched query and still blocks over-cap sector exposure", async () => {
    const { getDb } = await import("../src/lib/db");
    const db = getDb();
    db.prepare("INSERT INTO imported_securities_ref (ticker, sector, updated_at) VALUES ('MSFT', 'Energy', ?), ('XOM', 'Energy', ?), ('CVX', 'Energy', ?)").run(
      new Date().toISOString(),
      new Date().toISOString(),
      new Date().toISOString()
    );
    // Positions carry NO sector field and the market scan is empty: only the
    // imported_securities_ref fallback can classify — the exact per-position query storm the
    // prefetch replaces.
    const positions: EquityPosition[] = [
      { symbol: "MSFT", quantity: 5, averageCost: 500, marketValue: 2_500 },
      { symbol: "XOM", quantity: 10, averageCost: 260, marketValue: 2_600 }
    ];
    const marketScan = {
      source: "test",
      generatedAt: new Date().toISOString(),
      scannedSymbols: 0,
      returnedQuotes: 0,
      topCandidates: [],
      sectorBySymbol: {},
      quotesBySymbol: {},
      warnings: []
    } as unknown as MarketScan;
    const proposal = {
      symbol: "CVX",
      side: "buy" as const,
      type: "limit" as const,
      quantity: 10,
      limitPrice: 100,
      timeInForce: "gfd" as const,
      marketHours: "regular_hours" as const,
      rationale: "test",
      tradeThesisTag: "test",
      entryMarketRegime: "test"
    };
    const { evaluateTradeProposal } = await import("../src/lib/policy");
    const prepareSpy = vi.spyOn(db, "prepare");
    const decision = evaluateTradeProposal(proposal, {
      ...sectorTestContext(positions, marketScan),
      estimatedNotional: 1_000
    } as Parameters<typeof evaluateTradeProposal>[1]);
    // 2,500 + 2,600 booked + 1,000 projected = 6,100 / 10,000 = 61% > the 30% default cap.
    expect(decision.approved).toBe(false);
    expect(decision.reasons.some((reason) => /sector exposure/i.test(reason))).toBe(true);
    const sectorQueries = prepareSpy.mock.calls.filter(([sql]) => String(sql).includes("FROM imported_securities_ref"));
    expect(sectorQueries).toHaveLength(1); // the batched IN(...) prefetch — not one per position
    expect(String(sectorQueries[0]![0])).toContain("ticker IN");
  });

  it("prefetch misses degrade to the same unclassified result the per-symbol path produced", async () => {
    const positions: EquityPosition[] = [{ symbol: "ZZZZ", quantity: 1, averageCost: 10, marketValue: 100 }];
    const { evaluateTradeProposal } = await import("../src/lib/policy");
    const decision = evaluateTradeProposal(
      {
        symbol: "YYYY",
        side: "buy" as const,
        type: "limit" as const,
        quantity: 1,
        limitPrice: 100,
        timeInForce: "gfd" as const,
        marketHours: "regular_hours" as const,
        rationale: "test",
        tradeThesisTag: "test",
        entryMarketRegime: "test"
      },
      { ...sectorTestContext(positions, undefined), estimatedNotional: 5_000 } as Parameters<typeof evaluateTradeProposal>[1]
    );
    // No sector anywhere → no sector gate fires; the order is judged by the remaining rules only.
    expect(decision.reasons.some((reason) => /sector exposure/i.test(reason))).toBe(false);
  });
});

describe("pending-fill-reconcile lane escalation wiring (report 2.6)", () => {
  it("the scheduler lane escalates streak failures and records recovery like its sibling lanes", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../src/lib/scheduler.ts", import.meta.url), "utf8");
    const laneAt = source.indexOf('lane: "pending-fill-reconcile"');
    expect(laneAt).toBeGreaterThan(0);
    const laneBlock = source.slice(laneAt, laneAt + 900);
    expect(laneBlock).toContain('onOk: () => recordLaneRecovery("pending-fill reconcile", key)');
    expect(laneBlock).toContain('onError: (err) => recordLaneFailure("pending-fill reconcile", key, err)');
    expect(laneBlock).not.toContain("console.error(\"[scheduler] pending-fill reconcile error:");
  });
});
