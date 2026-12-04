// model-rotation.ts — the "__rotate__" comparative-measurement option: rotate the Proposer (green) and/or
// Reviewer (red) model through the eligible curated models, one per strategy run, weighted toward
// models underrepresented in this account's own recent rotation history.
//
// PURPOSE (owner request 2026-07-08): accrue attributed comparative history across models on the
// selected broker account. Proposals already persist `proposedByModel` (the CONCRETE serving model),
// so attribution is automatic — rotation only has to vary which model serves each run.
//
// REASONING EFFORT (per-team split 2026-07-10): a rotating seat has NO manual effort control —
// each rotated model is served at its curated recommended reasoning effort (unknown -> "medium";
// src/lib/model-reasoning-recommendations.ts), carried on the same run-scoped override as the
// model pick (green -> llmReasoningEffort, red -> redTeamReasoningEffort) and recorded on the
// `model_rotation_pick` audit. The persisted per-team efforts are untouched.
//
// HOW IT RESOLVES: `runStrategyOnce` calls `resolveModelRotationForRun` at the TOP of every run,
// BEFORE any budget preview or `resolveLlmEndpoint` call, and merges the result onto its
// RUN-SCOPED policy clone (`runPolicy`) — the same pattern as the usage-budget downgrade. The
// PERSISTED policy keeps the sentinel so the NEXT run rotates again; nothing downstream (endpoint
// resolution, timeouts, `proposedByModel` stamping) ever sees "__rotate__". A safety net in
// `resolveOpenAiModel` (llm-request.ts) covers consumers that read the persisted policy outside a
// run (chat, lesson pass, tuning): they fail closed, never serving the literal sentinel.
//
// THE PICK (ST-4692, owner: "random, or weighted semi-heavily toward models with less history in
// ST"): each rotating seat SAMPLES its model from its set, in the mode the owner chose for that
// seat (`llmRotationMode` / `redTeamRotationMode`, unset = thin-history).  `random` gives every
// candidate weight 1.  `thin-history` weighs each candidate by how much history that model has in
// this app for that user and seat: every `llm_usage` row the seat ever wrote for it, on any
// account, all time (see `modelSetHistoryCounts`).  Against the median count of the candidate
// set: no history, or under a quarter of the median, carries weight 4; under the median, weight 2;
// the rest weight 1 — never 0, so a well-covered model is still picked.  This replaced the 30-day
// count of `model_rotation_pick` audits (ST-4589): that basis credited the pick rather than the
// model that actually served, forgot everything older than a month, and counted Red picks on runs
// where Red never reviewed anything.  A run never serves Green's model line to Red: Red samples
// from its pool minus Green's model, and when nothing else is left Red has no reviewer and the
// opening is held for a human.  The ONE exception is the owner's explicit pairing of one model on
// both seats (`isOwnerExplicitSameModelPair`, ST-4692 review lead decision D1).  Green's draw in
// turn avoids a model line that would leave Red with no reviewer whenever it has another member.
// History is counted per model's OWN id (`ownModelId`, lead decision D5), and a member that keeps
// failing is capped at weight 1 (./model-rotation-failure-streak).  The RNG is injectable (`random`
// on the input) so tests stay deterministic.
//
// MODEL SETS (ST-4692): a seat that rotates over the owner's own selection draws only from it.  Its
// failover chain is the other eligible members first, in a weighted draw without replacement using
// the same mode, then the seat's optional named fallback list in the owner's order (owner ruling
// 7, Dec 2, 2026; `namedFallbacksAfterSet`), and nothing else.
// Custom model ids in a set are candidates when their endpoint resolves, and a retired model typed
// by hand is served as typed (lead decision D3).  Lead decision D2: a NON-EMPTY stored set never
// falls back to the whole pool.  Members cooling down after a 403/404 are skipped unless every
// keyed member is cooling (fail open inside the set); when nothing in the set can be served the
// seat has no model (Green's run fails closed naming the set; Red's opening is held).
//
// The pick audit is
// COMMITTED LATE: `resolveModelRotationForRun` computes the picks early (so the budget preview can
// price the concrete models) but returns a `commit()` the caller only invokes once the run is
// actually committed to serving the LLM — after account validation and the usage-budget skip gate.
// A run that aborts earlier writes no pick audit.  Per-account run locks serialize same-account
// runs.  Legacy `model_rotation:<userId>:<accountId>:<seat>` internal-settings
// pointer rows are no longer read or written (account-deletion cleanup still recognizes the
// prefix for old rows).
import { audit, getDb, resolveLlmCredential } from "./db";
import { CATALOG_ROTATION_POOL, catalogEntryFor, displaySlugFor, isCodeCliOnlyModel } from "./llm-model-catalog";
import { boundedProviderErrorDetail } from "./llm-errors";
import {
  codeCliOnlyModelServable,
  isUnavailableModelResolutionError,
  modelCredentialService,
  modelServableOnUserRoute,
  normalizeOpenRouterModelId,
  resolveLlmEndpoint,
  stripOpenRouterTilde
} from "./llm-provider";
import { isModelRotationSentinel, LLM_MODEL_ROTATION_SENTINEL } from "./llm-request";
import { isSameModelLine } from "./model-identity";
import { NAMED_FALLBACK_MOVED_REASON } from "./model-note-lines";
import { ownModelId } from "./model-own-id";
import {
  resolveRotationSeatPin,
  type ModelRotationPin,
  type RotationPinReport,
  type RotationSeatPinResolution
} from "./model-rotation-pin";
import { recommendedReasoningEffortForModel } from "./model-reasoning-recommendations";
import { rotationMemberFailureStreak } from "./model-rotation-failure-streak";
import {
  isConfiguredModelSet,
  isModelIdText,
  isOwnerExplicitSameModelPair,
  modelSelectionModeFor,
  OVER_LENGTH_MODEL_ID_REASON,
  resolveModelSetRotationMode,
  ROTATION_SELECTION_MAX_ENTRIES,
  ROTATION_SELECTION_MAX_ID_LENGTH,
  rotationSetSelection,
  sameModelRepeatReason,
  sameModelRepeats,
  servableSetMemberIds,
  setMemberModelId,
  storedSeatModelLines,
  type SameModelRepeat,
  type SeatSelectionReceipt,
  type StoredSeatModelPolicy
} from "./model-rotation-selection";
import { getOpenRouterUserModelAvailability, isOpenRouterModelAvailable } from "./openrouter-model-availability";
import {
  SEAT_NOTE_LIST_MAX,
  SEAT_NOTE_MODEL_MAX,
  SEAT_NOTE_REASON_MAX,
  type LlmReasoningEffort,
  type ModelSeatUnavailableReason,
  type ModelSelectionMode,
  type ModelServedFrom,
  type ModelSetRotationMode,
  type ModelSkipNote,
  type SeatRunNotes
} from "./types";

export { isModelRotationSentinel, LLM_MODEL_ROTATION_SENTINEL };
// Re-exported so the owner of `types.ts` can type `TradingPolicy.rotationPin` by importing from
// here (the module that USES the field) instead of reaching into the pin module directly.
export { resolveRotationSeatPin, type ModelRotationPin, type RotationPinReport, type RotationSeatPinResolution };

/**
 * A seat's selection receipt as the run hands it to the call that stamps it: the shared
 * `SeatSelectionReceipt` (model-rotation-selection.ts) plus the run-time notes (owner, Dec 2, 2026:
 * "never silently ignore anything") and, for a team whose chosen models could not start, that the
 * chain started at the named fallbacks (owner ruling 7).  The call adds `servedFrom` once a model
 * has served.
 */
export type SeatSelectionRunReceipt = SeatSelectionReceipt & SeatRunNotes & { startedAtNamedFallback?: true };

/** Cut a text to `max` characters, marking a cut with an ellipsis. */
function cutText(text: string, max: number): { text: string; cut: boolean } {
  return text.length > max ? { text: `${text.slice(0, max - 1)}…`, cut: true } : { text, cut: false };
}

/**
 * The bounded form of a skip-note list for a receipt: duplicates (same model and reason) merged,
 * each model id and reason cut to its bound, at most `SEAT_NOTE_LIST_MAX` notes.  `cut` says the
 * list lost something, so the receipt can carry `setTruncated` (never a silent cut).
 */
export function boundedSkipNotes(notes: readonly ModelSkipNote[] | undefined): { notes: ModelSkipNote[]; cut: boolean } {
  const out: ModelSkipNote[] = [];
  const seen = new Set<string>();
  let cut = false;
  for (const note of notes ?? []) {
    if (!note || typeof note.model !== "string" || typeof note.reason !== "string") continue;
    const model = cutText(note.model.trim() || "(blank)", SEAT_NOTE_MODEL_MAX);
    const reason = cutText(note.reason.trim() || "skipped", SEAT_NOTE_REASON_MAX);
    const key = `${model.text}\u0000${reason.text}`;
    if (seen.has(key)) continue;
    if (out.length >= SEAT_NOTE_LIST_MAX) {
      cut = true;
      break;
    }
    seen.add(key);
    cut = cut || model.cut || reason.cut;
    out.push({ model: model.text, reason: reason.text });
  }
  return { notes: out, cut };
}

/** The bounded form of a list of model ids for a receipt (same bounds as `boundedSkipNotes`). */
export function boundedNoteModelIds(models: readonly string[] | undefined): { models: string[]; cut: boolean } {
  const out: string[] = [];
  let cut = false;
  for (const model of models ?? []) {
    if (typeof model !== "string" || !model.trim()) continue;
    const id = cutText(model.trim(), SEAT_NOTE_MODEL_MAX);
    if (out.includes(id.text)) continue;
    if (out.length >= SEAT_NOTE_LIST_MAX) {
      cut = true;
      break;
    }
    cut = cut || id.cut;
    out.push(id.text);
  }
  return { models: out, cut };
}

/**
 * Build a seat's run-time notes for its receipt from what the draw and the chain saw.  Every field
 * is bounded and present only when it says something, so a run with nothing skipped stamps exactly
 * today's receipt.  `truncated` adds `setTruncated` for a cut made before the notes were built (the
 * set stamp cut at 40 members, for example).
 */
export function seatRunNotes(input: {
  unservableMembers?: readonly ModelSkipNote[];
  coolingMembers?: readonly string[];
  coolingFailOpen?: boolean;
  historyUnavailable?: boolean;
  skippedFallbacks?: readonly ModelSkipNote[];
  truncated?: boolean;
}): SeatRunNotes {
  const unservable = boundedSkipNotes(input.unservableMembers ? [...input.unservableMembers] : undefined);
  const cooling = boundedNoteModelIds(input.coolingMembers ? [...input.coolingMembers] : undefined);
  const skipped = boundedSkipNotes(input.skippedFallbacks ? [...input.skippedFallbacks] : undefined);
  const truncated = Boolean(input.truncated) || unservable.cut || cooling.cut || skipped.cut;
  return {
    ...(unservable.notes.length > 0 ? { unservableMembers: unservable.notes } : {}),
    ...(cooling.models.length > 0 ? { coolingMembers: cooling.models } : {}),
    ...(input.coolingFailOpen ? { coolingFailOpen: true } : {}),
    ...(input.historyUnavailable ? { historyUnavailable: true } : {}),
    ...(skipped.notes.length > 0 ? { skippedFallbacks: skipped.notes } : {}),
    ...(truncated ? { setTruncated: true } : {})
  };
}

/** Merge two sets of run-time notes (the draw's and the call's) into one bounded set. */
export function mergeSeatRunNotes(first: SeatRunNotes | undefined, second: SeatRunNotes | undefined): SeatRunNotes {
  return seatRunNotes({
    unservableMembers: [...(first?.unservableMembers ?? []), ...(second?.unservableMembers ?? [])],
    coolingMembers: [...(first?.coolingMembers ?? []), ...(second?.coolingMembers ?? [])],
    coolingFailOpen: Boolean(first?.coolingFailOpen || second?.coolingFailOpen),
    historyUnavailable: Boolean(first?.historyUnavailable || second?.historyUnavailable),
    skippedFallbacks: [...(first?.skippedFallbacks ?? []), ...(second?.skippedFallbacks ?? [])],
    truncated: Boolean(first?.setTruncated || second?.setTruncated)
  });
}

/** Only the run-time note fields of a receipt (for copying from one receipt into another). */
export function pickSeatRunNotes(source: SeatRunNotes | undefined): SeatRunNotes {
  return source ? mergeSeatRunNotes(source, undefined) : {};
}

/** The label and reason for a stored named-fallback entry that is not a model, in plain words. */
const NOT_A_MODEL_NOTES = {
  blank: { model: "(blank)", reason: "blank entry, not a model" },
  legacy: { model: "(old entry)", reason: "an old setting, not a model" }
} as const;

/**
 * The note for a stored named-fallback entry that is not a model, or undefined for a model id.
 *
 * ST-4692 r3 (W7): text that is not a model id (`isModelIdText`: a space, a missing comma such as
 * "gemini-4-neon claude-haiku-latest", a control character) is not a model either.  On main a named
 * list had no per-entry check, so such an entry can be stored; it used to be sent to the provider,
 * could start a chain and could be written as a cooldown key, while the Strategy page said it is
 * never used.  Every named chain skips an entry this returns a note for (the strategy.ts Green loop,
 * the red-team.ts Red loop, `namedFallbacksAfterSet`, `planNamedFallbackStart`,
 * `usableNamedFallbackModels`, `namedFallbackModelEntries`), so it is never called and never
 * reaches a cooldown write, and the receipt says "not a model ID", the page's words; the text is
 * cut to 64 characters (61 plus "...").  Every catalog spelling is model-id text (pinned in
 * test/st-4692-r3-runtime.test.ts), so no implicit or chosen chain entry is affected.  An over-long
 * MODEL id is still a model id here: runs call it until the next save drops it (the page says so).
 */
export function notAModelNamedEntryNote(entry: unknown): ModelSkipNote | undefined {
  if (typeof entry !== "string" || !entry.trim()) return { ...NOT_A_MODEL_NOTES.blank };
  const trimmed = entry.trim();
  if (isModelRotationSentinel(trimmed)) return { ...NOT_A_MODEL_NOTES.legacy };
  if (!isModelIdText(trimmed)) return { model: shownChosenEntryId(trimmed), reason: NOT_A_MODEL_ID_REASON };
  return undefined;
}

/** Notes for every stored named-fallback entry that is not a model (a blank, a non-text value or
 *  the old "every offered model" marker).  Such entries are never called; this says so. */
export function namedFallbackEntryNotes(named: unknown): ModelSkipNote[] {
  if (!Array.isArray(named)) return [];
  const notes: ModelSkipNote[] = [];
  for (const entry of named) {
    const note = notAModelNamedEntryNote(entry);
    if (note) notes.push(note);
  }
  return notes;
}

/**
 * Why a second listing of one model is left out (S5): in a named fallback list, where the chain
 * dedupes it (a team drawing from its chosen models, `namedFallbacksAfterSet`, or a named start,
 * `planNamedFallbackStart`).  A team holding ONE model, or drawing from every offered model, calls
 * a repeated named entry once per listing, so its receipt never says this for a named entry
 * (ST-4692 final repair R-C).  A Green Model(s) / Red Model(s) entry the run serves as the same
 * model as another is NOT given these words any more (ST-4692 r3, W4): its note uses
 * `sameModelRepeatReason`, the Strategy page's words for it (`repeatedChosenEntryNote`).
 */
export const NAMED_FALLBACK_REPEAT_REASON = "listed more than once";
/** Why a Green named fallback is tried after the ones listed below it (D1, S5).  Defined with the
 *  Model Notes lines that show it (./model-note-lines). */
export { NAMED_FALLBACK_MOVED_REASON };

/** Why a named fallback of a team drawing from every offered model was not tried (S11). */
export const EVERY_OFFERED_NAMED_NOT_TRIED_REASON = "not tried: the team draws from every offered model";

/** The model entries of a stored named list (blank and old entries left out; each model once, by
 *  its own id), in listed order. */
export function namedFallbackModelEntries(named: unknown): string[] {
  if (!Array.isArray(named)) return [];
  const seen = new Set<string>();
  const models: string[] = [];
  for (const entry of named) {
    if (notAModelNamedEntryNote(entry)) continue;
    const model = (entry as string).trim();
    const own = ownModelId(model) || model;
    if (seen.has(own)) continue;
    seen.add(own);
    models.push(model);
  }
  return models;
}

/** S11: the sentence (with its leading sentence gap) a Green failure adds when the team draws from
 *  every offered model and has named fallbacks, which are not tried; "" when it has none. */
export function greenEveryOfferedUntriedNamedSentence(named: unknown): string {
  const untried = namedFallbackModelEntries(named);
  return untried.length > 0
    ? `  The fallback models are not tried when the Green Team draws from every offered model: ${untried.join(", ")}.`
    : "";
}

/** Notes for every repeat listing of one model in a named fallback list (compared by the model's
 *  own id, lead decision D4), the same key `namedFallbacksAfterSet` dedupes by.  Only for a chain
 *  that tries each model once (S5): a team drawing from its chosen models.  A team holding one
 *  model, or drawing from every offered model with its named list as the chain, calls a repeated
 *  entry once per listing, so the caller leaves these out there (ST-4692 final repair R-C). */
export function namedFallbackRepeatNotes(named: unknown): ModelSkipNote[] {
  if (!Array.isArray(named)) return [];
  const seen = new Set<string>();
  const notes: ModelSkipNote[] = [];
  for (const entry of named) {
    if (notAModelNamedEntryNote(entry)) continue;
    const model = (entry as string).trim();
    const own = ownModelId(model) || model;
    if (seen.has(own)) notes.push({ model, reason: NAMED_FALLBACK_REPEAT_REASON });
    seen.add(own);
  }
  return notes;
}

/**
 * Notes for named fallbacks a reorder moved behind entries the owner listed after them (S5: the
 * Settings sentence says fallbacks are tried "in the order listed", so a reorder is never silent).
 * `listed` is the order the owner saved; `ordered` is the order the chain will try.
 *
 * ST-4692 r3 (W2): entries are matched by OCCURRENCE, not by first index: the k-th listing of a
 * model in `ordered` is its k-th listing in `listed`.  Before, a model listed twice ([N, N, L])
 * found its second listing at the first one's index, so its own first copy looked like a later
 * entry that "jumped ahead", and every run of a one-model or every-offered Green team with such a
 * list carried a false "tried after the other fallbacks" note.  An order equal to the listed one,
 * element by element, moved nothing and gives no note.
 */
export function movedNamedFallbackNotes(listed: readonly unknown[], ordered: readonly unknown[], reason: string = NAMED_FALLBACK_MOVED_REASON): ModelSkipNote[] {
  const listedIds = listed.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
  const orderedIds = ordered.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim());
  if (listedIds.length === orderedIds.length && listedIds.every((model, index) => model === orderedIds[index])) return [];
  // Each listed position of each model, in listed order.
  const listedPositions = new Map<string, number[]>();
  listedIds.forEach((model, index) => listedPositions.set(model, [...(listedPositions.get(model) ?? []), index]));
  // The listed position of each ordered entry (its k-th occurrence), and back.
  const seen = new Map<string, number>();
  const listedAtOf = orderedIds.map((model) => {
    const occurrence = seen.get(model) ?? 0;
    seen.set(model, occurrence + 1);
    return listedPositions.get(model)?.[occurrence] ?? -1;
  });
  const orderedAtOfListed = new Map<number, number>();
  listedAtOf.forEach((listedAt, position) => {
    if (listedAt >= 0) orderedAtOfListed.set(listedAt, position);
  });
  const notes: ModelSkipNote[] = [];
  orderedIds.forEach((model, position) => {
    const listedAt = listedAtOf[position]!;
    if (listedAt < 0) return;
    let jumpedAhead = false;
    for (let later = listedAt + 1; later < listedIds.length && !jumpedAhead; later += 1) {
      const laterPosition = orderedAtOfListed.get(later);
      jumpedAhead = laterPosition !== undefined && laterPosition < position;
    }
    if (jumpedAhead) notes.push({ model, reason });
  });
  return notes;
}

