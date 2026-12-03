/**
 * Decision-memory facts (ST-4692, decision memory for RAG).
 *
 * One PURE vocabulary for "what happened to this idea", shared by the memory WRITE side
 * (socratic-memory.ts / experience-memory.ts metadata and text) and the READ side (analog cards,
 * read-time hydration in decision-memory-hydration.ts).  No database, no vector store, no I/O.
 *
 * Why it exists: before ST-4692 a memory document carried no model identity, no Red verdict enum
 * (so a half veto was invisible) and no outcome metadata, and each side spelled the few facts it
 * had in its own way.  Writer and reader now share these helpers, so a key written today is the
 * key read tomorrow.
 *
 * Model identity is METADATA ONLY.  It must never enter embedded text: that would pull analogs
 * toward "same model" instead of "same situation".
 */
import { canonicalModelId } from "./model-identity";
import { modelClassIdFor, modelClassInfo } from "./model-classes";
import type { ModelDecisionRedVerdict } from "./model-decision-ledger";
import type { SocraticOutcomeHorizonRow, TradeProposal } from "./types";

/** Same vocabulary as the decision ledger, so a card and a class statistic never disagree. */
export type DecisionRedVerdict = ModelDecisionRedVerdict;

export const DECISION_RED_VERDICTS: readonly DecisionRedVerdict[] = [
  "approve",
  "approve-at-half",
  "reject",
  "unavailable",
  "not-reviewed"
];

/** `fill`: a real position's outcome.  `counterfactual`: what an untraded idea would have done. */
export type DecisionOutcomeBasis = "fill" | "counterfactual";

/** Seat sentinel for "draw from the set".  It is a setting, never a model that decided anything. */
const ROTATION_SENTINEL = "__rotate__";

/** Thesis tags only the app's own rules write (sell-to-fund.ts, synthetic-stops.ts).  Neither is
 *  in the playbook a model picks from, so the tag alone proves a rule wrote the proposal. */
const APP_RULE_ONLY_THESIS_TAGS: ReadonlySet<string> = new Set(["Sell-to-Fund", "Synthetic Stop"]);
/** `Risk-Exit` is ALSO a tag a model may give its own sell, so it marks a rule-written proposal
 *  only together with the regime label the risk rules stamp (strategy.ts: proactive stop-loss
 *  exits and take-profit trims).  A model's proposal carries the real market regime instead. */
const APP_RISK_RULE_THESIS_TAG = "Risk-Exit";
const APP_RISK_RULE_REGIME = "Active Risk Check";

/**
 * True when the app's own rules wrote the idea, so no model proposed it (ST-4692): a funding
 * sell, a synthetic stop, or a protective exit from the risk rules.  Shared by the decision
 * ledger (attribution `system`) and the analog card, so the two never disagree.  It says nothing
 * about a proposal that also carries a recorded proposer: the caller checks that first.
 */
export function isAppRuleWrittenIdea(input: { thesisTag?: string | null; regime?: string | null }): boolean {
  const tag = typeof input.thesisTag === "string" ? input.thesisTag.trim() : "";
  if (!tag) return false;
  if (APP_RULE_ONLY_THESIS_TAGS.has(tag)) return true;
  return tag === APP_RISK_RULE_THESIS_TAG && (typeof input.regime === "string" ? input.regime.trim() : "") === APP_RISK_RULE_REGIME;
}

/** How a card names the proposer of an idea no model proposed (analog `models:` line). */
export const PROPOSER_LABEL_OWNER = "owner (manual trade)";
export const PROPOSER_LABEL_APP_RULE = "app rule (no model)";

/** The Red verdict a proposal or decision case carries (the LAST review; earlier ones are not kept).
 *  It reads only `available`, `verdict` and `rejected`, each compared with an exact value, so a
 *  proposal's typed verdict and a verdict read back from stored JSON (a record of unknown fields)
 *  are both passed in as they are, with no cast. */
