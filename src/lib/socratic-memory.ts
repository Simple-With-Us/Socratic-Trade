import { createHash } from "crypto";
import {
  decisionOutcomeBasis,
  decisionRedVerdict,
  finalActionToken,
  formatHorizonLadder,
  isExecutedAction,
  isExitSide,
  modelIdentityMetadata,
  RED_REVIEW_UNAVAILABLE_TEXT,
  redReviewFailureTexts,
  redReviewFlags,
  redReviewMetadata,
  scrubRedReviewFailureText
} from "./decision-memory-facts";
import type { ContextDocument, StoreContextsResult } from "./vector-db";
import type { SocraticDecisionCase, SocraticEvidenceItem, SocraticRagAttribution } from "./types";

// Every lifecycle update targets one stable Pinecone identity. Keep writes for a decision ordered
// inside this process so a slow older embed cannot finish after a newer terminal-state embed and
// overwrite it. Each queued write re-reads the current durable case, which also coalesces bursts of
// placing/placed/outcome updates onto the newest SQLite truth.
const decisionIndexQueues = new Map<string, Promise<StoreContextsResult>>();

// ── Store text limit (ST-4692) ──────────────────────────────────────────────────────────────────
// storeContexts keeps the HEAD of a document and cuts the rest at VECTOR_CONTEXT_MAX_CHARS
// (vector-db.ts `contextMaxChars()`, default 2400), and its content-hash dedup runs on the cut
// text.  The old layout put `outcome:` near the end, so a long rationale silently dropped the
// outcome and the re-index after maturity was byte-identical and skipped as "unchanged".  The
// document is now built to FIT the limit with the outcome ahead of every long field.  These three
// constants mirror vector-db.ts (not exported there); test/decision-memory-outcome.test.ts pins
// them against that file's source so a change there cannot drift silently.
const STORE_CONTEXT_MAX_CHARS_DEFAULT = 2400;
const STORE_CONTEXT_MAX_CHARS_FLOOR = 256;
/** storeContexts prepends "[Published: YYYY-MM-DD] " to a dated document BEFORE it trims. */
const STORE_PUBLISHED_PREFIX_CHARS = "[Published: 0000-00-00] ".length;
/** Slack so a one-character drift in the mirror never costs the tail of the document. */
const STORE_TEXT_SAFETY_MARGIN_CHARS = 8;
/** Free text inside the otherwise structured outcome line. */
const OUTCOME_NOTE_MAX_CHARS = 140;

/** The store's per-document character limit (same env knob, same clamp as vector-db.ts). */
export function socraticMemoryStoreLimit(): number {
  const parsed = Number(process.env.VECTOR_CONTEXT_MAX_CHARS ?? STORE_CONTEXT_MAX_CHARS_DEFAULT);
  if (!Number.isFinite(parsed)) return STORE_CONTEXT_MAX_CHARS_DEFAULT;
  return Math.floor(Math.max(STORE_CONTEXT_MAX_CHARS_FLOOR, parsed));
}

/** Characters a decision-case document may use so the stored text is never cut. */
export function socraticMemoryTextBudget(): number {
  return socraticMemoryStoreLimit() - STORE_PUBLISHED_PREFIX_CHARS - STORE_TEXT_SAFETY_MARGIN_CHARS;
}

function compact(value: string | undefined, fallback: string = "n/a"): string {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  return trimmed && trimmed.length > 0 ? trimmed : fallback;
}

