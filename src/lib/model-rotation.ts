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
// REPRESENTATION-WEIGHTED PICK (owner request 2026-08-06 — replaces the per-seat round-robin
// counters): each rotating seat SAMPLES its model from the eligible pool, weighted by how
// underrepresented each candidate is in this (user, account, seat)'s own recent rotation history —
// the committed `model_rotation_pick` audits over the trailing 30 days. Candidates whose
// representation count is BELOW the median of the candidate set carry weight 2 (zero-usage models
// always do — they are maximally underrepresented); at-or-above-median candidates carry weight 1.
// An underrepresented model is therefore twice as likely to be picked as an overrepresented one,
// which can still be picked. When BOTH seats rotate, a run never serves the SAME model to both:
// red samples from the pool minus green's pick (pool >= 2 only — a 1-model pool degenerates to
// same-model by necessity). The RNG is injectable (`random` on the input) so tests stay
// deterministic. The pick audit is
// COMMITTED LATE: `resolveModelRotationForRun` computes the picks early (so the budget preview can
// price the concrete models) but returns a `commit()` the caller only invokes once the run is
// actually committed to serving the LLM — after account validation and the usage-budget skip gate.
// The committed audit IS the representation ledger, so a run that aborts earlier writes nothing
// and never skews the weights with a pick that generated no proposal (no `proposedByModel` to
// match). Per-account run locks serialize same-account runs, so the read-early / commit-late
// window has no TOCTOU. Legacy `model_rotation:<userId>:<accountId>:<seat>` internal-settings
// pointer rows are no longer read or written (account-deletion cleanup still recognizes the
// prefix for old rows).
import { audit, getDb, resolveLlmCredential } from "./db";
import { CATALOG_ROTATION_POOL, isCodeCliOnlyModel } from "./llm-model-catalog";
import { codeCliOnlyModelServable, modelCredentialService, modelServableOnUserRoute,normalizeOpenRouterModelId, stripOpenRouterTilde } from "./llm-provider";
import { isModelRotationSentinel, LLM_MODEL_ROTATION_SENTINEL } from "./llm-request";
import { isSameModelLine } from "./model-identity";
import {
  resolveRotationSeatPin,
  type ModelRotationPin,
  type RotationPinReport,
  type RotationSeatPinResolution
} from "./model-rotation-pin";
import { recommendedReasoningEffortForModel } from "./model-reasoning-recommendations";
import { catalogRotationSelection, canonicalRotationModelId } from "./model-rotation-selection";
import { runRoleForUsageContext } from "./model-stats";
import { getOpenRouterUserModelAvailability, isOpenRouterModelAvailable } from "./openrouter-model-availability";
import type { LlmReasoningEffort, ModelRotationMode } from "./types";

export { isModelRotationSentinel, LLM_MODEL_ROTATION_SENTINEL };
// Re-exported so the owner of `types.ts` can type `TradingPolicy.rotationPin` by importing from
// here (the module that USES the field) instead of reaching into the pin module directly.
export { resolveRotationSeatPin, type ModelRotationPin, type RotationPinReport, type RotationSeatPinResolution };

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
 *
 * Returns whether a cooldown was recorded.
 */
