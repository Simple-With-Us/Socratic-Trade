// Model class registry (ST-4692).
//
// Owner intent: a model CLASS is a stable family that can evolve or be renamed over time
// (Gemini Flash became Hydrogen; Gemini Pro became Argon, then Carbon and Neon) and a class
// statistic must "include all previous stats within the same or the similar matched prior
// classes/models".  This module is the ONE taxonomy for that: every model id ever seen (catalog
// display slug, OpenRouter wire slug, dated snapshot, retired row, long-gone historical id)
// resolves to exactly one class id.
//
// What this module deliberately does NOT do:
//   - It never merges per-model numbers.  A model's own row stays strictly its own (owner ruling
//     2026-11-04); class rows are an additional layer that sums members and shows the breakdown.
//   - It never mixes classes.  Flash, Flash Lite and Pro are three classes; Sol, Terra, Luna and
//     Astra are four.
//
// Class ids are the catalog `lineage` strings.  They name the family, never the current model's
// codename, so the id survives a rename ("google-flash", not "google-hydrogen").

import {
  LLM_MODEL_CATALOG,
  MODEL_CLASS_LABELS,
  RETIRED_LLM_MODEL_CATALOG,
  catalogEntryFor,
  modelClassLabel,
  type CatalogProviderId
} from "./llm-model-catalog";
import { canonicalModelId } from "./model-identity";

export { MODEL_CLASS_LABELS };

export interface ModelClassInfo {
  /** Stable class id, e.g. "google-pro", "openai-sol", "unclassified:<canonical model id>". */
  id: string;
  /** "Gemini Pro", "GPT Sol", "Claude Sonnet", ... */
  label: string;
  /** CatalogProviderId, or "other" for a class this registry does not know. */
  provider: string;
  /** "Google", "OpenAI", ... */
  providerLabel: string;
  /** Offered display slugs in this class, in catalog order (0..n; google-pro has Carbon + Neon). */
  current: string[];
  /** Every known canonical model id in the class: current first, then retired catalog rows, then
   *  historical ids that never had (or no longer have) a catalog row. */
  members: string[];
  /** True when no offered model carries the class any more (`current` is empty). */
  retiredClass: boolean;
}

/** Prefix of the class id given to a model no rule can place.  Each such model is its own
 *  one-member class, so its numbers are never silently folded into a real class. */
export const UNCLASSIFIED_CLASS_PREFIX = "unclassified:";

export type ModelClassProviderId = CatalogProviderId | "other";

/** THE provider order and labels: the model picker (app/ui/llm-model-catalog.ts) builds its
 *  groups from these two constants, so class views group exactly the way the picker does.  They
 *  live here because src/lib must not import from app/.  A new provider is added here once. */
export const MODEL_CLASS_PROVIDER_ORDER: readonly CatalogProviderId[] = [
  "openai",
  "anthropic",
  "xai",
  "gemini",
  "mistral",
  "moonshot",
  "minimax",
  "deepseek",
  "meta"
];

export const MODEL_CLASS_PROVIDER_LABELS: Readonly<Record<ModelClassProviderId, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  xai: "xAI",
  gemini: "Google",
  mistral: "Mistral",
  moonshot: "Moonshot AI (Kimi)",
  minimax: "MiniMax",
  deepseek: "DeepSeek",
  // Was "Meta (via OpenRouter)" — every catalog model is served over OpenRouter whenever an
  // OpenRouter credential is configured (src/lib/llm-provider.ts resolveLlmEndpoint), so
  // singling out Meta implied a routing distinction that does not exist. See
  // docs/rollouts/2026-09-18-model-catalog-cleanup.md.
  meta: "Meta",
  other: "Other"
};

/**
 * Explicit membership for ids that have real history in production but no catalog row.
 *
 * Exact generations sit in their own class (gpt-5.5 was the Sol-tier model before the class
 * names existed; gpt-5.6-terra is Terra).  The rest are the CLOSEST MATCHED PRIOR CLASS, which
 * the owner asked for ("the same or the similar matched prior classes/models"):
 *   - gpt-4o -> Terra (the mid-cost general model of its generation);
 *   - the mini / nano ids and gpt-5.4 -> Luna (the cost-sensitive tier).
 * These are judgement calls, kept in one table so moving an id is a one-line change.
 */
export const HISTORICAL_CLASS_MEMBERS: ReadonlyArray<{
  classId: string;
  provider: CatalogProviderId;
  models: readonly string[];
}> = [
  { classId: "openai-sol", provider: "openai", models: ["gpt-5.5", "gpt-5.6"] },
  { classId: "openai-terra", provider: "openai", models: ["gpt-5.6-terra", "gpt-4o"] },
  {
    classId: "openai-luna",
    provider: "openai",
    models: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-4o-mini", "gpt-mini-latest", "gpt-nano-latest"]
  },
  { classId: "xai-grok", provider: "xai", models: ["grok-build-0.1"] },
  { classId: "deepseek-pro", provider: "deepseek", models: ["deepseek-r1", "deepseek-reasoner"] },
  { classId: "minimax", provider: "minimax", models: ["minimax-m2.7"] },
  // Retired class: no Llama model is offered (ST-4589); historical calls still need a home.
  {
    classId: "meta-llama",
    provider: "meta",
    models: ["llama-3.3-70b-instruct", "llama-4-maverick", "llama-4-scout"]
  }
];