/** Reason words for a named fallback the chain skips, as the owner reads them. */
export const NAMED_FALLBACK_SKIP_REASONS = {
  proposerLine: "same model line as the proposer",
  chosen: "one of the chosen models",
  noKey: "no API key",
  route: "not available on this route",
  unresolvable: "could not be resolved"
} as const;

/**
 * The rotation pool: the curated model catalog (keep in sync with
 * app/ui/llm-model-catalog.ts CURATED_LLM_MODEL_GROUPS — src/lib must not import from app/)
 * MINUS deliberate exclusions:
 *   - mistral-small-2603 / mistral-medium-3-5 — RE-ADDED 2026-07-10 (owner directive: keep
 *     both in for now, pull out later if warranted). The capability map that 400'd every call
 *     (benchmark 2026-07-08, 0/12) was fixed 2026-07-09, and the 2026-07-10 keyed re-benchmark
 *     confirmed both complete real calls: small-2603 proposes cleanly (100% schema-valid,
 *     bracket-covered, cheap/fast); medium-3-5 at the pool's default effort (reasoning off)
 *     answers with an empty proposal list every round (model judgment, not a request-shape
 *     bug — see docs/rollouts/2026-07-10-mistral-rebench.md) but its reasoning tier does
 *     propose when explicitly requested at higher cost/latency.
 *   - grok-build-0.1 — coding specialist, soft-timeouts as a Green strategist. REMOVED FROM
 *     THE CATALOG ENTIRELY 2026-09-18 (model-catalog cleanup), not just the rotation pool —
 *     see docs/rollouts/2026-09-18-model-catalog-cleanup.md. This bullet is now historical:
 *     there is nothing left to exclude, and ROTATION_EXCLUDED_DISPLAY_SLUGS is empty.
 * Order interleaves providers so consecutive runs hit different providers even before the
 * credential filter, and so green/red (offset by the wrap-advance) pair across providers.
 */
/**
 * Per-slug OpenRouter 404 cooldown (review finding llm-10, confirmed 2026-08-20).  This file
 * used to hardcode a PERMANENT `DEAD_OPENROUTER_ROTATION_MODELS` list (`kimi-latest`,
 * `claude-fable-5`) that `applyRotationUserModelAllowlist` consulted BEFORE the live
 * `/models/user` catalog, so both models were excluded from rotation forever — even once
 * OpenRouter started serving them again.  Worse, the comment's cited 404
 * (`anthropic/claude-fable-latest`) was never the wire slug `normalizeOpenRouterModelId`
 * actually sends (`anthropic/claude-fable-5`), so the exclusion outlived its own
 * justification from day one and no code path could ever re-admit either model.  The review
 * verified both `anthropic/claude-fable-5` and `~moonshotai/kimi-latest` are served by
 * OpenRouter's live catalog today.
 *
 * The live catalog is now authoritative: `applyRotationUserModelAllowlist` keeps any slug the
 * catalog lists, full stop.  This cooldown is consulted ONLY in the fail-open paths below —
 * `/models/user` unreachable/timed out, or a live allowlist that matched nothing — and only
 * for slugs that ACTUALLY 404'd recently, recorded via `recordOpenRouterModelNotFound` at the
 * observed 404 call site (strategy.ts / red-team.ts own that call site; this module cannot
 * edit them — see the wiring note on `recordOpenRouterModelNotFound` below).  A slug that was
 * never recorded, or whose cooldown has expired, is never excluded by this mechanism — so it
 * can never repeat the old bug of excluding a working model forever.
 */
export const OPENROUTER_MODEL_NOT_FOUND_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6h: long enough to stop
// re-trying a genuinely broken slug on every scheduled run for the rest of the day, short
// enough that a transient OpenRouter hiccup does not exile a working model for days.

interface OpenRouterModelNotFoundCooldown {
  /** Unix ms until which this wire slug is treated as dead in the fail-open paths. */
  until: number;
}

/** In-process, per-slug 404 cooldown.  Same shape/spirit as the lane cooldown in
 *  llm-provider-cooldown.ts, kept as its own small local Map rather than imported from there —
 *  this cools an individual MODEL slug (any provider chain), not a provider/credential LANE,
 *  and importing across modules for one Map would add a dependency this file does not need. */
const openRouterModelNotFoundCooldowns = new Map<string, OpenRouterModelNotFoundCooldown>();

/** Cooldown key: the normalized, tilde-stripped OpenRouter wire slug — so `kimi-latest` and
 *  `moonshotai/kimi-latest` (or any tilde'd/aliased spelling of the same model) share one
 *  cooldown entry regardless of which spelling 404'd or which spelling is being checked. */
function openRouterModelCooldownKey(model: string): string {
  return stripOpenRouterTilde(normalizeOpenRouterModelId(model));
}

/** Per-USER cooldown key for a 403.  Same `user <userId>` scoping idea as `laneKey` in
 *  llm-provider-cooldown.ts: a 403 is a fact about ONE OpenRouter key (its model restrictions or
 *  guardrails) or one request, never about the model for everyone — user A's restricted key must
 *  not narrow user B's rotation pool or fallback chain (the account boundary).  The key cannot
 *  collide with a bare wire slug: slugs never contain a space. */
function openRouterUserModelCooldownKey(model: string, userId: string): string {
  return `user ${userId} ${openRouterModelCooldownKey(model)}`;
}

/** OpenRouter answers 403 when "your chosen model requires moderation and your input was
 *  flagged" (the body carries `flagged_input` / `reasons` metadata and moderation wording).  That
 *  is a property of ONE prompt, not of the model or the key — it must never cool the slug. */
export function isOpenRouterModerationRefusal(detail: string | undefined | null): boolean {
  if (!detail) return false;
  return /flagged_input|\bflagged\b|\bmoderation\b/i.test(detail);
}

/**
 * Record an observed OpenRouter 404 (unknown slug) OR 403 (key/region lacks access to a slug
 * that otherwise exists) for `model`'s wire slug, starting (or extending) its cooldown.  Called
 * from the two places these are actually observed, immediately after each chain's
 * `recordLlmProviderFailure({...})` block and gated on `attempt.provider === "openrouter" &&
 * (response.status === 404 || response.status === 403)`: the Bull attempt loop in
 * src/lib/strategy.ts and the Red attempt loop in src/lib/red-team.ts.  Both are PERMANENT right
 * now — a 403 "doesn't have access to this model or region" will not resolve itself on an
 * immediate retry the way a 429 rate limit does.  NEVER call this for a 429 — that is transient and
 * must not cool the slug.  A real observed 404/403 is the only thing that may put a slug in this
 * map — never a static list.
 *
 * Scope (review round 2026-09-25, follow-up to #3761):
 * - 404 (or no status — the historical call shape) = the wire slug is unknown to OpenRouter's
 *   catalog, which is true for every key: cooled catalog-wide.
 * - 403 = true for ONE key or ONE request: cooled only for `scope.userId`, and never at all when
 *   the body is a moderation refusal (`isOpenRouterModerationRefusal`) or no user is given.
 * - ST-4692 review (verify-sets-3): a 404 that names the user is ALSO recorded for that user.  The
 *   owner's model sets read only the user's own cooldowns (`isOpenRouterModelCoolingDownForUser`),
 *   because OpenRouter can answer 404 for an account-specific routing miss (a data-policy setting
 *   of one key), and one user's 404 must not empty another user's set or its in-set failover
 *   chain for six hours.  Whole-pool rotation keeps reading the catalog-wide key as before.
 *
 * Returns whether a cooldown was recorded.
 *
 * ST-4692 W9: every cooldown this sets for a named user is audited as
 * `openrouter_slug_cooldown_set` { userId, model, status, until, scope, runId?, providerDetail? } — the map
 * itself is in memory and was never audited, so a set member that silently stopped being drawn for
 * six hours left no trace.  The audit chain is per user, and both production callers (the Green and
 * Red attempt loops) always name the user; a call without one sets the cooldown unaudited.
 */
export function recordOpenRouterModelNotFound(
  model: string,
  /** `runId` is recorded on the audit only (so the run's timeline shows the cooldown); it never
   *  changes which keys are set. */
  scope: { status?: number; userId?: string; detail?: string; runId?: string } = {}
): boolean {
  const until = Date.now() + OPENROUTER_MODEL_NOT_FOUND_COOLDOWN_MS;
  if (scope.status === 403) {
    if (isOpenRouterModerationRefusal(scope.detail)) return false;
    if (!scope.userId) return false;
    openRouterModelNotFoundCooldowns.set(openRouterUserModelCooldownKey(model, scope.userId), { until });
    auditOpenRouterSlugCooldown(model, scope, until, "user");
    return true;
  }
  openRouterModelNotFoundCooldowns.set(openRouterModelCooldownKey(model), { until });
  if (scope.userId) openRouterModelNotFoundCooldowns.set(openRouterUserModelCooldownKey(model, scope.userId), { until });
  auditOpenRouterSlugCooldown(model, scope, until, "catalog");
  return true;
}

/** The `openrouter_slug_cooldown_set` audit (W9).  `scope` says which entries were set: "user"
 *  (a 403, this user only) or "catalog" (a 404: catalog-wide, and for this user too).  The provider
 *  detail is the redacted, capped description of the raw body.  Never throws: it runs inside the
 *  Green and Red attempt loops. */
function auditOpenRouterSlugCooldown(
  model: string,
  scope: { status?: number; userId?: string; detail?: string; runId?: string },
  until: number,
  cooled: "user" | "catalog"
): void {
  if (!scope.userId) return;
  try {
    const providerDetail = boundedProviderErrorDetail(scope.detail, { status: scope.status, model }) || undefined;
    audit(
      "openrouter_slug_cooldown_set",
      {
        userId: scope.userId,
        model,
        status: scope.status ?? null,
        until: new Date(until).toISOString(),
        scope: cooled,
        ...(scope.runId ? { runId: scope.runId } : {}),
        ...(providerDetail ? { providerDetail } : {})
      },
      scope.userId
    );
  } catch (err) {
    console.error("[model-rotation] failed to audit the OpenRouter slug cooldown:", err instanceof Error ? err.message : String(err));
  }
}

function isCooldownKeyActive(key: string, now: number): boolean {
  const record = openRouterModelNotFoundCooldowns.get(key);
  if (!record) return false;
  if (now >= record.until) {
    openRouterModelNotFoundCooldowns.delete(key);
    return false;
  }
  return true;
}

/** True while `model`'s wire slug is inside an active cooldown: a catalog-wide 404 cooldown, or —
 *  when `userId` is given — a 403 cooldown recorded for THAT user.  `now` is injectable for
 *  deterministic tests; an expired entry is pruned lazily on read. */
export function isOpenRouterModelCoolingDown(model: string, now: number = Date.now(), userId?: string): boolean {
  if (isCooldownKeyActive(openRouterModelCooldownKey(model), now)) return true;
  return userId ? isCooldownKeyActive(openRouterUserModelCooldownKey(model, userId), now) : false;
}

/** True while `model` is cooling down for THIS user only: a 403 or 404 that this user's own call
 *  got.  What the owner's model sets read (ST-4692 review, verify-sets-3): another user's 404 must
 *  not narrow this user's set draw or in-set failover chain.  False without a user. */
export function isOpenRouterModelCoolingDownForUser(model: string, now: number = Date.now(), userId?: string): boolean {
  return userId ? isCooldownKeyActive(openRouterUserModelCooldownKey(model, userId), now) : false;
}

/** Test-only: clear all per-slug OpenRouter 404 cooldown state. */
export function clearOpenRouterModelCooldowns(): void {
  openRouterModelNotFoundCooldowns.clear();
}

/**
 * Catalog ids that exist on public /models but OpenRouter cannot serve as a
 * first Green seat today (the original 2026-08-18 entry was gpt-5.6-terra,
 * removed from the curated catalog on 2026-09-18 in cursor/model-catalog-cleanup
 * because the same-input-price, cheaper-output gpt-5.6-sol replaced it).
 * The list is now empty for the curated catalog; keep the export so tests
 * that pin its shape still resolve, and so a future broken-first-pick has a
 * clear place to land without re-deriving the data flow.
 */
export const UNSERVABLE_OPENROUTER_FIRST_PICKS: readonly string[] = [];

/** Seats that completed before the 404 week and that #2829 unblocked. */
export const PREFERRED_GREEN_FAILOVER_SEATS: readonly string[] = [
  "gemini-4-hydrogen",
  "mistral-medium-latest",
  "gemini-flash-lite-latest",
  "mistral-small-latest"
];

export function isUnservableOpenRouterFirstPick(model: string): boolean {
  return UNSERVABLE_OPENROUTER_FIRST_PICKS.includes(model);
}

/** First-pick pool: drop unservable slugs when any better seat remains. */
export function greenFirstPickPool(pool: readonly string[]): string[] {
  const preferred = pool.filter((model) => !isUnservableOpenRouterFirstPick(model));
  return preferred.length > 0 ? preferred : [...pool];
}

/** Credential pool after dropping slugs currently inside an OpenRouter 404 cooldown, or a 403
 *  cooldown recorded for THIS user (see `recordOpenRouterModelNotFound` above).  Used ONLY in
 *  fail-open paths — `/models/user` unreachable/timed out, or a live allowlist that matched
 *  nothing — never while the live catalog is reachable and actually lists the model.  `now` is
 *  injectable for deterministic tests. */
export function applyRotationAvailabilityFailOpen(
  credentialPool: readonly string[],
  now: number = Date.now(),
  userId?: string
): string[] {
  return credentialPool.filter((model) => !isOpenRouterModelCoolingDown(model, now, userId));
}

/**
 * Keep catalog models whose `/models/user` row matches (alias/version-aware).  The LIVE
 * catalog is authoritative: a slug it lists is kept even if that same slug happens to be
 * inside a 404 cooldown from a past failure (review finding llm-10 — a live-catalog hit
 * always wins; the cooldown is consulted ONLY in the fail-open branch below).  If the
 * allowlist would empty an otherwise usable credential pool, fail OPEN to that pool minus
 * only the slugs currently cooling down — a successful list that omitted `*-latest` aliases
 * must not abort rotation, and must not re-exclude a model whose cooldown already expired.
 */
export function applyRotationUserModelAllowlist(
  credentialPool: readonly string[],
  modelIds: ReadonlySet<string>,
  userId?: string
): { pool: string[]; skipped: string[]; emptiedByAllowlist: boolean } {
  const matched: string[] = [];
  const skipped: string[] = [];
  for (const model of credentialPool) {
    if (isOpenRouterModelAvailable(model, modelIds)) matched.push(model);
    else skipped.push(model);
  }
  const usable = applyRotationAvailabilityFailOpen(credentialPool, Date.now(), userId);
  if (matched.length === 0 && usable.length > 0) {
    return {
      pool: usable,
      skipped: credentialPool.filter((model) => isOpenRouterModelCoolingDown(model, Date.now(), userId)),
      emptiedByAllowlist: true
    };
  }
  return { pool: matched, skipped, emptiedByAllowlist: false };
}

export const MODEL_ROTATION_POOL: readonly string[] = CATALOG_ROTATION_POOL;

/** Thin-history tiers (ST-4692, owner: "weighted semi-heavily toward models with less history in
 *  ST").  A candidate with no history, or under a quarter of the candidate set's median, is four
 *  times as likely as a well-covered one; one merely below the median is twice as likely; the rest
 *  can still be picked (weight 1, never 0). */
export const ROTATION_THIN_HISTORY_WEIGHT = 4;
export const ROTATION_UNDERREPRESENTED_WEIGHT = 2;
export const ROTATION_REPRESENTED_WEIGHT = 1;
/** Share of the median below which a candidate counts as thin history. */
export const ROTATION_THIN_HISTORY_MEDIAN_SHARE = 0.25;
/**
 * When the Green seat is rotating and the owner has not configured `llmFallbackModels`,
 * append this many other eligible pool models as implicit failover for empty/malformed
 * HTTP-200s (issue #2577).  Rotation otherwise serves one model per run, so a glitching
 * pick used to kill the whole run.  Cap stays bounded — a credits-exhausted session must not fan
 * out across the full catalog — but must survive several OpenRouter 403/404 access-denied slugs in
 * a row while other keyed seats remain (prod Autopilot 2026-10-06: pick + 2 implicit = 3 endpoints).
 */
export const ROTATION_IMPLICIT_GREEN_FAILOVERS = 12;

/** Hard ceiling on implicit rotation failover seats (belt-and-braces below pool size). */
export const ROTATION_IMPLICIT_FAILOVER_HARD_CAP = 18;

/**
 * Rotation pick pool minus slugs currently in an OpenRouter 404 (catalog-wide) or 403 (this user)
 * cooldown.  Fail OPEN to the full pool when every member is cooling — same rule as
 * `applyRotationUserModelAllowlist`.
 */
export function rotationPoolExcludingCooldown(
  pool: readonly string[],
  userId?: string,
  now: number = Date.now()
): string[] {
  const without = pool.filter((model) => !isOpenRouterModelCoolingDown(model, now, userId));
  return without.length > 0 ? without : [...pool];
}

/** Other rotation-pool models to try after a rotating primary (Green proposer OR Red reviewer —
 *  the name predates the Red reuse below but the logic is seat-agnostic), excluding the pick,
 *  any owner-configured fallbacks, AND any slug currently inside an OpenRouter 404 cooldown or a
 *  403 cooldown recorded for `userId` (`recordOpenRouterModelNotFound`) — a model that just told
 *  us it 403'd ("doesn't have access to this model or region") or 404'd must never be one of the
 *  "alternate" picks offered as the safety net for that exact failure class.  Prefer Gemini Hydrogen
 *  / Mistral Medium class seats; demote slugs OpenRouter cannot serve as a first pick to the tail.
 *  `now` is injectable for deterministic tests.  The strategy loop calls this through
 *  `planRotationImplicitFallbacks`, which also keeps the OTHER seat's model out of the chain. */
export function implicitGreenRotationFallbacks(
  pool: readonly string[],
  primary: string,
  explicit: readonly string[] = [],
  now: number = Date.now(),
  userId?: string
): string[] {
  const taken = new Set([primary, ...explicit].map((m) => m.trim()).filter(Boolean));
  const remaining = pool.filter((model) => !taken.has(model) && !isOpenRouterModelCoolingDown(model, now, userId));
  const preferred = PREFERRED_GREEN_FAILOVER_SEATS.filter((model) => remaining.includes(model));
  const otherReady = remaining.filter(
    (model) => !PREFERRED_GREEN_FAILOVER_SEATS.includes(model) && !isUnservableOpenRouterFirstPick(model)
  );
  const demoted = remaining.filter((model) => isUnservableOpenRouterFirstPick(model));
  const ordered = [...preferred, ...otherReady, ...demoted];
  const cap = Math.min(ordered.length, ROTATION_IMPLICIT_GREEN_FAILOVERS, ROTATION_IMPLICIT_FAILOVER_HARD_CAP);
  return ordered.slice(0, cap);
}