export function recordOpenRouterModelNotFound(
  model: string,
  scope: { status?: number; userId?: string; detail?: string } = {}
): boolean {
  const until = Date.now() + OPENROUTER_MODEL_NOT_FOUND_COOLDOWN_MS;
  if (scope.status === 403) {
    if (isOpenRouterModerationRefusal(scope.detail)) return false;
    if (!scope.userId) return false;
    openRouterModelNotFoundCooldowns.set(openRouterUserModelCooldownKey(model, scope.userId), { until });
    return true;
  }
  openRouterModelNotFoundCooldowns.set(openRouterModelCooldownKey(model), { until });
  return true;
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

/** Owner request (2026-08-06, verbatim intent): a model UNDERREPRESENTED in the rotation's own
 *  statistics is twice as likely to be picked as an overrepresented one — which can still be
 *  picked (weight 1, never 0). */
export const ROTATION_UNDERREPRESENTED_WEIGHT = 2;
export const ROTATION_REPRESENTED_WEIGHT = 1;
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
 * - Owner-configured fallbacks win unchanged: a seat with explicit fallbacks gets no implicit
 *   chain, exactly as before.
 */
export function usesExplicitRotationPool(
  mode: ModelRotationMode | null | undefined,
  models: readonly string[] | null | undefined
): boolean {
  return (mode === "random" || mode === "thin-history") && Array.isArray(models) && models.length > 0;
}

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
  /** ST-4589: when a seat rotates over the owner's selection, its rotation pool above is that
   *  selection and this is the whole default pool.  The chain tries the selected models first,
   *  then the ordinary implicit chain from this pool, so a run still completes if every selected
   *  model is down.  Absent = no selection (chain unchanged). */
  greenRotationBackupPool?: readonly string[];
  redRotationBackupPool?: readonly string[];
  now?: number;
}): { green: string[]; red: string[] } {
  const now = input.now ?? Date.now();
  const without = (pool: readonly string[], others: Array<string | null | undefined>): string[] =>
    pool.filter((model) => !others.some((other) => isSameModelLine(model, other)));
  const chain = (
    pool: readonly string[],
    backup: readonly string[] | undefined,
    pick: string,
    others: Array<string | null | undefined>
  ): string[] => {
    const selected = implicitGreenRotationFallbacks(without(pool, others), pick, [], now, input.userId);
    if (!backup) return selected;
    const rest = implicitGreenRotationFallbacks(without(backup, others), pick, selected, now, input.userId);
    return [...selected, ...rest].slice(0, Math.min(ROTATION_IMPLICIT_GREEN_FAILOVERS, ROTATION_IMPLICIT_FAILOVER_HARD_CAP));
  };
  const green =
    input.greenRotationPool && input.greenPick && (input.explicitGreenFallbacks ?? []).length === 0
      ? chain(input.greenRotationPool, input.greenRotationBackupPool, input.greenPick, [input.redPrimary, input.redPick])
      : [];
  const red =
    input.redRotationPool && input.redPick && (input.explicitRedFallbacks ?? []).length === 0
      ? chain(input.redRotationPool, input.redRotationBackupPool, input.redPick, [input.greenPrimary, input.greenPick])
      : [];
  return { green, red };
}
/** Trailing window for representation counts — safely inside the 90-day audit_events retention
 *  (`model_rotation_pick` is not an observability-pruned kind; src/lib/audit-prune.ts). */
export const ROTATION_REPRESENTATION_WINDOW_DAYS = 30;

/**
 * Pure weighting rule (unit-testable without a DB): weight 2 for candidates whose representation
 * count is BELOW the median of the candidate set, weight 1 at-or-above. Zero-usage models are
 * maximally underrepresented and ALWAYS get weight 2 — even when at/above a zero median (e.g.
 * counts [0, 0, 5]: median 0, but the two unserved models must still be favored). Empty stats
 * (all zero) degrade to uniform weight 2 across the board — i.e. uniform sampling.
 */
export function rotationRepresentationWeights(
  pool: readonly string[],
  counts: ReadonlyMap<string, number>
): number[] {
  const observed = pool.map((model) => {
    const count = counts.get(model);
    return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  });
  if (observed.length === 0) return [];
  const sorted = [...observed].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return observed.map((count) =>
    count === 0 || count < median ? ROTATION_UNDERREPRESENTED_WEIGHT : ROTATION_REPRESENTED_WEIGHT
  );
}

