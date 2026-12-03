import { NextResponse } from "next/server";
import type { ModelStatsResponse } from "@/lib/model-class-stats";
import { normalizeBenchmarkSummaries } from "@/lib/model-stats";
import { buildModelStatsReport, MODEL_STATS_WINDOWS, parseModelStatsSinceDaysParam } from "@/lib/model-stats-report";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
// Static benchmark reference (2026-07-08 model benchmark run): bundled at build time so the
// endpoint has cost/latency numbers for every catalog model even with zero live traffic.
import benchmarkJson from "../../../../docs/benchmarks/2026-07-08-llm-model-benchmark.json";
// Supplemental keyed re-benchmark (2026-07-10): the 2026-07-08 sweep recorded 0 successes for
// every Mistral row (a since-fixed capability-map bug, see docs/rollouts/2026-07-10-mistral-
// rebench.md), so normalizeBenchmarkSummaries dropped them for lack of any numbers. This run's
// summaries carry the real Mistral cost/latency at the pool's DEFAULT reasoning effort — the
// high-reasoning-effort probe (docs/benchmarks/2026-07-10-mistral-rebench-high.json) is
// deliberately NOT merged here to avoid a second, ambiguous row for the same (model, role); its
// numbers instead inform the advice text under the Mistral reasoning-effort control
// (src/lib/model-reasoning-recommendations.ts).
import mistralRebenchJson from "../../../../docs/benchmarks/2026-07-10-mistral-rebench.json";
// GPT-5.6 sweep (2026-07-13): luna, sol and terra. Concatenated LAST so its rows win for a
// (model, role) pair that an older run also covered (aggregateModelStats keeps the last one).
import gpt56BenchmarkJson from "../../../../docs/benchmarks/2026-07-13-gpt-5-6-benchmark.json";

export const dynamic = "force-dynamic";

// Model stats for the Proposer / Reviewer / Strategist pickers (the Strategy page drawers).  Auth
// mirrors the sibling /api/llm-usage route: identity comes only from the middleware-verified user.
//
// Two layers, both for this user's data only (assembled in src/lib/model-stats-report.ts):
//   - `stats`: one row per (model, role) with strictly that model's OWN numbers (live cost,
//     latency, realized performance for Green, veto value-add for Red, the static benchmark
//     reference and labelled same-class predecessor estimates), plus `sourceSlugs`: the raw
//     requested and served ids behind the row.
//   - `classes` (ST-4692): one row per (model class, seat) that sums every model the class has
//     run as, with the member breakdown so the drawer can show what each figure is made of.
//
// `sinceDays` (0 = all time, 30, 90) windows EVERYTHING: usage, latency, the decision ledger by
// decision time, closed lots by exit date and reviewer veto value-add by when the veto was issued.
// Before ST-4692 only usage and latency followed the selector.
//
// Benchmark sources: docs/benchmarks/2026-07-08-llm-model-benchmark.json (full sweep, cold p50 +
// est. cost/call) topped up by the 2026-07-10 Mistral re-benchmark and the 2026-07-13 GPT-5.6
// sweep, clearly separated in the payload so the UI can label live vs benchmark.  No benchmark
// rows exist for the strategist role: it is live-only.
export async function GET(request: Request) {
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const url = new URL(request.url);
  // Absent means all time; otherwise only the sheet's own windows.  A malformed or unsupported
  // value is the caller's error (400), never a server fault or a silent All Time (ST-4692 review).
  const sinceDays = parseModelStatsSinceDaysParam(url.searchParams.get("sinceDays"));
  if (sinceDays === null) {
    return NextResponse.json(
      { error: `sinceDays must be one of ${MODEL_STATS_WINDOWS.join(", ")} (0 means all time).` },
      { status: 400 }
    );
  }

  const report = buildModelStatsReport({
    userId,
    sinceDays,
    // Concatenation is safe: normalizeBenchmarkSummaries drops the 2026-07-08 Mistral rows for
    // lack of numbers (all-error), so the 2026-07-10 rows are the only ones that survive for
    // those (model, role) pairs — no overwrite ambiguity.
    benchmarkSummaries: normalizeBenchmarkSummaries([
      ...benchmarkJson.summaries,
      ...mistralRebenchJson.summaries,
      ...gpt56BenchmarkJson.summaries
    ])
  });

  // "Most recently updated" — the latest of the merged runs' timestamps, so the drawer's
  // disclaimer date is honest even though it only ever shows one date for a multi-source blend.
  const mostRecentRunAt = [benchmarkJson.runAt, mistralRebenchJson.runAt, gpt56BenchmarkJson.runAt].reduce((latest, runAt) =>
    new Date(runAt).getTime() > new Date(latest).getTime() ? runAt : latest
  );

  const body: ModelStatsResponse = {
    ...report,
    benchmark: {
      runAt: mostRecentRunAt,
      source: "2026-07-08-llm-model-benchmark+2026-07-10-mistral-rebench+2026-07-13-gpt-5-6-benchmark"
    }
  };
  return NextResponse.json(body);
}
