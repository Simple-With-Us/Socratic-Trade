/**
 * Honest strategy-run terminal statuses and UI labels (UX PR-A1).
 *
 * Pre-decision gates (budget / market closed / broker unhealthy) finish as
 * distinct skip statuses — never as "completed". That keeps Activity/Thesis chips
 * from looking like successful decision cycles, and keeps liveness / auto-tune
 * from treating pure skips as healthy completions.
 *
 * Policy of *when* to skip is unchanged; this module is presentation + status
 * taxonomy only.
 *
 * ST-4692 (Dec 23, 2026): a run that kept no proposal is NOT one thing, and
 * "completed" used to cover every ordinary close.  A run whose Green reply
 * could not be parsed, a run that read its evidence on a degraded or stale
 * retrieval, and a run that evaluated the market and deliberately chose
 * nothing all looked identical on the API, the console and the iOS app.  They
 * are now distinct terminal statuses, so each surface can say which one it was:
 *
 * - `completed`             a review cycle ran: Green proposed, Red reviewed.
 * - `no_proposals`          Green answered with a valid, EMPTY proposal list on
 *                           healthy evidence - a clean hold.
 * - `no_proposals_degraded` the same valid empty list, but the evidence was
 *                           degraded or stale (a retrieval failure, a last-good
 *                           gather), so the hold is not a clean read of the market.
 * - `no_valid_result`       Green produced no usable result at all: an
 *                           unparseable reply, or one that carried no proposals
 *                           list.
 * - `no_proposals_score_filtered` Green was never called at all: every scan
 *                           candidate scored below the policy's minimum
 *                           proposal score threshold, so the run kept no
 *                           proposal by a deterministic pre-Green filter.  It
 *                           must never be reported as a Green answer (Jet
 *                           review of this PR, Dec 25, 2026).
 */

/** Pre-decision skip class used for UI chips. */
export type StrategyRunSkipClass =
  | "budget"
  | "market_closed"
  | "broker_unhealthy"
  | "other";

/** Terminal skip statuses persisted on strategy_runs.status. */
export type StrategyRunSkipStatus =
  | "skipped_budget"
  | "skipped_market_closed"
  | "skipped_broker_unhealthy"
  /** Generic pre-decision skip (e.g. unfunded account) or legacy rows. */
  | "skipped";

/** Terminal statuses for a run that reached the Green step and kept no proposal. */
export type StrategyRunNoProposalStatus =
  /** Green answered with a valid, empty proposal list on healthy evidence. */
  | "no_proposals"
  /** The same valid empty list, but the evidence was degraded or stale. */
  | "no_proposals_degraded"
  /** Green produced no usable result: an unparseable reply, or one with no list. */
  | "no_valid_result"
  /** Green was never called: every candidate scored below the minimum score threshold. */
  | "no_proposals_score_filtered";

/** All statuses finishStrategyRun may write. */
export type StrategyRunFinishStatus =
  | "completed"
  | "failed"
  | StrategyRunSkipStatus
  | StrategyRunNoProposalStatus;

/** Full strategy_runs.status union including in-flight. */
export type StrategyRunStatus = "running" | StrategyRunFinishStatus;

export const STRATEGY_RUN_SKIP_STATUSES: readonly StrategyRunSkipStatus[] = [
  "skipped_budget",
  "skipped_market_closed",
  "skipped_broker_unhealthy",
  "skipped"
] as const;

const SKIP_STATUS_SET = new Set<string>(STRATEGY_RUN_SKIP_STATUSES);

/** The no-proposal terminal statuses, in the order they are shown. */
export const STRATEGY_RUN_NO_PROPOSAL_STATUSES: readonly StrategyRunNoProposalStatus[] = [
  "no_proposals",
  "no_proposals_degraded",
  "no_valid_result",
  "no_proposals_score_filtered"
] as const;

/**
 * Terminal statuses that count as a finished EVALUATION for the consumers that
 * used to select only `completed` (liveness finished-run reads, the watchdog's
 * re-arm proof): the review cycle, every no-proposal evaluation, and the
 * score-filtered close.  A pre-decision skip is not in this set, and neither is
 * `failed` (callers that want failures add it explicitly).
 */
export const STRATEGY_RUN_FINISHED_EVALUATION_STATUSES: readonly string[] = [
  ...STRATEGY_RUN_NO_PROPOSAL_STATUSES
];

