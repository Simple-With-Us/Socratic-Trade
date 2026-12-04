// model-decision-ledger.ts — permanent per-decision model record (ST-4692).
//
// Owner intent: store permanently the model + its options + the decision / recommendation + the
// eventual market outcome, for trades that were recommended AND for ideas the Red Team fully or
// half vetoed.  One row per proposal (id = the proposal id) in `model_decision_ledger`
// (migration 111, src/lib/db.ts).  The row is a derived projection of trade_proposals,
// socratic_decisions and matured skipped_candidate_counterfactuals; it is kept as its own table
// so class statistics do not re-parse proposal JSON on every request and so the record survives
// a purged source row.  Nothing here ever deletes: account erasure is the only removal
// (DELETE_TABLES_BY_USER_ID in account-deletion.ts).
//
// This file is the CONTRACT shared by the ledger sync, the class statistics and the stats API:
// the row shape, the column names and the row mappers.  Client code may import the TYPES only
// (`import type`): this module opens the database.
//
// Permanence (ST-4692): READING never joins another table, because a disconnected broker
// account's proposals, fills, runs and counterfactuals are purged (purgeConnectedAccount) while
// this table stays.  Only the SYNC reads the source tables, and it tolerates any of them missing.
import "server-only";
import { getDb, getMaturedSkippedCounterfactualByRunSymbol, getSkippedCounterfactualByRunSymbol } from "./db";
import { isAppRuleWrittenIdea } from "./decision-memory-facts";
import { isRecord } from "./is-record";
import { isModelRotationSentinel } from "./llm-reasoning";
import { modelClassIdFor } from "./model-classes";
import { canonicalModelId } from "./model-identity";
import { ROTATION_SELECTION_MAX_ID_LENGTH, setMemberModelId } from "./model-rotation-selection";
import { normalizeSymbol } from "./money";
import { pickHeadlineAlpha } from "./outcome-horizons";
import {
  SEAT_NOTE_LIST_MAX,
  SEAT_NOTE_MODEL_MAX,
  SEAT_NOTE_REASON_MAX,
  type ModelSeatUnavailableReason,
  type ModelSelectionMode,
  type ModelServedFrom,
  type ModelSkipNote,
  type SeatModelSelection,
  type SocraticOutcomeHorizonRow
} from "./types";

/** The Red Team's verdict on the proposal.  `unavailable`: the Red chain could not answer
 *  (`redTeamVerdict.available === false`).  `not-reviewed`: the proposal carries no verdict. */
export type ModelDecisionRedVerdict = "approve" | "approve-at-half" | "reject" | "unavailable" | "not-reviewed";

/**
 * How the row's proposer was established (ST-4692, amendment A).
 *   - `recorded`: the model ids were stamped on the proposal.
 *   - `inferred`: recovered for an old proposal from the run's usage rows (exactly one candidate
 *     model), never guessed.
 *   - `manual`: the owner staged the proposal (run id starts with `mobile:` or `chat:`).  No
 *     model proposed it, so stats show it in a separate Manual bucket, never as a model.
 *   - `system`: the app's own rules wrote the proposal (a protective Risk-Exit, a funding sell, a
 *     synthetic stop; see `isAppRuleWrittenIdea`).  No model proposed it either, and nothing is
 *     missing: it is counted apart as App Rules, never as a model and never as a data gap.
 *   - `unknown`: a model proposed it, but none was recorded and none could be inferred.  This is
 *     the only value that means missing data.
 */
export type ModelDecisionAttribution = "recorded" | "inferred" | "manual" | "system" | "unknown";

export interface ModelDecisionLedgerRow {
  /** The proposal id (trade_proposals.id). */
  id: string;
  userId: string;
  connectedAccountId: string | null;
  /** "paper" | "live" (from the proposal's execution mode), null when unknown. */
  accountEnvironment: string | null;
  runId: string | null;
  /** When the proposal was created (ISO-8601).  Stats windows filter on this. */
  decidedAt: string;
  symbol: string;
  side: string;
  /** "equity" unless the proposal carries an option marker. */
  instrument: string;
  orderType: string | null;
  /** The assigned thesis tag, and the tag the model itself proposed when the scorer overrode it. */
  thesisTag: string | null;
  proposedThesisTag: string | null;
  regime: string | null;
  confidence: number | null;
  notional: number | null;
  promptVersion: string | null;
  /** Green (proposer): the id as recorded, its canonical id, its class, the effort it ran at. */
  greenModel: string | null;
  greenModelCanonical: string | null;
  greenClass: string | null;
  greenEffort: string | null;
  greenSelection: SeatModelSelection | null;
  /** Red (reviewer): same four facts. */
  redModel: string | null;
  redModelCanonical: string | null;
  redClass: string | null;
  redEffort: string | null;
  redSelection: SeatModelSelection | null;
  redVerdict: ModelDecisionRedVerdict;
  redTrigger: string | null;
  /** The OWNER approved past Red's verdict (`redTeamVerdict.humanOverrideApplied`).  The agent's
   *  own override request (`overridden`) is not stored here: it proves nothing was applied. */
  humanOverride: boolean;
  proposalStatus: string;
  /** A real position exists: the proposal filled, or (while the order may still be working) its
   *  outcome was measured from a fill.  Never true for a status that ended without a fill. */
  executed: boolean;
  /** How to read the outcome fields.  `fill`: the real position's result.  `counterfactual`: what
   *  the idea would have done (an unexecuted idea, or an executed one whose outcome was measured
   *  from the reference price before its order filled).  null: nothing to grade (an order still
   *  working, an expired or withdrawn card with no hindsight on file).  See the reading guide above
   *  `projectProposal`. */
  outcomeBasis: "fill" | "counterfactual" | null;
  outcomeStatus: string | null;
  returnPct: number | null;
  alphaPct: number | null;
  pnlUsd: number | null;
  /** Horizon returns and benchmark excess, percent. */
  ret15m: number | null;
  ret1h: number | null;
  ret1d: number | null;
  ret1w: number | null;
  excess1d: number | null;
  excess1w: number | null;
  /** 5-trading-day counterfactual return, side-signed so positive means the idea made money. */
  cfReturn5d: number | null;
  cfStatus: string | null;
  outcomeMeasuredAt: string | null;
  /** See ModelDecisionAttribution.  `manual`, `system` and `unknown` rows carry no proposer to
   *  credit. */
  attribution: ModelDecisionAttribution;
  firstRecordedAt: string;
  updatedAt: string;
}

export const MODEL_DECISION_LEDGER_TABLE = "model_decision_ledger";

/** Field -> column, in table order.  `satisfies` keeps this in lockstep with the row type: a
 *  field added to ModelDecisionLedgerRow without a column here is a compile error. */
export const MODEL_DECISION_LEDGER_COLUMNS = {
  id: "id",
  userId: "user_id",
  connectedAccountId: "connected_account_id",
  accountEnvironment: "account_environment",
  runId: "run_id",
  decidedAt: "decided_at",
  symbol: "symbol",
  side: "side",
  instrument: "instrument",
  orderType: "order_type",
  thesisTag: "thesis_tag",
  proposedThesisTag: "proposed_thesis_tag",
  regime: "regime",
  confidence: "confidence",
  notional: "notional",
  promptVersion: "prompt_version",
  greenModel: "green_model",
  greenModelCanonical: "green_model_canonical",
  greenClass: "green_class",
  greenEffort: "green_effort",
  greenSelection: "green_selection",
  redModel: "red_model",
  redModelCanonical: "red_model_canonical",
  redClass: "red_class",
  redEffort: "red_effort",
  redSelection: "red_selection",
  redVerdict: "red_verdict",
  redTrigger: "red_trigger",
  humanOverride: "human_override",
  proposalStatus: "proposal_status",
  executed: "executed",
  outcomeBasis: "outcome_basis",
  outcomeStatus: "outcome_status",
  returnPct: "return_pct",
  alphaPct: "alpha_pct",
  pnlUsd: "pnl_usd",
  ret15m: "ret_15m",
  ret1h: "ret_1h",
  ret1d: "ret_1d",
  ret1w: "ret_1w",
  excess1d: "excess_1d",
  excess1w: "excess_1w",
  cfReturn5d: "cf_return_5d",
  cfStatus: "cf_status",
  outcomeMeasuredAt: "outcome_measured_at",
  attribution: "attribution",
  firstRecordedAt: "first_recorded_at",
  updatedAt: "updated_at"
} as const satisfies Record<keyof ModelDecisionLedgerRow, string>;

export type ModelDecisionLedgerColumn = (typeof MODEL_DECISION_LEDGER_COLUMNS)[keyof ModelDecisionLedgerRow];
export type ModelDecisionLedgerDbValue = string | number | null;
export type ModelDecisionLedgerDbRow = Record<ModelDecisionLedgerColumn, ModelDecisionLedgerDbValue>;

