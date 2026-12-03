// Picker types + groups derived from the canonical three-column catalog
// (`src/lib/llm-model-catalog.ts`).  Persisted values are display slugs only.

import {
  CATALOG_DISPLAY_SLUGS,
  LLM_MODEL_CATALOG,
  type CatalogProviderId
} from "@/lib/llm-model-catalog";
import { MODEL_CLASS_PROVIDER_LABELS, MODEL_CLASS_PROVIDER_ORDER } from "@/lib/model-classes";

export type PickerProviderId =
  | CatalogProviderId
  | "openrouter"
  | "offline";

export interface ModelOption {
  value: string;
  label: string;
  tier: "" | "$" | "$$" | "$$$";
}

export interface ModelGroup {
  provider: PickerProviderId;
  label: string;
  options: ModelOption[];
}

export const CUSTOM_MODEL_ID_SEED = "custom-model-id";

/**
 * Sentinel model id meaning "rotate through all eligible curated models — a different one each
 * run" (comparative-measurement option for accruing attributed history across models on any real
 * broker account). Persisted as-is on policy.llmModel / policy.redTeamLlmModel; the strategy
 * run substitutes a concrete pick at run start (src/lib/model-rotation.ts — models with no
 * resolvable provider key are skipped; how the draw is weighted is the seat's rotation mode,
 * TradingPolicy.llmRotationMode / redTeamRotationMode, ST-4692). Keep the literal in sync with
 * LLM_MODEL_ROTATION_SENTINEL in src/lib/llm-request.ts.
 */
export const ROTATE_ALL_MODELS_ID = "__rotate__";

// ST-4692: the provider order and labels live in src/lib/model-classes.ts (src/lib cannot import
// from app/), so the picker and the class views can never drift into two different groupings.
export const CURATED_LLM_MODEL_GROUPS: ModelGroup[] = MODEL_CLASS_PROVIDER_ORDER.map((provider) => ({
  provider,
  label: MODEL_CLASS_PROVIDER_LABELS[provider],
  options: LLM_MODEL_CATALOG.filter((row) => row.provider === provider).map((row) => ({
    value: row.displaySlug,
    label: row.label,
    tier: row.tier
  }))
}));

export const CURATED_LLM_MODEL_IDS = [...CATALOG_DISPLAY_SLUGS];

export const CHAT_MODEL_GROUPS: ModelGroup[] = [
  ...CURATED_LLM_MODEL_GROUPS,
  {
    provider: "openrouter",
    label: "Other",
    options: [{ value: "custom", label: "Custom Model ID...", tier: "" }]
  }
];
