import type { RunModelUsageReceipt } from "./strategy-run-model-receipts";
// Per-user LLM usage ledger.
//
// Pairs with the operator-funded LLM failover (see `resolveLlmCredential` in db-api-keys.ts):
// when a tenant has no LLM key of their own and falls back to the operator's env key, we record
// who spent and on whose key so the operator can see/attribute cost. Every LLM call records a row
// (the user's own key too) tagged with `keySource` ('user' | 'operator'); token counts are
// best-effort from the provider response (null when the response omits usage).

import crypto from "crypto";
import { getDb } from "./db";
import { apiKeyEnvVarForService, DELETED_KEY_TOMBSTONE, getUserApiKey, keyFingerprint, LOCAL_USER, maskApiKeyPreview, type LlmKeySource } from "./db-api-keys";
import { recordOrEmpty } from "./is-record";
import { isCodeCliOnlyModel } from "./llm-model-catalog";
import { canonicalModelId } from "./model-identity";
import { setGenAiUsageOnActiveSpan } from "./sentry-gen-ai";
import { pushLlmUsage } from "./usage-monitor-push";
export { keyFingerprint };

export interface LlmUsageEntry {
  userId: string;
  provider: "openai" | "anthropic" | string;
  model?: string;
  /** Where in the app the call originated, e.g. "chat", "strategy", "red-team". */
  context?: string;
  /** 'operator' means the operator-funded env key served this (non-owning) user. */
  keySource: Exclude<LlmKeySource, "none">;
  /** Non-secret stable fingerprint of the API key that served this call (see keyFingerprint), so
   *  usage/cost can be measured PER ATTACHED KEY — user-provided or operator. */
  keyRef?: string;
  /** The connected account this call was recorded for, so cost/tokens can be attributed and
   *  filtered per account (broker/environment derived by joining connected_accounts at read
   *  time). Undefined for account-less contexts (e.g. chat) — those stay "unattributed". */
  connectedAccountId?: string;
  promptTokens?: number;
  completionTokens?: number;
  /** Prompt tokens served from the provider's prompt cache (model-specific discount). */
  cachedPromptTokens?: number;
  /** Anthropic-only: tokens WRITTEN to the cache this call (bill at ~1.25× input). */
  cacheCreationTokens?: number;
  /** Anthropic/OpenRouter: the share of `cacheCreationTokens` written to the 1-hour cache
   *  (`usage.cache_creation.ephemeral_1h_input_tokens`).  The remainder is the 5-minute (or
   *  TTL-unknown) write.  Subset of `cacheCreationTokens`. */
  cacheCreation1hTokens?: number;
  /** The reasoning/thinking share of `completionTokens`
   *  (`usage.completion_tokens_details.reasoning_tokens`).  Informational: already inside
   *  `completionTokens`, never added again. */
  reasoningTokens?: number;
  /** The model the provider says actually served the call (response `model`), when it differs
   *  from or refines the requested `model` (aliases, OpenRouter routing, `-latest` pins). */
  servedModel?: string;
  /** How many provider requests this one ledger row covers.  A chat tool loop records ONE row for
   *  several model calls; absent means exactly one call. */
  requestCount?: number;
  /** OpenRouter's per-generation id (response `id`), so the monitor can call GET
   *  /api/v1/generation?id=... to verify reported cost against the provider's own ledger. Only
   *  meaningful when `provider === "openrouter"` — see `providerRequestIdFromPayload`.
   *  Persisted in `provider_request_id` since migration 110 (ST-4692) so the app can reconcile
   *  its own ledger against OpenRouter's record too. */
  providerRequestId?: string;
  /** The strategy run that issued this call, when the caller knows it (`run_id`, migration 108).
   *  ST-4693 stamps it on late replies so a reply that lands after its run, even after the next
   *  run on the account has started, is charged to the run that made the call
   *  (getLlmUsageByStrategyRun).  ST-4692 stamps it on every Green / Red row too, so a ledger row
   *  joins to its run and proposals.  Null for every other caller. */
  runId?: string;
  /** Which team made the call (ST-4692 decision join, migration 110, like the three fields below:
   *  all optional, only the Green / Red call sites know them, and every other caller keeps writing
   *  rows with these columns NULL).  Anything other than "green" / "red" is stored as NULL. */
  seat?: "green" | "red";
  /** The reasoning / thinking effort the call actually ran at (after the per-model clamp). */
  reasoningEffort?: string;
  /** 1-based position of the attempt that produced this row within the seat's failover chain. */
  attemptIndex?: number;
  /** How the seat's model was chosen: "single" | "set-random" | "set-thin-history"
   *  (ModelSelectionMode in types.ts).  Free text here so the ledger never rejects a new mode. */
  selectionMode?: string;
  /** The amount the transport actually BILLED for this call, in USD, as reported by the response
   *  itself (`usage.cost`).  Only OpenRouter reports one, so `recordLlmUsage` only trusts it when
   *  `provider === "openrouter"`; every other provider leaves the ledger on the estimate.  When
   *  present it REPLACES the price-table estimate and the row is stamped `cost_source = 'billed'`. */
  billedCostUsd?: number;
  /** Wall-clock latency for this call in milliseconds. Optional so legacy callers that don't yet
   *  measure latency can still record rows; the LLM stats console reads it for p50/p95/p99.
   *  Pre-call throw sites (4xx/5xx up-front) and timeouts should still record a value so the
   *  "error" rows have meaningful latency.  Negative or non-finite values are dropped at write. */
  latencyMs?: number;
  /** Outcome of the call. Defaults to "success" when the call returned a usable response with
   *  usage data; "error" when it threw or returned an unusable body; "timeout" when the
   *  transport's abort signal fired; "canceled" when an upstream caller (e.g. a chat cancel)
   *  intentionally aborted.  Optional so legacy callers can omit it — rows without a status
   *  are treated as "success" by the stats aggregator (legacy behavior). */
  status?: "success" | "error" | "timeout" | "canceled";
  /** Test-only: override the recorded `created_at` so unit tests can drive the 90-day
   *  rolling-window aggregator.  Sanitized at write (must be a valid ISO-8601 string).
   *  Not exported in the type — callers in src/ never pass it; tests use `as never` to bypass. */
  createdAtOverride?: string;
}

