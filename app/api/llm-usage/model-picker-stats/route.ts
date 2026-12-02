import { NextResponse } from "next/server";
import { getLlmUsageByStrategyRun } from "@/lib/llm-usage";
import { CATALOG_DISPLAY_SLUGS } from "@/lib/llm-model-catalog";
import { aggregateModelStats, reviewerPerfByModelSince } from "@/lib/model-stats";
import { readPickerModelStatsInputs } from "@/lib/model-stats-report";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";

export const dynamic = "force-dynamic";

// Strategy page Green / Red Team picker labels (ST-4693):  per (model, seat) average cost per run
// and results, nothing else.  A narrow sibling of /api/llm-usage/model-stats so a Strategy page
// visit does not pay the stats drawer's full rollup (usage summary, latency audits, benchmarks,
// served models, decision ledger sync):  only the per-run spend sweep, the closed-lot replay behind
// Green results and the Red Team veto records behind Red results.  Auth mirrors the sibling route.
//
// Identity (ST-4692 lead decision D7):  every figure is keyed by the model's OWN id, exactly like
// the stats drawer's per-model rows, so a picker option (a catalog display slug, which is its own
// id) never shows a predecessor's or an alias's runs, trades or vetoes as its own.  Closed lots
// are credited to the model ids their opening proposal recorded and vetoes are regrouped by the
// reviewer's own id, through the same readers the drawer uses (src/lib/model-stats-report.ts), so
// the picker and the drawer's All Time row never disagree.
//
// Cost (ST-4692 main-merge verifier, V2):  the closed lots and the veto records are read at most
// once per user per MODEL_STATS_REPORT_CACHE_MS (readPickerModelStatsInputs reuses the drawer's
// fresh cache or keeps its own short memo), so repeated Strategy page loads do not replay every
// account's fills each time.  The per-run spend sweep stays per request, as on main.
export async function GET(request: Request) {
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;

  const { closedLots, vetoRecords } = readPickerModelStatsInputs(userId);
  const stats = aggregateModelStats({
    usageRows: [],
    latencyEvents: [],
    benchmarkSummaries: [],
    closedLots,
    // All Time:  no window, so the veto dates are not needed.
    reviewerPerfByModel: reviewerPerfByModelSince(vetoRecords, new Map(), undefined),
    // ST-4701: the receipt details carry each bucket's priced-call count, so a run with a call
    // whose cost is not on record shows no average instead of summing that call as $0 (D9).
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
