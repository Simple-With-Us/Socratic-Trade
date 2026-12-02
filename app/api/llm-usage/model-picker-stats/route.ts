import { NextResponse } from "next/server";
import { listConnectedAccounts, listFillEvents } from "@/lib/db";
import { getLlmUsageByStrategyRun } from "@/lib/llm-usage";
import { CATALOG_DISPLAY_SLUGS } from "@/lib/llm-model-catalog";
import { aggregateModelStats, type ClosedLotLike } from "@/lib/model-stats";
import { calculatePnl, getRedTeamEfficacy, RED_TEAM_EFFICACY_DEFAULT_AUDIT_LIMIT } from "@/lib/performance";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";

export const dynamic = "force-dynamic";

// Strategy page Green / Red Team picker labels (ST-4693):  per (model, seat) average cost per run
// and results, nothing else.  A narrow sibling of /api/llm-usage/model-stats so a Strategy page
// visit does not pay the stats drawer's full rollup (usage summary, latency audits, benchmarks,
// served models):  only the per-run spend sweep, the closed-lot replay behind Green results and
// the Red Team veto rollup behind Red results.  Auth mirrors the sibling route.
export async function GET(request: Request) {
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;

  const closedLots: ClosedLotLike[] = [];
  for (const account of listConnectedAccounts(userId)) {
    if (!account.accountNumber) continue;
    const { closedLots: lots } = calculatePnl(listFillEvents(account.accountNumber, undefined, undefined, userId), {});
    for (const lot of lots) closedLots.push({ entryModel: lot.entryModel, reviewedByModel: lot.reviewedByModel, pnl: lot.pnl, returnPct: lot.returnPct });
  }
  const reviewerPerfByModel = getRedTeamEfficacy(userId, { auditLimit: RED_TEAM_EFFICACY_DEFAULT_AUDIT_LIMIT }).byModel;

  const stats = aggregateModelStats({
    usageRows: [],
    latencyEvents: [],
    benchmarkSummaries: [],
    closedLots,
    reviewerPerfByModel,
    runUsageRows: getLlmUsageByStrategyRun({ userId, includeReceiptDetails: true }),
    models: [...CATALOG_DISPLAY_SLUGS]
  });

  return NextResponse.json({
    stats: stats
      .filter((s) => s.role === "green" || s.role === "red")
      .map((s) => ({
        model: s.model,
        role: s.role,
        runs: s.runs,
        avgCostPerRunUsd: s.avgCostPerRunUsd,
        perf: s.perf ? { closedTrades: s.perf.closedTrades, winRate: s.perf.winRate, avgPnlPct: s.perf.avgPnlPct } : null,
        reviewerPerf: s.reviewerPerf ? { maturedVetoes: s.reviewerPerf.maturedVetoes, vetoValueAddRate: s.reviewerPerf.vetoValueAddRate } : null
      }))
  });
}
