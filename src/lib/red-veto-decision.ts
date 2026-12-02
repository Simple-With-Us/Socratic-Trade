// red-veto-decision.ts — OD-9 D5c seam (ST-4684, owner-approved 2026-11-24).
// A Bear (Red Team) veto now writes a durable socratic_decisions row with status
// "rejected" so the vetoed proposal is visible on the Decisions ledger and matures
// its 1d/1w (plus 15m/1h where sampled) counterfactual outcome through the same
// skipped-candidate join every other blocked/rejected decision uses
// (outcome-engine.ts: blocked/rejected -> getSkippedCounterfactualByRunSymbol).
//
// DEDUPE contract (nothing is double-booked, and no veto overwrites another):
//   - the decision row id is DERIVED from (runId, symbol) PLUS a proposal fingerprint
//     over STABLE identity fields only (side | thesis tag; TradeProposal carries no id),
//     so a second veto of a DIFFERENT proposal for the same symbol in the same run gets
//     its own ledger row instead of retargeting the first one (Kody #5488 HIGH finding),
//     while re-vetoes with drifted sizing numbers still upsert one row (68Lot-);
//   - a re-veto of the SAME proposal shape (strategy-run-retry regenerates the
//     proposal identically) hashes to the same id and UPSERTs one row: a pre-existing
//     row keeps its outcome, lessons and coach notes, and refreshes proposal_id to
//     the newest veto's trade_proposals row;
//   - the skipped_candidate_counterfactuals row stays the single measurement basis
//     (INSERT OR IGNORE at veto time; the signal-snapshot backfill reuses its id).
//
// Best-effort and non-fatal at the call site — the veto path must never fail a run
// because a decision row could not be written.

import { createHash } from "crypto";
import { getSocraticDecisionCase, upsertSocraticDecisionCase } from "./db";
import { normalizeSymbol } from "./money";
import { buildSocraticDecisionCase } from "./socratic-runtime";
import type { PolicyDecision, SocraticDecisionCase, StrategyAuthority, TradeProposal } from "./types";

/** Stable identity for one vetoed PROPOSAL shape.  Only STABLE identity fields hash
 *  here (side + the deterministic thesis tag; TradeProposal carries no id of its own) -
 *  volatile sizing numbers (dollarAmount/referencePrice) are deliberately excluded so
 *  the same proposal vetoed twice with slightly different numbers still UPSERTS one
 *  ledger row instead of duplicating it (Kody #5488 follow-up 68Lot-).  A genuinely
 *  different thesis/side for the same symbol still hashes apart.  */
function proposalFingerprint(proposal: TradeProposal): string {
  const canonical = [proposal.side ?? "", proposal.tradeThesisTag ?? ""].join("|");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

export function redVetoDecisionId(runId: string, symbol: string, fingerprint: string): string {
  return `red-veto:${runId}:${normalizeSymbol(symbol)}:${fingerprint}`;
}

export function recordRedVetoDecisionRow(input: {
  userId: string;
  connectedAccountId?: string;
  runId: string;
  /** The durable trade_proposals row id persisted for this veto (status rejected_by_red_team).  */
  proposalId: string;
  accountNumber?: string;
  authority: StrategyAuthority;
  proposal: TradeProposal;
  /** The Red reviewer's rejection rationale (without the red_team_veto prefix).  */
  reason: string;
  /**
   * When the veto happened, for a case written after the fact (ST-4692 D11:
   * scripts/ops/backfill-veto-decision-cases.ts).  Dates a NEW row only; an existing row keeps
   * its createdAt.  A value that does not parse as a time is ignored (the row is dated now), so
   * the backfill's own instant check refuses it.  Live callers omit it: the row is dated now.
   */
  decidedAt?: string;
}): string | undefined {
  const id = redVetoDecisionId(input.runId, input.proposal.symbol, proposalFingerprint(input.proposal));
  const decision: PolicyDecision = { approved: false, reasons: [`red_team_veto: ${input.reason}`] };
  const base = buildSocraticDecisionCase({
    id,
    userId: input.userId,
    connectedAccountId: input.connectedAccountId,
    runId: input.runId,
    proposalId: input.proposalId,
    accountNumber: input.accountNumber,
    proposal: input.proposal,
    status: "rejected",
    authority: input.authority,
    decision
  });
  const now = new Date().toISOString();
  const decidedMs = input.decidedAt === undefined ? Number.NaN : Date.parse(input.decidedAt);
  const decidedAt = Number.isFinite(decidedMs) ? new Date(decidedMs).toISOString() : now;
  const existing = getSocraticDecisionCase(id, input.userId);
  // Re-record keeps the matured outcome/lessons/coach notes and the original createdAt;
  // proposal_id moves to the newest veto's trade_proposals row so the ledger link is current.
  const caseFile: SocraticDecisionCase = existing
    ? {
        ...existing,
        ...base,
        runId: input.runId,
        proposalId: input.proposalId,
        outcome: existing.outcome,
        lessons: existing.lessons,
        coachNotes: existing.coachNotes,
        createdAt: existing.createdAt,
        updatedAt: now
      }
    : {
        ...base,
        createdAt: decidedAt,
        updatedAt: now
      };
  // createdAt reaches created_at on INSERT only, so an existing row's date never moves.
  upsertSocraticDecisionCase({ ...caseFile, userId: input.userId });
  return id;
}