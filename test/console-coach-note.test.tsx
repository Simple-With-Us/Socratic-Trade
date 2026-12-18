/** ST-4725 WC-09 — a coach note that failed to save must not read like "Saved.".
 *
 *  The bug: one muted grey span printed the success and the failure alike, in the same size,
 *  color and place, with no alert role and no toast — so a reader in a hurry moved on believing
 *  the note reached the decision.  The failure's text was the raw response body at any
 *  length, so a proxy error page printed beside the button.  The textarea had no accessible
 *  name, the prefill chips used a chip tone that no stylesheet defines, and they had no touch
 *  floor.
 *
 *  The contract now: failure and success render apart — the failure carries role="alert", the
 *  "Note not saved." prefix, the negative color, a one-line truncate with the full text on the
 *  title; "Saved." renders in the positive color as a polite status.  The textarea is
 *  "Note to coach" for assistive tech, the chips are ghost buttons (44px, WC-06), and the typed
 *  note still survives a failure so Retry is a press away. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CoachNoteStatus } from "../app/console/coach-note-status";

const renderStatus = (message: string | null, failed: boolean): string =>
  renderToStaticMarkup(<CoachNoteStatus message={message} failed={failed} />);

describe("the coach note form's outcome copy", () => {
  it("renders the failure as an alert in the negative color, prefixed and truncated", () => {
    const html = renderStatus("Internal Server Error", true);
    expect(html).toMatch(
      /<span class="[^"]*text-\[color:var\(--con-neg\)\][^"]*" role="alert" title="Internal Server Error">/
    );
    expect(html).toContain("Note not saved.");
    expect(html).not.toContain("Saved.");
  });

  it("renders success in the positive color as a polite status", () => {
    const html = renderStatus("Saved.", false);
    expect(html).toMatch(/<span class="[^"]*text-\[color:var\(--con-pos\)\][^"]*" role="status">Saved\.<\/span>/);
    expect(html).not.toContain("Note not saved");
    expect(html).not.toMatch(/role="alert"/);
  });

  it("renders nothing while the send is in flight", () => {
    expect(renderStatus(null, false)).toBe("");
  });

  it("gives the textarea an accessible name", () => {
    const html = renderStatus(null, false);
    expect(html).toBe("");
    const form = readCoachForm();
    expect(form).toMatch(/aria-label="Note to coach"/);
    expect(form).toContain("What should Socratic Trade learn from this decision?");
  });

  it("sends the prefill chips through ghost buttons with the touch floor", () => {
    const html = readCoachForm();
    expect(html).not.toContain("con-chip-muted");
    expect(html).toMatch(/<Btn key=\{chip.id\} type="button" variant="ghost" size="sm"/);
  });

  it("keeps the failure split in the source, wired from the catch", () => {
    const source = readCoachForm();
    expect(source).toContain("const [noteFailed, setNoteFailed] = useState(false);");
    expect(source).toMatch(/catch \(error\) \{[\s\S]{0,200}setNoteFailed\(true\);/);
    // Success clears the failure flag, so a later "Saved." cannot inherit it.
    expect(source).toMatch(/setBusy\(true\);[\s\S]{0,120}setNoteFailed\(false\);/);
  });
});

function readCoachForm(): string {
  const source = readFileSync(resolve(process.cwd(), "app/console/page.tsx"), "utf8");
  const start = source.indexOf("function CoachNoteForm(");
  if (start < 0) throw new Error("could not slice CoachNoteForm");
  // CoachNoteForm is the file's last function; the old "// PR trigger" slice
  // end marker was stray end-of-file junk and is gone (report 2026-12-16
  // dead-code sweep), so the slice now runs to the end of the file.
  return source.slice(start);
}
