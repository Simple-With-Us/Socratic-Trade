/**
 * "Model Notes" lines: what a run did NOT use for a team, and why, in plain words (ST-4692; owner,
 * Dec 2, 2026: "never silently ignore anything for every single part of the app, I hate it when
 * things are silently ignored").  Built from the receipt a run stamps on each proposal
 * (`proposal.modelSelection.green` / `.red`, `SeatModelSelection` in ./types), so the approval
 * card, the decision page, the home evidence rows and a run summary say the same thing.
 *
 * Client-safe (type imports only): the console renders these lines, and the run (src/lib/strategy.ts)
 * puts the Green Team's lines on the summary of a run that kept no proposal (ST-4692 repair S1).
 *
 * Pure and defensive: the receipt comes from stored JSON that older runs wrote in other shapes, so
 * every field is checked before it is shown, and anything malformed is left out of the list rather
 * than shown as a broken line.  No jargon on screen: no "seat", "mode", "rotation", "thin history"
 * or "Model Set" (owner ruling 3).
 */

import type { ModelSkipNote } from "./types";

/** Why a chosen model could not run (the receipt's `unservableMembers` reasons that are about the
 *  model itself: a key, a route, the catalog, a pause).  Every other `unservableMembers` reason is
 *  a rule that left the model out on purpose (the proposer's line, the Red Team's line, the per-run
 *  limit), shown as "left out", not "could not run" (ST-4692 repair S6).  So is a stored entry that
 *  is not a model at all ("an old setting, not a model", "not a model ID"; ST-4692 final review,
 *  console-ui-3), a model id over the length cap ("longer than 64 characters"; ST-4692 final repair
 *  R-A) and an entry the run serves as the same model as another (R-B; since ST-4692 r3 W4 the
 *  reason is `sameModelRepeatReason`: "listed more than once, so a run uses it once" or "the same
 *  model as <id>, so a run uses it once"):
 *  none is a model that could not run, so each is deliberately NOT in this list. */
export const CHOSEN_MODEL_CANNOT_RUN_REASONS: ReadonlySet<string> = new Set([
  "no API key",
  "not offered for this API key",
  "not available on this route",
  "could not be resolved",
  "cooling down after an access error",
  "no longer offered",
  "provider paused after a rate or quota error"
]);

/** Why a Green named fallback is tried after the ones listed below it (D1; ST-4692 repair S5). */
export const NAMED_FALLBACK_MOVED_REASON = "tried after the other fallbacks: same model line the Red Team reviews with";

/** The start of a Red receipt reason that records a review-time usage-budget exception (D16;
 *  ST-4692 repair F5/S9).  Kept in `skippedFallbacks` with the cheaper reviewer as the model; the
 *  card names the reviewer that did review. */
export const BUDGET_REVIEW_NOTE_PREFIX = "budget downgrade not used:";

/** Red: the cheaper reviewer the usage budget picked is on the proposer's model line, so this one
 *  review did not use it (D16). */
export const BUDGET_REVIEW_NOT_USED_REASON = `${BUDGET_REVIEW_NOTE_PREFIX} same model line as the proposer`;

/** The start of a receipt reason for the model the usage budget put in place of a team's start
 *  when that model is neither one of the team's chosen models nor one of its named fallbacks, and
 *  was not called (ST-4692 final review, receipts-2).  Kept in `skippedFallbacks`; the line says it
 *  is the budget's model, never one of the team's own. */
export const BUDGET_MODEL_NOTE_PREFIX = "budget model not used:";

/** The receipt reason for the usage budget's model left uncalled for `reason` (receipts-2). */
export function budgetModelNotUsedReason(reason: string): string {
  return `${BUDGET_MODEL_NOTE_PREFIX} ${reason}`;
}

/** The old "every offered model" marker (`LLM_MODEL_ROTATION_SENTINEL` in ./llm-reasoning, kept as
 *  a literal so this file stays client-safe; pinned equal in test/console-model-notes.test.tsx). */
const OLD_DRAW_MARKER = "__rotate__";
/** What a receipt that stored the old marker as a model shows instead (the run's own words). */
const OLD_ENTRY_NOTE: ModelSkipNote = { model: "(old entry)", reason: "an old setting, not a model" };

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

