import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { resolveLlmCredential } from "@/lib/db";
import { LLM_MODEL_CATALOG } from "@/lib/llm-model-catalog";
import { strategyModelCapability } from "@/lib/llm-provider";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/chat/providers — per-provider key availability for the Assistant model picker.
 * Returns ONLY booleans (never the key) so the dropdown can mark a provider whose key isn't
 * resolvable for this user. "Resolvable" uses resolveLlmCredential — the same check llmForModel
 * makes to decide real-vs-mock — so a provider shows available whenever the app can actually serve
 * it for this user. No distinction is drawn here between a user's own key and any other resolved key.
 *
 * Includes "openrouter": llmForModel now routes EVERY model through an OpenRouter key first
 * (same universal-routing precedence resolveLlmEndpoint already uses for the strategy engine —
 * see llm-provider.ts). Without this row, an owner with only an OpenRouter key attached saw every
 * Coach model reported as "no key" even though the same model already worked in the strategy
 * engine (review finding llm-12). Also includes "meta" (llama-family models) — omitted before for
 * the same reason: chatProviderForModel had no llama mapping, so the UI could never have reported
 * status for it correctly anyway.
 */
export async function GET(request: Request) {
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const services = ["openai", "anthropic", "xai", "gemini", "mistral", "deepseek", "meta", "moonshot", "minimax", "openrouter"] as const;
  const providers: Record<string, boolean> = {};
  for (const service of services) {
    providers[service] = Boolean(resolveLlmCredential(service, userId).key);
    // Glimmer is OpenRouter-only (and Muse is OpenRouter by default), so an OpenRouter key also makes "meta" available.
    if (service === "meta" && !providers[service]) providers[service] = Boolean(resolveLlmCredential("openrouter", userId).key);
  }
  // ST-4723: the shared per-model capability map (display slug -> "available" | "unverified" |
  // "unknown") from the ONE read-only registry the mobile strategy-models payload serves, so the
  // web Strategy picker and the phone render the same state.  Additive: existing consumers parse
  // only the `providers` booleans and ignore this key.
  const capabilities: Record<string, string> = {};
  for (const row of LLM_MODEL_CATALOG) {
    capabilities[row.displaySlug] = strategyModelCapability(row.displaySlug, userId);
  }
  return NextResponse.json({ providers, capabilities });
}
