import { NextResponse } from "next/server";
import { aggregateLlmStats, aggregateLlmStatsWindows, parseLlmStatsRoleParam, parseLlmStatsSinceIsoParam } from "@/lib/llm-stats";
import { requireAdmin } from "@/lib/auth/admin";

export const dynamic = "force-dynamic";

/** Admin LLM stats — per-model-class aggregates over three time windows (all-time, last 90 days,
 *  last 30 days) plus an optional custom window the caller specifies via `sinceIso`.
 *
 *  Owner rule 2026-09-23: keep every LLM call forever, so the all-time window is unbounded.
 *  The page renders the windows side by side so the long-window numbers are stable for
 *  trade-outcome correlation while the short windows catch a recent pricing-tier drop or a
 *  model swap.
 *
 *  Rows are grouped by the class registry (src/lib/model-classes.ts, ST-4692): every version a
 *  class has run as (`claude-opus-4-8`, `claude-opus-5`, `anthropic/claude-opus-latest`, ...)
 *  lands in one row, and classes never mix.  Each row lists the model ids behind it (by each
 *  model's own id) with their call counts.
 *
 *  Query params:
 *    userId    optional; scope aggregates to a single tenant (admin only).
 *    role      optional; `all` (default), `green` or `red` limits the windows to that strategy
 *              seat's contexts.  Any other value is a 400 (it used to read silently as `all`).
 *    sinceIso  optional; returns a `custom` row set bounded below by this instant.  An
 *              unparseable value is a 400.
 */
export async function GET(request: Request) {
  const denied = requireAdmin(request);
  if (denied) return denied;

  const url = new URL(request.url);
  const userId = url.searchParams.get("userId") || undefined;
  const role = parseLlmStatsRoleParam(url.searchParams.get("role"));
  if (role === null) {
    return NextResponse.json({ error: "role must be all, green or red." }, { status: 400 });
  }
  const custom = parseLlmStatsSinceIsoParam(url.searchParams.get("sinceIso"));
  if (custom === null) {
    return NextResponse.json({ error: "sinceIso must be an ISO-8601 date or time." }, { status: 400 });
  }
  const sinceIso = custom.sinceIso;

  const { allTime, last90d, last30d } = aggregateLlmStatsWindows({ userId, role });
  const customRows = sinceIso ? aggregateLlmStats({ userId, role, sinceIso }) : undefined;

  return NextResponse.json({
    generatedAt: new Date().toISOString(),
    userId: userId ?? null,
    role,
    allTime,
    last90d,
    last30d,
    ...(customRows ? { custom: { sinceIso, rows: customRows } } : {})
  });
}