const RED_VERDICTS: readonly ModelDecisionRedVerdict[] = ["approve", "approve-at-half", "reject", "unavailable", "not-reviewed"];
/** Every attribution value, in the order a split is printed. */
export const MODEL_DECISION_ATTRIBUTIONS: readonly ModelDecisionAttribution[] = ["recorded", "inferred", "manual", "system", "unknown"];
const ATTRIBUTIONS = MODEL_DECISION_ATTRIBUTIONS;

function emptyAttributionCounts(): Record<ModelDecisionAttribution, number> {
  return { recorded: 0, inferred: 0, manual: 0, system: 0, unknown: 0 };
}

const ATTRIBUTION_SPLIT_LABELS: Record<ModelDecisionAttribution, string> = {
  recorded: "recorded",
  inferred: "inferred",
  manual: "manual",
  // Named for what it is, so an operator does not read rule-written trades as a system fault.
  system: "app rules",
  unknown: "unknown"
};

/** An attribution split as one line, e.g. `recorded 1200, inferred 144, manual 12, app rules 48,
 *  unknown 6` (the backfill script's report).  Only `unknown` is missing data. */
export function describeModelDecisionAttributionSplit(split: Partial<Record<ModelDecisionAttribution, number>>): string {
  return MODEL_DECISION_ATTRIBUTIONS.map((key) => `${ATTRIBUTION_SPLIT_LABELS[key]} ${split[key] ?? 0}`).join(", ");
}
const SELECTION_MODES: readonly ModelSelectionMode[] = ["single", "set-random", "set-thin-history"];
/** Same cap as a saved rotation set (model-rotation-selection.ts). */
const SELECTION_SET_MAX = 40;
/** Every reason a seat can be unavailable.  A Record over the union, so a new reason fails the
 *  type check here until the ledger knows it. */
const SEAT_UNAVAILABLE_REASONS: Record<ModelSeatUnavailableReason, true> = {
  only_proposer: true,
  others_unservable: true,
  no_servable_member: true,
  no_eligible_model: true
};
/** Cap on the seat-unavailable sentence kept on the ledger.  The longest real one lists every entry
 *  of a stored set (at most 40, each id at most 64 characters, each with a reason of at most 34),
 *  since owner ruling 7 (Dec 2, 2026) every named fallback that could not start either (the named
 *  list holds at most 40 entries too), plus three fixed sentences: about 8,500 characters.  9,000
 *  keeps every real message whole and bounds a malformed one, which is cut with an ellipsis rather
 *  than dropped. */
const SEAT_UNAVAILABLE_MESSAGE_MAX = 9000;

/** A stamped list of set members (or demoted members) as the permanent ledger keeps it: strings
 *  only, trimmed, blanks dropped, an entry whose model id (marker excluded) is longer than a saved
 *  set allows dropped, at most `max` entries.  The run stamps ids that already pass these rules, so
 *  this only bounds a malformed or older stamp.  `cut` says it dropped a real model id (one too
 *  long) or cut the list at its cap, so the receipt records `setTruncated` (owner, Dec 2, 2026:
 *  "never silently ignore anything").  A value that is not a model id at all (a number, a null, a
 *  blank) carries no model, so dropping it is not a cut. */
function boundedModelIdList(value: unknown, max: number = SELECTION_SET_MAX): { list: string[]; cut: boolean } {
  if (!Array.isArray(value)) return { list: [], cut: false };
  const out: string[] = [];
  let cut = false;
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const modelId = setMemberModelId(trimmed);
    if (!modelId || modelId.length > ROTATION_SELECTION_MAX_ID_LENGTH) {
      cut = true;
      continue;
    }
    if (out.length >= max) {
      cut = true;
      break;
    }
    out.push(trimmed);
  }
  return { list: out, cut };
}

/** Bound a text to `max` characters, cutting with an ellipsis. */
function cutTo(text: string, max: number): { text: string; cut: boolean } {
  return text.length > max ? { text: `${text.slice(0, max - 1)}…`, cut: true } : { text, cut: false };
}

/** A stamped list of skip notes (`{ model, reason }`) as the ledger keeps it: well-formed notes
 *  only, the model cut to `SEAT_NOTE_MODEL_MAX` characters and the reason to `SEAT_NOTE_REASON_MAX`,
 *  at most `SEAT_NOTE_LIST_MAX` notes.  `cut` says it cut a note's text or the list at its cap (a
 *  malformed entry with no model or reason carries nothing, so dropping it is not a cut). */
function boundedSkipNoteList(value: unknown): { list: ModelSkipNote[]; cut: boolean } {
  if (!Array.isArray(value)) return { list: [], cut: false };
  const out: ModelSkipNote[] = [];
  let cut = false;
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const source = entry as Record<string, unknown>;
    const model = typeof source.model === "string" ? source.model.trim() : "";
    const reason = typeof source.reason === "string" ? source.reason.trim() : "";
    if (!model || !reason) continue;
    if (out.length >= SEAT_NOTE_LIST_MAX) {
      cut = true;
      break;
    }
    const boundedModel = cutTo(model, SEAT_NOTE_MODEL_MAX);
    const boundedReason = cutTo(reason, SEAT_NOTE_REASON_MAX);
    cut = cut || boundedModel.cut || boundedReason.cut;
    out.push({ model: boundedModel.text, reason: boundedReason.text });
  }
  return { list: out, cut };
}

/** A stamped list of plain model ids for a note field (`coolingMembers`): each cut to
 *  `SEAT_NOTE_MODEL_MAX` characters, at most `SEAT_NOTE_LIST_MAX`. */
function boundedNoteIdList(value: unknown): { list: string[]; cut: boolean } {
  if (!Array.isArray(value)) return { list: [], cut: false };
  const out: string[] = [];
  let cut = false;
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    if (out.length >= SEAT_NOTE_LIST_MAX) {
      cut = true;
      break;
    }
    const bounded = cutTo(entry.trim(), SEAT_NOTE_MODEL_MAX);
    cut = cut || bounded.cut;
    out.push(bounded.text);
  }
  return { list: out, cut };
}

const SERVED_FROM_VALUES: readonly ModelServedFrom[] = ["chosen", "named-fallback"];

function seatUnavailableOrNull(value: unknown): SeatModelSelection["unavailable"] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const reason = typeof source.reason === "string" && Object.hasOwn(SEAT_UNAVAILABLE_REASONS, source.reason) ? (source.reason as ModelSeatUnavailableReason) : null;
  const message = typeof source.message === "string" ? source.message.trim() : "";
  if (!reason || !message) return null;
  return {
    reason,
    message: message.length > SEAT_UNAVAILABLE_MESSAGE_MAX ? `${message.slice(0, SEAT_UNAVAILABLE_MESSAGE_MAX - 1)}…` : message
  };
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Normalise a seat-selection receipt read from proposal JSON or from the ledger column.  Returns
 * null for anything that is not a well-formed receipt, so a malformed stamp is never presented
 * as a real selection.  Accepts the parsed object or its JSON text.
 */
export function normalizeSeatModelSelection(value: unknown): SeatModelSelection | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    if (!raw.trim()) return null;
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const mode = SELECTION_MODES.find((candidate) => candidate === source.mode);
  if (!mode) return null;
  const selection: SeatModelSelection = { mode };
  let truncated = false;
  const set = boundedModelIdList(source.set);
  truncated = truncated || set.cut;
  if (set.list.length > 0) selection.set = set.list;
  const effort = textOrNull(source.effort);
  if (effort) selection.effort = effort;
  const failoverFrom = textOrNull(source.failoverFrom);
  if (failoverFrom) selection.failoverFrom = failoverFrom;
  const attempt = numberOrNull(source.attempt);
  if (attempt !== null && attempt >= 1) selection.attempt = Math.round(attempt);
  // ST-4692 review (wave 1 handoff): the newer seat receipt fields, so the ledger keeps whether a
  // pick came from the owner's own set (false: drawn from every offered model), whether Red reviewed
  // under the owner's explicit same-model pairing (D1), which members were demoted for failing (D5),
  // and why a seat had no model.  Each is kept only in its exact shape; anything else is dropped.
  if (typeof source.ownerSet === "boolean") selection.ownerSet = source.ownerSet;
  if (source.ownerExplicitSameModel === true) selection.ownerExplicitSameModel = true;
  if (source.sameModelFallback === true) selection.sameModelFallback = true;
  const demoted = boundedModelIdList(source.demotedForFailures);
  truncated = truncated || demoted.cut;
  if (demoted.list.length > 0) selection.demotedForFailures = demoted.list;
  const unavailable = seatUnavailableOrNull(source.unavailable);
  if (unavailable) selection.unavailable = unavailable;
  // ST-4692 (owner ruling 7 and "never silently ignore anything", Dec 2, 2026): which kind of model
  // served, and the run-time notes of the draw and the chain, each bounded like the stamp.
  const servedFrom = SERVED_FROM_VALUES.find((candidate) => candidate === source.servedFrom);
  if (servedFrom) selection.servedFrom = servedFrom;
  const unservable = boundedSkipNoteList(source.unservableMembers);
  truncated = truncated || unservable.cut;
  if (unservable.list.length > 0) selection.unservableMembers = unservable.list;
  const cooling = boundedNoteIdList(source.coolingMembers);
  truncated = truncated || cooling.cut;
  if (cooling.list.length > 0) selection.coolingMembers = cooling.list;
  if (source.coolingFailOpen === true) selection.coolingFailOpen = true;
  if (source.historyUnavailable === true) selection.historyUnavailable = true;
  const skippedFallbacks = boundedSkipNoteList(source.skippedFallbacks);
  truncated = truncated || skippedFallbacks.cut;
  if (skippedFallbacks.list.length > 0) selection.skippedFallbacks = skippedFallbacks.list;
  if (source.setTruncated === true || truncated) selection.setTruncated = true;
  return selection;
}

