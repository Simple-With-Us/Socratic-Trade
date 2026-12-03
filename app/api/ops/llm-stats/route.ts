import { NextResponse } from "next/server";
import { aggregateLlmStats, aggregateLlmStatsWindows, parseLlmStatsRoleParam, parseLlmStatsSinceIsoParam } from "@/lib/llm-stats";
import { authorizeOpsReadRequest } from "@/lib/ops-auth";
import { getOrBuildOpsCached, OPS_READ_CACHE_TTL_MS } from "@/lib/ops-runs";

export const dynamic = "force-dynamic";

/**
 * Token mirror of GET /api/admin/llm-stats for agents (ST-4692): the read token
 * (`OPS_READ_TOKEN`) or the diagnostic token (`OPS_DIAGNOSTIC_TOKEN`), passed as `x-ops-token` or
 * `Authorization: Bearer`, instead of the admin gate.  GET only.  Same aggregator, same parameters
 * (`role` = all | green | red, optional `userId`, optional `sinceIso`), same body.
 * Cached in process for 30 s per parameter set.
 */
export async function GET(request: Request) {
  if (!authorizeOpsReadRequest(request)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized. Pass OPS_READ_TOKEN or OPS_DIAGNOSTIC_TOKEN as x-ops-token or Authorization: Bearer." },
      { status: 401 }
    );
  }

  const url = new URL(request.url);
  const userId = url.searchParams.get("userId")?.trim() || undefined;
  const role = parseLlmStatsRoleParam(url.searchParams.get("role"));
  if (role === null) {
    return NextResponse.json({ error: "role must be all, green or red." }, { status: 400 });
  }
  const custom = parseLlmStatsSinceIsoParam(url.searchParams.get("sinceIso"));
  if (custom === null) {
    return NextResponse.json({ error: "sinceIso must be an ISO-8601 date or time." }, { status: 400 });
  }
  const sinceIso = custom.sinceIso;

  const { value } = await getOrBuildOpsCached(`llm-stats\0${userId ?? ""}\0${role}\0${sinceIso ?? ""}`, OPS_READ_CACHE_TTL_MS, () => {
    const { allTime, last90d, last30d } = aggregateLlmStatsWindows({ userId, role });
    const customRows = sinceIso ? aggregateLlmStats({ userId, role, sinceIso }) : undefined;
    return {
      generatedAt: new Date().toISOString(),
      userId: userId ?? null,
      role,
      allTime,
      last90d,
      last30d,
      ...(customRows ? { custom: { sinceIso, rows: customRows } } : {})
    };
  });
  return NextResponse.json(value);
}
