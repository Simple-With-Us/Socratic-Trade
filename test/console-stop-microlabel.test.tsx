/** ST-4720 (ST-4667 item 5) — the phone web console's run-state control.
 *
 *  The control is icon-only below 640px, and an icon alone does not say what it does.  From
 *  390px it carries a one-frame word ABOVE the icon: the word is absolutely positioned, so it
 *  costs height and not width (the account scope keeps its readable width in the phone bar),
 *  and the icon stays centred in the control row with the control's 44px touch target.  Below
 *  390px nothing changes, which the accessibility spec allows at the smallest breakpoint
 *  (docs/settings-navigation-redesign/spec/11-accessibility-responsive-mobile.md, 5.2 rule 2:
 *  an icon-only STOP keeps its aria-label and a 44x44 target).
 *
 *  This repo's vitest setup is node-only (no jsdom, no testing-library), so the component is
 *  checked with renderToStaticMarkup and the breakpoint rules are checked against the CSS
 *  itself. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "../app/dashboard-types";
import { RunStateButton } from "../app/console/components/chrome";
import { ConsoleStore, initialConsoleState } from "../app/console/lib/console-store";
import { ConsoleStoreContext } from "../app/console/lib/useConsoleData";
import type { TradingPolicy } from "../src/lib/types";
import { strategyPageSnapshot } from "./helpers/strategy-page-snapshot";

const CONSOLE_CSS = readFileSync(resolve(process.cwd(), "app/console/console.css"), "utf8");

function snapshot(systemState: TradingPolicy["systemState"]): DashboardSnapshot {
  // The shared typed snapshot helper, not a force-cast (Kody's "no silent type escapes" rule):
  // a field the snapshot gains, loses or changes is a tsc error here.
  return strategyPageSnapshot({ systemState });
}

function render(systemState: TradingPolicy["systemState"]): string {
  const store = new ConsoleStore({ ...initialConsoleState(), snapshot: snapshot(systemState) });
  return renderToStaticMarkup(
    <ConsoleStoreContext.Provider value={store}>
      <RunStateButton snapshot={snapshot(systemState)} />
    </ConsoleStoreContext.Provider>
  );
}

/** The 390px..639px band, up to its closing brace at column 0. */
function microlabelBand(): string {
  const match = CONSOLE_CSS.match(
    /@media \(min-width: 390px\) and \(max-width: 639px\) \{[\s\S]*?\n\}/
  );
  if (!match) throw new Error("the 390px..639px run-state band is missing from console.css");
  return match[0];
}

describe("ST-4720 — the console's run-state micro-label", () => {
  it("carries a word in every run state, and hides it from assistive technology", () => {
    const running = render("active");
    expect(running).toContain('class="con-run-state-microlabel"');
    expect(running).toContain('aria-hidden="true"');
    expect(running).toMatch(/con-run-state-microlabel[^>]*>\s*Stop\s*</);
    expect(render("halted")).toMatch(/con-run-state-microlabel[^>]*>\s*Start\s*</);
    expect(render("close_only")).toMatch(/con-run-state-microlabel[^>]*>\s*Resume\s*</);
  });

  it("keeps the accessible name on the button itself", () => {
    expect(render("active")).toContain('aria-label="Stop Agent"');
    expect(render("halted")).toContain('aria-label="Start Agent"');
    expect(render("close_only")).toContain('aria-label="Resume Agent"');
  });

  it("keeps the icon and the full label in the button", () => {
    const running = render("active");
    expect(running).toContain("<svg");
    expect(running).toContain('class="con-run-state-label"');
    expect(running).toContain("Stop Agent");
  });

  it("shows the word only from 390px, out of flow, with the 44px target intact", () => {
    // Hidden by default: the control is icon-only below 390px.
    const base = CONSOLE_CSS.match(/\.con-run-state-microlabel \{[^}]*\}/)?.[0] ?? "";
    expect(base).toContain("display: none");

    const band = microlabelBand();
    expect(band).toContain(".con-run-state-microlabel");
    expect(band).toContain("display: block");
    // Out of flow: the word adds height and never width, so the account scope keeps its room.
    expect(band).toContain("position: absolute");
    // The button grows so the word's line box and the icon have a real gap (the word needs
    // ~13.7px with its descender, the icon 15px, plus a gap) - Kody's finding on #5547.
    expect(band).toContain("min-height: 50px");
    // The longest word ("Resume") fits inside the button instead of painting over the border
    // into the neighbouring control - Kody's second finding on #5547.
    expect(band).toContain("min-width: 46px");
    expect(band).toContain("width: max-content");
    expect(band).toContain("white-space: nowrap");
    // The word uses the design system's smallest type token, never a hardcoded size.
    expect(band).toContain("font-size: var(--con-fs-2xs)");
    expect(band).not.toMatch(/font-size:\s*\d+px/);

    // The full label still takes over at 640px.
    expect(CONSOLE_CSS).toMatch(
      /@media \(min-width: 640px\) \{\s*\.con-run-state-label \{\s*display: inline;/
    );
  });
});
