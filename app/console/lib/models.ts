/** Model → provider attribution for the console. Pure module (no imports from
 *  app/ui): the provider regex mirrors `providerForModel` in
 *  src/lib/usage-budget.ts / resolveLlmEndpoint's prefix logic, and the curated
 *  display names mirror app/ui/llm-model-catalog.ts. Keep the three in sync when
 *  adding a provider family.
 *
 *  Universal OpenRouter routing (PR #1703) means a model recorded/selected as e.g.
 *  "claude-sonnet-5" can now show up (in decisions, usage, everywhere a raw model id is read
 *  back) vendor-qualified as "anthropic/claude-sonnet-5", "x-ai/grok-4.3", "google/gemini-2.5-
 *  flash", etc. — see resolveLlmEndpoint in src/lib/llm-provider.ts for the exact prefixes.
 *  `bareModelId` strips that routing prefix before any provider/display lookup runs, reusing
 *  the SHARED canonicalizer (src/lib/model-identity.ts, consolidated in #1736 from the
 *  model-identity work in #1703/#1716) rather than re-deriving the stripping logic here. */

import { canonicalModelId as bareModelId } from "@/lib/model-identity";

export type ConsoleProviderId = "openai" | "anthropic" | "xai" | "gemini" | "mistral" | "deepseek" | "meta" | "moonshot" | "minimax";

// DEFAULT_GREEN_MODEL_ID was removed 2026-07-07 (owner directive: no model default for anything,
// ever). There is no server default when policy.llmModel is unset — the run fails closed until a
// model is explicitly chosen, so the console must never display a made-up default as if it served.

/** Attribution for historical display, where an unknown model should not inherit the
 *  routing fallback's brand. Catalog and OpenRouter forms use the same canonical model ID. */
export function knownProviderForModel(modelId: string | null | undefined): ConsoleProviderId | null {
  const raw = (modelId ?? "").trim().toLowerCase();
  const m = bareModelId(modelId).toLowerCase();
  if (/^(claude|anthropic)/.test(m)) return "anthropic";
  if (/^grok/.test(m)) return "xai";
  if (/^gemini/.test(m)) return "gemini";
  if (/(mistral|ministral|magistral|codestral|devstral|pixtral|open-mistral|open-mixtral)/.test(m)) return "mistral";
  if (/^deepseek/.test(m)) return "deepseek";
  if (/^(llama|muse-)/.test(m)) return "meta";
  if (/(kimi|moonshot)/.test(m)) return "moonshot";
  if (/minimax/.test(m)) return "minimax";
  if (/^(gpt-|chatgpt-|o[1-9](?:-|$))/.test(m) || /^(?:openrouter\/)?~?openai\//.test(raw)) return "openai";
  return null;
}

/** Routing fallback retained for existing callers; history uses knownProviderForModel. */
export function providerForModel(modelId: string | null | undefined): ConsoleProviderId {
  return knownProviderForModel(modelId) ?? "openai";
}

/** True when the raw id carries an OpenRouter vendor-routing prefix — either the transparent
 *  universal-routing shape ("anthropic/claude-sonnet-5") or an explicit legacy override
 *  ("openrouter/anthropic/claude-3.5-sonnet"). Bare native/custom ids never contain "/", so this
 *  is exact, not a heuristic. Lets callers show "via OpenRouter" as a separate transport signal
 *  instead of folding it into the vendor brand or the display name. */
export function isOpenRouterRouted(modelId: string | null | undefined): boolean {
  return (modelId ?? "").includes("/");
}

const PROVIDER_LABEL: Record<ConsoleProviderId, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic (Claude)",
  xai: "xAI (Grok)",
  gemini: "Google (Gemini)",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  meta: "Meta",
  moonshot: "Moonshot AI (Kimi)",
  minimax: "MiniMax"
};

export function providerLabel(provider: ConsoleProviderId): string {
  return PROVIDER_LABEL[provider];
}

/** Tile fallback (colored initial) when /model-logos/<provider>.svg fails to load. */
export const PROVIDER_META: Record<ConsoleProviderId, { initial: string; color: string }> = {
  openai: { initial: "O", color: "#10a37f" },
  anthropic: { initial: "C", color: "#d97757" },
  xai: { initial: "x", color: "#111827" },
  gemini: { initial: "G", color: "#1a73e8" },
  mistral: { initial: "M", color: "#fa520f" },
  deepseek: { initial: "D", color: "#4d6bfe" },
  meta: { initial: "M", color: "#0467df" },
  moonshot: { initial: "K", color: "#6b21a8" },
  minimax: { initial: "M", color: "#e11d48" }
};

/** Curated model ids the picker offers (mirrors CURATED_LLM_MODEL_GROUPS in
 *  app/ui/llm-model-catalog.ts). Only used for display names — an id that's
 *  missing here still renders (as its raw id) via modelDisplayName. */