/**
 * Finished evaluations that are NOT failures: a review cycle, a clean hold, a
 * degraded hold, or a score-filtered close.  These break a leading failed-run
 * streak and resolve a prior run-failure alert, because the account evaluated
 * again after the failure.  `no_valid_result` is deliberately NOT here: Green
 * produced nothing usable, so that run is not evidence of recovery — it neither
 * breaks a failure streak nor resolves a prior failure, and it does not
 * refresh the last-evaluated timestamp.  It also does not COUNT as a failure:
 * the streak walk skips it (see trading-liveness).
 */
export const STRATEGY_RUN_EVALUATION_SUCCESS_STATUSES: readonly string[] = [
  "completed",
  "no_proposals",
  "no_proposals_degraded",
  "no_proposals_score_filtered"
] as const;

const EVALUATION_SUCCESS_SET = new Set<string>(STRATEGY_RUN_EVALUATION_SUCCESS_STATUSES);

/** True for a finished evaluation that is not a failure (see the set above). */
export function isStrategyRunEvaluationSuccess(status: string | null | undefined): boolean {
  if (!status) return false;
  return EVALUATION_SUCCESS_SET.has(status);
}

/**
 * What the Green step actually produced, classified from the RAW reply — never
 * from the sanitized length alone (Jet review of this PR, Dec 25, 2026):
 *
 * - an unparseable reply, or one with no proposals list → `no_valid_result`
 * - a valid list whose rows ALL fail sanitization → `no_valid_result`
 *   (a nonempty raw list sanitized to zero is not a legitimate empty list)
 * - a valid list whose rows are ALL rejected before retention (off-candidate
 *   openings, deterministic vetoes) → `no_valid_result`
 *   (Green proposed, but nothing was retained for a Red Team review)
 * - a valid, genuinely EMPTY list → `empty` (a clean hold)
 * - at least one retained proposal → `proposals`
 */
export type GreenProposalOutcome = "proposals" | "empty" | "no_valid_result";

export function classifyGreenProposalOutcome(input: {
  unparseable?: boolean;
  rawProposalCount: number;
  sanitizedProposalCount: number;
  retainedProposalCount: number;
}): GreenProposalOutcome {
  if (input.unparseable) return "no_valid_result";
  if (input.rawProposalCount <= 0) return "empty";
  if (input.sanitizedProposalCount <= 0) return "no_valid_result";
  if (input.retainedProposalCount <= 0) return "no_valid_result";
  return "proposals";
}

const NO_PROPOSAL_STATUS_SET = new Set<string>(STRATEGY_RUN_NO_PROPOSAL_STATUSES);

/** How a run ended, for the surfaces that have to say it plainly. */
export type StrategyRunOutcomeClass =
  /** A review cycle ran: Green proposed, Red reviewed. */
  | "review"
  /** Green answered with a valid empty list on healthy evidence: a clean hold. */
  | "empty_healthy"
  /** The same valid empty list, but the evidence was degraded or stale. */
  | "empty_degraded"
  /** Green produced no usable result. */
  | "no_result"
  /** Green was never called: every candidate scored below the minimum threshold. */
  | "score_filtered"
  /** A pre-decision skip. */
  | "skip"
  | "failed"
  | "running"
  | "other";

/** The class a finished run falls in. */
export function strategyRunOutcomeClass(status: string | null | undefined): StrategyRunOutcomeClass {
  if (!status) return "other";
  if (status === "completed") return "review";
  if (status === "no_proposals") return "empty_healthy";
  if (status === "no_proposals_degraded") return "empty_degraded";
  if (status === "no_valid_result") return "no_result";
  if (status === "no_proposals_score_filtered") return "score_filtered";
  if (status === "failed") return "failed";
  if (status === "running") return "running";
  if (isStrategyRunSkipStatus(status)) return "skip";
  return "other";
}

/**
 * True for a run that reached the decision stage and finished it: a review cycle,
 * or a no-proposal evaluation.  False for a pre-decision skip and for a failure.
 *
 * A run that kept no proposal still EVALUATED the market, so it counts as a
 * finished evaluation wherever "completed" used to count - the auto-tune gate
 * and the liveness streak keep the behaviour they had before the no-proposal
 * statuses existed.
 */
export function isStrategyRunFinishedEvaluation(status: string | null | undefined): boolean {
  if (!status) return false;
  return status === "completed" || NO_PROPOSAL_STATUS_SET.has(status);
}

