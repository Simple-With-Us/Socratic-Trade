/**
 * Episodic experience memory (2026-07-04 composite expert review, section A item 1 — [Both]):
 * "Retrieve episodic decision memory (closest historical analogs) at decision time."
 *
 * Two halves live here:
 *
 *  1. WRITE — `recordClosedLotExperience`: on every closed lot (hooked fire-and-forget from
 *     `performance.recordFillFromProposal` when a sell/cover fill lands), embed a state vector of
 *     the ENTRY situation — the 8 factor sub-scores, `entryMarketRegime`, macro/breadth snapshot,
 *     thesisTag, sector, and the entry rationale — together with the realized outcome
 *     `{returnPct, holdingDays, riskExit, mae, mfe}` as metadata, into a dedicated
 *     `source="experience-memory"` namespace keyed by the ENTRY proposalId. The doc carries
 *     `doc_type="socratic-decision"` so the decision-time retrieval pass below finds experiences
 *     and proposal-time decision cases (socratic-memory.ts) in one query.
 *
 *  2. READ — `retrieveDecisionExperiences`: a second retrieval pass per run over doc types
 *     `['socratic-decision','coach-note','lesson']` (coach-note/lesson writers land via parallel
 *     lanes — this consumes the doc_types), with the query built as a SITUATION SKETCH (regime +
 *     thesis/factor hints + evidence summary — deliberately NOT the generic filings query), k-NN
 *     retrieving the closest priors across ALL symbols. Same-run neighbors are excluded (no
 *     leaking this run's own freshly-indexed cases back into its prompt) and the result is
 *     stamped as-of (retrieval passes `asOf` so nothing dated after the stamp is admitted — no
 *     lookahead on replay). Nearest priors with OPPOSITE realized sign are labeled
 *     COUNTEREXAMPLE rather than filtered — feeding the dissent habit, not curating a winner reel.
 *     Analog prompt lines are packed at retrieve time via `formatAnalogCard` (situation +
 *     return_pct / holding_days / risk_exit + short rationale). Full SocraticDecisionCase JSON
 *     never enters the prompt. One COUNTEREXAMPLE slot is reserved from the over-ask set when
 *     any opposite-sign neighbor exists.
 *
 *     ST-4692: a card now also says WHAT HAPPENED to the idea (executed, halved by Red, vetoed
 *     by Red, blocked), the critic's one-line argument, the outcome with its horizon ladder, and
 *     the proposer / reviewer model classes. Those facts are hydrated from SQLite at read time
 *     (decision-memory-hydration.ts, one batched lookup per retrieval), so vectors written before
 *     the change get the richer card with no re-embedding. COUNTEREXAMPLE now means "outcome sign
 *     differs from the majority of the analogs shown", for decision cases as well as closed lots.
 *
 *     ST-4539 added the missing same-symbol/strategy/setup weighting: because the pass is
 *     cross-symbol by design, the fetched set is re-ranked boost-only by
 *     `past-decision-cases.ts`'s `applyPastCaseAffinityWeighting` before the top-k slice.
 *
 * Product philosophy: everything here is ADVISORY evidence for the Bull AND Bear prompts
 * (evidence parity). Nothing in this module gates, blocks, or sizes anything, and every failure
 * degrades to "no analogs block" rather than breaking a run or a fill record.
 */
import { envFlagOn } from "./rag/env-flag";
import { normalizeSymbol } from "./money";
import {
  compactHorizonLadder,
  decisionActionLabel,
  decisionRedVerdict,
  finalActionToken,
  isAppRuleWrittenIdea,
  isExitSide,
  modelClassDisplayLabel,
  modelIdentityMetadata,
  parseDecisionRedVerdict,
  PROPOSER_LABEL_APP_RULE,
  PROPOSER_LABEL_OWNER,
  redReviewFlags,
  redReviewMetadata,
  scrubRedReviewFailureText,
  UNGRADED_FINAL_ACTIONS,
  type DecisionRedVerdict,
  type RedReviewFlags
} from "./decision-memory-facts";
import { enqueueMemoryWrite } from "./db-memory-outbox";
import type { ContextDocument, RetrievalStatus, RetrievedChunk, StoreContextsResult } from "./vector-db";
import type { FillEvent, FillSource, MarketFactorBreakdown, TradeProposal } from "./types";
import { bumpVectorDocRetrieved } from "./db-memory-lifecycle";
import { applyMemoryDecayWeighting, memoryDecayWeightingEnabled } from "./memory-decay";

/** Source tag for closed-lot experience vectors — the "dedicated namespace" within the index. */
export const EXPERIENCE_MEMORY_SOURCE = "experience-memory";

/**
 * Doc types the decision-time episodic pass retrieves over. `socratic-decision` covers both the
 * proposal-time case files (socratic-memory.ts) and the closed-lot experience vectors written
 * here; `coach-note` and `lesson` are consumed when their writer lanes land — retrieving them
 * today is a harmless no-match until then.
 */
export const EPISODIC_DOC_TYPES = ["socratic-decision", "coach-note", "lesson"] as const;

/** The 8 factor sub-scores embedded into every experience state vector (keys of ScoringWeights). */
export const EXPERIENCE_FACTOR_KEYS = [
  "liquidity",
  "momentum",
  "value",
  "quality",
  "volatility",
  "sentiment",
  "positioning",
  "diversification"
] as const;

/**
 * Opt-OUT flag (default ON, like reranking): set EXPERIENCE_MEMORY=off to disable both the
 * closed-lot write hook and the decision-time retrieval pass.
 */
export function experienceMemoryEnabled(): boolean {
  return envFlagOn("EXPERIENCE_MEMORY", true);
}

/** Mechanical stop-driven exit tags — closing under one of these marks the lot `risk_exit`. */
const RISK_EXIT_THESIS_TAGS = new Set(["Risk-Exit", "Synthetic Stop"]);

