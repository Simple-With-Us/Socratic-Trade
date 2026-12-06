import { invalidateDashboardSnapshotCache } from "@/lib/dashboard-snapshot-cache";
import { LANE_WAITS, withAccountMutation } from "@/lib/account-mutation";
import { getBrokerGateway } from "@/lib/broker";
import { emitDashboardEvent } from "@/lib/events";
import {
  MarketReplaceConfirmationError,
  MarketReplacePreconditionError,
  ReplacementPlaceFailedError,
  replaceStaleLimitOrderWithMarket,
  type MarketReplaceConfirmation
} from "@/lib/order-replacement";
import { STOPPED_PROPOSAL_ACTION_MESSAGE, isProposalActionStopped } from "@/lib/proposal-actions";
import { enforceRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { resolvePlacementOutcome } from "@/lib/placement-outcome";
import { getActiveConnectedAccount, getPolicy } from "@/lib/db";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  // Identity resolves outside any try: a fault here is a server fault answered as a 500,
  // not a bad request carrying internal text. (ST-4727 BA-02)
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  try {
    const body = (await request.json().catch(() => ({}))) as {
      orderId?: unknown;
      liveConfirmation?: MarketReplaceConfirmation;
      userId?: unknown;
    };
    const limited = enforceRateLimit(userId, "orders/replace-market", RATE_LIMITS.orders);
    if (limited) return limited;

    const policy = getPolicy(userId);
    if (isProposalActionStopped(policy)) {
      return NextResponse.json({ error: "system_stopped", message: STOPPED_PROPOSAL_ACTION_MESSAGE }, { status: 409 });
    }
    if (!policy.accountNumber) return new NextResponse("No selected account.", { status: 400 });
    const orderId = String(body.orderId ?? "").trim();
    if (!orderId) return new NextResponse("orderId is required.", { status: 400 });

    // §7 slice 3: the cancel-then-place body runs under the account's mutation lease. A human
    // click waits briefly (10s) for an in-flight sequence; a still-busy lease maps to the same
    // honest 409 idiom as the replacement state machine's own concurrency guard.
    const outcome = await withAccountMutation(
      {
        userId,
        accountNumber: policy.accountNumber,
        connectedAccountId: policy.connectedAccountId,
        lane: "manual-replace",
        waitMs: LANE_WAITS.manualReplace
      },
      (ctx) =>
        replaceStaleLimitOrderWithMarket({
          userId,
          policy: { ...policy, accountNumber: policy.accountNumber as string },
          activeAccount: getActiveConnectedAccount(userId),
          gateway: getBrokerGateway(policy, userId),
          orderId,
          liveConfirmation: body.liveConfirmation,
          fence: ctx.assertOwned
        })
    );
    if (!outcome.acquired) {
      return NextResponse.json(
        {
          error: "replace_precondition_failed",
          message: `Another broker operation (${outcome.busy.activeOperation}) is in progress for this account. Retry in ~${outcome.busy.retryAfterSeconds}s.`
        },
        { status: 409 }
      );
    }
    const result = outcome.value;

    emitDashboardEvent({
      type: "order",
      userId,
      at: new Date().toISOString(),
      detail: { orderId, action: "replace_market", replacementOrderId: result.replacementOrderId }
    });
    invalidateDashboardSnapshotCache(userId, policy.accountNumber);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof MarketReplaceConfirmationError) {
      return NextResponse.json(
        { error: "live_confirmation_required", reasons: error.reasons, expectedText: error.expectedText },
        { status: 409 }
      );
    }
    if (error instanceof MarketReplacePreconditionError) {
      return NextResponse.json({ error: "replace_precondition_failed", message: error.message }, { status: error.status });
    }
    // Post-submit failure surfaced by the replacement state machine: the failed row cannot
    // prove the broker never accepted the replacement (the submission may have gone through
    // before the failure was recorded), so the outcome is uncertain rather than retryable or
    // rejected. The message stays on the body for the console toast. (ST-4727 BA-01, review)
    if (error instanceof ReplacementPlaceFailedError) {
      const placement = resolvePlacementOutcome({ status: "uncertain", reasons: [error.message] });
      return NextResponse.json(
        { error: "placement_not_confirmed", message: error.message, ...placement },
        { status: 409 }
      );
    }
    // Any other error is a server fault: it surfaces as a 500 without echoing internal text.
    throw error;
  }
}