/** Map one `model_decision_ledger` row (snake_case columns) to the typed record. */
export function modelDecisionLedgerRowFromDb(row: Record<string, unknown>): ModelDecisionLedgerRow {
  const columns = MODEL_DECISION_LEDGER_COLUMNS;
  const text = (field: keyof ModelDecisionLedgerRow) => textOrNull(row[columns[field]]);
  const num = (field: keyof ModelDecisionLedgerRow) => numberOrNull(row[columns[field]]);
  const flag = (field: keyof ModelDecisionLedgerRow) => Number(row[columns[field]]) === 1;
  const redVerdict = RED_VERDICTS.find((verdict) => verdict === row[columns.redVerdict]) ?? "not-reviewed";
  const basis = row[columns.outcomeBasis];
  return {
    id: String(row[columns.id] ?? ""),
    userId: String(row[columns.userId] ?? ""),
    connectedAccountId: text("connectedAccountId"),
    accountEnvironment: text("accountEnvironment"),
    runId: text("runId"),
    decidedAt: String(row[columns.decidedAt] ?? ""),
    symbol: String(row[columns.symbol] ?? ""),
    side: String(row[columns.side] ?? ""),
    instrument: text("instrument") ?? "equity",
    orderType: text("orderType"),
    thesisTag: text("thesisTag"),
    proposedThesisTag: text("proposedThesisTag"),
    regime: text("regime"),
    confidence: num("confidence"),
    notional: num("notional"),
    promptVersion: text("promptVersion"),
    greenModel: text("greenModel"),
    greenModelCanonical: text("greenModelCanonical"),
    greenClass: text("greenClass"),
    greenEffort: text("greenEffort"),
    greenSelection: normalizeSeatModelSelection(row[columns.greenSelection]),
    redModel: text("redModel"),
    redModelCanonical: text("redModelCanonical"),
    redClass: text("redClass"),
    redEffort: text("redEffort"),
    redSelection: normalizeSeatModelSelection(row[columns.redSelection]),
    redVerdict,
    redTrigger: text("redTrigger"),
    humanOverride: flag("humanOverride"),
    proposalStatus: String(row[columns.proposalStatus] ?? ""),
    executed: flag("executed"),
    outcomeBasis: basis === "fill" || basis === "counterfactual" ? basis : null,
    outcomeStatus: text("outcomeStatus"),
    returnPct: num("returnPct"),
    alphaPct: num("alphaPct"),
    pnlUsd: num("pnlUsd"),
    ret15m: num("ret15m"),
    ret1h: num("ret1h"),
    ret1d: num("ret1d"),
    ret1w: num("ret1w"),
    excess1d: num("excess1d"),
    excess1w: num("excess1w"),
    cfReturn5d: num("cfReturn5d"),
    cfStatus: text("cfStatus"),
    outcomeMeasuredAt: text("outcomeMeasuredAt"),
    // An unrecognised stored value is `unknown`, never `recorded`: reading an owner-staged or
    // unattributed row back as a model's recorded decision would credit a model that made none.
    attribution: ATTRIBUTIONS.find((value) => value === row[columns.attribution]) ?? "unknown",
    firstRecordedAt: String(row[columns.firstRecordedAt] ?? ""),
    updatedAt: String(row[columns.updatedAt] ?? "")
  };
}

/** Map the typed record to bindable column values (booleans to 0 / 1, selections to JSON). */
export function modelDecisionLedgerRowToDb(row: ModelDecisionLedgerRow): ModelDecisionLedgerDbRow {
  const out = {} as ModelDecisionLedgerDbRow;
  for (const field of Object.keys(MODEL_DECISION_LEDGER_COLUMNS) as Array<keyof ModelDecisionLedgerRow>) {
    const value = row[field];
    const column = MODEL_DECISION_LEDGER_COLUMNS[field];
    if (typeof value === "boolean") out[column] = value ? 1 : 0;
    else if (value !== null && typeof value === "object") out[column] = JSON.stringify(value);
    else if (typeof value === "number") out[column] = Number.isFinite(value) ? value : null;
    else out[column] = value ?? null;
  }
  return out;
}

// ── Sync: project trade_proposals + outcomes into the ledger (ST-4692) ─────────────────────────

export interface ModelDecisionLedgerSyncResult {
  /** Source proposals read and projected this pass. */
  scanned: number;
  inserted: number;
  /** Existing rows whose projection changed (unchanged rows are never rewritten). */
  updated: number;
}

type LedgerDb = ReturnType<typeof getDb>;

/** Proposals read and written per transaction. */
const SYNC_BATCH_SIZE = 300;
const DAY_MS = 86_400_000;
/** How long after the decision the pass re-reads a proposal that is still in flight (awaiting
 *  approval, order working), whose JSON a re-review or reprice can rewrite without moving its
 *  status.  It bounds ONLY that rule: a first outcome or a counterfactual is watched at any age,
 *  because the counterfactual queue can run more than 60 days behind (ST-4692 review,
 *  ledger-engine-1: a quarter of production's matured veto counterfactuals took longer). */
const NON_FINAL_RESCAN_DAYS = 60;
/**
 * Proposal statuses under which an order may still be working, or the card still awaits approval
 * (`paper` is the legacy name of `placed`).  Nothing about such an idea is final: it is not a
 * counterfactual (an order may still trade) and not a position (none filled yet), so the ledger
 * records no outcome for it until the status moves (ST-4692 review, ledger-engine-5), and a
 * fill-basis outcome marks it executed only while the status is one of these (ledger-engine-x1).
 */
const WORKING_STATUSES = ["proposed", "placing", "placed", "paper"] as const;
const WORKING_STATUS_SET: ReadonlySet<string> = new Set(WORKING_STATUSES);
const WORKING_STATUSES_SQL = WORKING_STATUSES.map((status) => `'${status}'`).join(", ");
/** Attribution recovery window around a run: usage rows are written when the call returns, so the
 *  window opens a little before the run row and closes two minutes after it finished. */
const INFERENCE_LEAD_MS = 5_000;
const INFERENCE_TAIL_MS = 120_000;
/** Owner-staged proposals (amendment A): phone cards and promoted chat drafts.  No model proposed
 *  them, so they are never attributed to one, not even by inference. */
const MANUAL_RUN_ID_PREFIXES = ["mobile:", "chat:"] as const;
const MANUAL_THESIS_TAGS: ReadonlySet<string> = new Set(["Manual-Phone", "Manual-Chat"]);
/** Thesis tags the app's own rules write inside a strategy run (protective exits, funding sells,
 *  synthetic stops).  Such a proposal sits in a run whose usage rows name the Green model, so
 *  inference would credit that model with a trade it never proposed: a proposal with one of
 *  these tags is never inferred.  Whether a rule really wrote it (attribution `system`) is decided
 *  by `isAppRuleWrittenIdea`, because a model may also tag its own sell `Risk-Exit`. */
const APP_AUTHORED_THESIS_TAGS: ReadonlySet<string> = new Set(["Risk-Exit", "Sell-to-Fund", "Synthetic Stop"]);
const INFERENCE_CONTEXTS = { green: ["strategy"], red: ["red-team", "strategy-bear"] } as const;

/** The proposal JSON fields the ledger reads.  Extracted in SQL (one small array per row) so a
 *  pass never copies whole proposal documents into JS. */
const PROPOSAL_FACT_KEYS = [
  "symbol",
  "side",
  "type",
  "tradeThesisTag",
  "tradeThesisProposedTag",
  "entryMarketRegime",
  "confidenceScore",
  "dollarAmount",
  "proposedByModel",
  "reviewedByModel",
  "redTeamVerdict",
  "modelSelection",
  "occSymbol",
  "assetClass",
  "instrument"
] as const;
type ProposalFacts = Partial<Record<(typeof PROPOSAL_FACT_KEYS)[number], unknown>>;
const PROPOSAL_FACTS_SQL = `json_extract(p.proposal, ${PROPOSAL_FACT_KEYS.map((key) => `'$.${key}'`).join(", ")})`;

