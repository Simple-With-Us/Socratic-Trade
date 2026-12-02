// llm-late-usage.ts — one place that turns an `llmFetchCapturing` outcome into BOTH observability
// and money.
//
// WHY THIS EXISTS.  `llmFetchCapturing` (llm-request.ts) deliberately does NOT sever a slow LLM
// request at the soft timeout: the strategy tick gives up and fails over, but the original request
// keeps running to the hard cap (up to 300s) and the provider bills the FULL reasoning completion
// it eventually produces.  Before this module the late reply was written to an `llm_late_response`
// audit and then dropped on the floor — never metered.  Only the FAILOVER call reached
// `llm_usage`, so /console/usage and `checkLlmDailyBudget` were blind to the single most expensive
// call class in the app (a frontier reasoning seat that timed out AND was paid for), and the same
// run then paid a second time for the model that answered.  Red Team was worse: its
// `llmFetchCapturing` had no `onOutcome` at all, so a late reviewer reply produced neither an
// audit nor a ledger row.
//
// The ledger rows this writes carry a distinct `context` suffix (`-late`) precisely so the Usage
// page can show them as their own line: they are real spend for an answer the run did not use.
//
// The row of a late NON-OK reply (ST-4692 W6) is written with status "error", because that is how
// every statistics reader counts a failed attempt (D8).  Which replies get a row is unchanged (the
// body must parse as JSON).
//   - llm-stats.ts (the admin LLM stats) counts a NULL status as a SUCCESSFUL call and "error" as a
//     failed one (failedCalls / errorCalls).  A token-less NULL row for a late HTTP 400 read there
//     as a success (seen in production on 2026-09-10).
//   - the ops run inspector (ops-runs.ts) counts it in the run's failedAttempts.
//   - model-stats.ts and model-class-stats.ts route every `-late` row to lateCalls / lateCostUsd
//     before they read the status, so they count it exactly as before; the latency samples read
//     only the live contexts, so the row never becomes a response-time sample either.
//   - getLlmUsageByStrategyRun drops a zero-cost error row, so a refused late call no longer counts
//     as a run that model served.
// Writing no row at all was the alternative; it would hide a call the provider may still have
// billed (an error envelope can carry a usage block) and break this module's rule that a late call
// is never invisible.  A late reply that was OK keeps its NULL status, as before.
import { audit } from "./db";
import { extractLlmText } from "./llm-call";
import { boundedProviderErrorDetail, providerRequestIdFromErrorBody } from "./llm-errors";
import type { LlmCallOutcome } from "./llm-request";
import { extractLlmUsage, providerRequestIdFromPayload, recordLlmUsage } from "./llm-usage";
import type { LlmKeySource } from "./db-api-keys";

export interface LateLlmCallContext {
  runId?: string;
  userId: string;
  /** Which lane paid for the call — "bull" / "bear" / "red".  Recorded on the audits. */
  step: string;
  provider: string;
  model: string;
  /** The soft wall the tick actually gave this call, recorded so the timeout can be tuned from data. */
  softTimeoutMs: number;
  connectedAccountId?: string;
  /** Key attribution for the ledger row — same values the fast path passes to `recordLlmUsage`. */
  keySource: Exclude<LlmKeySource, "none">;
  keyRef?: string;
  /**
   * `recordLlmUsage` context tag for the LATE row, e.g. "strategy-late" / "red-team-late".  Keep
   * the `-late` suffix: it is what distinguishes abandoned spend from spend the run consumed.
   */
  usageContext: string;
  /** ST-4692: which team paid for the call, written on the LATE ledger row beside `runId` so
   *  abandoned spend joins to its run and seat like the fast-path rows do. */
  seat?: "green" | "red";
}

/** Max characters of the late reply kept on the audit — enough to see what was paid for. */
const LATE_TEXT_SNIPPET_CHARS = 4000;

/**
 * Record the outcome of one capturing LLM call.  Always writes an `llm_call_latency` audit (fast
 * or late).  On the LATE path it additionally drains the response body ONCE to write an
 * `llm_late_response` audit AND meter the call through `recordLlmUsage`.
 *
 * Only the LATE path may read the body: on a FAST settle the normal flow owns the response and a
 * second read would race it.  That invariant predates this module and must be preserved.
 *
 * Returns a promise that resolves when the late capture finishes, so tests can await it.  Callers
 * on the hot path fire and forget — nothing here may block or throw into a run.
 */
