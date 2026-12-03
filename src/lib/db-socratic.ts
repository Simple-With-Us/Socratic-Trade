// db-socratic.ts — durable Socratic decision case files, coaching, and framework proposals.
import "server-only";
import crypto from "crypto";
import { audit, getDb } from "./db";
import { enqueueMemoryWrite } from "./db-memory-outbox";
import { describeProviderErrorDetail, redactProviderText } from "./llm-errors";
import { mergeHorizonRows } from "./outcome-horizons";
import type {
  OrderSide,
  PolicyDecision,
  SocraticDecisionCase,
  SocraticDecisionStatus,
  SocraticEvidenceItem,
  SocraticFrameworkProposal,
  SocraticFrameworkAiReview,
  SocraticFrameworkOwnerVerb,
  SocraticFrameworkProposalStatus,
  SocraticRagAttribution,
  StrategyAuthority,
  TradeProposal
} from "./types";

type DecisionRow = {
  id: string;
  user_id: string;
  connected_account_id: string | null;
  run_id: string | null;
  proposal_id: string | null;
  account_number: string | null;
  symbol: string | null;
  side: string | null;
  status: string;
  authority: string;
  thesis: string;
  rationale: string;
  green_team_rationale: string | null;
  sizing_snapshot: string | null;
  action: string;
  thesis_tag: string | null;
  regime: string | null;
  confidence_score: number | null;
  notional: number | null;
  model: string | null;
  red_team: string | null;
  policy_decision: string | null;
  evidence: string;
  rag_attributions: string;
  dissent: string;
  outcome: string | null;
  autonomy_override: string | null;
  lessons: string;
  coach_notes: string;
  created_at: string;
  updated_at: string;
};

type FrameworkRow = {
  id: string;
  user_id: string;
  connected_account_id: string | null;
  decision_id: string | null;
  run_id: string | null;
  status: string;
  priority: string;
  subsystem: string;
  title: string;
  rationale: string;
  proposed_change: string;
  evidence: string;
  owner_verb: string | null;
  owner_response: string | null;
  ai_review: string | null;
  created_at: string;
  updated_at: string;
};

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function rowToDecision(row: DecisionRow): SocraticDecisionCase {
  return {
    id: row.id,
    userId: row.user_id,
    ...(row.connected_account_id ? { connectedAccountId: row.connected_account_id } : {}),
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.proposal_id ? { proposalId: row.proposal_id } : {}),
    ...(row.account_number ? { accountNumber: row.account_number } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.symbol ? { symbol: row.symbol } : {}),
    ...(row.side ? { side: row.side as OrderSide } : {}),
    status: row.status as SocraticDecisionStatus,
    authority: row.authority as StrategyAuthority,
    thesis: row.thesis,
    rationale: row.rationale,
    ...(row.green_team_rationale ? { greenTeamRationale: row.green_team_rationale } : {}),
    ...(row.sizing_snapshot
      ? { sizingSnapshot: parseJson<SocraticDecisionCase["sizingSnapshot"] | undefined>(row.sizing_snapshot, undefined) }
      : {}),
    action: row.action,
    ...(row.thesis_tag ? { thesisTag: row.thesis_tag } : {}),
    ...(row.regime ? { regime: row.regime } : {}),
    ...(row.confidence_score != null ? { confidenceScore: row.confidence_score } : {}),
    ...(row.notional != null ? { notional: row.notional } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.red_team ? { redTeamVerdict: parseJson<TradeProposal["redTeamVerdict"] | undefined>(row.red_team, undefined) } : {}),
    ...(row.policy_decision ? { policyDecision: parseJson<PolicyDecision | undefined>(row.policy_decision, undefined) } : {}),
    evidence: parseJson<SocraticEvidenceItem[]>(row.evidence, []),
    ragAttributions: parseJson<SocraticRagAttribution[]>(row.rag_attributions, []),
    dissent: parseJson<SocraticEvidenceItem[]>(row.dissent, []),
    ...(row.outcome ? { outcome: parseJson<SocraticDecisionCase["outcome"] | undefined>(row.outcome, undefined) } : {}),
    ...(row.autonomy_override
      ? { autonomyOverride: parseJson<SocraticDecisionCase["autonomyOverride"] | undefined>(row.autonomy_override, undefined) }
      : {}),
    lessons: parseJson<string[]>(row.lessons, []),
    coachNotes: parseJson<string[]>(row.coach_notes, [])
  };
}

