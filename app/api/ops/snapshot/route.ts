import { authorizeOpsReadRequest } from "@/lib/ops-auth";
import { OPS_WINDOW_MAX_DAYS } from "@/lib/ops-runs";
import {
  attachOpsOrderSummaries,
  getOrBuildOpsSnapshot,
  parseOpsSnapshotRunFilters,
  type OpsSnapshotRunFilters
} from "@/lib/ops-snapshot";
import { yieldEventLoop } from "@/lib/slow-sync-guard";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const HOUR_MS = 3_600_000;

/**
 * A `status` or `account` filter can match few rows, and the run read then walks the user's whole
 * run history newest first looking for them (`status` is not in idx_strategy_runs_user_started).
 * So either filter also gets a `since` floor OPS_WINDOW_MAX_DAYS back, the span /api/ops/runs caps
 * at, and the read becomes an index range seek on started_at.  An older `since` is raised to the
 * floor, as /api/ops/runs keeps the newest end; a newer one is kept.  The floor is rounded up to
 * the UTC hour because `since` is part of the snapshot cache key: an unrounded floor would make
 * every filtered call a cache miss.  Unfiltered and `since`-only calls are unchanged (a covering
 * seek that stops at the row cap).  `recentRunsFilters` echoes the floor that was applied.
 */
function boundedRunFilters(filters: OpsSnapshotRunFilters, nowMs: number): OpsSnapshotRunFilters {
  if (!filters.account && !(filters.statuses && filters.statuses.length > 0)) return filters;
  const floorMs = Math.ceil((nowMs - OPS_WINDOW_MAX_DAYS * 86_400_000) / HOUR_MS) * HOUR_MS;
  const sinceMs = filters.since ? Date.parse(filters.since) : Number.NaN;
  if (Number.isFinite(sinceMs) && sinceMs >= floorMs) return filters;
  return { ...filters, since: new Date(floorMs).toISOString() };
}

/**
 * Token-gated operational snapshot for remote diagnostics (Cursor cloud agent, curl, uptime
 * monitors). Does not require an OAuth session — middleware treats `/api/ops/*` as public and
 * this handler enforces the read token: `OPS_READ_TOKEN` when it is set, or `OPS_DIAGNOSTIC_TOKEN`
 * (`ADMIN_REINDEX_TOKEN` is not a fallback).
 *
 * Headers: `x-ops-token: <secret>` OR `Authorization: Bearer <secret>`
 *
 * Query: `runs`, `audit`, the `recentRuns` filters (ST-4692 R7) `account` (connected account id or
 * label), `status` (comma list of run statuses) and `since` (ISO 8601; a malformed filter answers
 * 400; with `account` or `status`, `since` is floored at 31 days back, see boundedRunFilters; the
 * top-level `recentRunsFilters` echoes the filters applied), opt-in `orders=1` (per-account broker order-list breakdown —
 * live vs listed vs done_for_day — for diagnosing inflated "pending open" counts), and opt-in
 * `ordersDetail=1` (per-working-order role classification — why each resting order exists, e.g.
 * a protective stop vs. a bracket leg vs. an app-tracked entry — implies `orders=1`; no account
 * numbers or raw broker/client order ids in the response; capped at 100 orders per account).
 */
export async function GET(request: Request) {
  // Read-only route: the read token (OPS_READ_TOKEN) or the diagnostic token (ST-4692).
  if (!authorizeOpsReadRequest(request)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized. Pass OPS_READ_TOKEN or OPS_DIAGNOSTIC_TOKEN as x-ops-token or Authorization: Bearer." },
      { status: 401 }
    );
  }

  const url = new URL(request.url);
  const runsPerUser = Math.min(50, Math.max(1, Number(url.searchParams.get("runs")) || 20));
  const auditPerUser = Math.min(100, Math.max(1, Number(url.searchParams.get("audit")) || 40));
  const includeOrdersDetail =
    url.searchParams.get("ordersDetail") === "1" || url.searchParams.get("ordersDetail") === "true";
  const includeOrders =
    includeOrdersDetail || url.searchParams.get("orders") === "1" || url.searchParams.get("orders") === "true";

  // The run filters are part of the snapshot's own cache key (opsSnapshotCacheKey), so a filtered
  // list is never served to an unfiltered caller or the reverse.
  const { filters: parsedRunFilters, error: filterError } = parseOpsSnapshotRunFilters(url.searchParams);
  if (filterError) {
    return NextResponse.json({ ok: false, error: filterError }, { status: 400 });
  }
  const runFilters = boundedRunFilters(parsedRunFilters, Date.now());

  let snapshot = await getOrBuildOpsSnapshot({ runsPerUser, auditPerUser, runFilters });
  // Yield before broker order reads so a slow getEquityOrders JSON parse cannot extend
  // the snapshot turn into one busy run.
  await yieldEventLoop();
  if (includeOrders) {
    snapshot = await attachOpsOrderSummaries(snapshot, { includeDetail: includeOrdersDetail });
  }

  return NextResponse.json({
    ok: true,
    ...snapshot
  });
}