/**
 * Plan this run's implicit rotation failover chains for BOTH seats (issue #2577 for Green, the
 * 2026-09-24 access-error fix for Red), keeping each seat's chain free of the OTHER seat's model.
 *
 * Review round 2026-09-25 (P1, follow-up to #3761): Red's chain used to be built from the FULL
 * pool with only Red's own pick excluded.  Green's pick is often a preferred failover seat
 * (`PREFERRED_GREEN_FAILOVER_SEATS`, e.g. gemini-4-hydrogen), so it became Red's FIRST fallback:
 * one 403/5xx/empty body on Red's pick and the proposer reviewed its own opening — which under
 * Autopilot auto-executes, where before #3761 the unavailable review held it for approval.  The
 * mirror case existed since #2577: Green's chain could hold Red's model, so a Green failover
 * produced a proposal from the very model that then reviewed it.
 *
 * - Green's chain excludes Red's run model (`redPrimary`, the model Red actually starts with after
 *   any usage-budget downgrade) and Red's rotation pick.
 * - Red's chain excludes Green's run model (`greenPrimary`) and Green's rotation pick.
 *   debateProposal additionally refuses any fallback reviewer that turns out to be the model that
 *   actually proposed (a Green FAILOVER onto a model in Red's chain) — see red-team.ts.
 * - Comparison is by model line (`isSameModelLine`), so a namespaced or wire spelling of a fixed
 *   seat's model cannot slip through.
 * - WITHOUT an owner selection (the seat draws from the whole pool) owner-configured fallbacks win
 *   unchanged: a seat with explicit fallbacks gets no implicit chain, exactly as before.
 * - WITH an owner selection that served (ST-4692, `greenSetFailoverOrder` / `redSetFailoverOrder`):
 *   the returned chain is the other members of that set, in the weighted order the seat drew for
 *   this run.  It never continues into the default pool.  Owner ruling 7 (Dec 2, 2026, replacing
 *   lead decision D2's "named list not used"): after every chosen model the run moves on to the
 *   seat's optional named fallback list, in the order the owner listed it.  The caller appends
 *   that tail with `namedFallbacksAfterSet`; `greenInSet` / `redInSet` tell it to build the chain
 *   as in-set chain + named tail even when the in-set part is empty (a one-model set), so nothing
 *   outside the chosen models and the named list is ever used.
 *
 * (ST-4692 merge: main's PR #5525 `usesExplicitRotationPool` — a set is the seat's only pool only
 * when a draw method is saved — is not kept.  Here a NON-EMPTY stored set is always the seat's
 * only pool, whatever the method (lead decision D2, which equals main's "no broad implicit backup").)
 */
export function planRotationImplicitFallbacks(input: {
  userId?: string;
  /** Eligible pools from `resolveModelRotationForRun` — present only for a rotating seat. */
  greenRotationPool?: readonly string[];
  redRotationPool?: readonly string[];
  /** This run's rotation picks (undefined for a seat that is not rotating). */
  greenPick?: string;
  redPick?: string;
  /** The model each seat will actually START with this run (after overrides); for a fixed seat
   *  that is the owner's chosen model. */
  greenPrimary?: string | null;
  redPrimary?: string | null;
  explicitGreenFallbacks?: readonly string[];
  explicitRedFallbacks?: readonly string[];
  /** ST-4692: the seat's own set minus its pick, in this run's weighted draw order
   *  (`RotationSeatReceipt.failoverOrder`).  Present only when the seat drew from the owner's
   *  selection; absent = no selection (today's whole-pool chain and named-fallback rule). */
  greenSetFailoverOrder?: readonly string[];
  redSetFailoverOrder?: readonly string[];
  now?: number;
}): {
  green: string[];
  red: string[];
  greenInSet?: true;
  redInSet?: true;
  /** ST-4692 (owner, Dec 2, 2026: "never silently ignore anything"): the chosen models each in-set
   *  chain left out, with why (the other team's model line, paused after an access error, or past
   *  the per-run limit).  Present only for a seat drawing from its chosen models, and only when
   *  something was left out.  The caller puts them on the seat's receipt (`unservableMembers`). */
  greenInSetLeftOut?: ModelSkipNote[];
  redInSetLeftOut?: ModelSkipNote[];
} {
  const now = input.now ?? Date.now();
  const cap = Math.min(ROTATION_IMPLICIT_GREEN_FAILOVERS, ROTATION_IMPLICIT_FAILOVER_HARD_CAP);
  const without = (pool: readonly string[], others: Array<string | null | undefined>): string[] =>
    pool.filter((model) => !others.some((other) => isSameModelLine(model, other)));
  // In-set chain: the drawn order, minus the pick, the other seat's model and anything that just
  // 403'd or 404'd for THIS user (verify-sets-3: another user's 404 does not empty this user's
  // chain).  The order is already random or thin-history weighted, so it is kept as drawn.
  // ST-4692 review (lead decision D4): inside ONE seat's set members are distinct by their own id,
  // so only the pick itself is dropped and a custom sibling of it (claude-3-5-sonnet-20241022 next
  // to claude-sonnet-latest) stays a real failover.  The OTHER seat's model is still compared by
  // model line, the cautious reading across seats.
  //
  // ST-4692 repair (F3): the model the seat STARTS with (`start`, after a usage-budget downgrade
  // onto a cheaper chosen model) is left out by its own id too, so it is never tried twice.
  //
  // ST-4692 repair (F1/S2): the in-set part keeps the per-run limit of
  // `ROTATION_IMPLICIT_GREEN_FAILOVERS` other chosen models.  Each failed call can take a full call
  // timeout and Red runs a chain per proposal, so up to 39 more calls in a row could outlast the
  // 30-minute stale-run sweep.  Every member past the limit is recorded with why, never cut
  // silently.  Every member left out for the other team's line or a pause is recorded too (F4/S4).
  const inSetChain = (
    order: readonly string[],
    pick: string,
    start: string | null | undefined,
    others: Array<string | null | undefined>,
    otherLineReason: string
  ): { chain: string[]; leftOut: ModelSkipNote[] } => {
    const pickOwn = ownModelId(pick);
    const startOwn = typeof start === "string" && start.trim() ? ownModelId(start) || start.trim() : "";
    const seen = new Set<string>();
    const chain: string[] = [];
    const leftOut: ModelSkipNote[] = [];
    for (const model of order) {
      const own = ownModelId(model) || model;
      if (own === pickOwn || own === startOwn || seen.has(own)) continue;
      seen.add(own);
      if (others.some((other) => isSameModelLine(model, other))) {
        leftOut.push({ model, reason: otherLineReason });
        continue;
      }
      if (isOpenRouterModelCoolingDownForUser(model, now, input.userId)) {
        leftOut.push({ model, reason: SKIP_REASON_WORDS.cooling });
        continue;
      }
      if (chain.length >= cap) {
        leftOut.push({ model, reason: IN_SET_FAILOVER_LIMIT_REASON });
        continue;
      }
      chain.push(model);
    }
    return { chain, leftOut };
  };
  const greenInSet = Boolean(input.greenSetFailoverOrder && input.greenPick);
  const redInSet = Boolean(input.redSetFailoverOrder && input.redPick);
  const greenPlan = greenInSet
    ? inSetChain(input.greenSetFailoverOrder!, input.greenPick!, input.greenPrimary, [input.redPrimary, input.redPick], GREEN_AVOIDS_RED_LINE_REASON)
    : undefined;
  const redPlan = redInSet
    ? inSetChain(input.redSetFailoverOrder!, input.redPick!, input.redPrimary, [input.greenPrimary, input.greenPick], NAMED_FALLBACK_SKIP_REASONS.proposerLine)
    : undefined;
  const green = greenPlan
    ? greenPlan.chain
    : input.greenRotationPool && input.greenPick && (input.explicitGreenFallbacks ?? []).length === 0
      ? implicitGreenRotationFallbacks(without(input.greenRotationPool, [input.redPrimary, input.redPick]), input.greenPick, [], now, input.userId)
      : [];
  const red = redPlan
    ? redPlan.chain
    : input.redRotationPool && input.redPick && (input.explicitRedFallbacks ?? []).length === 0
      ? implicitGreenRotationFallbacks(without(input.redRotationPool, [input.greenPrimary, input.greenPick]), input.redPick, [], now, input.userId)
      : [];
  return {
    green,
    red,
    ...(greenInSet ? { greenInSet: true as const } : {}),
    ...(redInSet ? { redInSet: true as const } : {}),
    ...(greenPlan && greenPlan.leftOut.length > 0 ? { greenInSetLeftOut: greenPlan.leftOut } : {}),
    ...(redPlan && redPlan.leftOut.length > 0 ? { redInSetLeftOut: redPlan.leftOut } : {})
  };
}

/** Why a chosen model past the per-run limit is not in a team's failover chain (F1/S2). */
export const IN_SET_FAILOVER_LIMIT_REASON = `not tried: a run tries at most ${ROTATION_IMPLICIT_GREEN_FAILOVERS} other chosen models`;
/** Why a Green chosen model on Red's model line is left out of Green's failover (D1). */
export const GREEN_AVOIDS_RED_LINE_REASON = "same model line the Red Team reviews with";

/**
 * The named fallback tail of a seat that draws from the owner's chosen models.  Owner ruling 7
 * (Dec 2, 2026): "can still have named fallbacks optionally though should fallback to other
 * options within the list before the fallback options that are optionally listed."  So a seat's
 * chain is its other chosen models first (in the draw order of its method), then these entries,
 * in the order the owner listed them, and nothing else (no broad implicit backup).
 *
 * An entry that is itself one of the chosen models (compared by the model's own id, lead decision
 * D4) or the model this seat starts with is left out here: the chosen part of the chain already
 * covers it, tried or skipped for a recorded reason (cooling, no key, the other team's model).
 * Blank entries and the rotation sentinel are not models.  Entries on the other team's model line
 * are KEPT here: Green's tail is reordered by `orderGreenNamedFallbacksForRed` (D1) and Red skips
 * a reviewer on the proposer's line at call time, with a recorded reason (red-team.ts).
 */
export function namedFallbacksAfterSet(input: {
  /** The seat's stored named list (`llmFallbackModels` / `redTeamFallbackModels`). */
  named: readonly unknown[] | null | undefined;
  /** The seat's STORED set (`llmRotationModels` / `redTeamRotationModels`). */
  storedSet: unknown;
  /** The model the seat starts with this run (a chosen model, or, owner ruling 7, the named
   *  fallback it started at because no chosen model could start).  The other named entries follow
   *  it in the listed order; one judged unable to start is judged again at call time and skipped
   *  there with its reason (so an entry moved behind the start for D1 is still tried). */
  pick?: string | null;
}): string[] {
  const { catalog, custom } = rotationSetSelection(input.storedSet);
  const taken = new Set([...catalog, ...custom, input.pick ?? ""].map((model) => ownModelId(model)).filter(Boolean));
  const tail: string[] = [];
  for (const entry of Array.isArray(input.named) ? input.named : []) {
    // Not a model (blank, the sentinel, or, ST-4692 r3 W7, text that is not a model id): never in
    // the chain.  The caller records it (`namedFallbackEntryNotes`).
    if (notAModelNamedEntryNote(entry)) continue;
    const model = (entry as string).trim();
    const own = ownModelId(model) || model;
    if (taken.has(own)) continue;
    taken.add(own);
    tail.push(model);
  }
  return tail;
}

/**
 * ST-4692 final review (receipts-2): what a model the usage budget put in place of the team's start
 * is, by membership, for the receipt's `servedFrom` (owner ruling 7: the run record says whether a
 * chosen model or a named fallback served).  The budget's cheaper model comes from the catalog's
 * downgrade map, not from the team's lists, so it is labelled only by what it actually is:
 *   - "chosen" when its own id is in the team's STORED chosen list (its stored set, or its one
 *     stored model for a single-model team; a team drawing from every offered model stores none);
 *   - "named-fallback" when its own id is in the team's stored named fallback list;
 *   - undefined when it is in neither: the receipt then leaves `servedFrom` out, and the run's
 *     "Usage budget:" note says which model ran instead of which.
 * Compared by the model's own id (lead decision D4).  A model in both lists is a chosen model, as
 * the run's chain treats it (`namedFallbacksAfterSet`).
 */
export function budgetSubstituteServedFrom(input: {
  model: string | null | undefined;
  /** The team's stored chosen models (`llmRotationModels` / `redTeamRotationModels`), or for a
   *  single-model team a one-entry list of its stored model. */
  chosen: unknown;
  /** The team's stored named fallback list. */
  named: unknown;
}): ModelServedFrom | undefined {
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!model || isModelRotationSentinel(model)) return undefined;
  const own = ownModelId(model) || model;
  const sameModel = (entry: string): boolean => (ownModelId(entry) || entry.trim()) === own;
  const { catalog, custom } = rotationSetSelection(input.chosen);
  if ([...catalog, ...custom].some(sameModel)) return "chosen";
  return namedFallbackModelEntries(input.named).some(sameModel) ? "named-fallback" : undefined;
}

/**
 * The usage-budget decision's view of a ROTATING Red's other reviewers this run (lead decision D16;
 * ST-4692 final review, money-path-1): exactly the chain the run gives Red, so the decision never
 * counts a model Red will not try.
 *   - Red drew from its own chosen models: their failover order, then its named fallbacks after
 *     them (owner ruling 7).
 *   - Red draws from every offered model: its stored named list when that list is not empty (any
 *     entry, as `planRotationImplicitFallbacks` builds the implicit pool chain only for an EMPTY
 *     named list), else the pool it drew from.
 * The decision itself counts only entries with a key and a model for the user (usage-budget.ts).
 */
export function rotatingRedReviewersForBudget(input: {
  redSeat: Pick<RotationSeatReceipt, "ownerSet" | "failoverOrder">;
  /** The stored `redTeamFallbackModels`. */
  named: readonly unknown[] | null | undefined;
  /** The stored `redTeamRotationModels`. */
  storedSet: unknown;
  /** Red's pick this run. */
  pick?: string | null;
  /** Red's eligible pool this run (`redRotationPool`). */
  pool?: readonly string[] | null;
}): unknown[] {
  if (input.redSeat.ownerSet) {
    return [...(input.redSeat.failoverOrder ?? []), ...namedFallbacksAfterSet({ named: input.named, storedSet: input.storedSet, pick: input.pick })];
  }
  const named = Array.isArray(input.named) ? input.named : [];
  return named.length > 0 ? [...named] : [...(input.pool ?? [])];
}

const RED_REVIEW_PROBE_URL = "https://api.openai.com/v1/chat/completions";

/**
 * Why one named fallback cannot start a team's chain, or undefined when it can: the same probe the
 * call-time chain uses (strategy.ts Green loop, red-team.ts Red loop), a key and a model from
 * `resolveLlmEndpoint` on this user's route.  Never throws: any error is a reason.
 */
function namedFallbackStartBlocker(model: string, seat: "green" | "red", userId: string): string | undefined {
  try {
    const endpoint =
      seat === "green"
        ? resolveLlmEndpoint({ llmModel: model }, userId)
        : resolveLlmEndpoint({ redTeamLlmModel: model }, userId, RED_REVIEW_PROBE_URL, "red");
    if (!endpoint.key) return NAMED_FALLBACK_SKIP_REASONS.noKey;
    if (!endpoint.model) return NAMED_FALLBACK_SKIP_REASONS.unresolvable;
    return undefined;
  } catch (error) {
    return isUnavailableModelResolutionError(error) ? NAMED_FALLBACK_SKIP_REASONS.route : NAMED_FALLBACK_SKIP_REASONS.unresolvable;
  }
}

/**
 * The named fallbacks of a team that could start its chain (F2): model entries that are not one
 * of the team's chosen models and have a key and a route (the same probe as
 * `planNamedFallbackStart`).  Listed order, each model once.
 */
export function usableNamedFallbackModels(input: {
  named: readonly unknown[] | null | undefined;
  storedSet: unknown;
  seat: "green" | "red";
  userId: string;
}): string[] {
  const { catalog, custom } = rotationSetSelection(input.storedSet);
  const chosen = new Set([...catalog, ...custom].map((model) => ownModelId(model)).filter(Boolean));
  const seen = new Set<string>();
  const usable: string[] = [];
  for (const entry of Array.isArray(input.named) ? input.named : []) {
    if (notAModelNamedEntryNote(entry)) continue;
    const model = (entry as string).trim();
    const own = ownModelId(model) || model;
    if (chosen.has(own) || seen.has(own)) continue;
    seen.add(own);
    if (!namedFallbackStartBlocker(model, input.seat, input.userId)) usable.push(model);
  }
  return usable;
}

/** The result of `planNamedFallbackStart`: the named fallback the chain starts at (absent when
 *  none can), and every named entry passed over before it (or all of them), with why. */
export interface NamedFallbackStart {
  model?: string;
  skipped: ModelSkipNote[];
}

/**
 * Owner ruling 7 (Dec 2, 2026): "If no chosen model can run at all (no key, no route), the chain
 * starts at the named fallbacks."  For a team drawing from its chosen models when none of them can
 * start, the first entry of the team's named fallback list that can run, in the order the owner
 * listed it; the entries after it follow it as the chain (`namedFallbacksAfterSet` with `after`).
 * Nothing outside the chosen models and the named list is ever used.
 *
 * Passed over, each with a recorded reason (never silently): an entry that is not a model (blank,
 * or the old "every offered model" marker); an entry that is one of the chosen models (it was
 * judged with them and could not start); for Red, an entry on the proposer's model line (lead
 * decision D1) unless the owner put both teams on that one model (`allowProposerLine`); and an
 * entry with no key or route (`namedFallbackStartBlocker`).
 *
 * `avoidLine` (Green, lead decision D1): entries on the one model line Red can review with are
 * tried after the others, so Green's start does not leave Red with no reviewer while Green has
 * another choice.  They are kept, so they still start when nothing else can.
 */
