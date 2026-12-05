import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import {
  WCAG_AA_NON_TEXT_CONTRAST,
  WCAG_AA_SMALL_TEXT,
  compositeOver,
  contrastRatio,
  rgbaContrast,
  tokenRgba
} from "../app/console/lib/contrast";
import { isInteractiveTooltipTrigger } from "../app/console/lib/tooltip-trigger";
import { isTopmostFocusTrap, pushFocusTrap, releaseFocusTrap } from "../app/console/ui/focus-trap";

const CONSOLE_CSS = readFileSync(resolve(process.cwd(), "app/console/console.css"), "utf8");

function firstBlock(css: string, startMarker: string, endMarker: string): string {
  const start = css.indexOf(startMarker);
  const end = css.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) {
    throw new Error(`could not slice ${startMarker} .. ${endMarker}`);
  }
  return css.slice(start, end);
}

function tokenHex(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) {
    throw new Error(`missing ${name} in token block`);
  }
  return match[1].toLowerCase();
}

function allTokenHex(css: string, name: string): string[] {
  return [...css.matchAll(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`, "g"))].map((match) => match[1].toLowerCase());
}

describe("console light-theme chip contrast (#2561)", () => {
  const light = firstBlock(CONSOLE_CSS, ".console-root {", "/* ── DARK — one block");
  const tones: Array<{ name: string; token: string; softMix: number }> = [
    { name: "pos", token: "--con-pos", softMix: 0.11 },
    { name: "neg", token: "--con-neg", softMix: 0.1 },
    { name: "warn", token: "--con-warn", softMix: 0.12 },
    { name: "info", token: "--con-info", softMix: 0.12 },
    { name: "none", token: "--con-none", softMix: 0.1 }
  ];

  it("clears WCAG AA for small text on each tone-soft fill, not the plain surface", () => {
    for (const tone of tones) {
      const text = tokenHex(light, tone.token);
      const softOnWhite = compositeOver(text, tone.softMix, "#ffffff");
      const softOnSurface2 = compositeOver(text, tone.softMix, "#f4f6fa");
      expect(contrastRatio(text, softOnWhite), `${tone.name} on white soft ${text} / ${softOnWhite}`).toBeGreaterThanOrEqual(
        WCAG_AA_SMALL_TEXT
      );
      expect(
        contrastRatio(text, softOnSurface2),
        `${tone.name} on surface-2 soft ${text} / ${softOnSurface2}`
      ).toBeGreaterThanOrEqual(WCAG_AA_SMALL_TEXT);
    }
  });
});

describe("console dark faint contrast (#2561)", () => {
  it("lifts --con-faint once, on every theme signal, with AA headroom on surface-3", () => {
    expect(CONSOLE_CSS).not.toContain("@media (prefers-color-scheme: dark)");
    const dark = firstBlock(CONSOLE_CSS, "html.dark .console-root,", ".console-root ::selection");
    expect(dark).toContain('html[data-theme="dark"] .console-root');
    expect(dark).toContain('.console-root[data-theme="dark"]');
    const faint = tokenHex(dark, "--con-faint");
    expect(allTokenHex(CONSOLE_CSS, "--con-faint").filter((hex) => hex === "#969696")).toEqual([]);
    // Opaque surface-3 is the tightest reading of the dark wash.
    expect(contrastRatio(faint, "#2a2a2a")).toBeGreaterThan(WCAG_AA_SMALL_TEXT + 0.5);
  });
});

describe("console tooltip trigger a11y (#2561)", () => {
  it("treats a native button as already focusable and a chip/time as not", () => {
    expect(isInteractiveTooltipTrigger(createElement("button", { type: "button" }, "Go"))).toBe(true);
    expect(isInteractiveTooltipTrigger(createElement("span", null, "Held"))).toBe(false);
    expect(isInteractiveTooltipTrigger(createElement("time", { dateTime: "2026-08-17" }, "2m"))).toBe(false);
    expect(isInteractiveTooltipTrigger([createElement("span", { key: "a" }, "a"), createElement("span", { key: "b" }, "b")])).toBe(
      false
    );
  });
});

describe("console stacked-surface Escape ownership (#2561)", () => {
  it("gives Escape/Tab ownership only to the topmost trap", () => {
    const sheet = pushFocusTrap({ blocking: false });
    const drawer = pushFocusTrap({ blocking: false });
    expect(isTopmostFocusTrap(sheet)).toBe(false);
    expect(isTopmostFocusTrap(drawer)).toBe(true);
    releaseFocusTrap(drawer);
    expect(isTopmostFocusTrap(sheet)).toBe(true);
    releaseFocusTrap(sheet);
  });
});

describe("collapsible card keyboard focus (board bf05f16a)", () => {
  const PRIMITIVES = readFileSync(resolve(process.cwd(), "app/console/ui/primitives.tsx"), "utf8");

  it("does not strip the focus outline from the collapsible Card <summary>", () => {
    const summary = PRIMITIVES.match(/<summary[^>]*>/);
    expect(summary, "collapsible Card renders a <summary>").not.toBeNull();
    expect(summary![0]).not.toMatch(/outline-none|outline-hidden/);
  });

  it("gives the disclosure summary an explicit, visible :focus-visible ring", () => {
    const rule = CONSOLE_CSS.match(/\.con-disclosure\s*>\s*summary:focus-visible\s*\{([^}]*)\}/);
    expect(rule, "console.css has a .con-disclosure > summary:focus-visible rule").not.toBeNull();
    expect(rule![1]).toMatch(/outline:\s*2px\s+solid\s+var\(--con-accent\)/);
    expect(rule![1]).not.toMatch(/outline:\s*none/);
  });
});

describe("console input border contrast (board 2056ceab — #2561)", () => {
  // WCAG 1.4.11 (Non-text Contrast): UI component borders must be >= 3:1 against
  // the adjacent surface.  Inputs in the console are --con-input (border) on
  // --con-surface-2 (background).  Both are defined inside `.console-root {`
  // for the light theme, and re-defined in `.console-root[data-theme="dark"]`
  // for the dark theme.

  const LIGHT_SURFACE_2 = "#f4f6fa"; // matches what console-a11y.test.ts uses
  const DARK_SURFACE_2 = "#1c1c1c"; // opaque reading of dark surface-2

  function firstRgbaInBlock(css: string, startMarker: string, endMarker: string, token: string): string {
    const block = firstBlock(css, startMarker, endMarker);
    const v = tokenRgba(block, token);
    if (!v) throw new Error(`missing ${token} in block`);
    return v;
  }

  it("clears WCAG 1.4.11 non-text contrast (>= 3:1) on the light input border", () => {
    const border = firstRgbaInBlock(CONSOLE_CSS, ".console-root {", "/* ── DARK — one block", "--con-line-strong");
    const ratio = rgbaContrast(border, LIGHT_SURFACE_2);
    expect(ratio, `light input border ${border} on ${LIGHT_SURFACE_2}`).toBeGreaterThanOrEqual(WCAG_AA_NON_TEXT_CONTRAST);
  });

  it("clears WCAG 1.4.11 non-text contrast (>= 3:1) on the dark input border", () => {
    const border = firstRgbaInBlock(
      CONSOLE_CSS,
      "html.dark .console-root,",
      ".console-root ::selection",
      "--con-line-strong"
    );
    const ratio = rgbaContrast(border, DARK_SURFACE_2);
    expect(ratio, `dark input border ${border} on ${DARK_SURFACE_2}`).toBeGreaterThanOrEqual(WCAG_AA_NON_TEXT_CONTRAST);
  });

  it("keeps that dark border on the shared theme signals, not a second media-query block", () => {
    // The old media-query copy drifted to 0.14 alpha (1.54:1, fail WCAG 1.4.11).
    // One rule now lists html.dark and both data-theme selectors, so the border
    // cannot diverge across the two mechanisms.
    const dark = firstBlock(CONSOLE_CSS, "html.dark .console-root,", ".console-root ::selection");
    expect(dark).toContain('html[data-theme="dark"] .console-root');
    expect(dark).toContain('.console-root[data-theme="dark"]');
    expect(CONSOLE_CSS).not.toContain(".console-root:not([data-theme=\"light\"])");
    const border = tokenRgba(dark, "--con-line-strong");
    expect(border).toBeTruthy();
    const ratio = rgbaContrast(border!, DARK_SURFACE_2);
    expect(ratio, `shared dark input border ${border} on ${DARK_SURFACE_2}`).toBeGreaterThanOrEqual(
      WCAG_AA_NON_TEXT_CONTRAST
    );
  });
});

describe("console LIVE tag (board 2056ceab — #2561)", () => {
  // The LIVE confirmation tag inside a primary button is 9.5px, which is below
  // WCAG "large text" (>= 14px bold / >= 18px regular).  Inside a filled
  // button it inverts to --con-accent-contrast (background) and --con-accent
  // (text), so the ratio must clear AA small text (>= 4.5:1) in both themes.

  const LIGHT_ACCENT = "#12616f"; // matches --brand-accent in app/globals.css
  const DARK_ACCENT = "#58c7d3"; // matches --brand-accent-dark
  const LIGHT_ACCENT_CONTRAST = "#ffffff";
  const DARK_ACCENT_CONTRAST = "#0a0a0a";

  // The console --con-accent is a var(--brand-accent) reference; resolve it
  // from globals.css so the LIVE-tag ratio check matches what the browser sees.
  const GLOBALS_CSS = readFileSync(resolve(process.cwd(), "app/globals.css"), "utf8");
  function brandAccent(theme: "light" | "dark"): string {
    const name = theme === "light" ? "--brand-accent" : "--brand-accent-dark";
    const re = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`, "i");
    const m = GLOBALS_CSS.match(re);
    if (!m) throw new Error(`missing ${name} in app/globals.css`);
    return m[1].toLowerCase();
  }

  it("clears WCAG AA small text on the LIGHT primary-button LIVE tag", () => {
    expect(brandAccent("light")).toBe(LIGHT_ACCENT);
    expect(contrastRatio(LIGHT_ACCENT, LIGHT_ACCENT_CONTRAST)).toBeGreaterThanOrEqual(WCAG_AA_SMALL_TEXT);
  });

  it("clears WCAG AA small text on the DARK primary-button LIVE tag", () => {
    expect(brandAccent("dark")).toBe(DARK_ACCENT);
    expect(contrastRatio(DARK_ACCENT, DARK_ACCENT_CONTRAST)).toBeGreaterThanOrEqual(WCAG_AA_SMALL_TEXT);
  });
});

