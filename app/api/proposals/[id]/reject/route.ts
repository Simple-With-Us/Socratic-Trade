import { rejectProposal } from "@/lib/strategy";
import { z } from "zod";
import { getPolicy, getProposal } from "@/lib/db";
import { invalidateDashboardSnapshotCache } from "@/lib/dashboard-snapshot-cache";
import { STOPPED_PROPOSAL_ACTION_MESSAGE, isProposalActionStopped } from "@/lib/proposal-actions";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

const IdParamsSchema = z.strictObject({ id: z.string().min(1) });

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsedParams = IdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid route id." }, { status: 400 });
  }
  const { id } = parsedParams.data;
  // Identity resolves outside any try: a fault here is a server fault answered as a 500,
  // not a bad request carrying internal text. (ST-4727 BA-02)
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  if (!getProposal(id, userId)) {
    return NextResponse.json({ error: "not_found", message: "Proposal not found." }, { status: 404 });
  }
  if (isProposalActionStopped(getPolicy(userId))) {
    return NextResponse.json(
      { error: "system_stopped", message: STOPPED_PROPOSAL_ACTION_MESSAGE },
      { status: 409 }
    );
  }
  rejectProposal(id, userId);
  // C1: pending list changed — next dashboard poll must recompute.
  invalidateDashboardSnapshotCache(userId);
  return NextResponse.json({ status: "rejected" });
}
