import { getProposal, getSocraticDecisionCase, getStrategyRunById } from "@/lib/db";
import type { SocraticDecisionTrace } from "@/lib/types";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const decision = getSocraticDecisionCase(id, userId);
  if (!decision) return NextResponse.json({ error: "decision not found" }, { status: 404 });
  // Join the linked proposal's persisted scorecard for the trace's read-only render — the case
  // itself stores no duplicate copy. Absent for legacy/portfolio cases; never fabricated.
  const linkedProposal = getProposal(decision.proposalId ?? decision.id, userId)?.proposal;
  const scorecard = linkedProposal?.scorecard;
  // ST-4692 (D1, D2): the Red seat receipt the run stamped on the proposal, so the trace labels a
  // hold for want of an independent reviewer as such.  Read-only, like the scorecard.
  const redSeatUnavailable = linkedProposal?.modelSelection?.red?.unavailable;
  // ST-4692 repair (web-9): both teams' receipts, so the decision page shows the proposal's Model
  // Notes for any account's decision (the console snapshot holds only the operating account's
  // recent proposals).  Read-only, like the scorecard.
  const modelSelection = linkedProposal?.modelSelection;
  const payload: SocraticDecisionTrace = {
    decision,
    ...(decision.runId ? { run: getStrategyRunById(decision.runId, userId) } : {}),
    ...(scorecard ? { scorecard } : {}),
    ...(redSeatUnavailable ? { redSeatUnavailable } : {}),
    ...(modelSelection ? { modelSelection } : {}),
    linkedProposalFound: Boolean(linkedProposal)
  };
  return NextResponse.json(payload);
}