function clip(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * One capped free-text line.  `cap` is the normal allowance, `max` what the line may grow to
 * when the document has room to spare, `floor` what it keeps when the document is over budget.
 */
interface FreeTextField {
  label: string;
  value: string;
  cap: number;
  max: number;
  floor: number;
}

/**
 * Fit the document to `budget` characters.  `head` (identity, Red verdict, outcome) is never
 * touched.  `fields` are in VALUE order, highest first, which is also their order in the text:
 * spare room goes to the most valuable field first, and an over-budget document gives up its
 * tail first (shortened to the floor, then dropped), so the outcome can never be the casualty.
 */
function fitDecisionMemoryText(head: string[], fields: FreeTextField[], budget: number): string {
  const lines = fields.map((field) => ({ ...field, shown: clip(field.value, field.cap) }));
  const render = () => [...head, ...lines.map((line) => `${line.label}: ${line.shown}`)].join("\n");
  let text = render();
  for (const line of lines) {
    const room = budget - text.length;
    if (room <= 0) break;
    if (line.shown.length >= line.value.length) continue;
    const target = Math.min(line.max, line.shown.length + room);
    if (target > line.shown.length) {
      line.shown = clip(line.value, target);
      text = render();
    }
  }
  for (let index = lines.length - 1; index >= 0 && text.length > budget; index -= 1) {
    const line = lines[index]!;
    const target = Math.max(line.floor, line.shown.length - (text.length - budget));
    if (target < line.shown.length) {
      line.shown = clip(line.shown, target);
      text = render();
    }
  }
  while (text.length > budget && lines.length > 0) {
    lines.pop();
    text = render();
  }
  return text;
}

/**
 * `scrub` replaces a Red review's failure text in each summary (decision-memory-8); the title is
 * the app's own label and never carries it.
 */
function summarizeEvidence(items: SocraticEvidenceItem[], fallback: string, scrub: (text: string) => string = (text) => text): string {
  const summaries = items
    .slice(0, 5)
    .map((item) => `${compact(item.title)}: ${compact(scrub(item.summary ?? ""))}`)
    .filter(Boolean);
  return summaries.length > 0 ? summaries.join(" | ") : fallback;
}

function summarizeRag(items: SocraticRagAttribution[]): string {
  const summaries = items
    .slice(0, 5)
    .map((item) => {
      const source = compact(item.source ?? item.docType, "retrieved context");
      const score = typeof item.score === "number" ? ` score=${item.score.toFixed(3)}` : "";
      return `${source}${score}: ${compact(item.contribution || item.text)}`;
    })
    .filter(Boolean);
  return summaries.length > 0 ? summaries.join(" | ") : "No retrieved memory/context was attached to this case.";
}

function finalAction(decision: SocraticDecisionCase): string {
  return finalActionToken(decision.status);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * The compact outcome line.  Everything structured comes first and the only free text (the
 * engine's note) is capped and last, so the line stays short and is never cut by the fit.
 * `basis` says whether the numbers are a real position's (`fill`) or what an idea would have done
 * from its reference price (`counterfactual`: blocked, expired and Red-vetoed decisions, and a
 * decision measured before its order filled).  It comes from the outcome's own measurement, not
 * from the decision's current status (ST-4692, decision-memory-x1).
 * `measuredAt` is deliberately NOT in the text: it moves on every maturation pass, and putting it
 * here would re-embed an unchanged outcome each time (it rides in metadata instead).
 */
function outcomeLine(decision: SocraticDecisionCase): string {
  const outcome = decision.outcome;
  if (!outcome) return "pending";
  // Multi-horizon ladder (15m/1h/1d/1w).  Each row is either a measured, benchmark-relative return
  // or an HONEST 'unresolvable(reason)', so retrieval-time readers see coverage, not just the
  // survivors.  Re-indexed by the outcome engine on every lifecycle update.
  const ladder = formatHorizonLadder(outcome.outcomes);
  const basis = decisionOutcomeBasis(decision.status, outcome);
  // An executed exit is never graded (lead decision D10): the engine looks for a lot the fill
  // OPENED, a sell or cover opens none, so the status stays "open" and its note claims the
  // position is still open.  The position was closed by that very fill; say what is true.
  const ungradedExit = basis === "fill" && outcome.status === "open" && isExitSide(decision.side);
  const note = ungradedExit
    ? `Exit ${isExecutedAction(decision.status) ? "filled" : "order sent"}; not graded; horizons are the move after the exit (positive = the exit was right).`
    : outcome.note;
  return [
    outcome.status,
    `basis=${basis}`,
    ...(finiteNumber(outcome.returnPct) ? [`return_pct=${outcome.returnPct}`] : []),
    ...(finiteNumber(outcome.alphaPct) ? [`alpha_pct=${outcome.alphaPct}`] : []),
    ...(finiteNumber(outcome.pnlUsd) ? [`pnl_usd=${outcome.pnlUsd}`] : []),
    ...(ladder ? [`horizons: ${ladder}`] : []),
    ...(note ? [`note=${clip(compact(note), OUTCOME_NOTE_MAX_CHARS)}`] : [])
  ].join("; ");
}

/**
 * The note strategy.ts appends to a proposal's rationale when the Red review could not run
 * (red-team-routing.ts: "⚠ RED TEAM FAILED (...): ... unavailable (<provider failure>); routed to
 * human approval.").  It carries the provider's failure text, model slugs included, so it is cut
 * from the legacy rationale before it becomes the embedded `broker_argument` (decision-memory-8).
 * Newer proposals keep the clean Green text in `greenTeamRationale` and never reach this.
 */
const RED_TEAM_FAILED_NOTE = /⚠\s*RED TEAM FAILED\b[\s\S]*?(?=\n\s*\n|$)/g;

function greenArgumentText(decision: SocraticDecisionCase): string | undefined {
  if (decision.greenTeamRationale) return decision.greenTeamRationale;
  return decision.rationale?.replace(RED_TEAM_FAILED_NOTE, " ");
}

/**
 * The exact text storeContexts will hash and store for a document: it prepends the published
 * date and trims.  Mirrors vector-db.ts so a dry-run can tell, with no network call, whether a
 * re-index would be skipped by the content-hash dedup (scripts/ops/reindex-decision-memory.ts).
 */
export function storedSocraticMemoryText(document: ContextDocument): string {
  let text = document.text;
  const date = String(document.metadata.timestamp ?? "").trim().match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
  if (date && !text.startsWith("[Published:")) text = `[Published: ${date}] ${text}`;
  const trimmed = text.trim();
  const limit = socraticMemoryStoreLimit();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit).trimEnd()}\n[truncated for vector memory]`;
}

/**
 * Decision-case memory document (ST-4692 layout).
 *
 * TEXT (embedded): the header and identity lines, then `red_verdict` and the compact `outcome`,
 * and only then the long free-text fields, each capped, in value order.  The whole document fits
 * the store's limit (see the constants above), so the outcome always survives and the text
 * changes whenever the outcome does, which is what makes the content-hash dedup re-embed.
 *
 * METADATA (not embedded): proposer / reviewer model and class, the Red verdict, whether it
 * executed, and the outcome headline.  Model identity is metadata ONLY: in the embedded text it
 * would pull analogs toward "same model" instead of "same situation".  A decision keeps only its
 * LAST Red review, so `red_model` / `red_verdict` describe that one.
 */
export function buildSocraticMemoryDocument(
  decision: SocraticDecisionCase,
  accountEnvironment?: "paper" | "live",
  options?: { fmpRightsGeneration?: number; fmpProviderVectorId?: string }
): ContextDocument {
  const hasFmpRightsGeneration = options?.fmpRightsGeneration !== undefined;
  const hasFmpProviderVectorId = options?.fmpProviderVectorId !== undefined;
  if (hasFmpRightsGeneration !== hasFmpProviderVectorId) {
    throw new Error("FMP-derived Socratic memory requires both rights generation and provider vector ID.");
  }
  const symbol = decision.symbol ?? "PORTFOLIO";
  const redVerdict = decisionRedVerdict(decision.redTeamVerdict);
  // A Red review that could not run leaves the provider's failure text (quota messages, "Tried 3
  // reviewer models: <slugs>") in the verdict's `reason` AND in the policy reasons strategy.ts
  // appends on every insert path, which also become dissent rows and the evidence summary.  It is
  // not a critic's argument: embedded, it would put an outage and model ids into the similarity
  // signal (decision-memory-8).  Every text field below says "Red Team review unavailable" instead.
  const failureTexts = redReviewFailureTexts({ verdict: decision.redTeamVerdict, policyDecision: decision.policyDecision });
  const scrub = (text: string) => scrubRedReviewFailureText(text, failureTexts);
  // A dissent row that only says the review did not run is not an objection.
  const objections = decision.dissent.filter((item) => compact(scrub(item.summary ?? "")) !== RED_REVIEW_UNAVAILABLE_TEXT);
  const dissentSummary = summarizeEvidence(objections, "No explicit critic objection was recorded.", scrub);
  // Say the review did not happen, and keep any other recorded objection.
  const criticCounterArgument =
    redVerdict === "unavailable"
      ? objections.length > 0
        ? `Red review unavailable (no reviewer argument). Other objections: ${dissentSummary}`
        : "Red review unavailable (no reviewer argument)."
      : decision.redTeamVerdict?.reason ?? dissentSummary;
  const policyReasons = [...new Set((decision.policyDecision?.reasons ?? []).map((reason) => scrub(reason)))];
  const policyOutcome = decision.policyDecision?.approved ? "approved" : `blocked: ${policyReasons.join(" | ") || "n/a"}`;
  const override = decision.autonomyOverride
    ? `requested=${decision.autonomyOverride.requested === true}; applied=${decision.autonomyOverride.applied}; thesis=${compact(decision.autonomyOverride.thesis)}; conflicts=${decision.autonomyOverride.conflicts.join(" | ") || "n/a"}`
    : "none";

  // Never touched by the fit: identity, the Red verdict and the outcome.
  const head = [
    "Socratic institutional memory case",
    `ticker: ${symbol}`,
    `timestamp: ${decision.createdAt}`,
    `final_action: ${finalAction(decision)}`,
    `side: ${decision.side ?? "n/a"}`,
    `authority: ${decision.authority}`,
    `thesis_tag: ${decision.thesisTag ?? "n/a"}`,
    `entry_market_regime: ${decision.regime ?? "n/a"}`,
    `red_verdict: ${redVerdict}`,
    `outcome: ${outcomeLine(decision)}`
  ];
  // Value order, highest first (see fitDecisionMemoryText).  Coach notes and lessons also have
  // their own vectors (doc types coach-note / lesson), so losing their tail here loses nothing.
  const fields: FreeTextField[] = [
    {
      label: "broker_argument",
      // Legacy rationale strings may contain an appended Red critique. Keep the institutional-memory
      // Green argument clean whenever the structured Green text exists; Red has its own field below.
      value: `${compact(decision.thesis)} -- ${compact(scrub(greenArgumentText(decision) ?? ""))}`,
      cap: 560,
      max: 1100,
      floor: 240
    },
    { label: "critic_counter_argument", value: compact(criticCounterArgument), cap: 360, max: 640, floor: 160 },
    {
      label: "lessons",
      value: decision.lessons.length > 0 ? decision.lessons.map((lesson) => compact(lesson)).join(" | ") : "pending",
      cap: 300,
      max: 420,
      floor: 120
    },
    { label: "policy_outcome", value: compact(policyOutcome), cap: 200, max: 200, floor: 80 },
    { label: "autonomy_override", value: compact(override), cap: 180, max: 180, floor: 60 },
    {
      label: "evidence",
      value: summarizeEvidence(decision.evidence, "No structured evidence was attached.", scrub),
      cap: 240,
      max: 420,
      floor: 60
    },
    { label: "rag_contribution", value: summarizeRag(decision.ragAttributions), cap: 240, max: 420, floor: 60 },
    {
      label: "coach_notes",
      // Newest first: the line is capped, and the note the owner just added must not be the one
      // that falls off the end (every note also has its own coach-note vector).
      value:
        decision.coachNotes.length > 0
          ? [...decision.coachNotes].reverse().map((note) => compact(note)).join(" | ")
          : "none",
      cap: 200,
      max: 320,
      floor: 40
    }
  ];
  const text = fitDecisionMemoryText(head, fields, socraticMemoryTextBudget());

  const outcome = decision.outcome;
  return {
    text,
    metadata: {
      symbol,
      source: "socratic-memory",
      timestamp: decision.createdAt,
      accession: decision.id,
      doc_type: "socratic-decision",
      memory_scope: "account",
      decision_id: decision.id,
      final_action: finalAction(decision),
      // ST-4692: who proposed and who reviewed (canonical id + stable class id), what Red said,
      // whether it executed, and the outcome headline.  Readers also hydrate these from SQLite
      // (decision-memory-hydration.ts), which is how vectors written before this change get them.
      // red_model stays even for an unavailable review (statistics count the failed reviewer);
      // the analog card reads red_verdict and never names a class for a review that did not run.
      ...modelIdentityMetadata({ greenModel: decision.model, redModel: decision.redTeamVerdict?.model }),
      red_verdict: redVerdict,
      // What the stored flags prove about how the verdict was handled (decision-memory-2).
      ...redReviewMetadata(redReviewFlags({ verdict: decision.redTeamVerdict, rationale: decision.rationale })),
      executed: isExecutedAction(decision.status),
      ...(outcome
        ? {
            outcome_status: outcome.status,
            outcome_basis: decisionOutcomeBasis(decision.status, outcome),
            ...(finiteNumber(outcome.returnPct) ? { return_pct: outcome.returnPct } : {}),
            ...(finiteNumber(outcome.alphaPct) ? { alpha_pct: outcome.alphaPct } : {}),
            ...(outcome.measuredAt ? { outcome_measured_at: outcome.measuredAt } : {})
          }
        : {}),
      ...(hasFmpRightsGeneration ? {
        vector_id: options!.fmpProviderVectorId!,
        fmp_derived: true,
        fmp_rights_generation: options!.fmpRightsGeneration
      } : {}),
      ...(decision.proposalId ? { proposal_id: decision.proposalId } : {}),
      ...(decision.runId ? { run_id: decision.runId } : {}),
      ...(decision.side ? { side: decision.side } : {}),
      authority: decision.authority,
      ...(decision.thesisTag ? { thesis_tag: decision.thesisTag } : {}),
      ...(decision.regime ? { entry_market_regime: decision.regime } : {}),
      ...(decision.connectedAccountId ? { connected_account_id: decision.connectedAccountId } : {}),
      ...(accountEnvironment ? {
        account_environment: accountEnvironment,
        transfer_state: "not_applicable"
      } : {})
    }
  };
}

/** A licensed decision generation gets its own immutable provider identity. */
export async function fmpDerivedSocraticMemoryVectorId(
  decision: Pick<SocraticDecisionCase, "id" | "userId">,
  generation: number
): Promise<string> {
  const digestBytes = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${decision.userId}\u0000${decision.id}\u0000${generation}`)
  );
  const digest = Array.from(
    new Uint8Array(digestBytes),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");
  return `fmp-derived-socratic:v1:${digest}`;
}

