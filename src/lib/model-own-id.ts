// model-own-id.ts — a model's OWN identity (ST-4692 review, finding class-stats-1).
//
// The repo has two questions that used to share one answer:
//
//   1. "Which catalog row does this id run as today?"  That is `canonicalModelId`
//      (./model-identity).  It folds older ids FORWARD onto the current row (gemini-3.5-flash,
//      google/gemini-2.5-flash and gemini-flash-latest all become gemini-4-hydrogen; gpt-sol-latest
//      becomes gpt-6.1-sol; claude-opus-4-8 becomes claude-opus-latest), because the owner migrated
//      saved selections forward.  Right for routing a saved selection and for deciding whether two
//      seats are on the same model line (`isSameModelLine`).
//
//   2. "Which model actually made this call?"  That is `ownModelId` below.  It never folds: an id
//      keeps its own name unless it is a catalog row's PRIMARY id.  Right for statistics and for
//      "how much history does this model have".
//
// Owner ruling: a model's own row shows only its own numbers; the CLASS (./model-classes) is where
// predecessor history is folded.  With (1) used for statistics, Hydrogen showed hundreds of calls
// it never made.
//
// PRIMARY ids of a catalog row (offered or retired alike): what the row is called and what the
// row itself sends.
//   - `displaySlug`
//   - `openRouterSlug`, by its leaf ("google/gemini-3.5-flash-lite" -> "gemini-3.5-flash-lite")
//   - `nativeSlug`
//   - `expectedLatestSlug`, where the row has one (the concrete model its `-latest` OpenRouter
//     alias serves; today only the Sonnet row)
// A call the row makes is recorded under its display slug (proposals, settings) or under one of
// its wire ids (usage rows), so all of them must name the row or one model's decisions and calls
// would land on two members.
//
// NOT primary: `aliases` ("older persisted ids that must resolve to this row") and `predecessors`.
// Those are other, older models whose saved selections were moved forward; here each keeps its own
// id.  Where a wire id is ALSO listed among the row's predecessors (claude-sonnet-5,
// mistral-small-2603, ...), the wire id wins: it is what the row sends today.
//
// A row whose display slug is itself a moving alias (the Anthropic and xAI `-latest` rows) IS that
// alias: its own numbers span every generation it served under that name.
//
// Spelling twins (lead decision D14): a version written with a dot or a dash between two digits
// is ONE model ("claude-opus-5.5" is OpenRouter's spelling of the native "claude-opus-5-5").
// Primary ids are matched with a key that reads such a dot as a dash, and an id that is not a
// primary is returned in its family's native spelling: dashes for Anthropic and Mistral, whose own
// APIs spell versions that way; every other family (gpt, gemini, grok, kimi, minimax, deepseek,
// muse) spells versions with dots, so those ids keep the spelling they were recorded with.
//
// Pure module: no database, no fetch, no credentials.  Safe to import from client components.
// Imports only ./llm-model-catalog (static data and lookups) and ./llm-reasoning (pure helpers).
// Pass a MODEL id: a model-set entry that may carry the hand-typed marker goes through
// `setMemberModelId` (./model-rotation-selection) first.

import { LLM_MODEL_CATALOG, RETIRED_LLM_MODEL_CATALOG, type LlmCatalogEntry } from "./llm-model-catalog";
import { isModelRotationSentinel } from "./llm-reasoning";

/** One pass of the spelling rules.  See `normalizeModelSpelling`. */
function stripRoutingDecoration(value: string): string {
  const segments = value
    .trim()
    .toLowerCase()
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  const leaf = segments.length > 0 ? segments[segments.length - 1]! : "";
  return leaf
    .replace(/(?::batch)+$/, "")
    .trim()
    .replace(/^~+/, "")
    .trim();
}

/**
 * The spelling the catalog compares before its alias lookup, reduced to the bare model name:
 * trimmed, lower-cased, the `openrouter/` transport prefix and the vendor prefix dropped (the last
 * path segment is kept), a leading `~` and a trailing `:batch` dropped.  A dated suffix
 * ("-20261120", "-2024-07-18", "-0731") is part of the model's name and is kept.
 *
 * Mirrors the catalog's private `indexKey` plus the leaf fallback in `catalogEntryFor`, and the
 * private `bareModelKey` in ./model-classes; neither is exported.  Repeated to a fixed point so
 * the result is stable: normalising a normalised id returns it unchanged.
 */
function normalizeModelSpelling(raw: string): string {
  let name = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = stripRoutingDecoration(name);
    if (next === name) break;
    name = next;
  }
  return name;
}

/** The spellings that ARE a row, in addition to its display slug (see the header). */
function wireSpellings(row: LlmCatalogEntry): string[] {
  return [row.openRouterSlug, row.nativeSlug, row.expectedLatestSlug ?? ""];
}

/** A dot between two digits read as a dash ("claude-opus-5.5" -> "claude-opus-5-5"), so the two
 *  spellings of one version share a key (D14).  Every other character is kept. */
function versionDashKey(normalizedId: string): string {
  return normalizedId.replace(/(\d)\.(?=\d)/g, "$1-");
}

/** Families whose native API spells a version with dashes (D14): Anthropic and Mistral.  Matched on
 *  the bare leaf, so an unknown "claude-*" id still gets the family spelling although no class rule
 *  places it. */
const DASH_NATIVE_FAMILY_RE = /^(?:claude|mistral|magistral|codestral|devstral|ministral|pixtral|mixtral|open-mistral|open-mixtral)(?:-|$)/;