/** Lookup key for the historical map: lowercase bare model name with every routing decoration
 *  removed ("openrouter/openai/gpt-4o-mini" and "~openai/gpt-4o-mini:batch" -> "gpt-4o-mini"). */
function bareModelKey(raw: string): string {
  let name = raw.trim().toLowerCase().replace(/^~/, "").replace(/^openrouter\//, "").replace(/:batch$/, "");
  if (name.includes("/")) name = name.split("/").pop() || name;
  return name.replace(/^~/, "");
}

/** A dated snapshot suffix ("-2024-07-18", "-20261101", "-0731"), so a pinned historical id
 *  still finds its undated entry in the membership map. */
function stripDateSuffix(key: string): string {
  return key.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/, "");
}

const HISTORICAL_CLASS_BY_KEY = new Map<string, string>();
for (const group of HISTORICAL_CLASS_MEMBERS) {
  for (const model of group.models) {
    for (const key of [bareModelKey(model), bareModelKey(canonicalModelId(model) || model)]) {
      if (key && !HISTORICAL_CLASS_BY_KEY.has(key)) HISTORICAL_CLASS_BY_KEY.set(key, group.classId);
    }
  }
}

/**
 * Last-resort family rules for spellings neither the catalog nor the membership map names
 * (a future generation, a dated or suffixed id).  Most-specific pattern first.  Families whose
 * every spelling canonicalizes onto a catalog row (Claude, Gemini Flash / Pro, Mistral, Kimi,
 * DeepSeek Flash / Pro, Grok) never reach here: `canonicalModelId` already placed them.
 */
const FAMILY_CLASS_RULES: ReadonlyArray<[RegExp, string | ((match: RegExpMatchArray) => string)]> = [
  // Any generation of a named OpenAI class ("gpt-7-sol", "gpt-6.1-sol-pro") stays in that class.
  [/gpt-.*\b(astra|sol|terra|luna)\b/, (match) => `openai-${match[1]}`],
  [/gpt.*(?:mini|nano)/, "openai-luna"],
  [/gpt-4o/, "openai-terra"],
  [/grok/, "xai-grok"],
  [/deepseek.*(?:r1|reasoner)/, "deepseek-pro"],
  // Anchored to the start of a word: "llama-5", "code-llama" are Llama, but an id that merely
  // contains the letters ("ollama-custom", typed into a model set) keeps its own class.  Another
  // vendor's derivative is not Meta's model and classes never mix (ST-4692 review): NVIDIA's
  // Nemotron line ("nvidia/llama-nemotron-embed-vl-1b-v2") and any embedding model stay out.  The
  // guard reads the id itself, not the vendor prefix, so a model's class is the same under every
  // spelling (`ownModelId` drops the vendor).
  [/^(?!.*(?:nemotron|embed))(?:.*[^a-z])?llama/, "meta-llama"],
  [/minimax.*flash/, "minimax-flash"],
  [/minimax/, "minimax"],
  [/muse.*spark/, "meta-spark"],
  [/muse.*wonder.*full/, "meta-wonder-full"],
  [/muse.*wonder/, "meta-wonder"],
  [/muse.*glimmer/, "meta-glimmer"]
];

function familyClassFor(key: string): string | undefined {
  if (!key) return undefined;
  for (const [pattern, target] of FAMILY_CLASS_RULES) {
    const match = key.match(pattern);
    if (match) return typeof target === "string" ? target : target(match);
  }
  return undefined;
}

/**
 * The class a model id belongs to.  Empty string ONLY for blank input; every other id gets a
 * class, falling back to its own one-member "unclassified:<canonical id>" class.
 *
 * Resolution order (first hit wins):
 *   1. the catalog row's `lineage`, looked up by the raw id and then by `canonicalModelId(raw)`
 *      (offered rows win every key, so an alias answers for its current row's class);
 *   2. the explicit historical membership map above;
 *   3. the family rules;
 *   4. `unclassified:<canonicalModelId(raw)>`.
 */
export function modelClassIdFor(model: string | null | undefined): string {
  const raw = (model ?? "").trim();
  if (!raw) return "";

  const direct = catalogEntryFor(raw)?.lineage;
  if (direct) return direct;
  const canonical = canonicalModelId(raw);
  const viaCanonical = canonical ? catalogEntryFor(canonical)?.lineage : undefined;
  if (viaCanonical) return viaCanonical;

  const rawKey = bareModelKey(raw);
  const canonicalKey = canonical ? bareModelKey(canonical) : "";
  const historical =
    HISTORICAL_CLASS_BY_KEY.get(rawKey) ??
    HISTORICAL_CLASS_BY_KEY.get(canonicalKey) ??
    HISTORICAL_CLASS_BY_KEY.get(stripDateSuffix(rawKey));
  if (historical) return historical;

  const family = familyClassFor(rawKey) ?? familyClassFor(canonicalKey);
  if (family) return family;

  return `${UNCLASSIFIED_CLASS_PREFIX}${canonical || rawKey || raw}`;
}

