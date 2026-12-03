// model-rotation-selection.ts — the owner's per-seat model set (ST-4589, extended by ST-4692).
//
// Owner request: "make it so users can select to rotate between whichever models they choose …
// both for green and red teams."  `TradingPolicy.llmRotationModels` (Green) and
// `redTeamRotationModels` (Red) hold catalog DISPLAY slugs, plus any custom model ids the owner
// typed (ST-4692).  Undefined or empty keeps the pre-ST-4589 behaviour (rotate over the whole
// eligible pool).  Everything here is driven from the catalog exports so catalog rows can be added
// or removed without touching this file.
import { CATALOG_DISPLAY_SLUGS, catalogEntryFor, displaySlugFor } from "./llm-model-catalog";
import { isModelRotationSentinel } from "./llm-reasoning";
import { canonicalModelId } from "./model-identity";
import { ownModelId } from "./model-own-id";
import type { ModelSelectionMode, ModelSetRotationMode, SeatModelSelection, TradingPolicy } from "./types";

/** How one seat's model was chosen for a run or a review, before the call is made: the mode, for a
 *  set what the seat could draw from, and (ST-4692 review) whether it drew from the owner's own
 *  set, whether the owner explicitly put both seats on one model, which members were demoted for
 *  failing, and why the seat had no model.  The call sites add effort, attempt and failover to make
 *  the full `SeatModelSelection` stamped on the proposal. */
export type SeatSelectionReceipt = Pick<
  SeatModelSelection,
  "mode" | "set" | "ownerSet" | "ownerExplicitSameModel" | "demotedForFailures" | "unavailable"
>;

/** Longest single model id accepted (same bound as `llmModel` / `redTeamLlmModel`). */
export const ROTATION_SELECTION_MAX_ID_LENGTH = 64;
/** Most entries one seat's rotation set may hold (after dedupe). */
export const ROTATION_SELECTION_MAX_ENTRIES = 40;

export type RotationSelectionField = "llmRotationModels" | "redTeamRotationModels";
export type RotationModeField = "llmRotationMode" | "redTeamRotationMode";

/** The two ways a seat draws from its model set (ST-4692). */
export const MODEL_SET_ROTATION_MODES: readonly ModelSetRotationMode[] = ["random", "thin-history"];

/** Catalog display slug for a catalog model, or the trimmed id unchanged for a custom id.  Takes a
 *  plain model id: strip a hand-typed marker with `setMemberModelId` first. */
export function canonicalRotationModelId(model: string): string {
  const trimmed = model.trim();
  return displaySlugFor(trimmed) || trimmed;
}

/**
 * Marker on a model-set entry the owner TYPED BY HAND (ST-4692 review, sets-runtime-5 and
 * ui-copy-intent-1).  The owner wants to be able to type an older model id into a Model Set.  A
 * plain stored entry cannot tell an id typed by hand from a tick the catalog retired later, which
 * is why retired ids in a set are ignored.  A marked entry records the owner's explicit choice:
 * "custom:gpt-5.6-sol".
 *
 * The marker is exactly this lower-case prefix at the start of the trimmed entry.  The id after it
 * is kept as typed (never canonicalised to a current catalog row).  Lead decision D3 says how one
 * is served (`rotationSetSelection`): a retired catalog row with no owner migration runs as typed,
 * at that row's wire id and price; a retired row WITH an owner migration, and a legacy alias of an
 * offered row, follow the owner's migration to the current model; any other id is a custom id.
 * `canonicalRotationModelId` still takes a plain model id: strip the marker first.
 */
export const HAND_TYPED_SET_MEMBER_PREFIX = "custom:";

/** Longest model id a hand-typed entry can carry.  Lead decision D3: the 64-character bound applies
 *  to the model id, not to the marker, so a hand-typed id may be as long as a ticked one. */
export const HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH = ROTATION_SELECTION_MAX_ID_LENGTH;

/**
 * Characters a model id in a set or a named fallback list may use (ST-4692 review,
 * sets-runtime-11): letters, digits, dot, underscore, colon, slash, tilde and hyphen.  Every
 * catalog and OpenRouter id fits; whitespace and control characters do not, so an id can never
 * reach a log line, a cooldown key or a provider request with a newline or a space in it.
 */
const MODEL_ID_TEXT = /^[A-Za-z0-9._:/~-]+$/;

/** True when `id` (a plain model id, marker already removed) uses only model-id characters. */
export function isModelIdText(id: string): boolean {
  return typeof id === "string" && MODEL_ID_TEXT.test(id);
}

/** True when a set entry is refused by a rule a stored list may predate: the rotation sentinel, a
 *  character outside `isModelIdText`, or (ST-4692 final review, settings-contract-2) a model id
 *  over 64 characters, measured after a `custom:` marker the way `normalizeRotationModelSelection`
 *  measures it.  A list stored before the rules may still hold such an entry. */
function isLegacyRefusedModelEntry(entry: unknown): entry is string {
  if (typeof entry !== "string") return false;
  const id = setMemberModelId(entry);
  return id !== "" && (isModelRotationSentinel(id) || !isModelIdText(id) || id.length > ROTATION_SELECTION_MAX_ID_LENGTH);
}

/**
 * True when a stored named fallback entry is refused by a rule the list may predate: the set rules
 * above, or anything `fallbackModelEntryError` refuses (which measures the whole trimmed entry, so
 * the carve-out and the refusal always measure the same text).  ST-4692 final review
 * (settings-contract-2): on main a named list had no per-entry check, so a stored entry over 64
 * characters must be dropped and reported on resend, never block every later edit of the list.
 */
export function isLegacyRefusedFallbackEntry(field: "llmFallbackModels" | "redTeamFallbackModels", entry: unknown): entry is string {
  if (typeof entry !== "string") return false;
  return isLegacyRefusedModelEntry(entry) || fallbackModelEntryError(field, entry) !== undefined;
}