function rowToFramework(row: FrameworkRow): SocraticFrameworkProposal {
  return {
    id: row.id,
    userId: row.user_id,
    ...(row.connected_account_id ? { connectedAccountId: row.connected_account_id } : {}),
    ...(row.decision_id ? { decisionId: row.decision_id } : {}),
    ...(row.run_id ? { runId: row.run_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: row.status as SocraticFrameworkProposalStatus,
    priority: row.priority as SocraticFrameworkProposal["priority"],
    subsystem: row.subsystem as SocraticFrameworkProposal["subsystem"],
    title: row.title,
    rationale: row.rationale,
    proposedChange: row.proposed_change,
    evidence: parseJson<SocraticEvidenceItem[]>(row.evidence, []),
    ...(row.owner_verb ? { ownerVerb: row.owner_verb as SocraticFrameworkOwnerVerb } : {}),
    ...(row.owner_response ? { ownerResponse: row.owner_response } : {}),
    ...(row.ai_review ? { aiReview: parseJson<SocraticFrameworkAiReview | undefined>(row.ai_review, undefined) } : {})
  };
}

function updateDecisionLifecycle(
  existing: SocraticDecisionCase,
  userId: string,
  patch: Partial<Pick<SocraticDecisionCase, "coachNotes" | "lessons">>
): SocraticDecisionCase | undefined {
  upsertSocraticDecisionCase({
    ...existing,
    userId,
    coachNotes: patch.coachNotes ?? existing.coachNotes,
    lessons: patch.lessons ?? existing.lessons
  });
  return getSocraticDecisionCase(existing.id, userId);
}

// Live in-row coach-note window. Notes beyond this cap age off into
// socratic_coach_note_archive (migration 53) instead of being silently dropped.
const COACH_NOTES_LIVE_CAP = 20;

/**
 * Shared core for both coach-note append paths (appendSocraticDecisionCoachNote and
 * attachSocraticDecisionCoachPrimitives). Archives any note(s) that age off the live window and
 * persists the live row in ONE db.transaction so a crash between the two writes can never lose a
 * note — it either has not yet aged off (still in the live row) or has already been archived
 * (row committed) before the live row commits alongside it. `extraPatch.lessons`, when supplied,
 * is written atomically with the coach-note update (used by attachSocraticDecisionCoachPrimitives'
 * lesson-promotion path) so that path performs exactly one write instead of two.
 *
 * `noteOrdinal` is a unique, monotone-going-forward per-decision ordinal used only to give the
 * new note's vector doc a stable, collision-free accession — NOT a historical index (pre-port
 * note history is unknowable, per the migration-53 comment in db.ts).
 */
function applyCoachNoteAppend(
  existing: SocraticDecisionCase,
  cleanedNote: string,
  userId: string,
  extraPatch: Partial<Pick<SocraticDecisionCase, "lessons">> = {}
): {
  coachNotes: string[];
  archivedCount: number;
  noteOrdinal: number;
  appendedAt: string;
  firstArchivedSeq?: number;
  lastArchivedSeq?: number;
} {
  const database = getDb();
  const appendedAt = new Date().toISOString();
  return database.transaction(() => {
    const archiveCountBefore = (
      database
        .prepare("SELECT COUNT(*) AS count FROM socratic_coach_note_archive WHERE user_id = ? AND decision_id = ?")
        .get(userId, existing.id) as { count: number }
    ).count;
    const noteOrdinal = archiveCountBefore + existing.coachNotes.length;
    const nextAll = [...existing.coachNotes, cleanedNote].filter(Boolean);
    const overflowCount = Math.max(0, nextAll.length - COACH_NOTES_LIVE_CAP);
    const overflow = nextAll.slice(0, overflowCount);
    const coachNotes = nextAll.slice(-COACH_NOTES_LIVE_CAP);

    let firstArchivedSeq: number | undefined;
    let lastArchivedSeq: number | undefined;
    const insertArchive = database.prepare(
      `INSERT INTO socratic_coach_note_archive (id, user_id, decision_id, connected_account_id, note, note_seq, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    overflow.forEach((noteText, index) => {
      const seq = archiveCountBefore + index;
      if (firstArchivedSeq === undefined) firstArchivedSeq = seq;
      lastArchivedSeq = seq;
      insertArchive.run(crypto.randomUUID(), userId, existing.id, existing.connectedAccountId ?? null, noteText, seq, appendedAt);
    });

    // Same transaction as the archive inserts above — see function doc comment.
    upsertSocraticDecisionCase({
      ...existing,
      userId,
      coachNotes,
      lessons: extraPatch.lessons ?? existing.lessons
    });

    return { coachNotes, archivedCount: overflow.length, noteOrdinal, appendedAt, firstArchivedSeq, lastArchivedSeq };
  })();
}

function reindexDecisionMemory(updated: SocraticDecisionCase, mode: "await" | "fire-and-forget"): Promise<void> | void {
  const run = async () => {
    const { indexSocraticDecisionMemory } = await import("./socratic-memory");
    await indexSocraticDecisionMemory(updated);
  };
  const onFailure = (err: unknown) => {
    console.warn("[db-socratic] lifecycle re-index failed:", err instanceof Error ? err.message : String(err));
    // ST-4678: durable retry instead of a dropped re-index (the outcome row itself is already saved).
    enqueueMemoryWrite("socratic-decision-reindex", { decisionId: updated.id, userId: updated.userId }, updated.userId, err);
  };
  if (mode === "await") {
    return run().catch(onFailure);
  }
  void run().catch(onFailure);
}

export function upsertSocraticDecisionCase(input: {
  id?: string;
  userId?: string;
  connectedAccountId?: string;
  runId?: string;
  proposalId?: string;
  accountNumber?: string;
  symbol?: string;
  side?: OrderSide;
  status: SocraticDecisionStatus;
  authority: StrategyAuthority;
  thesis: string;
  rationale: string;
  greenTeamRationale?: string;
  sizingSnapshot?: SocraticDecisionCase["sizingSnapshot"];
  action: string;
  thesisTag?: string;
  regime?: string;
  confidenceScore?: number;
  notional?: number;
  model?: string;
  redTeamVerdict?: TradeProposal["redTeamVerdict"];
  policyDecision?: PolicyDecision;
  evidence?: SocraticEvidenceItem[];
  ragAttributions?: SocraticRagAttribution[];
  dissent?: SocraticEvidenceItem[];
  outcome?: SocraticDecisionCase["outcome"];
  autonomyOverride?: SocraticDecisionCase["autonomyOverride"];
  lessons?: string[];
  coachNotes?: string[];
  /**
   * When the decision was made, for a row written after the fact (ST-4692 D11: the veto backfill
   * dates a historical case at its veto).  Bound to created_at on INSERT only: an existing row
   * keeps its own created_at (the ON CONFLICT list never touches it).  Omitted: now.
   */
  createdAt?: string;
}): string {
  const now = new Date().toISOString();
  const createdAt = input.createdAt ?? now;
  const id = input.id ?? input.proposalId ?? crypto.randomUUID();
  getDb()
    .prepare(
      `INSERT INTO socratic_decisions (
        id, user_id, connected_account_id, run_id, proposal_id, account_number, symbol, side, status,
        authority, thesis, rationale, green_team_rationale, sizing_snapshot, action, thesis_tag, regime,
        confidence_score, notional, model, red_team, policy_decision, evidence, rag_attributions,
        dissent, outcome, autonomy_override, lessons, coach_notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        connected_account_id = excluded.connected_account_id,
        run_id = excluded.run_id,
        proposal_id = excluded.proposal_id,
        account_number = excluded.account_number,
        symbol = excluded.symbol,
        side = excluded.side,
        status = excluded.status,
        authority = excluded.authority,
        thesis = excluded.thesis,
        rationale = excluded.rationale,
        green_team_rationale = excluded.green_team_rationale,
        sizing_snapshot = excluded.sizing_snapshot,
        action = excluded.action,
        thesis_tag = excluded.thesis_tag,
        regime = excluded.regime,
        confidence_score = excluded.confidence_score,
        notional = excluded.notional,
        model = excluded.model,
        red_team = excluded.red_team,
        policy_decision = excluded.policy_decision,
        evidence = excluded.evidence,
        rag_attributions = excluded.rag_attributions,
        dissent = excluded.dissent,
        outcome = excluded.outcome,
        autonomy_override = excluded.autonomy_override,
        lessons = excluded.lessons,
        coach_notes = excluded.coach_notes,
        updated_at = excluded.updated_at`
    )
    .run(
      id,
      input.userId ?? "local",
      input.connectedAccountId ?? null,
      input.runId ?? null,
      input.proposalId ?? null,
      input.accountNumber ?? null,
      input.symbol ?? null,
      input.side ?? null,
      input.status,
      input.authority,
      input.thesis,
      input.rationale,
      input.greenTeamRationale ?? null,
      input.sizingSnapshot ? JSON.stringify(input.sizingSnapshot) : null,
      input.action,
      input.thesisTag ?? null,
      input.regime ?? null,
      input.confidenceScore ?? null,
      input.notional ?? null,
      input.model ?? null,
      input.redTeamVerdict ? JSON.stringify(input.redTeamVerdict) : null,
      input.policyDecision ? JSON.stringify(input.policyDecision) : null,
      JSON.stringify(input.evidence ?? []),
      JSON.stringify(input.ragAttributions ?? []),
      JSON.stringify(input.dissent ?? []),
      input.outcome ? JSON.stringify(input.outcome) : null,
      input.autonomyOverride ? JSON.stringify(input.autonomyOverride) : null,
      JSON.stringify(input.lessons ?? []),
      JSON.stringify(input.coachNotes ?? []),
      createdAt,
      now
    );
  return id;
}

export function listSocraticDecisionCases(
  userId: string = "local",
  opts: { limit?: number; connectedAccountId?: string; runId?: string } = {}
): SocraticDecisionCase[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const clauses = ["user_id = ?"];
  const args: unknown[] = [userId];
  if (opts.connectedAccountId) {
    clauses.push("connected_account_id = ?");
    args.push(opts.connectedAccountId);
  }
  if (opts.runId) {
    clauses.push("run_id = ?");
    args.push(opts.runId);
  }
  args.push(limit);
  const rows = getDb()
    .prepare(`SELECT * FROM socratic_decisions WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...args) as DecisionRow[];
  return rows.map(rowToDecision);
}

export function getSocraticDecisionCase(id: string, userId: string = "local"): SocraticDecisionCase | undefined {
  const row = getDb().prepare("SELECT * FROM socratic_decisions WHERE id = ? AND user_id = ?").get(id, userId) as DecisionRow | undefined;
  return row ? rowToDecision(row) : undefined;
}

/** Accuracy-breaker feed (src/lib/accuracy-breaker.ts, docs/oss-lessons.md §8): the account's most
 *  recent matured DECISIVE outcomes (won/lost/flat) on REAL decisions only — placed/filled rows.
 *  Counterfactual outcomes of blocked/rejected proposals are excluded by decision status: avoiding
 *  a bad trade is a good call, not a miss, so counting those as losses would corrupt the streak.
 *  "unknown"/"unresolvable" terminals are excluded too (not decisive evidence either way). Newest
 *  first, by outcome.measuredAt (falling back to updated_at). */
export function listRecentDecisiveOutcomeStatuses(
  userId: string = "local",
  connectedAccountId?: string,
  limit: number = 50
): Array<{ status: "won" | "lost" | "flat"; measuredAt?: string }> {
  const capped = Math.max(1, Math.min(200, Math.floor(limit)));
  const clauses = ["user_id = ?", "status IN ('placed', 'filled')", "json_extract(outcome, '$.status') IN ('won', 'lost', 'flat')"];
  const args: unknown[] = [userId];
  if (connectedAccountId) {
    clauses.push("connected_account_id = ?");
    args.push(connectedAccountId);
  }
  args.push(capped);
  const rows = getDb()
    .prepare(
      `SELECT json_extract(outcome, '$.status') AS status, json_extract(outcome, '$.measuredAt') AS measured_at
       FROM socratic_decisions
       WHERE ${clauses.join(" AND ")}
       ORDER BY COALESCE(json_extract(outcome, '$.measuredAt'), updated_at) DESC, rowid DESC
       LIMIT ?`
    )
    .all(...args) as Array<{ status: "won" | "lost" | "flat"; measured_at: string | null }>;
  return rows.map((row) => ({ status: row.status, measuredAt: row.measured_at ?? undefined }));
}

export function appendSocraticDecisionCoachNote(id: string, note: string, userId: string = "local"): SocraticDecisionCase | undefined {
  const existing = getSocraticDecisionCase(id, userId);
  if (!existing) return undefined;
  const cleanedNote = note.trim();
  const { archivedCount, noteOrdinal, appendedAt, firstArchivedSeq, lastArchivedSeq } = applyCoachNoteAppend(existing, cleanedNote, userId);
  const updated = getSocraticDecisionCase(id, userId);
  audit("socratic_decision_coached", { decisionId: id, note }, userId, existing.connectedAccountId);
  if (archivedCount > 0) {
    audit(
      "socratic_decision_coach_notes_archived",
      { decisionId: id, count: archivedCount, firstNoteSeq: firstArchivedSeq, lastNoteSeq: lastArchivedSeq },
      userId,
      existing.connectedAccountId
    );
  }
  if (updated) {
    // An empty/whitespace-only note is a no-op append (the .filter(Boolean) inside
    // applyCoachNoteAppend drops it) — skip archive/vector emission for it entirely and fall back
    // to the plain re-index, matching the pre-port behavior of this edge case.
    if (cleanedNote) {
      // Sequential, not Promise.all: a verified vi.mock concurrent-dynamic-import race in the old
      // branch's test harness means these two dynamic imports/awaits must never run concurrently.
      void (async () => {
        await reindexDecisionMemory(updated, "await");
        const { indexCoachNoteMemory } = await import("./socratic-memory");
        await indexCoachNoteMemory(updated, cleanedNote, noteOrdinal, appendedAt);
      })().catch((err) => {
        console.warn("[db-socratic] coach-note vector write degraded:", err instanceof Error ? err.message : String(err));
        audit(
          "socratic_vector_write_degraded",
          { docType: "coach-note", decisionId: id, reason: String(err instanceof Error ? err.message : err) },
          userId,
          existing.connectedAccountId
        );
      });
    } else {
      reindexDecisionMemory(updated, "fire-and-forget");
    }
  }
  return updated;
}

export async function attachSocraticDecisionCoachPrimitives(
  id: string,
  input: {
    note: string;
    promoteTo?: "lesson" | "framework";
    lessonText?: string;
    framework?: Pick<SocraticFrameworkProposal, "priority" | "subsystem" | "title" | "rationale" | "proposedChange">;
  },
  userId: string = "local"
): Promise<{ decision: SocraticDecisionCase; frameworkProposal?: SocraticFrameworkProposal; promotedLesson?: string } | undefined> {
  const existing = getSocraticDecisionCase(id, userId);
  if (!existing) return undefined;
  const cleanedNote = input.note.trim();
  if (!cleanedNote) return undefined;
  const lessonCandidate = (input.lessonText ?? cleanedNote).trim();
  // Newly-added test: the array-dedup below makes this the correct "is this actually new" check —
  // re-promoting text already present in decision.lessons must not re-emit a lesson vector.
  const isNewLesson = input.promoteTo === "lesson" && Boolean(lessonCandidate) && !existing.lessons.includes(lessonCandidate);
  const promotedLesson =
    input.promoteTo === "lesson" && lessonCandidate
      ? [...existing.lessons, lessonCandidate].filter((value, index, list) => Boolean(value) && list.indexOf(value) === index).slice(-12)
      : existing.lessons;
  const { archivedCount, noteOrdinal, appendedAt, firstArchivedSeq, lastArchivedSeq } = applyCoachNoteAppend(existing, cleanedNote, userId, {
    lessons: promotedLesson
  });
  const updated = getSocraticDecisionCase(id, userId);
  if (!updated) return undefined;
  audit("socratic_decision_coached", { decisionId: id, note: cleanedNote }, userId, existing.connectedAccountId);
  if (archivedCount > 0) {
    audit(
      "socratic_decision_coach_notes_archived",
      { decisionId: id, count: archivedCount, firstNoteSeq: firstArchivedSeq, lastNoteSeq: lastArchivedSeq },
      userId,
      existing.connectedAccountId
    );
  }
  if (input.promoteTo === "lesson" && lessonCandidate) {
    audit("socratic_decision_coach_promoted", { decisionId: id, kind: "lesson", lesson: lessonCandidate }, userId, existing.connectedAccountId);
  }
  let frameworkProposal: SocraticFrameworkProposal | undefined;
  if (input.promoteTo === "framework") {
    const frameworkInput = input.framework;
    const frameworkId = createSocraticFrameworkProposal({
      userId,
      connectedAccountId: existing.connectedAccountId,
      decisionId: existing.id,
      runId: existing.runId,
      priority: frameworkInput?.priority ?? "medium",
      subsystem: frameworkInput?.subsystem ?? "coaching",
      title: frameworkInput?.title?.trim() || `Coach follow-up for ${existing.symbol ?? existing.thesis ?? "decision"}`,
      rationale: frameworkInput?.rationale?.trim() || cleanedNote,
      proposedChange: frameworkInput?.proposedChange?.trim() || cleanedNote,
      evidence: existing.evidence.filter((item) => item.kind === "learning" || item.kind === "framework" || item.kind === "override").slice(0, 6)
    });
    frameworkProposal = getSocraticFrameworkProposal(frameworkId, userId);
    audit("socratic_decision_coach_promoted", { decisionId: id, kind: "framework", frameworkProposalId: frameworkId }, userId, existing.connectedAccountId);
  }
  await reindexDecisionMemory(updated, "await");
  const { indexCoachNoteMemory, indexPromotedLessonMemory } = await import("./socratic-memory");
  try {
    await indexCoachNoteMemory(updated, cleanedNote, noteOrdinal, appendedAt);
  } catch (err) {
    console.warn("[db-socratic] coach-note vector write degraded:", err instanceof Error ? err.message : String(err));
    audit(
      "socratic_vector_write_degraded",
      { docType: "coach-note", decisionId: id, reason: String(err instanceof Error ? err.message : err) },
      userId,
      existing.connectedAccountId
    );
  }
  if (isNewLesson) {
    try {
      await indexPromotedLessonMemory(updated, lessonCandidate);
    } catch (err) {
      console.warn("[db-socratic] lesson vector write degraded:", err instanceof Error ? err.message : String(err));
      audit(
        "socratic_vector_write_degraded",
        { docType: "lesson", decisionId: id, reason: String(err instanceof Error ? err.message : err) },
        userId,
        existing.connectedAccountId
      );
    }
  }
  return {
    decision: updated,
    ...(frameworkProposal ? { frameworkProposal } : {}),
    ...(input.promoteTo === "lesson" && lessonCandidate ? { promotedLesson: lessonCandidate } : {})
  };
}

/**
 * Decision cases the outcome engine still owes an outcome: statuses that map to a measurable
 * forward path (placed -> fills/closed lots; blocked/rejected -> counterfactual refPrice), whose
 * outcome is absent or still 'open', and which were not re-measured more recently than
 * `measuredBefore` (bounded recheck cadence). Oldest first so long-owed cases mature first.
 */
/**
 * User-scoped read of coach notes that aged off the live window (migration 53). Cross-user ids
 * (a decision belonging to a different user) return an empty array — never another user's notes.
 */
export function listArchivedCoachNotes(
  decisionId: string,
  userId: string = "local"
): Array<{ id: string; note: string; noteSeq: number; archivedAt: string; connectedAccountId?: string }> {
  const rows = getDb()
    .prepare(
      `SELECT id, note, note_seq, archived_at, connected_account_id
       FROM socratic_coach_note_archive
       WHERE user_id = ? AND decision_id = ?
       ORDER BY note_seq ASC`
    )
    .all(userId, decisionId) as Array<{
      id: string;
      note: string;
      note_seq: number;
      archived_at: string;
      connected_account_id: string | null;
    }>;
  return rows.map((row) => ({
    id: row.id,
    note: row.note,
    noteSeq: row.note_seq,
    archivedAt: row.archived_at,
    ...(row.connected_account_id ? { connectedAccountId: row.connected_account_id } : {})
  }));
}

export function listSocraticDecisionCasesNeedingOutcome(
  userId: string = "local",
  opts: { limit?: number; measuredBefore?: string; connectedAccountId?: string } = {}
): SocraticDecisionCase[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 25)));
  const measuredBefore = opts.measuredBefore ?? new Date().toISOString();
  const clauses = [
    "user_id = ?",
    "status IN ('placed', 'blocked', 'rejected', 'filled', 'rejected_by_broker')",
    "(outcome IS NULL OR (json_extract(outcome, '$.status') = 'open' AND COALESCE(json_extract(outcome, '$.measuredAt'), '') <= ?))",
    // ST-4692 F7 (D10): an executed EXIT (a sell or cover that was placed or filled) opens no lot,
    // so the engine never grades it and its outcome stays 'open' for good.  Once its four horizons
    // are all terminal (stored rows are terminal only, mergeHorizonRows keeps the first) nothing
    // the engine measures can change, yet every pass rewrote it, re-indexed it and spent a slot of
    // this oldest-first queue on it.  It is no longer selected; no grade is invented and its
    // status is untouched.  COALESCEs keep a NULL outcome or side selectable (NOT NULL would drop
    // the row).  Side effect: the exit's sniper-point receipt stays as of its last measured pass.
    "NOT (COALESCE(side, '') IN ('sell', 'cover') AND status IN ('placed', 'filled') AND COALESCE(json_array_length(outcome, '$.outcomes'), 0) >= 4)"
  ];
  const args: unknown[] = [userId, measuredBefore];
  if (opts.connectedAccountId) {
    clauses.push("connected_account_id = ?");
    args.push(opts.connectedAccountId);
  }
  args.push(limit);
  const rows = getDb()
    .prepare(`SELECT * FROM socratic_decisions WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, rowid ASC LIMIT ?`)
    .all(...args) as DecisionRow[];
  return rows.map(rowToDecision);
}

// Creation-time template lessons stamped by buildSocraticDecisionCase (socratic-runtime.ts).
// A terminal case whose lessons are ONLY these (or empty) never received its real post-mortem.
const CREATION_TEMPLATE_LESSONS = new Set([
  "Track realized outcome against the stated thesis and invalidation note.",
  "Override request did not clear the hard/preference split; review classifier or mandate.",
  "Owner preference gate was explicitly overridden; measure whether the autonomy judgment improved returns."
]);

/** True when the case already carries real post-mortem lessons (outcome-engine.ts writes
 * direction-prefixed lessons plus a 'Belief verdict:' line). Never regenerate those: a rerun
 * would re-ingest near-duplicate learned context. */
function hasPostMortemLessons(lessons: string[]): boolean {
  return lessons.some(
    (lesson) => lesson.startsWith("Belief verdict:") || /^\((repeat|avoid|adjust-sizing|adjust-timing)\)\s/.test(lesson)
  );
}

/**
 * Terminal decision cases that still owe their post-mortem lessons: outcome already matured to a
 * non-'unresolvable' terminal status with at least one resolved horizon, but the lesson pass was
 * deferred/skipped in the closing run (batch cap, over LLM budget, no key, LLM error) and the case
 * still carries only creation-time template lessons. Without this rescan those lessons are lost
 * forever, because listSocraticDecisionCasesNeedingOutcome only returns non-terminal cases.
 * Cases with coach-promoted (non-template) lessons are excluded so a retry never clobbers them.
 * Oldest first, mirroring the outcome queue.
 *
 * `after` is a keyset cursor (ST-4692 review, ledger-engine-3): pass the createdAt and id of the
 * last case a previous call returned, and the next page starts right after it.  The order is
 * created_at, then rowid (insertion order), exactly as without a cursor, so a caller that passes
 * no `after` gets the same rows in the same order as before the cursor existed.  The cursor's id
 * is resolved to its rowid by a primary-key probe scoped to this user; rows that share the
 * cursor's created_at are ordered by that rowid.  If the cursor's row no longer exists (or is not
 * this user's), only the rows strictly after its created_at are returned: rows tied with it are
 * skipped for this read, and a caller that restarts from the head sees them again.  Served by
 * idx_socratic_decisions_user_created as a range from the cursor's created_at (no rescan of the
 * rows before it); ties on created_at are sorted per tie group, as without a cursor.
 */
export function listSocraticDecisionCasesNeedingLessons(
  userId: string = "local",
  opts: { limit?: number; connectedAccountId?: string; after?: { createdAt: string; id: string } } = {}
): SocraticDecisionCase[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 25)));
  const clauses = [
    "user_id = ?",
    "status IN ('placed', 'blocked', 'rejected', 'filled', 'rejected_by_broker')",
    "json_extract(outcome, '$.status') IN ('won', 'lost', 'flat', 'unknown')",
    "lessons NOT LIKE '%Belief verdict:%'",
    "EXISTS (SELECT 1 FROM json_each(outcome, '$.outcomes') WHERE json_extract(value, '$.resolution') = 'ok')"
  ];
  const args: unknown[] = [userId];
  if (opts.connectedAccountId) {
    clauses.push("connected_account_id = ?");
    args.push(opts.connectedAccountId);
  }
  if (opts.after) {
    // The `created_at >= ?` term is what lets the index start at the cursor; the OR alone would
    // walk the user's rows from the oldest on every page.
    clauses.push(
      `created_at >= ? AND (created_at > ? OR rowid > (SELECT cursor_row.rowid FROM socratic_decisions AS cursor_row
                                                     WHERE cursor_row.id = ? AND cursor_row.user_id = ?))`
    );
    args.push(opts.after.createdAt, opts.after.createdAt, opts.after.id, userId);
  }
  // Apply template-only eligibility in SQL before LIMIT (trim char set mirrors JS String.trim
  // White_Space + line terminators exactly, so the SQL and JS predicates cannot disagree).
  // Otherwise permanently ineligible
  // older rows (for example coach-promoted lessons) can fill a fixed fetch window and hide
  // every genuinely owed newer case behind them. The parsed-row filter below remains as a
  // fail-safe mirror of this predicate.
  const templatePlaceholders = [...CREATION_TEMPLATE_LESSONS].map(() => "?").join(", ");
  clauses.push(
    "json_valid(lessons)",
    "json_type(lessons) = 'array'",
    `NOT EXISTS (
      SELECT 1 FROM json_each(lessons) AS lesson
      WHERE typeof(lesson.value) <> 'text'
        OR trim(lesson.value, char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)) NOT IN (${templatePlaceholders})
    )`
  );
  args.push(...CREATION_TEMPLATE_LESSONS, limit);
  const rows = getDb()
    .prepare(`SELECT * FROM socratic_decisions WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, rowid ASC LIMIT ?`)
    .all(...args) as DecisionRow[];
  return rows
    .map(rowToDecision)
    .filter((c) => !hasPostMortemLessons(c.lessons) && c.lessons.every((lesson) => CREATION_TEMPLATE_LESSONS.has(lesson.trim())))
    .slice(0, limit);
}