export interface LlmTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  /** Prompt tokens served from the provider's prompt cache. OpenAI/Gemini-compat:
   *  usage.prompt_tokens_details.cached_tokens; DeepSeek: usage.prompt_cache_hit_tokens;
   *  Anthropic: usage.cache_read_input_tokens. Subset of promptTokens. */
  cachedPromptTokens?: number;
  /** Anthropic-only: usage.cache_creation_input_tokens (cache-write premium tokens).
   *  Subset of promptTokens (which is normalized to the FULL prompt across providers). */
  cacheCreationTokens?: number;
  /** Subset of `cacheCreationTokens` written to the 1-hour cache
   *  (Anthropic `usage.cache_creation.ephemeral_1h_input_tokens`). */
  cacheCreation1hTokens?: number;
  /** `usage.completion_tokens_details.reasoning_tokens` (or the Responses-API
   *  `output_tokens_details`).  A subset of `completionTokens`. */
  reasoningTokens?: number;
  /** The response's own `model` field: what the provider says served the call. */
  servedModel?: string;
  /**
   * `usage.cost` — the exact amount the transport charged for this call, in USD.  OpenRouter is
   * the only provider in this app that reports one (credits are 1:1 with USD), and it reports it
   * on EVERY response: usage accounting is always on there now, and the `usage: {include: true}`
   * request field that used to switch it on is documented as deprecated and inert, so no
   * request-side change is needed to receive it.  Undefined when the response omits it.
   *
   * `recordLlmUsage` gates this on `provider === "openrouter"` before trusting it as money, so a
   * hypothetical non-OpenRouter provider echoing an unrelated `cost` field can never silently
   * redefine the ledger.
   */
  billedCostUsd?: number;
}

/** Cost provenance for one ledger row.  `billed` = the transport's own `usage.cost`; `estimated`
 *  = derived from the hand-maintained `MODEL_PRICE_PER_M` table.  The two must never be added
 *  together and presented as one authoritative number — the Usage page shows the split. */
export type LlmCostSource = "billed" | "estimated";

// USD per 1M tokens, [input, output]. Best-effort; unknown models fall back to a
// conservative env-configurable default (LLM_UNPRICED_MODEL_COST_PER_M) so unpriced
// models count against budgets rather than flying under as $0.
//
// VERIFIED 2026-09-18 against the live public OpenRouter model list (446 models) as part of
// the model-catalog cleanup — see docs/rollouts/2026-09-18-model-catalog-cleanup.md for the
// full before/after and the source figures. Every price below for a row still in
// LLM_MODEL_CATALOG (src/lib/llm-model-catalog.ts) was checked against that list; entries
// that were wrong are noted with what they were.
const MODEL_PRICE_PER_M: Record<string, [number, number]> = {
  // Legacy/orphan ids — never part of the curated catalog; left as historical price
  // snapshots, not touched by the 2026-09-18 catalog cleanup.
  "gpt-4.1": [2, 8],
  "gpt-4.1-mini": [0.4, 1.6],
  "o4-mini": [1.1, 4.4],
  "o1-preview": [15, 60],
  "o1-mini": [3, 12],
  "o3-mini": [1.1, 4.4],
  "o1": [15, 60],
  "gpt-5.5": [5, 30],
  "gpt-5.4": [2.5, 15],
  "gpt-5.6": [4.4, 22], // catalog alias of retired gpt-5.6-sol, same base rate
  "gemini-3.1-flash-lite": [0.25, 1.5],
  "gemini-3.1-pro-preview": [2, 12],
  "gemini-3.5-flash": [1.5, 9],
  "gemini-3.6-flash": [0.75, 3.75],
  "gemini-3.7-flash": [0.375, 1.875],
  "gemini-2.5-flash-lite": [0.1, 0.4],
  "gemini-2.5-flash": [0.3, 2.5],
  "gemini-2.5-pro": [1.25, 10],
  "mistral-small-2506": [0.1, 0.3],
  "mistral-large": [2, 6],
  "mistral-medium": [0.4, 2],
  "mistral-small": [0.1, 0.3],
  "deepseek-v4-flash": [0.14, 0.28],
  "deepseek-v4-pro": [0.435, 0.87],
  "deepseek-chat": [0.14, 0.28],
  "grok-4.3": [1.25, 2.5],
  "grok-4.5": [1.25, 2.5],
  "claude-fable-5": [10, 50],
  "claude-opus-4-8": [5, 25],
  "claude-opus-4.8": [5, 25],

  // --- Curated catalog rows (LLM_MODEL_CATALOG, 26 rows as of 2026-11-04) ---
  // 2026-11-04 rows below are OpenRouter list prices for the exact wire slug each row uses
  // (public model list, fetched 2026-11-04).
  "gpt-6-astra": [10, 50],
  "gpt-6.1-sol": [2, 10],
  "gpt-6.1-terra": [1, 5],
  "gpt-6-luna": [0.1, 0.5],
  "grok-4.7": [2, 6],
  "grok-4.6": [2, 6],
  "grok-latest": [2, 6],
  "claude-fable-latest": [10, 50],
  // Verified 2026-11-13: Claude Opus 5.5 base rates, USD per million tokens.
  // https://platform.claude.com/docs/en/models/opus-5-5/overview
  // OpenRouter /api/v1/models agrees for anthropic/claude-opus-5.5 and ~anthropic/claude-opus-latest.
  "claude-opus-latest": [4, 20],
  "claude-opus-5-5": [4, 20],
  "claude-opus-5.5": [4, 20],
  "claude-opus-5": [5, 25],
  "claude-sonnet-5": [2, 10], // was [3, 15] — real price is $2/$10 (verified 2026-09-18)
  "claude-sonnet-4-6": [2, 10], // was [3, 15] — kept in sync with claude-sonnet-5 above
  "claude-sonnet-latest": [2, 10], // was [3, 15] — real price is $2/$10 (verified 2026-09-18)
  "claude-sonnet-5-5": [2, 10], // anthropic/claude-sonnet-5.5, 2026-11-04
  "claude-sonnet-5.5": [2, 10],
  "claude-haiku-4-5": [1, 5], // Haiku 4.5 (historical usage)
  "claude-haiku-4.5": [1, 5],
  // ~anthropic/claude-haiku-latest now targets Haiku 5.5 at $0.10/$0.50 (2026-11-04).
  "claude-haiku-latest": [0.1, 0.5],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-haiku-5.5": [0.1, 0.5],
  "gemini-flash-lite-latest": [0.3, 2.5], // was [0.25, 1.5] — now serves 3.5, not 3.1 (verified 2026-09-18)
  "gemini-3.8-flash": [0.75, 3.75],
  "gemini-flash-latest": [0.75, 3.75],
  // Historical snapshot: while this slug was served it targeted Gemini 4 Argon at $2/$10
  // (was 3.1 Pro at $2/$12). Stored selections under it now resolve to gemini-4-neon.
  "gemini-pro-latest": [2, 10],
  "gemini-4-argon": [2, 10],
  // Gemini class remap (2026-11-21): the going-forward Gemini rows — Hydrogen carries the
  // Flash class, Neon the Pro class. The flash/pro rows above stay as historical price
  // snapshots for records written under those ids; class attribution resolves in the catalog.
  "gemini-4-hydrogen": [1.5, 7.5],
  // ST-4692 follow-up (2026-12-09): Carbon at its Standard-tier price.  OpenRouter's endpoint
  // list for google/gemini-4-carbon prices three Google service tiers, per 1M tokens:  $2/$10
  // Flex, $4/$20 Standard, $7.20/$36 Priority.  The $2/$10 first recorded here (2026-11-29) was
  // the Flex endpoint.  No request asks for a tier and no call records which tier answered it,
  // so an estimate (written only when a call comes back without a billed cost) assumes Standard,
  // the tier the Hydrogen and Neon rows carry.  A billed cost, $0 included, always replaces it.
  "gemini-4-carbon": [4, 20],
  "gemini-4-neon": [3, 15],
  "mistral-large-2512": [0.5, 1.5], // Large 3, deprecated 2026-10-31 (historical usage)
  "mistral-large-4-0": [0.7, 2.1],
  "mistral-large-latest": [0.7, 2.1], // now Mistral Large 4 (mistralai/mistral-large-4-0)
  "mistral-medium-3-5": [1.5, 7.5],
  "mistral-medium-latest": [1.5, 7.5],
  "mistral-small-latest": [0.15, 0.6],
  "deepseek-v4-flash-0731": [0.06, 0.12], // was [0.065, 0.18] — real price is $0.06/$0.12 (verified 2026-09-18)
  // The Flash row now uses ~deepseek/deepseek-flash-latest.  OpenRouter's listed price for that
  // alias row ($0.006 in / $0.50 out) is its cache-read rate, not a list price; the alias targets
  // deepseek/deepseek-v4.1-flash-1017, whose list price is $0.30/$1.20 (2026-11-04).
  "deepseek-v4.1-flash-1017": [0.3, 1.2],
  "deepseek-flash-latest": [0.3, 1.2],
  "deepseek-v4-pro-0813": [0.57816, 1.73448], // was [0.57948, 1.73844] — exact JSON figures (verified 2026-09-18)
  "deepseek-pro-latest": [0.57816, 1.73448], // was [0.57948, 1.73844] — kept in sync with deepseek-v4-pro-0813 above
  "minimax-m3": [0.3, 1.2],
  "minimax-m3.1-flash": [0.15, 0.6],
  "minimax-m4": [0.8, 3.1], // MiniMax-M4 list price, 2026-12-07 ($0.80 in / $3.10 out per 1M)
  "muse-wonder-1.0": [4, 20], // meta/muse-wonder, 2026-11-04
  "muse-wonder": [4, 20],
  // muse-wonder-1.0-contributor / muse-wonder-full-1.0-contributor: deliberately UNPRICED.  They run
  // only through the Code CLI route, whose cost is unknown (not zero); estimateLlmCostUsd returns
  // undefined for them instead of borrowing Wonder's price through the prefix match below.
  "muse-spark-1.3": [1.25, 4.25],
  "muse-spark-1.3-contributor": [0.1, 0.2], // verified 2026-10-12 on OpenRouter and dev.meta.ai pricing
  "muse-glimmer-30b": [0.3, 1.2], // exact meta/muse-glimmer-30b base rate, OpenRouter /models 2026-11-13
  // kimi-latest now pins moonshotai/kimi-k3.1-pro ($2/$10, 2026-11-04).
  "kimi-latest": [2, 10],
  "kimi-k3.1-pro": [2, 10],
  "kimi-k3": [1.95, 10.92], // was [0.3, 1.2] — the old figure was Kimi's cache-HIT input price, not the
  //     real cache-miss rate; real price is $1.95/$10.92 (verified 2026-09-18)

  // --- Retired from the picker 2026-11-04 (RETIRED_LLM_MODEL_CATALOG) ---
  // A stored selection of these is still served, so they keep a live price.
  "gpt-6-astra-pro": [10, 50],
  "gpt-5.6-sol": [4.4, 22], // exact openai/gpt-5.6-sol base rate, OpenRouter /models 2026-11-13
  "gpt-5.6-luna": [0.2, 1.2], // was [1, 6] — real price is $0.20/$1.20 (verified 2026-09-18)

  // --- Retired from the curated catalog 2026-09-18 (model-catalog cleanup) ---
  // Kept ONLY so any historical usage row still recorded under one of these ids still
  // resolves to a cost estimate — do not remove until confirmed no historical usage rows
  // reference them, and do not offer these for new selection (they are no longer in
  // LLM_MODEL_CATALOG). See docs/rollouts/2026-09-18-model-catalog-cleanup.md.
  "gpt-4o": [2.5, 10],
  "gpt-4o-mini": [0.15, 0.6],
  "gpt-5.4-mini": [0.75, 4.5],
  "gpt-mini-latest": [0.75, 4.5],
  "gpt-5.4-nano": [0.2, 1.25],
  "gpt-5.6-terra": [2.5, 15],
  "grok-build-0.1": [1, 2],
  "grok-build-latest": [1, 2],
  "minimax-m2.7": [0.3, 1.2],
  "deepseek-reasoner": [0.55, 2.19],
  "deepseek-r1": [0.55, 2.19],
  "llama-4-maverick": [0.2, 0.696],
  "llama-4-scout": [0.1, 0.3],
  "llama-70b-latest": [0.72, 0.72],
  "llama-3.3-70b-instruct": [0.72, 0.72]
};

