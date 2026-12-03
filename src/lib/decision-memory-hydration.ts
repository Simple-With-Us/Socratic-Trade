/**
 * Read-time hydration for decision memory (ST-4692, amendment F).
 *
 * Memory vectors already carry `decision_id` / `proposal_id` in their metadata.  When analog cards
 * are built, this module fills in what SQLite knows about that decision: Red's verdict, the final
 * action, the outcome with its horizon ladder, the critic's argument and the proposer / reviewer
 * model classes.  The facts arrive as extra METADATA keys on a copy of the chunk, so every
 * HISTORICAL vector gets the richer card immediately, with no re-embedding and no vector write.
 *
 * Sources, in order: `model_decision_ledger` by proposal id (the permanent record, which survives
 * a purged proposal), then `socratic_decisions`.  A decision row that changed after the ledger
 * row was last synced is the fresher of the two for lifecycle facts (final action, outcome).
 *
 * Guarantees:
 *  - BATCHED: one SELECT per source table for the whole retrieval, never one per card.
 *  - READ-ONLY: nothing is written here, to SQLite or to the vector store.
 *  - FAIL-OPEN: a missing table, a busy database or a malformed row leaves the chunk as retrieved.
 *  - AS-OF (PARTIAL): an outcome measured after the retrieval's as-of stamp is not HYDRATED.  This
 *    guards only the numbers added here: a vector re-embedded after its outcome matured carries
 *    that outcome in its own metadata and text, and the verdict, final action and executed flag
 *    are hydrated with no as-of check.  The one caller passes the run's own start, so a live run
 *    is unaffected; a replay caller would need the full guard first (decision-memory-5).
 *  - A closed-lot experience keeps its OWN realized outcome; only identity facts (verdict, model
 *    classes, critic) are added to it, because one entry can close as several lots.
 */
import { z } from "zod";
import { getDb } from "./db";
import {
  decisionOutcomeBasis,
  decisionRedVerdict,
  finalActionToken,
  formatHorizonLadder,
  formatHorizonLadderFromColumns,
  HALF_SIZE_UNPLACEABLE_MARKER,
  modelIdentityMetadata,
  outcomeEvidenceBasis,
  redReviewFlags,
  type DecisionOutcomeBasis,
  type DecisionRedVerdict
} from "./decision-memory-facts";
import { modelDecisionLedgerRowFromDb, type ModelDecisionLedgerRow } from "./model-decision-ledger";
import type { SocraticDecisionCase, TradeProposal } from "./types";

/** Migration 111 (src/lib/db.ts).  `id` is the proposal id. */
const MODEL_DECISION_LEDGER_TABLE = "model_decision_ledger";

/** Minimal chunk shape, so this module does not depend on the vector-db import graph. */
export interface HydratableMemoryChunk {
  doc_type?: string;
  text?: string;
  metadata?: Record<string, unknown>;
}

/** The slice of a `socratic_decisions` row hydration needs. */
export interface DecisionMemoryDecisionRow {
  id: string;
  proposalId?: string;
  runId?: string;
  status: string;
  model?: string;
  redTeamVerdict?: TradeProposal["redTeamVerdict"];
  outcome?: SocraticDecisionCase["outcome"];
  updatedAt?: string;
  /** The rationale carries HALF_SIZE_UNPLACEABLE_MARKER: Red's half size went to the owner at full size. */
  halfUnplaceable?: boolean;
}

/** Extra metadata keys laid over a retrieved chunk.  Scalars only, like vector metadata. */
export type DecisionMemoryOverlay = Record<string, string | number | boolean>;

type MemoryDocumentKind = "decision" | "experience";

interface MemoryRef {
  kind: MemoryDocumentKind;
  proposalId?: string;
  decisionId?: string;
}

/**
 * An outcome with no measurement stamp is admitted only when the as-of stamp is this close to the
 * wall clock.  A live run stamps its as-of at the start and retrieves minutes later; a replay's
 * as-of is days or months old.  An hour separates the two with room to spare.
 */
const LIVE_AS_OF_TOLERANCE_MS = 60 * 60_000;
/** Bound on the ids one retrieval may look up (a retrieval fetches about a dozen chunks). */
const MAX_LOOKUP_IDS = 400;
const CRITIC_ARGUMENT_MAX_CHARS = 400;
/** Owner-staged proposals (phone cards, chat drafts): no model proposed them (amendment A). */
const MANUAL_RUN_ID = /^(?:mobile|chat):/;