/**
 * Outcome-engine write path: persist a case's (possibly still-'open') outcome, emit the per-case
 * receipt, and re-index the vector-memory doc so retrieval sees the matured outcome instead of
 * "outcome: pending" frozen at creation. Same fire-and-forget/lifecycle-hook pattern as
 * appendSocraticDecisionCoachNote. Returns the updated case, or undefined when the id is unknown.
 *
 * Lost-update guard: `outcome.outcomes` may have been built from a pass-start snapshot held across
 * awaits (measureCase in outcome-engine.ts), so a worker-sampled 15m/1h row written concurrently
 * (drainDueIntradaySampleJobs) could otherwise be erased by this stale write. Re-merge against the
 * FRESH `existing` row read just above right before persisting — mergeHorizonRows' existing-terminal-
 * wins semantics make this idempotent/first-writer-wins regardless of write order.
 */
export async function writeSocraticDecisionOutcome(
  id: string,
  outcome: NonNullable<SocraticDecisionCase["outcome"]>,
  userId: string = "local"
): Promise<SocraticDecisionCase | undefined> {
  const existing = getSocraticDecisionCase(id, userId);
  if (!existing) return undefined;
  const mergedOutcome = { ...outcome, outcomes: mergeHorizonRows(existing.outcome?.outcomes, outcome.outcomes) };
  upsertSocraticDecisionCase({ ...existing, userId, outcome: mergedOutcome });
  const resolvedHorizons = mergedOutcome.outcomes.filter((row) => row.resolution === "ok").length;
  audit(
    "socratic_outcome_recorded",
    {
      decisionId: id,
      status: mergedOutcome.status,
      returnPct: mergedOutcome.returnPct,
      pnlUsd: mergedOutcome.pnlUsd,
      horizons: mergedOutcome.outcomes,
      coverage: `${resolvedHorizons}/${mergedOutcome.outcomes.length} horizons resolved`
    },
    userId,
    existing.connectedAccountId
  );
  const updated = getSocraticDecisionCase(id, userId);
  if (updated) {
    // AWAITED (unlike the interactive coach-note append): the caller is a background job, so a
    // deterministic re-index costs nothing and guarantees retrieval sees the matured outcome.
    // Still non-fatal — an indexing failure never loses the persisted outcome row.
    try {
      const { indexSocraticDecisionMemory } = await import("./socratic-memory");
      await indexSocraticDecisionMemory(updated);
    } catch (err) {
      console.warn("[db-socratic] re-index after outcome write failed:", err instanceof Error ? err.message : String(err));
      // ST-4678: durable retry — the matured outcome row is persisted; only the vector re-index failed.
      enqueueMemoryWrite("socratic-decision-reindex", { decisionId: updated.id, userId: updated.userId }, updated.userId, err);
    }
  }
  return updated;
}