interface SourceProposalRow {
  id: string;
  run_id: string | null;
  account_number: string | null;
  created_at: string;
  status: string;
  trade_thesis_tag: string | null;
  entry_market_regime: string | null;
  execution_mode: string | null;
  prompt_version: string | null;
  symbol: string | null;
  estimated_notional: number | null;
  facts: string | null;
}

interface SourceRunRow {
  id: string;
  connected_account_id: string | null;
  started_at: string | null;
  finished_at: string | null;
}

interface SourceDecisionRow {
  id: string;
  proposal_id: string | null;
  connected_account_id: string | null;
  outcome: string | null;
  updated_at: string;
}

interface SourceAccountRow {
  id: string;
  account_number: string | null;
  environment: string | null;
}

type SeatInference = { kind: "model"; model: string } | { kind: "ambiguous" } | { kind: "none" };
const NO_INFERENCE: { green: SeatInference; red: SeatInference } = { green: { kind: "none" }, red: { kind: "none" } };

interface SyncContext {
  db: LedgerDb;
  userId: string;
  full: boolean;
  nowMs: number;
  runs: Map<string, SourceRunRow | null>;
  accounts?: { byId: Map<string, SourceAccountRow>; byNumber: Map<string, SourceAccountRow[]> };
  usageByWindow: Map<string, { green: SeatInference; red: SeatInference }>;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function parseProposalFacts(raw: string | null): ProposalFacts {
  if (!raw) return {};
  try {
    const values = JSON.parse(raw) as unknown;
    if (!Array.isArray(values)) return {};
    const facts: ProposalFacts = {};
    PROPOSAL_FACT_KEYS.forEach((key, index) => {
      if (values[index] !== null && values[index] !== undefined) facts[key] = values[index];
    });
    return facts;
  } catch {
    return {};
  }
}

/** A recorded model id, or null.  The rotation sentinel is a seat value, never a model. */
function recordedModel(value: unknown): string | null {
  const text = textOrNull(value)?.trim() ?? null;
  return text && !isModelRotationSentinel(text) ? text : null;
}

function modelIdentity(model: string | null): { model: string | null; canonical: string | null; classId: string | null } {
  if (!model) return { model: null, canonical: null, classId: null };
  return { model, canonical: canonicalModelId(model) || model, classId: modelClassIdFor(model) || null };
}

/**
 * The verdict the proposal CARRIES.  A proposal can be Red-reviewed more than once (in-run
 * final-size review, approval-time re-review, manual retry) and each review overwrites the last
 * (stampRedTeamResult), so this is the LAST review; earlier ones are not recoverable from the
 * proposal and are not invented here (ST-4692 amendment B).
 */
function redReviewOf(
  verdict: unknown,
  proposalStatus: string
): { verdict: ModelDecisionRedVerdict; model: string | null; trigger: string | null; humanOverride: boolean } {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) {
    // The status alone is a durable record that Red said no (oldest rows carry no verdict object).
    return { verdict: proposalStatus === "rejected_by_red_team" ? "reject" : "not-reviewed", model: null, trigger: null, humanOverride: false };
  }
  const source = verdict as Record<string, unknown>;
  let value: ModelDecisionRedVerdict;
  if (source.available === false) value = "unavailable";
  else if (source.verdict === "approve" || source.verdict === "approve-at-half" || source.verdict === "reject") value = source.verdict;
  // Legacy verdicts carried only `rejected`.
  else if (source.rejected === true) value = "reject";
  else if (source.available === true) value = "approve";
  else value = proposalStatus === "rejected_by_red_team" ? "reject" : "not-reviewed";
  return {
    verdict: value,
    model: recordedModel(source.model),
    trigger: textOrNull(source.trigger),
    // Only the owner's applied override (ST-4692 review, ledger-engine-x3).  `overridden` is the
    // agent's REQUEST to override a Red rejection, set before anything is resolved; types.ts says
    // it must not be used to claim an override applied, so it never makes this permanent fact true.
    humanOverride: source.humanOverrideApplied === true
  };
}

function instrumentOf(facts: ProposalFacts): string {
  const marker = [facts.assetClass, facts.instrument].find((value) => typeof value === "string" && value.trim());
  if (typeof marker === "string" && /option/i.test(marker)) return "option";
  if (typeof facts.occSymbol === "string" && facts.occSymbol.trim()) return "option";
  return "equity";
}

interface OutcomeFacts {
  outcomeStatus: string | null;
  returnPct: number | null;
  alphaPct: number | null;
  pnlUsd: number | null;
  ret15m: number | null;
  ret1h: number | null;
  ret1d: number | null;
  ret1w: number | null;
  excess1d: number | null;
  excess1w: number | null;
  outcomeMeasuredAt: string | null;
}

const EMPTY_OUTCOME_FACTS: OutcomeFacts = {
  outcomeStatus: null,
  returnPct: null,
  alphaPct: null,
  pnlUsd: null,
  ret15m: null,
  ret1h: null,
  ret1d: null,
  ret1w: null,
  excess1d: null,
  excess1w: null,
  outcomeMeasuredAt: null
};

/** Every horizon a stored outcome row can name (SocraticOutcomeHorizon). */
const OUTCOME_HORIZONS: readonly SocraticOutcomeHorizonRow["horizon"][] = ["15m", "1h", "1d", "1w"];

/** The decision's graded outcome (socratic_decisions.outcome JSON), or undefined when none is
 *  written yet.  `fillBasis`: the horizons were measured from a real fill, so the trade executed.
 *  `referenceBasis`: some horizon was measured from a reference price (the idea's hindsight). */
function outcomeFactsOf(raw: string | null): (OutcomeFacts & { fillBasis: boolean; referenceBasis: boolean }) | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  // Kody (ST#5537): checked at run time, never cast.  Every field below is read as `unknown` and
  // type-checked where it is used (textOrNull, numberOrNull, typeof).
  if (!isRecord(parsed)) return undefined;
  const outcome = parsed;
  const status = textOrNull(outcome.status);
  if (!status) return undefined;
  const rows = (Array.isArray(outcome.outcomes) ? outcome.outcomes : []).filter(isRecord);
  const measured = (horizon: SocraticOutcomeHorizonRow["horizon"]) => rows.find((row) => row.horizon === horizon && row.resolution === "ok");
  // The rows the engine's headline picker can choose: a known horizon, resolution "ok" and a
  // finite excess (it requires all three), rebuilt as typed rows so no stored object is cast.
  const alphaRows: SocraticOutcomeHorizonRow[] = rows.flatMap((row) => {
    const horizon = OUTCOME_HORIZONS.find((known) => known === row.horizon);
    const excess = row.spyExcessPct;
    return horizon && row.resolution === "ok" && typeof excess === "number" && Number.isFinite(excess)
      ? [{ horizon, resolution: "ok" as const, spyExcessPct: excess }]
      : [];
  });
  const graded = status === "won" || status === "lost" || status === "flat";
  return {
    outcomeStatus: status,
    returnPct: numberOrNull(outcome.returnPct),
    // The engine stores alphaPct only in alpha grading mode; in raw mode the same headline excess
    // is still on the horizon rows, so read it with the engine's own picker (never recomputed).
    alphaPct: numberOrNull(outcome.alphaPct) ?? (graded ? numberOrNull(pickHeadlineAlpha(alphaRows)?.spyExcessPct) : null),
    pnlUsd: numberOrNull(outcome.pnlUsd),
    ret15m: numberOrNull(measured("15m")?.returnPct),
    ret1h: numberOrNull(measured("1h")?.returnPct),
    ret1d: numberOrNull(measured("1d")?.returnPct),
    ret1w: numberOrNull(measured("1w")?.returnPct),
    excess1d: numberOrNull(measured("1d")?.spyExcessPct),
    excess1w: numberOrNull(measured("1w")?.spyExcessPct),
    outcomeMeasuredAt: textOrNull(outcome.measuredAt),
    fillBasis: typeof outcome.pnlUsd === "number" || rows.some((row) => typeof row.priceBasis === "string" && row.priceBasis.startsWith("fill")),
    referenceBasis: rows.some((row) => typeof row.priceBasis === "string" && row.priceBasis.trim() !== "" && !row.priceBasis.startsWith("fill"))
  };
}

interface CounterfactualFacts {
  cfStatus: string | null;
  cfReturn5d: number | null;
  measuredAt: string | null;
}

