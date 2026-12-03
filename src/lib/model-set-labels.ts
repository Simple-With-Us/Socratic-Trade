// model-set-labels.ts — the words the owner sees for each team's models, and the one rule for the
// pick method a team uses when none is saved (ST-4692, owner rulings 3, 4, 5 and 7, Dec 2, 2026).
//
// One source for the website console, the shared web and iOS contract fixture
// (test/policy-ios-contract-fixture.test.ts) and the tests, so the two clients cannot drift.  No
// server-only imports: the console imports this file.
//
// Owner ruling 3: plain words on screen.  Never "seat", "mode", "thin history", "sentinel",
// "rotation" or "Model Set".  The STORED values stay "random" and "thin-history", and the storage
// field names stay as they are; only what is shown changes.
import { isModelRotationSentinel } from "./llm-reasoning";
import {
  isHandTypedSetMember,
  resolveModelSetRotationMode,
  sameModelRepeatSentence,
  sameModelRepeats,
  setMemberModelId,
  storedSetEntryForm,
  type DroppedModelEntry
} from "./model-rotation-selection";
import type { ModelSetRotationMode } from "./types";

/** The gap between two sentences in one notice: a no-break space and a space, so HTML does not
 *  collapse it (the console's `SENTENCE_GAP`, app/console/lib/format.ts). */
const SENTENCE_GAP = "  ";

/** The one field per team that holds one or more models (owner ruling 4). */
export const MODEL_SET_TEAM_LABELS = {
  green: "Green Model(s)",
  red: "Red Model(s)"
} as const satisfies Record<"green" | "red", string>;

/** The two pick methods, by stored value (owner ruling 3). */
export const MODEL_SET_METHOD_LABELS = {
  random: "Equal odds",
  "thin-history": "Favor less-used models"
} as const satisfies Record<ModelSetRotationMode, string>;

/**
 * The method a team draws with: the stored value when it is "random" or "thin-history", and
 * "thin-history" ("Favor less-used models") when nothing is saved or the stored value is anything
 * else (owner ruling 5).  This is the run's own rule (`resolveModelSetRotationMode`), reused, so a
 * screen can never show one method while a run uses another.
 */
export function effectiveModelSetMethod(stored: unknown): ModelSetRotationMode {
  return resolveModelSetRotationMode(stored);
}

/** The label of the method a team draws with (`effectiveModelSetMethod`), never blank. */
export function modelSetMethodLabel(stored: unknown): string {
  return MODEL_SET_METHOD_LABELS[effectiveModelSetMethod(stored)];
}

/**
 * The attempt order, in one plain sentence for the screen (owner ruling 7).  The order itself is
 * the runner's (src/lib/model-rotation.ts); clients only show this sentence and carry no ordering
 * logic or ordering fields.
 */
export const MODEL_SET_ORDER_SENTENCE =
  "If a call fails, the team's other chosen models are tried first, then its fallback models in the order listed, and nothing else is used.";

/** The words for each model list field a settings save can report a left-out entry from
 *  (`DroppedModelEntry.field`).  The fallback labels are the Strategy page's own. */
export const MODEL_ENTRY_FIELD_LABELS = {
  llmRotationModels: MODEL_SET_TEAM_LABELS.green,
  redTeamRotationModels: MODEL_SET_TEAM_LABELS.red,
  llmFallbackModels: "Green Team Fallback Models",
  redTeamFallbackModels: "Red Team Fallback Models"
} as const;

/**
 * A left-out entry as a client reads it from a save's response: the server's `DroppedModelEntry`,
 * except that `reason` is any code the server sent, a known `DroppedModelEntryReason` or a newer
 * one this build does not know.  Such an item is kept and shown, never dropped (owner rule: never
 * silently ignore anything): `droppedModelEntrySentence` gives an unknown code its generic
 * sentence.  The server's own `DroppedModelEntry` stays the strict write contract.
 */
export type ReadDroppedModelEntry = Omit<DroppedModelEntry, "reason"> & { reason: string };

/** The label for a `DroppedModelEntry.field`; the field name itself for a field this file does not
 *  know (never blank). */
export function modelEntryFieldLabel(field: string): string {
  return (MODEL_ENTRY_FIELD_LABELS as Record<string, string>)[field] ?? field;
}

/** How a dropped entry is named on screen: the old "every offered model" marker is "an old
 *  setting" (never the raw marker, owner ruling 3; ST-4692 repair web-11), a hand-typed entry is
 *  shown without its `custom:` marker (contract item 4), anything else as the model reference. */
export function droppedEntryDisplayName(entry: string): string {
  const text = typeof entry === "string" ? entry.trim() : "";
  if (isModelRotationSentinel(text)) return "an old setting (not a model)";
  return setMemberModelId(text) || text;
}