/**
 * Outcome-engine lessons write path: replace the creation-time template lessons with the real
 * post-mortem lessons, receipt it, and re-index (lifecycle hook) so the lessons are retrievable.
 */
export async function writeSocraticDecisionLessons(id: string, lessons: string[], userId: string = "local"): Promise<SocraticDecisionCase | undefined> {
  const existing = getSocraticDecisionCase(id, userId);
  if (!existing) return undefined;
  const cleaned = lessons.map((lesson) => lesson.trim()).filter(Boolean).slice(0, 8);
  if (cleaned.length === 0) return existing;
  upsertSocraticDecisionCase({ ...existing, userId, lessons: cleaned });
  audit("socratic_decision_lessons_written", { decisionId: id, lessons: cleaned }, userId, existing.connectedAccountId);
  const updated = getSocraticDecisionCase(id, userId);
  if (updated) {
    // AWAITED for the same reason as writeSocraticDecisionOutcome; non-fatal on failure.
    try {
      const { indexSocraticDecisionMemory, indexLessonMemory } = await import("./socratic-memory");
      await indexSocraticDecisionMemory(updated);
      await Promise.all(
        cleaned.map((lesson, lessonIndex) => indexLessonMemory({ decision: updated, lesson, lessonIndex }))
      );
    } catch (err) {
      console.warn("[db-socratic] re-index after lessons write failed:", err instanceof Error ? err.message : String(err));
    }
  }
  return updated;
}

