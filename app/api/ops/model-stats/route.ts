import { NextResponse } from "next/server";
import { listUsers } from "@/lib/db";
import type { ModelStatsResponse } from "@/lib/model-class-stats";
import { normalizeBenchmarkSummaries } from "@/lib/model-stats";
import { buildModelStatsReport, MODEL_STATS_WINDOWS, parseModelStatsSinceDaysParam } from "@/lib/model-stats-report";
import { authorizeOpsReadRequest } from "@/lib/ops-auth";
import { getOrBuildOpsCached, OPS_READ_CACHE_TTL_MS } from "@/lib/ops-runs";
// The same benchmark sources, merged in the same order, as GET /api/llm-usage/model-stats, so
// this mirror returns exactly what the Strategy page's drawers read (see that route for why each
// file is there and why the order matters).
import benchmarkJson from "../../../../docs/benchmarks/2026-07-08-llm-model-benchmark.json";
import mistralRebenchJson from "../../../../docs/benchmarks/2026-07-10-mistral-rebench.json";
import gpt56BenchmarkJson from "../../../../docs/benchmarks/2026-07-13-gpt-5-6-benchmark.json";

export const dynamic = "force-dynamic";

/**
 * Token mirror of GET /api/llm-usage/model-stats for agents (ST-4692): the read token
 * (`OPS_READ_TOKEN`) or the diagnostic token (`OPS_DIAGNOSTIC_TOKEN`), passed as `x-ops-token` or
 * `Authorization: Bearer`, instead of a browser session.  GET only.
 *
 * Query: `userId` (when absent and exactly one user exists, that user; otherwise 400 with the list
 * of user ids), `sinceDays` (0 = all time, 30 or 90; anything else is 400).  The body is exactly the
 * session route's body for that user, built by the same `buildModelStatsReport` (which, as on the
 * console, brings that user's derived decision ledger up to date at most once a minute).
 * Cached in process for 30 s per (userId, sinceDays).
 */
export async function GET(request: Request) {
  if (!authorizeOpsReadRequest(request)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized. Pass OPS_READ_TOKEN or OPS_DIAGNOSTIC_TOKEN as x-ops-token or Authorization: Bearer." },
      { status: 401 }
    );
  }

  const url = new URL(request.url);
  const sinceDays = parseModelStatsSinceDaysParam(url.searchParams.get("sinceDays"));
  if (sinceDays === null) {
    return NextResponse.json(
      { error: `sinceDays must be one of ${MODEL_STATS_WINDOWS.join(", ")} (0 means all time).` },
      { status: 400 }
    );
  }

  const userIds = listUsers();
  const requested = url.searchParams.get("userId")?.trim() || undefined;
  if (!requested && userIds.length !== 1) {
    return NextResponse.json({ error: "Pass userId=<id>; more than one user exists.", userIds }, { status: 400 });
  }
  const userId = requested ?? userIds[0]!;
  if (!userIds.includes(userId)) {
    return NextResponse.json({ error: "No user has that userId.", userIds }, { status: 404 });
  }

  const { value } = await getOrBuildOpsCached<ModelStatsResponse>(`model-stats\0${userId}\0${sinceDays}`, OPS_READ_CACHE_TTL_MS, () => {
    const report = buildModelStatsReport({
      userId,
      sinceDays,
      benchmarkSummaries: normalizeBenchmarkSummaries([
        ...benchmarkJson.summaries,
        ...mistralRebenchJson.summaries,
        ...gpt56BenchmarkJson.summaries
      ])
    });
    const mostRecentRunAt = [benchmarkJson.runAt, mistralRebenchJson.runAt, gpt56BenchmarkJson.runAt].reduce((latest, runAt) =>
      new Date(runAt).getTime() > new Date(latest).getTime() ? runAt : latest
    );
    return {
      ...report,
      benchmark: {
        runAt: mostRecentRunAt,
        source: "2026-07-08-llm-model-benchmark+2026-07-10-mistral-rebench+2026-07-13-gpt-5-6-benchmark"
      }
    };
  });
  return NextResponse.json(value);
}