/**
 * True when the evidence a run read was degraded or stale rather than clean, so
 * a run that kept no proposal is NOT a clean hold.
 *
 * A retrieval row that says the lookup failed or came back degraded is a fault.
 * A retrieval row that was skipped for budget is not a fault, but the run had no
 * filings evidence to read, so the hold is not a clean read of the market either.
 * A last-good gather is stale by definition.  Everything else - "ok", "no_memory",
 * "ok_empty", "flag_off" - is a clean read.
 */
export function strategyRunEvidenceDegraded(input: {
  retrievalStatuses?: readonly { status: string }[] | null;
  staleGather?: boolean;
}): boolean {
  if (input.staleGather) return true;
  return (input.retrievalStatuses ?? []).some((row) =>
    row.status === "lookup_failed" || row.status === "degraded" || row.status === "budget_skipped"
  );
}

/** Chip / last-run copy for each skip class (acceptance labels for PR-A1). */
export const STRATEGY_RUN_SKIP_LABELS: Record<StrategyRunSkipClass, string> = {
  budget: "Skipped — LLM budget",
  market_closed: "Skipped — market closed",
  broker_unhealthy: "Skipped — broker unhealthy",
  other: "Skipped"
};

const STATUS_TO_CLASS: Record<StrategyRunSkipStatus, StrategyRunSkipClass> = {
  skipped_budget: "budget",
  skipped_market_closed: "market_closed",
  skipped_broker_unhealthy: "broker_unhealthy",
  skipped: "other"
};

/** True when status is any pre-decision skip (including legacy `skipped`). */
export function isStrategyRunSkipStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return SKIP_STATUS_SET.has(status) || status.startsWith("skipped_");
}

/** Only a completed decision cycle counts as a healthy success for liveness/auto-tune. */
export function isStrategyRunDecisionCompletion(status: string | null | undefined): boolean {
  return status === "completed";
}

export function strategyRunSkipClassFromStatus(status: string): StrategyRunSkipClass | null {
  if (status in STATUS_TO_CLASS) return STATUS_TO_CLASS[status as StrategyRunSkipStatus];
  if (status.startsWith("skipped_")) return "other";
  if (status === "skipped") return "other";
  return null;
}

/**
 * Classify a legacy `skipped` row (or free-text summary) into a skip class so
 * historical Activity rows still get honest chips without a DB migration.
 */
export function classifyStrategyRunSkip(
  status: string,
  summary?: string | null
): StrategyRunSkipClass | null {
  const fromStatus = strategyRunSkipClassFromStatus(status);
  if (fromStatus && fromStatus !== "other") return fromStatus;
  if (!isStrategyRunSkipStatus(status) && status !== "skipped") return fromStatus;

  const text = (summary ?? "").toLowerCase();
  if (!text) return fromStatus ?? (isStrategyRunSkipStatus(status) ? "other" : null);

  if (
    text.includes("market is closed") ||
    text.includes("market closed") ||
    text.includes("holiday or weekend")
  ) {
    return "market_closed";
  }
  if (
    text.includes("broker health") ||
    text.includes("broker unhealthy") ||
    text.includes("broker is unhealthy")
  ) {
    return "broker_unhealthy";
  }
  if (
    text.includes("budget") ||
    text.includes("llm/rag") ||
    text.includes("usage budget") ||
    text.includes("spend ceiling") ||
    text.includes("reservation")
  ) {
    return "budget";
  }
  return "other";
}

/**
 * Plain-English label for a strategy run status. Prefer this over raw enums on
 * Thesis last-run and Activity run chips.
 */
export function strategyRunStatusLabel(
  status: string | null | undefined,
  summary?: string | null
): string {
  if (!status) return "";
  if (status === "completed") return "Completed";
  if (status === "failed") return "Failed";
  if (status === "running") return "Running";
  if (status === "no_proposals") return "No Proposals";
  if (status === "no_proposals_degraded") return "No Proposals \u00b7 Degraded";
  if (status === "no_valid_result") return "No Valid Result";
  if (status === "no_proposals_score_filtered") return "No Proposals · Score Filtered";

  const skipClass = classifyStrategyRunSkip(status, summary);
  if (skipClass) return STRATEGY_RUN_SKIP_LABELS[skipClass];

  // Defensive Title-Case for unknown future statuses.
  return status
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Map skip class → finish status for strategy.ts finishStrategyRun call sites. */
export function finishStatusForSkipClass(cls: StrategyRunSkipClass): StrategyRunSkipStatus {
  switch (cls) {
    case "budget":
      return "skipped_budget";
    case "market_closed":
      return "skipped_market_closed";
    case "broker_unhealthy":
      return "skipped_broker_unhealthy";
    default:
      return "skipped";
  }
}