/** Outcome coverage across measurable decision cases (kill-survivorship disclosure): unresolvable
 * cases stay in the denominator, and the disclosure string is stamped on maturation receipts. */
export interface SocraticOutcomeCoverage {
  totalMeasurable: number;
  resolved: number;
  open: number;
  unresolvable: number;
  /** resolved / (resolved + unresolvable) as a %, 0 when nothing terminal yet. */
  resolvedPct: number;
  disclosure: string;
}

export function getSocraticOutcomeCoverage(userId: string = "local", connectedAccountId?: string): SocraticOutcomeCoverage {
  const clauses = ["user_id = ?", "status IN ('placed', 'filled', 'blocked', 'rejected', 'rejected_by_broker')"];
  const args: unknown[] = [userId];
  if (connectedAccountId) {
    clauses.push("connected_account_id = ?");
    args.push(connectedAccountId);
  }
  const rows = getDb()
    .prepare(
      `SELECT COALESCE(json_extract(outcome, '$.status'), 'unmeasured') AS outcome_status, COUNT(*) AS n
       FROM socratic_decisions WHERE ${clauses.join(" AND ")} GROUP BY outcome_status`
    )
    .all(...args) as Array<{ outcome_status: string; n: number }>;
  const count = (...statuses: string[]) => rows.filter((r) => statuses.includes(r.outcome_status)).reduce((sum, r) => sum + r.n, 0);
  const resolved = count("won", "lost", "flat", "unknown");
  const open = count("open", "unmeasured");
  const unresolvable = count("unresolvable");
  const terminal = resolved + unresolvable;
  const resolvedPct = terminal > 0 ? Number(((resolved / terminal) * 100).toFixed(1)) : 0;
  const disclosure =
    terminal > 0
      ? `${resolved}/${terminal} resolved (${resolvedPct}%)${unresolvable > 0 ? ` — ${unresolvable} unresolvable; may be survivor-biased` : ""}${open > 0 ? `; ${open} still maturing` : ""}`
      : `0 resolved${open > 0 ? `; ${open} still maturing` : ""}`;
  return { totalMeasurable: resolved + open + unresolvable, resolved, open, unresolvable, resolvedPct, disclosure };
}

