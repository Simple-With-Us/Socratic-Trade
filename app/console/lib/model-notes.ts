/** "Model Notes": what a run did NOT use for a team, and why, in plain words (ST-4692; owner, Dec
 *  2, 2026: "never silently ignore anything for every single part of the app, I hate it when
 *  things are silently ignored").  Built from the receipt a run stamps on each proposal
 *  (`proposal.modelSelection.green` / `.red`, `SeatModelSelection` in src/lib/types.ts), so the
 *  approval card, the decision page and the home evidence rows say the same thing.  Also reads the
 *  run-level usage-budget sentences a run appends to its summary (src/lib/strategy.ts
 *  `appendModelNotes`).
 *
 *  Pure and defensive: the receipt comes from stored JSON that older runs wrote in other shapes, so
 *  every field is checked before it is shown, and anything malformed is left out of the list
 *  rather than shown as a broken line.  No jargon on screen: no "seat", "mode", "rotation", "thin
 *  history" or "Model Set" (owner ruling 3). */

import { isRecord } from "@/lib/is-record";
import { seatModelNoteLines } from "@/lib/model-note-lines";
import { splitRunSummaryNotes } from "@/lib/run-summary-notes";

// The line builder lives in src/lib so the run can put the same lines on a run summary (ST-4692
// repair S1); the console re-exports it.
export { seatModelNoteLines };

export type ModelNotesTeam = "green" | "red";

export interface TeamModelNotes {
  team: ModelNotesTeam;
  /** "Green Team" or "Red Team". */
  label: string;
  lines: string[];
}

const TEAM_LABELS: Record<ModelNotesTeam, string> = { green: "Green Team", red: "Red Team" };

/** Both teams' notes from a proposal's `modelSelection`, only the teams with something to say. */
export function proposalModelNotes(modelSelection: unknown): TeamModelNotes[] {
  // Stored JSON: a runtime guard, never a cast; each team's receipt is checked by the line builder.
  if (!isRecord(modelSelection)) return [];
  const teams: TeamModelNotes[] = [];
  for (const team of ["green", "red"] as const) {
    const lines = seatModelNoteLines(modelSelection[team]);
    if (lines.length > 0) teams.push({ team, label: TEAM_LABELS[team], lines });
  }
  return teams;
}

type ProposalRowWithReceipts = { id: string; proposal: { modelSelection?: unknown } };

/**
 * The linked proposal's model receipts (`proposal.modelSelection`) for the decision page's "Model
 * Notes".  The decision trace route sends only the Red hold receipt, so the page reads the receipts
 * from the console snapshot's pending and recent proposals.  `found` is false when the proposal is
 * not in the snapshot (an older decision): the page then says it could not read the notes.
 */
export function linkedProposalModelSelection(
  snapshot: { pendingProposals?: readonly ProposalRowWithReceipts[]; recentProposals?: readonly ProposalRowWithReceipts[] } | null | undefined,
  proposalId: string | undefined
): { found: boolean; modelSelection?: unknown } {
  if (!snapshot || !proposalId) return { found: false };
  const row =
    snapshot.pendingProposals?.find((candidate) => candidate.id === proposalId) ??
    snapshot.recentProposals?.find((candidate) => candidate.id === proposalId);
  return row ? { found: true, modelSelection: row.proposal.modelSelection } : { found: false };
}

/**
 * Split a run summary into its run-level model notes and the rest.  A run appends each note (a
 * usage-budget sentence, or what the Green Team's chain did not use on a run with no proposal)
 * after the sentence gap; the notes are the gap-separated parts that start with one of
 * `RUN_SUMMARY_NOTE_PREFIXES` ("Usage budget:", "Green Team:").  `rest` is the summary without
 * them, so a failed run's own text still reads (and is classified) as before, and a note is shown
 * once, in its own place.  One splitter for every reader (src/lib/run-summary-notes.ts).
 */
export function runSummaryModelNotes(summary: string | null | undefined): { notes: string[]; rest: string } {
  return splitRunSummaryNotes(summary);
}
