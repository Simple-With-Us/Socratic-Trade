// Hard gate for the two LLM-driven user actions. When a user has NO resolvable LLM credential
// (neither their own per-user key nor the operator-funded failover — see userHasAnyLlmCredential),
// the app must ERROR with a clear, actionable message instead of silently degrading to a rule-based
// stub. Everything else (dashboard, market scan, watchlist/policy/account config, Test-mode
// simulation) keeps working keyless. This module is PURE (no node/server imports) so the messages and
// type guard are safe to import from both client components and server libs/routes.

/** Clear, action-oriented copy shown when the gated action is the strategy session ("Run once" / decide). */
export const LLM_REQUIRED_STRATEGY_MESSAGE = "Connect an LLM provider in Settings to run a strategy session.";

/** Clear, action-oriented copy shown when the gated action is chat. */
export const LLM_REQUIRED_CHAT_MESSAGE = "Connect an LLM provider in Settings to chat.";

/**
 * Shown when a strategy session is attempted with either team model unchosen. NO MODEL DEFAULTS
 * (owner directive 2026-07-07): both the Green (strategist) and Red (reviewer) models must be
 * explicitly chosen on the Strategy page — the strategy never invents one, so it fails closed
 * with this actionable message instead of sending an empty-model request.
 */
export const LLM_MODEL_REQUIRED_STRATEGY_MESSAGE =
  "Choose both the Green Team (strategist) and Red Team (reviewer) models under Strategy → Models to run a strategy session.";

/**
 * Shown when the Green Team seat is on Model Set (it holds the sentinel "__rotate__") but no
 * provider credential resolves for any model it may draw from, so it has nothing concrete to
 * serve (eligibleRotationPool is empty).  A non-empty stored set with nothing servable is refused
 * earlier with the set's own receipt (modelSetUnservableBeforeRun), so this is mostly the seat
 * that draws from every offered model.  Distinct from LLM_MODEL_REQUIRED_STRATEGY_MESSAGE: the
 * model CHOICE is made; it's the provider KEYS that are missing.  ST-4692 review (ui-copy-intent-14):
 * the screens say Model Set, not rotation.  `\u00A0 ` is the owner's sentence gap.
 */
export const LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE =
  "The Green Model(s) are set to every offered model, but no provider key resolves for any of them, so the Green Team has no model to run.\u00A0 Add a provider key under Connections → API keys, or choose the Green Model(s) under Strategy → Models, to run a strategy session.";

/** Shown only when a team drawing from every offered model still has nothing to serve after
 *  fail-open — a /models/user timeout, empty list, or alias miss must not claim models are missing
 *  from the account.  CHANGED (ST-4692 repair S7/web-3; owner rulings 3 and 4, Dec 2, 2026): the
 *  Strategy page no longer has a "Single Model | Model Set" switch and never says Model Set, so both
 *  sentences name the "Green Model(s)" field.  The Run Once sheet shows them word for word. */
export const LLM_ROTATION_AVAILABILITY_UNAVAILABLE_STRATEGY_MESSAGE =
  "The Green Model(s) are set to every offered model, and the check of which models are ready did not finish.\u00A0 Try again shortly, or choose the Green Model(s) under Strategy → Models.";

/**
 * Thrown deep in the strategy path (the old silent no-key fallback site) so the no-LLM-credential
 * state surfaces as a real failure rather than a fabricated rule-based proposal. The API/UI layers
 * also pre-check with userHasAnyLlmCredential and 4xx early; this is the defense-in-depth backstop.
 */
export class LlmCredentialRequiredError extends Error {
  readonly code = "llm_credential_required";
  constructor(message: string = LLM_REQUIRED_STRATEGY_MESSAGE) {
    super(message);
    this.name = "LlmCredentialRequiredError";
  }
}