export function planNamedFallbackStart(input: {
  named: readonly unknown[] | null | undefined;
  storedSet: unknown;
  seat: "green" | "red";
  userId: string;
  /** Red: the model the trade's proposer runs this time (Green's start). */
  proposer?: string | null;
  /** Red: the owner explicitly put both teams on the proposer's line (D1's one exception). */
  allowProposerLine?: boolean;
  /** Green: the one model line Red can review with this run, if any. */
  avoidLine?: string | null;
}): NamedFallbackStart {
  const { catalog, custom } = rotationSetSelection(input.storedSet);
  const chosen = new Set([...catalog, ...custom].map((model) => ownModelId(model)).filter(Boolean));
  // Notes are kept with the entry's place in the owner's list, so the receipt reads in that order
  // whatever order the entries were judged in.
  const notes: Array<{ index: number; note: ModelSkipNote }> = [];
  const candidates: Array<{ index: number; model: string }> = [];
  const seen = new Set<string>();
  (Array.isArray(input.named) ? input.named : []).forEach((entry, index) => {
    const notAModel = notAModelNamedEntryNote(entry);
    if (notAModel) {
      notes.push({ index, note: notAModel });
      return;
    }
    const model = (entry as string).trim();
    const own = ownModelId(model) || model;
    if (chosen.has(own)) {
      notes.push({ index, note: { model, reason: NAMED_FALLBACK_SKIP_REASONS.chosen } });
      return;
    }
    // A second listing of one model is the same entry: judged once, and recorded (S5).
    if (seen.has(own)) {
      notes.push({ index, note: { model, reason: NAMED_FALLBACK_REPEAT_REASON } });
      return;
    }
    seen.add(own);
    candidates.push({ index, model });
  });
  const avoidLine = typeof input.avoidLine === "string" && input.avoidLine.trim() ? input.avoidLine.trim() : "";
  const ordered = avoidLine
    ? [
        ...candidates.filter((candidate) => !isSameModelLine(candidate.model, avoidLine)),
        ...candidates.filter((candidate) => isSameModelLine(candidate.model, avoidLine))
      ]
    : candidates;
  const proposer = typeof input.proposer === "string" ? input.proposer.trim() : "";
  const inListOrder = (): ModelSkipNote[] => [...notes].sort((a, b) => a.index - b.index).map((entry) => entry.note);
  for (const { index, model } of ordered) {
    if (input.seat === "red" && proposer && !input.allowProposerLine && isSameModelLine(model, proposer)) {
      notes.push({ index, note: { model, reason: NAMED_FALLBACK_SKIP_REASONS.proposerLine } });
      continue;
    }
    const blocker = namedFallbackStartBlocker(model, input.seat, input.userId);
    if (blocker) {
      notes.push({ index, note: { model, reason: blocker } });
      continue;
    }
    // ST-4692 repair (S5): entries listed before the start that `avoidLine` moved behind it are
    // still tried after it; say they were moved, and why.
    if (avoidLine) {
      for (const candidate of candidates) {
        if (candidate.index < index && isSameModelLine(candidate.model, avoidLine)) {
          notes.push({ index: candidate.index, note: { model: candidate.model, reason: NAMED_FALLBACK_MOVED_REASON } });
        }
      }
    }
    return { model, skipped: inListOrder() };
  }
  return { skipped: inListOrder() };
}

/**
 * Green's NAMED fallback list, ordered so a Green failover does not leave Red without a reviewer
 * when Green has another choice (ST-4692 review, lead decision D1: "Green's failover avoids a line
 * that would leave Red without a reviewer ... whenever Green has another servable member").
 *
 * Red loses its reviewer only when EVERY model Red can review with this run (its run primary and
 * its run chain) is on one model line and Green's proposal comes from that line: the primary is
 * skipped as the proposer's line and nothing else is left.  Entries of Green's list on that one
 * line move behind the others, in their stored order; they are kept, so they still serve when
 * nothing else does (and the opening is then held, never reviewed by its proposer).  Unchanged
 * when Red has two or more lines, when Red has no model, and for the owner's explicit same-model
 * pairing (`isOwnerExplicitSameModelPair`), where Red may review that line.  The in-set and
 * whole-pool implicit chains already leave Red's models out (`planRotationImplicitFallbacks`).
 */
export function orderGreenNamedFallbacksForRed(input: {
  fallbacks: readonly string[];
  /** The model Red starts with this run, after any rotation draw and budget downgrade. */
  redPrimary?: string | null;
  /** Red's failover chain this run: its named list, or the in-set / implicit chain. */
  redChain?: readonly unknown[] | null;
  /** `isOwnerExplicitSameModelPair` on the STORED policy. */
  ownerExplicitPair?: boolean;
}): string[] {
  const fallbacks = [...input.fallbacks];
  const redPrimary = typeof input.redPrimary === "string" ? input.redPrimary.trim() : "";
  if (input.ownerExplicitPair || !redPrimary || isModelRotationSentinel(redPrimary)) return fallbacks;
  // ST-4692 r3 (W7): an entry Red never calls (blank, the sentinel, text that is not a model id;
  // `notAModelNamedEntryNote`) is not a line Red can review with.
  const redChain = Array.isArray(input.redChain)
    ? input.redChain.filter((entry): entry is string => !notAModelNamedEntryNote(entry))
    : [];
  const criticalLine = soleModelLine([redPrimary, ...redChain.map((entry) => entry.trim())]);
  if (!criticalLine) return fallbacks;
  const onRedLine = (entry: string): boolean => typeof entry === "string" && isSameModelLine(entry, criticalLine);
  return [...fallbacks.filter((entry) => !onRedLine(entry)), ...fallbacks.filter((entry) => onRedLine(entry))];
}

/**
 * Pure weighting rule (unit-testable without a DB).
 *
 * `random`: every candidate carries weight 1.
 *
 * `thin-history` (the default): tiered on each candidate's history count against the median count
 * of the candidate set.  No history, or under a quarter of the median: weight 4.  Under the
 * median: weight 2.  Otherwise weight 1.  A zero-history model is ALWAYS weight 4, even when the
 * median is itself zero (counts [0, 0, 5]: the two unserved models must still be favoured).  Equal
 * counts degrade to uniform sampling (all 4 when nobody has history, all 1 otherwise).
 */
export function rotationRepresentationWeights(
  pool: readonly string[],
  counts: ReadonlyMap<string, number>,
  mode: ModelSetRotationMode = "thin-history",
  /** ST-4692 review (lead decision D5): members that keep failing.  Their weight is capped at 1 so
   *  a member that never answers (and so never builds history) is not favoured on every run. */
  demoted?: ReadonlySet<string>
): number[] {
  if (mode === "random") return pool.map(() => ROTATION_REPRESENTED_WEIGHT);
  const observed = pool.map((model) => {
    const count = counts.get(model);
    return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  });
  if (observed.length === 0) return [];
  const sorted = [...observed].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return observed.map((count, i) => {
    if (demoted?.has(pool[i]!)) return ROTATION_REPRESENTED_WEIGHT;
    if (count === 0 || count < ROTATION_THIN_HISTORY_MEDIAN_SHARE * median) return ROTATION_THIN_HISTORY_WEIGHT;
    return count < median ? ROTATION_UNDERREPRESENTED_WEIGHT : ROTATION_REPRESENTED_WEIGHT;
  });
}

/** A failure streak of this length or more caps a member's weight at 1 (lead decision D5). */
export const ROTATION_FAILURE_STREAK_DEMOTION = 2;

/** The members of `pool` that keep failing for this user and seat (lead decision D5): a streak of
 *  two or more failed calls with no answer in between, the last under six hours old
 *  (./model-rotation-failure-streak).  Keyed by each member's own id, so a custom sibling of a
 *  catalog model has its own streak. */
export function rotationMembersDemotedForFailures(
  pool: readonly string[],
  userId: string,
  seat: "green" | "red"
): Set<string> {
  const demoted = new Set<string>();
  for (const model of pool) {
    if (rotationMemberFailureStreak({ userId, seat, model }) >= ROTATION_FAILURE_STREAK_DEMOTION) demoted.add(model);
  }
  return demoted;
}

/** One seat's weighted pick: the model served this run plus the weighting receipts for the audit. */
export interface WeightedRotationPick {
  model: string;
  /** Weight the sampled model carried (4 = thin history, 2 = below the median, 1 = the rest, and
   *  always 1 in random mode). */
  weight: number;
  /** The model's history count the weight was computed from (`modelSetHistoryCounts`): every call
   *  this seat ever recorded for it, for this user. */
  representation: number;
  /** True when the weight came from a controlled-experiment pin rather than the learned rule
   *  (review "rank 6"). Absent/false on an ordinary learned pick, so a per-model report can keep
   *  experiment runs out of the comparison without reading the pin audit table. */
  pinned?: boolean;
}

/**
 * Proportional (weighted) sampling over the pool. `random()` must return a value in [0, 1) —
 * injectable so tests are deterministic; callers default it to Math.random. Out-of-range or
 * non-finite RNG output is clamped defensively rather than thrown.
 *
 * `weightOverrides` (review "rank 6", 2026-09-25 — the controlled-model-test lever) layers a pin's
 * per-model weights OVER the learned representation weights: a listed model carries the pinned
 * weight, every other model keeps its learned one.  Weight 0 is an EXCLUSION for the experiment
 * window, which is why the last-member floor below resolves to the last POSITIVE-weight candidate
 * rather than the last array element — a floating-point edge must never serve a model the operator
 * pinned out.  A weight set that leaves nothing positive degrades to the learned weights instead of
 * returning no pick (a starved rotation is the one outcome a pin must never cause; the pin resolver
 * refuses such a set up front and this is the belt-and-braces floor behind it).
 */
export function weightedRotationPick(input: {
  pool: readonly string[];
  counts: ReadonlyMap<string, number>;
  random: () => number;
  weightOverrides?: ReadonlyMap<string, number>;
  /** ST-4692: how the seat draws.  Absent = thin-history, the owner's default. */
  mode?: ModelSetRotationMode;
  /** Lead decision D5: members capped at weight 1 for repeated failures (a pin still overrides). */
  demoted?: ReadonlySet<string>;
}): WeightedRotationPick | undefined {
  const { pool, counts } = input;
  if (pool.length === 0) return undefined;
  const learned = rotationRepresentationWeights(pool, counts, input.mode, input.demoted);
  const overrides = input.weightOverrides;
  const pinned = overrides
    ? learned.map((weight, i) => {
        const override = overrides.get(pool[i]!);
        return override === undefined ? weight : override;
      })
    : learned;
  const total = pinned.reduce((sum, weight) => sum + weight, 0);
  const weights = total > 0 ? pinned : learned;
  const effectiveTotal = total > 0 ? total : learned.reduce((sum, weight) => sum + weight, 0);
  const raw = input.random();
  const r = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1 - Number.EPSILON) : 0;
  let cumulative = 0;
  for (let i = 0; i < pool.length; i++) {
    cumulative += weights[i]!;
    if (r * effectiveTotal < cumulative) {
      return {
        model: pool[i]!,
        weight: weights[i]!,
        representation: counts.get(pool[i]!) ?? 0,
        ...(overrides?.has(pool[i]!) ? { pinned: true } : {})
      };
    }
  }
  // Unreachable with a clamped r (< 1 guarantees r * total < total = final cumulative), kept as a
  // belt-and-braces floor so a floating-point edge can never yield "no pick" on a non-empty pool.
  // Last POSITIVE-weight candidate, not the last element: with a pin in force the tail member can
  // carry weight 0, and the floor must not resurrect a model the experiment excluded.
  for (let i = pool.length - 1; i >= 0; i--) {
    if ((weights[i] ?? 0) > 0) {
      return {
        model: pool[i]!,
        weight: weights[i]!,
        representation: counts.get(pool[i]!) ?? 0,
        ...(overrides?.has(pool[i]!) ? { pinned: true } : {})
      };
    }
  }
  // Every weight is 0 or negative: no distribution exists, so fall back to the learned weights
  // rather than serving the sentinel or nothing.
  const last = pool.length - 1;
  return { model: pool[last]!, weight: learned[last]!, representation: counts.get(pool[last]!) ?? 0 };
}

/**
 * A weighted draw WITHOUT replacement over the whole pool: the order a model set fails over in
 * (ST-4692).  Each step is one `weightedRotationPick` over what is left, so the order follows the
 * seat's own mode — uniform in random mode, thin history first (on average) otherwise — instead of
 * a fixed catalog preference.  Weights are recomputed over the remaining members at every step.
 */
export function weightedRotationOrder(input: {
  pool: readonly string[];
  counts: ReadonlyMap<string, number>;
  random: () => number;
  weightOverrides?: ReadonlyMap<string, number>;
  mode?: ModelSetRotationMode;
  demoted?: ReadonlySet<string>;
}): string[] {
  const remaining = [...input.pool];
  const order: string[] = [];
  while (remaining.length > 0) {
    const pick = weightedRotationPick({ ...input, pool: remaining });
    if (!pick) break;
    order.push(pick.model);
    remaining.splice(remaining.indexOf(pick.model), 1);
  }
  return order;
}

/**
 * The rotation pool restricted to models whose provider credential actually RESOLVES for this
 * user (their own key or the operator failover) — rotation must never inject a guaranteed-failure
 * run by picking a model nobody holds a key for.
 */
export interface EligibleRotationPool {
  pool: string[];
  skipped: string[];
  availability: "checked" | "not_checked" | "unavailable";
  availabilityError?: string;
  /** ST-4692 review: why each skipped candidate was skipped, so a model set that cannot be served
   *  can say why member by member (lead decision D2).  Absent for a candidate that was not skipped. */
  skipReasons?: Record<string, RotationSkipReason>;
  /** Keyed candidates that a fail-open path dropped ONLY because they are inside an OpenRouter
   *  403/404 cooldown.  A model set still fails open to them when every keyed member is cooling
   *  (lead decision D2), so they must not read as "no key". */
  coolingDropped?: string[];
}

/** Why a rotation candidate is not in this user's eligible pool. */
export type RotationSkipReason = "no_key" | "not_listed" | "route_unavailable" | "not_resolvable" | "cooling";

/** Plain words for a skip reason, as the owner reads them in a run message or an audit. */
const SKIP_REASON_WORDS: Record<RotationSkipReason | "no_longer_offered", string> = {
  no_key: "no API key",
  not_listed: "not offered for this API key",
  route_unavailable: "not available on this route",
  not_resolvable: "could not be resolved",
  cooling: "cooling down after an access error",
  no_longer_offered: "no longer offered"
};

/**
 * The models of the owner's stored sets that are NOT in the default pool: opt-in catalog rows
 * (excluded for cost, or Code CLI-only) and custom model ids (ST-4692).  Pass the result to
 * `eligibleRotationPool` so they are checked like every other candidate.  Shared by the run and by
 * the Run-once precheck, so both judge the same candidate list.
 */
export function rotationSetExtraCandidates(...storedSets: unknown[]): string[] {
  const extra: string[] = [];
  for (const stored of storedSets) {
    const { catalog, custom } = rotationSetSelection(stored);
    for (const model of [...catalog, ...custom]) {
      if (!MODEL_ROTATION_POOL.includes(model) && !extra.includes(model)) extra.push(model);
    }
  }
  return extra;
}

/**
 * A custom (non-catalog) model id is a candidate only when the endpoint resolver accepts it and a
 * key resolves for the route it lands on (ST-4692).  An unavailable id (for example a removed
 * Llama id, or a route that is not ready) is skipped; any other error still propagates.
 */
function customRotationCandidateResolves(model: string, userId: string): boolean {
  if (isModelRotationSentinel(model)) return false;
  try {
    const endpoint = resolveLlmEndpoint({ llmModel: model }, userId);
    return Boolean(endpoint.key && endpoint.model);
  } catch (error) {
    if (isUnavailableModelResolutionError(error)) return false;
    throw error;
  }
}

export async function eligibleRotationPool(
  userId: string,
  /** ST-4589: catalog models the owner ticked that are NOT in the default pool (e.g. a model
   *  excluded for cost), and ST-4692 custom model ids from a set.  They go through the same
   *  credential + availability checks; callers keep them out of the default pool themselves.
   *  Empty = the pre-ST-4589 candidate list exactly. */
  extraCandidates: readonly string[] = []
): Promise<EligibleRotationPool> {
  // A custom id has no catalog row to vouch for it, so its endpoint must resolve before it is
  // even offered to the credential and availability checks below.
  const unresolvedCustom = extraCandidates.filter(
    (model) => !MODEL_ROTATION_POOL.includes(model) && !displaySlugFor(model) && !customRotationCandidateResolves(model, userId)
  );
  const candidates = [
    ...MODEL_ROTATION_POOL,
    ...extraCandidates.filter((model) => !MODEL_ROTATION_POOL.includes(model) && !unresolvedCustom.includes(model))
  ];
  // Code CLI-only models run nowhere else: eligible only while this user's Meta route is a ready
  // Code CLI route, so neither a pick nor an implicit failover can land on an unservable id.  When
  // they ARE servable they bypass the OpenRouter /models/user allowlist below (OpenRouter never
  // lists them; the Code CLI broker serves them).
  const cliOnly = candidates.filter((model) => isCodeCliOnlyModel(model));
  const cliOnlyReady = cliOnly.filter((model) => codeCliOnlyModelServable(model, userId));
  const cliOnlyBlocked = cliOnly.filter((model) => !cliOnlyReady.includes(model));
  // A Meta model the Code CLI broker cannot serve (Glimmer) is unservable while this user's Meta
  // route is Code CLI: resolveLlmEndpoint would refuse it, so it is neither picked nor a failover.
  const others = candidates.filter((model) => !isCodeCliOnlyModel(model));
  const routeBlocked = others.filter((model) => !modelServableOnUserRoute(model, userId));
  const rest = await eligibleApiRotationPool(userId, others.filter((model) => !routeBlocked.includes(model)));
  const skipReasons: Record<string, RotationSkipReason> = { ...(rest.skipReasons ?? {}) };
  for (const model of [...routeBlocked, ...cliOnlyBlocked]) skipReasons[model] = "route_unavailable";
  for (const model of unresolvedCustom) skipReasons[model] = "not_resolvable";
  return {
    ...rest,
    pool: [...rest.pool, ...cliOnlyReady],
    skipped: [...rest.skipped, ...routeBlocked, ...cliOnlyBlocked, ...unresolvedCustom],
    skipReasons
  };
}

async function eligibleApiRotationPool(userId: string, candidates: readonly string[]): Promise<EligibleRotationPool> {
  const skipped: string[] = [];
  const skipReasons: Record<string, RotationSkipReason> = {};
  const isTest = process.env.NODE_ENV === "test";
  const credentialPool: string[] = [];
  for (const model of candidates) {
    // Match execution: prefer this user's OpenRouter key, then the native family credential.
    if (resolveLlmCredential(modelCredentialService(model, userId), userId).key) credentialPool.push(model);
    else {
      skipped.push(model);
      skipReasons[model] = "no_key";
    }
  }
  if (credentialPool.length === 0 || isTest) return { pool: credentialPool, skipped, skipReasons, availability: "not_checked" };

  const credential = resolveLlmCredential("openrouter", userId);
  if (!credential.key) {
    // Native-key pool already filtered.  Do not empty it just because OpenRouter is unused.
    return { pool: credentialPool, skipped, skipReasons, availability: "not_checked" };
  }
  const availability = await getOpenRouterUserModelAvailability(credential.key, credential.keyRef);
  if (availability.status === "unavailable") {
    // Fail OPEN to the credential-filtered pool so a /models/user timeout or 429 cannot
    // wipe rotation (that aborted every scheduled run on 2026-08-13).  Still drop any slug
    // currently inside an OpenRouter 404 cooldown (recordOpenRouterModelNotFound) — serving
    // a slug that just 404'd is how fail-open became "empty rotation seats" on
    // 2026-08-13/14.  Unlike the old hardcoded list, a slug only lands here after an
    // OBSERVED recent 404, and it clears itself once the cooldown TTL elapses — it can never
    // exclude a working model forever the way the old static list did (review finding llm-10).
    const safe = applyRotationAvailabilityFailOpen(credentialPool, Date.now(), userId);
    const cooling = credentialPool.filter((model) => isOpenRouterModelCoolingDown(model, Date.now(), userId));
    for (const model of cooling) skipReasons[model] = "cooling";
    return {
      pool: safe,
      skipped: [...skipped, ...cooling],
      skipReasons,
      ...(cooling.length > 0 ? { coolingDropped: cooling } : {}),
      availability: "unavailable",
      availabilityError: availability.reason
    };
  }
  if (availability.status === "available") {
    const allowlist = applyRotationUserModelAllowlist(credentialPool, availability.modelIds, userId);
    // In the fail-open branch the allowlist matched nothing and only cooling slugs were dropped; in
    // the ordinary branch a skipped slug is one the key's live list does not offer.
    for (const model of allowlist.skipped) skipReasons[model] = allowlist.emptiedByAllowlist ? "cooling" : "not_listed";
    return {
      pool: allowlist.pool,
      skipped: [...skipped, ...allowlist.skipped],
      skipReasons,
      ...(allowlist.emptiedByAllowlist && allowlist.skipped.length > 0 ? { coolingDropped: allowlist.skipped } : {}),
      availability: "checked",
      ...(allowlist.emptiedByAllowlist ? { availabilityError: "allowlist_emptied_pool" } : {})
    };
  }
  return { pool: credentialPool, skipped, skipReasons, availability: "not_checked" };
}