describe("console toasts clear the phone tab bar (ST-4725 WC-01)", () => {
  // Sonner parks a bottom-positioned toaster 16px above the viewport edge on
  // phones, straight over the fixed .con-tabbar, which is the only phone
  // navigation.  The console lifts it from console.css, under lg only because the tab bar
  // is lg:hidden.  The rule is unlayered and more specific than sonner's own
  // [data-y-position=bottom] rule, so it wins without a prop on the root toaster.
  it("lifts the bottom toaster above the tab bar, and only where the tab bar exists", () => {
    const block = firstBlock(CONSOLE_CSS, "Toasts above the phone tab bar (WC-01)", ".ac-expand-toggle {");
    expect(block).toMatch(
      /@media \(max-width: 1023px\) \{\s*body:has\(\.console-root\) \[data-sonner-toaster\]\[data-y-position="bottom"\] \{\s*bottom: calc\(4\.5rem \+ env\(safe-area-inset-bottom, 0px\)\);\s*\}\s*\}\s*$/
    );
  });
});

describe("phone touch targets reach 44px (ST-4725 WC-06)", () => {
  /** The rule block a marker starts, up to the double newline that closes it. */
  const blockOf = (startMarker: string) => firstBlock(CONSOLE_CSS, startMarker, "\n}\n");

  it("gives every checkbox row's label the coarse-pointer floor", () => {
    expect(blockOf("Checkbox rows (ST-4725 WC-06)")).toMatch(
      /\.console-root label:has\(> input\[type="checkbox"\]\) \{\s*min-height: 44px;\s*\}/
    );
  });

  it("gives text-bearing chip buttons the floor, display chips none", () => {
    expect(blockOf("Checkbox rows (ST-4725 WC-06)")).toMatch(
      /button\.con-chip \{\s*min-height: 44px;\s*\}/
    );
    // A bare .con-chip (a display chip in cards and tables) is never in the floor list.
    const coarse = CONSOLE_CSS.slice(CONSOLE_CSS.indexOf("Coarse-pointer (touch) 44px minimum target"), CONSOLE_CSS.indexOf("Checkbox rows (ST-4725 WC-06)"));
    expect(coarse).not.toMatch(/^\s*\.con-chip \{/m);
    expect(coarse).not.toMatch(/^\s*\.con-chip,/m);
  });

  it("gives boxed icon buttons the floor without adopting the borderless look", () => {
    expect(blockOf("Checkbox rows (ST-4725 WC-06)")).toMatch(
      /\.con-icon-btn-boxed \{\s*min-height: 44px;\s*min-width: 44px;\s*\}/
    );
  });

  it("marks the shared IconButton with the floor class, keeping its box", () => {
    const primitives = readFileSync(resolve(process.cwd(), "app/console/ui/primitives.tsx"), "utf8");
    expect(primitives).toContain('"con-icon-btn-boxed inline-flex h-8 w-8 items-center justify-center');
    // con-icon-btn itself is borderless; IconButton keeps its border and background.
    const iconButton = primitives.slice(primitives.indexOf("export function IconButton"), primitives.indexOf("// ── Chip"));
    expect(iconButton).not.toMatch(/con-icon-btn[^-]/);
  });

  it("sizes the broker rename controls as 44px icon buttons", () => {
    const brokers = readFileSync(resolve(process.cwd(), "app/console/settings/brokers.tsx"), "utf8");
    for (const label of ["Save name", "Cancel rename", "Rename account"]) {
      expect(brokers, label).toMatch(new RegExp(`aria-label="${label}"[\\s\\S]{0,220}className="con-icon-btn h-11 w-11`));
    }
  });

  it("uses the Activity tab classes for the scan tabs and the settings TOC chips", () => {
    expect(readFileSync(resolve(process.cwd(), "app/console/scan/page.tsx"), "utf8")).toContain(
      '"min-h-11 rounded-control px-3 text-[length:var(--con-fs-xs)] font-semibold transition-colors"'
    );
    // The Guardrails section chips floor both dimensions: "All" was 41px wide.
    expect(readFileSync(resolve(process.cwd(), "app/console/guardrails/page.tsx"), "utf8")).toContain(
      '"min-h-11 min-w-11 rounded-control px-3 text-[length:var(--con-fs-xs)] font-semibold"'
    );
    expect(readFileSync(resolve(process.cwd(), "app/console/settings/page.tsx"), "utf8")).toContain(
      "inline-flex min-h-11 shrink-0 items-center rounded-full border px-3"
    );
  });

  it("replaces the bare inline text buttons with ghost buttons", () => {
    for (const [file, marker] of [
      ["app/console/settings/page.tsx", "Retry"],
      ["app/console/settings/api-keys.tsx", "Retry"],
      ["app/console/components/readiness-checklist.tsx", "Dismiss"]
    ] as const) {
      const source = readFileSync(resolve(process.cwd(), file), "utf8");
      // The marker is the text of a Btn (attributes may span lines), not a bare <button>.
      expect(source, file).toMatch(new RegExp(`<Btn[\\s\\S]{0,200}>\\s*${marker}\\s*</Btn>`));
      expect(source, file).not.toMatch(new RegExp(`<button[^>]*>\\s*${marker}\\s*</button>`));
    }
    expect(readFileSync(resolve(process.cwd(), "app/console/settings/page.tsx"), "utf8")).toMatch(
      /<Btn\s+size="sm"\s+variant="ghost"\s+disabled=\{busy !== null\}\s+onClick=\{\(\) => void saveOne\(row\.id, null\)\}/
    );
  });

  it("keeps the assistant's clear control and the get-a-key link at 44px", () => {
    expect(readFileSync(resolve(process.cwd(), "app/console/assistant/chat.tsx"), "utf8")).toContain(
      '"flex h-11 items-center gap-1 rounded-control border px-3'
    );
    expect(readFileSync(resolve(process.cwd(), "app/console/settings/api-keys.tsx"), "utf8")).toContain(
      'className="inline-flex min-h-11 items-center text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-accent)] hover:underline"'
    );
  });
});