/**
 * The skipped-candidate counterfactual for one unexecuted opening, by its (run, symbol) key.
 * Reuses the scorecard's keyed lookups (db-learning.ts) and its one read-time side conversion
 * (performance.ts getRedTeamEfficacy, ST-4653): a row matured for ITS persisted side, a side-less
 * legacy row matured long-signed, so the same side reads as is and the opposite side inverts once.
 * Positive always means the idea would have made money.  The row is the shortest horizon on file
 * (5 trading days by default, COUNTERFACTUAL_HORIZON_DAYS), the same one the scorecard reads.
 */
function counterfactualFor(userId: string, runId: string, symbol: string, side: "buy" | "short"): CounterfactualFacts | undefined {
  const first = getSkippedCounterfactualByRunSymbol(userId, runId, symbol, side);
  if (!first) return undefined;
  const matured = first.status === "matured" ? first : getMaturedSkippedCounterfactualByRunSymbol(userId, runId, symbol, side);
  if (matured && typeof matured.returnPct === "number" && Number.isFinite(matured.returnPct)) {
    const rowSide = matured.side ?? "buy";
    return {
      cfStatus: "matured",
      cfReturn5d: rowSide === side ? matured.returnPct : -matured.returnPct,
      measuredAt: matured.updatedAt
    };
  }
  return { cfStatus: first.status, cfReturn5d: null, measuredAt: null };
}

function loadRuns(ctx: SyncContext, runIds: string[]): void {
  const wanted = Array.from(new Set(runIds)).filter((id) => !ctx.runs.has(id));
  if (wanted.length === 0) return;
  const rows = ctx.db
    .prepare(
      `SELECT id, connected_account_id, started_at, finished_at FROM strategy_runs WHERE user_id = ? AND id IN (${placeholders(wanted.length)})`
    )
    .all(ctx.userId, ...wanted) as SourceRunRow[];
  for (const id of wanted) ctx.runs.set(id, null);
  for (const row of rows) ctx.runs.set(row.id, row);
}

function loadAccounts(ctx: SyncContext): NonNullable<SyncContext["accounts"]> {
  if (ctx.accounts) return ctx.accounts;
  const rows = ctx.db
    .prepare("SELECT id, account_number, environment FROM connected_accounts WHERE user_id = ?")
    .all(ctx.userId) as SourceAccountRow[];
  const byId = new Map<string, SourceAccountRow>();
  const byNumber = new Map<string, SourceAccountRow[]>();
  for (const row of rows) {
    byId.set(row.id, row);
    if (!row.account_number) continue;
    const list = byNumber.get(row.account_number) ?? [];
    list.push(row);
    byNumber.set(row.account_number, list);
  }
  ctx.accounts = { byId, byNumber };
  return ctx.accounts;
}

/** The decision case of each proposal.  When several rows point at one proposal the graded one
 *  wins, then the one whose id is the proposal id (the default), then the most recently touched. */
function loadDecisions(ctx: SyncContext, proposalIds: string[]): Map<string, SourceDecisionRow> {
  const byProposal = new Map<string, SourceDecisionRow>();
  const consider = (proposalId: string, row: SourceDecisionRow) => {
    const current = byProposal.get(proposalId);
    if (!current) {
      byProposal.set(proposalId, row);
      return;
    }
    const rank = (candidate: SourceDecisionRow) => (candidate.outcome ? 2 : 0) + (candidate.id === proposalId ? 1 : 0);
    if (rank(row) > rank(current) || (rank(row) === rank(current) && row.updated_at > current.updated_at)) byProposal.set(proposalId, row);
  };
  const columns = "id, proposal_id, connected_account_id, outcome, updated_at";
  const linked = ctx.db
    .prepare(`SELECT ${columns} FROM socratic_decisions WHERE user_id = ? AND proposal_id IN (${placeholders(proposalIds.length)})`)
    .all(ctx.userId, ...proposalIds) as SourceDecisionRow[];
  for (const row of linked) if (row.proposal_id) consider(row.proposal_id, row);
  // Oldest cases: the id IS the proposal id and proposal_id was never written.
  const unlinked = proposalIds.filter((id) => !byProposal.has(id));
  if (unlinked.length > 0) {
    const byId = ctx.db
      .prepare(`SELECT ${columns} FROM socratic_decisions WHERE user_id = ? AND proposal_id IS NULL AND id IN (${placeholders(unlinked.length)})`)
      .all(ctx.userId, ...unlinked) as SourceDecisionRow[];
    for (const row of byId) consider(row.id, row);
  }
  return byProposal;
}

/**
 * Attribution recovery for history written before the model ids were stamped on proposals: the
 * user's usage rows inside the run's window.  A seat is recovered only when those rows name
 * exactly ONE canonical model; two or more is `ambiguous` and is never guessed.  Rows recorded for
 * a different connected account are left out, so another account's concurrent run can neither
 * create a false single match nor hide a real one.
 */
function inferSeatModels(ctx: SyncContext, run: SourceRunRow | null | undefined, proposalCreatedAt: string): { green: SeatInference; red: SeatInference } {
  if (!run?.started_at) return NO_INFERENCE;
  const startMs = Date.parse(run.started_at) - INFERENCE_LEAD_MS;
  const endMs = Date.parse(run.finished_at ?? proposalCreatedAt) + INFERENCE_TAIL_MS;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return NO_INFERENCE;
  // Window still open: a later attempt could add a second model.  Wait for it to close.
  if (ctx.nowMs <= endMs) return NO_INFERENCE;
  const key = `${run.id}|${endMs}`;
  const cached = ctx.usageByWindow.get(key);
  if (cached) return cached;
  const contexts = [...INFERENCE_CONTEXTS.green, ...INFERENCE_CONTEXTS.red];
  const rows = ctx.db
    .prepare(
      `SELECT model, context, connected_account_id FROM llm_usage
       WHERE user_id = ? AND created_at >= ? AND created_at <= ? AND context IN (${placeholders(contexts.length)})`
    )
    .all(ctx.userId, new Date(startMs).toISOString(), new Date(endMs).toISOString(), ...contexts) as Array<{
    model: string | null;
    context: string | null;
    connected_account_id: string | null;
  }>;
  const seen = { green: new Set<string>(), red: new Set<string>() };
  for (const row of rows) {
    if (run.connected_account_id && row.connected_account_id && row.connected_account_id !== run.connected_account_id) continue;
    const model = recordedModel(row.model);
    const canonical = model ? canonicalModelId(model) || model : "";
    if (!canonical) continue;
    seen[(INFERENCE_CONTEXTS.green as readonly string[]).includes(row.context ?? "") ? "green" : "red"].add(canonical);
  }
  const settle = (models: Set<string>): SeatInference =>
    models.size === 1 ? { kind: "model", model: [...models][0] } : models.size > 1 ? { kind: "ambiguous" } : { kind: "none" };
  const result = { green: settle(seen.green), red: settle(seen.red) };
  ctx.usageByWindow.set(key, result);
  return result;
}

/**
 * Build the ledger row for one proposal from the sources that still exist.  A value whose source
 * row is gone keeps what the ledger already holds: this table is the surviving record.
 *
 * How a reader tells the outcome states of a row apart, from its own columns only (ST-4692 review,
 * lead decision D10 and ui-copy-intent-11).  This change grades nothing new: the ledger copies the
 * outcome engine's result and the matured counterfactual, and says when there is none.
 *   - Graded: `outcome_status` won / lost / flat, or `cf_status` matured (`cf_return_5d`).
 *     `outcome_basis` fill: the real position's result.  `outcome_basis` counterfactual: the
 *     idea's hindsight; on an executed row (`executed` 1) it was measured from the reference price
 *     before the order filled, and the position's own result was never measured.
 *   - Not graded, executed exit: `executed` 1 and `side` sell or cover.  The engine never grades an
 *     exit, so its `outcome_status` stays `open` for good (NULL when the exit has no decision
 *     case); the horizon columns hold the side-adjusted move after the exit (positive: the exit
 *     was right).
 *   - Not graded, expired / withdrawn / never placed: `executed` 0 and `proposal_status` expired,
 *     withdrawn, not_placed, placing_failed, error or failed.  The engine measures no such decision,
 *     so `outcome_status`, `cf_status` and `outcome_basis` are NULL, unless the idea was blocked or
 *     vetoed in its run first (or the run recorded a counterfactual for the same symbol): then the
 *     row carries that existing hindsight with `outcome_basis` counterfactual, and
 *     `proposal_status` still says how the idea ended.
 *   - Not graded, vetoed or blocked exit with no decision case: `executed` 0, `side` sell or cover,
 *     every outcome column NULL (an exit is never a counterfactual candidate).
 *   - Pending, awaiting approval or an order still working: `executed` 0 and `proposal_status`
 *     proposed, placing, placed or paper (the legacy name of placed); nothing is recorded until the
 *     status settles.  A working row with `executed` 1 has a fill (a partial fill keeps the status
 *     `placed`): it carries its fill-basis outcome and reads as an executed position.
 *   - Pending, otherwise: an executed opening whose `outcome_status` is `open` or NULL;
 *     `cf_status` pending; a vetoed, blocked or broker-rejected opening the engine has not reached
 *     (`executed` 0, `side` buy or short, every outcome column NULL).  These rows are watched at
 *     any age, so a grade that arrives late (a historical veto whose decision case is written
 *     later, a counterfactual queue running behind) still lands.
 *   - Could not be measured: `outcome_status` unresolvable or unknown, or `cf_status` unresolvable.
 * (`attribution` unknown is a different fact: the proposing MODEL is unknown.)
 */