/**
 * One plain sentence for one entry a save left out, for the save message on the Strategy page and
 * the iOS save sheet.  Keyed on the stable reason code (ST-4692 repair S3/C1: `legacy_entry`,
 * `duplicate`); a code this build does not know gets a generic sentence, never a broken one.
 *
 * ST-4692 r3 (W4c): `duplicate` used to read "<X> was listed more than once, so it was saved
 * once", false since the save keeps the entry the run serves (S-A): ["gpt-6-1-sol", "gpt-6.1-sol"]
 * keeps gpt-6.1-sol and reports gpt-6-1-sol, which was listed once and not saved.
 *
 * `sameAs` (optional): the entry the save kept in place of a `duplicate`
 * (`droppedDuplicateKeptEntry`).  With it, the sentence is the shared same-model sentence the
 * Strategy page and the run's Model Notes use (`sameModelRepeatSentence`, owner ruling 1: one
 * wording on every surface) followed by "The save left it out.", for example "Green Model(s):
 * gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.  The save left it out."
 * Without it (the contract item carries no `sameAs`; the iOS save sheet, a named fallback field,
 * or an entry the stored list cannot place), the sentence says "another entry".
 */
export function droppedModelEntrySentence(item: ReadDroppedModelEntry, sameAs?: string): string {
  const label = modelEntryFieldLabel(item.field);
  const name = droppedEntryDisplayName(item.entry);
  const reason: string = item.reason;
  if (reason === "duplicate" && typeof sameAs === "string" && sameAs.trim()) {
    return `${label}: ${sameModelRepeatSentence(item.entry, sameAs)}${SENTENCE_GAP}The save left it out.`;
  }
  if (reason === "duplicate") return `${label}: ${name} is the same model as another entry, so the save kept only the other one.`;
  if (reason === "legacy_entry") return `${label}: ${name} was removed because it is no longer allowed in a model list.`;
  return `${label}: ${name} was left out.`;
}

/** The two lists a save can report a `duplicate` from (a named fallback list never reports one:
 *  `normalizeStrategyModelPools` in ./strategy-model-settings). */
const CHOSEN_MODEL_LIST_FIELDS: readonly string[] = ["llmRotationModels", "redTeamRotationModels"];

/**
 * The entry a save kept in place of a `duplicate` it left out of Green Model(s) / Red Model(s), for
 * `droppedModelEntrySentence`'s `sameAs` (ST-4692 r3).  Read from the list the save STORED (the
 * PUT response carries the saved policy, so `response[item.field]`), never guessed.
 *
 * Why the stored list and not `sameModelRepeats` of the list the page sent: the save (S-A,
 * `normalizeRotationModelSelection`) compares unmarked entries and hand-typed (`custom:`) entries
 * only among themselves, and stores an unmarked entry as its catalog display slug, while
 * `sameModelRepeats` compares the whole list as sent.  The two name a different entry when one
 * model is both ticked and typed by hand (["gpt-6-luna", "custom:openai/gpt-6-luna",
 * "custom:gpt-6-luna"]: the save keeps "custom:openai/gpt-6-luna" in place of
 * "custom:gpt-6-luna", while the sent list's rule names "gpt-6-luna"), or when the kept entry was
 * sent in another spelling (["openai/gpt-6.1-sol", "gpt-6.1-sol"]: the save stores the first as
 * "gpt-6.1-sol").  For a group with one kind of entry and catalog spellings they agree.  So the
 * shared rule (`sameModelRepeats`) is applied to the stored entries of the left-out entry's own
 * group followed by the left-out entry: the save stores one entry per model in a group, so the
 * only repeat is the left-out entry, and its `sameAs` is the stored entry kept.
 *
 * `sentList` (optional): the list the page sent.  When the entry the Strategy page named before the
 * save (`sameModelRepeats` of the sent list) is the one the save stored as the kept entry, only in
 * the save's own spelling (["openai/gpt-6-luna", "gpt-6-luna"] stores "gpt-6-luna"), the sent
 * spelling is returned, so the save says what the page said ("gpt-6-luna is the same model as
 * openai/gpt-6-luna") instead of calling one listing a repeat of itself.
 *
 * undefined (the generic sentence) for another reason code, a named fallback field, a response
 * with no list, or an entry no stored entry stands for (an unmarked retired tick, which a run
 * never serves and `sameModelRepeats` therefore skips).
 */
export function droppedDuplicateKeptEntry(item: ReadDroppedModelEntry, storedList: unknown, sentList?: unknown): string | undefined {
  if (item.reason !== "duplicate" || !CHOSEN_MODEL_LIST_FIELDS.includes(item.field) || !Array.isArray(storedList)) return undefined;
  const entry = typeof item.entry === "string" ? item.entry.trim() : "";
  if (!entry) return undefined;
  const handTyped = isHandTypedSetMember(entry);
  const group = storedList.filter(
    (stored): stored is string => typeof stored === "string" && stored.trim() !== "" && isHandTypedSetMember(stored) === handTyped
  );
  const kept = sameModelRepeats([...group, entry]).find((repeat) => repeat.entry === entry)?.sameAs;
  if (!kept || !Array.isArray(sentList)) return kept;
  const sent = sentList.filter((value): value is string => typeof value === "string" && value.trim() !== "");
  const named = sameModelRepeats(sent).find((repeat) => repeat.entry === entry)?.sameAs;
  return named && storedSetEntryForm(named) === kept ? named : kept;
}

/** The sentence for the dropped entries a save counted but did not list (`droppedEntriesTotal`
 *  above the listed ones); "" when every one was listed. */
export function droppedModelEntriesMoreSentence(listed: number, total: unknown): string {
  if (typeof total !== "number" || !Number.isFinite(total) || total <= listed) return "";
  const more = Math.trunc(total) - listed;
  return `${more} more ${more === 1 ? "entry was" : "entries were"} also left out.`;
}
