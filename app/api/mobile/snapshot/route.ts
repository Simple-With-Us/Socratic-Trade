import { getDashboardSnapshot } from "@/lib/dashboard";
import { coalesceUserDashboardSnapshot } from "@/lib/dashboard-coalesce";
import { buildMobileBrief, listMobileCommands, mobileControlCatalog, mobileReadiness } from "@/lib/mobile-api";
import { withMobileEquityCurveCompat } from "@/lib/mobile-equity-curve-compat";
import { compactMobileMarketScan } from "@/lib/mobile-scan";
import { boundMobileFills, withMobileFillsBound } from "@/lib/mobile-fills";
import { buildNotificationHistory } from "@/lib/notification-history";
import { resolveRequestUserOrResponse } from "@/lib/request-user";
import { listAlerts } from "@/lib/alerts";
import { listWatchlist } from "@/lib/watchlist";
import { isWorkingOrderState } from "@/lib/broker-held-orders";
import { plainEnglishRunFailure } from "@/lib/strategy-run-failure";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function activeAccountMode(
  accounts: Array<{ isActive?: boolean; environment?: string }> | undefined
): "broker/paper" | "broker/live" | undefined {
  const account = accounts?.find((a) => a.isActive);
  if (!account) return undefined;
  return account.environment === "paper" ? "broker/paper" : "broker/live";
}

export async function GET(request: Request) {
  const user = resolveRequestUserOrResponse(request);
  if (user instanceof Response) return user;
  const snapshot = await coalesceUserDashboardSnapshot(user.userId, () => getDashboardSnapshot(user.userId, user.email));
  const readiness = mobileReadiness(user.userId);
  const alerts = listAlerts(user.userId, "all");
  const recentCommands = listMobileCommands({ userId: user.userId, limit: 30 });
  const mobileBrief = buildMobileBrief({
    readiness,
    portfolio: snapshot.portfolio,
    pendingProposals: snapshot.pendingProposals,
    positions: snapshot.positions,
    alerts,
    recentCommands,
    marketSession: snapshot.marketSession,
    // Same rule as the console's deriveReality():  the active account's environment.
    currentMode: activeAccountMode(snapshot.connectedAccounts),
    partialData: snapshot.partialData === true
  });

  // ST-4640: MOBILE-scoped fill bound.  The console's ledger stays unbounded (FIFO lot
  // replay needs every fill); the phone ships a bounded window plus an explicit flag.
  //   fills          — the newest fills (chronological)
  //   fillsTruncated — true when the ledger holds more fills than were returned
  // The parallel iOS lane implements the client side and must work whether or not these
  // fields exist (the mobile lane may merge later).
  const mobileFills = boundMobileFills(snapshot.performance?.fills);

  return NextResponse.json({
    // Server-side partial flag.  iOS ORs this with per-item decode drops so a timed-out
    // broker read pauses Owner Approve instead of looking like a complete book.
    partialData: snapshot.partialData === true,
    partialReason: snapshot.partialReason ?? null,
    currentUser: snapshot.currentUser,
    mobileBrief,
    catalog: mobileControlCatalog(),
    readiness,
    policy: {
      systemState: snapshot.policy.systemState,
      strategyAuthority: snapshot.policy.strategyAuthority,
      accountNumber: snapshot.policy.accountNumber ?? null,
      connectedAccountId: snapshot.policy.connectedAccountId ?? null,
      includedIndices: snapshot.policy.includedIndices,
      additionalSymbols: snapshot.policy.additionalSymbols,
      blocklist: snapshot.policy.blocklist ?? [],
      holdingHorizon: snapshot.policy.holdingHorizon,
      runCadenceMinutes: snapshot.policy.runCadenceMinutes,
      // Lets iOS share the console's market-aware run-state vocabulary
      // (deriveStateInfo): without it "active" outside market hours renders
      // "Running" on the phone while the console says "Paused · market closed".
      runDuringExtendedHours: snapshot.policy.runDuringExtendedHours,
      // The pre/post ORDER permission, shown on the phone as its own Guardrails row,
      // separate from scan hours (which the retired flag above no longer controls).
      permitExtendedHours: snapshot.policy.permitExtendedHours,
      maxOrderNotional: snapshot.policy.maxOrderNotional,
      maxOrderPctOfNav: snapshot.policy.maxOrderPctOfNav,
      maxDailyNotional: snapshot.policy.maxDailyNotional,
      maxDailyPctOfNav: snapshot.policy.maxDailyPctOfNav,
      maxDailyOrders: snapshot.policy.maxDailyOrders,
      requireTypedConfirmation: snapshot.policy.requireTypedConfirmation !== false
    },
    marketSession: snapshot.marketSession,
    scheduler: snapshot.scheduler,
    portfolio: snapshot.portfolio,
    positions: snapshot.positions,
    orders: snapshot.orders.filter(o => isWorkingOrderState(o.state)),
    pendingProposals: snapshot.pendingProposals,
    dailyStats: snapshot.dailyStats,
    performance: withMobileEquityCurveCompat(withMobileFillsBound(snapshot.performance)),
    // ST-4640 mobile fill contract — see the comment above `mobileFills`.
    fills: mobileFills.fills,
    fillsTruncated: mobileFills.fillsTruncated,
    connectedAccounts: snapshot.connectedAccounts,
    watchlist: listWatchlist(user.userId),
    alerts,
    notifications: buildNotificationHistory({
      notifications: snapshot.notifications,
      symbolMetaBySymbol: snapshot.symbolMetaBySymbol,
      connectedAccounts: snapshot.connectedAccounts
    }),
    strategyRuns: (snapshot.strategyRuns ?? []).map((run) => ({
      id: run.id,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt ?? null,
      status: run.status,
      summary: run.summary ?? null,
      connectedAccountId: run.connectedAccountId ?? null,
      placedCount: run.placedCount,
      paperCount: run.paperCount,
      blockedCount: run.blockedCount,
      proposedCount: run.proposedCount,
      totalCount: run.totalCount,
      failure:
        run.status === "failed" ? plainEnglishRunFailure({ status: run.status, summary: run.summary }) : null
    })),
    unifiedFeed: (snapshot.unifiedFeed ?? []).slice(0, 40).map((group) => ({
      id: group.id,
      title: group.title,
      detail: group.detail,
      status: group.status,
      updatedAt: group.updatedAt,
      accountLabel: group.accountLabel ?? null,
      failure:
        group.status === "failed"
          ? plainEnglishRunFailure({ status: group.status, summary: group.detail })
          : null
    })),
    recentCommands,
    // Same last-good universe `/console/scan` paints when live Refresh 503s.
    latestScan: compactMobileMarketScan(snapshot.latestScan),
    weeklyMarketDigest: snapshot.weeklyMarketDigest
  });
}