export function recordLlmCallOutcome(outcome: LlmCallOutcome, ctx: LateLlmCallContext): Promise<void> {
  audit(
    "llm_call_latency",
    {
      runId: ctx.runId,
      step: ctx.step,
      provider: ctx.provider,
      model: ctx.model,
      durationMs: outcome.durationMs,
      softTimeoutMs: ctx.softTimeoutMs,
      late: outcome.late,
      ok: outcome.ok,
      status: outcome.status,
      // Already redacted and capped by llmFetchCapturing (describeThrownLlmError), cause included.
      error: outcome.error,
      // W5: only present when the call said so (header-only facts of a failed response, the name
      // of a thrown error, the hard cap firing), so an ordinary row is unchanged.
      ...(outcome.errorName ? { errorName: outcome.errorName } : {}),
      ...(outcome.timedOut ? { timedOut: outcome.timedOut } : {}),
      ...(outcome.retryAfter ? { retryAfter: outcome.retryAfter } : {}),
      ...(outcome.providerRequestId ? { providerRequestId: outcome.providerRequestId } : {})
    },
    ctx.userId,
    ctx.connectedAccountId
  );
  if (!outcome.late) return Promise.resolve();
  return (async () => {
    try {
      let textSnippet: string | undefined;
      let usage: ReturnType<typeof extractLlmUsage> | undefined;
      let metered = false;
      let providerDetail: string | undefined;
      let providerRequestId = outcome.providerRequestId;
      if (outcome.response) {
        // Read ONCE, as text, so a non-JSON error body (an HTML gateway page) is still described.
        const bodyText = await outcome.response.text().catch(() => "");
        let payload: unknown;
        try {
          payload = bodyText ? JSON.parse(bodyText) : undefined;
        } catch {
          payload = undefined;
        }
        if (!outcome.ok) {
          // W6: the provider's own words for a late failure, redacted and capped at 500
          // (boundedProviderErrorDetail), and the request id its envelope carried when the headers
          // had none.
          providerDetail = boundedProviderErrorDetail(bodyText, { status: outcome.status, model: ctx.model }) || undefined;
          providerRequestId ??= providerRequestIdFromErrorBody(bodyText);
        }
        // A row is written when the body parsed, as before (a non-JSON body never got one).
        if (payload) {
          const text = extractLlmText(payload);
          textSnippet = typeof text === "string" && text ? text.slice(0, LATE_TEXT_SNIPPET_CHARS) : undefined;
          usage = extractLlmUsage(payload);
          // Meter BEFORE the audit: an audit failure must not be what decides whether spend is
          // counted.  A late reply with no usage block still gets a row (calls are countable even
          // when tokens are not) so the call itself is never invisible.
          recordLlmUsage({
            userId: ctx.userId,
            provider: ctx.provider,
            model: ctx.model,
            context: ctx.usageContext,
            keySource: ctx.keySource,
            keyRef: ctx.keyRef,
            connectedAccountId: ctx.connectedAccountId,
            // The run that made the call, so its cost per run is charged to that run even when
            // the reply lands after the next run started (ST-4693), and so the late row joins to
            // its run and seat like the fast-path rows do (ST-4692 decision join).
            runId: ctx.runId,
            providerRequestId: providerRequestIdFromPayload(ctx.provider, payload),
            // No latency here on purpose (ST-4692): this reply was not used by the run, and its
            // true duration is on the `llm_call_latency` audit above.  An OK reply keeps a NULL
            // status; a NON-OK reply is a failed attempt, status "error" (W6, see the header).
            ...(outcome.ok ? {} : { status: "error" as const }),
            seat: ctx.seat,
            ...usage
          });
          metered = true;
        }
      }
      audit(
        "llm_late_response",
        {
          runId: ctx.runId,
          step: ctx.step,
          provider: ctx.provider,
          model: ctx.model,
          durationMs: outcome.durationMs,
          late: outcome.late,
          ok: outcome.ok,
          status: outcome.status,
          error: outcome.error,
          ...(outcome.errorName ? { errorName: outcome.errorName } : {}),
          ...(outcome.timedOut ? { timedOut: outcome.timedOut } : {}),
          ...(providerDetail ? { providerDetail } : {}),
          ...(outcome.retryAfter ? { retryAfter: outcome.retryAfter } : {}),
          ...(providerRequestId ? { providerRequestId } : {}),
          textSnippet,
          usage,
          metered
        },
        ctx.userId,
        ctx.connectedAccountId
      );
    } catch (err) {
      audit(
        "llm_late_response_capture_error",
        { runId: ctx.runId, step: ctx.step, error: err instanceof Error ? err.message : String(err) },
        ctx.userId,
        ctx.connectedAccountId
      );
    }
  })();
}