export function createSocraticFrameworkProposal(input: {
  userId?: string;
  connectedAccountId?: string;
  decisionId?: string;
  runId?: string;
  priority?: SocraticFrameworkProposal["priority"];
  subsystem: SocraticFrameworkProposal["subsystem"];
  title: string;
  rationale: string;
  proposedChange: string;
  evidence?: SocraticEvidenceItem[];
}): string {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  getDb()
    .prepare(
      `INSERT INTO socratic_framework_proposals (
        id, user_id, connected_account_id, decision_id, run_id, status, priority, subsystem,
        title, rationale, proposed_change, evidence, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.userId ?? "local",
      input.connectedAccountId ?? null,
      input.decisionId ?? null,
      input.runId ?? null,
      input.priority ?? "medium",
      input.subsystem,
      input.title,
      input.rationale,
      input.proposedChange,
      JSON.stringify(input.evidence ?? []),
      now,
      now
    );
  audit("socratic_framework_proposal_created", { id, title: input.title, subsystem: input.subsystem }, input.userId ?? "local", input.connectedAccountId);
  return id;
}

export function listSocraticFrameworkProposals(
  userId: string = "local",
  opts: { limit?: number; status?: SocraticFrameworkProposalStatus; connectedAccountId?: string; unreviewedOnly?: boolean } = {}
): SocraticFrameworkProposal[] {
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 25)));
  const clauses = ["user_id = ?"];
  const args: unknown[] = [userId];
  if (opts.status) {
    clauses.push("status = ?");
    args.push(opts.status);
  }
  if (opts.connectedAccountId) {
    clauses.push("connected_account_id = ?");
    args.push(opts.connectedAccountId);
  }
  // Only rows the batched reviewer hasn't touched yet — lets it page through a backlog
  // larger than any single fetch window instead of re-loading the newest already-reviewed rows.
  if (opts.unreviewedOnly) {
    clauses.push("ai_review IS NULL");
  }
  args.push(limit);
  const rows = getDb()
    .prepare(`SELECT * FROM socratic_framework_proposals WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...args) as FrameworkRow[];
  return rows.map(rowToFramework);
}