/** The `llm_usage` contexts that are a seat's own decisions (ST-4692).  `strategy-bear` is the
 *  in-loop Bear adversary that was Red's job until 2026-07-09.  The `-late` contexts are spend for
 *  an answer the run did not use, so they are not history of a decision. */
const SEAT_HISTORY_CONTEXTS: Record<"green" | "red", readonly string[]> = {
  green: ["strategy"],
  red: ["red-team", "strategy-bear"]
};

/**
 * How much history each model has in this app for one user and seat (ST-4692): the count of
 * `llm_usage` rows the seat wrote, grouped by the model's OWN id (`ownModelId`, lead decision D5):
 * the wire and display spellings of one catalog row count together, but an older model the catalog
 * folds forward (gemini-3.5-flash, an alias of gemini-4-hydrogen) keeps its own count, so a model
 * that has never run is thin history even when its predecessors ran a lot.  Only rows whose status
 * is NULL or "success" count: a reply with no usable content is written as "error" (lead decision
 * D8) and is not history of a decision.  All accounts, all time: the owner's question is how much
 * the app has seen of a model, and `llm_usage` rows are never age-deleted.  ONE grouped query per
 * seat per run, never one per model.
 *
 * Unlike the pick audits this replaced, the count credits the model that actually SERVED (a
 * failover counts for the model that answered, a fixed-seat run counts too), and a Red count only
 * grows when Red really reviewed something.  A run under a rotation pin counts like any other: it
 * is real history, and removing the pin still restores the same rule over the same facts.
 *
 * ADVISORY: on any read error the seat degrades to uniform sampling (no counts) rather than
 * failing the rotation — a pick must not die because its history could not be read.
 */
export function modelSetHistoryCounts(userId: string, seat: "green" | "red"): Map<string, number> {
  return modelSetHistoryRead(userId, seat).counts;
}

/**
 * `modelSetHistoryCounts` plus whether the history could be read at all (ST-4692; owner, Dec 2,
 * 2026: "never silently ignore anything").  `unavailable` is true when the read failed and the
 * draw falls back to equal odds; the receipt says so (`historyUnavailable`).
 */
export function modelSetHistoryRead(userId: string, seat: "green" | "red"): { counts: Map<string, number>; unavailable: boolean } {
  const counts = new Map<string, number>();
  let unavailable = false;
  try {
    const contexts = SEAT_HISTORY_CONTEXTS[seat];
    const rows = getDb()
      .prepare(
        `SELECT model, COUNT(*) AS n FROM llm_usage
         WHERE user_id = ? AND context IN (${contexts.map(() => "?").join(", ")})
           AND (status IS NULL OR status = 'success')
         GROUP BY model`
      )
      .all(userId, ...contexts) as Array<{ model: string | null; n: number }>;
    for (const row of rows) {
      const own = ownModelId(row.model);
      const n = Number(row.n);
      if (!own || !Number.isFinite(n) || n <= 0) continue;
      counts.set(own, (counts.get(own) ?? 0) + n);
    }
  } catch (error) {
    unavailable = true;
    counts.clear();
    console.warn(`[model-rotation] history read failed for seat ${seat}; sampling uniformly:`, error);
  }
  return { counts, unavailable };
}

/** History counts keyed by the pool's member ids (display slugs or custom ids), read by each
 *  member's own id; 0 when unseen. */
function poolHistoryCounts(pool: readonly string[], history: ReadonlyMap<string, number>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const model of pool) counts.set(model, history.get(ownModelId(model)) ?? 0);
  return counts;
}

/** What one rotating seat could draw from this run, and how (ST-4692).  Written on usage rows
 *  (`selection_mode`) and stamped on proposals (`modelSelection`). */
export interface RotationSeatReceipt {
  /** `set-random` or `set-thin-history`: the seat drew its model. */
  selectionMode: ModelSelectionMode;
  /** The models the seat could draw from this run: the owner's eligible set, or the whole pool. */
  set: string[];
  /** True when `set` is the owner's own selection: failover tries its other members first, then
   *  the seat's optional named fallback list (owner ruling 7), and nothing else. */
  ownerSet: boolean;
  /** Owner set only: its other members in this run's weighted draw order, for
   *  `planRotationImplicitFallbacks`.  The chosen part of the chain only; the named tail
   *  (`namedFallbacksAfterSet`) follows it in the run's policy. */
  failoverOrder?: string[];
  /** Members whose weight was capped at 1 for repeated failures this draw (lead decision D5). */
  demotedForFailures?: string[];
  /** Red only: the owner explicitly put both seats on one model line, and Red drew that line
   *  (lead decision D1, the only case Red may review with the proposer's line). */
  ownerExplicitSameModel?: true;
  /** Owner ruling 7: no chosen model could start, so the seat starts at its named fallback (the
   *  run's model) and only the named entries listed after it follow. */
  startedAtNamedFallback?: true;
  /** What the draw skipped or could not do, with why (owner, Dec 2, 2026: "never silently ignore
   *  anything"); see `SeatModelSelection` for each field. */
  notes?: SeatRunNotes;
}

/** Why a rotating seat resolved to "" (see `resolveModelRotationForRun`). */
export type RotationEmptyReason = "empty_pool" | "availability_unavailable" | "model_set_unservable";

/** Why a seat on a model set has no model, and the sentence the owner reads (ST-4692 review). */
export interface RotationSeatUnavailable {
  reason: ModelSeatUnavailableReason;
  message: string;
  /** The chosen models that could not run and the named fallbacks that could not start either,
   *  with why (owner ruling 7: the chain starts at the named fallbacks before the seat is held). */
  notes?: SeatRunNotes;
}

/** One configured seat set against this user's eligible pool (lead decision D2). */
interface SeatSetPool {
  /** Members this user can serve now (key, route, live availability), cooling or not. */
  keyed: string[];
  /** Keyed members inside an OpenRouter 403/404 cooldown recorded for THIS user (verify-sets-3). */
  cooling: string[];
  /** Members (and ignored or repeated stored entries) that cannot be served, with the reason in
   *  plain words. */
  unservable: Array<{ model: string; reason: string }>;
}

/** Why a stored entry of a team's chosen models is never used when it is not a model id (text with
 *  a character outside `isModelIdText`).  Listed under "Chosen models left out" in Model Notes
 *  (ST-4692 final review, console-ui-3).  A model id that is only too long is
 *  `OVER_LENGTH_MODEL_ID_REASON` instead (ST-4692 final repair R-A). */
export const NOT_A_MODEL_ID_REASON = "not a model ID";

/** A stored chosen entry's model id as a receipt shows it: cut to 64 characters, the cut marked by
 *  "..." (61 characters plus "..."), the way the Strategy page cuts it. */
function shownChosenEntryId(id: string): string {
  return id.length > ROTATION_SELECTION_MAX_ID_LENGTH ? `${id.slice(0, ROTATION_SELECTION_MAX_ID_LENGTH - 3)}...` : id;
}

/**
 * The note for one stored entry of a team's chosen models that a run never uses
 * (`rotationSetSelection(...).ignored`), in the words the Strategy page uses for it (ST-4692 final
 * review, console-ui-3; these all used to read "no longer offered", and the raw old marker reached
 * the approval card):
 *   - the old "every offered model" marker, or a bare `custom:` marker: "(old entry)", "an old
 *     setting, not a model";
 *   - text that is not a model id: the text (marker removed), cut to 64 characters with "..." when
 *     longer, "not a model ID";
 *   - a model id longer than 64 characters (ST-4692 final repair R-A; the Strategy page and the save
 *     name it so too): the id cut the same way, "longer than 64 characters"
 *     (`OVER_LENGTH_MODEL_ID_REASON`);
 *   - a retired catalog row: "no longer offered".
 * None of these is a model that could not run, so each lists under "Chosen models left out"
 * (none is in `CHOSEN_MODEL_CANNOT_RUN_REASONS`), except "no longer offered".
 */
export function ignoredChosenEntryNote(entry: string): ModelSkipNote {
  const id = setMemberModelId(entry);
  if (!id || isModelRotationSentinel(id)) return { ...NOT_A_MODEL_NOTES.legacy };
  if (!isModelIdText(id)) return { model: shownChosenEntryId(id), reason: NOT_A_MODEL_ID_REASON };
  if (id.length > ROTATION_SELECTION_MAX_ID_LENGTH) return { model: shownChosenEntryId(id), reason: OVER_LENGTH_MODEL_ID_REASON };
  if (catalogEntryFor(id)?.retired) return { model: id, reason: SKIP_REASON_WORDS.no_longer_offered };
  // Not reachable today (`rotationSetSelection` ignores nothing else); never call it retired.
  return { model: id, reason: SKIP_REASON_WORDS.not_resolvable };
}

/**
 * The note for one stored entry of a team's chosen models that the run leaves out because another
 * entry is the same model (`sameModelRepeats`: `entry` left out, `sameAs` served in its place;
 * ST-4692 final repair R-B, owner ruling 1): the entry's model id (marker removed), cut to 64
 * characters, under "Chosen models left out" (never "could not run": the reason is not in
 * `CHOSEN_MODEL_CANNOT_RUN_REASONS`).  The model it repeats is served (or listed with why it could
 * not run).
 *
 * ST-4692 r3 (W4): the reason is `sameModelRepeatReason`, the words the Strategy page uses for the
 * same entry, so Model Notes read "Chosen models left out: gpt-6-1-sol (the same model as
 * gpt-6.1-sol, so a run uses it once)." and, for an exact repeat or a bare id beside its `custom:`
 * copy, "gpt-6-luna (listed more than once, so a run uses it once)".  Before, every repeat read
 * "listed more than once", false for an entry listed once beside another spelling.
 */
export function repeatedChosenEntryNote(repeat: SameModelRepeat): ModelSkipNote {
  return {
    model: shownChosenEntryId(setMemberModelId(repeat.entry) || repeat.entry.trim()),
    reason: sameModelRepeatReason(repeat.entry, repeat.sameAs)
  };
}

function seatSetPool(selection: SeatRotationSelection, eligible: EligibleRotationPool, userId: string, now: number): SeatSetPool {
  const coolingDropped = eligible.coolingDropped ?? [];
  const keyed = selection.models.filter((model) => eligible.pool.includes(model) || coolingDropped.includes(model));
  const cooling = keyed.filter((model) => isOpenRouterModelCoolingDownForUser(model, now, userId));
  const unservable = [
    ...selection.models
      .filter((model) => !keyed.includes(model))
      .map((model) => ({ model, reason: SKIP_REASON_WORDS[eligible.skipReasons?.[model] ?? "no_key"] })),
    // Two stored entries can read the same once named (the old marker twice, or with a bare
    // `custom:`, or one model listed three times): listed once, in the receipt and in the sentence
    // the owner reads.
    ...[...selection.ignored.map((entry) => ignoredChosenEntryNote(entry)), ...selection.repeats.map((repeat) => repeatedChosenEntryNote(repeat))].filter(
      (note, index, notes) => notes.findIndex((other) => other.model === note.model && other.reason === note.reason) === index
    )
  ];
  return { keyed, cooling, unservable };
}

/**
 * For callers that judge a seat BEFORE a run (the Run-once precheck): when the seat's stored list
 * is a non-empty set (lead decision D2) and none of its members can be served for this user, the
 * receipt the run would fail closed with; otherwise undefined (no set, or a member can serve).
 * Judged against the SAME `eligibleRotationPool` result the run uses, so the precheck and the run
 * never disagree about a set.
 */
export function modelSetUnservableBeforeRun(
  storedSet: unknown,
  seat: "green" | "red",
  eligible: EligibleRotationPool,
  userId: string,
  /** Owner ruling 7: the seat's stored named fallback list (`llmFallbackModels` /
   *  `redTeamFallbackModels`).  When no chosen model can start but a named fallback can, the run
   *  starts there, so this returns undefined; when none can, the receipt names them too. */
  named?: readonly unknown[] | null
): RotationSeatUnavailable | undefined {
  const selection = seatRotationSelection(storedSet);
  if (!selection.configured) return undefined;
  const setPool = seatSetPool(selection, eligible, userId, Date.now());
  if (setPool.keyed.length > 0) return undefined;
  const start = Array.isArray(named) && named.length > 0 ? planNamedFallbackStart({ named, storedSet, seat, userId }) : undefined;
  if (start?.model) return undefined;
  return setUnservableReceipt(seat, setPool, start?.skipped);
}

/** The members not inside a 403/404 cooldown, or all of them when every one is cooling (fail open
 *  inside the set, lead decision D2): a seat never leaves its own set because its members failed.
 *  `scope` "set" (an owner's set) reads only this user's own cooldowns (verify-sets-3); "pool" (a
 *  seat drawing from every offered model) also reads the catalog-wide 404 key, as before. */
function coolingFailOpen(models: readonly string[], userId: string, now: number, scope: "set" | "pool"): string[] {
  const cooling = scope === "set" ? isOpenRouterModelCoolingDownForUser : isOpenRouterModelCoolingDown;
  const warm = models.filter((model) => !cooling(model, now, userId));
  return warm.length > 0 ? warm : [...models];
}

/** The single model line `models` are all on, or undefined when they span two or more (or none). */
function soleModelLine(models: readonly string[]): string | undefined {
  const first = models[0];
  if (!first) return undefined;
  return models.every((model) => isSameModelLine(model, first)) ? first : undefined;
}

const SENTENCE_GAP = "  ";

function describeUnservable(entries: ReadonlyArray<{ model: string; reason: string }>): string {
  return entries.map((entry) => `${entry.model} (${entry.reason})`).join(", ");
}

/** The on-screen name of a team's chosen models (owner ruling 4: "Green Model(s)" / "Red Model(s)"). */
function teamModelsLabel(seat: "green" | "red"): string {
  return seat === "green" ? "Green Model(s)" : "Red Model(s)";
}

/** The sentence naming the named fallbacks that could not start either (owner ruling 7), or "" when
 *  the team lists none. */
function namedSkipsSentence(skipped: readonly ModelSkipNote[] | undefined, verb: "run" | "review"): string {
  if (!skipped || skipped.length === 0) return "";
  return `${SENTENCE_GAP}No named fallback can ${verb} either: ${describeUnservable(skipped)}.`;
}

/** The notes a held or failed seat carries: its chosen models that could not run and its named
 *  fallbacks that could not start, each with why. */
function unavailableNotes(unservable: readonly ModelSkipNote[], namedSkipped: readonly ModelSkipNote[] | undefined): SeatRunNotes | undefined {
  const notes = seatRunNotes({ unservableMembers: unservable, skippedFallbacks: namedSkipped });
  return Object.keys(notes).length > 0 ? notes : undefined;
}

/** Receipt for a seat whose stored set has no member that can be served (lead decision D2), and
 *  (owner ruling 7) whose named fallbacks could not start either: `namedSkipped` lists them. */
function setUnservableReceipt(seat: "green" | "red", setPool: SeatSetPool, namedSkipped?: readonly ModelSkipNote[]): RotationSeatUnavailable {
  const detail = setPool.unservable.length > 0 ? `: ${describeUnservable(setPool.unservable)}` : "";
  const notes = unavailableNotes(setPool.unservable, namedSkipped);
  return {
    reason: "no_servable_member",
    message:
      `No model in the ${teamModelsLabel(seat)} list can run${detail}.${namedSkipsSentence(namedSkipped, seat === "green" ? "run" : "review")}${SENTENCE_GAP}` +
      `Add an API key under Connections → API keys or change the ${teamModelsLabel(seat)} under Strategy → Models.`,
    ...(notes ? { notes } : {})
  };
}

/**
 * Receipt for a Red seat left with no reviewer once the proposer's model line is removed (lead
 * decision D1).  `only_proposer` when every model line the owner STORED in the set is the
 * proposer's; `others_unservable` when other lines are stored but none can be served now;
 * `no_servable_member` when nothing in the set can be served at all; `no_eligible_model` for a
 * seat drawing from every offered model.
 */
function redSeatUnavailableReceipt(input: {
  storedSeats: StoredSeatModelPolicy;
  redSet: SeatSetPool | undefined;
  proposer: string | undefined;
  /** Owner ruling 7: the named fallbacks that could not start either, each with why. */
  namedSkipped?: readonly ModelSkipNote[];
  /** ST-4692 repair (S11): the team's stored named list, for a team drawing from every offered
   *  model (no named start there; the hold says so). */
  namedList?: readonly unknown[] | null;
}): RotationSeatUnavailable {
  const proposer = input.proposer?.trim() || "";
  const proposerNote = proposer ? ` (${proposer})` : "";
  const hold = `The opening is held for your approval.`;
  const named = namedSkipsSentence(input.namedSkipped, "review");
  if (!input.redSet) {
    // ST-4692 repair (S11): a team drawing from every offered model does not start at its named
    // fallbacks (ruling 7 is applied to a team with chosen models; extending it is the lead's
    // call).  The hold names them and the receipt records them, never silently.
    const untried = namedFallbackModelEntries(input.namedList);
    // ST-4692 final repair (R-C): every listing is recorded as not tried, a second spelling of one
    // model too ("x" and "openai/x"), since none of them is tried.  The run no longer adds a
    // "listed more than once" note for a team whose chain is not deduped, so this keeps the second
    // spelling on the receipt (two identical listings merge into one note).
    const untriedListings = Array.isArray(input.namedList)
      ? input.namedList.filter((entry) => !notAModelNamedEntryNote(entry)).map((entry) => (entry as string).trim())
      : [];
    const notes =
      untried.length > 0
        ? seatRunNotes({ skippedFallbacks: untriedListings.map((model) => ({ model, reason: EVERY_OFFERED_NAMED_NOT_TRIED_REASON })) })
        : undefined;
    return {
      reason: "no_eligible_model",
      message:
        `No Red Team model other than the one that proposed this trade${proposerNote} can review it.` +
        `${untried.length > 0 ? `${SENTENCE_GAP}The fallback models are not tried when the Red Team draws from every offered model: ${untried.join(", ")}.` : ""}` +
        `${SENTENCE_GAP}${hold}`,
      ...(notes ? { notes } : {})
    };
  }
  if (input.redSet.keyed.length === 0) {
    const none = setUnservableReceipt("red", input.redSet, input.namedSkipped);
    return { ...none, message: `${none.message}${SENTENCE_GAP}${hold}` };
  }
  // Chosen models left out because they are on the proposer's model line (lead decision D1).
  const proposerLineMembers: ModelSkipNote[] = proposer
    ? input.redSet.keyed.filter((model) => isSameModelLine(model, proposer)).map((model) => ({ model, reason: NAMED_FALLBACK_SKIP_REASONS.proposerLine }))
    : [];
  const notes = unavailableNotes([...proposerLineMembers, ...input.redSet.unservable], input.namedSkipped);
  const storedLines = storedSeatModelLines(input.storedSeats, "red");
  const otherLines = proposer ? storedLines.filter((line) => !isSameModelLine(line, proposer)) : storedLines;
  if (otherLines.length === 0) {
    return {
      reason: "only_proposer",
      message:
        `The ${teamModelsLabel("red")} list holds no model other than the one that proposed this trade${proposerNote}.${named}${SENTENCE_GAP}` +
        `${hold}${SENTENCE_GAP}Add another model to the ${teamModelsLabel("red")} under Strategy → Models.`,
      ...(notes ? { notes } : {})
    };
  }
  const others = input.redSet.unservable.filter((entry) => !proposer || !isSameModelLine(entry.model, proposer));
  return {
    reason: "others_unservable",
    message:
      `No ${teamModelsLabel("red")} entry other than the one that proposed this trade${proposerNote} can run` +
      `${others.length > 0 ? `: ${describeUnservable(others)}` : ""}.${named}${SENTENCE_GAP}${hold}`,
    ...(notes ? { notes } : {})
  };
}