/** One seat's weighted pick: the model served this run plus the weighting receipts for the audit. */
export interface WeightedRotationPick {
  model: string;
  /** Weight the sampled model carried (2 = underrepresented, 1 = at/above the median). */
  weight: number;
  /** The model's representation count in the window (committed picks for this user/account/seat). */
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
  mode?: ModelRotationMode;
}): WeightedRotationPick | undefined {
  const { pool, counts } = input;
  if (pool.length === 0) return undefined;
  const learned = input.mode === "random" ? pool.map(() => 1) : rotationRepresentationWeights(pool, counts);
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
 * The rotation pool restricted to models whose provider credential actually RESOLVES for this
 * user (their own key or the operator failover) — rotation must never inject a guaranteed-failure
 * run by picking a model nobody holds a key for.
 */
export interface EligibleRotationPool {
  pool: string[];
  skipped: string[];
  availability: "checked" | "not_checked" | "unavailable";
  availabilityError?: string;
}

export async function eligibleRotationPool(
  userId: string,
  /** ST-4589: catalog models the owner ticked that are NOT in the default pool (e.g. a model
   *  excluded for cost).  They go through the same credential + availability checks; callers keep
   *  them out of the default pool themselves.  Empty = the pre-ST-4589 candidate list exactly. */
  extraCandidates: readonly string[] = []
): Promise<EligibleRotationPool> {
  const candidates = [...MODEL_ROTATION_POOL, ...extraCandidates.filter((model) => !MODEL_ROTATION_POOL.includes(model))];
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
  return {
    ...rest,
    pool: [...rest.pool, ...cliOnlyReady],
    skipped: [...rest.skipped, ...routeBlocked, ...cliOnlyBlocked]
  };
}

async function eligibleApiRotationPool(userId: string, candidates: readonly string[]): Promise<EligibleRotationPool> {
  const skipped: string[] = [];
  const isTest = process.env.NODE_ENV === "test";
  const credentialPool: string[] = [];
  for (const model of candidates) {
    // Match execution: prefer this user's OpenRouter key, then the native family credential.
    if (resolveLlmCredential(modelCredentialService(model, userId), userId).key) credentialPool.push(model);
    else skipped.push(model);
  }
  if (credentialPool.length === 0 || isTest) return { pool: credentialPool, skipped, availability: "not_checked" };

  const credential = resolveLlmCredential("openrouter", userId);
  if (!credential.key) {
    // Native-key pool already filtered.  Do not empty it just because OpenRouter is unused.
    return { pool: credentialPool, skipped, availability: "not_checked" };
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
    return {
      pool: safe,
      skipped: [...skipped, ...cooling],
      availability: "unavailable",
      availabilityError: availability.reason
    };
  }
  if (availability.status === "available") {
    const allowlist = applyRotationUserModelAllowlist(credentialPool, availability.modelIds, userId);
    return {
      pool: allowlist.pool,
      skipped: [...skipped, ...allowlist.skipped],
      availability: "checked",
      ...(allowlist.emptiedByAllowlist ? { availabilityError: "allowlist_emptied_pool" } : {})
    };
  }
  return { pool: credentialPool, skipped, availability: "not_checked" };
}

/**
 * Representation counts for one rotating seat: committed `model_rotation_pick` audits for the same
 * (user, account, seat) over the trailing window, keyed by model and seeded with 0 for every pool
 * candidate. Picks of models outside the current candidate pool are ignored — a model that left
 * the pool must not shift the median for the models still in it. Stats are ADVISORY: on any read
 * error the seat degrades to uniform sampling (all-zero counts) rather than failing the rotation —
 * a pick must not die because its history could not be read.
 *
 * Picks made UNDER A PIN are excluded (review "rank 6", 2026-09-25).  This is what makes an
 * experiment reversible-obviously rather than merely reversible: a controlled window deliberately
 * serves models the learned rule would not have chosen, and counting those picks would leave a
 * permanent scar in the weights that outlives the experiment.  With them excluded, removing the pin
 * restores the learned behavior computed from the clean history alone — the property the review
 * asked for when it called the down-weight "reversible".  Legacy rows carry no `pinned` field and
 * are therefore counted, so an account with pre-pin history is unaffected.
 */
function rotationSeatRepresentation(
  userId: string,
  accountId: string | undefined,
  seat: "green" | "red",
  pool: readonly string[]
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const model of pool) counts.set(model, 0);
  try {
    const since = new Date(Date.now() - ROTATION_REPRESENTATION_WINDOW_DAYS * 24 * 3600_000).toISOString();
    const rows = getDb()
      .prepare(
        `SELECT payload FROM audit_events
         WHERE kind = 'model_rotation_pick' AND user_id = ? AND connected_account_id IS ? AND created_at >= ?`
      )
      .all(userId, accountId ?? null, since) as Array<{ payload: string }>;
    for (const row of rows) {
      try {
        const pick = JSON.parse(row.payload) as { seat?: unknown; model?: unknown; pinned?: unknown };
        if (pick.pinned === true) continue;
        if (pick.seat !== seat || typeof pick.model !== "string" || !counts.has(pick.model)) continue;
        counts.set(pick.model, (counts.get(pick.model) ?? 0) + 1);
      } catch {
        // An unparseable audit payload never breaks a pick.
      }
    }
  } catch (error) {
    console.warn(`[model-rotation] representation read failed for seat ${seat}; sampling uniformly:`, error);
  }
  return counts;
}