/**
 * For PUT /api/policy: drop an entry the new rules would refuse when that SAME entry is already in
 * the stored list.  The Strategy page resends a seat's whole list on every edit, so without this a
 * set or fallback list saved before the rules existed could never be edited again (every save
 * would answer 400 over an entry the owner cannot see to remove).  A newly typed bad entry is
 * still refused.  Non-arrays come back unchanged for the caller's own shape check.
 *
 * `dropped` gets each dropped entry as sent (trimmed), so the caller can report it (owner rule,
 * Dec 2: never drop anything silently).  `isRefused` says which entries the newer rules refuse:
 * the set rules by default; a named fallback list passes `isLegacyRefusedFallbackEntry`.
 */
export function withoutStoredLegacyModelEntries(
  sent: unknown,
  stored: unknown,
  dropped?: string[],
  isRefused: (entry: string) => boolean = isLegacyRefusedModelEntry
): unknown {
  if (!Array.isArray(sent)) return sent;
  const storedEntries = new Set(
    (Array.isArray(stored) ? (stored as unknown[]) : []).filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim())
  );
  return (sent as unknown[]).filter((entry) => {
    const drop = typeof entry === "string" && isRefused(entry) && storedEntries.has(entry.trim());
    if (drop) dropped?.push(entry.trim());
    return !drop;
  });
}

/**
 * Why a save left out a model entry the client sent (ST-4692, owner ruling 1).  Stable codes, as
 * agreed with JET for the shared web and iOS contract (OWNER-RULINGS-2026-12-02 item 7):
 *   - `legacy_entry`: an entry stored before today's rules (the old "every offered model" marker,
 *     an id with a character outside `isModelIdText`, or an id over 64 characters), dropped when
 *     the list is resent;
 *   - `duplicate`: the same model twice in one list (an alias spelling or a letter-case variant).
 * Each client turns a code into its own sentence (the web: `droppedModelEntrySentence` in
 * ./model-set-labels).  CHANGED (ST-4692 repair S3/C1): the first build sent plain-word reasons.
 */
export type DroppedModelEntryReason = "legacy_entry" | "duplicate";

/**
 * One model entry a settings save left out (owner rule, Dec 2: "never silently ignore anything").
 * Returned by PUT /api/policy and PUT /api/mobile/strategy-models as `droppedEntries` (present only
 * when the save dropped something), and written to the `policy_model_entries_dropped` audit row.
 *
 *   - `field`: the policy field the entry was sent in (`llmRotationModels`, `redTeamRotationModels`,
 *     `llmFallbackModels`, `redTeamFallbackModels`).  `MODEL_ENTRY_FIELD_LABELS` in
 *     ./model-set-labels has the words to show for each.
 *   - `entry`: the model reference only, in model-id characters (`isModelIdText`): any other
 *     character is shown as "_", so no request or pasted text is echoed back or written to the
 *     audit (ST-4692 repair C2).  The model id is at most 64 characters, measured after a stored
 *     `custom:` marker, which is kept (repair C3); a longer legacy entry ends in "..." so the cut
 *     shows.
 *   - `reason`: the stable code (`DroppedModelEntryReason`).
 */
export interface DroppedModelEntry {
  field: string;
  entry: string;
  reason: DroppedModelEntryReason;
}

/** Most dropped entries one save lists.  The rest are counted, never listed as a fake entry
 *  (ST-4692 repair S3/C1): the response adds `droppedEntriesTotal` and the audit row its `total`. */
export const DROPPED_MODEL_ENTRIES_MAX = 40;
/** Longest model id one dropped entry carries, after a `custom:` marker (the 64-character bound). */
export const DROPPED_MODEL_ENTRY_MAX_TEXT = ROTATION_SELECTION_MAX_ID_LENGTH;

/** A dropped entry as a model reference: model-id characters only, the id after a `custom:`
 *  marker at most 64 characters (a longer one cut to 61 plus "..."). */
export function droppedEntryReference(text: string): string {
  const trimmed = typeof text === "string" ? text.trim() : "";
  const marker = trimmed.startsWith(HAND_TYPED_SET_MEMBER_PREFIX) ? HAND_TYPED_SET_MEMBER_PREFIX : "";
  const id = trimmed.slice(marker.length).replace(/[^A-Za-z0-9._:/~-]/g, "_");
  const bounded = id.length <= DROPPED_MODEL_ENTRY_MAX_TEXT ? id : `${id.slice(0, DROPPED_MODEL_ENTRY_MAX_TEXT - 3)}...`;
  return `${marker}${bounded}`;
}

/**
 * Bound a save's dropped-entry list for a response and an audit row: each `entry` made a model
 * reference (`droppedEntryReference`), and at most `DROPPED_MODEL_ENTRIES_MAX` real entries.  The
 * caller reports the true total beside it (`droppedEntriesTotal` in a response, `total` in the
 * audit row), so a cut is never silent.
 */
export function boundDroppedModelEntries(list: readonly DroppedModelEntry[]): DroppedModelEntry[] {
  return list
    .slice(0, DROPPED_MODEL_ENTRIES_MAX)
    .map((item) => ({ field: item.field, entry: droppedEntryReference(item.entry), reason: item.reason }));
}

/**
 * Check one entry of a named fallback list (`llmFallbackModels` / `redTeamFallbackModels`) for PUT
 * /api/policy.  Blank entries keep today's meaning (skipped at run time).  The rotation sentinel is
 * a seat value, never a model, and an id with characters outside `isModelIdText` is refused.
 * Returns an error sentence, or undefined when the entry is acceptable.
 *
 * ST-4692 final review (settings-contract-2): the length refusal names the entry (cut to 64
 * characters with "..."), so the owner can find it.  The character check runs first, so that
 * sentence only ever shows model-id characters; a long entry with a space is "not a model ID".
 * A stored entry this refuses is dropped on resend, not refused (`isLegacyRefusedFallbackEntry`).
 *
 * ST-4692 r3 (W8): an entry that starts with the hand-typed marker (`custom:`, exactly as
 * `isHandTypedSetMember` reads it) is refused too.  The marker belongs to Green Model(s) / Red
 * Model(s) only; a named fallback is a model id as listed, and the run would send "custom:x" to the
 * provider as the model.  The web Strategy page's fallback field is free text (any typed entry is
 * sent as written); the iOS app writes catalog option ids only.  A stored marked entry is dropped
 * on the next save of its list and reported as `legacy_entry`, like the other legacy entries.
 */