/**
 * Resolve the rotation sentinel(s) on a policy into CONCRETE models for one strategy run, and return
 * a `commit()` that PERSISTS the side effect (the `model_rotation_pick` audit). Each rotating seat
 * samples its model in the mode the owner chose for it (see `rotationRepresentationWeights` and
 * `modelSetHistoryCounts`). The picks are computed
 * EARLY so the caller's budget preview can reason about the concrete models this run would serve,
 * but the audit is only written when `commit()` is called — the caller invokes it once the run is
 * actually committed to serving the LLM (AFTER account validation + the usage-budget skip gate,
 * immediately before the Green proposeTrades call). A run that aborts before that writes nothing, so
 * an aborted run never logs a phantom pick with no `proposedByModel` to match (Finding 3). `commit`
 * is ALWAYS present (a no-op when neither seat
 * rotates, on an empty eligible pool, or on any storage error). Never throws: an empty credential
 * pool or storage error resolves the rotating seats to "" (the normal unconfigured/fail-closed
 * state under no-defaults) rather than letting the raw sentinel reach a provider. An OpenRouter
 * availability timeout/429 no longer empties a non-empty credential pool. `random` is injectable
 * for deterministic tests and defaults to Math.random.
 */
export async function resolveModelRotationForRun(input: {
  userId: string;
  accountId?: string;
  runId: string;
  // The pin rides on the policy beside the sentinel (review "rank 6" controlled model test). The
  // narrow structural type here is what lets the full TradingPolicy flow through without a cast:
  // the owner of types.ts adds the same optional field to TradingPolicy and no call site changes.
  policy: {
    llmModel?: string | null;
    redTeamLlmModel?: string | null;
    rotationPin?: ModelRotationPin | null;
    /** Owner-chosen model sets (catalog display slugs and custom ids); empty/absent = whole pool. */
    llmRotationModels?: string[] | null;
    redTeamRotationModels?: string[] | null;
    /** ST-4692 how each seat draws from its set; absent = thin-history. */
    llmRotationMode?: ModelSetRotationMode | null;
    redTeamRotationMode?: ModelSetRotationMode | null;
    /** The stored efforts: a custom id in a set has no curated recommendation and runs at these. */
    llmReasoningEffort?: LlmReasoningEffort | null;
    redTeamReasoningEffort?: LlmReasoningEffort | null;
    /** Owner ruling 7: each seat's optional named fallback list.  When a seat's chosen models
     *  cannot start, its chain starts at the first of these that can (`planNamedFallbackStart`). */
    llmFallbackModels?: readonly unknown[] | null;
    redTeamFallbackModels?: readonly unknown[] | null;
  };
  random?: () => number;
}): Promise<{
  llmModel?: string;
  redTeamLlmModel?: string;
  /** A rotating GREEN seat also auto-sets the served model's curated recommended reasoning effort
   *  (unknown model -> "medium"; src/lib/model-reasoning-recommendations.ts) onto the run-scoped
   *  policy — there is no manual effort control under rotation. Clamped per model at call time. */
  llmReasoningEffort?: LlmReasoningEffort;
  /** Same auto-set for a rotating RED seat (the reviewer's own per-team effort field). */
  redTeamReasoningEffort?: LlmReasoningEffort;
  /** Set when a rotating GREEN/RED seat resolved to "" so the run can show the honest message.
   *  `model_set_unservable`: Green's own stored set has no member that can be served (D2). */
  emptyReason?: RotationEmptyReason;
  /** ST-4692 review (D2): why Green's stored set left it with no model, and the sentence to show.
   *  Present only when Green rotates over a non-empty stored set and nothing in it can serve. */
  greenUnavailable?: RotationSeatUnavailable;
  /** ST-4692 review (D1, D2): why Red has no reviewer this run (the set holds only the proposer's
   *  line, its other members cannot be served, or nothing in it can).  The opening is held. */
  redUnavailable?: RotationSeatUnavailable;
  /** Eligible Green rotation pool for this user (credential-filtered).  Present only when the
   *  Green seat is rotating and the pool is non-empty — used to append implicit failover
   *  models when `llmFallbackModels` is unset (issue #2577). */
  greenRotationPool?: string[];
  /** Red's eligible pool — the pool MINUS the Green seat's model (its rotation pick, or its fixed
   *  model), exactly the set Red's pick was sampled from — present only when the RED seat is
   *  rotating and that pool is non-empty.  Used the same way to append implicit failover models to
   *  `redTeamFallbackModels` when unset, so a Red reviewer's permanent access error (403/404) does
   *  not hold every opening for human approval under Autopilot (2026-09-24 fix), and never offers
   *  Green's own model as Red's fallback (review round 2026-09-25). */
  redRotationPool?: string[];
  /** Eligible Red rotation candidates before excluding Green, for last-resort review only. */
  redEligibleForReview?: string[];
  /** ST-4692: what each rotating seat could draw from and how, for the usage rows, the proposal
   *  stamp and the in-set failover chain.  Present only for a seat that rotated and got a pick. */
  greenSeat?: RotationSeatReceipt;
  redSeat?: RotationSeatReceipt;
  /** The controlled-experiment pin in force for this run (review "rank 6", 2026-09-25): what was
   *  forced, which weights were overridden, and every receipt. Present ONLY when a pin is
   *  configured on the policy — an unpinned run is byte-identical to the pre-pin behavior, which
   *  is what keeps the experiment separable from ordinary rotation in any per-model report. */
  rotationPin?: RotationPinReport;
  commit: () => void;
}> {
  const rotateGreen = isModelRotationSentinel(input.policy.llmModel);
  const rotateRed = isModelRotationSentinel(input.policy.redTeamLlmModel);
  if (!rotateGreen && !rotateRed) return { commit: () => {} };
  try {
    // ST-4589: each rotating seat may carry the owner's own rotation set.  Ticked models outside
    // the default pool (excluded for cost) and custom ids (ST-4692) are checked for eligibility
    // too — the owner's explicit choice overrides the default exclusion — but never leak into the
    // default pool below.
    const greenSelection = rotateGreen ? seatRotationSelection(input.policy.llmRotationModels) : undefined;
    const redSelection = rotateRed ? seatRotationSelection(input.policy.redTeamRotationModels) : undefined;
    const extraCandidates = rotationSetExtraCandidates(
      rotateGreen ? input.policy.llmRotationModels : undefined,
      rotateRed ? input.policy.redTeamRotationModels : undefined
    );
    const greenMode = resolveModelSetRotationMode(input.policy.llmRotationMode);
    const redMode = resolveModelSetRotationMode(input.policy.redTeamRotationMode);
    const eligible = await eligibleRotationPool(input.userId, extraCandidates);
    const { pool: credentialPool, skipped, availability, availabilityError } = eligible;
    // The default pool (every offered model this user can serve), never widened by a set's extras.
    // Identical to the pre-ST-4589 pool when no selection adds extra candidates.
    const defaultCredentialPool =
      extraCandidates.length > 0 ? credentialPool.filter((model) => MODEL_ROTATION_POOL.includes(model)) : credentialPool;
    const pool = rotationPoolExcludingCooldown(defaultCredentialPool, input.userId);
    const now = Date.now();
    // Lead decision D1: the ONLY case in which Red may review with the proposer's model line is the
    // owner's explicit same-model pairing, read off the STORED policy (this input still carries the
    // sentinel; a run-scoped copy would make a drawn pairing look explicit).
    const storedSeats: StoredSeatModelPolicy = {
      llmModel: input.policy.llmModel ?? undefined,
      llmRotationModels: input.policy.llmRotationModels ?? undefined,
      redTeamLlmModel: input.policy.redTeamLlmModel ?? undefined,
      redTeamRotationModels: input.policy.redTeamRotationModels ?? undefined
    };
    const explicitPair = isOwnerExplicitSameModelPair(storedSeats);
    const pairLine = explicitPair ? storedSeatModelLines(storedSeats, "green")[0] : undefined;
    // Lead decision D2: a seat with a NON-EMPTY stored set draws only from that set, never from the
    // whole pool (its named fallback list comes only after the set's other members, owner ruling
    // 7, appended by the caller).  Inside the set the draw skips members
    // cooling down after a 403/404 unless every keyed member is cooling (fail open inside the set).
    // A set with nothing servable leaves the seat with no model: Green's run fails closed naming
    // the set; Red is unavailable and the opening is held for a human.  A sentinel with an EMPTY
    // stored list keeps its meaning: every offered model, old named-fallback rule.
    const greenSet = greenSelection?.configured ? seatSetPool(greenSelection, eligible, input.userId, now) : undefined;
    const redSet = redSelection?.configured ? seatSetPool(redSelection, eligible, input.userId, now) : undefined;
    const greenBase = greenSet ? coolingFailOpen(greenSet.keyed, input.userId, now, "set") : pool;
    // Red's keyed base BEFORE the proposer is removed.  The proposer is removed first and the
    // cooldown applied second (below), so cooling more members can never give Red a better outcome
    // than cooling fewer.
    const redKeyed = redSet ? redSet.keyed : defaultCredentialPool;
    const redCoolingScope = redSet ? "set" : "pool";
    const selectionReceipt = (selection: SeatRotationSelection | undefined, setPool: SeatSetPool | undefined, drawn: string[]) =>
      selection?.configured
        ? {
            selection: selection.models,
            ...(selection.ignored.length > 0 ? { selectionIgnored: selection.ignored } : {}),
            selectionPoolSize: drawn.length,
            // Kept for continuity with older rows: since lead decision D2 a stored set never falls
            // back to the whole pool, so this is always false.
            selectionFallback: false,
            ...(setPool && setPool.unservable.length > 0 ? { unservableMembers: setPool.unservable } : {}),
            ...(setPool && setPool.cooling.length > 0 ? { coolingMembers: setPool.cooling } : {})
          }
        : {};
    // Owner ruling 7 (Dec 2, 2026): "If no chosen model can run at all (no key, no route), the chain
    // starts at the named fallbacks."  A seat whose own set has nothing that can start begins at
    // the first named fallback that can, in the order the owner listed them; nothing outside the
    // chosen models and the named list is used.  Green's start stays off the one model line Red can
    // review with when it has another choice (lead decision D1): Red's fixed model, or the one line
    // Red's keyed members are on.
    // ST-4692 repair (F2): when Red draws from its own set but none of its chosen models has a key
    // or route, Red will itself start at its named fallbacks, so the line Green must stay off is
    // the one line those usable named entries are on (none when they span two or more lines).
    const redLineForGreenStart = explicitPair
      ? undefined
      : !rotateRed
        ? input.policy.redTeamLlmModel?.trim() || undefined
        : redSet && redKeyed.length === 0
          ? soleModelLine(
              usableNamedFallbackModels({
                named: input.policy.redTeamFallbackModels,
                storedSet: input.policy.redTeamRotationModels,
                seat: "red",
                userId: input.userId
              })
            )
          : soleModelLine(coolingFailOpen(redKeyed, input.userId, now, redCoolingScope));
    const greenNamedStart =
      rotateGreen && greenSet && greenBase.length === 0
        ? planNamedFallbackStart({
            named: input.policy.llmFallbackModels,
            storedSet: input.policy.llmRotationModels,
            seat: "green",
            userId: input.userId,
            avoidLine: redLineForGreenStart
          })
        : undefined;
    const greenStartsNamed = Boolean(greenNamedStart?.model);
    // Red's own start, judged here only for the early exit below, when Green draws nothing: Green's
    // model is then its fixed model or its named start.  The main path judges Red again against
    // the model Green actually starts with.
    const earlyGreenModel = !rotateGreen ? input.policy.llmModel?.trim() || undefined : greenNamedStart?.model;
    const earlyAllowProposerLine = Boolean(explicitPair && earlyGreenModel && pairLine && isSameModelLine(earlyGreenModel, pairLine));
    const redEarlyNamedStart =
      rotateRed && redSet && redKeyed.length === 0 && (!rotateGreen || greenBase.length === 0)
        ? planNamedFallbackStart({
            named: input.policy.redTeamFallbackModels,
            storedSet: input.policy.redTeamRotationModels,
            seat: "red",
            userId: input.userId,
            proposer: earlyGreenModel,
            allowProposerLine: earlyAllowProposerLine
          })
        : undefined;
    if (
      (!rotateGreen || (greenBase.length === 0 && !greenStartsNamed)) &&
      (!rotateRed || (redKeyed.length === 0 && !redEarlyNamedStart?.model))
    ) {
      // No provider credential resolves at all — no eligible model to rotate to. Under no-defaults
      // (owner 2026-07-07: DEFAULT_OPENAI_MODEL removed) there is nothing to substitute, so resolve
      // the rotating seat(s) to "" — the SAME unconfigured/fail-closed state any model-less policy
      // reaches — instead of serving the raw "__rotate__" sentinel. The run then fails closed the
      // NORMAL way (key/model precheck → actionable Settings message / route-to-human), never a
      // provider call with a bogus model id.  Each seat's receipt names its chosen models and (owner
      // ruling 7) its named fallbacks that could not start either, each with why.
      const greenUnavailable = rotateGreen && greenSet ? setUnservableReceipt("green", greenSet, greenNamedStart?.skipped) : undefined;
      const redUnavailable =
        rotateRed && redSet
          ? redSeatUnavailableReceipt({
              storedSeats,
              redSet,
              proposer: earlyGreenModel,
              namedSkipped: redEarlyNamedStart?.skipped,
              namedList: input.policy.redTeamFallbackModels
            })
          : undefined;
      const emptyReason: RotationEmptyReason = greenUnavailable
        ? "model_set_unservable"
        : availability === "unavailable"
          ? "availability_unavailable"
          : "empty_pool";
      audit(
        "model_rotation_pick",
        {
          runId: input.runId,
          outcome: emptyReason,
          fallback: "",
          skipped,
          availabilityError,
          ...(greenUnavailable ? { greenUnavailable, greenSelection: greenSelection?.models } : {}),
          ...(redUnavailable ? { redUnavailable, redSelection: redSelection?.models } : {})
        },
        input.userId,
        input.accountId
      );
      return {
        ...(rotateGreen ? { llmModel: "" } : {}),
        ...(rotateRed ? { redTeamLlmModel: "" } : {}),
        emptyReason,
        ...(greenUnavailable ? { greenUnavailable } : {}),
        ...(redUnavailable ? { redUnavailable } : {}),
        commit: () => {}
      };
    }
    const random = input.random ?? Math.random;
    // ── Controlled-experiment pin (review "rank 6", 2026-09-25) ─────────────────────────────────
    // Resolved AFTER the empty-pool guard and BEFORE any pick, per seat, against that seat's own
    // candidate pool.  Nothing here is remembered between runs: the pin is read from THIS call's
    // policy and disappears with it, which is the whole reason removing it restores the learned
    // rotation exactly.  A pin that is present but wholly invalid is NOT a reason to serve nothing
    // — it degrades to learned rotation and leaves a receipt (see model-rotation-pin.ts).
    const pinConfigured = input.policy.rotationPin !== null && input.policy.rotationPin !== undefined;
    // Lead decision D1 (findings sets-runtime-4a, ui-copy-intent-4, verify-sets-1): Green's draw
    // avoids a model line that would leave Red with no reviewer — Red's fixed model, or the one
    // line every servable member of Red's set is on — whenever Green has another member.  Without
    // this a Green set could draw the very model Red would review with, and the opening would then
    // be held (or, before D1, reviewed by its own proposer).  Not for the owner's explicit pairing.
    // Nor when a live controlled-experiment pin FORCES Green onto that very line while Red draws
    // from its own set (ST-4692 merge, the "keep feasible review pairs" case of main's PR #5525):
    // the forced model is the experiment, so it serves and Red is then held, instead of the
    // avoidance taking the forced model out of Green's pool and so rejecting the pin.  Only that
    // case: a pin that forces nothing for Green (a Red-only pin, a weights-only pin, an expired or
    // refused pin) or forces Green onto another line leaves the avoidance on, exactly as with no
    // pin (merge repair V3), and a fixed Red seat keeps the avoidance under any pin.  The probe is
    // the pure pin resolver against Green's first-pick pool before the avoidance.
    const greenFirst = greenFirstPickPool(greenBase);
    // ST-4692 final review (money-path-2): the same line Green's named start stays off
    // (`redLineForGreenStart`, F2), so Green's DRAW also stays off the one line Red's usable named
    // fallbacks are on when none of Red's chosen models has a key or route (Red then starts at its
    // named fallbacks, and would otherwise skip one on the proposer's line and hold the opening
    // while Green had another chosen model).
    const redCriticalLineCandidate = redLineForGreenStart;
    const greenPinProbe =
      rotateGreen && rotateRed && redSet && redCriticalLineCandidate && pinConfigured
        ? resolveRotationSeatPin({ pin: input.policy.rotationPin, seat: "green", pool: greenFirst, knownModels: MODEL_ROTATION_POOL })
        : undefined;
    const pinForcesGreenOntoRedLine =
      greenPinProbe?.forcedModel !== undefined &&
      redCriticalLineCandidate !== undefined &&
      isSameModelLine(greenPinProbe.forcedModel, redCriticalLineCandidate);
    const redCriticalLine = pinForcesGreenOntoRedLine ? undefined : redCriticalLineCandidate;
    const greenAvoiding = redCriticalLine ? greenFirst.filter((model) => !isSameModelLine(model, redCriticalLine)) : greenFirst;
    const greenAvoidedRedLine = Boolean(redCriticalLine) && greenAvoiding.length > 0 && greenAvoiding.length < greenFirst.length;
    const greenCandidates = greenAvoiding.length > 0 ? greenAvoiding : greenFirst;
    const greenPin = rotateGreen
      ? resolveRotationSeatPin({
          pin: input.policy.rotationPin,
          seat: "green",
          pool: greenCandidates,
          knownModels: MODEL_ROTATION_POOL
        })
      : undefined;
    // A pinned model is dropped from its seat's candidates so it is not also handed to the run as
    // an IMPLICIT FAILOVER (planRotationImplicitFallbacks reads the returned pool): weight 0 in a
    // controlled window means "this model does not serve this seat", not "not first".
    const greenPool = excludeZeroWeighted(greenCandidates, greenPin?.weightOverrides);
    // ST-4692: one grouped history read per rotating seat per run, shared by the pick and by the
    // failover order below.  Read in random mode too, so the audit says how thin the pick was.  A
    // failed read draws with equal odds, and the receipt says so (`historyUnavailable`).
    const greenHistory = rotateGreen ? modelSetHistoryRead(input.userId, "green") : undefined;
    const greenCounts = greenHistory ? poolHistoryCounts(greenPool, greenHistory.counts) : new Map<string, number>();
    // Lead decision D5: a member that keeps failing is not favoured (weight capped at 1).
    const greenDemoted = rotateGreen ? rotationMembersDemotedForFailures(greenPool, input.userId, "green") : new Set<string>();
    const greenPick = rotateGreen
      ? greenStartsNamed
        ? namedStartPick(greenNamedStart!.model!)
        : greenPin?.forcedModel !== undefined
        ? forcedRotationPick(greenPin.forcedModel)
        : weightedRotationPick({
            pool: greenPool,
            counts: greenCounts,
            random,
            mode: greenMode,
            demoted: greenDemoted,
            ...(greenPin?.weightOverrides ? { weightOverrides: greenPin.weightOverrides } : {})
          })
      : undefined;
    // Same-model guarantee: Red never samples the model line Green serves this run (its pick, or
    // its fixed model; compared by model line so any spelling matches), and this reduced pool is
    // what `redRotationPool` exposes, so Red's implicit failover chain is built from it too.
    // Lead decision D1 (sets-runtime-1, sets-runtime-2): there is NO fallback to Red's full base
    // any more.  When nothing but the proposer's line is left, Red has no reviewer this run: the
    // opening is held for a human with a reason.  The one exception is the owner's explicit pairing
    // of one model on both seats, which lets Red serve that line.
    const greenSeatModel = greenPick?.model ?? (rotateGreen ? undefined : input.policy.llmModel?.trim() || undefined);
    const allowProposerLine = Boolean(explicitPair && greenSeatModel && pairLine && isSameModelLine(greenSeatModel, pairLine));
    const redNonProposer =
      greenSeatModel && !allowProposerLine ? redKeyed.filter((model) => !isSameModelLine(model, greenSeatModel)) : redKeyed;
    // The cooldown is applied AFTER the proposer is removed (monotone; see `redKeyed` above).
    const redPoolCandidates = coolingFailOpen(redNonProposer, input.userId, now, redCoolingScope);
    // Owner ruling 7: a Red set left with no reviewer it may use (only the proposer's line, the
    // other members cannot run, nothing can run, or a live Green pin forced Red's only line) starts
    // at Red's named fallbacks before the opening is held.  A named entry on the proposer's model
    // line is skipped with a recorded reason (lead decision D1), unless the owner paired the seats.
    const redNamedStart =
      rotateRed && redSet && redPoolCandidates.length === 0
        ? planNamedFallbackStart({
            named: input.policy.redTeamFallbackModels,
            storedSet: input.policy.redTeamRotationModels,
            seat: "red",
            userId: input.userId,
            proposer: greenSeatModel,
            allowProposerLine
          })
        : undefined;
    const redStartsNamed = Boolean(redNamedStart?.model);
    const redUnavailable =
      rotateRed && redPoolCandidates.length === 0 && !redStartsNamed
        ? redSeatUnavailableReceipt({
            storedSeats,
            redSet,
            proposer: greenSeatModel,
            namedSkipped: redNamedStart?.skipped,
            namedList: input.policy.redTeamFallbackModels
          })
        : undefined;
    // Red's pin is validated against the RED seat's pool (already minus Green's model) and is told
    // which model Green serves, so a pin can never route around the same-model guarantee.
    const redPin = rotateRed
      ? resolveRotationSeatPin({
          pin: input.policy.rotationPin,
          seat: "red",
          pool: redPoolCandidates,
          knownModels: MODEL_ROTATION_POOL,
          excludeModel: allowProposerLine ? undefined : greenSeatModel
        })
      : undefined;
    const redPool = excludeZeroWeighted(redPoolCandidates, redPin?.weightOverrides);
    const redHistory = rotateRed ? modelSetHistoryRead(input.userId, "red") : undefined;
    const redCounts = redHistory ? poolHistoryCounts(redPool, redHistory.counts) : new Map<string, number>();
    const redDemoted = rotateRed ? rotationMembersDemotedForFailures(redPool, input.userId, "red") : new Set<string>();
    const redPick = rotateRed
      ? redStartsNamed
        ? namedStartPick(redNamedStart!.model!)
        : redPin?.forcedModel !== undefined
        ? forcedRotationPick(redPin.forcedModel)
        : weightedRotationPick({
            pool: redPool,
            counts: redCounts,
            random,
            mode: redMode,
            demoted: redDemoted,
            ...(redPin?.weightOverrides ? { weightOverrides: redPin.weightOverrides } : {})
          })
      : undefined;
    // A Green seat whose own set has nothing servable (the other seat kept the run alive this far),
    // and (owner ruling 7) whose named fallbacks could not start either.
    const greenUnavailable =
      rotateGreen && !greenPick && greenSet ? setUnservableReceipt("green", greenSet, greenNamedStart?.skipped) : undefined;
    // What each seat's draw skipped or could not do, with why (owner, Dec 2, 2026: "never silently
    // ignore anything").  Chosen models that could not run (the owner's own set only), members left
    // out so Red keeps a reviewer or so the proposer never reviews its own trade (D1), members
    // paused after an access error, a history read that failed, and named fallbacks passed over
    // before a named start.
    const coolingCheck = (scope: "set" | "pool") => (scope === "set" ? isOpenRouterModelCoolingDownForUser : isOpenRouterModelCoolingDown);
    const greenCoolingBase = greenSet ? greenSet.keyed : defaultCredentialPool;
    const greenCooling = rotateGreen && !greenStartsNamed ? greenCoolingBase.filter((model) => coolingCheck(greenSet ? "set" : "pool")(model, now, input.userId)) : [];
    const greenNotes = seatRunNotes({
      unservableMembers: [
        ...(greenSet ? greenSet.unservable : []),
        ...(greenAvoidedRedLine && redCriticalLine
          ? greenFirst
              .filter((model) => isSameModelLine(model, redCriticalLine))
              .map((model) => ({ model, reason: "same model line the Red Team reviews with" }))
          : [])
      ],
      coolingMembers: greenCooling,
      coolingFailOpen: greenCooling.length > 0 && greenCooling.length === greenCoolingBase.length,
      historyUnavailable: Boolean(greenHistory?.unavailable && greenMode === "thin-history" && !greenStartsNamed),
      skippedFallbacks: greenNamedStart?.skipped,
      truncated: greenPool.length > ROTATION_SELECTION_MAX_ENTRIES
    });
    const redProposerLineMembers =
      greenSeatModel && !allowProposerLine ? redKeyed.filter((model) => isSameModelLine(model, greenSeatModel)) : [];
    const redCooling = rotateRed && !redStartsNamed ? redNonProposer.filter((model) => coolingCheck(redCoolingScope)(model, now, input.userId)) : [];
    const redNotes = seatRunNotes({
      unservableMembers: redSet
        ? [...redProposerLineMembers.map((model) => ({ model, reason: NAMED_FALLBACK_SKIP_REASONS.proposerLine })), ...redSet.unservable]
        : [],
      coolingMembers: redCooling,
      coolingFailOpen: redCooling.length > 0 && redCooling.length === redNonProposer.length,
      historyUnavailable: Boolean(redHistory?.unavailable && redMode === "thin-history" && !redStartsNamed),
      skippedFallbacks: redNamedStart?.skipped,
      truncated: redPool.length > ROTATION_SELECTION_MAX_ENTRIES
    });
    const withNotes = (notes: SeatRunNotes): { notes?: SeatRunNotes } => (Object.keys(notes).length > 0 ? { notes } : {});
    // ST-4692 in-set failover: a seat that drew from the owner's own set fails over first to the
    // other members of that set, in a weighted draw without replacement in the same mode (then to
    // its named list, owner ruling 7, appended by the caller).  Drawn after BOTH picks so a seeded
    // rng yields the same picks with or without a set.
    const seatReceipt = (
      mode: ModelSetRotationMode,
      seatPool: string[],
      ownerSet: boolean,
      pick: WeightedRotationPick,
      counts: ReadonlyMap<string, number>,
      weightOverrides: ReadonlyMap<string, number> | undefined,
      demoted: ReadonlySet<string>
    ): RotationSeatReceipt => ({
      selectionMode: modelSelectionModeFor(true, mode),
      set: seatPool.slice(0, ROTATION_SELECTION_MAX_ENTRIES),
      ownerSet,
      ...(demoted.size > 0 ? { demotedForFailures: seatPool.filter((model) => demoted.has(model)) } : {}),
      ...(ownerSet
        ? {
            failoverOrder: weightedRotationOrder({
              pool: seatPool.filter((model) => model !== pick.model),
              counts,
              random,
              mode,
              demoted,
              ...(weightOverrides ? { weightOverrides } : {})
            })
          }
        : {})
    });
    const greenSeat: RotationSeatReceipt | undefined = greenPick
      ? {
          ...seatReceipt(greenMode, greenPool, Boolean(greenSet), greenPick, greenCounts, greenPin?.weightOverrides, greenDemoted),
          ...(greenStartsNamed ? { startedAtNamedFallback: true as const } : {}),
          ...withNotes(greenNotes)
        }
      : undefined;
    const redSeat: RotationSeatReceipt | undefined = redPick
      ? {
          ...seatReceipt(redMode, redPool, Boolean(redSet), redPick, redCounts, redPin?.weightOverrides, redDemoted),
          ...(allowProposerLine && greenSeatModel && isSameModelLine(redPick.model, greenSeatModel)
            ? { ownerExplicitSameModel: true as const }
            : {}),
          ...(redStartsNamed ? { startedAtNamedFallback: true as const } : {}),
          ...withNotes(redNotes)
        }
      : undefined;
    // A pin that is in force is announced on the log surface the operator already watches, with its
    // label and every receipt — the loud half of "a silent pin would distort every report".
    const pinReport = buildRotationPinReport({
      pinConfigured,
      greenPin,
      redPin,
      pool,
      accountId: input.accountId
    });
    if (pinReport) console.warn(`[model-rotation] rotation pin active: ${JSON.stringify(pinReport)}`);
    const out: {
      llmModel?: string;
      redTeamLlmModel?: string;
      llmReasoningEffort?: LlmReasoningEffort;
      redTeamReasoningEffort?: LlmReasoningEffort;
    } = {};
    // Per-seat side effects (the pick audit) are DEFERRED into `commit`: the models are known now
    // (so the budget preview can price them) but the audit trail must only grow once the run is
    // committed to serving the LLM. If the caller returns/throws/skips before calling commit(),
    // nothing is audited — an aborted run leaves no phantom pick (Finding 3).
    const commits: Array<() => void> = [];
    // The pin audit is deferred the same way, and written even when the pin was REFUSED: a
    // half-typed experiment is exactly the case an operator needs to see. Same commit-late rule —
    // a run that never served the LLM never touched the experiment, so it leaves no trace.
    if (pinReport) {
      const row = { runId: input.runId, ...pinReport };
      commits.push(() => audit("model_rotation_pin", row, input.userId, input.accountId));
    }
    for (const [seat, pick] of [
      ["green", greenPick],
      ["red", redPick]
    ] as const) {
      if (!pick) continue;
      // Rotation owns the rotated seat's reasoning effort too: each served CATALOG model runs at
      // its curated recommended level, overriding the stored per-team effort on the RUN-SCOPED
      // policy only. The persisted policy keeps the owner's stored effort for whenever rotation is
      // switched off; call time still re-clamps per model.  A custom id (ST-4692) has no curated
      // recommendation, so it runs at the policy's own effort and nothing is overridden.  A named
      // fallback the seat started at (owner ruling 7) was not drawn: it runs at the stored effort,
      // as every named fallback does.
      const seatStartsNamed = seat === "green" ? greenStartsNamed : redStartsNamed;
      const customPick = !displaySlugFor(pick.model) || seatStartsNamed;
      const seatNotes = seat === "green" ? greenNotes : redNotes;
      const storedEffort =
        seat === "green"
          ? input.policy.llmReasoningEffort ?? undefined
          : input.policy.redTeamReasoningEffort ?? input.policy.llmReasoningEffort ?? undefined;
      const reasoningEffort = customPick ? storedEffort : recommendedReasoningEffortForModel(pick.model, seat);
      const mode = seat === "green" ? greenMode : redMode;
      const historyCount = (seat === "green" ? greenCounts : redCounts).get(pick.model) ?? pick.representation;
      commits.push(() => {
        audit(
          "model_rotation_pick",
          {
            runId: input.runId,
            seat,
            model: pick.model,
            reasoningEffort,
            // ST-4692: how the seat drew, and how much history the picked model had when it did.
            // (main's PR #5525 wrote the raw stored method as `rotationMode`; `mode` above is the
            // method the draw actually used, so the merge keeps that one field.)
            mode,
            historyCount,
            weight: pick.weight,
            representation: pick.representation,
            poolSize: pool.length,
            // ST-4692 review: own set or every offered model, members demoted for failing (D5),
            // the owner's explicit same-model pairing (D1), and a Red line Green stayed off (D1).
            ownerSet: seat === "green" ? Boolean(greenSet) : Boolean(redSet),
            ...(seat === "green"
              ? greenSeat?.demotedForFailures
                ? { demotedForFailures: greenSeat.demotedForFailures }
                : {}
              : redSeat?.demotedForFailures
                ? { demotedForFailures: redSeat.demotedForFailures }
                : {}),
            ...(seat === "red" && redSeat?.ownerExplicitSameModel ? { ownerExplicitSameModel: true } : {}),
            ...(seat === "green" && greenAvoidedRedLine ? { avoidedRedLine: redCriticalLine } : {}),
            // Owner ruling 7 and "never silently ignore anything": the seat started at its named
            // fallback because no chosen model could start, and what the draw skipped, with why.
            ...(seatStartsNamed ? { startedAtNamedFallback: true, servedFrom: "named-fallback" } : {}),
            ...(seatNotes.skippedFallbacks ? { skippedFallbacks: seatNotes.skippedFallbacks } : {}),
            ...(seatNotes.coolingFailOpen ? { coolingFailOpen: true } : {}),
            ...(seatNotes.historyUnavailable ? { historyUnavailable: true } : {}),
            ...(seatNotes.setTruncated ? { setTruncated: true } : {}),
            // Selection receipts — absent when the seat has no owner selection.
            ...(seat === "green"
              ? selectionReceipt(greenSelection, greenSet, greenBase)
              : selectionReceipt(redSelection, redSet, coolingFailOpen(redKeyed, input.userId, now, redCoolingScope))),
            // Controlled-experiment receipts (review "rank 6").  `pinned: true` is what lets a
            // later per-model report separate experiment runs from learned rotation.
            ...(pick.pinned
              ? {
                  pinned: true,
                  forced: "forced" in pick ? true : false,
                  ...(pinReport?.label ? { pinLabel: pinReport.label } : {})
                }
              : {}),
            skipped,
            skippedNoCredential: skipped,
            availability,
            availabilityError
          },
          input.userId,
          input.accountId
        );
      });
      if (seat === "green") {
        out.llmModel = pick.model;
        if (!customPick && reasoningEffort) out.llmReasoningEffort = reasoningEffort;
      } else {
        out.redTeamLlmModel = pick.model;
        if (!customPick && reasoningEffort) out.redTeamReasoningEffort = reasoningEffort;
      }
    }
    // A rotating seat with no model this run fails closed to "" like the empty-pool path — never
    // the sentinel.  Its reason rides on the pick audit so the owner can see at run time WHY the
    // seat was empty (ST-4692 review, ui-copy-intent-2).  Red's row is committed with the run (the
    // run goes on with Green and holds the opening).  Green's row is written NOW, as the
    // early-return path above does: a Green seat with no model fails the run closed before the run
    // ever commits, so a deferred row was never written (green-seat-unavailable-audit-dropped).
    for (const [seat, unavailable, selection, setPool] of [
      ["green", rotateGreen && !greenPick ? greenUnavailable : undefined, greenSelection, greenSet],
      ["red", rotateRed && !redPick ? redUnavailable : undefined, redSelection, redSet]
    ] as const) {
      if (!unavailable) continue;
      const writeRow = () =>
        audit(
          "model_rotation_pick",
          {
            runId: input.runId,
            seat,
            model: "",
            outcome: "seat_unavailable",
            reason: unavailable.reason,
            message: unavailable.message,
            mode: seat === "green" ? greenMode : redMode,
            ownerSet: Boolean(setPool),
            ...(seat === "red" && greenSeatModel ? { proposerModel: greenSeatModel } : {}),
            ...selectionReceipt(selection, setPool, []),
            // Owner ruling 7: the named fallbacks that could not start either, with why.
            ...(unavailable.notes?.skippedFallbacks ? { skippedFallbacks: unavailable.notes.skippedFallbacks } : {}),
            skipped,
            availability,
            availabilityError
          },
          input.userId,
          input.accountId
        );
      if (seat === "red") {
        commits.push(writeRow);
        continue;
      }
      try {
        writeRow();
      } catch (error) {
        // A receipt must not decide the run: Green still fails closed with the same message.
        console.warn("[model-rotation] could not record the Green seat_unavailable pick audit:", error);
      }
    }
    const seatEmpty = (rotateGreen && !greenPick) || (rotateRed && !redPick);
    if (rotateGreen && !greenPick) out.llmModel = "";
    if (rotateRed && !redPick) out.redTeamLlmModel = "";
    const emptyReason: RotationEmptyReason | undefined = !seatEmpty
      ? undefined
      : rotateGreen && !greenPick && greenUnavailable
        ? "model_set_unservable"
        : "empty_pool";
    return {
      ...out,
      ...(emptyReason ? { emptyReason } : {}),
      ...(rotateGreen && !greenPick && greenUnavailable ? { greenUnavailable } : {}),
      ...(rotateRed && !redPick && redUnavailable ? { redUnavailable } : {}),
      ...(rotateGreen && greenPick && greenPool.length > 0 ? { greenRotationPool: greenPool } : {}),
      ...(rotateRed && redPick && redPool.length > 0 ? { redRotationPool: redPool } : {}),
      ...(rotateRed ? {
        redEligibleForReview: eligibleRedReviewPool(redKeyed, input.policy.rotationPin, greenSeatModel, now)
      } : {}),
      ...(greenSeat ? { greenSeat } : {}),
      ...(redSeat ? { redSeat } : {}),
      ...(pinReport ? { rotationPin: pinReport } : {}),
      commit: () => {
        for (const runCommit of commits) runCommit();
      }
    };
  } catch (error) {
    // Fail safe, not silent: a broken pointer store must not kill the run or leak the sentinel.
    // No-defaults (owner 2026-07-07): resolve the rotating seat(s) to "" — the normal
    // unconfigured/fail-closed state — rather than serving the raw "__rotate__" sentinel.
    console.error("[model-rotation] pick failed; failing the seat closed (no default model):", error);
    return {
      ...(rotateGreen ? { llmModel: "" } : {}),
      ...(rotateRed ? { redTeamLlmModel: "" } : {}),
      emptyReason: "empty_pool",
      commit: () => {}
    };
  }
}