/**
 * Persist a lesson string as `doc_type: lesson` so episodic retrieval can surface durable lessons
 * (not only SQL learned_context facts).
 */
export async function indexLessonMemory(input: {
  decision: SocraticDecisionCase;
  lesson: string;
  lessonIndex: number;
}): Promise<StoreContextsResult | undefined> {
  const lesson = input.lesson.replace(/\s+/g, " ").trim();
  if (!lesson) return undefined;
  try {
    const { storeContexts } = await import("./vector-db");
    const symbol = input.decision.symbol ?? "PORTFOLIO";
    const accession = `${input.decision.id}:lesson:${input.lessonIndex}`;
    const text = [
      "Durable lesson from a Socratic decision case",
      `ticker: ${symbol}`,
      `decision_id: ${input.decision.id}`,
      `thesis_tag: ${input.decision.thesisTag ?? "n/a"}`,
      `entry_market_regime: ${input.decision.regime ?? "n/a"}`,
      `lesson: ${lesson}`
    ].join("\n");
    return await storeContexts(
      [
        {
          text,
          metadata: {
            symbol,
            source: "socratic-lesson",
            timestamp: new Date().toISOString(),
            accession,
            doc_type: "lesson",
            memory_scope: "account",
            decision_id: input.decision.id,
            ...(input.decision.runId ? { run_id: input.decision.runId } : {}),
            ...(input.decision.thesisTag ? { thesis_tag: input.decision.thesisTag } : {}),
            ...(input.decision.regime ? { entry_market_regime: input.decision.regime } : {}),
            ...(input.decision.connectedAccountId ? { connected_account_id: input.decision.connectedAccountId } : {})
          }
        }
      ],
      input.decision.userId,
      { dedupKeyPrefix: "lesson", scope: "private" }
    );
  } catch (err) {
    console.warn("[socratic-memory] lesson vector write failed:", err instanceof Error ? err.message : err);
    return undefined;
  }
}