export function fallbackModelEntryError(field: "llmFallbackModels" | "redTeamFallbackModels", entry: string): string | undefined {
  const id = entry.trim();
  if (!id) return undefined;
  const label = MODEL_LIST_FIELD_WORDS[field];
  if (isModelRotationSentinel(id)) return oldSettingEntryError(label);
  if (!isModelIdText(id)) return notAModelIdError(label, id);
  if (isHandTypedSetMember(id)) return markedFallbackEntryError(label, id);
  if (id.length > ROTATION_SELECTION_MAX_ID_LENGTH) return tooLongEntryError(label, id);
  return undefined;
}

function markedFallbackEntryError(label: string, id: string): string {
  const modelId = setMemberModelId(id);
  return `${label}: "${cutModelId(id)}" starts with "${HAND_TYPED_SET_MEMBER_PREFIX}", which only Green Model(s) and Red Model(s) use; list a fallback model by its model ID alone${modelId ? ` ("${cutModelId(modelId)}")` : ""}.`;
}

/**
 * The on-screen words for each model list field, for the per-entry save errors a toast shows
 * (ST-4692 repair web-12; owner ruling 3: never a storage field name or "rotation" on screen).
 * The same words as `MODEL_ENTRY_FIELD_LABELS` in ./model-set-labels (pinned equal in
 * test/model-set-labels.test.ts); kept here because that file imports this one.
 */
export const MODEL_LIST_FIELD_WORDS = {
  llmRotationModels: "Green Model(s)",
  redTeamRotationModels: "Red Model(s)",
  llmFallbackModels: "Green Team Fallback Models",
  redTeamFallbackModels: "Red Team Fallback Models"
} as const;

function oldSettingEntryError(label: string): string {
  return `${label} cannot hold the old "every offered model" setting; list model IDs only.`;
}

/** An entry as a sentence names it: at most 64 characters, a longer one cut to 61 plus "..." (the
 *  save's error sentences, the Strategy page and the run's notes all cut this way).  Client-safe. */
export function cutModelId(id: string): string {
  return id.length > ROTATION_SELECTION_MAX_ID_LENGTH ? `${id.slice(0, ROTATION_SELECTION_MAX_ID_LENGTH - 3)}...` : id;
}

function notAModelIdError(label: string, id: string): string {
  return `${label}: "${cutModelId(id)}" is not a model ID (use only letters, digits and . _ : / ~ -).`;
}

function tooLongEntryError(label: string, id: string): string {
  return `${label}: "${cutModelId(id)}" is too long (each entry must be a model ID of at most ${ROTATION_SELECTION_MAX_ID_LENGTH} characters).`;
}

/** True when the entry carries the hand-typed marker (leading and trailing spaces ignored).  The
 *  check is case-sensitive: "Custom:x" is a plain id.  False for anything that is not a string. */
export function isHandTypedSetMember(entry: string): boolean {
  return typeof entry === "string" && entry.trim().startsWith(HAND_TYPED_SET_MEMBER_PREFIX);
}

/** The model id of a set entry: the entry without the marker, trimmed.  A plain entry comes back
 *  trimmed and otherwise unchanged; a repeated marker ("custom:custom:x") is removed completely, so
 *  the result never starts with the marker.  Empty string for a blank entry, a bare marker, or
 *  anything that is not a string.  Letter case and any vendor prefix are kept. */
export function setMemberModelId(entry: string): string {
  if (typeof entry !== "string") return "";
  let id = entry.trim();
  while (id.startsWith(HAND_TYPED_SET_MEMBER_PREFIX)) id = id.slice(HAND_TYPED_SET_MEMBER_PREFIX.length).trim();
  return id;
}

/** The stored form of a hand-typed set member: the marker followed by the trimmed model id.  Adds
 *  the marker exactly once: an already marked entry comes back in the same normal form, never
 *  double-marked.  Empty string when there is no model id to mark (never a bare marker). */
export function handTypedSetMember(modelId: string): string {
  const id = setMemberModelId(modelId);
  return id ? `${HAND_TYPED_SET_MEMBER_PREFIX}${id}` : "";
}

/**
 * The plain model ids of a stored set, for callers that do not care how an entry got there: the
 * marker stripped, each id trimmed, blank entries and the rotation sentinel dropped, stored order
 * kept, duplicates removed (compared without regard to letter case; the first spelling is kept, so
 * a tick and a hand-typed copy of one id count once).  Ids are NOT canonicalised: "gpt-6-luna" and
 * "openai/gpt-6-luna" stay two entries.  Tolerates stored data that bypassed the route: anything
 * that is not an array gives [], and entries that are not strings are skipped.
 */