/** One seat's owner model set (ST-4589, custom ids since ST-4692), read from the stored policy. */
interface SeatRotationSelection {
  /** True when the stored list names at least one member (`isConfiguredModelSet`): the owner asked
   *  for a restricted rotation, and since lead decision D2 the set is the seat's only pool. */
  configured: boolean;
  /** Catalog display slugs in catalog order, then members served as typed in stored order. */
  models: string[];
  /** Stored entries rotation never serves (unmarked retired catalog rows, malformed entries). */
  ignored: string[];
  /** Stored entries left out because another entry is the same model for the run, each with the
   *  entry served in its place (`sameModelRepeats`: trimmed, a `custom:` marker kept; ST-4692 final
   *  repair R-B, r3 W4).  The same entries as `rotationSetSelection(raw).repeats`.  Never an
   *  ignored entry. */
  repeats: SameModelRepeat[];
}

function seatRotationSelection(raw: unknown): SeatRotationSelection {
  const { catalog, custom, ignored } = rotationSetSelection(raw);
  return {
    configured: isConfiguredModelSet(raw),
    models: [...catalog, ...custom],
    ignored,
    repeats: Array.isArray(raw) ? sameModelRepeats(raw as string[]) : []
  };
}

/**
 * Resolve a rotating RED seat for a review that runs OUTSIDE a strategy run (ST-4692): the manual
 * Red retry and the approval-time final-size re-review both hand `debateProposal` the STORED
 * policy, whose Red model is still the "__rotate__" sentinel.  Before this the literal sentinel
 * was sent to the provider as a model id and the review always came back unavailable.
 *
 * - The reviewer that already reviewed this proposal is preferred when it is still eligible, so a
 *   re-review is the same reviewer looking at the final size.
 * - Otherwise one member is drawn from the Red set in the seat's own mode, honouring a rotation pin
 *   (forced model and weights, ST-4692 review sets-runtime-8) and capping members that keep
 *   failing at weight 1 (lead decision D5), exactly as a run does.
 * - The proposer's model line is never a candidate, with ONE exception (lead decision D1): the
 *   owner explicitly put both seats on that one model line (`isOwnerExplicitSameModelPair` on the
 *   stored policy).  Same rule as a run.  With nothing else eligible the caller fails closed and
 *   the opening is held for a human; `onUnavailable` says why.
 * - Lead decision D2: a non-empty stored Red set is the seat's only pool (no whole-pool fallback);
 *   inside it a member cooling down after a 403/404 is skipped unless every remaining member is
 *   cooling.  The proposer is removed BEFORE the cooldown is applied, as in a run.
 * - The failover chain follows the run's rules: the owner's set's other members first, then the
 *   named list (owner ruling 7); with no set, the owner's named list wins, else the whole-pool
 *   chain.
 *
 * Undefined means no eligible reviewer.  Never throws for an unavailable model; storage errors
 * propagate to the caller, which fails the review closed.
 */