const ALL_CATALOG_ROWS: readonly LlmCatalogEntry[] = [...LLM_MODEL_CATALOG, ...RETIRED_LLM_MODEL_CATALOG];

const ROW_BY_DISPLAY_SLUG = new Map<string, LlmCatalogEntry>();
/** Keyed by `versionDashKey(normalizeModelSpelling(id))`. */
const DISPLAY_SLUG_BY_PRIMARY_KEY = new Map<string, string>();

// Display slugs first, for every row, so a row's own name can never be claimed by another row's
// wire id.  Then the wire ids, first row wins (offered rows are listed before retired ones).
for (const row of ALL_CATALOG_ROWS) {
  const key = versionDashKey(normalizeModelSpelling(row.displaySlug));
  if (!key || DISPLAY_SLUG_BY_PRIMARY_KEY.has(key)) continue;
  DISPLAY_SLUG_BY_PRIMARY_KEY.set(key, row.displaySlug);
  ROW_BY_DISPLAY_SLUG.set(row.displaySlug, row);
}
for (const row of ALL_CATALOG_ROWS) {
  for (const spelling of wireSpellings(row)) {
    const key = versionDashKey(normalizeModelSpelling(spelling));
    // Code CLI-only rows have no OpenRouter id.
    if (key && !DISPLAY_SLUG_BY_PRIMARY_KEY.has(key)) DISPLAY_SLUG_BY_PRIMARY_KEY.set(key, row.displaySlug);
  }
}

/**
 * The model's own id: the catalog row's display slug when `raw` is one of that row's PRIMARY ids,
 * otherwise the bare normalised id itself.  Never folds an alias, a predecessor or a family
 * spelling onto a current row.
 *
 *   "~google/gemini-4-hydrogen"       -> "gemini-4-hydrogen"        (display slug)
 *   "google/gemini-4-hydrogen:batch"  -> "gemini-4-hydrogen"
 *   "mistralai/mistral-medium-3-5"    -> "mistral-medium-latest"    (the row's OpenRouter wire id)
 *   "claude-haiku-5-5"                -> "claude-haiku-latest"      (the row's native wire id)
 *   "gpt-5.6-sol"                     -> "gpt-5.6-sol"              (a retired row is a row)
 *   "google/gemini-3.5-flash"         -> "gemini-3.5-flash"         (alias of Hydrogen: own id)
 *   "gemini-flash-latest"             -> "gemini-flash-latest"      (alias of Hydrogen: own id)
 *   "claude-opus-4-8"                 -> "claude-opus-4-8"          (alias of Opus: own id)
 *   "gpt-sol-latest"                  -> "gpt-sol-latest"           (alias of gpt-6.1-sol: own id)
 *   "google/gemini-4-carbon-20261120" -> "gemini-4-carbon-20261120" (dated snapshot: own id)
 *   "anthropic/claude-opus-5.5"       -> "claude-opus-latest"       (dot twin of the native id)
 *   "claude-opus-4.8"                 -> "claude-opus-4-8"          (Anthropic spells with dashes)
 *   "gpt-5.5"                         -> "gpt-5.5"                  (OpenAI spells with dots)
 *
 * Empty string for null, blank input and the rotation sentinel ("__rotate__" is a seat value,
 * never a model).  Always lower-case.  Stable: `ownModelId(ownModelId(x)) === ownModelId(x)`.
 */
export function ownModelId(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const id = normalizeModelSpelling(raw);
  if (!id || isModelRotationSentinel(id)) return "";
  const dashed = versionDashKey(id);
  const primary = DISPLAY_SLUG_BY_PRIMARY_KEY.get(dashed);
  if (primary) return primary;
  return DASH_NATIVE_FAMILY_RE.test(id) ? dashed : id;
}

/**
 * True when `raw` is a PRIMARY id of a catalog row, offered or retired: its display slug, one of
 * its wire ids, or any routing spelling of those (a dot between two digits counts as a dash, D14).
 * False for an alias, a predecessor, an id the catalog does not know, blank input and the
 * rotation sentinel.
 */
export function isCatalogPrimaryId(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const id = normalizeModelSpelling(raw);
  return id !== "" && DISPLAY_SLUG_BY_PRIMARY_KEY.has(versionDashKey(id));
}

/**
 * Human name for an own id: the catalog `label` when the id is a row's primary id
 * ("gemini-4-hydrogen — Gemini 4 agentic workhorse, successor to Flash",
 * "gpt-5.6-sol — retired: replaced by gpt-6.1-sol"), otherwise the own id itself
 * ("gemini-3.5-flash").  Empty string for blank input and the sentinel.  Accepts any spelling:
 * the argument goes through `ownModelId` first.
 *
 * There is no middle tier.  The console's readable names for historical ids live in a private
 * table in app/console/lib/models.ts: src/lib cannot import from app/, its exported
 * `modelDisplayName` canonicalises first (it calls gemini-3.5-flash "Gemini 4 Hydrogen"), and its
 * historical entries give different generations one name ("Gemini Flash" for 2.5, 3.5, 3.6 and
 * 3.7 Flash), which would make own rows indistinguishable.  The id is what the stats views print
 * today, and what every catalog label starts with.  For the family name use `modelClassLabelFor`
 * (./model-classes).
 */
export function ownModelLabel(ownId: string): string {
  const id = ownModelId(ownId);
  if (!id) return "";
  return ROW_BY_DISPLAY_SLUG.get(id)?.label ?? id;
}