function projectProposal(
  ctx: SyncContext,
  source: SourceProposalRow,
  decision: SourceDecisionRow | undefined,
  existing: ModelDecisionLedgerRow | undefined,
  nowIso: string
): ModelDecisionLedgerRow {
  const facts = parseProposalFacts(source.facts);
  const runId = textOrNull(source.run_id);
  const run = runId ? ctx.runs.get(runId) : undefined;
  const symbol = normalizeSymbol(textOrNull(source.symbol) ?? textOrNull(facts.symbol) ?? "");
  const side = textOrNull(facts.side) ?? existing?.side ?? "";
  const thesisTag = textOrNull(source.trade_thesis_tag) ?? textOrNull(facts.tradeThesisTag);
  const regime = textOrNull(source.entry_market_regime) ?? textOrNull(facts.entryMarketRegime);

  // Connected account and paper / live.
  const accounts = loadAccounts(ctx);
  let connectedAccountId = textOrNull(run?.connected_account_id) ?? textOrNull(decision?.connected_account_id);
  let account = connectedAccountId ? accounts.byId.get(connectedAccountId) : undefined;
  if (!connectedAccountId && source.account_number) {
    const matches = accounts.byNumber.get(source.account_number) ?? [];
    if (matches.length === 1) {
      account = matches[0];
      connectedAccountId = account.id;
    }
  }
  connectedAccountId = connectedAccountId ?? existing?.connectedAccountId ?? null;
  const accountEnvironment =
    (source.execution_mode === "broker/paper" ? "paper" : source.execution_mode === "broker/live" ? "live" : null) ??
    (account?.environment === "paper" || account?.environment === "live" ? account.environment : null) ??
    existing?.accountEnvironment ??
    null;

  // Red: what the proposal carries (the last review).
  const review = redReviewOf(facts.redTeamVerdict, source.status);
  const reviewed = review.verdict === "approve" || review.verdict === "approve-at-half" || review.verdict === "reject";
  const selection = facts.modelSelection && typeof facts.modelSelection === "object" ? (facts.modelSelection as Record<string, unknown>) : {};
  const greenSelection = normalizeSeatModelSelection(selection.green);
  const redSelection = normalizeSeatModelSelection(selection.red);

  // Green / Red identity: recorded first, then recovered from the run's usage rows, never guessed.
  const manual =
    (runId !== null && MANUAL_RUN_ID_PREFIXES.some((prefix) => runId.startsWith(prefix))) || (thesisTag !== null && MANUAL_THESIS_TAGS.has(thesisTag));
  // An owner-staged trade has no proposer: its Green fields stay empty so no statistic can count
  // it as a model's decision (amendment A).
  const recordedGreen = manual ? null : recordedModel(facts.proposedByModel);
  const recordedRed = recordedModel(facts.reviewedByModel) ?? review.model;
  const appAuthored = thesisTag !== null && APP_AUTHORED_THESIS_TAGS.has(thesisTag);
  // A rule-written proposal has no proposer and nothing is missing: `system`, not `unknown`.  A
  // recorded proposer wins (a model that tagged its own sell `Risk-Exit` is that model's idea).
  const ruleWritten = !manual && !recordedGreen && isAppRuleWrittenIdea({ thesisTag, regime });
  const needsGreenInference = !manual && !recordedGreen && !appAuthored;
  const needsRedInference = !recordedRed && reviewed;
  const inferred = needsGreenInference || needsRedInference ? inferSeatModels(ctx, run, source.created_at) : NO_INFERENCE;
  // A value already on the ledger survives a source that can no longer answer (kind "none"); it
  // is dropped only when the sources now disagree with it (kind "ambiguous").
  const existingWasInferred = existing?.attribution === "inferred";

  let green = modelIdentity(recordedGreen);
  let greenSource: ModelDecisionAttribution = manual ? "manual" : recordedGreen ? "recorded" : ruleWritten ? "system" : "unknown";
  if (needsGreenInference) {
    if (inferred.green.kind === "model") {
      green = modelIdentity(inferred.green.model);
      greenSource = "inferred";
    } else if (inferred.green.kind === "none" && existing?.greenModel && (existing.attribution === "recorded" || existingWasInferred)) {
      green = { model: existing.greenModel, canonical: existing.greenModelCanonical, classId: existing.greenClass };
      greenSource = existing.attribution;
    }
  }

  let red = modelIdentity(recordedRed);
  let redInferred = false;
  if (needsRedInference) {
    if (inferred.red.kind === "model") {
      red = modelIdentity(inferred.red.model);
      redInferred = true;
    } else if (inferred.red.kind === "none" && existing?.redModel) {
      red = { model: existing.redModel, canonical: existing.redModelCanonical, classId: existing.redClass };
      redInferred = existingWasInferred;
    }
  }
  // `recorded` promises that every model id on the row is as stamped; one recovered id makes the
  // row `inferred`.  `manual`, `system` and `unknown` describe the proposer and are never
  // upgraded by Red.
  const attribution: ModelDecisionAttribution = greenSource === "recorded" && redInferred ? "inferred" : greenSource;

  // Outcome: the decision's graded result, and the counterfactual of an unexecuted opening.
  const outcome = decision ? outcomeFactsOf(decision.outcome) : undefined;
  const working = WORKING_STATUS_SET.has(source.status);
  // A fill-basis outcome already on the ledger keeps the row executed when its decision case can
  // no longer be read: the kept outcome and the flag must tell the same story.
  const keptFillOutcome = outcome === undefined && existing?.executed === true && existing.outcomeBasis === "fill" && existing.outcomeStatus !== null;
  // A fill-basis outcome is evidence of a fill only while the order may still be live
  // (ST-4692 review, ledger-engine-x1): a status that ended without a fill (the broker terminated
  // the order, it expired, ...) is final, even when its horizons were measured from a fill price
  // while it was placed.  A full rescan corrects a row an earlier sync marked executed.
  const executed = source.status === "filled" || (working && (outcome?.fillBasis === true || keptFillOutcome));
  // An order that may still be working records no outcome yet (ledger-engine-5): a counterfactual
  // graded before the order existed is not the idea's result while the order can still trade, and
  // it is not a position either.  The status moving brings the row back (rule b).
  const recordsOutcome = executed || !working;
  const outcomeFacts: OutcomeFacts = !recordsOutcome
    ? EMPTY_OUTCOME_FACTS
    : (outcome ?? {
        outcomeStatus: existing?.outcomeStatus ?? null,
        returnPct: existing?.returnPct ?? null,
        alphaPct: existing?.alphaPct ?? null,
        pnlUsd: existing?.pnlUsd ?? null,
        ret15m: existing?.ret15m ?? null,
        ret1h: existing?.ret1h ?? null,
        ret1d: existing?.ret1d ?? null,
        ret1w: existing?.ret1w ?? null,
        excess1d: existing?.excess1d ?? null,
        excess1w: existing?.excess1w ?? null,
        outcomeMeasuredAt: existing?.outcomeMeasuredAt ?? null
      });

  // An executed trade has a real outcome, so it carries no counterfactual; exits are never
  // counterfactual candidates (a vetoed exit is not a missed opportunity), and neither is an order
  // that may still be working (ledger-engine-5).
  let counterfactual: CounterfactualFacts = { cfStatus: null, cfReturn5d: null, measuredAt: null };
  if (!executed && !working && (side === "buy" || side === "short") && runId && symbol) {
    const onLedger: CounterfactualFacts = { cfStatus: existing?.cfStatus ?? null, cfReturn5d: existing?.cfReturn5d ?? null, measuredAt: null };
    // A terminal counterfactual never changes again (its writers are status = 'pending' gated), so
    // the incremental pass does not look it up twice; a full rescan re-reads everything.
    const settled = !ctx.full && (onLedger.cfStatus === "unresolvable" || (onLedger.cfStatus === "matured" && onLedger.cfReturn5d !== null));
    counterfactual = settled ? onLedger : (counterfactualFor(ctx.userId, runId, symbol, side) ?? onLedger);
  }

  // `fill` for a real position's result; `counterfactual` for hindsight; null while there is
  // nothing to grade (an order still working, an expired or withdrawn card with no hindsight on
  // file).  An executed row whose
  // decision was measured from the reference price before the order filled keeps that hindsight as
  // `counterfactual`, never as the position's result (ST-4692 review, ledger-engine-x2).  An
  // outcome with no measurement yet says nothing either way: the position's result is pending.
  let outcomeBasis: ModelDecisionLedgerRow["outcomeBasis"];
  if (executed) {
    if (outcome) outcomeBasis = !outcome.fillBasis && outcome.referenceBasis ? "counterfactual" : "fill";
    else outcomeBasis = existing && existing.outcomeStatus !== null && existing.outcomeBasis ? existing.outcomeBasis : "fill";
  } else {
    outcomeBasis = outcomeFacts.outcomeStatus !== null || counterfactual.cfStatus !== null ? "counterfactual" : null;
  }

  return {
    id: source.id,
    userId: ctx.userId,
    connectedAccountId,
    accountEnvironment,
    runId,
    decidedAt: source.created_at,
    symbol,
    side,
    instrument: instrumentOf(facts),
    orderType: textOrNull(facts.type),
    thesisTag,
    proposedThesisTag: textOrNull(facts.tradeThesisProposedTag),
    regime,
    confidence: numberOrNull(facts.confidenceScore),
    notional: numberOrNull(source.estimated_notional) ?? numberOrNull(facts.dollarAmount),
    promptVersion: textOrNull(source.prompt_version),
    greenModel: green.model,
    greenModelCanonical: green.canonical,
    greenClass: green.classId,
    greenEffort: greenSelection?.effort ?? null,
    greenSelection,
    redModel: red.model,
    redModelCanonical: red.canonical,
    redClass: red.classId,
    redEffort: redSelection?.effort ?? null,
    redSelection,
    redVerdict: review.verdict,
    redTrigger: review.trigger,
    humanOverride: review.humanOverride,
    proposalStatus: source.status,
    executed,
    outcomeBasis,
    outcomeStatus: outcomeFacts.outcomeStatus,
    returnPct: outcomeFacts.returnPct,
    alphaPct: outcomeFacts.alphaPct,
    pnlUsd: outcomeFacts.pnlUsd,
    ret15m: outcomeFacts.ret15m,
    ret1h: outcomeFacts.ret1h,
    ret1d: outcomeFacts.ret1d,
    ret1w: outcomeFacts.ret1w,
    excess1d: outcomeFacts.excess1d,
    excess1w: outcomeFacts.excess1w,
    cfReturn5d: counterfactual.cfReturn5d,
    cfStatus: counterfactual.cfStatus,
    outcomeMeasuredAt: outcomeFacts.outcomeMeasuredAt ?? counterfactual.measuredAt,
    attribution,
    firstRecordedAt: existing?.firstRecordedAt ?? nowIso,
    updatedAt: existing?.updatedAt ?? nowIso
  };
}