function eligibleRedReviewPool(
  keyed: readonly string[], pin: unknown, proposer: string | undefined, now: number
): string[] {
  const weights = resolveRotationSeatPin({
    pin, seat: "red", pool: keyed, knownModels: MODEL_ROTATION_POOL, excludeModel: proposer, now
  }).weightOverrides;
  return excludeZeroWeighted([...keyed], weights);
}

export async function resolveRotatingRedSeatOutsideRun(input: {
  userId: string;
  /** The STORED policy (the caller holds it: the Red seat is still the sentinel). */
  policy: {
    llmModel?: string | null;
    llmRotationModels?: string[] | null;
    redTeamLlmModel?: string | null;
    redTeamRotationModels?: string[] | null;
    redTeamRotationMode?: ModelSetRotationMode | null;
    redTeamFallbackModels?: string[] | null;
    rotationPin?: ModelRotationPin | null;
  };
  /** The model that proposed the trade (`proposal.proposedByModel`). */
  proposerModel?: string | null;
  /** The reviewer already on the proposal (`proposal.reviewedByModel`), preferred when eligible. */
  preferredModel?: string | null;
  random?: () => number;
  /** Called once, before undefined is returned, with why Red has no reviewer and the sentence to
   *  show the owner (lead decision D1).  Optional so existing callers keep working. */
  onUnavailable?: (unavailable: RotationSeatUnavailable) => void;
  onEligibleForReview?: (pool: readonly string[]) => void;
}): Promise<
  | {
      model: string;
      /** The chain to use instead of the stored `redTeamFallbackModels`: for the owner's set, its
       *  other members then the named list's own tail (owner ruling 7); undefined = keep the
       *  owner's named list (whole-pool rotation with a named list). */
      fallbacks?: string[];
      /** Owner ruling 7: the entries of the chain (the model and `fallbacks`) that are named
       *  fallbacks rather than chosen models, so the call can say which kind served.  Undefined
       *  when the chain keeps the owner's stored named list (all of it named). */
      namedFallbacks?: string[];
      /** Curated effort for a catalog pick; undefined for a custom id (the policy's effort runs). */
      reasoningEffort?: LlmReasoningEffort;
      seat: RotationSeatReceipt;
    }
  | undefined
> {
  const selection = seatRotationSelection(input.policy.redTeamRotationModels);
  const extraCandidates = rotationSetExtraCandidates(input.policy.redTeamRotationModels);
  const eligible = await eligibleRotationPool(input.userId, extraCandidates);
  const now = Date.now();
  const defaultCredentialPool = eligible.pool.filter((model) => MODEL_ROTATION_POOL.includes(model));
  const redSet = selection.configured ? seatSetPool(selection, eligible, input.userId, now) : undefined;
  const ownerSet = Boolean(redSet);
  const keyed = redSet ? redSet.keyed : defaultCredentialPool;
  const storedSeats: StoredSeatModelPolicy = {
    llmModel: input.policy.llmModel ?? undefined,
    llmRotationModels: input.policy.llmRotationModels ?? undefined,
    redTeamLlmModel: input.policy.redTeamLlmModel ?? undefined,
    redTeamRotationModels: input.policy.redTeamRotationModels ?? undefined
  };
  const proposer = input.proposerModel?.trim() || undefined;
  input.onEligibleForReview?.(eligibleRedReviewPool(keyed, input.policy.rotationPin, proposer, now));
  const pairLine = isOwnerExplicitSameModelPair(storedSeats) ? storedSeatModelLines(storedSeats, "red")[0] : undefined;
  const allowProposerLine = Boolean(proposer && pairLine && isSameModelLine(proposer, pairLine));
  const nonProposer = proposer && !allowProposerLine ? keyed.filter((model) => !isSameModelLine(model, proposer)) : keyed;
  const unpinned = coolingFailOpen(nonProposer, input.userId, now, redSet ? "set" : "pool");
  // What the draw skipped, with why (owner, Dec 2, 2026: "never silently ignore anything"): the
  // owner's chosen models that cannot run or are on the proposer's line (D1), members paused after
  // an access error, and blank or old entries of the named list.
  const proposerLineMembers = proposer && !allowProposerLine ? keyed.filter((model) => isSameModelLine(model, proposer)) : [];
  const chosenNotSoServed: ModelSkipNote[] = redSet
    ? [...proposerLineMembers.map((model) => ({ model, reason: NAMED_FALLBACK_SKIP_REASONS.proposerLine })), ...redSet.unservable]
    : [];
  const coolingScope = redSet ? "set" : "pool";
  const cooling = nonProposer.filter((model) =>
    (coolingScope === "set" ? isOpenRouterModelCoolingDownForUser : isOpenRouterModelCoolingDown)(model, now, input.userId)
  );
  if (unpinned.length === 0) {
    // Owner ruling 7: no chosen model can review, so the chain starts at the named fallbacks, in
    // the order the owner listed them; one on the proposer's line is skipped with a reason (D1).
    const start = redSet
      ? planNamedFallbackStart({
          named: input.policy.redTeamFallbackModels,
          storedSet: input.policy.redTeamRotationModels,
          seat: "red",
          userId: input.userId,
          proposer,
          allowProposerLine
        })
      : undefined;
    if (!start?.model) {
      input.onUnavailable?.(
        redSeatUnavailableReceipt({ storedSeats, redSet, proposer, namedSkipped: start?.skipped, namedList: input.policy.redTeamFallbackModels })
      );
      return undefined;
    }
    const namedTail = namedFallbacksAfterSet({
      named: input.policy.redTeamFallbackModels,
      storedSet: input.policy.redTeamRotationModels,
      pick: start.model
    });
    const notes = seatRunNotes({ unservableMembers: chosenNotSoServed, skippedFallbacks: start.skipped });
    return {
      model: start.model,
      fallbacks: namedTail,
      namedFallbacks: [start.model, ...namedTail],
      seat: {
        selectionMode: modelSelectionModeFor(true, resolveModelSetRotationMode(input.policy.redTeamRotationMode)),
        set: [],
        ownerSet: true,
        failoverOrder: [],
        startedAtNamedFallback: true,
        ...(Object.keys(notes).length > 0 ? { notes } : {})
      }
    };
  }
  // The run's pin applies here too (sets-runtime-8): a model weighted to 0 does not serve the seat,
  // and a forced model wins the draw.  Never routes around the proposer rule (`excludeModel`).
  const pin = resolveRotationSeatPin({
    pin: input.policy.rotationPin,
    seat: "red",
    pool: unpinned,
    knownModels: MODEL_ROTATION_POOL,
    excludeModel: allowProposerLine ? undefined : proposer
  });
  const candidates = excludeZeroWeighted(unpinned, pin.weightOverrides);
  const mode = resolveModelSetRotationMode(input.policy.redTeamRotationMode);
  const random = input.random ?? Math.random;
  const history = modelSetHistoryRead(input.userId, "red");
  const counts = poolHistoryCounts(candidates, history.counts);
  const demoted = rotationMembersDemotedForFailures(candidates, input.userId, "red");
  // The earlier reviewer, matched by its own id first (lead decision D4: inside one set a custom
  // sibling is its own member), then by model line.
  const preferredRaw = input.preferredModel?.trim();
  const preferred = preferredRaw
    ? candidates.find((model) => ownModelId(model) === ownModelId(preferredRaw)) ??
      candidates.find((model) => isSameModelLine(model, preferredRaw))
    : undefined;
  const model =
    preferred ??
    pin.forcedModel ??
    weightedRotationPick({
      pool: candidates,
      counts,
      random,
      mode,
      demoted,
      ...(pin.weightOverrides ? { weightOverrides: pin.weightOverrides } : {})
    })?.model;
  if (!model) return undefined;
  const others = candidates.filter((candidate) => candidate !== model);
  const cap = Math.min(ROTATION_IMPLICIT_GREEN_FAILOVERS, ROTATION_IMPLICIT_FAILOVER_HARD_CAP);
  const namedList = Array.isArray(input.policy.redTeamFallbackModels)
    ? input.policy.redTeamFallbackModels.filter((entry) => typeof entry === "string" && entry.trim())
    : [];
  // Owner set: its other members in draw order, then (owner ruling 7) the named list's own tail.
  // ST-4692 repair (F1/S2): the per-run limit stays (the same one a run uses) and every member past
  // it is recorded on the receipt with why, never cut silently.
  const fullInSetOrder = ownerSet
    ? weightedRotationOrder({
        pool: others,
        counts,
        random,
        mode,
        demoted,
        ...(pin.weightOverrides ? { weightOverrides: pin.weightOverrides } : {})
      })
    : undefined;
  const inSetOrder = fullInSetOrder?.slice(0, cap);
  const pastLimit: ModelSkipNote[] = (fullInSetOrder ?? []).slice(cap).map((member) => ({ model: member, reason: IN_SET_FAILOVER_LIMIT_REASON }));
  const namedTail = inSetOrder ? namedFallbacksAfterSet({ named: namedList, storedSet: input.policy.redTeamRotationModels, pick: model }) : [];
  const fallbacks = inSetOrder
    ? [...inSetOrder, ...namedTail]
    : namedList.length > 0
      ? undefined
      : implicitGreenRotationFallbacks(others, model, [], now, input.userId);
  const demotedForFailures = candidates.filter((candidate) => demoted.has(candidate));
  const notes = seatRunNotes({
    unservableMembers: [...chosenNotSoServed, ...pastLimit],
    coolingMembers: cooling,
    coolingFailOpen: cooling.length > 0 && cooling.length === nonProposer.length,
    historyUnavailable: history.unavailable && mode === "thin-history",
    // Blank, old or repeated entries of the named list are dropped from the chain above: say so.
    skippedFallbacks: [
      ...namedFallbackEntryNotes(input.policy.redTeamFallbackModels),
      ...(inSetOrder ? namedFallbackRepeatNotes(input.policy.redTeamFallbackModels) : [])
    ],
    truncated: candidates.length > ROTATION_SELECTION_MAX_ENTRIES
  });
  return {
    model,
    ...(fallbacks ? { fallbacks } : {}),
    ...(inSetOrder ? { namedFallbacks: namedTail } : {}),
    ...(displaySlugFor(model) ? { reasoningEffort: recommendedReasoningEffortForModel(model, "red") } : {}),
    seat: {
      selectionMode: modelSelectionModeFor(true, mode),
      set: candidates.slice(0, ROTATION_SELECTION_MAX_ENTRIES),
      ownerSet,
      ...(inSetOrder ? { failoverOrder: inSetOrder } : {}),
      ...(demotedForFailures.length > 0 ? { demotedForFailures } : {}),
      ...(allowProposerLine && proposer && isSameModelLine(model, proposer) ? { ownerExplicitSameModel: true as const } : {}),
      ...(Object.keys(notes).length > 0 ? { notes } : {})
    }
  };
}

/**
 * A member of a seat's stored set that THIS user can actually call right now, for consumers that
 * run outside a strategy run and are about to make the call (framework review, strategy tuning).
 * ST-4692 review (verify-sets-2): the pure `representativeSeatModel` returns the first catalog
 * member with no key or route check, so a set led by a Code CLI-only model on a non-Code CLI route
 * threw out of `resolveLlmEndpoint` (a 500 on the framework review) and a set led by an unkeyed
 * member skipped although a later member could serve.  This walks the set in stored order (served
 * ids per lead decision D3, custom ids included) and returns the first member whose endpoint
 * resolves with a key and a model on the user's route.  Undefined when the seat is not a set or
 * nothing in it can be served, so the callers keep their honest skip.  Never throws for an
 * unavailable model; any other error propagates.
 */
export function servableSeatSetMember(
  policy: { llmRotationModels?: unknown; redTeamRotationModels?: unknown } | null | undefined,
  seat: "green" | "red",
  userId: string
): string | undefined {
  const raw = seat === "green" ? policy?.llmRotationModels : policy?.redTeamRotationModels;
  for (const model of servableSetMemberIds(raw)) {
    if (isCodeCliOnlyModel(model) && !codeCliOnlyModelServable(model, userId)) continue;
    try {
      const endpoint =
        seat === "green"
          ? resolveLlmEndpoint({ llmModel: model }, userId)
          : resolveLlmEndpoint({ redTeamLlmModel: model }, userId, "https://api.openai.com/v1/chat/completions", "red");
      if (endpoint.key && endpoint.model) return model;
    } catch (error) {
      if (!isUnavailableModelResolutionError(error)) throw error;
    }
  }
  return undefined;
}

/** Drop the models a pin weighted to 0 from a seat's candidates (and from the pool handed to the
 *  implicit-failover planner).  A no-op without a weight map, so an unpinned run is unchanged. */
function excludeZeroWeighted(
  pool: readonly string[],
  overrides: ReadonlyMap<string, number> | undefined
): string[] {
  if (!overrides || overrides.size === 0) return [...pool];
  const kept = pool.filter((model) => overrides.get(model) !== 0);
  // A pin can never empty the pool: if it somehow got here, the untouched pool serves instead.
  return kept.length > 0 ? kept : [...pool];
}

/**
 * A pin FORCED this model onto the seat, so there is no sampled distribution to report: `weight: 0`
 * means "not a weighted pick" (the audit's `forced: true` is the field a reader keys on) and
 * `representation` is deliberately left 0 rather than guessed, because the pick did not come from
 * the seat's weighted draw.  Marked `pinned` so a report can set the experiment window apart.
 */
function forcedRotationPick(model: string): WeightedRotationPick & { forced: true } {
  return { model, weight: 0, representation: 0, pinned: true, forced: true };
}

/**
 * Owner ruling 7: the seat starts at a named fallback because none of its chosen models could
 * start, so there is no draw to report: `weight: 0` and `representation: 0` (the audit's
 * `startedAtNamedFallback: true` is the field a reader keys on).
 */
function namedStartPick(model: string): WeightedRotationPick {
  return { model, weight: 0, representation: 0 };
}

/**
 * Merge the two per-seat pin resolutions into the run-level report the caller returns and the
 * `model_rotation_pin` audit carries.  Returns undefined when NO pin is configured at all — that
 * absence is itself a contract (an unpinned run resolves exactly as it did before this feature).
 * `connectedAccountId` rides in the PAYLOAD as well as the column because the payload is what every
 * per-model report parses, and a scoped experiment has to be separable without a second query.
 */
function buildRotationPinReport(input: {
  pinConfigured: boolean;
  greenPin?: RotationSeatPinResolution;
  redPin?: RotationSeatPinResolution;
  pool: readonly string[];
  accountId?: string;
}): RotationPinReport | undefined {
  if (!input.pinConfigured) return undefined;
  const seats = [input.greenPin, input.redPin].filter((pin): pin is RotationSeatPinResolution => !!pin);
  const first = <T,>(read: (pin: RotationSeatPinResolution) => T | undefined): T | undefined =>
    seats.map(read).find((value) => value !== undefined);
  const rejected = seats.flatMap((pin) => pin.rejected);
  const weights: Record<string, number> = {};
  for (const pin of seats) {
    for (const [model, weight] of pin.weightOverrides ?? []) weights[model] = weight;
  }
  const label = first((pin) => pin.label);
  const ignored = first((pin) => pin.ignored);
  const expiresAt = first((pin) => pin.expiresAt);
  return {
    applied: seats.some((pin) => pin.applied),
    rejected,
    ...(label ? { label } : {}),
    ...(input.greenPin?.forcedModel ? { green: input.greenPin.forcedModel } : {}),
    ...(input.redPin?.forcedModel ? { red: input.redPin.forcedModel } : {}),
    ...(Object.keys(weights).length > 0 ? { weights } : {}),
    ...(ignored ? { ignored } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    // The pool the pin was validated against, so a receipt like "not in this seat's eligible pool"
    // can be read months later without re-deriving which catalog was live that day.
    poolSize: input.pool.length,
    connectedAccountId: input.accountId ?? null
  };
}