/** True for the one-member fallback class of a model no rule could place. */
export function isUnclassifiedModelClass(classId: string | null | undefined): boolean {
  return (classId ?? "").startsWith(UNCLASSIFIED_CLASS_PREFIX);
}

interface ClassRecord {
  id: string;
  provider: CatalogProviderId;
  current: string[];
  members: string[];
}

function buildRegistry(): Map<string, ClassRecord> {
  const registry = new Map<string, ClassRecord>();
  const retired = new Map<string, string[]>();
  const ensure = (id: string, provider: CatalogProviderId): ClassRecord => {
    let record = registry.get(id);
    if (!record) {
      record = { id, provider, current: [], members: [] };
      registry.set(id, record);
    }
    return record;
  };
  // Offered rows first so `current` (and the within-provider class order) follows the catalog.
  for (const row of LLM_MODEL_CATALOG) {
    if (row.lineage) ensure(row.lineage, row.provider).current.push(row.displaySlug);
  }
  for (const row of RETIRED_LLM_MODEL_CATALOG) {
    if (!row.lineage) continue;
    ensure(row.lineage, row.provider);
    retired.set(row.lineage, [...(retired.get(row.lineage) ?? []), row.displaySlug]);
  }
  for (const group of HISTORICAL_CLASS_MEMBERS) ensure(group.classId, group.provider);

  for (const record of registry.values()) {
    const members = [...record.current, ...(retired.get(record.id) ?? [])];
    for (const group of HISTORICAL_CLASS_MEMBERS) {
      if (group.classId !== record.id) continue;
      // Stats are keyed by canonical id, so members are canonical too: an id that is merely
      // another spelling of an existing member (gpt-5.6 -> gpt-5.6-sol) adds nothing.
      for (const model of group.models) members.push(canonicalModelId(model) || model);
    }
    record.members = [...new Set(members)];
  }
  return registry;
}

const REGISTRY = buildRegistry();

function infoFromRecord(record: ClassRecord): ModelClassInfo {
  return {
    id: record.id,
    label: modelClassLabel(record.id) || record.id,
    provider: record.provider,
    providerLabel: MODEL_CLASS_PROVIDER_LABELS[record.provider],
    current: [...record.current],
    members: [...record.members],
    retiredClass: record.current.length === 0
  };
}

/**
 * Everything known about a class id.  Never throws: an unclassified or unknown id comes back as
 * a retired, provider "other" class (an unclassified one lists its single model as its member).
 */
export function modelClassInfo(classId: string): ModelClassInfo {
  const id = typeof classId === "string" ? classId.trim() : "";
  const record = REGISTRY.get(id);
  if (record) return infoFromRecord(record);
  const unclassifiedModel = id.startsWith(UNCLASSIFIED_CLASS_PREFIX) ? id.slice(UNCLASSIFIED_CLASS_PREFIX.length).trim() : "";
  return {
    id,
    // An unplaced model is shown under its own name; it is real data, never a made-up family.
    label: unclassifiedModel || modelClassLabel(id) || id,
    provider: "other",
    providerLabel: MODEL_CLASS_PROVIDER_LABELS.other,
    current: [],
    members: unclassifiedModel ? [unclassifiedModel] : [],
    retiredClass: true
  };
}

/** Every known class in picker provider order, then catalog order within a provider (offered
 *  classes first, then retired, then history-only).  Unclassified one-model classes are not
 *  listed: they exist only for the ids that produce them. */
export function listModelClasses(): ModelClassInfo[] {
  const records = [...REGISTRY.values()];
  const providerRank = (provider: CatalogProviderId) => {
    const index = MODEL_CLASS_PROVIDER_ORDER.indexOf(provider);
    return index === -1 ? MODEL_CLASS_PROVIDER_ORDER.length : index;
  };
  // Array.prototype.sort is stable, so the catalog insertion order survives within a provider.
  return records.sort((left, right) => providerRank(left.provider) - providerRank(right.provider)).map(infoFromRecord);
}

/** Class label for a model id ("gemini-4-neon" -> "Gemini Pro").  Empty string for blank input. */
export function modelClassLabelFor(model: string | null | undefined): string {
  const classId = modelClassIdFor(model);
  return classId ? modelClassInfo(classId).label : "";
}

/** True when both ids are non-blank and resolve to the same class.  Two spellings of one
 *  unplaced model share its one-member class; two different unplaced models never match. */
export function isSameModelClass(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = modelClassIdFor(a);
  return left !== "" && left === modelClassIdFor(b);
}
