import "server-only";
import { audit, resolveLlmCredential } from "./db";
import { codeCliOnlyModelServable, minimaxCodeCliBlocksModel, modelCredentialService } from "./llm-provider";
import { ALL_LLM_REASONING_EFFORTS, isDisallowedInteractiveStrategyReasoningConfig, isModelRotationSentinel, resolveReviewerReasoningEffort } from "./llm-request";
import {
  boundDroppedModelEntries,
  type DroppedModelEntry,
  fallbackModelEntryError,
  isLegacyRefusedFallbackEntry,
  normalizeRotationMode,
  normalizeRotationModelSelection,
  withoutStoredLegacyModelEntries
} from "./model-rotation-selection";
import type { TradingPolicy } from "./types";

export type { DroppedModelEntry, DroppedModelEntryReason } from "./model-rotation-selection";

/** What `normalizeStrategyModelPools` found: a refusal sentence for a 400, and every entry this
 *  save left out (bounded by `boundDroppedModelEntries`).  On `error` the save is refused and
 *  `dropped` means nothing. */
export interface StrategyModelPoolsResult {
  error?: string;
  dropped: DroppedModelEntry[];
  /** How many entries were left out in all, also when `dropped` had to be shortened. */
  droppedTotal: number;
  /** Each field that lost at least one entry, once, in the order checked. */
  droppedFields: string[];
}

/** Audit kind written once per save that left out at least one model entry. */
export const POLICY_MODEL_ENTRIES_DROPPED_AUDIT = "policy_model_entries_dropped";

/**
 * Validate and canonicalise the model-set fields one request sends.  Shared by the website's
 * policy route and the iOS strategy-models route (ST-4704), so both clients get the same rules.
 * Only fields present in `body` are checked; a `null` clears (the caller strips nulls after).
 * `current` is the stored policy: a legacy entry already stored (from before the ST-4692 review's
 * sentinel, character and named-list length rules) is dropped on this save rather than refused,
 * so the list stays editable.
 *
 * Owner rule, Dec 2 ("never silently ignore anything"): every entry this save leaves out is
 * returned in `dropped` with its field and reason: a stored legacy entry the new rules refuse
 * (`legacy_entry`), and a set entry the run would serve as the same model as another, by alias,
 * spelling or letter case (`duplicate`; the entry kept is the one the run serves, ST-4692 final
 * repair S-A).  Both routes return the list to the client (`droppedEntries`, present only when
 * something was dropped, plus `droppedEntriesTotal` when the list had to be shortened) and write
 * it to the audit log (`recordDroppedModelEntries`).  ST-4692 repair S3/C1: the reasons are the
 * stable codes agreed with JET, not sentences.
 */
export function normalizeStrategyModelPools(
  body: Record<string, unknown>,
  policy: TradingPolicy,
  current?: Partial<TradingPolicy>
): StrategyModelPoolsResult {
  const all: DroppedModelEntry[] = [];
  const refuse = (error: string): StrategyModelPoolsResult => ({ error, dropped: [], droppedTotal: 0, droppedFields: [] });
  const note = (field: string, entries: readonly string[], reason: DroppedModelEntry["reason"]) => {
    for (const entry of entries) all.push({ field, entry, reason });
  };
  // ST-4589 rotation sets: validate + canonicalise only what THIS request sends.
  for (const field of ["llmRotationModels", "redTeamRotationModels"] as const) {
    if (!Object.prototype.hasOwnProperty.call(body, field) || body[field] === null) continue;
    const legacy: string[] = [];
    const duplicates: string[] = [];
    const normalized = normalizeRotationModelSelection(field, withoutStoredLegacyModelEntries(body[field], current?.[field], legacy), duplicates);
    if (!normalized.ok) return refuse(normalized.error);
    policy[field] = normalized.value;
    note(field, legacy, "legacy_entry");
    note(field, duplicates, "duplicate");
  }
  // ST-4692 review (sets-runtime-11): the named fallback lists get the same per-entry check as a
  // set member (no rotation sentinel, model-id characters only, at most 64 characters), scoped the
  // same way, so a stale stored entry never blocks an unrelated save.  A non-array value falls
  // through to validateStrategyModelSettings' shape error.  A named list is an ordered list the
  // owner wrote, so a repeat is stored as sent and never reported here: nothing is left out on
  // save (the run's chain, `namedFallbacksAfterSet` in ./model-rotation, tries a model once).
  // ST-4692 final review (settings-contract-2): on main a named list had no per-entry check, so a
  // stored entry over 64 characters is carved out like the other legacy entries (dropped on resend,
  // reported as `legacy_entry`, written to the audit row); a newly typed one is still refused.
  for (const field of ["llmFallbackModels", "redTeamFallbackModels"] as const) {
    if (!Object.prototype.hasOwnProperty.call(body, field) || body[field] === null) continue;
    const sent: unknown = body[field];
    if (!Array.isArray(sent)) continue;
    const legacy: string[] = [];
    const kept = withoutStoredLegacyModelEntries(sent, current?.[field], legacy, (entry) => isLegacyRefusedFallbackEntry(field, entry)) as unknown[];
    for (const entry of kept) {
      if (typeof entry !== "string") continue;
      const error = fallbackModelEntryError(field, entry);
      if (error) return refuse(error);
    }
    if (kept.length !== sent.length) policy[field] = kept as string[];
    note(field, legacy, "legacy_entry");
  }
  // ST-4692 set methods: same scoping; `null` clears back to the default ("Favor less-used
  // models").  A stored value is tolerated at run time (resolveModelSetRotationMode).
  for (const field of ["llmRotationMode", "redTeamRotationMode"] as const) {
    if (!Object.prototype.hasOwnProperty.call(body, field) || body[field] === null) continue;
    const normalized = normalizeRotationMode(field, body[field]);
    if (!normalized.ok) return refuse(normalized.error);
    policy[field] = normalized.value;
  }
  return {
    dropped: boundDroppedModelEntries(all),
    droppedTotal: all.length,
    droppedFields: [...new Set(all.map((item) => item.field))]
  };
}

