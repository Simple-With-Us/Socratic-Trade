import "server-only";
import { resolveLlmCredential } from "./db";
import { codeCliOnlyModelServable, modelCredentialService } from "./llm-provider";
import { ALL_LLM_REASONING_EFFORTS, isDisallowedInteractiveStrategyReasoningConfig, isModelRotationSentinel, resolveReviewerReasoningEffort } from "./llm-request";
import { normalizeRotationModelSelection } from "./model-rotation-selection";
import type { TradingPolicy } from "./types";

export function normalizeStrategyModelPools(body: Record<string, unknown>, policy: TradingPolicy): string | undefined {
  // ST-4589 rotation sets: validate + canonicalise only what THIS request sends (a `null` clears
  // via stripNullsDeep below, exactly like the fallback lists).
  for (const field of ["llmRotationModels", "redTeamRotationModels"] as const) {
    if (!Object.prototype.hasOwnProperty.call(body, field) || body[field] === null) continue;
    const normalized = normalizeRotationModelSelection(field, body[field]);
    if (!normalized.ok) return normalized.error;
    policy[field] = normalized.value;
  }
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