function metaText(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 200 ? trimmed : undefined;
}

function memoryRefFor(chunk: HydratableMemoryChunk): MemoryRef | undefined {
  // Decision cases and closed-lot experiences only.  A lesson or coach note is a distilled
  // statement with its own card; grafting a decision's outcome onto it would double-report it.
  if ((chunk.doc_type ?? "").toLowerCase() !== "socratic-decision") return undefined;
  const metadata = chunk.metadata;
  const experience =
    metaText(metadata, "memory_kind") === "experience" ||
    /^(?:\[Published:[^\]]*\]\s*)?Experience memory:/i.test((chunk.text ?? "").trimStart());
  const proposalId = metaText(metadata, "proposal_id");
  // A closed lot's accession is `exp:<entry>:<exit>`, not a decision id.
  const decisionId = experience ? undefined : metaText(metadata, "decision_id") ?? metaText(metadata, "accession");
  if (!proposalId && !decisionId) return undefined;
  return { kind: experience ? "experience" : "decision", ...(proposalId ? { proposalId } : {}), ...(decisionId ? { decisionId } : {}) };
}

/** The JSON value of a stored text column; undefined for an empty, non-text or malformed value. */
function parseStoredJson(value: unknown): unknown {
  if (typeof value !== "string" || !value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

type StoredRedTeamVerdict = NonNullable<TradeProposal["redTeamVerdict"]>;
type StoredDecisionOutcome = NonNullable<SocraticDecisionCase["outcome"]>;

/**
 * `socratic_decisions.red_team`, read field by field (ST-4692 Kody review: stored JSON is never cast
 * to its type).  Every field of the type is listed, so none is stripped.  Any JSON object is still
 * a verdict, as before: the readers here (`decisionRedVerdict`, `redReviewFlags`, the critic
 * argument and the reviewer model) already treat a missing or wrong-typed field as absent, so each
 * required field falls back to exactly that reading (`rejected` false, `available` true because only
 * an explicit false means the review was unavailable, `reason` empty), and an optional one is left
 * out.  Anything that is not a JSON object is no verdict.
 */
const StoredRedTeamVerdictSchema = z.object({
  verdict: z.enum(["approve", "approve-at-half", "reject"]).optional().catch(undefined),
  rejected: z.boolean().catch(false),
  available: z.boolean().catch(true),
  reason: z.string().catch(""),
  model: z.string().optional().catch(undefined),
  trigger: z
    .enum(["all_openings", "confidence", "notional", "live_opening", "override_requested", "escalation_regime"])
    .optional()
    .catch(undefined),
  overridden: z.boolean().optional().catch(undefined),
  humanOverrideApplied: z.boolean().optional().catch(undefined),
  failureKind: z.enum(["not_configured", "timeout", "provider_error", "rate_limited", "malformed_response"]).optional().catch(undefined)
});

/** One stored horizon row.  `horizon` and `resolution` identify the row, so a row without valid
 *  ones is dropped on its own (the other rows still form the ladder); any other field of the wrong
 *  type is left out. */
const StoredHorizonRowSchema = z.object({
  horizon: z.enum(["15m", "1h", "1d", "1w"]),
  resolution: z.enum(["ok", "unresolvable"]),
  returnPct: z.number().optional().catch(undefined),
  spyExcessPct: z.number().optional().catch(undefined),
  benchmarkBasis: z.string().optional().catch(undefined),
  altReturnPct: z.number().optional().catch(undefined),
  maturedAt: z.string().optional().catch(undefined),
  priceBasis: z.string().optional().catch(undefined),
  reason: z.string().optional().catch(undefined)
});

/**
 * `socratic_decisions.outcome`, read field by field like the verdict.  `status` must be one of the
 * six in the type: both writers of the column (`upsertSocraticDecisionCase` and
 * `writeSocraticDecisionOutcome`, src/lib/db-socratic.ts) take the typed outcome, and the outcome
 * engine sets no other.  An outcome without one of them is no outcome, as one without a text
 * status already was.  The same holds for a row's `horizon` and `resolution`
 * (src/lib/outcome-horizons.ts).  `outcomes` missing or not a list reads as no horizon rows, as
 * before.
 */
const StoredDecisionOutcomeSchema = z.object({
  status: z.enum(["open", "won", "lost", "flat", "unknown", "unresolvable"]),
  returnPct: z.number().optional().catch(undefined),
  pnlUsd: z.number().optional().catch(undefined),
  alphaStatus: z.enum(["won", "lost", "flat"]).optional().catch(undefined),
  alphaPct: z.number().optional().catch(undefined),
  sniperAccuracy: z
    .object({
      stopHit: z.boolean().optional().catch(undefined),
      takeProfitHit: z.boolean().optional().catch(undefined),
      priceBasis: z.string().optional().catch(undefined)
    })
    .optional()
    .catch(undefined),
  note: z.string().optional().catch(undefined),
  measuredAt: z.string().optional().catch(undefined),
  outcomes: z
    .array(z.unknown())
    .catch([])
    .transform((rows) =>
      rows.flatMap((row) => {
        const parsed = StoredHorizonRowSchema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      })
    )
});

/** A stored Red verdict column as a typed verdict, or undefined when it holds none.  Never throws. */
export function readStoredRedTeamVerdict(value: unknown): StoredRedTeamVerdict | undefined {
  const parsed = StoredRedTeamVerdictSchema.safeParse(parseStoredJson(value));
  return parsed.success ? parsed.data : undefined;
}

/** A stored decision outcome column as a typed outcome, or undefined when it holds none.  Never throws. */
export function readStoredDecisionOutcome(value: unknown): StoredDecisionOutcome | undefined {
  const parsed = StoredDecisionOutcomeSchema.safeParse(parseStoredJson(value));
  return parsed.success ? parsed.data : undefined;
}

function loadLedgerRows(userId: string, ids: string[]): Map<string, ModelDecisionLedgerRow> {
  const byId = new Map<string, ModelDecisionLedgerRow>();
  if (ids.length === 0) return byId;
  try {
    const rows = getDb()
      .prepare(
        `SELECT * FROM ${MODEL_DECISION_LEDGER_TABLE} WHERE user_id = ? AND id IN (${ids.map(() => "?").join(", ")})`
      )
      .all(userId, ...ids) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const mapped = modelDecisionLedgerRowFromDb(row);
      if (mapped.id) byId.set(mapped.id, mapped);
    }
  } catch {
    // The ledger is additive (migration 111); without it the decision rows still hydrate.
  }
  return byId;
}

/** A fixed marker, never user text; refused if it ever gains a quote, since it is inlined as SQL. */
const HALF_SIZE_MARKER_SQL = HALF_SIZE_UNPLACEABLE_MARKER.includes("'") ? "" : `'${HALF_SIZE_UNPLACEABLE_MARKER}'`;

function loadDecisionRows(userId: string, ids: string[], proposalIds: string[]): DecisionMemoryDecisionRow[] {
  if (ids.length === 0 && proposalIds.length === 0) return [];
  // The half-size marker is read in SQL (instr) so the long rationale never leaves the database.
  const halfColumn = HALF_SIZE_MARKER_SQL ? `instr(COALESCE(rationale, ''), ${HALF_SIZE_MARKER_SQL}) > 0` : "0";
  const columns = `id, proposal_id, run_id, status, model, red_team, outcome, updated_at, ${halfColumn} AS half_unplaceable`;
  const selects: string[] = [];
  const args: string[] = [];
  // Two indexed probes in ONE statement: the primary key, and (user_id, proposal_id) for a
  // Red-veto row, whose own id is `red-veto:...` and which points at the vetoed proposal.
  if (ids.length > 0) {
    selects.push(`SELECT ${columns} FROM socratic_decisions WHERE user_id = ? AND id IN (${ids.map(() => "?").join(", ")})`);
    args.push(userId, ...ids);
  }
  if (proposalIds.length > 0) {
    selects.push(
      `SELECT ${columns} FROM socratic_decisions WHERE user_id = ? AND proposal_id IN (${proposalIds.map(() => "?").join(", ")})`
    );
    args.push(userId, ...proposalIds);
  }
  try {
    const rows = getDb().prepare(selects.join(" UNION ")).all(...args) as Array<Record<string, unknown>>;
    return rows
      .filter((row) => typeof row.id === "string" && row.id)
      .map((row) => {
        const redTeamVerdict = readStoredRedTeamVerdict(row.red_team);
        const outcome = readStoredDecisionOutcome(row.outcome);
        return {
          id: String(row.id),
          ...(typeof row.proposal_id === "string" && row.proposal_id ? { proposalId: row.proposal_id } : {}),
          ...(typeof row.run_id === "string" && row.run_id ? { runId: row.run_id } : {}),
          status: typeof row.status === "string" ? row.status : "",
          ...(typeof row.model === "string" && row.model ? { model: row.model } : {}),
          ...(redTeamVerdict ? { redTeamVerdict } : {}),
          ...(outcome ? { outcome } : {}),
          ...(typeof row.updated_at === "string" && row.updated_at ? { updatedAt: row.updated_at } : {}),
          ...(row.half_unplaceable === 1 || row.half_unplaceable === true ? { halfUnplaceable: true } : {})
        };
      });
  } catch {
    return [];
  }
}

interface OutcomeFacts {
  status?: string;
  basis: DecisionOutcomeBasis;
  returnPct?: number;
  alphaPct?: number;
  ladder?: string;
  measuredAt?: string;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isTerminalOutcome(status: string | undefined): boolean {
  return Boolean(status) && status !== "open" && status !== "pending";
}

function ledgerOutcomeFacts(ledger: ModelDecisionLedgerRow): OutcomeFacts | undefined {
  const ladder = formatHorizonLadderFromColumns(ledger);
  if (!ledger.outcomeStatus && !finite(ledger.returnPct) && !ladder) return undefined;
  return {
    ...(ledger.outcomeStatus ? { status: ledger.outcomeStatus } : {}),
    basis: ledger.outcomeBasis ?? (ledger.executed ? "fill" : "counterfactual"),
    ...(finite(ledger.returnPct) ? { returnPct: ledger.returnPct } : {}),
    ...(finite(ledger.alphaPct) ? { alphaPct: ledger.alphaPct } : {}),
    ...(ladder ? { ladder } : {}),
    ...(ledger.outcomeMeasuredAt ? { measuredAt: ledger.outcomeMeasuredAt } : {})
  };
}

function decisionOutcomeFacts(decision: DecisionMemoryDecisionRow): OutcomeFacts | undefined {
  const outcome = decision.outcome;
  if (!outcome) return undefined;
  const ladder = formatHorizonLadder(Array.isArray(outcome.outcomes) ? outcome.outcomes : [], { includeUnresolvable: false });
  return {
    status: outcome.status,
    basis: decisionOutcomeBasis(decision.status, outcome),
    ...(finite(outcome.returnPct) ? { returnPct: outcome.returnPct } : {}),
    ...(finite(outcome.alphaPct) ? { alphaPct: outcome.alphaPct } : {}),
    ...(ladder ? { ladder } : {}),
    ...(typeof outcome.measuredAt === "string" && outcome.measuredAt ? { measuredAt: outcome.measuredAt } : {})
  };
}

/** True when an outcome measured at `measuredAt` may be shown to a retrieval stamped `asOf`. */
function outcomeAdmissible(measuredAt: string | undefined, asOf: string | undefined, nowMs: number): boolean {
  if (!asOf) return true;
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(asOfMs)) return true;
  const measuredMs = measuredAt ? Date.parse(measuredAt) : Number.NaN;
  if (Number.isFinite(measuredMs)) return measuredMs <= asOfMs;
  // No measurement stamp: fine for a live run (as-of is now), never for a replay of the past.
  return asOfMs >= nowMs - LIVE_AS_OF_TOLERANCE_MS;
}

/**
 * The metadata overlay for one memory document.  PURE (no I/O): the facts come in as rows.
 * An empty overlay means "nothing known": the caller leaves the chunk untouched.
 */
export function decisionMemoryOverlay(input: {
  kind: MemoryDocumentKind;
  ledger?: ModelDecisionLedgerRow;
  decision?: DecisionMemoryDecisionRow;
  asOf?: string;
  nowMs?: number;
}): DecisionMemoryOverlay {
  const { kind, ledger, decision } = input;
  const overlay: DecisionMemoryOverlay = {};
  if (!ledger && !decision) return overlay;
  const nowMs = input.nowMs ?? Date.now();

  // Red's verdict.  The proposal keeps only its LAST review, and so do both sources.
  const decisionVerdict: DecisionRedVerdict | undefined = decision ? decisionRedVerdict(decision.redTeamVerdict) : undefined;
  const redVerdict =
    ledger && ledger.redVerdict !== "not-reviewed" ? ledger.redVerdict : decisionVerdict ?? ledger?.redVerdict;
  if (redVerdict) overlay.red_verdict = redVerdict;
  // What the stored flags prove about how the verdict was handled (decision-memory-2).  A flag is
  // laid over the vector's own only where this source actually records it, so a value the vector
  // was indexed with (a closed lot's fill snapshot) is never replaced by a guess:
  //  - the owner's applied override is on both sources (the ledger's human_override is exactly it);
  //  - the proposer's override request and the half-size marker are on the decision row only, so
  //    a ledger-only row writes them only when they are true.
  const flags = redReviewFlags({
    verdict: decision?.redTeamVerdict,
    halfUnplaceable: decision?.halfUnplaceable === true,
    ownerOverride: ledger?.humanOverride === true,
    ...(redVerdict ? { redVerdict } : {})
  });
  overlay.red_owner_override = flags.ownerOverride;
  if (decision || flags.agentOverride) overlay.red_agent_override = flags.agentOverride;
  if (decision || flags.halfNotApplied) overlay.red_half_not_applied = flags.halfNotApplied;

  // Model identity.  The class is resolved from the model id at READ time, so a class that was
  // re-homed in the registry is right for old rows too; the stored class is only the fallback.
  const identity = modelIdentityMetadata({
    greenModel: ledger?.greenModel ?? ledger?.greenModelCanonical ?? decision?.model,
    redModel: ledger?.redModel ?? ledger?.redModelCanonical ?? decision?.redTeamVerdict?.model
  });
  Object.assign(overlay, identity);
  if (!overlay.green_model_class && ledger?.greenClass) overlay.green_model_class = ledger.greenClass;
  if (!overlay.red_model_class && ledger?.redClass) overlay.red_model_class = ledger.redClass;
  const runId = ledger?.runId ?? decision?.runId;
  if (ledger?.attribution === "manual" || (runId && MANUAL_RUN_ID.test(runId))) {
    overlay.green_attribution = "manual";
  } else if (ledger?.attribution === "system") {
    // The app's own rules wrote the idea (a protective exit, a funding sell, a synthetic stop).
    // The card names an app rule as the proposer, never a model and never an unknown one.
    overlay.green_attribution = "system";
  }

  // The critic's argument.  An unavailable review carries a failure text, not an argument.
  const reason = decision?.redTeamVerdict?.reason;
  if (redVerdict !== "unavailable" && typeof reason === "string") {
    const compacted = reason.replace(/\s+/g, " ").trim();
    if (compacted) overlay.critic_argument = compacted.slice(0, CRITIC_ARGUMENT_MAX_CHARS);
  }

  overlay.memory_hydrated = ledger && decision ? "ledger+decision" : ledger ? "ledger" : "decision";

  if (kind === "experience") {
    // A closed lot is an executed idea, and its realized outcome is its own.
    overlay.executed = true;
    return overlay;
  }

  // Lifecycle facts.  Ledger first; the decision row wins only when it changed after the ledger
  // row was last synced (the ledger syncs on a cadence, the decision row updates in place).
  const ledgerMs = ledger ? Date.parse(ledger.updatedAt) : Number.NaN;
  const decisionMs = decision?.updatedAt ? Date.parse(decision.updatedAt) : Number.NaN;
  const decisionIsFresher = Boolean(decision) && (!ledger || (Number.isFinite(decisionMs) && Number.isFinite(ledgerMs) && decisionMs > ledgerMs));

  const executed = ledger?.executed === true || finalActionToken(decision?.status) === "FILLED";
  overlay.executed = executed;
  const ledgerAction = finalActionToken(ledger?.proposalStatus);
  const decisionAction = finalActionToken(decision?.status);
  const finalAction = executed
    ? "FILLED"
    : decisionIsFresher
      ? decisionAction || ledgerAction
      : ledgerAction || decisionAction;
  if (finalAction) overlay.final_action = finalAction;

  const fromLedger = ledger ? ledgerOutcomeFacts(ledger) : undefined;
  const fromDecision = decision ? decisionOutcomeFacts(decision) : undefined;
  let outcome = decisionIsFresher ? fromDecision ?? fromLedger : fromLedger ?? fromDecision;
  // A measured verdict beats one still maturing, whichever source holds it.
  if (outcome && !isTerminalOutcome(outcome.status)) {
    const other = outcome === fromLedger ? fromDecision : fromLedger;
    if (other && isTerminalOutcome(other.status)) outcome = other;
  }
  // Both sources describe the same measurement, so either one's stamp dates it.
  const measuredAt = outcome?.measuredAt ?? fromDecision?.measuredAt ?? fromLedger?.measuredAt;
  if (outcome && outcomeAdmissible(measuredAt, input.asOf, nowMs)) {
    if (outcome.status) overlay.outcome_status = outcome.status;
    // Both sources describe the same measurement, and the decision row's horizon rows say what it
    // was priced from: that wins over a ledger row synced before the ledger read the rows the same
    // way, so a number measured from the reference price is never shown as realized
    // (decision-memory-x1).
    overlay.outcome_basis = outcomeEvidenceBasis(decision?.outcome) ?? outcome.basis;
    if (finite(outcome.returnPct)) overlay.return_pct = outcome.returnPct;
    if (finite(outcome.alphaPct)) overlay.alpha_pct = outcome.alphaPct;
    const ladder = outcome.ladder ?? (outcome === fromLedger ? fromDecision?.ladder : fromLedger?.ladder);
    if (ladder) overlay.outcome_horizons = ladder;
    if (measuredAt) overlay.outcome_measured_at = measuredAt;
  }
  // The 5-trading-day counterfactual is the only hindsight a vetoed idea has before its decision
  // outcome matures.  Side-signed by the ledger: positive means the idea would have made money.
  const counterfactualSettled = ledger?.cfStatus !== "pending" && ledger?.cfStatus !== "unresolvable";
  if (ledger && !executed && counterfactualSettled && finite(ledger.cfReturn5d) && outcomeAdmissible(measuredAt, input.asOf, nowMs)) {
    overlay.cf_return_5d = ledger.cfReturn5d;
    if (ledger.cfStatus) overlay.cf_status = ledger.cfStatus;
  }
  return overlay;
}

function uniqueIds(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].slice(0, MAX_LOOKUP_IDS);
}

