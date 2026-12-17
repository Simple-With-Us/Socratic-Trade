"use client";

/** This browser: local appearance preferences (ticker logos, fonts, display
 *  timezone). Lives in its own module (not page.tsx) because Next.js page
 *  files may export only route fields — AppearanceCard is exported for direct
 *  unit testing (test/console-display-timezone.test.tsx renders it statically).
 *
 *  Everything here is device-local (localStorage under the "console:"
 *  namespace) — none of it is a server setting, and none of it changes how
 *  the strategy trades. */

import { Check } from "lucide-react";
import type { TickerLogoDisplay } from "@/lib/ticker-logos";
import { CONSOLE_FONT_OPTIONS, useConsoleFont } from "../lib/useConsoleFont";
import { CONSOLE_TEXT_BOX_FONT_OPTIONS, useConsoleTextBoxFont } from "../lib/useConsoleTextBoxFont";
import {
  DISPLAY_TIME_ZONE_OPTIONS,
  useConsoleDisplayTimeZone,
  type ConsoleDisplayTimeZoneSetting
} from "../lib/useConsoleDisplayTimeZone";
import { useTickerLogoDisplay } from "../lib/useTickerLogoDisplay";
import { SENTENCE_GAP } from "../lib/format";
import { Card, Field, Select } from "../ui/primitives";

/** Shared button-grid for the two font pickers below — same idiom, different
 *  option list/selection/setter. */
function FontOptionGrid<F extends string>({
  options,
  selected,
  onSelect
}: {
  options: Array<{ value: F; label: string; description: string; fontFamily: string }>;
  selected: F;
  onSelect: (next: F) => void;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {options.map((option) => {
        const isSelected = selected === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={isSelected}
            title={option.description}
            onClick={() => onSelect(option.value)}
            className={`min-h-[88px] rounded-control border px-3 py-2 text-left transition-colors ${
              isSelected
                ? "border-[color:var(--con-accent)] bg-[color:var(--con-accent-soft)]"
                : "border-[color:var(--con-line-strong)] bg-[color:var(--con-surface-2)] hover:border-[color:var(--con-accent-border)]"
            }`}
          >
            <span className="flex items-center justify-between gap-2 text-[length:var(--con-fs-sm)] font-semibold text-[color:var(--con-fg)]">
              {option.label}
              {isSelected && <Check size={14} className="text-[color:var(--con-accent)]" aria-hidden />}
            </span>
            <span
              className="mt-1 block max-h-[44px] overflow-hidden text-[length:var(--con-fs-sm)] leading-relaxed text-[color:var(--con-muted)]"
              style={{ fontFamily: option.fontFamily }}
            >
              Objective: compound returns by rotating capital toward the strongest risk-adjusted opportunities.
            </span>
          </button>
        );
      })}
    </div>
  );
}

const TICKER_LOGO_DISPLAY_OPTIONS: Array<{ value: TickerLogoDisplay; label: string; description: string }> = [
  {
    value: "transparent",
    label: "Transparent",
    description: "Clean, transparent company logos without a background tile."
  },
  {
    value: "tile",
    label: "Tile Badge",
    description: "Company logos seated inside a neutral tile badge for consistent contrast."
  },
  {
    value: "off",
    label: "Monograms Only",
    description: "Hide company logos and render clean 2-letter ticker monograms."
  }
];

/** Exported (only) for direct unit testing — test/console-display-timezone.test.ts renders the
 *  card statically (same idiom as the other console component tests) to pin the select's
 *  options and its Central default. */
export function AppearanceCard() {
  const { textBoxFont, setTextBoxFont } = useConsoleTextBoxFont();
  const { consoleFont, setConsoleFont } = useConsoleFont();
  const { tickerLogoDisplay, setTickerLogoDisplay } = useTickerLogoDisplay();
  const { setting: displayTimeZone, setSetting: setDisplayTimeZone } = useConsoleDisplayTimeZone();

  return (
    <Card title="Appearance">
      <Field label="Ticker Logo Display" hint="Controls how ticker logos render across tables, cards, and symbols in this browser.">
        <div className="grid gap-2 sm:grid-cols-3">
          {TICKER_LOGO_DISPLAY_OPTIONS.map((opt) => {
            const isSelected = tickerLogoDisplay === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={isSelected}
                onClick={() => setTickerLogoDisplay(opt.value)}
                className={`min-h-[72px] rounded-control border px-3 py-2 text-left transition-colors ${
                  isSelected
                    ? "border-[color:var(--con-accent)] bg-[color:var(--con-accent-soft)]"
                    : "border-[color:var(--con-line-strong)] bg-[color:var(--con-surface-2)] hover:border-[color:var(--con-accent-border)]"
                }`}
              >
                <span className="flex items-center justify-between gap-2 text-[length:var(--con-fs-sm)] font-semibold text-[color:var(--con-fg)]">
                  {opt.label}
                  {isSelected && <Check size={14} className="text-[color:var(--con-accent)]" aria-hidden />}
                </span>
                <span className="mt-1 block text-[length:var(--con-fs-xs)] leading-relaxed text-[color:var(--con-muted)]">
                  {opt.description}
                </span>
              </button>
            );
          })}
        </div>
      </Field>
      <div className="mt-4">
        <Field label="Console Font" hint="The whole console (nav, cards, copy) uses this font in this browser.">
          <FontOptionGrid options={CONSOLE_FONT_OPTIONS} selected={consoleFont} onSelect={setConsoleFont} />
        </Field>
      </div>
      <div className="mt-4">
        <Field
          label="Display Timezone"
          htmlFor="display-timezone"
          hint={
            <>
              {`Timestamps across the console render in this timezone in this browser.${SENTENCE_GAP}The default is Central, unchanged from before this select existed — trading-day boundaries stay Central no matter what this is set to.`}
            </>
          }
        >
          {/* Device-local (localStorage), like the font/logo prefs above — never a server setting.
              The select binds to the raw SETTING so "device" keeps following the device as it
              moves; the resolved IANA zone is what the formatters consume. */}
          <Select
            id="display-timezone"
            value={displayTimeZone}
            onChange={(event) => setDisplayTimeZone(event.target.value as ConsoleDisplayTimeZoneSetting)}
            aria-label="Display timezone"
          >
            {DISPLAY_TIME_ZONE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value} title={opt.description}>
                {opt.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <div className="mt-4">
        <Field label="Text Box Font" hint="Editable text boxes use this font in this browser.">
          <FontOptionGrid options={CONSOLE_TEXT_BOX_FONT_OPTIONS} selected={textBoxFont} onSelect={setTextBoxFont} />
        </Field>
      </div>
    </Card>
  );
}