/** Conservative default: $15/1M tokens total ($7.50 input, $7.50 output). Env-configurable. */
function defaultModelPricePerM(): [number, number] {
  const v = Number(process.env.LLM_UNPRICED_MODEL_COST_PER_M);
  const perM = Number.isFinite(v) && v > 0 ? v : 15;
  return [perM / 2, perM / 2];
}

function priceForModel(model: string | undefined): [number, number] {
  if (!model) return defaultModelPricePerM();
  // Strip the full OpenRouter routing prefix so price-table bare IDs match outbound model names.
  // Handles three forms:
  //   "gpt-5.4-mini"                → unchanged
  //   "openai/gpt-5.4-mini"         → "gpt-5.4-mini"  (vendor/model)
  //   "openrouter/openai/gpt-5.4-mini" → "gpt-5.4-mini"  (full 3-part OR prefix)
  // Mirrors stripRoutingPrefix() in app/admin/llm-usage/model-merge.ts.
  let m = model.toLowerCase();
  m = m.replace(/^openrouter\//, ""); // strip leading "openrouter/" if present
  const slashIdx = m.indexOf("/");
  if (slashIdx !== -1) m = m.slice(slashIdx + 1); // strip one vendor segment (e.g. "openai/")
  if (MODEL_PRICE_PER_M[m]) return MODEL_PRICE_PER_M[m];
  const canonical = canonicalModelId(model);
  if (canonical && MODEL_PRICE_PER_M[canonical]) return MODEL_PRICE_PER_M[canonical];
  // Prefix match (e.g. dated suffixes like claude-haiku-4-5-20251001).
  // Longest-prefix wins so family aliases cannot shadow a more specific tier snapshot
  // (e.g. gpt-5.6 must not price gpt-5.6-terra-* as Sol).
  const hit = Object.keys(MODEL_PRICE_PER_M)
    .sort((left, right) => right.length - left.length)
    .find((k) => m.startsWith(k));
  return hit ? MODEL_PRICE_PER_M[hit] : defaultModelPricePerM();
}

// Default cache-read estimate is 0.1× input; verified Opus 5.5 identities below use 0.05×.
// Other models keep their existing estimate (not a claim of exact cross-provider cache pricing).
// Anthropic cache WRITES bill at 1.25× input (5-minute ephemeral TTL).
const CACHE_READ_INPUT_MULTIPLIER = 0.1;
const CACHE_WRITE_INPUT_MULTIPLIER = 1.25;

/** Match only verified Opus 5.5 identities, not canonicalModelId's broad Opus
 * family collapse. Older and unknown snapshots must not inherit a new discount.
 * https://platform.claude.com/docs/en/models/opus-5-5/overview (2026-11-13):
 * cache read $0.20 per million / base input $4 per million = 0.05. */
function cacheReadInputMultiplier(model: string | undefined): number {
  const id = model?.trim().toLowerCase().replace(/^openrouter\//, "").replace(/^~/, "").replace(/^anthropic\//, "").replace(/^~/, "");
  // MiniMax-M4 (2026-12-07): cache read $0.05 per million / base input $0.80 per million = 0.0625.
  const bareId = (id ?? "").split("/").pop() ?? "";
  if (bareId === "minimax-m4") return 0.0625;
  // The catalog's unversioned claude-opus alias targets the current 5.5 row.
  // Explicit 5.5 dated snapshots keep the same model rate. Do not use a broad
  // canonical family or numeric price equality: older Opus and Muse Wonder
  // can otherwise inherit this discount without being the verified model.
  return id === "claude-opus-latest" || id === "claude-opus" || /^claude-opus-(?:5-5|5\.5)(?:-\d{8})?$/.test(id ?? "")
    ? 0.05
    : CACHE_READ_INPUT_MULTIPLIER;
}

/** Best-effort cost in USD. Unpriced models fall back to a conservative default
 *  (env LLM_UNPRICED_MODEL_COST_PER_M as a single USD-per-1M-tokens number, split 50/50
 *  between input/output; default 15 → $7.50/$7.50 per 1M). Cache-read tokens use the
 *  model-specific multiplier above; cache-creation tokens retain the existing 1.25×
 *  estimate (5-minute writes, not a complete 1-hour-write price calculation).
 *  Returns undefined only when token counts are both zero/unknown. */
export function estimateLlmCostUsd(
  model: string | undefined,
  promptTokens?: number,
  completionTokens?: number,
  cachedPromptTokens?: number,
  cacheCreationTokens?: number
): number | undefined {
  // Code CLI-only models have no API price: their cost is unknown, never a borrowed estimate.
  if (isCodeCliOnlyModel(model)) return undefined;
  const price = priceForModel(model);
  const inTok = promptTokens ?? 0;
  const outTok = completionTokens ?? 0;
  if (inTok === 0 && outTok === 0) return undefined;
  // Clamp so malformed provider usage (cached > prompt) can never produce a negative cost.
  const cached = Math.min(Math.max(cachedPromptTokens ?? 0, 0), inTok);
  const creation = Math.min(Math.max(cacheCreationTokens ?? 0, 0), inTok - cached);
  const fullRate = inTok - cached - creation;
  const inputCost = (fullRate + cached * cacheReadInputMultiplier(model) + creation * CACHE_WRITE_INPUT_MULTIPLIER) * price[0];
  return (inputCost + outTok * price[1]) / 1_000_000;
}

/** Normalize OpenAI (chat-completions + responses), Anthropic, DeepSeek, and Gemini-compat
 *  usage shapes, including prompt-cache accounting. `promptTokens` is normalized to the FULL
 *  prompt on every provider: OpenAI/DeepSeek report it that way natively, while Anthropic's
 *  `input_tokens` EXCLUDES cache read/creation tokens — those are added back here. */
export function extractLlmUsage(responseJson: unknown): LlmTokenUsage {
  // The provider's response is outside data: every level is read through a runtime guard, so a
  // field of the wrong type reads as absent (ST-4692 Kody review, no unchecked casts).
  const root = recordOrEmpty(responseJson);
  const usage = root.usage;
  if (!usage || typeof usage !== "object") return {};
  const u = recordOrEmpty(usage);
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const details = recordOrEmpty(u.prompt_tokens_details);
  // Cache reads: OpenAI/Gemini-compat nest under prompt_tokens_details; DeepSeek and Anthropic are top-level.
  const cachedPromptTokens = num(details.cached_tokens) ?? num(u.prompt_cache_hit_tokens) ?? num(u.cache_read_input_tokens);
  // Anthropic reports cache writes top-level; OpenRouter nests them under prompt_tokens_details.
  const cacheCreationTokens = num(u.cache_creation_input_tokens) ?? num(details.cache_write_tokens);
  const creationBreakdown = recordOrEmpty(u.cache_creation);
  const cacheCreation1hTokens = num(creationBreakdown.ephemeral_1h_input_tokens);
  const reasoningTokens =
    num(recordOrEmpty(u.completion_tokens_details).reasoning_tokens) ??
    num(recordOrEmpty(u.output_tokens_details).reasoning_tokens);
  const rawModel = root.model;
  const servedModel = typeof rawModel === "string" && rawModel.trim() ? rawModel.trim().slice(0, 160) : undefined;
  const anthropicIn = num(u.input_tokens);
  const promptTokens =
    num(u.prompt_tokens) ??
    // Anthropic: input_tokens excludes cache read/creation — normalize to the full prompt.
    (anthropicIn !== undefined ? anthropicIn + (num(u.cache_read_input_tokens) ?? 0) + (cacheCreationTokens ?? 0) : undefined);
  const completionTokens = num(u.completion_tokens) ?? num(u.output_tokens);
  const totalTokens = num(u.total_tokens) ?? (promptTokens !== undefined || completionTokens !== undefined ? (promptTokens ?? 0) + (completionTokens ?? 0) : undefined);
  // OpenRouter's own billed amount for this generation.  Negative values are nonsense (a refund is
  // not a call cost) so they are dropped rather than allowed to reduce a running total.
  const rawCost = num(u.cost);
  const openRouterCostUsd = rawCost !== undefined && rawCost >= 0 ? rawCost : undefined;
  // ST-4692 BYOK: when OpenRouter routes a call through the owner's OWN provider key
  // (`usage.is_byok === true`), `usage.cost` is only OpenRouter's fee and the provider's real
  // charge arrives separately as `usage.cost_details.upstream_inference_cost`.  Storing the fee
  // alone recorded those calls at or near $0, so the charge is the sum of the two.  Without the
  // BYOK flag the upstream figure is OpenRouter's own cost of serving the call (already inside
  // `usage.cost`), so adding it there would double count: it is left alone.
  const upstreamCostUsd = num(recordOrEmpty(u.cost_details).upstream_inference_cost);
  const byokUpstreamCostUsd = u.is_byok === true && upstreamCostUsd !== undefined && upstreamCostUsd >= 0 ? upstreamCostUsd : undefined;
  const billedCostUsd = byokUpstreamCostUsd !== undefined ? (openRouterCostUsd ?? 0) + byokUpstreamCostUsd : openRouterCostUsd;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(cacheCreation1hTokens !== undefined ? { cacheCreation1hTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(servedModel !== undefined ? { servedModel } : {}),
    ...(billedCostUsd !== undefined ? { billedCostUsd } : {})
  };
}

/**
 * Extracts a provider-generation id from a raw LLM response body, but ONLY when the transport that
 * actually served the call was OpenRouter — every provider's response envelope carries a top-level
 * `id` (OpenAI `chatcmpl-...`, Anthropic `msg_...`, OpenRouter `gen-...`), and only OpenRouter's is
 * useful downstream (the monitor calls `GET /api/v1/generation?id=...` to verify reported cost).
 * Returns `undefined` (never `""`) for any other provider or a malformed/absent id — callers push
 * this straight through as `providerRequestId`.
 */
export function providerRequestIdFromPayload(provider: string, payload: unknown): string | undefined {
  if (provider !== "openrouter") return undefined;
  const id = recordOrEmpty(payload).id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * Maps a served (provider, model) pair onto the catalog family identity used for usage,
 * Results, and price-benchmark history. OpenRouter vendor prefixes become the native family
 * (`google` → `gemini`); the model is always `canonicalModelId` so `google/gemini-3.7-flash`
 * and `gemini-flash-latest` land in the same `gemini-4-hydrogen` bucket (same for every Opus, every Sonnet, …).
 */
export function remapOpenRouterTelemetry(provider: string, model: string): { provider: string; model: string };
export function remapOpenRouterTelemetry(provider: string, model: string | undefined): { provider: string; model: string | undefined };
export function remapOpenRouterTelemetry(provider: string, model: string | undefined): { provider: string; model: string | undefined } {
  const family = model ? canonicalModelId(model) || undefined : undefined;
  if (provider === "openrouter" && model) {
    const slashIdx = model.indexOf("/");
    if (slashIdx !== -1) {
      let p = model.slice(0, slashIdx).replace(/^~/, "");
      if (p === "google") p = "gemini";
      if (p === "mistralai") p = "mistral";
      if (p === "x-ai") p = "xai";
      if (p === "meta-llama") p = "meta";
      if (p === "moonshotai") p = "moonshot";
      return { provider: p, model: family ?? model.slice(slashIdx + 1) };
    }
    return { provider, model: family ?? model };
  }
  return { provider, model: family ?? model };
}

/** A finite, non-negative integer, else null (the column stays NULL). */
function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/** A trimmed, non-empty string capped at 160 chars (the served_model cap), else null. */
function shortText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 160) : null;
}

/** Record one LLM call against a user. Never throws — usage accounting must not break an LLM run. */
export function recordLlmUsage(entry: LlmUsageEntry): void {
  try {
    const canonical = remapOpenRouterTelemetry(entry.provider, entry.model);
    // Keep the transport route in the ledger and telemetry. OpenRouter is
    // the credential/key namespace that actually served the call; the
    // canonical vendor model is only for pricing and model statistics.
    const provider = entry.provider;
    const model = entry.model;
    const usageId = crypto.randomUUID();
    // Sanitize createdAtOverride: only accept a non-empty ISO string.  Anything else falls
    // back to "now" — never trust an arbitrary string to be persisted verbatim.
    const overrideRaw = (entry as { createdAtOverride?: unknown }).createdAtOverride;
    const overrideValid = typeof overrideRaw === "string" && /^\d{4}-\d{2}-\d{2}T/.test(overrideRaw);
    const occurredAt = overrideValid ? (overrideRaw as string) : new Date().toISOString();
    const total =
      entry.promptTokens !== undefined || entry.completionTokens !== undefined ? (entry.promptTokens ?? 0) + (entry.completionTokens ?? 0) : undefined;
    // Money precedence: the transport's OWN billed amount beats our price table.  Only OpenRouter
    // reports one, so the provider gate keeps a stray `usage.cost` on some other provider from
    // silently redefining spend.  A billed 0 is a real answer (a free/promotional model), so the
    // check is `>= 0`, not truthiness.
    const billedCostUsd =
      entry.provider === "openrouter" && typeof entry.billedCostUsd === "number" && Number.isFinite(entry.billedCostUsd) && entry.billedCostUsd >= 0
        ? entry.billedCostUsd
        : undefined;
    const estimatedCostUsd = entry.keyRef === "code-cli" ? undefined : estimateLlmCostUsd(entry.model ?? canonical.model, entry.promptTokens, entry.completionTokens, entry.cachedPromptTokens, entry.cacheCreationTokens);
    const cost = billedCostUsd ?? estimatedCostUsd;
    // Provenance travels with the row so the Usage page can label an estimate as an estimate
    // instead of mixing it into a "billed" total.  Null only when there is no cost at all.
    const costSource: LlmCostSource | null = billedCostUsd !== undefined ? "billed" : estimatedCostUsd !== undefined ? "estimated" : null;
    // Prompt-cache visibility: cachedPromptTokens/cacheCreationTokens persist in llm_usage itself
    // (migration 99 columns, inserted below), so no second lifetime audit row is written per
    // cache-active call — the llm_cache_usage audit row was the pre-migration workaround.
    // Sanitize latency: drop negative or non-finite values so a buggy timer can't poison the
    // stats percentiles.  When omitted entirely the column stays NULL, which the stats
    // aggregator skips (it does NOT count NULL latency toward the latency distribution).
    const latencyMs =
      typeof entry.latencyMs === "number" && Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0
        ? Math.round(entry.latencyMs)
        : null;
    // Status defaults to "success" for legacy callers; explicit callers may stamp error /
    // timeout / canceled.  The CHECK constraint is added by migration #91 — values not in the
    // allowed set are coerced to NULL to keep the row insert valid even if a future caller
    // hands us an unexpected enum value.
    const allowedStatus = new Set(["success", "error", "timeout", "canceled"]);
    const status = entry.status && allowedStatus.has(entry.status) ? entry.status : null;
    // Detail columns (migration #99).  Sanitised like latency: a non-finite or negative figure is
    // dropped to NULL rather than persisted, so a malformed provider block can never poison replay.
    const cachedPromptTokens = nonNegativeInt(entry.cachedPromptTokens);
    const cacheCreationTokens = nonNegativeInt(entry.cacheCreationTokens);
    const cacheCreation1hTokens =
      cacheCreationTokens === null ? null : Math.min(nonNegativeInt(entry.cacheCreation1hTokens) ?? 0, cacheCreationTokens) || null;
    const reasoningTokens = nonNegativeInt(entry.reasoningTokens);
    const servedModel = typeof entry.servedModel === "string" && entry.servedModel.trim() ? entry.servedModel.trim().slice(0, 160) : null;
    const requestCountRaw = nonNegativeInt(entry.requestCount);
    const requestCount = requestCountRaw !== null && requestCountRaw > 1 ? requestCountRaw : null;
    // Decision-join columns (run_id: migration #108, ST-4693; the rest: migration #110, ST-4692).
    // Sanitised like the detail columns above: anything malformed becomes NULL instead of failing
    // the insert (a failed insert here is swallowed below, which would silently lose the whole
    // usage row).  run_id is written once, for late replies (ST-4693) and on-time Green / Red rows
    // (ST-4692) alike.
    const runId = shortText(entry.runId);
    const seat = entry.seat === "green" || entry.seat === "red" ? entry.seat : null;
    const reasoningEffort = shortText(entry.reasoningEffort);
    const attemptIndex = nonNegativeInt(entry.attemptIndex);
    const selectionMode = shortText(entry.selectionMode);
    const providerRequestId = shortText(entry.providerRequestId);
    getDb()
      .prepare(
        `INSERT INTO llm_usage (id, user_id, provider, model, context, key_source, key_ref, connected_account_id, prompt_tokens, completion_tokens, total_tokens, cost_usd, cost_source, latency_ms, status, cached_prompt_tokens, cache_creation_tokens, cache_creation_1h_tokens, reasoning_tokens, served_model, request_count, run_id, seat, reasoning_effort, attempt_index, selection_mode, provider_request_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        usageId,
        entry.userId,
        provider,
        model ?? null,
        entry.context ?? "unknown",
        entry.keySource,
        entry.keyRef ?? null,
        entry.connectedAccountId ?? null,
        entry.promptTokens ?? null,
        entry.completionTokens ?? null,
        total ?? null,
        cost ?? null,
        costSource,
        latencyMs,
        status,
        cachedPromptTokens,
        cacheCreationTokens,
        cacheCreation1hTokens,
        reasoningTokens,
        servedModel,
        requestCount,
        runId,
        seat,
        reasoningEffort,
        attemptIndex,
        selectionMode,
        providerRequestId,
        occurredAt
      );
    setGenAiUsageOnActiveSpan({
      provider,
      model,
      promptTokens: entry.promptTokens,
      completionTokens: entry.completionTokens
    });
    // Fire-and-forget forward to the API Usage Monitor (no-op unless configured; never throws).
    pushLlmUsage({
      sourceEventId: usageId,
      occurredAt,
      provider,
      model,
      context: entry.context,
      userId: entry.userId,
      keySource: entry.keySource,
      keyRef: entry.keyRef,
      promptTokens: entry.promptTokens,
      completionTokens: entry.completionTokens,
      totalTokens: total,
      costUsd: cost,
      costSource,
      providerRequestId: entry.providerRequestId,
      cachedPromptTokens: cachedPromptTokens ?? undefined,
      cacheCreationTokens: cacheCreationTokens ?? undefined,
      cacheCreation1hTokens: cacheCreation1hTokens ?? undefined,
      reasoningTokens: reasoningTokens ?? undefined,
      servedModel: servedModel ?? undefined,
      latencyMs: latencyMs ?? undefined,
      status: status ?? undefined,
      requestCount: requestCount ?? undefined,
    });
  } catch {
    /* ledger is best-effort; never break the caller */
  }
}

export interface LlmUsageRow {
  userId: string;
  provider: string;
  /** LLM model name; null for rows recorded before model tracking. */
  model: string | null;
  /** Where in the app this call originated (chat, strategy, red-team, etc.). */
  context: string | null;
  keySource: LlmKeySource;
  /** Per-attached-key fingerprint (see keyFingerprint); null for legacy rows without one. */
  keyRef: string | null;
  /** Connected account this usage is attributed to; null for unattributed / account-less rows. */
  connectedAccountId: string | null;
  /** Broker of the attributed account (via join to connected_accounts); null when unattributed
   *  or the account has since been deleted. */
  broker: string | null;
  /** 'paper' | 'live' of the attributed account; null when unattributed. */
  environment: string | null;
  /** Human label of the attributed account; null when unattributed. */
  accountLabel: string | null;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Calls whose total_tokens column was non-NULL (token telemetry present). */
  callsWithTokens: number;
  /** Total spend for the group.  This is the SUM of `billedCostUsd` and `estimatedCostUsd`, so it
   *  is only fully authoritative when `estimatedCalls === 0` — surfaces that show it must say so
   *  rather than presenting a mixed figure as billed truth. */
  costUsd: number;
  /** Portion of `costUsd` that came from the transport's own `usage.cost` (OpenRouter). */
  billedCostUsd: number;
  /** Portion of `costUsd` derived from the hand-maintained price table.  Legacy rows written
   *  before cost provenance existed count here — they were estimates. */
  estimatedCostUsd: number;
  /** Calls whose cost is the transport's billed amount. */
  billedCalls: number;
  /** Calls whose cost is a price-table estimate (including pre-provenance legacy rows). */
  estimatedCalls: number;
}

/**
 * Aggregate usage grouped by (userId, provider, keySource, keyRef) — so usage/cost is measured per
 * ATTACHED KEY, not just per source. `sinceIso` bounds the window. `operatorFundedOnly` returns only
 * rows where a NON-`local` tenant spent on the operator key — the figure the operator most cares
 * about while the failover is enabled.
 */
export function getLlmUsageSummary(opts: {
  sinceIso?: string;
  operatorFundedOnly?: boolean;
  userId?: string;
  /** Filter to a single connected account. */
  connectedAccountId?: string;
  /** Filter to a broker (e.g. "alpaca", "robinhood") — matched via join to connected_accounts. */
  broker?: string;
} = {}): LlmUsageRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.sinceIso) {
    where.push("lu.created_at >= ?");
    params.push(opts.sinceIso);
  }
  if (opts.userId) {
    where.push("lu.user_id = ?");
    params.push(opts.userId);
  }
  if (opts.connectedAccountId) {
    where.push("lu.connected_account_id = ?");
    params.push(opts.connectedAccountId);
  }
  if (opts.broker) {
    where.push("ca.broker = ?");
    params.push(opts.broker);
  }
  if (opts.operatorFundedOnly) {
    where.push("lu.key_source = 'operator'");
    where.push("lu.user_id != 'local'");
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  // LEFT JOIN so unattributed rows (null connected_account_id) and rows whose account was since
  // deleted still appear (broker/environment/label come back null → "unattributed" in the UI).
  const rows = getDb()
    .prepare(
      `SELECT lu.user_id, lu.provider, lu.model, lu.context, lu.key_source, lu.key_ref,
              lu.connected_account_id,
              ca.broker AS broker, ca.environment AS environment, ca.label AS account_label,
              COUNT(*) AS calls,
              COALESCE(SUM(lu.prompt_tokens),0) AS prompt_tokens,
              COALESCE(SUM(lu.completion_tokens),0) AS completion_tokens,
              COALESCE(SUM(lu.total_tokens),0) AS total_tokens,
              COALESCE(SUM(CASE WHEN lu.total_tokens IS NOT NULL THEN 1 ELSE 0 END),0) AS calls_with_tokens,
              COALESCE(SUM(lu.cost_usd),0) AS cost_usd,
              -- Cost provenance split.  Rows written before the cost_source column existed have
              -- NULL there and were estimates, so "not billed" is the honest bucket for them.
              COALESCE(SUM(CASE WHEN lu.cost_source = 'billed' THEN lu.cost_usd ELSE 0 END),0) AS billed_cost_usd,
              COALESCE(SUM(CASE WHEN lu.cost_source = 'billed' THEN 0 ELSE COALESCE(lu.cost_usd,0) END),0) AS estimated_cost_usd,
              COALESCE(SUM(CASE WHEN lu.cost_source = 'billed' THEN 1 ELSE 0 END),0) AS billed_calls,
              COALESCE(SUM(CASE WHEN lu.cost_source = 'billed' THEN 0 ELSE 1 END),0) AS estimated_calls
       FROM llm_usage lu
       LEFT JOIN connected_accounts ca ON ca.id = lu.connected_account_id
       ${clause}
       GROUP BY lu.user_id, lu.provider, lu.model, lu.context, lu.key_source, lu.key_ref,
                lu.connected_account_id, ca.broker, ca.environment, ca.label
       ORDER BY cost_usd DESC, calls DESC`
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    userId: String(r.user_id),
    provider: String(r.provider),
    model: r.model == null ? null : String(r.model),
    context: r.context == null ? null : String(r.context),
    keySource: r.key_source as LlmKeySource,
    keyRef: r.key_ref == null ? null : String(r.key_ref),
    connectedAccountId: r.connected_account_id == null ? null : String(r.connected_account_id),
    broker: r.broker == null ? null : String(r.broker),
    environment: r.environment == null ? null : String(r.environment),
    accountLabel: r.account_label == null ? null : String(r.account_label),
    calls: Number(r.calls),
    promptTokens: Number(r.prompt_tokens),
    completionTokens: Number(r.completion_tokens),
    totalTokens: Number(r.total_tokens),
    callsWithTokens: Number(r.calls_with_tokens ?? 0),
    costUsd: Number(r.cost_usd),
    billedCostUsd: Number(r.billed_cost_usd ?? 0),
    estimatedCostUsd: Number(r.estimated_cost_usd ?? 0),
    billedCalls: Number(r.billed_calls ?? 0),
    estimatedCalls: Number(r.estimated_calls ?? 0)
  }));
}

/** Strategy-loop llm_usage contexts that are spend of a Green or Red Team seat inside a run. */
export const STRATEGY_RUN_USAGE_CONTEXTS = ["strategy", "strategy-late", "strategy-bear", "red-team", "red-team-late"] as const;

/** One (run, model, context) spend row from {@link getLlmUsageByStrategyRun}. */
export interface LlmUsageRunRow {
  runId: string;
  model: string | null;
  context: string;
  calls: number;
  costUsd: number;
}

/**
 * Green / Red Team spend grouped per strategy run (ST-4693, the model pickers' average cost per
 * run).  A row stamped with the run that issued it (`run_id`:  late replies since ST-4693, every
 * Green / Red row since ST-4692) belongs to that run, so a late reply that lands after the next run
 * on the account started is still charged to the run that made the call.  Every other row (rows
 * written before the column existed, and any row with no run id) is owned by exactly one run:
 * the latest run on the same user and connected account (null matches null) that started at or
 * before the row.  Either way, a row written after its run finished counts only when it is a late
 * reply ("strategy-late", "red-team-late"), which is metered when the abandoned reply lands,
 * normally after the run finished.  Other rows outside the run's window (a manual Red Team retry
 * between runs, even though it names the run that made the proposal) are not part of a run's
 * cost.  One owner per row means a run left open by a crash never claims
 * the spend of the runs that follow it.  A failed call that cost nothing (the seat then failed
 * over to another model) is left out, so it never counts as a run that model served.
 *
 * Two indexed range reads (strategy_runs by user + start, llm_usage by user + created_at) and an
 * in-memory sweep, so the cost stays linear in the user's strategy spend rows.
 */
export function getLlmUsageByStrategyRun<T extends boolean = false>(opts: {
  userId: string;
  sinceIso?: string;
  connectedAccountId?: string;
  includeReceiptDetails?: T;
}): (T extends true ? LlmUsageRunRow & RunModelUsageReceipt : LlmUsageRunRow)[];
export function getLlmUsageByStrategyRun(opts: {
  userId: string;
  sinceIso?: string;
  connectedAccountId?: string;
  includeReceiptDetails?: boolean;
}): LlmUsageRunRow[] {
  const db = getDb();
  const runParams: unknown[] = [opts.userId];
  let since = "";
  if (opts.sinceIso) {
    since = " AND started_at >= ?";
    runParams.push(opts.sinceIso);
  }
  const accountScope = opts.connectedAccountId !== undefined ? " AND connected_account_id = ?" : "";
  if (opts.connectedAccountId !== undefined) runParams.push(opts.connectedAccountId);
  const runs = db
    .prepare(`SELECT id, connected_account_id, started_at, finished_at FROM strategy_runs WHERE user_id = ?${since}${accountScope} ORDER BY started_at`)
    .all(...runParams) as Array<{ id: string; connected_account_id: string | null; started_at: string; finished_at: string | null }>;
  if (runs.length === 0) return [];

  const contexts = STRATEGY_RUN_USAGE_CONTEXTS;
  const usage = db
    .prepare(
      `SELECT model, context, connected_account_id, cost_usd, run_id, created_at${opts.includeReceiptDetails ? ", served_model, status, total_tokens" : ""}
       FROM llm_usage
       WHERE user_id = ? AND created_at >= ?${accountScope} AND context IN (${contexts.map(() => "?").join(",")})
         AND NOT (COALESCE(status,'') IN ('error','timeout','canceled') AND COALESCE(cost_usd,0) = 0)`
    )
    .all(opts.userId, runs[0].started_at, ...(opts.connectedAccountId !== undefined ? [opts.connectedAccountId] : []), ...contexts) as Array<{
    model: string | null;
    served_model?: string | null;
    status?: string | null;
    total_tokens?: number | null;
    context: string;
    connected_account_id: string | null;
    cost_usd: number | null;
    run_id: string | null;
    created_at: string;
  }>;

  // Runs per account, already in start order.  "\u0000" keys the no-account runs so they can
  // never collide with a real account id.
  const accountKey = (id: string | null) => id ?? "\u0000";
  const runsByAccount = new Map<string, typeof runs>();
  for (const run of runs) {
    const k = accountKey(run.connected_account_id);
    const list = runsByAccount.get(k);
    if (list) list.push(run);
    else runsByAccount.set(k, [run]);
  }

  const out = new Map<string, LlmUsageRunRow & Partial<RunModelUsageReceipt>>();
  const add = (runIdKey: string, row: (typeof usage)[number]) => {
    const details = opts.includeReceiptDetails ? JSON.stringify([row.served_model ?? null, row.status ?? null]) : "";
    const k = `${runIdKey}\u0000${row.model ?? ""}\u0000${row.context}\u0000${details}`;
    const bucket = out.get(k) ?? { runId: runIdKey, model: row.model, context: row.context, calls: 0, costUsd: 0 };
    // A call's cost is on record when it is a finite, non-negative amount, except $0 with tokens
    // above zero (ST-4692 lead decision D9: a call routed through the owner's own provider key
    // stored at OpenRouter's fee only, or a Code CLI call), which is a cost NOT on record, so a
    // receipt reads "partial cost" and the picker shows no average rather than summing it as $0.
    // `total_tokens` is read only with the receipt details; without them priced only decides what
    // is added to costUsd, and a $0 row adds nothing either way.
    const priced =
      typeof row.cost_usd === "number" &&
      Number.isFinite(row.cost_usd) &&
      row.cost_usd >= 0 &&
      !(row.cost_usd === 0 && typeof row.total_tokens === "number" && row.total_tokens > 0);
    if (opts.includeReceiptDetails) {
      bucket.servedModel = row.served_model ?? null;
      bucket.status = row.status ?? null;
      bucket.pricedCalls = (bucket.pricedCalls ?? 0) + (priced ? 1 : 0);
    }
    bucket.calls += 1;
    if (priced) bucket.costUsd += row.cost_usd!;
    out.set(k, bucket);
  };
  const runById = new Map(runs.map((run) => [run.id, run]));
  for (const row of usage) {
    // A row that names its run is that run's spend.  Only a run of this user on the row's own
    // account counts, so a stray id can never move spend between accounts.  A named run outside
    // the window (started before `sinceIso`) keeps its row out rather than letting the time rule
    // hand it to a later run.
    // Since ST-4692 every Green / Red row carries its run id, not only late replies, and a manual
    // Red Team retry from the proposal page carries the id of the run that made the proposal.  So
    // the finish rule below applies here too:  a named row written after its run finished counts
    // only when it is a late reply.  Anything else (that manual retry) is spend outside any run
    // and stays out, as documented above, instead of being charged to the run it names.
    if (row.run_id) {
      const tagged = runById.get(row.run_id);
      if (!tagged) continue;
      if (accountKey(tagged.connected_account_id) === accountKey(row.connected_account_id)) {
        const lateReply = row.context === "strategy-late" || row.context === "red-team-late";
        if (tagged.finished_at && row.created_at > tagged.finished_at && !lateReply) continue;
        add(tagged.id, row);
        continue;
      }
    }
    const list = runsByAccount.get(accountKey(row.connected_account_id));
    if (!list) continue;
    // Owner = the latest run on this account that started at or before the row.
    let lo = 0;
    let hi = list.length - 1;
    let owner = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].started_at <= row.created_at) {
        owner = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (owner < 0) continue;
    const run = list[owner];
    const late = row.context === "strategy-late" || row.context === "red-team-late";
    if (run.finished_at && row.created_at > run.finished_at && !late) continue;
    add(run.id, row);
  }
  return [...out.values()];
}

export interface KeyDescriptor {
  /** Irreversible, non-secret short fingerprint (first 8 hex chars of SHA-256(key)) — safe to ship
   *  to the client. NEVER a prefix/suffix of the raw key: Connections promises a key is never
   *  displayed again once stored, and this must hold for the usage/admin surfaces too. */
  fingerprint: string;
  /** Human label, e.g. "operator (openai)", "u_abc (anthropic)", "operator env (openai)". */
  label: string;
}

/**
 * A short, irreversible display fingerprint for a raw API key: the first 8 hex chars of
 * SHA-256(key). Distinct from `keyFingerprint` in db-api-keys.ts (16 hex chars, used as the
 * usage-ledger's `key_ref` grouping key) — this one exists purely so a human can recognize "is
 * this the same key" in the UI without ever reconstructing or partially exposing the secret.
 */
export function displayKeyFingerprint(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey).digest("hex").slice(0, 8);
}

/** Produce a display-safe masked representation of a raw API key. Delegates to the canonical
 *  `maskApiKeyPreview` (db-api-keys.ts) — the same mask the Connections page shows — and degrades to
 *  a head-only form for a key too short to elide, since this descriptor always needs a string.
 *  Usage/admin descriptors use `displayKeyFingerprint` instead; this remains for Connections-style
 *  previews and tests that share the same mask helper. */
export function maskApiKey(rawKey: string): string {
  return maskApiKeyPreview(rawKey) ?? `${rawKey.slice(0, 4)}...`;
}

/**
 * Resolve a non-secret, human-readable descriptor (fingerprint + label) for a usage row's opaque
 * `keyRef`, by matching the fingerprint against the LIVE key stores. Returns undefined once the key
 * is detached — the ledger keeps the fingerprint, but a friendly label is only available while the
 * key is still attached. Never returns any prefix/suffix of the raw key.
 */
export function describeUsageKey(row: { keyRef: string | null; userId: string; provider: string }): KeyDescriptor | undefined {
  if (!row.keyRef) return undefined;
  // The user's own stored key (for `local` this is the migrated operator key).
  const own = getUserApiKey(row.userId, row.provider)?.apiKey;
  if (own && keyFingerprint(own) === row.keyRef) {
    const label = row.userId === LOCAL_USER ? `primary user (${row.provider})` : `${row.userId} (${row.provider})`;
    return { fingerprint: displayKeyFingerprint(own), label };
  }
  // The operator's server failover key (stored for LOCAL_USER or in process.env).
  const localOpKey = getUserApiKey(LOCAL_USER, row.provider)?.apiKey;
  if (localOpKey && localOpKey !== DELETED_KEY_TOMBSTONE && keyFingerprint(localOpKey) === row.keyRef) {
    return { fingerprint: displayKeyFingerprint(localOpKey), label: `server failover (${row.provider})` };
  }
  const envVar = apiKeyEnvVarForService(row.provider);
  const envKey = envVar ? process.env[envVar]?.trim() : undefined;
  if (envKey && keyFingerprint(envKey) === row.keyRef) {
    return { fingerprint: displayKeyFingerprint(envKey), label: `server failover (${row.provider})` };
  }
  return undefined;
}