export function plainSetMemberIds(list: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of list as readonly unknown[]) {
    if (typeof entry !== "string") continue;
    const id = setMemberModelId(entry);
    if (!id || isModelRotationSentinel(id)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  return ids;
}

/**
 * Validate and normalise one seat's rotation set for PUT /api/policy: an array of strings, each
 * trimmed, non-empty and at most 64 characters, canonicalised to the catalog display slug, deduped
 * (first occurrence wins), at most 40 entries.  Ids outside the catalog pass: they are custom model
 * ids, served when their endpoint resolves (see `rotationSetSelection`).
 *
 * A hand-typed entry (`HAND_TYPED_SET_MEMBER_PREFIX`) stays a hand-typed entry: it is stored as the
 * marker plus the id exactly as typed (trimmed), never canonicalised to a catalog row and never
 * merged into an unmarked entry of the same id.  Two marked entries of one id (whatever the letter
 * case) collapse to the first.  A bare marker has no model id and is refused like a blank entry.
 *
 * ST-4692 review (sets-runtime-11, lead decision D3): the 64-character bound measures the model id,
 * not the marker; the rotation sentinel is refused (it is a seat value, never a member); an id with
 * characters outside `isModelIdText` (a space, a newline) is refused; and two custom ids that differ
 * only in letter case are one entry, the first kept.
 *
 * `duplicates` (optional) gets every entry left out as a repeat of another one, as sent
 * (trimmed): the alias or letter-case spelling the client wrote, not the kept form.  The caller
 * reports them (owner rule, Dec 2: never drop anything silently).  On a refusal its contents mean
 * nothing.
 *
 * ST-4692 final review (settings-contract-1): "a repeat" means the run would serve the two entries
 * as ONE member (`setEntryRunKey`, the identity `rotationSetSelection` keys members by): a vendor
 * prefix ("my-lab/model-a" and "other-lab/model-a"), a dot or a dash between two digits
 * ("mistral-foo-1.2" and "mistral-foo-1-2"), a letter-case variant, or two hand-typed spellings of
 * one offered row.  Before, such a pair was stored twice, counted as two models on screen and run
 * as one, with nothing reported.  Unmarked and hand-typed entries are still compared only among
 * themselves, so a bare id and its `custom:` copy stay two stored entries (contract fixture d; the
 * run reports that pair itself, `RotationSetSelection.repeats`).
 *
 * ST-4692 final repair (S-A): of a group of repeats, the save keeps the entry the run SERVES, as
 * `rotationSetSelection` does: an offered catalog row beats a spelling served as typed, whatever
 * the order ("gpt-6-1-sol" then "gpt-6.1-sol" keeps "gpt-6.1-sol", the row the run calls, and
 * reports "gpt-6-1-sol"); otherwise the first entry wins.  So an entry can be reported as a repeat
 * of a LATER one.  Before, first-wins kept "gpt-6-1-sol", which no provider serves, in place of a
 * working model.
 *
 * ST-4692 final repair (S-B): an entry a run ignores (an unmarked retired tick) is keyed apart
 * from every served member, so it never pushes out the spelling the run serves
 * ("gpt-5.6-sol" and "gpt-5-6-sol" are both stored); two spellings of one ignored row still
 * collapse.
 */
/**
 * The form a save stores one Green Model(s) / Red Model(s) entry in (the first pass of
 * `normalizeRotationModelSelection`): a hand-typed entry marked, exactly as typed; an unmarked one
 * as its catalog display slug, or as typed for a custom id.  Pure, so the Strategy page can tell
 * which entry it sent became the one the save kept (`droppedDuplicateKeptEntry`).
 */
export function storedSetEntryForm(entry: string): string {
  const trimmed = entry.trim();
  return isHandTypedSetMember(trimmed) ? handTypedSetMember(trimmed) : canonicalRotationModelId(trimmed);
}

export function normalizeRotationModelSelection(
  field: RotationSelectionField,
  raw: unknown,
  duplicates?: string[]
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.some((m) => typeof m !== "string")) {
    return { ok: false, error: `${field} must be an array of model-id strings.` };
  }
  // ST-4692 repair (web-12): per-entry errors name the field in the owner's words, never the
  // storage field or "rotation" (the save toast shows them).  The shape errors above and the
  // count error below are unchanged (a client bug, not something the owner typed).
  const label = MODEL_LIST_FIELD_WORDS[field];
  const lengthError = `${label}: each entry must be a model ID of 1 to ${ROTATION_SELECTION_MAX_ID_LENGTH} characters.`;
  // First pass: refuse the first bad entry (as before), and work out each entry's stored form and
  // the identity the run gives it.  A hand-typed entry is stored marked, exactly as typed; an
  // unmarked one as its catalog display slug, or as typed for a custom id.
  const entries: Array<{ sent: string; stored: string; handTyped: boolean; key: string; offered: boolean }> = [];
  for (const entry of raw as string[]) {
    const trimmed = entry.trim();
    const id = setMemberModelId(trimmed);
    if (trimmed.length === 0 || !id || id.length > ROTATION_SELECTION_MAX_ID_LENGTH) {
      return { ok: false, error: lengthError };
    }
    if (isModelRotationSentinel(id)) {
      return { ok: false, error: oldSettingEntryError(label) };
    }
    if (!isModelIdText(id)) {
      return { ok: false, error: notAModelIdError(label, id) };
    }
    const handTyped = isHandTypedSetMember(trimmed);
    const stored = storedSetEntryForm(trimmed);
    const serving = setEntryServing(stored);
    entries.push({ sent: trimmed, stored, handTyped, key: setEntryKey(serving, stored), offered: serving.kind === "offered" });
  }
  // Second pass, within each group (unmarked, hand-typed): the identities some offered row holds.
  // A spelling served as typed that shares one is a repeat even when it comes first.
  const offeredKeys = { unmarked: new Set<string>(), handTyped: new Set<string>() };
  for (const item of entries) if (item.offered) offeredKeys[item.handTyped ? "handTyped" : "unmarked"].add(item.key);
  const seen = { unmarked: new Set<string>(), handTyped: new Set<string>() };
  const value: string[] = [];
  for (const item of entries) {
    const group = item.handTyped ? "handTyped" : "unmarked";
    if (seen[group].has(item.key) || (!item.offered && offeredKeys[group].has(item.key))) {
      duplicates?.push(item.sent);
      continue;
    }
    seen[group].add(item.key);
    value.push(item.stored);
  }
  if (value.length > ROTATION_SELECTION_MAX_ENTRIES) {
    return { ok: false, error: `${field} may list at most ${ROTATION_SELECTION_MAX_ENTRIES} models.` };
  }
  return { ok: true, value };
}

/**
 * Validate one seat's set mode for PUT /api/policy (ST-4692).  Same error style as the reasoning
 * efforts: one sentence naming the field and the allowed values.
 */
export function normalizeRotationMode(
  field: RotationModeField,
  raw: unknown
): { ok: true; value: ModelSetRotationMode } | { ok: false; error: string } {
  if (typeof raw === "string" && (MODEL_SET_ROTATION_MODES as readonly string[]).includes(raw)) {
    return { ok: true, value: raw as ModelSetRotationMode };
  }
  return { ok: false, error: `${field} must be random or thin-history.` };
}

/** The mode a seat draws with.  Unset (or anything unrecognised in stored data) means
 *  thin-history, the owner's default (TradingPolicy.llmRotationMode). */
export function resolveModelSetRotationMode(raw: unknown): ModelSetRotationMode {
  return raw === "random" ? "random" : "thin-history";
}

/** How a seat's model was chosen, as written on usage rows and proposals. */
export function modelSelectionModeFor(rotating: boolean, mode: ModelSetRotationMode): ModelSelectionMode {
  if (!rotating) return "single";
  return mode === "random" ? "set-random" : "set-thin-history";
}