/**
 * Write the one `policy_model_entries_dropped` audit row for a save that left out model entries
 * (nothing when none were).  Call it on the success path only, inside the save's transaction, so
 * a refused save records nothing.  Payload: `fields` (each field that lost an entry, once, in
 * order), `dropped` (the bounded list the client got) and `total` (how many in all).
 */
export function recordDroppedModelEntries(
  userId: string,
  accountId: string | undefined,
  result: Pick<StrategyModelPoolsResult, "dropped" | "droppedTotal" | "droppedFields">
): void {
  if (result.dropped.length === 0) return;
  audit(POLICY_MODEL_ENTRIES_DROPPED_AUDIT, { fields: result.droppedFields, dropped: result.dropped, total: result.droppedTotal }, userId, accountId);
}

/**
 * The `droppedEntries` fields a successful PUT adds to its response (web body, iOS receipt):
 * nothing when nothing was dropped (OWNER-RULINGS-2026-12-02 item 6: the field is present only on
 * a save that dropped something), else the bounded list, plus `droppedEntriesTotal` when the list
 * had to be shortened, so a client can say how many more were left out (ST-4692 repair S3/C1).
 */
export function droppedEntriesResponseFields(
  result: Pick<StrategyModelPoolsResult, "dropped" | "droppedTotal">
): { droppedEntries?: DroppedModelEntry[]; droppedEntriesTotal?: number } {
  if (result.dropped.length === 0) return {};
  return {
    droppedEntries: result.dropped,
    ...(result.droppedTotal > result.dropped.length ? { droppedEntriesTotal: result.droppedTotal } : {})
  };
}

