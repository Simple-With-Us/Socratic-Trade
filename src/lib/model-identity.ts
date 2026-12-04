// Canonical model identity — collapse a route-qualified or versioned model ID
// onto the catalog display slug (column 1 of src/lib/llm-model-catalog.ts).
//
// Under OpenRouter routing an LLM call may record a wire slug
// (`google/gemini-3.5-flash-lite`, `anthropic/claude-sonnet-latest`) while
// settings persist the display slug (`gemini-flash-lite-latest`,
// `claude-sonnet-latest`).  Cost, latency, P&L, reviewer efficacy, Usage, and
// Results must merge every version of a line onto that display slug.

import { displaySlugFor } from "./llm-model-catalog";

/** Bare catalog identity for a (possibly route-qualified) model id. Empty string for null/blank.
 *  Case-preserving: model ids are conventionally lowercase, and the benchmark/catalog lookup keys
 *  match case, so this must not lowercase. */
export function canonicalModelId(model: string | null | undefined): string {
  if (!model) return "";
  const fromCatalog = displaySlugFor(model);
  if (fromCatalog) return fromCatalog;

  let name = model.trim();
  name = name.replace(/^~/, "");
  if (name.includes("/")) {
    name = name.split("/").pop() || name;
  }
  name = name.replace(/^~/, "").replace(/^xai\//i, "").replace(/^meta-llama\//i, "").replace(/^moonshotai\//i, "");
  if (!name) return "";

  const lower = name.toLowerCase();

  if (/claude.*sonnet/i.test(lower)) return "claude-sonnet-latest";
  if (/claude.*haiku/i.test(lower)) return "claude-haiku-latest";
  if (/claude.*opus/i.test(lower)) return "claude-opus-latest";
  if (/claude.*fable/i.test(lower)) return "claude-fable-latest";

  if (/grok.*build/i.test(lower)) return "grok-build-0.1";
  if (/grok/i.test(lower)) return "grok-latest";

  if (/gemini.*flash.*lite/i.test(lower)) return "gemini-flash-lite-latest";
  // Gemini class remap (2026-11-21): unknown Flash spellings land on Hydrogen, unknown Pro
  // spellings on Neon — the classes' successor rows. Unknown Gemini 4 spellings (a future
  // versioned or -latest variant the catalog does not know yet) land on their own class row
  // instead of splitting the class under a raw name.
  if (/gemini.*flash/i.test(lower)) return "gemini-4-hydrogen";
  if (/gemini.*pro/i.test(lower)) return "gemini-4-neon";
  if (/gemini.*hydrogen/i.test(lower)) return "gemini-4-hydrogen";
  if (/gemini.*neon/i.test(lower)) return "gemini-4-neon";
  // ST-4692: Carbon is its own Pro-class model.  A dated or suffixed Carbon id stays Carbon
  // instead of becoming a raw name (which would have no class and no price).
  if (/gemini.*carbon/i.test(lower)) return "gemini-4-carbon";
  if (/gemini.*argon/i.test(lower)) return "gemini-4-argon";

  if (/deepseek.*(r1|reasoner)/i.test(lower)) return "deepseek-r1";
  if (/deepseek.*(flash|chat)/i.test(lower)) return "deepseek-flash-latest";
  if (/deepseek.*pro/i.test(lower)) return "deepseek-pro-latest";

  if (/mistral.*small/i.test(lower)) return "mistral-small-latest";
  if (/mistral.*medium/i.test(lower)) return "mistral-medium-latest";
  if (/mistral.*large/i.test(lower)) return "mistral-large-latest";

  if (/(kimi|moonshot)/i.test(lower)) return "kimi-latest";

  // Llama models are gone (ST-4589): a historical llama id keeps its own name instead of being
  // collapsed onto a llama catalog id.

  // OpenAI classes are version-aware: a dated or suffixed id ("openai/gpt-6.1-sol-20261101")
  // collapses onto ITS OWN generation, never onto an older or newer one, so a retired row's stats
  // stay separate from its successor's.
  const gptClass = lower.match(/gpt-(\d+(?:\.\d+)?)-(astra|sol|terra|luna)(-pro)?/);
  if (gptClass) {
    const base = `gpt-${gptClass[1]}-${gptClass[2]}${gptClass[3] ?? ""}`;
    return displaySlugFor(base) || base;
  }
  if (/gpt-4o-mini/i.test(lower)) return "gpt-4o-mini";
  if (/gpt.*mini/i.test(lower) && !/gpt-4o/i.test(lower)) return "gpt-mini-latest";
  if (/gpt.*nano/i.test(lower)) return "gpt-5.4-nano";
  if (/gpt-4o/i.test(lower)) return "gpt-4o";

  return name;
}

/**
 * True when two model ids name the SAME model line once canonicalized — a catalog display id, an
 * OpenRouter wire slug and a namespaced policy id (`openrouter/google/gemini-flash-latest`) of one
 * model all match.  Used to keep a proposer from reviewing its own opening (the Red Team must be a
 * different model: src/lib/model-rotation.ts `planRotationImplicitFallbacks`, src/lib/red-team.ts
 * fallback attempts).  Blank ids never match anything.
 */
export function isSameModelLine(a: string | null | undefined, b: string | null | undefined): boolean {
  const concrete = (model: string | null | undefined): string => canonicalModelId(model?.trim().replace(/:(?:free|nitro|floor|extended)$/i, ""));
  const left = concrete(a);
  return left !== "" && left === concrete(b);
}

/** OpenRouter selectors can choose a different model for every call. */
export function isOpaqueOpenRouterModel(model: string): boolean {
  return /^(?:openrouter\/)?openrouter\/(?:auto|auto-code|pareto-code|free)(?::[a-z0-9-]+)?$/i.test(model.trim());
}

/** Read the provider envelope, not model-authored content or the optional usage block. */
export function reportedOpenRouterModel(provider: string, payload: unknown): string | undefined {
  if (provider !== "openrouter" || payload === null || typeof payload !== "object" || !("model" in payload)) return undefined;
  const value = typeof payload.model === "string" ? payload.model.trim() : "";
  if (!/^[a-z0-9][a-z0-9._~:\/-]{0,159}$/i.test(value) || isOpaqueOpenRouterModel(value)) return undefined;
  return value;
}