/** One seat's stored model set, sorted into what rotation can do with each entry. */
export interface RotationSetSelection {
  /** Offered catalog models, catalog order. */
  catalog: string[];
  /** Members served exactly as stored, in stored order (ST-4692): model ids outside the catalog
   *  (candidates when their endpoint resolves), and the display slug of a retired catalog row the
   *  owner typed by hand (lead decision D3: served at that row's wire id and price). */
  custom: string[];
  /** Stored entries that are never served: unmarked retired catalog rows (the UI lists them under
   *  No Longer Offered), the sentinel, over-long or malformed ids. */
  ignored: string[];
  /**
   * ST-4692 final repair (S-C; owner ruling 1, never silently ignore anything): the stored entries
   * (trimmed, a `custom:` marker kept: strip it with `setMemberModelId` before showing one) left
   * out because another entry is the same model for the run, in stored order.  The entry kept is
   * the one served: an offered catalog row anywhere in the list, else the first entry (so an entry
   * here can repeat a LATER one).  For example a bare "gpt-6-luna" followed by
   * "custom:openai/gpt-6-luna", or "gpt-6-1-sol" before "gpt-6.1-sol".  `sameModelRepeats` gives
   * each one with the entry served in its place.  Present only when non-empty.  Never changes what
   * is served: every non-blank string entry is in exactly one of catalog/custom (as its served
   * id), ignored or repeats.
   */
  repeats?: string[];
}

/** How one stored set entry is served.  `offered`: an offered catalog row (a tick, an alias of one,
 *  or the target of an owner-directed migration).  `as-typed`: served exactly as `id` (a custom id,
 *  or a hand-typed retired row's display slug).  `ignored`: never served. */
type SetEntryServing = { kind: "offered" | "as-typed"; id: string } | { kind: "ignored" };

/**
 * The served form of one stored set entry (lead decision D3).
 *
 *   - An offered catalog row, by any spelling (display slug, wire id, legacy alias), marked or not,
 *     is that row: a legacy alias follows the owner's migration to the current model.
 *   - A retired catalog row with an owner-directed migration (`migrateSelectionsTo`), typed by hand,
 *     follows that migration to the current model.
 *   - A retired catalog row with no migration, typed by hand, is served as typed (its display slug,
 *     so it runs at that row's wire id and price).
 *   - An UNMARKED retired row stays ignored: a stored tick cannot tell a hand-typed id from a tick the
 *     catalog retired later, and only the first is the owner's explicit choice.
 *   - Any other id is a custom id, served as typed when its endpoint resolves.
 *   - The sentinel, a bare marker, an id over 64 characters or with characters outside
 *     `isModelIdText` is ignored (corrupt or legacy data that bypassed the route).
 */
function setEntryServing(entry: string): SetEntryServing {
  const handTyped = isHandTypedSetMember(entry);
  const id = setMemberModelId(entry);
  if (!id || isModelRotationSentinel(id) || id.length > ROTATION_SELECTION_MAX_ID_LENGTH) return { kind: "ignored" };
  const row = catalogEntryFor(id);
  if (row) {
    if (!row.retired) return { kind: "offered", id: row.displaySlug };
    const target = row.migrateSelectionsTo ? displaySlugFor(row.migrateSelectionsTo) : "";
    if (handTyped && target && CATALOG_DISPLAY_SLUGS.includes(target)) return { kind: "offered", id: target };
    if (handTyped && !row.migrateSelectionsTo) return { kind: "as-typed", id: row.displaySlug };
    return { kind: "ignored" };
  }
  if (!isModelIdText(id)) return { kind: "ignored" };
  return { kind: "as-typed", id };
}

/** Starts the key of an entry a run ignores.  A space is never in model-id text, so no served
 *  member's key can start with it (ST-4692 final repair S-B). */
const IGNORED_ENTRY_KEY_PREFIX = " ignored ";

/**
 * The identity a run gives one set entry, exactly as `rotationSetSelection` and
 * `servableSetMemberIds` key members (lead decision D4): an offered row, by any spelling, marked
 * or not, is its display slug; a member served as typed is its own id (`ownModelId`), or its
 * lower-cased id when it has none.  A display slug is its own id (pinned in
 * test/st-4692-final-settings-contract.test.ts), so the two kinds compare directly.  Used by
 * `normalizeRotationModelSelection` so a save reports as a duplicate exactly what a run would
 * collapse (ST-4692 final review, settings-contract-1), by `sameModelRepeats` and by
 * `modelIdSetMembers`.
 *
 * ST-4692 final repair (S-B): an entry a run ignores (an unmarked retired tick) is keyed in its
 * own namespace, by its catalog row, so it never shares a key with a member the run serves (a
 * retired "gpt-5.6-sol" tick and a served "gpt-5-6-sol" are two identities), while two spellings
 * of one ignored row still share one.
 */
function setEntryKey(serving: SetEntryServing, entry: string): string {
  if (serving.kind === "offered") return serving.id;
  if (serving.kind === "as-typed") return ownModelId(serving.id) || serving.id.toLowerCase();
  const id = setMemberModelId(entry);
  return `${IGNORED_ENTRY_KEY_PREFIX}${(displaySlugFor(id) || id).toLowerCase()}`;
}

/** `setEntryKey` of one stored entry. */
function setEntryRunKey(entry: string): string {
  return setEntryKey(setEntryServing(entry), entry);
}

/** One stored entry the run leaves out as the same model as another (`sameModelRepeats`). */
export interface SameModelRepeat {
  /** The stored entry left out (trimmed; a `custom:` marker kept). */
  entry: string;
  /** The stored entry served in its place (trimmed; a `custom:` marker kept). */
  sameAs: string;
}

/**
 * The one rule for which of several entries of one model a run serves (ST-4692 final repair S-C
 * and S-D), shared by `rotationSetSelection(...).repeats` and `sameModelRepeats`: among the
 * entries the run serves (never an ignored one), entries with one `setEntryKey` are one member;
 * the member is served from the first OFFERED catalog row among them, else from the first entry,
 * and every other entry is a repeat of that one.  This is what `rotationSetSelection` does: an
 * offered row is served whatever the order, and an as-typed spelling of it is dropped (its loop and
 * final filter); of several as-typed spellings the first is served.
 */