export function getSocraticFrameworkProposal(id: string, userId: string = "local"): SocraticFrameworkProposal | undefined {
  const row = getDb().prepare("SELECT * FROM socratic_framework_proposals WHERE id = ? AND user_id = ?").get(id, userId) as FrameworkRow | undefined;
  return row ? rowToFramework(row) : undefined;
}

export function updateSocraticFrameworkProposalStatus(
  id: string,
  status: SocraticFrameworkProposalStatus,
  userId: string = "local",
  ownerResponse?: string,
  ownerVerb?: SocraticFrameworkOwnerVerb
): SocraticFrameworkProposal | undefined {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      "UPDATE socratic_framework_proposals SET status = ?, owner_verb = COALESCE(?, owner_verb), owner_response = COALESCE(?, owner_response), updated_at = ? WHERE id = ? AND user_id = ?"
    )
    .run(status, ownerVerb ?? null, ownerResponse ?? null, now, id, userId);
  const row = getDb().prepare("SELECT * FROM socratic_framework_proposals WHERE id = ? AND user_id = ?").get(id, userId) as FrameworkRow | undefined;
  if (!row) return undefined;
  const framework = rowToFramework(row);
  audit("socratic_framework_proposal_resolved", { id, status, ownerVerb, ownerResponse }, userId, framework.connectedAccountId);
  return framework;
}

/** Attach (or clear) the advisory AI review on a proposal. Does NOT change status or
 *  owner verb — the owner still decides. Pass `null` to clear. Scoped to the user. */
export function setSocraticFrameworkProposalAiReview(
  id: string,
  userId: string,
  review: SocraticFrameworkAiReview | null
): SocraticFrameworkProposal | undefined {
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE socratic_framework_proposals SET ai_review = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(review ? JSON.stringify(review) : null, now, id, userId);
  const row = getDb().prepare("SELECT * FROM socratic_framework_proposals WHERE id = ? AND user_id = ?").get(id, userId) as FrameworkRow | undefined;
  return row ? rowToFramework(row) : undefined;
}

// ── Learning-loop side calls: the specific error, recorded (ST-4692 W11) ────────────────────────
//
// framework-review, proposal-revalidation, the scheduled auto-tune, the interactive tune route and
// the post-mortem reflection each make one LLM call outside a strategy run's Green/Red seats.  A
// failure used to reach the console only.  It now writes one `llm_side_call_failed` audit, which
// /api/ops/llm-errors and /api/ops/runs read (src/lib/ops-runs.ts).  The lesson pass keeps its
// failure on `socratic_lessons_skipped` instead (outcome-engine.ts), so nothing is counted twice.
//
// Every string here passes redactProviderText (src/lib/llm-errors.ts) and is one line, HTML tags
// stripped and capped.  Never recorded: a request body, prompt text, a header value, a key, a key
// reference or a key hash.  Hosted here (not in a module of its own) so the side jobs share one
// writer; callers import it from "./db-socratic" directly.