function compact(value: string | undefined, maxChars = 400): string {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  if (!trimmed) return "n/a";
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars).trimEnd()}…` : trimmed;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Calendar days between two ISO timestamps, rounded to 2dp; undefined when either is missing/invalid. */
export function holdingDaysBetween(entryAt?: string, exitAt?: string): number | undefined {
  if (!entryAt || !exitAt) return undefined;
  const entry = Date.parse(entryAt);
  const exit = Date.parse(exitAt);
  if (!Number.isFinite(entry) || !Number.isFinite(exit) || exit < entry) return undefined;
  return round2((exit - entry) / 86_400_000);
}

export interface ClosedLotExperienceInput {
  userId: string;
  connectedAccountId?: string;
  accountEnvironment?: "paper" | "live";
  accountNumber: string;
  symbol: string;
  side: "long" | "short";
  /** Side-adjusted realized return % for the closed lot (positive = the trade worked). */
  returnPct: number;
  pnl: number;
  entryAt?: string;
  exitAt: string;
  /** Run that opened the lot (decision run) — used for same-run exclusion at retrieval time. */
  entryRunId?: string;
  exitRunId?: string;
  /** ENTRY proposal id — the key of the experience vector per the review spec. */
  entryProposalId?: string;
  exitProposalId?: string;
  /** Closing fill id — accession disambiguator for proposal-less exits (bracket legs). */
  exitFillId?: string;
  /** Honest marker when the close was a broker-native bracket leg, not an app exit proposal. */
  exitKind?: "bracket";
  thesisTag?: string;
  entryMarketRegime?: string;
  sector?: string;
  confidence?: number;
  /** The 8 factor sub-scores at entry (stamped into the entry fill's raw by recordFillFromProposal). */
  factorBreakdown?: Partial<Record<(typeof EXPERIENCE_FACTOR_KEYS)[number], number>> & { weightedTotal?: number };
  /** Market breadth % at entry (macro/scan snapshot stamped at entry), when available. */
  entryBreadthPct?: number;
  entryRationale?: string;
  exitThesisTag?: string;
  exitRationale?: string;
  /** True when the lot was closed by a mechanical stop-driven exit (Risk-Exit / Synthetic Stop). */
  riskExit: boolean;
  mae?: number;
  mfe?: number;
  /**
   * ST-4692: who proposed and who reviewed the ENTRY proposal, and Red's verdict on it, read from
   * the entry fill's proposal snapshot. METADATA only, never embedded text (model identity in the
   * text would pull analogs toward "same model" instead of "same situation").
   */
  entryProposedByModel?: string;
  entryReviewedByModel?: string;
  entryRedVerdict?: DecisionRedVerdict;
  /** What the entry proposal's flags prove about how Red's verdict was handled (a half size that
   *  went to the owner at full size, an override), so the card never claims a haircut or an owner
   *  approval the record does not show. */
  entryRedReviewFlags?: RedReviewFlags;
}

/**
 * Build the embeddable experience document for one closed lot. Text carries the full state sketch
 * (so Voyage embeds the situation AND the rationale); metadata carries the machine-readable
 * realized outcome for retrieval-time labeling (counterexamples, similarity, exclusions).
 */
export function buildClosedLotExperienceDocument(input: ClosedLotExperienceInput): ContextDocument {
  const symbol = normalizeSymbol(input.symbol);
  const factorLine = EXPERIENCE_FACTOR_KEYS
    .map((key) => {
      const value = input.factorBreakdown?.[key];
      return typeof value === "number" && Number.isFinite(value) ? `${key}=${round2(value)}` : undefined;
    })
    .filter(Boolean)
    .join(" ");
  const outcomeParts = [
    `return_pct=${round2(input.returnPct)}`,
    ...(input.entryAt ? [`holding_days=${holdingDaysBetween(input.entryAt, input.exitAt) ?? "n/a"}`] : []),
    `risk_exit=${input.riskExit}`,
    ...(typeof input.mae === "number" ? [`mae=${round2(input.mae)}`] : []),
    ...(typeof input.mfe === "number" ? [`mfe=${round2(input.mfe)}`] : [])
  ];

  const text = [
    "Experience memory: closed lot with realized outcome",
    `ticker: ${symbol}`,
    `side: ${input.side}`,
    `thesis_tag: ${input.thesisTag ?? "n/a"}`,
    `entry_market_regime: ${input.entryMarketRegime ?? "n/a"}`,
    `sector: ${input.sector ?? "n/a"}`,
    `entry_factor_scores: ${factorLine || "n/a"}`,
    `macro_snapshot_at_entry: ${typeof input.entryBreadthPct === "number" ? `market_breadth_pct=${round2(input.entryBreadthPct)}` : "n/a"}`,
    ...(typeof input.confidence === "number" ? [`entry_confidence: ${input.confidence}`] : []),
    `entry_rationale: ${compact(input.entryRationale)}`,
    `exit_reason: ${compact(input.exitRationale)}${input.exitThesisTag ? ` (${input.exitThesisTag})` : ""}`,
    `realized_outcome: ${outcomeParts.join("; ")}`,
    `entry_at: ${input.entryAt ?? "n/a"}`,
    `exit_at: ${input.exitAt}`
  ].join("\n");

  const holdingDays = holdingDaysBetween(input.entryAt, input.exitAt);
  const factorMetadata: Record<string, number> = {};
  for (const key of EXPERIENCE_FACTOR_KEYS) {
    const value = input.factorBreakdown?.[key];
    if (typeof value === "number" && Number.isFinite(value)) factorMetadata[`factor_${key}`] = round2(value);
  }

  return {
    text,
    metadata: {
      symbol,
      source: EXPERIENCE_MEMORY_SOURCE,
      // Keyed by the ENTRY proposalId (the decision the outcome belongs to); the exit fill id
      // disambiguates partial closes of one entry across multiple exits.
      accession: `exp:${input.entryProposalId ?? "no-proposal"}:${input.exitProposalId ?? input.exitFillId ?? "manual"}`,
      timestamp: input.exitAt,
      doc_type: "socratic-decision",
      memory_kind: "experience",
      memory_scope: "account",
      // ST-4692: same identity keys as a decision case (socratic-memory.ts). A closed lot is by
      // definition an executed idea; `red_verdict` is what lets a card say Red halved it.
      ...modelIdentityMetadata({ greenModel: input.entryProposedByModel, redModel: input.entryReviewedByModel }),
      ...(input.entryRedVerdict ? { red_verdict: input.entryRedVerdict } : {}),
      ...(input.entryRedReviewFlags ? redReviewMetadata(input.entryRedReviewFlags) : {}),
      executed: true,
      side: input.side,
      return_pct: round2(input.returnPct),
      pnl_usd: round2(input.pnl),
      risk_exit: input.riskExit,
      ...(typeof holdingDays === "number" ? { holding_days: holdingDays } : {}),
      ...(typeof input.mae === "number" ? { mae: round2(input.mae) } : {}),
      ...(typeof input.mfe === "number" ? { mfe: round2(input.mfe) } : {}),
      ...(input.entryProposalId ? { proposal_id: input.entryProposalId } : {}),
      ...(input.exitProposalId ? { exit_proposal_id: input.exitProposalId } : {}),
      ...(input.exitFillId ? { exit_fill_id: input.exitFillId } : {}),
      ...(input.exitKind ? { exit_kind: input.exitKind } : {}),
      ...(input.entryRunId ? { run_id: input.entryRunId } : {}),
      ...(input.exitRunId ? { exit_run_id: input.exitRunId } : {}),
      ...(input.thesisTag ? { thesis_tag: input.thesisTag } : {}),
      ...(input.entryMarketRegime ? { entry_market_regime: input.entryMarketRegime } : {}),
      ...(input.sector ? { sector: input.sector } : {}),
      ...(typeof input.confidence === "number" ? { confidence: input.confidence } : {}),
      ...(input.connectedAccountId ? { connected_account_id: input.connectedAccountId } : {}),
      ...(input.accountEnvironment ? {
        account_environment: input.accountEnvironment,
        transfer_state: "not_applicable"
      } : {}),
      ...factorMetadata
    }
  };
}

function proposalFromFillRaw(fill: FillEvent | undefined): (TradeProposal & Record<string, unknown>) | undefined {
  const raw = fill?.raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const proposal = (raw as Record<string, unknown>).proposal;
  if (!proposal || typeof proposal !== "object") return undefined;
  return proposal as TradeProposal & Record<string, unknown>;
}

/**
 * Proposer / reviewer / Red verdict of the entry proposal (ST-4692). The fill snapshot holds the
 * proposal as it stood at fill time, so the reviewer is the LAST one (a proposal can be re-reviewed
 * and keeps only its last review). No snapshot means no claim: every field stays undefined.
 */
function entryModelFactsFromProposal(
  proposal: (TradeProposal & Record<string, unknown>) | undefined
): Pick<ClosedLotExperienceInput, "entryProposedByModel" | "entryReviewedByModel" | "entryRedVerdict" | "entryRedReviewFlags"> {
  if (!proposal) return {};
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const verdict =
    proposal.redTeamVerdict && typeof proposal.redTeamVerdict === "object" ? proposal.redTeamVerdict : undefined;
  const proposedBy = text(proposal.proposedByModel);
  const reviewedBy = text(proposal.reviewedByModel) ?? text(verdict?.model);
  const finalSizeReview =
    proposal.finalSizeReview && typeof proposal.finalSizeReview === "object" ? proposal.finalSizeReview : undefined;
  return {
    ...(proposedBy ? { entryProposedByModel: proposedBy } : {}),
    ...(reviewedBy ? { entryReviewedByModel: reviewedBy } : {}),
    entryRedVerdict: decisionRedVerdict(verdict),
    entryRedReviewFlags: redReviewFlags({
      verdict,
      rationale: typeof proposal.rationale === "string" ? proposal.rationale : undefined,
      // The owner consented to the final broker-adjusted size (strategy-execution.ts).
      ownerOverride: Boolean(text(finalSizeReview?.ownerOverrideAppliedAt))
    })
  };
}

function factorBreakdownFromFillRaw(fill: FillEvent | undefined): MarketFactorBreakdown | undefined {
  const raw = fill?.raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const breakdown = (raw as Record<string, unknown>).factorBreakdown;
  if (!breakdown || typeof breakdown !== "object" || Array.isArray(breakdown)) return undefined;
  return breakdown as MarketFactorBreakdown;
}

function breadthFromFillRaw(fill: FillEvent | undefined): number | undefined {
  const raw = fill?.raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const breadth = (raw as Record<string, unknown>).scanBreadthPct;
  return typeof breadth === "number" && Number.isFinite(breadth) ? breadth : undefined;
}

export interface RecordClosedLotExperienceInput {
  userId?: string;
  connectedAccountId?: string;
  accountNumber: string;
  source: FillSource;
  /** The just-inserted closing (sell/cover) fill. */
  closingFill: FillEvent;
  /** The closing proposal (exit reason / mechanical-exit tags). Absent for broker-native
   *  bracket exit legs, which have no app proposal — never synthesized (ST-4653). */
  closingProposal?: TradeProposal;
  /** Bracket container (parent) broker order id of a broker-originated exit leg. When set, the
   *  experience is written ONLY for the FIFO lot provably opened by that container's opening fill. */
  bracketParentOrderId?: string;
}

/**
 * Write hook: called fire-and-forget from `performance.recordFillFromProposal` after a closing
 * (sell/cover) fill is inserted. Replays the account's fills through the SAME FIFO accounting the
 * scorecards use (`calculatePnl`) to find exactly the lots THIS fill closed, resolves each lot's
 * ENTRY fill (for the entry proposal / factor snapshot / proposalId key), and embeds one
 * experience document per closed entry-lot.
 *
 * Best-effort by design: returns null (never throws) when the vector store isn't configured, the
 * closing fill isn't an accounting fill yet, or no matching open lot existed. Live fills sit at
 * `pending_reconciliation` until the broker confirms — that is NOT a lost write: strategy-execution.ts
 * re-fires this hook when the receipt flips to `filled` (the only point live closed lots ever become
 * experience memory), and ST-4653 broker-native bracket exit legs fire it from fill-reconciliation.ts.
 * A genuine vector-store failure is enqueued to the memory-write outbox (db-memory-outbox.ts) for
 * bounded durable retry rather than dropped.
 *
 * Proposal-optional bracket path (ST-4653): a broker-native bracket exit leg has no closing
 * proposal. With `bracketParentOrderId` set, the write happens only for the FIFO lot opened by
 * that container's opening fill, is tagged exit_kind "bracket" / risk_exit, and keys its
 * accession by the entry proposal + closing fill id. Booking dedupe (broker order id) plus
 * storeContexts content-hash dedup keep replays from duplicating the experience.
 */
export async function recordClosedLotExperienceCore(
  input: RecordClosedLotExperienceInput
): Promise<StoreContextsResult | null> {
  if (!experienceMemoryEnabled()) return null;
  // Opening fills never close a lot — guard here as well as at call sites.
  if (input.closingFill.side !== "sell" && input.closingFill.side !== "cover") return null;
  try {
    const userId = input.userId ?? "local";
    const [{ listFillEvents }, { calculatePnl }, { storeContexts }] = await Promise.all([
      import("./db"),
      import("./performance"),
      import("./vector-db")
    ]);
    const fills = listFillEvents(input.accountNumber, input.source, undefined, userId);
    const { closedLots } = calculatePnl(fills);
    const closingSymbol = normalizeSymbol(input.closingFill.symbol);
    let matched = closedLots.filter(
      (lot) => lot.symbol === closingSymbol && lot.exitAt === input.closingFill.filledAt
    );
    // Bracket legs (ST-4653): key strictly by the FIFO entry lot opened by the bracket
    // container's opening fill (brokerOrderId === parent container id). No provable entry
    // fill, no FIFO lot at its entry stamp/price, or an ambiguous same-stamp/price opening
    // set means no write — never guess which lot a broker exit closed.
    let bracketEntryFill: FillEvent | undefined;
    if (input.bracketParentOrderId) {
      bracketEntryFill = fills.find(
        (fill) =>
          fill.brokerOrderId === input.bracketParentOrderId &&
          (fill.side === "buy" || fill.side === "short") &&
          normalizeSymbol(fill.symbol) === closingSymbol
      );
      if (!bracketEntryFill) return null;
      const sameStampOpenings = fills.filter(
        (fill) =>
          normalizeSymbol(fill.symbol) === closingSymbol &&
          fill.side === bracketEntryFill!.side &&
          fill.filledAt === bracketEntryFill!.filledAt &&
          fill.price === bracketEntryFill!.price &&
          fill.id !== bracketEntryFill!.id
      );
      if (sameStampOpenings.length > 0) return null;
      matched = matched.filter(
        (lot) => lot.entryAt === bracketEntryFill!.filledAt && lot.entryPrice === bracketEntryFill!.price
      );
    }
    if (matched.length === 0) return null;

    const riskExit = input.bracketParentOrderId
      ? true
      : Boolean(input.closingProposal && RISK_EXIT_THESIS_TAGS.has(input.closingProposal.tradeThesisTag));
    const documents: ContextDocument[] = matched.map((lot) => {
      // Resolve the ENTRY fill for this lot (proposalId key + entry-state snapshot). entryAt +
      // symbol + entry side is unique per fill row in practice (one fill per proposal placement).
      const wantEntrySide = lot.side === "short" ? "short" : "buy";
      const entryFill =
        bracketEntryFill ??
        fills.find(
          (fill) =>
            normalizeSymbol(fill.symbol) === closingSymbol &&
            fill.side === wantEntrySide &&
            fill.filledAt === lot.entryAt
        );
      const entryProposal = proposalFromFillRaw(entryFill);
      return buildClosedLotExperienceDocument({
        userId,
        connectedAccountId: input.connectedAccountId,
        accountEnvironment: input.source,
        accountNumber: input.accountNumber,
        symbol: closingSymbol,
        side: lot.side ?? "long",
        returnPct: lot.returnPct,
        pnl: lot.pnl,
        entryAt: lot.entryAt,
        exitAt: input.closingFill.filledAt,
        entryRunId: lot.entryRunId,
        exitRunId: input.closingFill.runId,
        entryProposalId: entryFill?.proposalId,
        exitProposalId: input.closingFill.proposalId,
        ...(input.bracketParentOrderId
          ? { exitFillId: input.closingFill.id, exitKind: "bracket" as const }
          : {}),
        thesisTag: lot.thesisTag,
        entryMarketRegime: lot.regime,
        sector: lot.sector,
        confidence: lot.confidence,
        factorBreakdown: factorBreakdownFromFillRaw(entryFill),
        entryBreadthPct: breadthFromFillRaw(entryFill),
        entryRationale: entryProposal?.rationale,
        exitThesisTag:
          input.closingProposal?.tradeThesisTag ?? (input.bracketParentOrderId ? "Bracket Exit" : undefined),
        exitRationale:
          input.closingProposal?.rationale ??
          (input.bracketParentOrderId
            ? "Broker-native bracket exit leg executed at the broker (no app exit proposal)."
            : undefined),
        riskExit,
        mae: lot.mae,
        mfe: lot.mfe,
        ...entryModelFactsFromProposal(entryProposal)
      });
    });

    return await storeContexts(documents, userId, {
      dedupKeyPrefix: EXPERIENCE_MEMORY_SOURCE,
      scope: "private"
    });
  } catch (err) {
    // Propagate genuine write failures: the public wrapper below enqueues a durable retry, and the
    // outbox drain calls this core directly so it can count the failure toward the attempt cap.
    throw err;
  }
}

/**
 * Fail-open public wrapper (the money-path write hook): never throws. On a genuine write failure it
 * warns, enqueues the input to the memory-write outbox for bounded durable retry (ST-4678), and
 * returns null — exactly the prior best-effort contract, plus the retry.
 */
export async function recordClosedLotExperience(
  input: RecordClosedLotExperienceInput
): Promise<StoreContextsResult | null> {
  try {
    return await recordClosedLotExperienceCore(input);
  } catch (err) {
    // The experience write must never affect fill recording or the money path.
    console.warn(
      "[experience-memory] closed-lot experience write failed:",
      err instanceof Error ? err.message : String(err)
    );
    enqueueMemoryWrite("closed-lot-experience", input, input.userId ?? "local", err);
    return null;
  }
}

/**
 * Backfill/re-embed support (corpus-reembed, 2026-07-18): reconstruct EVERY historical closed-lot
 * experience document for one account, not just the ones matching a single just-closed fill.
 * Mirrors `recordClosedLotExperience`'s per-lot construction (entry-fill/proposal resolution,
 * factor breakdown, risk-exit classification) but additionally resolves the EXIT fill/proposal per
 * lot — `recordClosedLotExperience` gets those directly from its caller's `closingFill`/
 * `closingProposal` inputs, which don't exist for a full historical replay.
 *
 * Deliberately does NOT touch `recordClosedLotExperience` or `buildClosedLotExperienceDocument`:
 * this is purely additive so the live write-hook (money-path-adjacent — feeds the Bull/Bear
 * decision prompt) keeps its exact existing behavior. Read-only: never writes to the vector store
 * itself. Callers decide how/where to embed the returned documents.
 */
export async function listClosedLotExperienceDocumentsForAccount(input: {
  userId: string;
  connectedAccountId?: string;
  accountEnvironment: FillSource;
  accountNumber: string;
}): Promise<ContextDocument[]> {
  const [{ listFillEvents }, { calculatePnl }] = await Promise.all([
    import("./db"),
    import("./performance")
  ]);
  const fills = listFillEvents(input.accountNumber, input.accountEnvironment, undefined, input.userId);
  const { closedLots } = calculatePnl(fills);

  return closedLots
    .filter((lot): lot is typeof lot & { exitAt: string } => Boolean(lot.exitAt))
    .map((lot) => {
      const symbol = normalizeSymbol(lot.symbol ?? "");
      const wantEntrySide = lot.side === "short" ? "short" : "buy";
      const wantExitSide = lot.side === "short" ? "cover" : "sell";
      const entryFill = fills.find(
        (fill) =>
          normalizeSymbol(fill.symbol) === symbol && fill.side === wantEntrySide && fill.filledAt === lot.entryAt
      );
      const exitFill = fills.find(
        (fill) =>
          normalizeSymbol(fill.symbol) === symbol && fill.side === wantExitSide && fill.filledAt === lot.exitAt
      );
      const entryProposal = proposalFromFillRaw(entryFill);
      const exitProposal = proposalFromFillRaw(exitFill);
      const riskExit = Boolean(
        exitProposal?.tradeThesisTag && RISK_EXIT_THESIS_TAGS.has(exitProposal.tradeThesisTag)
      );
      return buildClosedLotExperienceDocument({
        userId: input.userId,
        connectedAccountId: input.connectedAccountId,
        accountEnvironment: input.accountEnvironment,
        accountNumber: input.accountNumber,
        symbol,
        side: lot.side ?? "long",
        returnPct: lot.returnPct,
        pnl: lot.pnl,
        entryAt: lot.entryAt,
        exitAt: lot.exitAt,
        entryRunId: lot.entryRunId,
        exitRunId: exitFill?.runId,
        entryProposalId: entryFill?.proposalId,
        exitProposalId: exitFill?.proposalId,
        thesisTag: lot.thesisTag,
        entryMarketRegime: lot.regime,
        sector: lot.sector,
        confidence: lot.confidence,
        factorBreakdown: factorBreakdownFromFillRaw(entryFill),
        entryBreadthPct: breadthFromFillRaw(entryFill),
        entryRationale: entryProposal?.rationale,
        exitThesisTag: exitProposal?.tradeThesisTag,
        exitRationale: exitProposal?.rationale,
        riskExit,
        mae: lot.mae,
        mfe: lot.mfe,
        ...entryModelFactsFromProposal(entryProposal)
      });
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// Decision-time retrieval (read hook, called from the strategy run loop)
// ─────────────────────────────────────────────────────────────────────────────

export interface SituationCandidate {
  symbol: string;
  sector?: string;
  dominantFactor?: string;
  /** 1-line evidence bulletins from the scan (congress/insider/technical etc.). */
  evidence?: string[];
  /**
   * Set by callers for candidates appended past the top-N scan slice specifically because the
   * symbol is a held (open) position — not because it scored into the top-N. Lets the sketch
   * builder below include held names beyond its top-3 cutoff without widening the cutoff for
   * ordinary (non-held) scan candidates.
   */
  held?: boolean;
}

/** Hard cap on candidates folded into the sketch text, so a large held-position book can never
 *  make the situation-sketch query unbounded: total selected (top-3 scan + held overflow) never
 *  exceeds this cap. In the common case (3+ scan candidates) that's top-3 + up to 3 extra held
 *  names; if fewer than 3 scan candidates are passed, the held budget grows to fill the cap
 *  (e.g. 1 scan candidate leaves room for up to 5 held names). */
const SITUATION_SKETCH_MAX_CANDIDATES = 6;

/**
 * Build the SITUATION SKETCH query for episodic retrieval: current regime + candidate factor/
 * sector hints + evidence summary. Deliberately NOT the generic "significant financial events,
 * SEC filings" query the filings pass uses — the point is to match past decision SITUATIONS,
 * not filing content.
 *
 * Candidate selection: the top-3 (by input order — callers pass scan-ranked candidates first)
 * PLUS any `held: true` candidates beyond that cutoff, so sell/hold/trim decisions on a held
 * position outside the top-3 still reach the episodic query text — capped at
 * SITUATION_SKETCH_MAX_CANDIDATES total so query length stays bounded regardless of book size.
 * Non-held callers (or callers that never set `held`) see byte-identical behavior to a plain
 * slice(0, 3).
 */
export function buildSituationSketch(input: { regime: string; candidates: SituationCandidate[] }): string {
  const topThree = input.candidates.slice(0, 3);
  const extraHeld = input.candidates.slice(3).filter((candidate) => candidate.held);
  const budget = Math.max(0, SITUATION_SKETCH_MAX_CANDIDATES - topThree.length);
  const selected = [...topThree, ...extraHeld.slice(0, budget)];
  const candidateLines = selected.map((candidate) => {
    const parts = [normalizeSymbol(candidate.symbol)];
    if (candidate.sector) parts.push(`sector ${candidate.sector}`);
    if (candidate.dominantFactor) parts.push(`dominant factor ${candidate.dominantFactor}`);
    const evidence = (candidate.evidence ?? []).slice(0, 2).map((line) => compact(line, 120)).filter((l) => l !== "n/a");
    if (evidence.length > 0) parts.push(`evidence: ${evidence.join(" | ")}`);
    return parts.join(", ");
  });
  return [
    `Trading situation: market regime ${input.regime}.`,
    candidateLines.length > 0 ? `Candidates under consideration: ${candidateLines.join("; ")}.` : "",
    "Looking for the closest prior decisions, realized outcomes, owner coaching, and lessons from similar setups."
  ]
    .filter(Boolean)
    .join(" ");
}

export interface InjectedMemoryRef {
  id: string;
  docType?: string;
  kind: "analog" | "coaching";
  counterexample?: boolean;
  score?: number;
  relevanceScore?: number;
}

/**
 * Typed retrieval-status receipt (typed-retrieval-status, 2026-07-06) — mirrors
 * `RetrievalStatus` from vector-db.ts but adds the two conditions specific to THIS caller:
 * `flag_off` (experienceMemoryEnabled() is false, so retrieval never ran) and `ok_empty` (the
 * pipeline ran and returned "ok"/"no_memory" from vector-db but same-run exclusion or the
 * analog/coaching split left nothing to inject). Advisory receipt only — never changes which
 * chunks are injected.
 */
export type ExperienceRetrievalStatus = "flag_off" | "budget_skipped" | "lookup_failed" | "ok_empty" | "ok";

export interface ExperienceRetrievalResult {
  /** Labeled prompt block for Bull AND Bear, or undefined when nothing was retrieved. */
  analogsBlock?: string;
  /** Labeled owner-coaching prompt block (doc_type coach-note), or undefined when none. */
  coachingBlock?: string;
  /** Raw chunks behind each block (for rag attributions on the decision cases). */
  analogChunks: RetrievedChunk[];
  coachingChunks: RetrievedChunk[];
  /** Every injected memory id — persisted per run so retrieval-usefulness scoring can join later. */
  injected: InjectedMemoryRef[];
  /** The as-of stamp the retrieval ran under (no chunk dated after this was admitted). */
  asOf: string;
  /** The situation-sketch query used (recoverable for replay/debug). */
  query: string;
  topAnalogSimilarity?: number;
  /** Typed retrieval-status receipt — see `ExperienceRetrievalStatus`. */
  status: ExperienceRetrievalStatus;
}

function chunkMeta(chunk: RetrievedChunk, key: string): unknown {
  return chunk.metadata?.[key];
}

const ANALOG_CARD_MAX_CHARS = 1500;
const ANALOG_CARD_MAX_LINES = 12;
const ANALOG_CARD_CAP = 8;
/**
 * Size of the whole analog block (header plus cards).  Raised from 6,000 in ST-4692: the cards
 * gained the action / outcome / critic / models lines, so a full card is about 1,040 characters
 * where it was about 650, and the old cap dropped the block from eight analogs to five.  The
 * owner asked for the models to make MORE use of past decisions, so the cap follows the card:
 * eight full cards (8 x about 1,040), the header (about 650 since it states the sign convention
 * and what is not graded), the separators and the COUNTEREXAMPLE labels (on at most half the
 * cards) come to about 9,100.  The fit measures each candidate block with the labels it will
 * really carry, so eight cards of up to about 1,100 characters with three labels still fit under
 * 9,600.  Cards well over that size can still cost the block its eighth analog.
 *
 * Room for it: the block is one of four items in the prompt's "learning" evidence family
 * (strategy.ts applyEvidenceBudget: 28,000 characters for the family, 48,000 with the filings
 * family), ranked after owner coaching and learned context and ahead of the reflection summary.
 * Nothing else shortens it on the way into the Green prompt or the in-run Red review.
 */
export const ANALOG_BLOCK_MAX_CHARS = 9600;

function analogMeta(chunk: RetrievedChunk, keys: string[]): unknown {
  const md = chunk.metadata ?? {};
  for (const key of keys) {
    const value = md[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function analogStr(chunk: RetrievedChunk, keys: string[]): string | undefined {
  const value = analogMeta(chunk, keys);
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed && trimmed !== "n/a" ? trimmed : undefined;
}

function analogNum(chunk: RetrievedChunk, keys: string[]): number | undefined {
  const value = analogMeta(chunk, keys);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function analogBool(chunk: RetrievedChunk, keys: string[]): boolean | undefined {
  const value = analogMeta(chunk, keys);
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true" || value === "yes") return true;
  if (value === 0 || value === "0" || value === "false" || value === "no") return false;
  return undefined;
}

function analogFmt(value: number): string {
  const n = round2(value);
  return Number.isInteger(n) ? String(n) : String(n);
}

function analogTextField(text: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`(?:^|\\n)${escaped}:\\s*(.+)`, "i"));
  const value = match?.[1]?.replace(/\s+/g, " ").trim();
  if (!value || value === "n/a") return undefined;
  return value;
}

function analogOutcomeScalar(text: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`\\b${escaped}\\s*[=:]\\s*([^;\\n]+)`, "i"));
  const value = match?.[1]?.replace(/\s+/g, " ").trim();
  return value && value !== "n/a" ? value : undefined;
}

function looksLikeJsonDump(text: string): boolean {
  const trimmed = text.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return false;
  if (trimmed.length < 80) return false;
  if (/"greenTeamRationale"|"redTeamVerdict"|"ragAttributions"|"policyDecision"|"evidenceRefs"/.test(trimmed)) {
    return true;
  }
  const quotes = trimmed.match(/"/g);
  return trimmed.startsWith("{") && (quotes?.length ?? 0) > 24;
}

function tryParseCaseObject(text: string): Record<string, unknown> | undefined {
  if (!looksLikeJsonDump(text)) return undefined;
  try {
    const parsed = JSON.parse(text.trim()) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function analogSideLabel(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.replace(/\s+/g, " ").trim().toLowerCase();
  if (!s || s === "n/a") return undefined;
  if (s === "buy" || s === "long") return "long";
  // A cover CLOSES a short (ST-4692, D10): labelled "short" it read like an open short position.
  // "sell" and "cover" stay as they are, so an exit card says it is an exit.
  if (s === "short") return "short";
  return s;
}

/** The raw order side of an analog (decision cases: buy / sell / short / cover). */
function analogRawSide(chunk: RetrievedChunk, text: string, parsed: Record<string, unknown> | undefined): string | undefined {
  return analogStr(chunk, ["side"]) ?? analogTextField(text, "side") ?? caseString(parsed, ["side"]);
}

function analogTicker(raw?: string): string | undefined {
  if (!raw) return undefined;
  const t = raw.replace(/\s+/g, " ").trim();
  if (!t || t === "n/a") return undefined;
  if (t.toUpperCase() === "PORTFOLIO") return "PORTFOLIO";
  return normalizeSymbol(t);
}

const ANALOG_BOILERPLATE_LINE =
  /^(Experience memory:|Socratic institutional memory case|Durable lesson from a Socratic decision case)\b/i;
const ANALOG_SKIP_LABELED_LINE =
  /^(ticker|side|thesis_tag|entry_market_regime|sector|entry_factor_scores|macro_snapshot_at_entry|entry_confidence|exit_reason|realized_outcome|entry_at|exit_at|timestamp|final_action|authority|red_verdict|broker_argument|critic_counter_argument|policy_outcome|autonomy_override|rag_contribution|evidence|outcome|lessons|coach_notes|decision_id|entry_rationale|lesson):/i;

function unstructuredRationale(text: string): string | undefined {
  if (looksLikeJsonDump(text)) return undefined;
  const cleaned = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !ANALOG_BOILERPLATE_LINE.test(line) && !ANALOG_SKIP_LABELED_LINE.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || undefined;
}

function caseString(obj: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") {
      const trimmed = value.replace(/\s+/g, " ").trim();
      if (trimmed && trimmed !== "n/a") return trimmed;
    }
  }
  return undefined;
}

function caseReturnPct(obj: Record<string, unknown> | undefined): number | undefined {
  if (!obj) return undefined;
  const direct = obj.returnPct ?? obj.return_pct ?? obj.realizedReturnPct;
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  const outcome = obj.outcome;
  if (outcome && typeof outcome === "object" && !Array.isArray(outcome)) {
    const rp = (outcome as Record<string, unknown>).returnPct ?? (outcome as Record<string, unknown>).return_pct;
    if (typeof rp === "number" && Number.isFinite(rp)) return rp;
  }
  return undefined;
}

function analogNumFromText(text: string, keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = analogOutcomeScalar(text, key);
    if (!raw) continue;
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function analogBoolFromText(text: string, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const raw = analogOutcomeScalar(text, key)?.toLowerCase();
    if (!raw) continue;
    if (raw === "true" || raw === "yes" || raw === "1") return true;
    if (raw === "false" || raw === "no" || raw === "0") return false;
  }
  return undefined;
}

const ANALOG_CRITIC_MAX_CHARS = 220;
const ANALOG_OUTCOME_MAX_CHARS = 300;
const ANALOG_RATIONALE_MAX_CHARS = 400;
const ANALOG_RATIONALE_WITH_CRITIC_MAX_CHARS = 300;

/** A closed-lot experience document, as opposed to a proposal-time decision case. */
function isExperienceAnalog(chunk: RetrievedChunk, text: string): boolean {
  return (
    analogStr(chunk, ["memory_kind"]) === "experience" ||
    /^(?:\[Published:[^\]]*\]\s*)?Experience memory:/i.test(text.trimStart())
  );
}

/**
 * Red's verdict on the idea: metadata first (written by the indexer since ST-4692, or hydrated
 * from SQLite at read time), then the document text, then a legacy JSON case. An older Red-veto
 * case names the veto only in its policy line, so that is read too.
 */
function analogRedVerdict(
  chunk: RetrievedChunk,
  text: string,
  parsed: Record<string, unknown> | undefined
): DecisionRedVerdict | undefined {
  const direct =
    parseDecisionRedVerdict(analogMeta(chunk, ["red_verdict"])) ??
    parseDecisionRedVerdict(analogTextField(text, "red_verdict"));
  if (direct) return direct;
  const legacy = parsed?.redTeamVerdict;
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
    return decisionRedVerdict(legacy as TradeProposal["redTeamVerdict"]);
  }
  if (/\bred_team_veto\b/i.test(analogTextField(text, "policy_outcome") ?? "")) return "reject";
  return undefined;
}

/** The critic's one-line argument, or undefined when Red said nothing usable. */
function analogCriticLine(
  chunk: RetrievedChunk,
  text: string,
  parsed: Record<string, unknown> | undefined,
  redVerdict: DecisionRedVerdict | undefined
): string | undefined {
  // An unavailable review carries a failure description in `reason`, not an argument.
  if (redVerdict === "unavailable") return undefined;
  const legacy = parsed?.redTeamVerdict;
  const raw =
    analogStr(chunk, ["critic_argument"]) ??
    analogTextField(text, "critic_counter_argument") ??
    (legacy && typeof legacy === "object" && !Array.isArray(legacy)
      ? caseString(legacy as Record<string, unknown>, ["reason"])
      : undefined);
  if (!raw || /^No explicit critic objection/i.test(raw)) return undefined;
  // A vector written before decision-memory-8 can carry a failed review's text in its objections.
  return `critic: ${compact(scrubRedReviewFailureText(raw), ANALOG_CRITIC_MAX_CHARS)}`;
}

/**
 * The outcome line: status and basis, benchmark alpha, the horizon ladder with benchmark excess,
 * and the 5-day would-have return for an untraded idea. The headline return is already in the card
 * header. A closed lot's own realized numbers are in the header too, so its line adds only the
 * excursion (MAE / MFE). Returns undefined when nothing has been measured yet.
 *
 * Every word is checked against what the record proves (ST-4692, D10 and decision-memory-1/x1):
 *  - An executed EXIT (sell / cover) is never graded: the engine finds no lot the fill opened, so
 *    its status stays "open" for good.  It reads "exit filled, not graded", never "position still
 *    open"; its ladder is the move after the exit (side-adjusted, see the block header).
 *  - "unresolvable" reads "not measurable", with no realized / counterfactual word.
 *  - A placed or executed idea whose numbers were measured from its reference price (before the
 *    order filled) says so instead of "realized" or "not traded".
 *  - An idea that expired, was withdrawn or was never placed says "not graded".
 */
function analogOutcomeLine(
  chunk: RetrievedChunk,
  text: string,
  facts: { experience: boolean; finalAction?: string; executed?: boolean; side?: string }
): string | undefined {
  if (facts.experience) {
    const mae = analogNum(chunk, ["mae"]) ?? analogNumFromText(text, ["mae"]);
    const mfe = analogNum(chunk, ["mfe"]) ?? analogNumFromText(text, ["mfe"]);
    if (mae === undefined && mfe === undefined) return undefined;
    return `outcome: realized${mae !== undefined ? ` | mae ${analogFmt(mae)}` : ""}${mfe !== undefined ? ` | mfe ${analogFmt(mfe)}` : ""}`;
  }
  const action = finalActionToken(facts.finalAction);
  const traded = facts.executed === true || action === "FILLED" || action === "PLACED" || action === "PLACING";
  const outcomeText = analogTextField(text, "outcome");
  const textStatus = outcomeText?.split(";")[0]?.trim().toLowerCase();
  const status = analogStr(chunk, ["outcome_status"])?.toLowerCase() ?? (textStatus && /^[a-z_-]+$/.test(textStatus) ? textStatus : undefined);
  const basis =
    analogStr(chunk, ["outcome_basis"])?.toLowerCase() ??
    (outcomeText ? analogOutcomeScalar(outcomeText, "basis")?.toLowerCase() : undefined) ??
    (facts.executed === true
      ? "fill"
      : facts.finalAction
        ? /^(PLACED|FILLED)$/i.test(facts.finalAction.trim())
          ? "fill"
          : "counterfactual"
        : undefined);
  const alpha = analogNum(chunk, ["alpha_pct"]) ?? (outcomeText ? analogNumFromText(outcomeText, ["alpha_pct"]) : undefined);
  const ladder =
    analogStr(chunk, ["outcome_horizons"]) ??
    compactHorizonLadder(outcomeText?.match(/\bhorizons:\s*(.+?)(?:;\s*note=|$)/i)?.[1]);
  const wouldHave5d = basis === "counterfactual" ? analogNum(chunk, ["cf_return_5d"]) : undefined;

  const measured = status !== undefined && status !== "pending";
  if (!measured && !ladder && alpha === undefined && wouldHave5d === undefined) {
    return UNGRADED_FINAL_ACTIONS.has(action) ? "outcome: not graded" : undefined;
  }
  const maturing = status === "open";
  const exit = isExitSide(facts.side);
  if (exit && basis === "fill" && (maturing || !measured)) {
    const exitLabel = facts.executed === true || action === "FILLED" ? "exit filled, not graded" : "exit order sent, not graded";
    const parts = [exitLabel, ...(ladder ? [`after the exit: ${ladder}`] : [])];
    return `outcome: ${compact(parts.join(" | "), ANALOG_OUTCOME_MAX_CHARS)}`;
  }
  // "realized" is only ever said of a closed position: an open one is still maturing.
  const basisLabel =
    status === "unresolvable"
      ? undefined
      : basis === "fill"
        ? maturing
          ? "position still open"
          : "realized"
        : basis === "counterfactual"
          ? traded
            ? "counterfactual, measured from the reference price, not the fill"
            : maturing
              ? "counterfactual so far, not traded"
              : "counterfactual, not traded"
          : maturing
            ? "still maturing"
            : undefined;
  const statusLabel = status === "unresolvable" ? "not measurable" : measured ? status : "partial";
  const parts = [
    `${statusLabel}${basisLabel ? ` (${basisLabel})` : ""}`,
    ...(alpha !== undefined ? [`alpha_pct ${analogFmt(alpha)}`] : []),
    ...(ladder ? [ladder] : []),
    ...(wouldHave5d !== undefined ? [`5d would-have return ${wouldHave5d > 0 ? "+" : ""}${analogFmt(wouldHave5d)}%`] : [])
  ];
  return `outcome: ${compact(parts.join(" | "), ANALOG_OUTCOME_MAX_CHARS)}`;
}

/** Proposer / reviewer model CLASSES (never raw slugs) as a short provenance line. */
function analogModelsLine(
  chunk: RetrievedChunk,
  idea: { thesis?: string; regime?: string },
  redVerdict: DecisionRedVerdict | undefined
): string | undefined {
  // An owner-staged trade has no proposing model; say so instead of naming one (amendment A).
  // Neither has an idea the app's own rules wrote (a protective exit, a funding sell, a synthetic
  // stop): it is named as an app rule, never left looking like a model nobody recorded.  The
  // ledger's verdict arrives through hydration; a card whose ledger row is not written yet is
  // recognised by its own thesis tag and regime, with the same rule the ledger uses.
  const attribution = analogStr(chunk, ["green_attribution"]);
  const proposerClass = modelClassDisplayLabel(analogMeta(chunk, ["green_model_class"]));
  const proposer =
    attribution === "manual"
      ? PROPOSER_LABEL_OWNER
      : attribution === "system"
        ? PROPOSER_LABEL_APP_RULE
        : proposerClass ?? (isAppRuleWrittenIdea({ thesisTag: idea.thesis, regime: idea.regime }) ? PROPOSER_LABEL_APP_RULE : undefined);
  // An unavailable review keeps the id of the model that FAILED (statistics count it), but no
  // model reviewed the idea, so the card never names a reviewer class for it (decision-memory-3).
  // An idea Red never reviewed names no reviewer at all.
  const reviewer =
    redVerdict === "unavailable"
      ? "unavailable"
      : redVerdict === "not-reviewed"
        ? undefined
        : modelClassDisplayLabel(analogMeta(chunk, ["red_model_class"]));
  if (!proposer && !reviewer) return undefined;
  return `models: ${[proposer ? `proposer ${proposer}` : undefined, reviewer ? `reviewer ${reviewer}` : undefined]
    .filter(Boolean)
    .join("; ")}`;
}

/**
 * Retrieve-side analog card (~400–1500 chars, 6–12 lines max). Packs what happened to the idea,
 * its outcome, the critic's argument, situation + realized scalars and a short rationale. Never
 * dumps a SocraticDecisionCase JSON blob into the prompt.
 *
 * Reads ONLY the chunk (metadata first, then its text), so the strategy loop's own call renders
 * exactly the card that went into the prompt block. Facts hydrated from SQLite arrive as extra
 * metadata keys on the chunk (decision-memory-hydration.ts), not as a second argument.
 */
export function formatAnalogCard(chunk: RetrievedChunk): string {
  const text = typeof chunk.text === "string" ? chunk.text : "";
  const parsed = tryParseCaseObject(text);

  const symbol =
    analogTicker(analogStr(chunk, ["symbol"])) ??
    analogTicker(analogTextField(text, "ticker")) ??
    analogTicker(caseString(parsed, ["symbol"]));
  const rawSide = analogRawSide(chunk, text, parsed);
  const side =
    analogSideLabel(analogStr(chunk, ["side"])) ??
    analogSideLabel(analogTextField(text, "side")) ??
    analogSideLabel(caseString(parsed, ["side"]));
  const thesis =
    analogStr(chunk, ["thesis_tag", "thesis", "tradeThesisTag"]) ??
    analogTextField(text, "thesis_tag") ??
    caseString(parsed, ["thesisTag", "thesis", "tradeThesisTag"]);
  const regime =
    analogStr(chunk, ["entry_market_regime", "regime"]) ??
    analogTextField(text, "entry_market_regime") ??
    caseString(parsed, ["regime", "entryMarketRegime"]);
  const returnPct =
    analogNum(chunk, ["return_pct", "realizedReturnPct"]) ??
    analogNumFromText(text, ["return_pct", "realizedReturnPct"]) ??
    caseReturnPct(parsed);
  const holdingDays =
    analogNum(chunk, ["holding_days", "holdingDays"]) ??
    analogNumFromText(text, ["holding_days", "holdingDays"]);
  const riskExit =
    analogBool(chunk, ["risk_exit", "riskExit"]) ??
    analogBoolFromText(text, ["risk_exit", "riskExit"]);

  const headerBits = [`ANALOG ${symbol ?? "n/a"}${side ? ` ${side}` : ""}`];
  if (thesis) headerBits.push(`thesis ${thesis}`);
  if (returnPct !== undefined) headerBits.push(`return_pct ${analogFmt(returnPct)}`);
  if (holdingDays !== undefined) headerBits.push(`holding_days ${analogFmt(holdingDays)}`);
  if (riskExit !== undefined) headerBits.push(`risk_exit ${riskExit ? "yes" : "no"}`);
  if (regime) headerBits.push(`regime ${regime}`);

  const situationParts: string[] = [];
  const sector = analogStr(chunk, ["sector"]) ?? analogTextField(text, "sector");
  if (sector) situationParts.push(sector);
  const factors = analogTextField(text, "entry_factor_scores");
  if (factors) situationParts.push(factors);
  const macro = analogTextField(text, "macro_snapshot_at_entry");
  if (macro) situationParts.push(macro);
  // Vectors written before decision-memory-8 can carry a failed Red review's provider text (model
  // slugs, quota messages) in the evidence and rationale lines; the card never shows it.
  const evidence = analogTextField(text, "evidence");
  if (evidence && !/^No structured evidence/i.test(evidence)) {
    situationParts.push(compact(scrubRedReviewFailureText(evidence), 220));
  }
  const situation = situationParts.length > 0 ? compact(situationParts.join("; "), 400) : undefined;

  const rationaleSource =
    analogTextField(text, "entry_rationale") ??
    analogTextField(text, "broker_argument") ??
    analogTextField(text, "lesson") ??
    analogTextField(text, "rationale") ??
    caseString(parsed, ["greenTeamRationale", "rationale", "thesis", "lesson"]) ??
    unstructuredRationale(text);

  // ST-4692: what happened to the idea. Before this a vetoed case read exactly like an executed
  // one and a half veto was invisible.
  const experience = isExperienceAnalog(chunk, text);
  const redVerdict = analogRedVerdict(chunk, text, parsed);
  const finalAction =
    analogStr(chunk, ["final_action"]) ?? analogTextField(text, "final_action") ?? caseString(parsed, ["status"]);
  // A closed lot is an executed idea by definition, whatever its (older) metadata carries.
  const executed = analogBool(chunk, ["executed"]) ?? (experience ? true : undefined);
  const actionLabel = decisionActionLabel({
    executed,
    finalAction,
    redVerdict,
    // What the stored flags prove (written by the indexer, or hydrated from SQLite).
    agentOverride: analogBool(chunk, ["red_agent_override"]) === true,
    ownerOverride: analogBool(chunk, ["red_owner_override"]) === true,
    halfNotApplied: analogBool(chunk, ["red_half_not_applied"]) === true
  });
  const criticLine = analogCriticLine(chunk, text, parsed, redVerdict);
  // The block that holds the cards has a fixed size, so a card that now carries the critic's
  // side gives the proposer's side a little less room: both arguments, about the same weight.
  const rationale = rationaleSource
    ? compact(scrubRedReviewFailureText(rationaleSource), criticLine ? ANALOG_RATIONALE_WITH_CRITIC_MAX_CHARS : ANALOG_RATIONALE_MAX_CHARS)
    : undefined;

  // Short structured lines first, long free text last: the overflow trim below works from the
  // END, so a card that runs long gives up rationale characters, never the outcome.
  const lines = [
    headerBits.join(" | "),
    actionLabel ? `action: ${actionLabel}` : undefined,
    analogOutcomeLine(chunk, text, { experience, finalAction, executed, side: rawSide }),
    criticLine,
    analogModelsLine(chunk, { thesis, regime }, redVerdict),
    situation ? `situation: ${situation}` : undefined,
    rationale && rationale !== "n/a" ? `rationale: ${rationale}` : undefined
  ].filter((line): line is string => Boolean(line));

  let kept = lines.slice(0, ANALOG_CARD_MAX_LINES);
  let card = kept.join("\n");
  if (card.length <= ANALOG_CARD_MAX_CHARS) return card;
  while (card.length > ANALOG_CARD_MAX_CHARS && kept.length > 1) {
    const last = kept[kept.length - 1]!;
    const overflow = card.length - ANALOG_CARD_MAX_CHARS;
    if (last.length > 80) {
      kept[kept.length - 1] = compact(last, Math.max(48, last.length - overflow - 1));
    } else {
      kept = kept.slice(0, -1);
    }
    card = kept.join("\n");
  }
  if (card.length > ANALOG_CARD_MAX_CHARS) {
    return `${card.slice(0, ANALOG_CARD_MAX_CHARS).trimEnd()}…`;
  }
  return card;
}

/**
 * Which of the analogs are COUNTEREXAMPLES: those whose outcome sign differs from the MAJORITY of
 * the analogs shown (ST-4692). Before this the label meant "negative return_pct in metadata", so
 * a set of all losers was labeled "opposite sign" card after card, and a decision case (which had
 * no such metadata) was never labeled. With no dissent (all one sign, or nothing graded) nothing
 * is labeled. On an exact tie the losers are the dissent: the block exists to break a winner reel.
 */
function counterexampleIdsFor(analogs: RetrievedChunk[]): Set<string> {
  let positive = 0;
  let negative = 0;
  for (const chunk of analogs) {
    const sign = realizedSign(chunk);
    if (sign === 1) positive += 1;
    else if (sign === -1) negative += 1;
  }
  const ids = new Set<string>();
  if (positive === 0 || negative === 0) return ids;
  const minoritySign = negative > positive ? 1 : -1;
  for (const chunk of analogs) {
    if (realizedSign(chunk) === minoritySign) ids.add(chunk.id);
  }
  return ids;
}

/**
 * Top-k analogs with one dissenting slot reserved: when every graded analog in the window has
 * the same outcome sign, the nearest opposite-sign neighbor from the over-ask set replaces the
 * last card. Symmetric since ST-4692: an all-loser window reserves a winner. A window with no
 * graded analog reserves nothing, because there is no sign to be opposite to.
 */
function selectAnalogChunks(ordered: RetrievedChunk[], window: RetrievedChunk[]): RetrievedChunk[] {
  const analogWindow = window.filter((chunk) => chunk.doc_type !== "coach-note").slice(0, ANALOG_CARD_CAP);
  const analogPool = ordered.filter((chunk) => chunk.doc_type !== "coach-note");
  const hasPositive = analogWindow.some((chunk) => realizedSign(chunk) === 1);
  const hasNegative = analogWindow.some((chunk) => realizedSign(chunk) === -1);
  if (hasPositive === hasNegative) return analogWindow;
  const wantedSign = hasPositive ? -1 : 1;
  const reserved = analogPool.find((chunk) => realizedSign(chunk) === wantedSign);
  if (!reserved) return analogWindow;
  if (analogWindow.some((chunk) => chunk.id === reserved.id)) return analogWindow;
  if (analogWindow.length === 0) return [reserved];
  return [...analogWindow.slice(0, -1), reserved];
}

/**
 * The label on a dissenting card.  "outcome sign", not "realized sign": a vetoed or blocked idea's
 * outcome is a counterfactual, and the card's own outcome line says so (decision-memory-7).
 */
export const COUNTEREXAMPLE_LABEL = "[COUNTEREXAMPLE — opposite outcome sign]";

function analogsBlockHeader(asOf: string, topAnalogSimilarity: number | undefined): string {
  // Model-facing text.  The sign convention is stated once here (and once in the system prompt):
  // without it a sell's +0.6% reads as "the price rose after the sale" when it fell (D10).
  return `CLOSEST HISTORICAL ANALOGS (episodic memory, advisory; as of ${asOf}${
    typeof topAnalogSimilarity === "number" ? `; top-analog similarity ${topAnalogSimilarity.toFixed(2)}` : ""
  }). Each card says what happened to the idea (action) and how it turned out (outcome); a counterfactual outcome is what an idea that was NOT traded would have returned. Returns are side-adjusted: positive means the decided direction worked (for a sell or a short, the price fell). Filled exits, and ideas that expired, were withdrawn or were never placed, are not graded. Entries labeled COUNTEREXAMPLE had the OPPOSITE outcome sign from most analogs shown (on an even split, the ones that lost) — weigh them as dissent, not noise.`;
}

function maxSimilarity(chunks: RetrievedChunk[]): number | undefined {
  let top: number | undefined;
  for (const chunk of chunks) {
    const similarity =
      typeof chunk.relevanceScore === "number" ? chunk.relevanceScore : typeof chunk.score === "number" ? chunk.score : undefined;
    if (similarity !== undefined && (top === undefined || similarity > top)) top = similarity;
  }
  return top;
}

interface PackedAnalogsBlock {
  block?: string;
  /** The analogs whose cards are IN the block, in block order (the only ones injected). */
  kept: RetrievedChunk[];
  /** Labels computed over `kept`, so "most analogs shown" is about the cards actually shown. */
  counterexampleIds: Set<string>;
  topAnalogSimilarity?: number;
}

/**
 * Fit the cards to ANALOG_BLOCK_MAX_CHARS, with the dissent labelled among the cards that fit
 * (decision-memory-7).  Labelling first and dropping cards after could leave the labelled cards
 * as the majority of what was shown.  Each candidate set is measured as the block it would really
 * be: its own header and the labels its own minority carries (at most half the cards), so a block
 * never gives up an analog for label room it would not use.  Dropping a card never adds a label,
 * so every cut makes the block shorter.
 *
 * When the block runs long it drops cards from the END, but never the last card of an outcome
 * sign: a reserved dissent card (selectAnalogChunks puts it last) survives the cut, which is what
 * the block exists to show.
 */
function packAnalogsBlock(asOf: string, analogChunks: RetrievedChunk[]): PackedAnalogsBlock {
  const candidates = analogChunks.slice(0, ANALOG_CARD_CAP);
  if (candidates.length === 0) return { kept: [], counterexampleIds: new Set() };
  const cards = new Map(candidates.map((chunk) => [chunk.id, formatAnalogCard(chunk)]));
  const render = (chunks: RetrievedChunk[]) => {
    const counterexampleIds = counterexampleIdsFor(chunks);
    const topAnalogSimilarity = maxSimilarity(chunks);
    const block = [
      analogsBlockHeader(asOf, topAnalogSimilarity),
      ...chunks.map((chunk) => {
        const card = cards.get(chunk.id) ?? "";
        return counterexampleIds.has(chunk.id) ? `${COUNTEREXAMPLE_LABEL}\n${card}` : card;
      })
    ].join("\n\n");
    return { block, counterexampleIds, topAnalogSimilarity };
  };
  let kept = candidates;
  let rendered = render(kept);
  while (kept.length > 1 && rendered.block.length > ANALOG_BLOCK_MAX_CHARS) {
    const signCount = (sign: number) => kept.filter((chunk) => realizedSign(chunk) === sign).length;
    let drop = kept.length - 1;
    for (let index = kept.length - 1; index >= 0; index -= 1) {
      const sign = realizedSign(kept[index]!);
      if (sign === undefined || signCount(sign) > 1) {
        drop = index;
        break;
      }
    }
    kept = kept.filter((_, index) => index !== drop);
    rendered = render(kept);
  }
  const { block, counterexampleIds, topAnalogSimilarity } = rendered;
  return { block, kept, counterexampleIds, ...(topAnalogSimilarity !== undefined ? { topAnalogSimilarity } : {}) };
}

/**
 * Outcome sign of one analog, from metadata `return_pct`. A closed lot always carried it; a
 * decision case carries it since ST-4692 (written by the indexer, and hydrated from SQLite for
 * vectors written earlier). The return is side-adjusted, so for an idea that was not traded a
 * positive sign means "it would have made money".
 */
function realizedSign(chunk: RetrievedChunk): number | undefined {
  const value = analogNum(chunk, ["return_pct", "realizedReturnPct"]);
  if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return undefined;
  return value > 0 ? 1 : -1;
}

export interface RetrieveDecisionExperiencesInput {
  userId: string;
  /** Current run id — neighbors written by THIS run are excluded (no self-retrieval). */
  runId: string;
  regime: string;
  candidates: SituationCandidate[];
  /**
   * Thesis tags the candidates would be tagged with (deterministic scorer), for the ST-4539
   * past-case affinity re-rank's thesis boost.  Optional; omitted means no thesis boost.
   */
  thesisTags?: string[];
  connectedAccountId?: string;
  /** As-of stamp; defaults to now. Chunks dated after this are never admitted (no lookahead). */
  asOf?: string;
  /** How many neighbors to keep across analogs+coaching (review suggests 5-10; default 8). */
  k?: number;
  /** Strategy-run deadline. Aborts the underlying query embed / dense read. */
  signal?: AbortSignal;
}

/**
 * Decision-time episodic retrieval: k-NN over `['socratic-decision','coach-note','lesson']`
 * across ALL symbols, queried with the situation sketch, same-run neighbors excluded, as-of
 * stamped. Returns labeled prompt blocks plus the injected ids for per-run persistence.
 */
export async function retrieveDecisionExperiences(
  input: RetrieveDecisionExperiencesInput
): Promise<ExperienceRetrievalResult> {
  const asOf = input.asOf ?? new Date().toISOString();
  const query = buildSituationSketch({ regime: input.regime, candidates: input.candidates });
  const empty: ExperienceRetrievalResult = {
    analogChunks: [],
    coachingChunks: [],
    injected: [],
    asOf,
    query,
    status: "flag_off"
  };
  if (!experienceMemoryEnabled()) return empty;

  const k = Math.min(10, Math.max(5, input.k ?? 8));
  let chunks: RetrievedChunk[] = [];
  // Typed retrieval-status receipt (typed-retrieval-status, 2026-07-06): populated by
  // retrieveContextDetailed's onStatus callback below. Advisory only — never affects `chunks`.
  // Held in an object (not a bare `let`) so TS doesn't narrow the read below to the closure's
  // capture-time literal type across the intervening `await`.
  const vectorStatusRef: { value: RetrievalStatus } = { value: "ok" };
  try {
    const { retrieveContextDetailed, defaultMinScore, formatChunkWithProvenance } = await import("./vector-db");
    // Over-ask by a small margin so same-run exclusion below doesn't leave us short of k.
    const fetched = await retrieveContextDetailed(
      query,
      normalizeSymbol(input.candidates[0]?.symbol ?? "PORTFOLIO"),
      k + 4,
      input.userId,
      {
        docType: [...EPISODIC_DOC_TYPES],
        // Analogs are cross-symbol by design: the same setup on a different ticker is exactly
        // the kind of prior the review wants surfaced.
        matchAllSymbols: true,
        asOf,
        minScore: defaultMinScore(),
        connectedAccountId: input.connectedAccountId,
        // Account-scoped episodic memory PLUS this user's pooled user-level lessons (post-mortem
        // thesis x regime vectors carry memory_scope "user" and no connected_account_id).
        accountScope: "exact-or-user",
        runId: input.runId,
        ...(input.signal ? { signal: input.signal } : {}),
        onStatus: (s) => {
          vectorStatusRef.value = s;
        }
      }
    );
    // Same-run / future-neighbor exclusion: a case this run just indexed (decision run OR exit
    // run stamped with this runId) must not be retrieved back into this run's own prompt.
    const eligible = fetched.filter(
      (chunk) =>
        chunkMeta(chunk, "run_id") !== input.runId && chunkMeta(chunk, "exit_run_id") !== input.runId
    );
    // Soft-archive exclusion (OD-7, 2026-11-25): the weekly soft-archive sweep marks losing
    // aged docs archived_at; that mark's only read-side consumer is here. Fail-open exactly
    // like every lifecycle read -- a missing migration/table, a busy DB, or any error leaves
    // the eligible order untouched (an unreadable archive ledger can never empty the prompt).
    let live = eligible;
    try {
      const { listArchivedVectorIds } = await import("./db-memory-lifecycle");
      const archivedIds = listArchivedVectorIds(input.userId, eligible.map((chunk) => chunk.id));
      if (archivedIds.size > 0) {
        live = eligible.filter((chunk) => !archivedIds.has(chunk.id));
      }
    } catch {
      // Fail open to the incoming order.
    }
    // Advisory usefulness re-rank (retrieval-usefulness join, handoff 4.1): doc types whose past
    // injections preceded better matured outcomes rank somewhat higher. RANK-STABLE: the nudge is
    // a bounded ±10% multiplier on an RRF-style positional base over the INCOMING order, so the
    // upstream ordering semantics (similarity sort or HYBRID_RETRIEVAL's RRF-fused order) are
    // preserved exactly when multipliers are equal (neutral prior for unseen kinds, off-switch
    // RETRIEVAL_USEFULNESS_WEIGHTING=off). NEVER excludes a kind and NEVER fails retrieval — any
    // error falls open to the incoming order above.
    let ordered = live;
    try {
      const { applyRetrievalUsefulnessWeighting } = await import("./retrieval-usefulness");
      ordered = applyRetrievalUsefulnessWeighting(live, input.userId);
    } catch {
      // Kody 4701858671: never fall back past the archived-id filter — a throw here must
      // keep the live set, or soft-archived ids re-enter the prompt on the weighting error path.
      ordered = live;
    }
    // Past-decision case affinity (ST-4539): the pass above is deliberately CROSS-SYMBOL
    // (`matchAllSymbols: true`), so before ST-4539 a prior on the very ticker being decided —
    // same thesis, same regime — ranked no better than an unrelated name that merely embedded
    // nearby. This BOOST-ONLY, rank-stable re-rank over the chunks ALREADY fetched (no extra
    // query/embed/DB read, so the caller's retrieval deadline is unchanged) lifts those. It only
    // reorders; nothing is excluded, demoted, or written, and every failure falls open to the
    // incoming order. READ-side only, so it cannot reach the learned-context semantic gate or the
    // human approval queue (ST-3843 / ST-4448). Off-switch PAST_DECISION_CASE_AFFINITY=off.
    try {
      const { applyPastCaseAffinityWeighting, caseAffinityContextFromCandidates } = await import(
        "./past-decision-cases"
      );
      ordered = applyPastCaseAffinityWeighting(ordered, caseAffinityContextFromCandidates(input));
    } catch {
      // Fail open to the incoming order — `ordered` is already the usefulness-weighted order.
    }
    // Bounded recency nudge (ST-4652): composed LAST, after the usefulness and affinity
    // re-ranks, so outcome-earned importance and same-symbol affinity keep their say and
    // recency only perturbs within its documented +/-15% positional band. ON by default
    // (OD-7, owner-approved 2026-11-25); `RAG_MEMORY_DECAY_WEIGHTING=off` returns `ordered`
    // untouched, preserving the pre-ST-4652 ordering byte-for-byte. Age is read from each
    // chunk's own stamped date, so a missing vector_doc_lifecycle row can never change the
    // order; undated chunks are neutral. Pure in-memory pass -- no extra query, embed, or
    // DB read.
    try {
      if (memoryDecayWeightingEnabled()) {
        ordered = applyMemoryDecayWeighting(ordered, Date.now());
      }
    } catch {
      // Fail open to the incoming order — `ordered` is already the affinity-weighted order.
    }
    // Read-time hydration (ST-4692, amendment F). Memory vectors already carry `decision_id` /
    // `proposal_id`, so the Red verdict, final action, outcome and model classes are filled in
    // from SQLite (decision ledger first, then socratic_decisions) as extra metadata keys. Every
    // HISTORICAL vector gets the richer card at once, with no re-embedding. One batched lookup for
    // the whole fetched set (never one per card), AFTER every re-rank so ordering is untouched and
    // BEFORE the counterexample pick, which needs a decision case's outcome sign. Fail-open: any
    // error leaves the chunks exactly as retrieved.
    try {
      const { hydrateDecisionMemoryChunks } = await import("./decision-memory-hydration");
      ordered = hydrateDecisionMemoryChunks(ordered, { userId: input.userId, asOf });
    } catch (err) {
      console.warn(
        "[experience-memory] decision-memory hydration unavailable, using vector metadata only:",
        err instanceof Error ? err.message : String(err)
      );
    }
    chunks = ordered.slice(0, k);

    const coachingChunks = chunks.filter((chunk) => chunk.doc_type === "coach-note");
    // Only the analogs whose cards fit the block are returned and recorded as injected, and the
    // COUNTEREXAMPLE labels are computed over exactly those (decision-memory-7): the persisted
    // `experience_retrieval` ids then name what really entered the prompt, and the strategy loop's
    // re-render of each returned chunk finds its card in the block.
    // "Top-analog similarity" is the CLOSEST shown analog's similarity, not the first card's: the
    // usefulness and ST-4539 affinity re-ranks (and the reserved COUNTEREXAMPLE slot) can place a
    // lower-similarity chunk first, so it is the maximum across the analogs actually shown.
    const packed = packAnalogsBlock(asOf, selectAnalogChunks(ordered, chunks));
    const analogChunks = packed.kept;
    const counterexampleIds = packed.counterexampleIds;
    const topAnalogSimilarity = packed.topAnalogSimilarity;
    const analogsBlock = packed.block;

    const injected: InjectedMemoryRef[] = [
      ...analogChunks.map((chunk) => ({
        id: chunk.id,
        docType: chunk.doc_type,
        kind: "analog" as const,
        ...(counterexampleIds.has(chunk.id) ? { counterexample: true } : {}),
        ...(typeof chunk.score === "number" ? { score: chunk.score } : {}),
        ...(typeof chunk.relevanceScore === "number" ? { relevanceScore: chunk.relevanceScore } : {})
      })),
      ...coachingChunks.map((chunk) => ({
        id: chunk.id,
        docType: chunk.doc_type,
        kind: "coaching" as const,
        ...(typeof chunk.score === "number" ? { score: chunk.score } : {}),
        ...(typeof chunk.relevanceScore === "number" ? { relevanceScore: chunk.relevanceScore } : {})
      }))
    ];

    const coachingBlock =
      coachingChunks.length > 0
        ? [
            `OWNER COACHING (advisory; as of ${asOf}). Notes the owner attached to prior decisions — re-read before deciding on similar setups.`,
            ...coachingChunks.map((chunk) => {
              const symbol = typeof chunkMeta(chunk, "symbol") === "string" ? String(chunkMeta(chunk, "symbol")) : undefined;
              return formatChunkWithProvenance(chunk, symbol);
            })
          ].join("\n\n")
        : undefined;

    // Map vector-db's typed status onto this caller's status union. `budget_skipped`/`lookup_failed`
    // pass through unchanged; vector-db's "no_memory"/"degraded"/"ok" all collapse to this caller's
    // own "ok"/"ok_empty" split — `injected.length` is the ground truth for THIS caller (same-run
    // exclusion can empty out an otherwise-"ok" vector-db result, which "no_memory" alone wouldn't
    // capture).
    const vectorStatus = vectorStatusRef.value;
    const status: ExperienceRetrievalStatus =
      vectorStatus === "budget_skipped" || vectorStatus === "lookup_failed"
        ? vectorStatus
        : injected.length > 0
          ? "ok"
          : "ok_empty";

    try {
      bumpVectorDocRetrieved({
        userId: input.userId,
        vectorIds: injected.map((row) => row.id)
      });
    } catch {
      // Lifecycle table is additive; a missing migration/table must never fail retrieval.
    }

    return {
      analogsBlock,
      coachingBlock,
      analogChunks,
      coachingChunks,
      injected,
      asOf,
      query,
      topAnalogSimilarity,
      status
    };
  } catch (err) {
    console.warn(
      "[experience-memory] decision-time retrieval failed; continuing without analogs:",
      err instanceof Error ? err.message : String(err)
    );
    return { ...empty, status: "lookup_failed" };
  }
}