function sameModelRepeatsOf(raw: readonly unknown[]): SameModelRepeat[] {
  return sameModelRepeatsAt(raw).map(({ entry, sameAs }) => ({ entry, sameAs }));
}

/** `sameModelRepeatsOf` with the position of each repeat in `raw`, so a caller can skip the repeat
 *  itself and never an identical copy of it that the run serves (["x", "x"]: the second "x"). */
function sameModelRepeatsAt(raw: readonly unknown[]): Array<SameModelRepeat & { index: number }> {
  const items: Array<{ entry: string; key: string; offered: boolean; index: number }> = [];
  raw.forEach((value, index) => {
    if (typeof value !== "string" || !value.trim()) return;
    const entry = value.trim();
    const serving = setEntryServing(entry);
    if (serving.kind === "ignored") return;
    items.push({ entry, key: setEntryKey(serving, entry), offered: serving.kind === "offered", index });
  });
  const servedAt = new Map<string, number>();
  items.forEach((item, at) => {
    const current = servedAt.get(item.key);
    if (current === undefined || (item.offered && !items[current]!.offered)) servedAt.set(item.key, at);
  });
  const repeats: Array<SameModelRepeat & { index: number }> = [];
  items.forEach((item, at) => {
    const served = servedAt.get(item.key)!;
    if (served !== at) repeats.push({ entry: item.entry, sameAs: items[served]!.entry, index: item.index });
  });
  return repeats;
}

/**
 * Each entry of a stored Green Model(s) / Red Model(s) list that a run leaves out because another
 * entry is the same model, with the entry served in its place (ST-4692 final repair S-D; owner
 * ruling 1).  The same rule and the same entries as `rotationSetSelection(list).repeats`.  Both
 * fields are stored entries (trimmed; a `custom:` marker kept): strip the marker with
 * `setMemberModelId` before showing one.  Stored order.  Pure and client-safe.  Empty for a list
 * with no repeat, and for anything that is not an array.
 */
export function sameModelRepeats(list: readonly string[]): SameModelRepeat[] {
  return Array.isArray(list) ? sameModelRepeatsOf(list) : [];
}

/** A stored entry's model id as a same-model sentence names it: the `custom:` marker removed, cut
 *  to 64 characters (`cutModelId`). */
function shownRepeatEntry(entry: string): string {
  return cutModelId(setMemberModelId(entry) || (typeof entry === "string" ? entry.trim() : ""));
}

/**
 * Why a run leaves out a stored entry of a Green Model(s) / Red Model(s) list that is the same
 * model as another entry (`sameModelRepeats`: `entry` left out, `sameAs` served in its place),
 * after the entry's name (ST-4692 r3, W4; owner ruling 1: one wording on every surface).  Defined
 * once and used by the Strategy page (the sentence outside the list and the row label in the
 * list, app/console/strategy/rotation-models.tsx) and by the run's Model Notes
 * (`repeatedChosenEntryNote` in ./model-rotation, listed under "Chosen models left out").
 *
 *   - Both name one model id, ignoring letter case (an exact repeat, or a bare id and its `custom:`
 *     copy): "listed more than once, so a run uses it once".
 *   - Otherwise: "the same model as <sameAs>, so a run uses it once", with `sameAs` named without
 *     its marker and cut to 64 characters.
 *
 * Pure and client-safe.  The web page's save sentence for a left-out `duplicate`
 * (`droppedModelEntrySentence` in ./model-set-labels) uses `sameModelRepeatSentence` too, naming
 * the entry the save kept (`droppedDuplicateKeptEntry`, read from the stored list); where that is
 * not known (the contract item carries no `sameAs`) it says "another entry".
 */
export function sameModelRepeatReason(entry: string, sameAs: string): string {
  const left = setMemberModelId(entry) || (typeof entry === "string" ? entry.trim() : "");
  const kept = setMemberModelId(sameAs) || (typeof sameAs === "string" ? sameAs.trim() : "");
  if (left.toLowerCase() === kept.toLowerCase()) return "listed more than once, so a run uses it once";
  return `the same model as ${cutModelId(kept)}, so a run uses it once`;
}

/** The whole sentence for one same-model repeat: "<entry> is <sameModelRepeatReason>." (W4). */
export function sameModelRepeatSentence(entry: string, sameAs: string): string {
  return `${shownRepeatEntry(entry)} is ${sameModelRepeatReason(entry, sameAs)}.`;
}

/**
 * Sort a stored rotation set into catalog models, members served as typed and ignored entries.
 * Tolerates stored data that bypassed the route (non-array, non-strings, non-canonical spellings).
 * Members are distinct by their OWN id (lead decision D4, `ownModelId`): a tick and a hand-typed
 * copy of one model, or two letter-case spellings of one custom id, are one member, and a custom
 * sibling of a catalog model (claude-3-5-sonnet-20241022 next to claude-sonnet-latest) is its own.
 * The entries left out as the same model as another are listed in `repeats` (ST-4692 final repair
 * S-C), so a caller can say so; what is served is unchanged.
 */
export function rotationSetSelection(raw: unknown): RotationSetSelection {
  if (!Array.isArray(raw)) return { catalog: [], custom: [], ignored: [] };
  const wanted = new Set<string>();
  const custom: string[] = [];
  const customSeen = new Set<string>();
  const ignored: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const trimmed = entry.trim();
    const serving = setEntryServing(trimmed);
    if (serving.kind === "ignored") {
      ignored.push(trimmed);
      continue;
    }
    if (serving.kind === "offered") {
      wanted.add(serving.id);
      continue;
    }
    const key = ownModelId(serving.id) || serving.id.toLowerCase();
    if (customSeen.has(key) || wanted.has(key)) continue;
    customSeen.add(key);
    custom.push(serving.id);
  }
  // An as-typed member whose own id is also an offered tick is that tick, not a second member.
  const catalog = CATALOG_DISPLAY_SLUGS.filter((slug) => wanted.has(slug));
  const repeats = sameModelRepeatsOf(raw).map((repeat) => repeat.entry);
  return {
    catalog,
    custom: custom.filter((id) => !catalog.includes(ownModelId(id))),
    ignored,
    ...(repeats.length > 0 ? { repeats } : {})
  };
}