/** How a side call failed: an HTTP status, a timeout, the network, an unparseable or empty reply,
 *  a programming error on our side, or anything else. */
export type LlmSideCallFailureKind = "http" | "timeout" | "network" | "parse" | "empty" | "internal" | "error";

export interface LlmSideCallFailure {
  kind: LlmSideCallFailureKind;
  /** Redacted, one line, at most LLM_SIDE_CALL_DETAIL_MAX characters. */
  detail: string;
  httpStatus?: number;
  /** The thrown error's name (TypeError, AbortError, ...), when one was thrown. */
  errorName?: string;
}

/** Cap of a recorded error detail (spec: 500 characters for an error detail). */
export const LLM_SIDE_CALL_DETAIL_MAX = 500;

/** Redact, strip HTML tags, collapse to one line and cap.  Redaction runs BEFORE the cap, so a
 *  credential cut in half by the cap can never leave a shorter, unredacted tail. */
export function cleanLlmFailureText(text: string, max: number = LLM_SIDE_CALL_DETAIL_MAX): string {
  const flat = redactProviderText(text.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 3))}...` : flat;
}

/** A non-OK HTTP reply: the provider's own detail (describeProviderErrorDetail redacts and caps
 *  it), never the humanized sentence, whose fallbacks are not redacted. */
export function describeLlmHttpFailure(body: string | undefined | null, opts: { status: number; model?: string }): LlmSideCallFailure {
  const detail = describeProviderErrorDetail(body, { status: opts.status, model: opts.model }) || `HTTP ${opts.status}`;
  return { kind: "http", httpStatus: opts.status, detail: cleanLlmFailureText(detail) };
}

/** An error's `code` (string or number), whole and unredacted: it only ever reaches a stored
 *  field inside a line that `cleanLlmFailureText` redacts as a whole before it caps it. */
function errorCodeOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? String(code) : undefined;
}

/** `cause.code` plus the cause's own name and message: what turns "fetch failed" into
 *  "fetch failed (cause: UND_ERR_CONNECT_TIMEOUT ConnectTimeoutError: ...)".  Not cut here (ST-4692
 *  review G-C-1): a cut BEFORE redaction can leave a token shorter than the redactor's thresholds
 *  (a 40-character run, an 8-character secret after `key=`), which would then be stored as is.  The
 *  caller redacts the whole line, then caps it. */
function describeErrorCause(cause: unknown): string {
  const code = errorCodeOf(cause);
  if (cause instanceof Error) return `${code ? `${code} ` : ""}${cause.name}: ${cause.message}`;
  if (code) return code;
  return String(cause);
}

const NETWORK_ERROR_CODE = /^(?:E(?:CONN\w+|NOTFOUND|AI_AGAIN|PIPE|HOSTUNREACH|NETUNREACH)|UND_ERR_\w+)$/;

function thrownFailureKind(error: unknown, message: string, rawCauseCode: string | undefined): LlmSideCallFailureKind {
  const name = error instanceof Error ? error.name : "";
  // Classification only (never stored): a real code is short, so a bounded prefix is enough.
  const causeCode = rawCauseCode?.slice(0, 60);
  if (name === "AbortError" || name === "TimeoutError" || /TIMEOUT|TIMEDOUT/.test(causeCode ?? "") || /\b(?:timed out|timeout|aborted)\b/i.test(message)) {
    return "timeout";
  }
  if ((causeCode && NETWORK_ERROR_CODE.test(causeCode)) || /\bfetch failed\b|\bnetwork error\b|\bsocket hang up\b/i.test(message)) return "network";
  if (name === "SyntaxError") return "parse";
  if (name === "TypeError" || name === "ReferenceError" || name === "RangeError") return "internal";
  return "error";
}

/** A thrown error, described as `name: message (cause: code name: message)`, redacted and capped. */
export function describeLlmThrownFailure(error: unknown): LlmSideCallFailure {
  const name = error instanceof Error ? error.name || "Error" : typeof error === "string" ? "Error" : typeof error;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  const causeCode = errorCodeOf(cause) ?? errorCodeOf(error);
  const text = `${name}: ${message}${cause !== undefined && cause !== null ? ` (cause: ${describeErrorCause(cause)})` : ""}`;
  return {
    kind: thrownFailureKind(error, message, causeCode),
    detail: cleanLlmFailureText(text),
    errorName: cleanLlmFailureText(name, 60)
  };
}

/**
 * True for a database error (better-sqlite3's SqliteError: SQLITE_BUSY, SQLITE_IOERR, ...).  A job
 * that wraps its LLM call together with policy reads and writes (the tuner) uses it to keep a
 * database fault out of `llm_side_call_failed`: it is not an LLM failure (ST-4692 review G-C-4).
 */
export function isDatabaseError(error: unknown): boolean {
  return error instanceof Error && error.name === "SqliteError";
}

/**
 * Write one `llm_side_call_failed` audit.  Never throws: these jobs fail open (a skip, a local
 * fallback) and a busy database must not turn that skip into a failure; a write that fails is
 * reported to the console by its error's name only.
 */
export function recordLlmSideCallFailure(input: {
  /** The job: framework-review, proposal-revalidation, auto-tune, strategy-tune, post-mortem. */
  job: string;
  /** The llm_usage context of the same call, so ops reads group the audit with its usage rows. */
  context: string;
  userId: string;
  connectedAccountId?: string;
  runId?: string;
  model?: string;
  provider?: string;
  failure: LlmSideCallFailure;
}): void {
  try {
    const { failure } = input;
    audit(
      "llm_side_call_failed",
      {
        job: input.job,
        context: input.context,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.model ? { model: cleanLlmFailureText(input.model, 160) } : {}),
        ...(input.provider ? { provider: cleanLlmFailureText(input.provider, 60) } : {}),
        kind: failure.kind,
        ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
        ...(failure.errorName ? { errorName: failure.errorName } : {}),
        // Re-cleaned here, so a caller that built its own failure cannot store an unredacted one.
        detail: cleanLlmFailureText(failure.detail)
      },
      input.userId,
      input.connectedAccountId
    );
  } catch (err) {
    console.warn("[llm-side-call] could not record the failure:", err instanceof Error ? err.name : "unknown error");
  }
}