export function decisionRedVerdict(
  verdict: { available?: unknown; verdict?: unknown; rejected?: unknown } | null | undefined
): DecisionRedVerdict {
  if (!verdict || typeof verdict !== "object") return "not-reviewed";
  if (verdict.available === false) return "unavailable";
  if (verdict.verdict === "approve" || verdict.verdict === "approve-at-half" || verdict.verdict === "reject") {
    return verdict.verdict;
  }
  // Legacy persisted verdicts predate the three-way enum and carried only `rejected`.
  return verdict.rejected === true ? "reject" : "approve";
}

/** Parse a stored verdict string (vector metadata, document text).  Unknown values are undefined. */
export function parseDecisionRedVerdict(value: unknown): DecisionRedVerdict | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return DECISION_RED_VERDICTS.find((verdict) => verdict === normalized);
}

export interface ModelIdentityMetadata {
  green_model?: string;
  green_model_class?: string;
  red_model?: string;
  red_model_class?: string;
}

function identityFor(model: string | null | undefined): { model: string; classId: string } | undefined {
  const raw = typeof model === "string" ? model.trim() : "";
  if (!raw || raw === ROTATION_SENTINEL) return undefined;
  const canonical = canonicalModelId(raw) || raw;
  const classId = modelClassIdFor(raw);
  return { model: canonical.slice(0, 160), classId: classId.slice(0, 200) };
}

/**
 * Proposer / reviewer identity for vector METADATA: the canonical model id and its stable class id
 * (so a renamed successor still matches a metadata filter).  Blank or sentinel ids are omitted.
 */
export function modelIdentityMetadata(input: {
  greenModel?: string | null;
  redModel?: string | null;
}): ModelIdentityMetadata {
  const out: ModelIdentityMetadata = {};
  const green = identityFor(input.greenModel);
  if (green) {
    out.green_model = green.model;
    if (green.classId) out.green_model_class = green.classId;
  }
  const red = identityFor(input.redModel);
  if (red) {
    out.red_model = red.model;
    if (red.classId) out.red_model_class = red.classId;
  }
  return out;
}

/** Display label for a class id read from metadata ("google-pro" -> "Gemini Pro"). */
export function modelClassDisplayLabel(classId: unknown): string | undefined {
  if (typeof classId !== "string") return undefined;
  const id = classId.replace(/\s+/g, " ").trim();
  if (!id) return undefined;
  const label = modelClassInfo(id).label.replace(/\s+/g, " ").trim();
  return (label || id).slice(0, 60);
}

