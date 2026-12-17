/** Which models this account holds a key for, as far as the Strategy page can tell (ST-4692, owner
 *  ruling 7, Dec 2, 2026: the screen note that predicts which chosen models a run can use decides
 *  "can run" from keys and routes, never from the offered catalog).
 *
 *  Source: GET /api/chat/providers, which answers one boolean per provider from the same credential
 *  check a model call makes (`resolveLlmCredential`, src/lib/db-api-keys.ts).  That check already
 *  counts a Meta or MiniMax provider routed through the server's Code CLI as available.  The page
 *  never sees a key, only these booleans.
 *
 *  The strategy run resolves a model in this order (`resolveLlmEndpoint`, src/lib/llm-provider.ts):
 *  the Code CLI route, Meta's own API, then an OpenRouter key, then the model's own provider key.  So
 *  a model surely has NO key only when the OpenRouter key and its own provider's key both do not
 *  resolve.  Anything this page cannot decide (an unknown provider, a status that did not load) is
 *  "unknown" and never marked; the run itself checks keys and routes and records every model it
 *  skips, with why.  Pure except the hook. */

import { useEffect, useState } from "react";
import { isRecord } from "@/lib/is-record";
import { catalogEntryFor, type ModelCapability } from "@/lib/llm-model-catalog";
import { setMemberModelId } from "@/lib/model-rotation-selection";
import { knownProviderForModel } from "./models";

/** One boolean per provider service ("openai", "anthropic", ..., "openrouter"). */
export type LlmProviderKeyStatus = Partial<Record<string, boolean>>;

export type StrategyModelKeyState = "has-key" | "no-key" | "unknown";

/** The shared per-model capability state, indexed by display slug (ST-4723).  The SAME values the
 *  mobile strategy-models payload serves; both surfaces render them identically: "available"
 *  normal, "unverified" explicit-but-flagged and still selectable, "unknown" shown as unknown and
 *  never as verified. */
export type ModelCapabilityIndex = Readonly<Record<string, ModelCapability>>;

/** Narrow /api/chat/providers' `capabilities` block; null when it is not that shape (an older
 *  server sends none, and the pickers then show no capability mark — exactly today's render). */
export function parseModelCapabilities(body: unknown): ModelCapabilityIndex | null {
  if (!isRecord(body) || !isRecord(body.capabilities)) return null;
  const out: Record<string, ModelCapability> = {};
  for (const [model, value] of Object.entries(body.capabilities)) {
    if (value === "available" || value === "unverified" || value === "unknown") out[model] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Whether a model (a plain id, or a list entry with the hand-typed marker) has a key that can
 *  serve it for this account.  "unknown" whenever the page cannot decide. */
export function strategyModelKeyState(model: string, providers: LlmProviderKeyStatus | null | undefined): StrategyModelKeyState {
  const id = setMemberModelId(model);
  if (!id || !providers || providers.openrouter === undefined) return "unknown";
  if (providers.openrouter === true) return "has-key";
  const family = knownProviderForModel(id);
  if (!family) return "unknown";
  const own = providers[family];
  if (own === undefined) return "unknown";
  // A model the catalog offers only through OpenRouter needs that key, except a Meta or MiniMax
  // model the server's Code CLI route may serve (its provider then reads as available).
  if (catalogEntryFor(id)?.openRouterOnly === true && family !== "meta" && family !== "minimax") return "no-key";
  return own ? "has-key" : "no-key";
}

/** True when the page knows `model` has no key (never true while the status is unknown). */
export function modelHasNoKey(model: string, providers: LlmProviderKeyStatus | null | undefined): boolean {
  return strategyModelKeyState(model, providers) === "no-key";
}

/** The short parenthetical mark for a capability state — the SAME words the iPhone shows next to
 *  the same model (ST-4723: render it identically on web and phone).  Undefined for "available"
 *  and for a server that sent no capability (an older server keeps today's render exactly). */
export function capabilityMark(capability: ModelCapability | undefined): string | undefined {
  if (capability === "unverified") return "(unverified)";
  if (capability === "unknown") return "(capability unknown)";
  return undefined;
}

/** Narrow an unknown /api/chat/providers body to its booleans; null when it is not that shape. */
export function parseProviderKeyStatus(body: unknown): LlmProviderKeyStatus | null {
  // A response body: runtime guards, never a cast.
  const providers = isRecord(body) ? body.providers : undefined;
  if (!isRecord(providers)) return null;
  const out: LlmProviderKeyStatus = {};
  for (const [service, value] of Object.entries(providers)) {
    if (typeof value === "boolean") out[service] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Load the provider key booleans (and the shared per-model capability map) once per page.
 *  `failed` is true when they could not be read, so the page can say it could not tell (never
 *  silently treat it as "every model has a key"). */
export function useLlmProviderKeyStatus(): { providers: LlmProviderKeyStatus | null; capabilities: ModelCapabilityIndex | null; loading: boolean; failed: boolean } {
  const [state, setState] = useState<{ providers: LlmProviderKeyStatus | null; capabilities: ModelCapabilityIndex | null; loading: boolean; failed: boolean }>({
    providers: null,
    capabilities: null,
    loading: true,
    failed: false
  });
  useEffect(() => {
    const ac = new AbortController();
    fetch("/api/chat/providers", { signal: ac.signal, cache: "no-store" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((raw: unknown) => {
        const providers = parseProviderKeyStatus(raw);
        const capabilities = parseModelCapabilities(raw);
        setState({ providers, capabilities, loading: false, failed: providers === null });
      })
      .catch(() => {
        if (!ac.signal.aborted) setState({ providers: null, capabilities: null, loading: false, failed: true });
      });
    return () => ac.abort();
  }, []);
  return state;
}
