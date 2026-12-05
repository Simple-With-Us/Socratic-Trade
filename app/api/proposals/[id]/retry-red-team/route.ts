import { getPolicy } from "@/lib/db";
import { invalidateDashboardSnapshotCache } from "@/lib/dashboard-snapshot-cache";
import { STOPPED_PROPOSAL_ACTION_MESSAGE, isProposalActionStopped } from "@/lib/proposal-actions";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { enforceRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { retryProposalRedTeam, RetryRedTeamError } from "@/lib/retry-red-team";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // Identity resolves outside any try: a fault here is a server fault answered as a 500,
  // not a bad request carrying internal text. (ST-4727 BA-02)
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  try {
    const limited = enforceRateLimit(userId, "proposals/retry-red-team", RATE_LIMITS.orders);
    if (limited) return limited;
    if (isProposalActionStopped(getPolicy(userId))) {
      return NextResponse.json(
        { error: "system_stopped", message: STOPPED_PROPOSAL_ACTION_MESSAGE },
        { status: 409 }
      );
    }
    const { id } = await params;
    const result = await retryProposalRedTeam(id, userId);
    invalidateDashboardSnapshotCache(userId);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof RetryRedTeamError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    // Any other error is a server fault: it surfaces as a 500 without echoing internal text.
    throw error;
  }
}