export function indexSocraticDecisionMemory(decision: SocraticDecisionCase): Promise<StoreContextsResult> {
  const key = `${decision.userId}:${decision.id}`;
  const prior = decisionIndexQueues.get(key);
  const run = (prior ? prior.catch(() => undefined) : Promise.resolve()).then(async () => {
    const { getConnectedAccount, getSocraticDecisionCase } = await import("./db");
    const {
      getCurrentVectorProviderAuthority,
      managedVectorLedgerAuthority,
      storeContexts
    } = await import("./vector-db");
    const current = getSocraticDecisionCase(decision.id, decision.userId) ?? decision;
    const accountEnvironment = current.connectedAccountId
      ? getConnectedAccount(current.connectedAccountId, current.userId)?.environment
      : undefined;
    const fmp = await import("./web-sources/fmp-transcripts");
    const provenance = fmp.fmpTranscriptDerivedProvenance([
      ...current.ragAttributions,
      ...current.evidence,
      ...current.dissent
    ]);
    if (provenance.length === 0) {
      return storeContexts(
        [buildSocraticMemoryDocument(current, accountEnvironment)],
        current.userId,
        { dedupKeyPrefix: "socratic-decision", scope: "private" }
      );
    }

    // Centralize licensed-memory indexing here so initial decisions and every later lifecycle
    // re-index use the same generation/work fence. A secondary call site cannot accidentally
    // create an untracked FMP-derived vector by omitting an option.
    const claim = fmp.captureFmpTranscriptRightsGeneration();
    if (!claim) return { attempted: 0, indexed: 0, skipped: true };
    const authorityGuard = {
      assertOwnership: () => fmp.assertFmpTranscriptRightsGeneration(claim)
    };
    const providerAuthority = await getCurrentVectorProviderAuthority({
      userId: current.userId,
      leaseGuard: authorityGuard
    });
    authorityGuard.assertOwnership();
    // A durable deletion receipt must identify the physical provider before any upsert can occur.
    // If the index does not yet exist or cannot be described, skip this derivative rather than
    // creating provider work whose future erasure cannot be proved.
    if (!providerAuthority) {
      return { attempted: 0, indexed: 0, skipped: true, unconfigured: true };
    }
    const ledgerAuthority = managedVectorLedgerAuthority();
    const providerWorkId = `fmp-derived:index:${current.id}:${claim.generation}:${globalThis.crypto.randomUUID()}`;
    const providerVectorId = await fmpDerivedSocraticMemoryVectorId(current, claim.generation);
    fmp.persistFmpTranscriptDerivedArtifact({
      claim,
      artifactType: "strategy-decision",
      artifactId: current.id,
      userId: current.userId,
      provenance,
      providerWorkId,
      providerVectorId,
      providerAuthority,
      ledgerAuthority,
      write: () => undefined
    });

    const abortController = new AbortController();
    const abortLostWork = (reason: unknown) => {
      if (!abortController.signal.aborted) {
        abortController.abort(reason instanceof Error ? reason : new Error(String(reason)));
      }
    };
    const leaseGuard = {
      signal: abortController.signal,
      expectedProviderAuthority: providerAuthority,
      expectedLedgerAuthority: ledgerAuthority,
      assertOwnership: () => fmp.assertFmpTranscriptDerivedProviderWorkOwnership(providerWorkId, claim)
    };
    leaseGuard.assertOwnership();
    const heartbeat = setInterval(() => {
      try {
        if (!fmp.renewFmpTranscriptDerivedProviderWork(providerWorkId, claim)) {
          throw new Error("FMP transcript derived provider-work lease was lost.");
        }
      } catch (error) {
        abortLostWork(error);
      }
    }, 5 * 60_000);
    heartbeat.unref?.();
    let terminalOutcome: "completed" | "no_provider_write" | "provider_write_unknown" =
      "provider_write_unknown";
    try {
      const result = await storeContexts(
        [buildSocraticMemoryDocument(current, accountEnvironment, {
          fmpRightsGeneration: claim.generation,
          fmpProviderVectorId: providerVectorId
        })],
        current.userId,
        { dedupKeyPrefix: "socratic-decision", scope: "private", leaseGuard }
      );
      terminalOutcome = result.indexed > 0
        ? "completed"
        : result.error !== undefined
          ? "provider_write_unknown"
          : "no_provider_write";
      return result;
    } finally {
      clearInterval(heartbeat);
      fmp.completeFmpTranscriptDerivedProviderWork(providerWorkId, terminalOutcome);
    }
  });
  decisionIndexQueues.set(key, run);
  void run.finally(() => {
    if (decisionIndexQueues.get(key) === run) decisionIndexQueues.delete(key);
  }).catch(() => undefined);
  return run;
}

