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

/** True when an entry is refused only by the ST-4692 review's rules (the rotation sentinel, or a
 *  character outside `isModelIdText`), so a list stored before them may still hold it. */
function isLegacyRefusedModelEntry(entry: unknown): entry is string {
  if (typeof entry !== "string") return false;
  const id = setMemberModelId(entry);
  return id !== "" && (isModelRotationSentinel(id) || !isModelIdText(id));
}

/**
 * For PUT /api/policy: drop an entry the new rules would refuse when that SAME entry is already in
 * the stored list.  The Strategy page resends a seat's whole list on every edit, so without this a
 * set or fallback list saved before the rules existed could never be edited again (every save
 * would answer 400 over an entry the owner cannot see to remove).  A newly typed bad entry is
 * still refused.  Non-arrays come back unchanged for the caller's own shape check.
 */
export function withoutStoredLegacyModelEntries(sent: unknown, stored: unknown): unknown {
  if (!Array.isArray(sent)) return sent;
  const storedEntries = new Set(
    (Array.isArray(stored) ? (stored as unknown[]) : []).filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim())
  );
  return (sent as unknown[]).filter((entry) => !(isLegacyRefusedModelEntry(entry) && storedEntries.has(entry.trim())));
}

/**
 * Check one entry of a named fallback list (`llmFallbackModels` / `redTeamFallbackModels`) for PUT
 * /api/policy.  Blank entries keep today's meaning (skipped at run time).  The rotation sentinel is
 * a seat value, never a model, and an id with characters outside `isModelIdText` is refused.
 * Returns an error sentence, or undefined when the entry is acceptable.
 */
export function fallbackModelEntryError(field: "llmFallbackModels" | "redTeamFallbackModels", entry: string): string | undefined {
  const id = entry.trim();
  if (!id) return undefined;
  if (isModelRotationSentinel(id)) return `${field} cannot hold the rotation setting; list model ids only.`;
  if (id.length > ROTATION_SELECTION_MAX_ID_LENGTH) {
    return `${field} entries must be model ids of at most ${ROTATION_SELECTION_MAX_ID_LENGTH} characters.`;
  }
  if (!isModelIdText(id)) return `${field} entries may use only letters, digits and . _ : / ~ - characters.`;
  return undefined;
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
 */
export function normalizeRotationModelSelection(
  field: RotationSelectionField,
  raw: unknown
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.some((m) => typeof m !== "string")) {
    return { ok: false, error: `${field} must be an array of model-id strings.` };
  }
  const lengthError = `${field} entries must be non-empty model ids of at most ${ROTATION_SELECTION_MAX_ID_LENGTH} characters.`;
  const seen = new Set<string>();
  const seenHandTyped = new Set<string>();
  const value: string[] = [];
  for (const entry of raw as string[]) {
    const trimmed = entry.trim();
    const id = setMemberModelId(trimmed);
    if (trimmed.length === 0 || !id || id.length > ROTATION_SELECTION_MAX_ID_LENGTH) {
      return { ok: false, error: lengthError };
    }
    if (isModelRotationSentinel(id)) {
      return { ok: false, error: `${field} cannot hold the rotation setting; list model ids only.` };
    }
    if (!isModelIdText(id)) {
      return { ok: false, error: `${field} entries may use only letters, digits and . _ : / ~ - characters.` };
    }
    if (isHandTypedSetMember(trimmed)) {
      const marked = handTypedSetMember(trimmed);
      const key = marked.toLowerCase();
      if (seenHandTyped.has(key)) continue;
      seenHandTyped.add(key);
      value.push(marked);
      continue;
    }
    const canonical = canonicalRotationModelId(trimmed);
    // A catalog id is already its display slug; a custom id keeps its spelling but is compared
    // without regard to letter case, the way the run reads it.
    const key = displaySlugFor(canonical) ? canonical : canonical.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    value.push(canonical);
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

/**
 * Sort a stored rotation set into catalog models, members served as typed and ignored entries.
 * Tolerates stored data that bypassed the route (non-array, non-strings, non-canonical spellings).
 * Members are distinct by their OWN id (lead decision D4, `ownModelId`): a tick and a hand-typed
 * copy of one model, or two letter-case spellings of one custom id, are one member, and a custom
 * sibling of a catalog model (claude-3-5-sonnet-20241022 next to claude-sonnet-latest) is its own.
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
  return { catalog, custom: custom.filter((id) => !catalog.includes(ownModelId(id))), ignored };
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
 *     (`llmRotationModels` / `redTeamRotationModels`), in stored order, each once.  The hand-typed
 *     marker is stripped; blank entries and the sentinel are dropped.  Every other stored entry
 *     counts, also one a run would not serve today (a retired tick, a member with no key): the
 *     owner chose it, so it is evidence that the seat was not put on one model.
 *   - Model Set seat with no stored members (it draws from every offered model): [].  Callers must
 *     read that as "many", not as "none"; tell the two empty cases apart by the seat model.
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
  const lines: string[] = [];
  for (const id of plainSetMemberIds(seat === "green" ? policy?.llmRotationModels : policy?.redTeamRotationModels)) {
    const line = canonicalModelId(id);
    if (line && !lines.includes(line)) lines.push(line);
  }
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