function skipNotes(value: unknown): ModelSkipNote[] {
  if (!Array.isArray(value)) return [];
  const notes: ModelSkipNote[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { model, reason } = item as { model?: unknown; reason?: unknown };
    if (typeof model !== "string" || !model.trim()) continue;
    // ST-4692 final review (console-ui-3): a receipt stamped before the fix stored the old draw
    // marker as a chosen model "no longer offered".  The raw marker never reaches the screen.
    if (model.trim() === OLD_DRAW_MARKER) {
      if (!notes.some((note) => note.model === OLD_ENTRY_NOTE.model && note.reason === OLD_ENTRY_NOTE.reason)) notes.push({ ...OLD_ENTRY_NOTE });
      continue;
    }
    notes.push({ model: model.trim(), reason: typeof reason === "string" && reason.trim() ? reason.trim() : "no reason recorded" });
  }
  return notes;
}

const withReasons = (notes: readonly ModelSkipNote[]): string => notes.map((note) => `${note.model} (${note.reason})`).join(", ");

/**
 * The note lines for one team's receipt, in a fixed order.  Empty when there is nothing to say (a
 * single model that served, or no receipt).  `unavailable` is not repeated here: the Red card and
 * the run failure already show that sentence.
 */
export function seatModelNoteLines(selection: unknown): string[] {
  if (!selection || typeof selection !== "object") return [];
  const s = selection as Record<string, unknown>;
  const lines: string[] = [];
  if (s.sameModelFallback === true) lines.push("Red used the Green model as a last resort because no independent reviewer could run.");
  if (s.servedFrom === "named-fallback") lines.push("Served by one of the fallback models, not one of the chosen models.");
  const unservable = skipNotes(s.unservableMembers);
  // A model with no recorded reason was judged unable to run (older receipts carried only those).
  const cannotRun = unservable.filter((note) => note.reason === "no reason recorded" || CHOSEN_MODEL_CANNOT_RUN_REASONS.has(note.reason));
  const leftOut = unservable.filter((note) => !cannotRun.includes(note));
  if (cannotRun.length > 0) lines.push(`Chosen models that could not run: ${withReasons(cannotRun)}.`);
  if (leftOut.length > 0) lines.push(`Chosen models left out: ${withReasons(leftOut)}.`);
  const cooling = stringList(s.coolingMembers);
  if (s.coolingFailOpen === true) {
    // The pick drew from the paused models, but the failover after it skips paused models, so the
    // line never claims they were all used (ST-4692 repair S4).
    lines.push(
      cooling.length > 0
        ? `Every chosen model was paused after an access error, so the pick drew from them anyway: ${cooling.join(", ")}.`
        : "Every chosen model was paused after an access error, so the pick drew from them anyway."
    );
  } else if (cooling.length > 0) {
    lines.push(`Left out of the pick while paused after an access error: ${cooling.join(", ")}.`);
  }
  const demoted = stringList(s.demotedForFailures);
  if (demoted.length > 0) {
    // With Equal odds every model has the same chance, so a failing model's odds did not change.
    lines.push(
      s.mode === "set-random"
        ? `Failed twice or more in a row recently (Equal odds gives every model the same chance): ${demoted.join(", ")}.`
        : `Given lower odds after repeated failures: ${demoted.join(", ")}.`
    );
  }
  if (s.historyUnavailable === true) lines.push("History could not be read; equal odds were used.");
  const skipped = skipNotes(s.skippedFallbacks);
  const budget = skipped.filter((note) => note.reason.startsWith(BUDGET_REVIEW_NOTE_PREFIX));
  const budgetModel = skipped.filter((note) => note.reason.startsWith(BUDGET_MODEL_NOTE_PREFIX));
  const moved = skipped.filter((note) => note.reason === NAMED_FALLBACK_MOVED_REASON);
  const rest = skipped.filter((note) => !budget.includes(note) && !budgetModel.includes(note) && !moved.includes(note));
  for (const note of budget) {
    lines.push(`Usage budget: the cheaper reviewer ${note.model} did not review this trade (${note.reason.slice(BUDGET_REVIEW_NOTE_PREFIX.length).trim()}).`);
  }
  for (const note of budgetModel) {
    lines.push(`Usage budget: the cheaper model ${note.model} was not used (${note.reason.slice(BUDGET_MODEL_NOTE_PREFIX.length).trim()}).`);
  }
  if (moved.length > 0) {
    lines.push(`Fallback models tried after the ones listed below them, because they are on the model line the Red Team reviews with: ${moved.map((note) => note.model).join(", ")}.`);
  }
  if (rest.length > 0) lines.push(`Fallback models skipped: ${withReasons(rest)}.`);
  if (s.setTruncated === true) lines.push("Some entries were left off this record to keep it short.");
  return lines;
}