/**
 * The served model ids of a stored set in STORED order (lead decision D3): an offered row as its
 * display slug (a legacy alias and an owner-migrated retired row as the current model), a
 * hand-typed retired row as its display slug, a custom id as typed; ignored entries dropped; each
 * member once (by own id).  Never contains the marker or the sentinel, so the result can be handed
 * to a provider, a prompt, a log line or a screen.  Pure: says nothing about keys or routes; a
 * server caller still checks that a member can be served for the user (model-rotation.ts).
 */
export function servableSetMemberIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const serving = setEntryServing(entry.trim());
    if (serving.kind === "ignored") continue;
    const key = ownModelId(serving.id) || serving.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(serving.id);
  }
  return ids;
}

/**
 * The members of a stored list a count on screen counts (ST-4692 repair web-5): each model the
 * list names ONCE, as the model id of its first entry (marker removed), in stored order.  Callers
 * use the count only.
 *
 * Left out, because a run never uses them and the next save drops them (`legacy_entry`): blank
 * entries, the sentinel, text that is not a model id (`nonModelListEntries`), and a model id
 * longer than 64 characters (`overLongListEntries`).
 *
 * Two entries name one model when they are the same id (any letter case, with or without the
 * `custom:` marker; the rule before this repair) OR the run gives them one identity
 * (`setEntryRunKey`), and through any chain of such links, so the count never depends on the
 * stored order.
 *
 * ST-4692 final repair (S-E): the run-identity link is new, so a stored pair the run serves as one
 * member counts once ("gpt-6-luna" and "custom:openai/gpt-6-luna", "gpt-6-1-sol" and
 * "custom:gpt-6.1-sol"; `sameModelRepeats` names the pair), and an over-long id no longer counts as
 * a chosen model.  Before, both counted, so the page could offer a pick method for "two or more"
 * models while the run had one.  An unmarked retired tick keeps its count as before: once, unless
 * it is the same id as another entry (its hand-typed copy, which the run serves); a served twin
 * spelling does not absorb it, because the run keys an ignored tick apart (S-B), so the Strategy
 * page keeps the checklist that shows it under No Longer Offered (seat-mode.ts, console-ui-4).
 *
 * Callers (all count with `.length`): seat-mode.ts `seatModeView` (one model shown in the select
 * when the count is 1; `draws` when it is 2 or more), rotation-models.tsx (the "N chosen" line and
 * the failover-limit note), page.tsx (the team summary line, the "can run" note, and Use This List).
 */
export function modelIdSetMembers(list: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  // Union-find over the counted entries; a group's root is its first entry.
  const parent: number[] = [];
  const root = (index: number): number => {
    let at = index;
    while (parent[at] !== at) at = parent[at] = parent[parent[at]!]!;
    return at;
  };
  const firstWithKey = new Map<string, number>();
  const link = (key: string, index: number) => {
    const other = firstWithKey.get(key);
    if (other === undefined) {
      firstWithKey.set(key, index);
      return;
    }
    const [a, b] = [root(index), root(other)];
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
  };
  for (const entry of list as readonly unknown[]) {
    if (typeof entry !== "string") continue;
    const id = setMemberModelId(entry);
    if (!id || isModelRotationSentinel(id) || !isModelIdText(id) || id.length > ROTATION_SELECTION_MAX_ID_LENGTH) continue;
    const index = ids.length;
    ids.push(id);
    parent.push(index);
    link(`id ${id.toLowerCase()}`, index);
    link(`run ${setEntryRunKey(entry)}`, index);
  }
  return ids.filter((_, index) => root(index) === index);
}

/**
 * Why a run leaves out, and the next save drops, a model id over the length cap (ST-4692 final
 * repair S-E; owner ruling 1).  Reads after the entry's name: "<id> is longer than 64 characters".
 * The Strategy page (rotation-models.tsx) and the run's Model Notes (`ignoredChosenEntryNote` in
 * ./model-rotation) use these words.  The save response does NOT: it reports such an entry as
 * `legacy_entry`, whose sentence (`droppedModelEntrySentence` in ./model-set-labels) is generic
 * because the contract item cannot tell one legacy kind from another (ST-4692 r3, W4d).
 */
export const OVER_LENGTH_MODEL_ID_REASON = `longer than ${ROTATION_SELECTION_MAX_ID_LENGTH} characters`;

/**
 * The stored entries of a Green Model(s) / Red Model(s) list whose model id (after a `custom:`
 * marker) is model-id text longer than 64 characters (ST-4692 final repair S-E): the run ignores
 * such an entry in a chosen list (`rotationSetSelection(...).ignored`), and the next save drops it
 * as `legacy_entry`.  Each trimmed, the marker kept, in stored order, once.  Text that is not a
 * model id at all is `nonModelListEntries` instead, never both.  A named fallback list measures the
 * WHOLE entry, marker included (`fallbackModelEntryError`), so this is not its rule.  Pure and
 * client-safe; tolerates stored data that is not an array or holds non-strings.
 */