export function validateStrategyModelSettings(policy: TradingPolicy, userId: string, options: {
  enforceInteractiveReasoningRule?: boolean;
  enforceKeyedGreenModelRule?: boolean;
  enforceKeyedRedModelRule?: boolean;
} = {}): string | undefined {
  // NOTE: any non-empty id ≤64 chars is deliberately valid here — this includes custom provider
  // model ids AND the "__rotate__" rotation sentinel (LLM_MODEL_ROTATION_SENTINEL in
  // src/lib/llm-request.ts; resolved to a concrete model at run start by src/lib/model-rotation.ts).
  // Do not add a catalog whitelist.
  if (policy.llmModel !== undefined && (typeof policy.llmModel !== "string" || policy.llmModel.trim().length === 0 || policy.llmModel.length > 64)) return "llmModel must be a non-empty model id.";
  if (policy.redTeamLlmModel !== undefined && (typeof policy.redTeamLlmModel !== "string" || policy.redTeamLlmModel.trim().length === 0 || policy.redTeamLlmModel.length > 64)) return "redTeamLlmModel must be a non-empty model id.";
  // Owner directive 2026-07-07: a chosen model must belong to a provider the user holds a key for
  // (no defaults; only keyed providers are usable). Same-model-for-both is allowed — independence is
  // the user's choice, not enforced. The Settings UI disables non-keyed options; this is the
  // server-side backstop. (Mandatory "both models set" is enforced in the Settings UI and at strategy
  // runtime via fail-closed on an unconfigured model.)
  // The "__rotate__" rotation sentinel is EXEMPT from the keyed-provider check: it is not a concrete
  // model with a single provider to key-check — rotation resolves it, per run, to a pick drawn ONLY
  // from credential-resolvable models (src/lib/model-rotation.ts), so the keyed guarantee is upheld
  // at serve time, not save time.
  if ((options.enforceKeyedGreenModelRule ?? true) && typeof policy.llmModel === "string" && policy.llmModel.trim() && !isModelRotationSentinel(policy.llmModel)) {
    if (!codeCliOnlyModelServable(policy.llmModel, userId)) {
      return `${policy.llmModel.trim()} runs only through the Code CLI route; choose Code CLI for Meta in Settings before selecting it as your strategist (green team) model.`;
    }
    // Match the user's actual OpenRouter-first/native-fallback execution path.
    if (minimaxCodeCliBlocksModel(policy.llmModel, userId)) {
      return `${policy.llmModel.trim()} is not supported by the configured Code CLI route. Choose a supported model or change the provider route in Settings.`;
    }
    const provider = modelCredentialService(policy.llmModel, userId);
    if (!resolveLlmCredential(provider, userId).key) {
      return provider === "openrouter"
        ? `Add an OpenRouter API key before selecting ${policy.llmModel.trim()} as your strategist (green team) model — all models are served through OpenRouter.`
        : `Add an API key for ${provider} before selecting ${policy.llmModel.trim()} as your strategist (green team) model.`;
    }
  }
  if ((options.enforceKeyedRedModelRule ?? true) && typeof policy.redTeamLlmModel === "string" && policy.redTeamLlmModel.trim() && !isModelRotationSentinel(policy.redTeamLlmModel)) {
    if (!codeCliOnlyModelServable(policy.redTeamLlmModel, userId)) {
      return `${policy.redTeamLlmModel.trim()} runs only through the Code CLI route; choose Code CLI for Meta in Settings before selecting it as your reviewer (red team) model.`;
    }
    if (minimaxCodeCliBlocksModel(policy.redTeamLlmModel, userId)) {
      return `${policy.redTeamLlmModel.trim()} is not supported by the configured Code CLI route. Choose a supported model or change the provider route in Settings.`;
    }
    const provider = modelCredentialService(policy.redTeamLlmModel, userId);
    if (!resolveLlmCredential(provider, userId).key) {
      return provider === "openrouter"
        ? `Add an OpenRouter API key before selecting ${policy.redTeamLlmModel.trim()} as your reviewer (red team) model — all models are served through OpenRouter.`
        : `Add an API key for ${provider} before selecting ${policy.redTeamLlmModel.trim()} as your reviewer (red team) model.`;
    }
  }
  if (policy.llmReasoningEffort !== undefined && !ALL_LLM_REASONING_EFFORTS.includes(policy.llmReasoningEffort)) {
    return "llmReasoningEffort must be none, minimal, low, medium, high, xhigh, or max.";
  }
  if (policy.redTeamReasoningEffort !== undefined && !ALL_LLM_REASONING_EFFORTS.includes(policy.redTeamReasoningEffort)) {
    return "redTeamReasoningEffort must be none, minimal, low, medium, high, xhigh, or max.";
  }
  // Per-team reasoning (2026-07-10): each team's (model, effort) combo is checked with ITS OWN
  // effort — the proposer's legacy `llmReasoningEffort`, and the reviewer's `redTeamReasoningEffort`
  // falling back to the proposer's until explicitly set (resolveReviewerReasoningEffort). A
  // violating combo on EITHER team rejects, and the message names which team so the owner knows
  // which control to change.
  if (options.enforceInteractiveReasoningRule ?? true) {
    if (isDisallowedInteractiveStrategyReasoningConfig(policy.llmModel, policy.llmReasoningEffort)) {
      return "Green Team: gpt-5.5 with high reasoning is disabled for interactive strategy runs. Use medium/low reasoning or choose a faster model.";
    }
    if (isDisallowedInteractiveStrategyReasoningConfig(policy.redTeamLlmModel, resolveReviewerReasoningEffort(policy))) {
      return "Red Team: gpt-5.5 with high reasoning is disabled for interactive strategy runs. Use medium/low reasoning or choose a faster model.";
    }
  }
  if (policy.llmFallbackModels !== undefined && (!Array.isArray(policy.llmFallbackModels) || policy.llmFallbackModels.some((m) => typeof m !== "string"))) {
    return "llmFallbackModels must be an array of model-id strings.";
  }
  if (policy.redTeamFallbackModels !== undefined && (!Array.isArray(policy.redTeamFallbackModels) || policy.redTeamFallbackModels.some((m) => typeof m !== "string"))) {
    return "redTeamFallbackModels must be an array of model-id strings.";
  }
}