const LEDGER_COLUMN_NAMES = Object.values(MODEL_DECISION_LEDGER_COLUMNS) as ModelDecisionLedgerColumn[];
const LEDGER_BOOKKEEPING_COLUMNS: ReadonlySet<string> = new Set(["first_recorded_at", "updated_at"]);
const LEDGER_FIXED_COLUMNS: ReadonlySet<string> = new Set(["id", "user_id", "first_recorded_at"]);
// The user guard keeps a proposal id from ever rewriting another user's row.
const LEDGER_UPSERT_SQL = `INSERT INTO ${MODEL_DECISION_LEDGER_TABLE} (${LEDGER_COLUMN_NAMES.join(", ")})
  VALUES (${LEDGER_COLUMN_NAMES.map((column) => `@${column}`).join(", ")})
  ON CONFLICT(id) DO UPDATE SET ${LEDGER_COLUMN_NAMES.filter((column) => !LEDGER_FIXED_COLUMNS.has(column))
    .map((column) => `${column} = excluded.${column}`)
    .join(", ")}
  WHERE ${MODEL_DECISION_LEDGER_TABLE}.user_id = excluded.user_id`;

/**
 * True when a fresh projection says nothing the stored row does not already say.  For an outcome
 * that is still `open`, a new `outcome_measured_at` alone is not news: the engine re-checks an
 * open case every few hours (an executed exit forever, D10) and stamps each look, while a horizon
 * once measured never changes (mergeHorizonRows).  Writing those stamps rewrote every open row on
 * every pass (ST-4692 review, ledger-engine-6).  The stored stamp then dates the facts the row
 * shows, which is what the as-of guard of decision memory needs.
 */
function sameLedgerFacts(stored: ModelDecisionLedgerDbRow, projected: ModelDecisionLedgerDbRow): boolean {
  const stillOpen = stored.outcome_status === "open" && projected.outcome_status === "open";
  return LEDGER_COLUMN_NAMES.every(
    (column) =>
      LEDGER_BOOKKEEPING_COLUMNS.has(column) || (stillOpen && column === "outcome_measured_at") || stored[column] === projected[column]
  );
}

/** `EXISTS` over the proposal's decision case(s): linked by proposal_id, or (oldest cases) by an
 *  id that is the proposal id.  Two index probes, never a scan. */
function decisionCaseExists(predicate: string): string {
  return `(EXISTS (SELECT 1 FROM socratic_decisions d WHERE d.user_id = p.user_id AND d.proposal_id = p.id AND ${predicate})
           OR EXISTS (SELECT 1 FROM socratic_decisions d WHERE d.id = p.id AND d.user_id = p.user_id AND d.proposal_id IS NULL AND ${predicate}))`;
}

/** `EXISTS` over the counterfactual rows of the proposal's (run, symbol) key (unique index). */
function counterfactualExists(predicate: string): string {
  return `EXISTS (SELECT 1 FROM skipped_candidate_counterfactuals c
                  WHERE c.user_id = p.user_id AND c.run_id = p.run_id AND c.symbol = l.symbol AND ${predicate})`;
}

/** SQL over the decision row `d`: `predicate` evaluated only for an outcome document that
 *  `outcomeFactsOf` reads (valid JSON naming a status).  Nested CASEs, so a malformed document
 *  never raises inside the query and never selects a row the projection would leave unchanged
 *  (which would re-read it on every pass). */
function whenReadableOutcome(predicate: string): string {
  return `CASE WHEN json_valid(d.outcome) THEN
            CASE WHEN json_type(d.outcome, '$.status') = 'text' AND trim(json_extract(d.outcome, '$.status')) <> '' THEN (${predicate}) ELSE 0 END
          ELSE 0 END`;
}

/** SQL: an `open` ledger row `l` has news in its decision's outcome.  Either the outcome left
 *  `open`, or a horizon was measured whose return the row does not hold yet.  A measured horizon
 *  never changes (mergeHorizonRows), so on an open outcome nothing else can (ST-4692 review,
 *  ledger-engine-6): a re-check that only stamps a new measuredAt is not news. */
const OPEN_OUTCOME_HAS_NEWS = `trim(json_extract(d.outcome, '$.status')) <> 'open'
  OR EXISTS (SELECT 1 FROM json_each(d.outcome, '$.outcomes') h
             WHERE CASE WHEN h.type = 'object' THEN
                     json_extract(h.value, '$.resolution') = 'ok'
                     AND json_type(h.value, '$.returnPct') IN ('integer', 'real')
                     AND (CASE json_extract(h.value, '$.horizon')
                            WHEN '15m' THEN l.ret_15m WHEN '1h' THEN l.ret_1h WHEN '1d' THEN l.ret_1d WHEN '1w' THEN l.ret_1w
                            ELSE 0 END) IS NULL
                   ELSE 0 END)`;

/**
 * Which proposals this pass must read.
 *
 * Incremental (the default; runs after every strategy run and before every stats read): one
 * index-driven pass over the user's proposals with a primary-key probe into the ledger.  A
 * proposal is read again only when one of its sources has something new, so a pass with nothing
 * new parses no proposal JSON at all (measured at 1,400 proposals: a few milliseconds):
 *   (a) it has no ledger row;
 *   (b) its status moved;
 *   (c) it is still in flight (awaiting approval, order working) and under 60 days old: a
 *       re-review or reprice rewrites the proposal JSON without moving the status;
 *   (d) its outcome is `open` (a position held for months must still receive its realized
 *       result) and the decision's outcome has news: it left `open`, or measured a horizon the
 *       row lacks.  An executed exit stays `open` for good (the engine does not grade exits,
 *       D10), so once its horizons are on the row it is not read again;
 *   (e) it has no outcome yet and a readable decision outcome now exists (not while an order may
 *       still be working: such a row records no outcome, so it would be read on every pass);
 *   (f) it is an unexecuted opening, no longer working, whose counterfactual row has appeared or
 *       left `pending`;
 *   (g) its proposer is unknown and it is less than a day old (attribution recovery waits for
 *       the run's window to close).
 * (d), (e) and (f) watch at ANY age (ST-4692 review, ledger-engine-1): the counterfactual queue
 * drains 25 rows per completed run behind every skipped scan candidate, and a quarter of
 * production's matured veto counterfactuals took more than 60 days.  Only (c) is bounded.
 * Everything else is final and is not read again.  Driving from trade_proposals also means a
 * ledger row whose proposal was purged is never a candidate: it is left exactly as it is.
 */