/**
 * Hydrate the decision-memory chunks of one retrieval.  Returns a new array in the SAME order;
 * a chunk with nothing to add is returned as the very same object.  Never throws.
 */
export function hydrateDecisionMemoryChunks<T extends HydratableMemoryChunk>(
  chunks: T[],
  options: { userId: string; asOf?: string; nowMs?: number }
): T[] {
  try {
    const refs = chunks.map(memoryRefFor);
    const proposalIds = uniqueIds(refs.map((ref) => ref?.proposalId));
    const decisionIds = uniqueIds(refs.map((ref) => ref?.decisionId));
    if (proposalIds.length === 0 && decisionIds.length === 0) return chunks;

    // A decision's id defaults to its proposal id, so each id list is probed under both names.
    const eitherIds = uniqueIds([...proposalIds, ...decisionIds]);
    const ledgerById = loadLedgerRows(options.userId, eitherIds);
    const decisions = loadDecisionRows(options.userId, eitherIds, proposalIds);
    if (ledgerById.size === 0 && decisions.length === 0) return chunks;

    const decisionById = new Map(decisions.map((row) => [row.id, row]));
    const decisionByProposalId = new Map<string, DecisionMemoryDecisionRow>();
    for (const row of decisions) {
      if (!row.proposalId) continue;
      const existing = decisionByProposalId.get(row.proposalId);
      // Two rows can point at one proposal (a re-recorded veto): the newest speaks for it.
      if (!existing || (row.updatedAt ?? "") > (existing.updatedAt ?? "")) decisionByProposalId.set(row.proposalId, row);
    }

    return chunks.map((chunk, index) => {
      const ref = refs[index];
      if (!ref) return chunk;
      const ledger =
        (ref.proposalId ? ledgerById.get(ref.proposalId) : undefined) ??
        (ref.decisionId ? ledgerById.get(ref.decisionId) : undefined);
      const decision =
        (ref.decisionId ? decisionById.get(ref.decisionId) : undefined) ??
        (ref.proposalId ? decisionByProposalId.get(ref.proposalId) ?? decisionById.get(ref.proposalId) : undefined);
      const overlay = decisionMemoryOverlay({
        kind: ref.kind,
        ...(ledger ? { ledger } : {}),
        ...(decision ? { decision } : {}),
        ...(options.asOf ? { asOf: options.asOf } : {}),
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {})
      });
      if (Object.keys(overlay).length === 0) return chunk;
      // SQLite is the newer truth, so the overlay wins over what the vector was indexed with.
      return { ...chunk, metadata: { ...(chunk.metadata ?? {}), ...overlay } };
    });
  } catch (err) {
    console.warn(
      "[decision-memory-hydration] lookup failed, using vector metadata only:",
      err instanceof Error ? err.message : String(err)
    );
    return chunks;
  }
}
