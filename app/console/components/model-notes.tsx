"use client";

/** The compact "Model Notes" list (ST-4692; owner, Dec 2, 2026: "never silently ignore anything").
 *  Shown on the approval card and the decision page, only when a team's receipt has something to
 *  say: a fallback model served, chosen models that could not run, models paused or given lower
 *  odds, history that could not be read, fallback models skipped (Red's "same model line as the
 *  proposer" included), or a record that was shortened.  The lines come from ../lib/model-notes. */

import { proposalModelNotes } from "../lib/model-notes";

export function ModelNotesList({ modelSelection, className }: { modelSelection: unknown; className?: string }) {
  const teams = proposalModelNotes(modelSelection);
  if (teams.length === 0) return null;
  return (
    <section aria-label="Model Notes" className={className ?? "rounded-control border border-[color:var(--con-line)] p-3"}>
      <h3 className="con-card-title mb-1">Model Notes</h3>
      <div className="flex flex-col gap-1.5 text-[length:var(--con-fs-xs)] leading-relaxed text-[color:var(--con-muted)]">
        {teams.map((team) => (
          <div key={team.team}>
            <span className="font-semibold">{team.label}</span>
            <ul className="mt-0.5 list-disc pl-4">
              {team.lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