export function overLongListEntries(list: readonly string[]): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const entry of list as readonly unknown[]) {
    if (typeof entry !== "string") continue;
    const id = setMemberModelId(entry);
    const trimmed = entry.trim();
    if (id.length > ROTATION_SELECTION_MAX_ID_LENGTH && isModelIdText(id) && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** Stored list entries that are not model ids (the old "every offered model" marker, or an id with
 *  a character outside `isModelIdText`): never used by a run, dropped and reported by the next save
 *  (ST-4692 repair web-5, S10).  Each as its model id (marker removed), stored order, once. */
export function nonModelListEntries(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const entry of list as unknown[]) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const id = setMemberModelId(entry) || entry.trim();
    if ((isModelRotationSentinel(id) || !isModelIdText(id)) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** True when a seat's stored list names at least one member (lead decision D2): such a set is the
 *  seat's only pool.  An absent list, an empty one, or one holding only blanks and the sentinel is
 *  not a set: the seat draws from every offered model (the stored "many"). */
export function isConfiguredModelSet(raw: unknown): boolean {
  return plainSetMemberIds(Array.isArray(raw) ? (raw as string[]) : undefined).length > 0;
}

/**
 * A concrete model that stands in for a seat whose stored value is the rotation sentinel, for
 * consumers that run OUTSIDE a strategy run: the first catalog member of the seat's set in stored
 * order (an offered row, or a hand-typed retired row, per D3).  Undefined when the seat has no set
 * (it draws from the whole pool) or when its set holds only custom ids.  Pure, so the console can
 * show it; it cannot know whether the user holds a key.  Server callers that are about to CALL the
 * model use `servableSeatSetMember` in ./model-rotation, which also checks the key and the route
 * (ST-4692 review, verify-sets-2).
 */
export function representativeSeatModel(
  policy: { llmRotationModels?: unknown; redTeamRotationModels?: unknown } | null | undefined,
  seat: "green" | "red"
): string | undefined {
  const raw = seat === "green" ? policy?.llmRotationModels : policy?.redTeamRotationModels;
  return servableSetMemberIds(raw).find((id) => displaySlugFor(id) !== "");
}

/** The stored seat fields `storedSeatModelLines` and `isOwnerExplicitSameModelPair` read. */
export type StoredSeatModelPolicy = Pick<TradingPolicy, "llmModel" | "llmRotationModels" | "redTeamLlmModel" | "redTeamRotationModels">;

/**
 * The distinct model LINES one seat's STORED choice can ever resolve to, before any eligibility,
 * key, cooldown or catalog-retirement check.  A line is `canonicalModelId` of an id, the same
 * identity `isSameModelLine` compares, so this list and the "Red must not be the proposer" check
 * can never disagree about what "the same model" means.
 *
 *   - Single Model seat (`llmModel` / `redTeamLlmModel` is a model id): that one line.
 *   - Unset or blank seat: [].
 *   - Model Set seat (the seat model is the rotation sentinel): the lines of its stored members
 *     (`llmRotationModels` / `redTeamRotationModels`), in stored order, each once, counted on what
 *     a save of that list KEEPS (ST-4692 r3, W1), so a save that only tidies the list can never
 *     change the answer (and with it D1's `isOwnerExplicitSameModelPair`):
 *       - left out: blank entries, a bare `custom:` marker, and every entry a save drops when it is
 *         already stored (`isLegacyRefusedModelEntry`: the sentinel, text that is not a model id,
 *         an id over 64 characters);
 *       - left out: each entry the run serves as the same model as another
 *         (`sameModelRepeats`, by position, so the served copy of an exact repeat still counts),
 *         which is the entry a save drops as `duplicate` (or keeps beside its `custom:` twin);
 *       - each remaining entry's line is `canonicalModelId` of its model id (marker removed).
 *     Every other stored entry counts, also one a run would not serve today (a retired tick, a
 *     member with no key): the owner chose it, a save keeps it, so it is evidence that the seat
 *     was not put on one model.  Before W1 a pair such as ["gpt-6-1-sol", "gpt-6.1-sol"] counted
 *     two lines (canonicalModelId keeps the typed twin apart) while the save stored one, so D1
 *     flipped from "held" to "explicit pair" on a save that only dropped the repeat.
 *   - Model Set seat with no stored members (it draws from every offered model), or whose stored
 *     entries are all left out above: [].  Callers must read that as "many", not as "none"; tell
 *     the two empty cases apart by the seat model.
 *
 * Pass the STORED policy.  A strategy run works on a run-scoped copy in which the sentinel has
 * already been replaced by the model it drew (`runPolicy` in src/lib/strategy.ts); on that copy a
 * drawn seat looks like a Single Model seat, and the answer would be wrong.
 *
 * Tolerates stored data that bypassed the route (a set that is not an array, entries that are not
 * strings) and a missing policy.
 */
export function storedSeatModelLines(policy: StoredSeatModelPolicy | null | undefined, seat: "green" | "red"): string[] {
  const stored: unknown = seat === "green" ? policy?.llmModel : policy?.redTeamLlmModel;
  const seatModel = typeof stored === "string" ? stored.trim() : "";
  if (!seatModel) return [];
  if (!isModelRotationSentinel(seatModel)) {
    const line = canonicalModelId(seatModel);
    return line ? [line] : [];
  }
  const storedList: unknown = seat === "green" ? policy?.llmRotationModels : policy?.redTeamRotationModels;
  if (!Array.isArray(storedList)) return [];
  const list = storedList as readonly unknown[];
  const repeatAt = new Set(sameModelRepeatsAt(list).map((repeat) => repeat.index));
  const lines: string[] = [];
  list.forEach((entry, index) => {
    if (typeof entry !== "string" || repeatAt.has(index) || isLegacyRefusedModelEntry(entry)) return;
    const id = setMemberModelId(entry);
    if (!id) return;
    const line = canonicalModelId(id);
    if (line && !lines.includes(line)) lines.push(line);
  });
  return lines;
}

/**
 * True only when the owner explicitly put the same single model on both seats: each seat's stored
 * choice resolves to exactly one model line and the two lines are equal.  That holds for two Single
 * Model seats on one line, a Single Model seat plus a one-line set on that line, and two one-line
 * sets on one line.  False when either seat is unset, when either seat can resolve to more than one
 * line (a set holding two lines, or the sentinel with no stored members), and when the lines differ.
 *
 * Standing rulings: Red must not review with the model that proposed, EXCEPT when the owner
 * explicitly chose one model for both seats (owner revision 2026-07-07).  This is that exception,
 * and nothing wider: a pairing that only arises from a draw, a cooldown or a failover is never
 * explicit.  For that reason it must be given the STORED policy, never a run-scoped copy that
 * already carries the drawn models (see `storedSeatModelLines`).
 *
 * A custom sibling id of one family is the same line as the family's catalog row
 * (claude-3-5-sonnet-20241022 and claude-sonnet-latest), exactly as in `isSameModelLine`.
 */
export function isOwnerExplicitSameModelPair(policy: StoredSeatModelPolicy | null | undefined): boolean {
  const green = storedSeatModelLines(policy, "green");
  const red = storedSeatModelLines(policy, "red");
  return green.length === 1 && red.length === 1 && green[0] === red[0];
}