const MODEL_DISPLAY_NAME: Record<string, string> = {
  // OpenAI (display slugs + retired/historical ids)
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-6-astra-pro": "GPT-6 Astra Pro",
  "gpt-5.6-luna": "GPT-5.6 Luna",
  "gpt-5.6-sol": "GPT-5.6 Sol",
  "gpt-5.6-terra": "GPT-5.6 Terra",
  "gpt-5.4": "GPT-5.4",
  "gpt-5.5": "GPT-5.5",
  "gpt-5.6": "GPT-5.6 Sol",
  // Anthropic
  "claude-haiku-latest": "Claude Haiku",
  "claude-sonnet-latest": "Claude Sonnet",
  "claude-opus-latest": "Claude Opus",
  "claude-fable-latest": "Claude Fable",
  "claude-haiku-4.5": "Claude Haiku",
  "claude-sonnet-5": "Claude Sonnet",
  "claude-sonnet-5-5": "Claude Sonnet",
  "claude-haiku-5-5": "Claude Haiku",
  "claude-opus-5-5": "Claude Opus",
  "claude-opus-5.5": "Claude Opus",
  "claude-opus-5": "Claude Opus",
  "claude-fable-5": "Claude Fable",
  "claude-haiku-4-5": "Claude Haiku",
  "claude-sonnet-4-6": "Claude Sonnet",
  "claude-opus-4-8": "Claude Opus",
  // xAI
  "grok-latest": "Grok",
  "grok-4.7": "Grok",
  "grok-4.6": "Grok",
  "grok-4.5": "Grok",
  "grok-4.3": "Grok",
  // Google (Gemini)
  "gemini-flash-lite-latest": "Gemini Flash Lite",
  "gemini-flash-latest": "Gemini Flash",
  "gemini-pro-latest": "Gemini Pro",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-2.5-flash-lite": "Gemini Flash Lite",
  "gemini-2.5-flash": "Gemini Flash",
  "gemini-2.5-pro": "Gemini Pro",
  "gemini-3.1-flash-lite": "Gemini Flash Lite",
  "gemini-3.5-flash-lite": "Gemini Flash Lite",
  "gemini-3.5-flash": "Gemini Flash",
  "gemini-3.6-flash": "Gemini Flash",
  "gemini-3.7-flash": "Gemini Flash",
  "gemini-3.1-pro-preview": "Gemini Pro",
  "gemini-4-argon": "Gemini 4 Argon",
  // Mistral
  "mistral-small-latest": "Mistral Small",
  "mistral-medium-latest": "Mistral Medium",
  "mistral-large-latest": "Mistral Large",
  "mistral-small-2506": "Mistral Small",
  "mistral-medium-3-5": "Mistral Medium",
  "mistral-large-2512": "Mistral Large",
  "mistral-large-4-0": "Mistral Large",
  // DeepSeek
  "deepseek-flash-latest": "DeepSeek Flash",
  "deepseek-pro-latest": "DeepSeek Pro",
  "deepseek-v4-flash": "DeepSeek Flash",
  "deepseek-v4-pro": "DeepSeek Pro",
  "deepseek-chat": "DeepSeek Flash",
  "deepseek-flash": "DeepSeek Flash",
  // Moonshot AI
  "kimi-latest": "Kimi k3.1 Pro",
  "kimi-k3.1-pro": "Kimi k3.1 Pro",
  "kimi-k3": "Kimi k3",
  // MiniMax
  "minimax-m3": "MiniMax M3",
  "MiniMax-M3": "MiniMax M3",
  "minimax-m3.1-flash": "MiniMax M3.1 Flash",
  "MiniMax-M3.1-Flash": "MiniMax M3.1 Flash",
  "minimax-m4": "MiniMax M4",
  "MiniMax-M4": "MiniMax M4",
  // Meta
  "muse-wonder-1.0": "Muse Wonder 1.0",
  "muse-spark-1.3": "Muse Spark 1.3",
  "muse-spark-1.3-contributor": "Muse Spark 1.3 Contributor",
  "muse-glimmer-30b": "Muse Glimmer 30B",
  "muse-wonder-1.0-contributor": "Muse Wonder 1.0 Contributor",
  "muse-wonder-full-1.0-contributor": "Muse Wonder Full 1.0 Contributor"
};

/** Human display name for a model id; falls back to the bare id (OpenRouter vendor-routing
 *  prefix stripped, so a curated model routed through OpenRouter still shows "Grok 4.3" instead
 *  of the raw "x-ai/grok-4.3") when it isn't in the curated catalog, so custom ids still render
 *  honestly. */
export function modelDisplayName(modelId: string | null | undefined): string {
  const id = (modelId ?? "").trim();
  if (!id) return "";
  const bare = bareModelId(id);
  return MODEL_DISPLAY_NAME[bare] ?? bare;
}