/** "+1.2%" / "-0.4%" / "0%". */
export function formatSignedPct(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

/**
 * The multi-horizon outcome ladder as one compact string, e.g.
 * `15m +0.2%, 1h unresolvable(no_intraday_source), 1d +1.2% (vs bench +0.4%), 1w -3% (vs bench -1.1%)`.
 *
 * `includeUnresolvable` keeps the honest "unresolvable(reason)" rows (the embedded document shows
 * coverage, not just the survivors); a prompt card drops them to stay inside its character cap.
 * "bench" rather than "SPY": the excess is against the S&P 500 index by default or a sector index
 * under policy.benchmarkMode "sector" (see SocraticOutcomeHorizonRow.benchmarkBasis).
 */
export function formatHorizonLadder(
  rows: readonly SocraticOutcomeHorizonRow[] | null | undefined,
  options: { includeUnresolvable?: boolean } = {}
): string {
  const includeUnresolvable = options.includeUnresolvable !== false;
  const parts: string[] = [];
  for (const row of rows ?? []) {
    if (!row || typeof row.horizon !== "string") continue;
    if (row.resolution === "ok") {
      if (typeof row.returnPct !== "number" || !Number.isFinite(row.returnPct)) {
        if (includeUnresolvable) parts.push(`${row.horizon} n/a`);
        continue;
      }
      const excess =
        typeof row.spyExcessPct === "number" && Number.isFinite(row.spyExcessPct)
          ? ` (vs bench ${formatSignedPct(row.spyExcessPct)})`
          : "";
      parts.push(`${row.horizon} ${formatSignedPct(row.returnPct)}${excess}`);
    } else if (includeUnresolvable) {
      parts.push(`${row.horizon} unresolvable(${String(row.reason ?? "unknown").replace(/[\s;,]+/g, "_").slice(0, 48)})`);
    }
  }
  return parts.join(", ");
}

/** The ladder built from flat horizon columns (the decision ledger's shape). */
export function formatHorizonLadderFromColumns(input: {
  ret15m?: number | null;
  ret1h?: number | null;
  ret1d?: number | null;
  ret1w?: number | null;
  excess1d?: number | null;
  excess1w?: number | null;
}): string {
  const rows: SocraticOutcomeHorizonRow[] = [];
  const push = (horizon: SocraticOutcomeHorizonRow["horizon"], ret?: number | null, excess?: number | null) => {
    if (typeof ret !== "number" || !Number.isFinite(ret)) return;
    rows.push({
      horizon,
      resolution: "ok",
      returnPct: ret,
      ...(typeof excess === "number" && Number.isFinite(excess) ? { spyExcessPct: excess } : {})
    });
  };
  push("15m", input.ret15m);
  push("1h", input.ret1h);
  push("1d", input.ret1d, input.excess1d);
  push("1w", input.ret1w, input.excess1w);
  return formatHorizonLadder(rows, { includeUnresolvable: false });
}

/** Drop the "unresolvable(...)" / "n/a" rows from a ladder string read back out of document text. */
export function compactHorizonLadder(ladder: string | undefined): string | undefined {
  if (!ladder) return undefined;
  // Split on the commas BETWEEN rows only: a row is "<horizon> <value>[ (vs ...)]".
  const rows = ladder
    .split(/,\s*(?=(?:15m|1h|1d|1w)\b)/)
    .map((row) => row.replace(/\s+/g, " ").trim())
    .filter((row) => row && !/\bunresolvable\b|\bn\/a$/i.test(row));
  return rows.length > 0 ? rows.join(", ") : undefined;
}

/** Normalise a decision / proposal status into the FINAL_ACTION token used in text and metadata. */
export function finalActionToken(status: string | null | undefined): string {
  return typeof status === "string" ? status.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_") : "";
}

/** True for the statuses that mean an order really filled. */
export function isExecutedAction(finalAction: string | null | undefined): boolean {
  return finalActionToken(finalAction) === "FILLED";
}

/** A sell closes a long and a cover closes a short: the order side of an EXIT, never an opening. */
export function isExitSide(side: string | null | undefined): boolean {
  const normalized = typeof side === "string" ? side.trim().toLowerCase() : "";
  return normalized === "sell" || normalized === "cover";
}

/**
 * Final actions the outcome engine never grades (ST-4692 lead decision D10): an idea that expired,
 * was withdrawn or was never placed has no position and no counterfactual job.  A card says
 * "not graded" for these instead of leaving the outcome silent.  (An executed exit is the other
 * ungraded case; the card handles it by side.)
 */
export const UNGRADED_FINAL_ACTIONS: ReadonlySet<string> = new Set([
  "EXPIRED",
  "WITHDRAWN",
  "NOT_PLACED",
  "PLACING_FAILED",
  "ERROR",
  "FAILED"
]);

/**
 * The text strategy.ts appends to a proposal's rationale when Red's half size could not be placed
 * and the FULL-size order went to the owner instead (audit `red_team_half_size_unplaceable`).
 * Its presence is the only durable record on a decision row that the haircut was NOT applied.
 */
export const HALF_SIZE_UNPLACEABLE_MARKER = "Half-size is not placeable";

/**
 * What decision memory says in place of a Red review's failure text (ST-4692, decision-memory-8).
 * A review that could not run leaves the PROVIDER's failure message behind (quota and rate-limit
 * text, "Tried 3 reviewer models: <slugs>"), not a critic's argument.  strategy.ts appends it to
 * the stored policy reasons on every insert path, and from there it reaches the dissent rows, the
 * evidence summary and the policy line.  Embedded, it would put an outage and model ids into the
 * similarity signal; on a card it would put them in front of the deciding models.
 */
export const RED_REVIEW_UNAVAILABLE_TEXT = "Red Team review unavailable";

/** How the app's own reason strings and rationale notes for a Red review that did not run begin
 *  (strategy.ts, strategy-execution.ts, red-team.ts, red-team-routing.ts). */
const RED_REVIEW_FAILURE_PREFIXES = [
  "Red Team review unavailable",
  "The final broker-adjusted size could not be re-reviewed by Red",
  "Final-size Red Team review threw unexpectedly",
  "⚠ RED TEAM FAILED"
];
/**
 * A failure segment: one of the prefixes, up to the next ` | ` separator or line end.  The bare
 * replacement text itself ("Red Team review unavailable." with no detail after it) is not one, so
 * a second pass never eats what follows it.
 */
const RED_REVIEW_FAILURE_SEGMENT =
  /(?:Red Team review unavailable(?=\s*[(—:-])|The final broker-adjusted size could not be re-reviewed by Red|Final-size Red Team review threw unexpectedly|⚠ RED TEAM FAILED)[^|\n]*?(?=\s*(?:\||\n|$))/g;
const RED_REVIEW_UNAVAILABLE_REPEATS = new RegExp(
  `${RED_REVIEW_UNAVAILABLE_TEXT}(?:\\s*\\|\\s*${RED_REVIEW_UNAVAILABLE_TEXT})+`,
  "g"
);

/** True when a stored reason is one of the app's own "the Red review did not run" strings. */
export function isRedReviewFailureReason(reason: string | null | undefined): boolean {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  return RED_REVIEW_FAILURE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * The failure texts one decision stores, longest first: every policy reason that is a Red failure
 * string, the recorded `adversaryUnavailableReason`, and the verdict's own `reason` when the review
 * was unavailable (that one need not start with a known prefix: "Malformed response returned from
 * LLM API.").  Longest first, so a reason that CONTAINS the verdict's text is replaced whole.
 */
export function redReviewFailureTexts(input: {
  verdict?: TradeProposal["redTeamVerdict"] | null;
  policyDecision?: { reasons?: readonly string[] | null; adversaryUnavailableReason?: string | null } | null;
}): string[] {
  const texts = new Set<string>();
  for (const reason of input.policyDecision?.reasons ?? []) {
    if (isRedReviewFailureReason(reason)) texts.add(reason.trim());
  }
  const recorded = input.policyDecision?.adversaryUnavailableReason;
  if (typeof recorded === "string" && recorded.trim()) texts.add(recorded.trim());
  const verdict = input.verdict && typeof input.verdict === "object" ? input.verdict : undefined;
  if (verdict?.available === false && typeof verdict.reason === "string" && verdict.reason.trim()) {
    texts.add(verdict.reason.trim());
  }
  return [...texts].sort((a, b) => b.length - a.length);
}

/**
 * Replace a Red review's failure text with RED_REVIEW_UNAVAILABLE_TEXT.  The decision's own stored
 * failure texts (`redReviewFailureTexts`) are replaced exactly, wherever they sit; then any segment
 * that starts with one of the app's failure prefixes is replaced up to the next ` | ` separator or
 * line end, which also cleans text written before this rule (old vectors read back for a card).
 * Repeated tokens collapse to one.
 */
export function scrubRedReviewFailureText(text: string, failures: readonly string[] = []): string {
  let out = text;
  for (const failure of failures) {
    if (failure) out = out.split(failure).join(RED_REVIEW_UNAVAILABLE_TEXT);
  }
  return out.replace(RED_REVIEW_FAILURE_SEGMENT, RED_REVIEW_UNAVAILABLE_TEXT).replace(RED_REVIEW_UNAVAILABLE_REPEATS, RED_REVIEW_UNAVAILABLE_TEXT);
}

/**
 * What the stored review flags PROVE about how Red's verdict was handled (ST-4692,
 * decision-memory-2).  Each flag is positive evidence only; an absent record is `false`.
 *  - agentOverride: the proposer attached an override thesis to Red's rejection (`overridden`).
 *    It is a request, not proof that anyone applied it.
 *  - ownerOverride: the owner approved past Red's verdict (`humanOverrideApplied`, or a final-size
 *    review the owner consented to).
 *  - halfNotApplied: Red asked for half size but the order went to the owner at FULL size.
 */
export interface RedReviewFlags {
  agentOverride: boolean;
  ownerOverride: boolean;
  halfNotApplied: boolean;
}

export function redReviewFlags(input: {
  verdict?: TradeProposal["redTeamVerdict"] | null;
  /** The proposal or decision rationale (carries HALF_SIZE_UNPLACEABLE_MARKER). */
  rationale?: string | null;
  /** Already known from a source that read the marker itself (an SQL `instr`). */
  halfUnplaceable?: boolean;
  /** Owner consent recorded outside the verdict (ledger `human_override`, final-size review). */
  ownerOverride?: boolean;
  /** The verdict already resolved from another source (the ledger); defaults to `verdict`'s. */
  redVerdict?: DecisionRedVerdict;
}): RedReviewFlags {
  const verdict = input.verdict && typeof input.verdict === "object" ? input.verdict : undefined;
  const ownerOverride = verdict?.humanOverrideApplied === true || input.ownerOverride === true;
  const halfMarker =
    input.halfUnplaceable === true ||
    (typeof input.rationale === "string" && input.rationale.includes(HALF_SIZE_UNPLACEABLE_MARKER));
  const half = (input.redVerdict ?? decisionRedVerdict(verdict)) === "approve-at-half";
  return {
    agentOverride: verdict?.overridden === true,
    ownerOverride,
    // An owner consent on a half verdict is always a consent to FULL size: the final-size review
    // asks the owner only when the haircut cannot be executed (strategy-execution.ts).
    halfNotApplied: half && (halfMarker || ownerOverride)
  };
}

/** The flags as vector metadata: only the true ones, so a document stays small. */
export function redReviewMetadata(flags: RedReviewFlags): Record<string, true> {
  return {
    ...(flags.agentOverride ? { red_agent_override: true as const } : {}),
    ...(flags.ownerOverride ? { red_owner_override: true as const } : {}),
    ...(flags.halfNotApplied ? { red_half_not_applied: true as const } : {})
  };
}

/**
 * The one-line "what happened to this idea" label a prompt card shows.  Without it a vetoed case
 * read exactly like an executed one, and a half veto was invisible (ST-4692).
 * Returns undefined when nothing reliable is known, so a card never guesses.
 *
 * It says only what the stored flags prove (decision-memory-2): a half verdict is "HALF SIZE" only
 * when nothing records that the haircut was skipped; an executed Red rejection names the owner
 * only when the owner's own override is recorded; an overridden rejection that did not trade is
 * not called a veto, because the veto is not what stopped it.  An executed idea whose review was
 * unavailable says so (decision-memory-3).
 */
export function decisionActionLabel(input: {
  executed?: boolean;
  finalAction?: string | null;
  redVerdict?: DecisionRedVerdict;
  agentOverride?: boolean;
  ownerOverride?: boolean;
  halfNotApplied?: boolean;
}): string | undefined {
  const action = finalActionToken(input.finalAction);
  const verdict = input.redVerdict;
  const executed = input.executed === true || action === "FILLED";
  const halfAsked = verdict === "approve-at-half";
  const fullDespiteHalf = halfAsked && (input.halfNotApplied === true || input.ownerOverride === true);
  const overriddenReject = verdict === "reject" && (input.agentOverride === true || input.ownerOverride === true);
  if (executed) {
    if (fullDespiteHalf) return "EXECUTED AT FULL SIZE (Red asked for half; owner approved full size)";
    if (halfAsked) return "HALF SIZE (Red halved it)";
    if (verdict === "reject") {
      return input.ownerOverride === true
        ? "EXECUTED (owner approved it over a Red veto)"
        : "EXECUTED (Red rejected it; an override was applied)";
    }
    if (verdict === "unavailable") return "EXECUTED (Red review unavailable)";
    return "EXECUTED";
  }
  const inFlight = action === "PLACED" || action === "PLACING" || action === "PAPER";
  if (verdict === "reject" && !inFlight && !overriddenReject) return "VETOED BY RED (not traded)";
  const note = fullDespiteHalf
    ? "; Red had asked for half"
    : halfAsked
      ? "; Red had halved it"
      : verdict === "reject"
        ? "; Red had rejected it"
        : verdict === "unavailable"
          ? "; Red review unavailable"
          : "";
  switch (action) {
    case "PLACED":
    case "PLACING":
    case "PAPER":
      if (fullDespiteHalf) return "PLACED AT FULL SIZE (Red asked for half; owner approved full size)";
      return halfAsked ? "PLACED AT HALF SIZE (Red halved it)" : `PLACED (order sent, fill not confirmed${note})`;
    case "BLOCKED":
      return `BLOCKED (not traded${note})`;
    case "REJECTED_BY_RED_TEAM":
      return "VETOED BY RED (not traded)";
    case "REJECTED":
      return `REJECTED (not traded${note})`;
    case "REJECTED_BY_BROKER":
      return `REJECTED BY BROKER (not traded${note})`;
    case "NOT_PLACED":
    case "PLACING_FAILED":
      return `NOT PLACED (not traded${note})`;
    case "EXPIRED":
      return `EXPIRED (not traded${note})`;
    case "WITHDRAWN":
      return `WITHDRAWN (not traded${note})`;
    case "PROPOSED":
    case "PLANNED":
      return `PROPOSED (not traded yet${note})`;
    case "ERROR":
    case "FAILED":
      return `ERROR (not traded${note})`;
    default:
      return undefined;
  }
}

/**
 * What the outcome's OWN measurement says it was measured from (ST-4692, decision-memory-x1):
 * `fill` when it carries a realized P&L or a horizon row priced from a fill, `counterfactual` when
 * a horizon row was priced from a reference price (or the decision day's close), undefined when
 * the outcome records neither (legacy rows).  Same test the decision ledger applies.
 */
export function outcomeEvidenceBasis(
  outcome: { pnlUsd?: unknown; outcomes?: unknown } | null | undefined
): DecisionOutcomeBasis | undefined {
  if (!outcome || typeof outcome !== "object") return undefined;
  if (typeof outcome.pnlUsd === "number" && Number.isFinite(outcome.pnlUsd)) return "fill";
  const rows = Array.isArray(outcome.outcomes) ? outcome.outcomes : [];
  const bases = rows
    .map((row) => (row && typeof row === "object" ? (row as { priceBasis?: unknown }).priceBasis : undefined))
    .filter((basis): basis is string => typeof basis === "string" && basis.trim() !== "");
  if (bases.some((basis) => basis.startsWith("fill"))) return "fill";
  return bases.length > 0 ? "counterfactual" : undefined;
}

/**
 * Outcome basis for a decision case.  The outcome's own measurement decides (a decision that
 * filled AFTER it was measured from its reference price still has a counterfactual number, and
 * must never be shown as realized); only when the outcome records nothing does the status decide:
 * placed / filled decisions measure a real position.
 */
export function decisionOutcomeBasis(
  status: string | null | undefined,
  outcome?: { pnlUsd?: unknown; outcomes?: unknown } | null
): DecisionOutcomeBasis {
  const measured = outcomeEvidenceBasis(outcome);
  if (measured) return measured;
  const action = finalActionToken(status);
  return action === "PLACED" || action === "FILLED" ? "fill" : "counterfactual";
}
