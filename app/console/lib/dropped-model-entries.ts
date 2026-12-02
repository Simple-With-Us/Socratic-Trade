/** The model entries a Strategy page save left out, and why (ST-4692; owner, Dec 2, 2026: "never
 *  silently ignore anything").  PUT /api/policy answers `droppedEntries` beside the saved policy
 *  (src/lib/strategy-model-settings.ts): a stored entry refused by the newer rules, or a repeat.
 *  The page shows each one next to the field it came from, in the shared sentence
 *  (`droppedModelEntrySentence`, src/lib/model-set-labels.ts, also used by the iOS save sheet).
 *  Pure. */

import type { DroppedModelEntry } from "@/lib/model-rotation-selection";
import { droppedDuplicateKeptEntry, droppedModelEntriesMoreSentence, droppedModelEntrySentence } from "@/lib/model-set-labels";

/** The four model-list fields a save can report an entry from. */
export type DroppedModelEntryField = "llmRotationModels" | "redTeamRotationModels" | "llmFallbackModels" | "redTeamFallbackModels";

/** The `droppedEntries` of a PUT /api/policy body.  An absent field (an older server) or a
 *  malformed item is treated as nothing left out for that item; nothing here invents an entry. */
export function droppedModelEntriesFrom(body: unknown): DroppedModelEntry[] {
  if (!body || typeof body !== "object") return [];
  const list = (body as { droppedEntries?: unknown }).droppedEntries;
  if (!Array.isArray(list)) return [];
  const out: DroppedModelEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const { field, entry, reason } = item as { field?: unknown; entry?: unknown; reason?: unknown };
    if (typeof field !== "string" || typeof entry !== "string" || typeof reason !== "string") continue;
    // A reason code this build does not know is kept: `droppedModelEntrySentence` gives it a
    // generic sentence rather than dropping the item.
    out.push({ field, entry, reason: reason as DroppedModelEntry["reason"] });
  }
  return out;
}

/** The sentence for entries a save counted but did not list (`droppedEntriesTotal`, ST-4692
 *  repair S3/C1); "" when every one was listed or the server sent no total. */
export function droppedEntriesMoreFrom(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const listed = droppedModelEntriesFrom(body).length;
  return droppedModelEntriesMoreSentence(listed, (body as { droppedEntriesTotal?: unknown }).droppedEntriesTotal);
}

/** The sentences to show next to one field: one per entry the save left out of it.  A hand-typed
 *  entry is shown without its stored "custom:" marker (shared contract item 4), and the old "every
 *  offered model" marker as "an old setting" (`droppedModelEntrySentence`).  `response` (optional)
 *  is the save's own response: a `duplicate` left out of Green Model(s) / Red Model(s) is then said
 *  in the shared same-model words, naming the entry the save kept from the list it stored
 *  (`droppedDuplicateKeptEntry`); without it, or when the stored list cannot place the entry, the
 *  sentence says "another entry".  `sent` (optional) is the list the page sent for this field, so
 *  the kept entry is named in the spelling the page showed when the save only respelled it. */
export function droppedEntrySentencesFor(
  field: DroppedModelEntryField,
  entries: readonly DroppedModelEntry[],
  response?: unknown,
  sent?: unknown
): string[] {
  const stored = response && typeof response === "object" ? (response as Record<string, unknown>)[field] : undefined;
  return entries.filter((item) => item.field === field).map((item) => droppedModelEntrySentence(item, droppedDuplicateKeptEntry(item, stored, sent)));
}

function sameEntries(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((entry, i) => entry === b[i]);
}

/**
 * The list a field should show after a save that left entries out of it.  The page keeps its own
 * optimistic copy of what it sent, so without this the left-out entry would stay ticked beside the
 * notice and be sent again (and refused) on the next change.  Returns the saved list from the
 * response when the page still shows exactly what it sent; `undefined` (keep the page's own list)
 * when nothing was left out of that field, when the page has a newer list, or when the response
 * carries no list.
 */
export function listAfterDroppedSave(
  field: DroppedModelEntryField,
  shown: readonly string[] | null,
  sent: unknown,
  response: unknown,
  dropped: readonly DroppedModelEntry[]
): string[] | undefined {
  if (!dropped.some((item) => item.field === field)) return undefined;
  if (!shown || !Array.isArray(sent) || !sameEntries(shown, sent)) return undefined;
  const saved = response && typeof response === "object" ? (response as Record<string, unknown>)[field] : undefined;
  if (!Array.isArray(saved)) return undefined;
  return saved.filter((entry): entry is string => typeof entry === "string");
}

/** A fallback field's typed text still matches the list that was sent (so a left-out entry can be
 *  cleared from it).  The page splits the text on commas, as its save does. */
export function fallbackDraftMatches(draft: string | null, sent: unknown): boolean {
  if (draft === null || !Array.isArray(sent)) return false;
  const typed = draft.split(",").map((entry) => entry.trim()).filter(Boolean);
  return sameEntries(typed, sent);
}

/** Entries reported for a field this page does not show (a newer server), so they are not lost:
 *  the page shows them under the Models card instead. */
export function droppedEntriesForOtherFields(entries: readonly DroppedModelEntry[]): string[] {
  const known = new Set<string>(["llmRotationModels", "redTeamRotationModels", "llmFallbackModels", "redTeamFallbackModels"]);
  return entries.filter((item) => !known.has(item.field)).map((item) => droppedModelEntrySentence(item));
}