function candidateProposalIds(db: LedgerDb, userId: string, full: boolean, nowMs: number): string[] {
  if (full) {
    const all = db.prepare("SELECT id FROM trade_proposals WHERE user_id = ? ORDER BY created_at ASC, id ASC").all(userId) as Array<{ id: string }>;
    return all.map((row) => row.id);
  }
  const rows = db
    .prepare(
      `SELECT p.id AS id
       FROM trade_proposals p
       LEFT JOIN ${MODEL_DECISION_LEDGER_TABLE} l ON l.id = p.id AND l.user_id = p.user_id
       WHERE p.user_id = @userId
         AND (
           l.id IS NULL
           OR l.proposal_status <> p.status
           OR (l.decided_at >= @since AND p.status IN (${WORKING_STATUSES_SQL}))
           OR (l.outcome_status = 'open' AND ${decisionCaseExists(whenReadableOutcome(OPEN_OUTCOME_HAS_NEWS))})
           OR (l.outcome_status IS NULL AND (l.executed = 1 OR p.status NOT IN (${WORKING_STATUSES_SQL}))
               AND ${decisionCaseExists(whenReadableOutcome("1"))})
           OR (l.executed = 0 AND l.side IN ('buy', 'short') AND p.status NOT IN (${WORKING_STATUSES_SQL}) AND (
                 (l.cf_status IS NULL AND ${counterfactualExists("1 = 1")})
                 OR (l.cf_status = 'pending' AND ${counterfactualExists("c.status <> 'pending'")})
               ))
           OR (l.attribution = 'unknown' AND l.decided_at >= @recent)
         )
       ORDER BY p.created_at ASC, p.id ASC`
    )
    .all({
      userId,
      since: new Date(nowMs - NON_FINAL_RESCAN_DAYS * DAY_MS).toISOString(),
      recent: new Date(nowMs - DAY_MS).toISOString()
    }) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

function isAccountWriteFenced(error: unknown): boolean {
  return error instanceof Error && error.message.includes("account-write-fenced");
}

/** A preview also reports how the proposers of the scanned proposals were established. */
export interface ModelDecisionLedgerSyncPreview extends ModelDecisionLedgerSyncResult {
  attribution: Record<ModelDecisionAttribution, number>;
}

function runLedgerSync(userId: string, mode: { full: boolean; write: boolean }): ModelDecisionLedgerSyncPreview {
  const result: ModelDecisionLedgerSyncPreview = { scanned: 0, inserted: 0, updated: 0, attribution: emptyAttributionCounts() };
  if (!userId) return result;
  const db = getDb();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ids = candidateProposalIds(db, userId, mode.full, nowMs);
  if (ids.length === 0) return result;

  const ctx: SyncContext = { db, userId, full: mode.full, nowMs, runs: new Map(), usageByWindow: new Map() };
  const upsert = mode.write ? db.prepare(LEDGER_UPSERT_SQL) : undefined;

  for (let offset = 0; offset < ids.length; offset += SYNC_BATCH_SIZE) {
    const chunk = ids.slice(offset, offset + SYNC_BATCH_SIZE);
    const marks = placeholders(chunk.length);
    // Read phase (no transaction held): the sources and the rows already on the ledger.
    const sources = db
      .prepare(
        `SELECT p.id, p.run_id, p.account_number, p.created_at, p.status, p.trade_thesis_tag, p.entry_market_regime,
                p.execution_mode, p.prompt_version, p.symbol, p.estimated_notional,
                CASE WHEN json_valid(p.proposal) THEN ${PROPOSAL_FACTS_SQL} END AS facts
         FROM trade_proposals p
         WHERE p.user_id = ? AND p.id IN (${marks})`
      )
      .all(userId, ...chunk) as SourceProposalRow[];
    if (sources.length === 0) continue;
    const existing = new Map<string, ModelDecisionLedgerRow>();
    for (const row of db
      .prepare(`SELECT * FROM ${MODEL_DECISION_LEDGER_TABLE} WHERE user_id = ? AND id IN (${marks})`)
      .all(userId, ...chunk) as Array<Record<string, unknown>>) {
      const mapped = modelDecisionLedgerRowFromDb(row);
      existing.set(mapped.id, mapped);
    }
    loadRuns(
      ctx,
      sources.map((source) => source.run_id).filter((id): id is string => typeof id === "string" && id.length > 0)
    );
    const decisions = loadDecisions(
      ctx,
      sources.map((source) => source.id)
    );

    const writes: Array<{ values: ModelDecisionLedgerDbRow; update: boolean }> = [];
    let inserted = 0;
    let updated = 0;
    const attribution = emptyAttributionCounts();
    for (const source of sources) {
      const prior = existing.get(source.id);
      let projected: ModelDecisionLedgerDbRow;
      try {
        // Through the mappers once, so the comparison below sees exactly what a read would return.
        const row = modelDecisionLedgerRowFromDb(modelDecisionLedgerRowToDb(projectProposal(ctx, source, decisions.get(source.id), prior, nowIso)));
        attribution[row.attribution] += 1;
        projected = modelDecisionLedgerRowToDb(row);
      } catch (error) {
        // One unreadable proposal must not stop the ledger for every other decision.
        console.warn(`[model-decision-ledger] could not project proposal ${source.id}:`, error instanceof Error ? error.message : String(error));
        continue;
      }
      if (prior && sameLedgerFacts(modelDecisionLedgerRowToDb(prior), projected)) continue;
      writes.push({ values: { ...projected, updated_at: nowIso }, update: prior !== undefined });
    }

    // Write phase: one short transaction per batch.  A preview counts what it would write; a real
    // pass counts what the database took, so a write the user guard refused (an id that belongs to
    // another user's row) is never reported as written.
    if (!upsert) {
      for (const write of writes) {
        if (write.update) updated += 1;
        else inserted += 1;
      }
    } else if (writes.length > 0) {
      try {
        db.transaction(() => {
          for (const write of writes) {
            if (upsert.run(write.values).changes === 0) continue;
            if (write.update) updated += 1;
            else inserted += 1;
          }
        }).immediate();
      } catch (error) {
        // Account erasure in progress or done: the fence refuses the write.  Stop quietly, so an
        // erased user's rows are never written back.
        if (isAccountWriteFenced(error)) return result;
        throw error;
      }
    }
    result.scanned += sources.length;
    result.inserted += inserted;
    result.updated += updated;
    for (const key of ATTRIBUTIONS) result.attribution[key] += attribution[key];
  }
  return result;
}

/**
 * Bring the user's ledger up to date with their proposals and outcomes.  Incremental by default
 * (see `candidateProposalIds`); `full: true` re-projects every proposal the user still has.
 * Never deletes, and never touches a ledger row whose source proposal is gone.  Unchanged rows are
 * not rewritten, so a repeat call with nothing new writes nothing.
 */
export function syncModelDecisionLedger(userId: string, opts: { full?: boolean } = {}): ModelDecisionLedgerSyncResult {
  const { scanned, inserted, updated } = runLedgerSync(userId, { full: opts.full === true, write: true });
  return { scanned, inserted, updated };
}

/** What `syncModelDecisionLedger` would do, without writing (the backfill script's dry run), plus
 *  the attribution split of the proposals it scanned. */
export function previewModelDecisionLedgerSync(userId: string, opts: { full?: boolean } = {}): ModelDecisionLedgerSyncPreview {
  return runLedgerSync(userId, { full: opts.full === true, write: false });
}

/**
 * The user's ledger rows, oldest decision first.  `sinceIso` keeps rows decided at or after it
 * (the stats window).  Reads only; call `syncModelDecisionLedger` first for fresh rows.
 */
export function listModelDecisionLedger(userId: string, opts: { sinceIso?: string } = {}): ModelDecisionLedgerRow[] {
  const sinceIso = typeof opts.sinceIso === "string" && opts.sinceIso.trim() ? opts.sinceIso.trim() : undefined;
  const where = sinceIso ? "user_id = ? AND decided_at >= ?" : "user_id = ?";
  const params = sinceIso ? [userId, sinceIso] : [userId];
  const rows = getDb()
    .prepare(`SELECT * FROM ${MODEL_DECISION_LEDGER_TABLE} WHERE ${where} ORDER BY decided_at ASC, id ASC`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(modelDecisionLedgerRowFromDb);
}