/** Actual recent successful decision calls, including fixed-model runs, scoped to this account and role. */
export function rotationServedCounts(
  userId: string,
  accountId: string | undefined,
  seat: "green" | "red",
  pool: readonly string[]
): Map<string, number> {
  const counts = new Map(pool.map((model) => [model, 0]));
  try {
    const since = new Date(Date.now() - ROTATION_REPRESENTATION_WINDOW_DAYS * 86_400_000).toISOString();
    const rows = getDb().prepare(
      `SELECT model, context, COUNT(*) AS calls FROM llm_usage
       WHERE user_id = ? AND connected_account_id IS ? AND created_at >= ?
         AND (status IS NULL OR status = 'success') AND model IS NOT NULL
       GROUP BY model, context`
    ).all(userId, accountId ?? null, since) as Array<{ model: string; context: string | null; calls: number }>;
    const byId = new Map<string, number>();
    for (const row of rows) {
      if (runRoleForUsageContext(row.context) !== seat) continue;
      const id = canonicalRotationModelId(row.model);
      byId.set(id, (byId.get(id) ?? 0) + row.calls);
    }
    for (const model of pool) counts.set(model, byId.get(canonicalRotationModelId(model)) ?? 0);
  } catch {
    // Missing usage history is not a reason to disable the configured pool.
  }
  return counts;
}

