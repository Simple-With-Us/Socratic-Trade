import { getPolicy } from "@/lib/db";
import { invalidateDashboardSnapshotCache } from "@/lib/dashboard-snapshot-cache";
import { STOPPED_PROPOSAL_ACTION_MESSAGE, isProposalActionStopped } from "@/lib/proposal-actions";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { httpStatusForPlacement, resolvePlacementOutcome } from "@/lib/placement-outcome";
import { enforceRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { NextResponse } from "next/server";
import { executeProposal, LiveApprovalConfirmationError, ProposalApprovalRefusedError } from "@/lib/strategy-execution";
import { z } from "zod";
import { PayloadTooLargeError, PROPOSAL_APPROVE_MAX_BYTES, readBodyWithLimit } from "@/lib/bounded-body";

const IdParamsSchema = z.strictObject({ id: z.string().min(1) });

export const dynamic = "force-dynamic";

const LiveApprovalConfirmationSchema = z.strictObject({
  proposalId: z.string().nullish(),
  accountNumber: z.string().nullish(),
  executionMode: z.enum(["broker/paper", "broker/live"]).nullish(),
  estimatedNotional: z.number().finite().nullish(),
  typedText: z.string().nullish()
});
const ApproveBodySchema = z.strictObject({
  liveConfirmation: LiveApprovalConfirmationSchema.nullish(),
  userId: z.unknown().optional()
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // Identity resolves outside any try: a fault here is a server fault answered as a 500,
  // not a bad request carrying internal text. (ST-4727 BA-01 / BA-02)
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const parsedParams = IdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid route id." }, { status: 400 });
  }
  const { id } = parsedParams.data;
  try {
    const limited = enforceRateLimit(userId, "proposals/approve", RATE_LIMITS.orders);
    if (limited) return limited;
    let rawBody: unknown;
    try {
      const text = await readBodyWithLimit(request, PROPOSAL_APPROVE_MAX_BYTES);
      rawBody = text.trim() === "" ? {} : (JSON.parse(text) as unknown);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return NextResponse.json({ error: "payload_too_large", message: "Approval payload is too large." }, { status: 413 });
      }
      // Preserve the historical contract: an unreadable/malformed body behaves like {}.
      rawBody = {};
    }
    const parsedBody = ApproveBodySchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return NextResponse.json({ error: "bad_request", message: "Invalid approval payload." }, { status: 400 });
    }
    const body = parsedBody.data;
    if (isProposalActionStopped(getPolicy(userId))) {
      return NextResponse.json(
        { error: "system_stopped", message: STOPPED_PROPOSAL_ACTION_MESSAGE },
        { status: 409 }
      );
    }
    const liveConfirmation = body.liveConfirmation
      ? {
          proposalId: body.liveConfirmation.proposalId ?? undefined,
          accountNumber: body.liveConfirmation.accountNumber ?? undefined,
          executionMode: body.liveConfirmation.executionMode ?? undefined,
          estimatedNotional: body.liveConfirmation.estimatedNotional ?? undefined,
          typedText: body.liveConfirmation.typedText ?? undefined
        }
      : undefined;
    const result = await executeProposal(id, userId, { liveConfirmation });
    // Post-submit, answer unknown (no order id, or a receipt that could not be committed):
    // never 200, and never an ordinary refusal. The placement carries the truthful outcome
    // so every client treats it as unresolved. (ST-4727 BA-01)
    if (result.status === "uncertain") {
      invalidateDashboardSnapshotCache(userId);
      const placement = resolvePlacementOutcome(result);
      return NextResponse.json({ error: "placement_not_confirmed", ...placement }, { status: 409 });
    }
    const placement = resolvePlacementOutcome(result);
    // C1: order/proposal state changed — next dashboard poll must recompute.
    invalidateDashboardSnapshotCache(userId);
    // 200 only when the broker accepted the order.  busy / blocked / not placed
    // stay structured so the client can tell them apart, and they are not success.
    return NextResponse.json(placement, { status: httpStatusForPlacement(placement.outcome) });
  } catch (error) {
    if (error instanceof LiveApprovalConfirmationError) {
      return NextResponse.json(
        { error: error.code, reasons: error.reasons, expectedText: error.expectedText },
        { status: 409 }
      );
    }
    const message = error instanceof Error ? error.message : "Failed to execute proposal.";
    if (message === "Proposal not found.") {
      return NextResponse.json({ error: "not_found", message }, { status: 404 });
    }
    // An intentional refusal (state mismatch, policy gate, protective hold, terminal broker
    // decline, ...) keeps its historical 400 bad_request shape; any other error is a server
    // fault and surfaces as a 500 without echoing internal text. (ST-4727 BA-01 / BA-02)
    if (error instanceof ProposalApprovalRefusedError) {
      return NextResponse.json({ error: "bad_request", message }, { status: 400 });
    }
    // A pre-claim broker read failure throws the documented "safe to retry" marker (the
    // tradability lookup, ST-4728 BM-01) before any status write: the card stays proposed and
    // the approval can be retried, so it keeps the historical 400 with its message rather than
    // surfacing as a server fault. (ST-4727 BA-02 cross-lane note)
    if (message.startsWith("Order not placed (safe to retry):")) {
      return NextResponse.json({ error: "bad_request", message }, { status: 400 });
    }
    throw error;
  }
}
