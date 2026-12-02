/**
 * Run-level model notes inside a strategy run's summary (ST-4692; owner, Dec 2, 2026: "never
 * silently ignore anything for every single part of the app").
 *
 * A run appends each note to its `summary` after the repo's sentence gap (U+00A0 then a space), so
 * the Activity list, the Run Once poll and the run_failed notification all carry it.  Every note
 * starts with one of `RUN_SUMMARY_NOTE_PREFIXES`:
 *   - "Usage budget:" — what the usage budget did to the run's models (src/lib/usage-budget.ts
 *     `budgetRunModelNotes`);
 *   - "Green Team:" — what the Green Team's chain did not use, and why, for a run that stamped no
 *     proposal (src/lib/strategy.ts; a proposal carries the same facts on its own card).
 *
 * Every reader that classifies a summary (src/lib/strategy-run-failure.ts, the Run Once sheet's
 * `classifyRunFailure`) must split the notes off FIRST, so a note's words ("budget", "no API key",
 * "rate or quota error") never decide what a failure was (ST-4692 repair web-1).  Split before any
 * whitespace collapse: collapsing turns the U+00A0 the split keys on into a plain space.
 *
 * Client-safe: no imports.
 */

/** The sentence gap a run puts before each note (a real U+00A0, then a space). */
export const RUN_SUMMARY_NOTE_GAP = "  ";

/** The words every run-level model note starts with. */
export const RUN_SUMMARY_NOTE_PREFIXES = ["Usage budget:", "Green Team:"] as const;

function isRunSummaryNote(part: string): boolean {
  const text = part.trim();
  return RUN_SUMMARY_NOTE_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/**
 * Split a run summary into its run-level model notes and the rest.  `rest` is the summary without
 * the notes (so a failed run's own text reads, and is classified, as before); `notes` are the notes
 * in order, trimmed.  A summary with no note comes back unchanged as `rest`.
 */
export function splitRunSummaryNotes(summary: string | null | undefined): { notes: string[]; rest: string } {
  const text = typeof summary === "string" ? summary : "";
  if (!RUN_SUMMARY_NOTE_PREFIXES.some((prefix) => text.includes(prefix))) return { notes: [], rest: text };
  const parts = text.split(RUN_SUMMARY_NOTE_GAP);
  const notes = parts.filter(isRunSummaryNote).map((part) => part.trim());
  if (notes.length === 0) return { notes: [], rest: text };
  const rest = parts.filter((part) => !isRunSummaryNote(part)).join(RUN_SUMMARY_NOTE_GAP).trim();
  return { notes, rest };
}

/** The summary without its run-level model notes (for classifying a failure). */
export function runSummaryWithoutNotes(summary: string | null | undefined): string {
  return splitRunSummaryNotes(summary).rest;
}