function sha256Hex16(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

/**
 * Standalone `doc_type: "coach-note"` vector per owner note (one per note, never overwritten by a
 * sibling — `noteOrdinal` bakes uniqueness into `accession` so global content-hash dedup can never
 * eat a sibling note). This is what EPISODIC_DOC_TYPES/coachingChunks retrieval actually consumes;
 * `buildSocraticMemoryDocument`'s `coach_notes:` line only renders the live in-row window, so a
 * note that ages off the live cap (db-socratic.ts COACH_NOTES_LIVE_CAP) remains retrievable via
 * this vector even after it leaves the parent decision doc's text.
 */
export function buildCoachNoteMemoryDocument(
  decision: SocraticDecisionCase,
  note: string,
  noteOrdinal: number,
  appendedAt: string,
  accountEnvironment?: "paper" | "live"
): ContextDocument {
  const symbol = decision.symbol ?? "PORTFOLIO";
  const text = [
    "Owner coaching note",
    `ticker: ${symbol}`,
    `decision_id: ${decision.id}`,
    `note_seq: ${noteOrdinal}`,
    `timestamp: ${appendedAt}`,
    `thesis_tag: ${decision.thesisTag ?? "n/a"}`,
    `entry_market_regime: ${decision.regime ?? "n/a"}`,
    `note: ${compact(note)}`
  ].join("\n");

  return {
    text,
    metadata: {
      symbol,
      source: "socratic-coach-note",
      timestamp: appendedAt,
      accession: `${decision.id}:coach:${noteOrdinal}`,
      doc_type: "coach-note",
      memory_scope: "account",
      decision_id: decision.id,
      ...(decision.thesisTag ? { thesis_tag: decision.thesisTag } : {}),
      ...(decision.regime ? { entry_market_regime: decision.regime } : {}),
      ...(decision.connectedAccountId ? { connected_account_id: decision.connectedAccountId } : {}),
      ...(accountEnvironment ? { account_environment: accountEnvironment } : {})
    }
  };
}

/**
 * Best-effort: resolves the decision's account environment, builds the coach-note doc, and
 * upserts it. Errors propagate to the caller (db-socratic.ts call sites catch + emit the
 * `socratic_vector_write_degraded` receipt) — never blocks or fails the coach-note append itself.
 */
export async function indexCoachNoteMemory(
  decision: SocraticDecisionCase,
  note: string,
  noteOrdinal: number,
  appendedAt: string
): Promise<void> {
  const { getConnectedAccount } = await import("./db");
  const { storeContexts } = await import("./vector-db");
  const accountEnvironment = decision.connectedAccountId
    ? getConnectedAccount(decision.connectedAccountId, decision.userId)?.environment
    : undefined;
  const result = await storeContexts(
    [buildCoachNoteMemoryDocument(decision, note, noteOrdinal, appendedAt, accountEnvironment)],
    decision.userId,
    { dedupKeyPrefix: "coach-note", scope: "private" }
  );
  if (result.skipped || (result.budgetSkipped ?? 0) > 0 || (result.writeUnitBudgetSkipped ?? 0) > 0) {
    console.warn("[socratic-memory] coach-note vector write skipped:", JSON.stringify({ decisionId: decision.id, noteOrdinal, result }));
  }
}

/**
 * Standalone `doc_type: "lesson"` vector for an owner-promoted lesson
 * (`attachSocraticDecisionCoachPrimitives` `promoteTo: "lesson"`). `vector_id` is derived from the
 * lesson text (stable per distinct lesson string), so re-promoting identical text after it has
 * aged out of the `lessons` slice(-12) cap is an idempotent overwrite, never a duplicate sibling —
 * the caller (db-socratic.ts) additionally guards against re-emitting for text already present in
 * `decision.lessons`.
 */
export function buildPromotedLessonDocument(
  decision: SocraticDecisionCase,
  lessonText: string,
  accountEnvironment?: "paper" | "live"
): ContextDocument {
  const symbol = decision.symbol ?? "PORTFOLIO";
  const timestamp = new Date().toISOString();
  const hash = sha256Hex16(lessonText);
  const text = [
    "Owner-promoted lesson",
    `ticker: ${symbol}`,
    `decision_id: ${decision.id}`,
    `thesis_tag: ${decision.thesisTag ?? "n/a"}`,
    `entry_market_regime: ${decision.regime ?? "n/a"}`,
    `timestamp: ${timestamp}`,
    `lesson: ${compact(lessonText)}`
  ].join("\n");

  return {
    text,
    metadata: {
      symbol,
      source: "socratic-lesson",
      timestamp,
      accession: `${decision.id}:lesson:${hash}`,
      vector_id: `socratic-lesson:${decision.id}:${hash}`,
      doc_type: "lesson",
      memory_scope: "account",
      decision_id: decision.id,
      ...(decision.thesisTag ? { thesis_tag: decision.thesisTag } : {}),
      ...(decision.regime ? { entry_market_regime: decision.regime } : {}),
      ...(decision.connectedAccountId ? { connected_account_id: decision.connectedAccountId } : {}),
      ...(accountEnvironment ? { account_environment: accountEnvironment } : {})
    }
  };
}

/**
 * Best-effort: resolves the decision's account environment, builds the promoted-lesson doc, and
 * upserts it. Errors propagate to the caller (db-socratic.ts catches + emits the
 * `socratic_vector_write_degraded` receipt) — never blocks or fails the promotion itself.
 */
export async function indexPromotedLessonMemory(decision: SocraticDecisionCase, lessonText: string): Promise<void> {
  const { getConnectedAccount } = await import("./db");
  const { storeContexts } = await import("./vector-db");
  const accountEnvironment = decision.connectedAccountId
    ? getConnectedAccount(decision.connectedAccountId, decision.userId)?.environment
    : undefined;
  const result = await storeContexts(
    [buildPromotedLessonDocument(decision, lessonText, accountEnvironment)],
    decision.userId,
    { dedupKeyPrefix: "lesson", scope: "private" }
  );
  if (result.skipped || (result.budgetSkipped ?? 0) > 0 || (result.writeUnitBudgetSkipped ?? 0) > 0) {
    console.warn("[socratic-memory] promoted-lesson vector write skipped:", JSON.stringify({ decisionId: decision.id, result }));
  }
}