/**
 * Resolve the rotation sentinel(s) on a policy into CONCRETE models for one strategy run, and return
 * a `commit()` that PERSISTS the side effect (the `model_rotation_pick` audit — which doubles as the
 * representation ledger the NEXT run's weights are computed from). Each rotating seat samples its
 * model representation-weighted (see `rotationRepresentationWeights`): models underrepresented in
 * this (user, account, seat)'s committed rotation history over the trailing window are twice as
 * likely to be picked as at/above-median ones, which can still be picked. The picks are computed
 * EARLY so the caller's budget preview can reason about the concrete models this run would serve,
 * but the audit is only written when `commit()` is called — the caller invokes it once the run is
 * actually committed to serving the LLM (AFTER account validation + the usage-budget skip gate,
 * immediately before the Green proposeTrades call). A run that aborts before that writes nothing, so
 * an aborted run never skews the representation weights nor logs a phantom pick with no
 * `proposedByModel` to match (Finding 3). `commit` is ALWAYS present (a no-op when neither seat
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
    /** ST-4589 owner-chosen rotation sets (catalog display slugs); empty/absent = whole pool. */
    llmRotationModels?: string[] | null;
    redTeamRotationModels?: string[] | null;
    llmRotationMode?: ModelRotationMode | null;
    redTeamRotationMode?: ModelRotationMode | null;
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
  /** Set when a rotating GREEN/RED seat resolved to "" so the run can show the honest message. */
  emptyReason?: "empty_pool" | "availability_unavailable";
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
  /** ST-4589: present only when a seat rotated over the owner's selection — the whole default
   *  pool, for `planRotationImplicitFallbacks` to append after the selected models. */
  greenRotationBackupPool?: string[];
  redRotationBackupPool?: string[];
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
    // the default pool (excluded for cost) are checked for eligibility too — the owner's explicit
    // tick overrides the default exclusion — but never leak into the default pool below.
    const greenSelection = rotateGreen ? seatRotationSelection(input.policy.llmRotationModels) : undefined;
    const redSelection = rotateRed ? seatRotationSelection(input.policy.redTeamRotationModels) : undefined;
    const extraCandidates = [...(greenSelection?.models ?? []), ...(redSelection?.models ?? [])].filter(
      (model) => !MODEL_ROTATION_POOL.includes(model)
    );
    const { pool: credentialPool, skipped, availability, availabilityError } = await eligibleRotationPool(
      input.userId,
      extraCandidates
    );
    // Identical to the pre-ST-4589 pool when no selection adds extra candidates.
    const pool = rotationPoolExcludingCooldown(
      extraCandidates.length > 0 ? credentialPool.filter((model) => MODEL_ROTATION_POOL.includes(model)) : credentialPool,
      input.userId
    );
    // A seat's base pool: its selection ∩ eligible (credentials + availability + cooldown), or the
    // whole pool when nothing is selected — or when the selection filters down to nothing eligible
    // (`selectionFallback`, recorded on the pick audit, never thrown).
    const now = Date.now();
    const selectionPool = (selection: SeatRotationSelection | undefined): string[] =>
      selection
        ? selection.models.filter(
            (model) => credentialPool.includes(model) && !isOpenRouterModelCoolingDown(model, now, input.userId)
          )
        : [];
    const greenSelected = selectionPool(greenSelection);
    const redSelected = selectionPool(redSelection);
    const strictGreen = usesExplicitRotationPool(input.policy.llmRotationMode, input.policy.llmRotationModels);
    const strictRed = usesExplicitRotationPool(input.policy.redTeamRotationMode, input.policy.redTeamRotationModels);
    const greenBase = greenSelected.length > 0 || strictGreen ? greenSelected : pool;
    const redBase = redSelected.length > 0 || strictRed ? redSelected : pool;
    const selectionReceipt = (selection: SeatRotationSelection | undefined, selected: string[], strict: boolean) =>
      selection?.configured
        ? {
            selection: selection.models,
            ...(selection.ignored.length > 0 ? { selectionIgnored: selection.ignored } : {}),
            selectionPoolSize: selected.length,
            selectionFallback: selected.length === 0 && !strict
          }
        : {};
    if ((!rotateGreen || greenBase.length === 0) && (!rotateRed || redBase.length === 0)) {
      // No provider credential resolves at all — no eligible model to rotate to. Under no-defaults
      // (owner 2026-07-07: DEFAULT_OPENAI_MODEL removed) there is nothing to substitute, so resolve
      // the rotating seat(s) to "" — the SAME unconfigured/fail-closed state any model-less policy
      // reaches — instead of serving the raw "__rotate__" sentinel. The run then fails closed the
      // NORMAL way (key/model precheck → actionable Settings message / route-to-human), never a
      // provider call with a bogus model id.
      const emptyReason = availability === "unavailable" ? "availability_unavailable" : "empty_pool";
      audit(
        "model_rotation_pick",
        {
          runId: input.runId,
          outcome: emptyReason,
          fallback: "",
          skipped,
          availabilityError
        },
        input.userId,
        input.accountId
      );
      return {
        ...(rotateGreen ? { llmModel: "" } : {}),
        ...(rotateRed ? { redTeamLlmModel: "" } : {}),
        emptyReason,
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
    const greenCandidates = greenFirstPickPool(greenBase);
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
    // A strict Red pool can collapse to nothing after excluding Green's model line.
    // Where a distinct pair is feasible, avoid drawing a Green model that would cause
    // that collapse. Leave explicitly pinned experiments on their existing path.
    const compatibleGreen = rotateGreen && rotateRed && strictRed && !pinConfigured
      ? greenPool.filter((green) => redBase.some((red) => !isSameModelLine(green, red)))
      : [];
    const greenDrawPool = compatibleGreen.length > 0 ? compatibleGreen : greenPool;
    const greenPick = rotateGreen
      ? greenPin?.forcedModel !== undefined
        ? forcedRotationPick(greenPin.forcedModel)
        : weightedRotationPick({
            pool: greenDrawPool,
            mode: input.policy.llmRotationMode ?? undefined,
            counts: input.policy.llmRotationMode === "random"
              ? new Map()
              : input.policy.llmRotationMode === "thin-history"
                ? rotationServedCounts(input.userId, input.accountId, "green", greenDrawPool)
                : rotationSeatRepresentation(input.userId, input.accountId, "green", greenDrawPool),
            random,
            ...(greenPin?.weightOverrides ? { weightOverrides: greenPin.weightOverrides } : {})
          })
      : undefined;
    // Same-model guarantee: when BOTH seats rotate, a run never serves green's pick to red too —
    // red samples from the pool MINUS green's model (possible only with >= 2 models; a 1-model
    // pool degenerates to same-model by necessity). Red's weights are computed over ITS candidate
    // set (the reduced pool) from RED-seat history only.
    // Review round 2026-09-25 (follow-up to #3761): the same guarantee now also covers a RED-ONLY
    // rotation — Red never samples the Green seat's FIXED model either (compared by model line so
    // any spelling of it matches) — and this reduced pool is what `redRotationPool` exposes, so
    // Red's implicit failover chain is built from it too.
    const greenSeatModel = greenPick?.model ?? (rotateGreen ? undefined : input.policy.llmModel?.trim() || undefined);
    // ST-4589: with an owner selection, Red's base is that selection; if it holds ONLY Green's
    // model, the same 1-model degenerate rule applies (Red serves it) — unchanged edge behaviour.
    const poolWithoutGreen = greenSeatModel
      ? redBase.filter((model) => !isSameModelLine(model, greenSeatModel))
      : redBase;
    const redPoolCandidates = poolWithoutGreen.length > 0 || strictRed ? poolWithoutGreen : redBase;
    // Red's pin is validated against the RED seat's pool (already minus Green's model) and is told
    // which model Green serves, so a pin can never route around the same-model guarantee.
    const redPin = rotateRed
      ? resolveRotationSeatPin({
          pin: input.policy.rotationPin,
          seat: "red",
          pool: redPoolCandidates,
          knownModels: MODEL_ROTATION_POOL,
          excludeModel: greenSeatModel
        })
      : undefined;
    const redPool = excludeZeroWeighted(redPoolCandidates, redPin?.weightOverrides);
    const redPick = rotateRed
      ? redPin?.forcedModel !== undefined
        ? forcedRotationPick(redPin.forcedModel)
        : weightedRotationPick({
            pool: redPool,
            mode: input.policy.redTeamRotationMode ?? undefined,
            counts: input.policy.redTeamRotationMode === "random"
              ? new Map()
              : input.policy.redTeamRotationMode === "thin-history"
                ? rotationServedCounts(input.userId, input.accountId, "red", redPool)
                : rotationSeatRepresentation(input.userId, input.accountId, "red", redPool),
            random,
            ...(redPin?.weightOverrides ? { weightOverrides: redPin.weightOverrides } : {})
          })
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
    // Per-seat side effects (the pick audit = the representation ledger) are DEFERRED into `commit`:
    // the models are known now (so the budget preview can price them) but the ledger must only grow
    // once the run is committed to serving the LLM. If the caller returns/throws/skips before calling
    // commit(), nothing is audited — an aborted run never skews the weights (Finding 3).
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
      // Rotation owns the rotated seat's reasoning effort too: each served model runs at its
      // curated recommended level (unknown -> "medium"), overriding the stored per-team effort on
      // the RUN-SCOPED policy only. The persisted policy keeps the owner's stored effort for
      // whenever rotation is switched off; call time still re-clamps per model.
      const reasoningEffort = recommendedReasoningEffortForModel(pick.model, seat);
      commits.push(() => {
        audit(
          "model_rotation_pick",
          {
            runId: input.runId,
            seat,
            model: pick.model,
            reasoningEffort,
            weight: pick.weight,
            ...((seat === "green" ? input.policy.llmRotationMode : input.policy.redTeamRotationMode)
              ? { rotationMode: seat === "green" ? input.policy.llmRotationMode : input.policy.redTeamRotationMode }
              : {}),
            representation: pick.representation,
            poolSize: pool.length,
            // ST-4589 receipts — absent when the seat has no owner selection, so an unselected
            // pick audit is byte-identical to the pre-ST-4589 payload.
            ...(seat === "green"
              ? selectionReceipt(greenSelection, greenSelected, strictGreen)
              : selectionReceipt(redSelection, redSelected, strictRed)),
            // Controlled-experiment receipts (review "rank 6").  `pinned: true` is what lets a
            // later per-model report separate experiment runs from learned rotation — and what
            // keeps them out of the representation ledger (rotationSeatRepresentation).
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
        out.llmReasoningEffort = reasoningEffort;
      } else {
        out.redTeamLlmModel = pick.model;
        out.redTeamReasoningEffort = reasoningEffort;
      }
    }
    // A rotating seat whose own pool came up empty (possible only when a selection made the other
    // seat's pool non-empty) fails closed to "" like the empty-pool path — never the sentinel.
    const seatEmpty = (rotateGreen && !greenPick) || (rotateRed && !redPick);
    if (rotateGreen && !greenPick) out.llmModel = "";
    if (rotateRed && !redPick) out.redTeamLlmModel = "";
    return {
      ...out,
      ...(seatEmpty ? { emptyReason: "empty_pool" as const } : {}),
      ...(rotateGreen && greenPick && greenPool.length > 0 ? { greenRotationPool: greenPool } : {}),
      ...(rotateRed && redPick && redPool.length > 0 ? { redRotationPool: redPool } : {}),
      // The backup pool feeds the implicit failover chain too, so a model a pin weighted to 0 for
      // this seat must stay out of it exactly as it stays out of the seat pool.
      ...(rotateGreen && !strictGreen && greenPick && greenSelected.length > 0 ? { greenRotationBackupPool: excludeZeroWeighted(pool, greenPin?.weightOverrides) } : {}),
      ...(rotateRed && !strictRed && redPick && redSelected.length > 0 ? { redRotationBackupPool: excludeZeroWeighted(pool, redPin?.weightOverrides) } : {}),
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

/** One seat's owner rotation set (ST-4589), read from the stored policy. */
interface SeatRotationSelection {
  /** True when the stored list is a non-empty array — the owner asked for a restricted rotation. */
  configured: boolean;
  /** Catalog display slugs, catalog order. */
  models: string[];
  /** Stored entries rotation cannot serve (not catalog models). */
  ignored: string[];
}

function seatRotationSelection(raw: unknown): SeatRotationSelection {
  const { models, ignored } = catalogRotationSelection(raw);
  return { configured: Array.isArray(raw) && raw.length > 0, models, ignored };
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
 * the seat's representation ledger.  Marked `pinned` so it stays out of the next run's learned
 * weights (rotationSeatRepresentation).
 */
function forcedRotationPick(model: string): WeightedRotationPick & { forced: true } {
  return { model, weight: 0, representation: 0, pinned: true, forced: true };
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
