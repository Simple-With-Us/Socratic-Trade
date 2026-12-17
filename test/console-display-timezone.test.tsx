/** Display Timezone device preference (2026-12-17, owner directive):
 *
 *  The console's timestamps hardcoded America/Chicago (app/console/lib/format.ts).
 *  They now render in a device-local display zone (Settings → Appearance →
 *  Display Timezone, localStorage "console:displayTimeZone"), whose DEFAULT
 *  stays EXACTLY America/Chicago — the owner's standing display ruling — and
 *  whose trading-day boundary (startOfCentralDay, Day P&L baseline) stays
 *  Central regardless of the preference.
 *
 *  Pinned here:
 *   1. the default resolution is exactly Central (unset / invalid / unknown),
 *   2. "device" resolves the browser-reported zone,
 *   3. every display helper (dayKey / fmtClock / fmtExact) honors the injected zone,
 *   4. startOfCentralDay does NOT move when the display zone changes,
 *   5. the Appearance select renders all four options with Central selected,
 *   6. the setting persists through the localStorage store, and
 *   7. the shell mounts the hook so the zone applies console-wide. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  dayKey,
  fmtClock,
  fmtExact,
  getDisplayTimeZone,
  setDisplayTimeZone,
  startOfCentralDay,
  DEFAULT_DISPLAY_TIME_ZONE
} from "../app/console/lib/format";
import {
  applyDisplayTimeZoneSetting,
  isConsoleDisplayTimeZoneSetting,
  readStoredDisplayTimeZoneSetting,
  resolveDisplayTimeZone,
  storeDisplayTimeZoneSetting,
  DISPLAY_TIME_ZONE_OPTIONS
} from "../app/console/lib/useConsoleDisplayTimeZone";
import { AppearanceCard } from "../app/console/settings/appearance";

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");

/** 2026-06-15 03:30 UTC = 2026-06-14 22:30 CDT (America/Chicago, DST) and
 *  2026-06-15 03:30 UTC — a same-instant, different-calendar-day pair that
 *  proves the zone is actually threading through the helpers. */
const INSTANT = "2026-06-15T03:30:00Z";

afterEach(() => {
  // Reset the module-level zone so no test leaks a preference into a sibling.
  setDisplayTimeZone(null);
});

describe("display timezone — the default is exactly Central (standing ruling)", () => {
  it("DEFAULT_DISPLAY_TIME_ZONE is America/Chicago", () => {
    expect(DEFAULT_DISPLAY_TIME_ZONE).toBe("America/Chicago");
  });

  it("a fresh module starts in Central", () => {
    expect(getDisplayTimeZone()).toBe("America/Chicago");
  });

  it("unset / null / invalid / unknown settings all resolve to Central", () => {
    expect(resolveDisplayTimeZone(undefined)).toBe("America/Chicago");
    expect(resolveDisplayTimeZone(null)).toBe("America/Chicago");
    expect(resolveDisplayTimeZone("Mars/Olympus_Mons")).toBe("America/Chicago");
    expect(resolveDisplayTimeZone("america/chicago")).toBe("America/Chicago"); // case-sensitive IANA
    expect(resolveDisplayTimeZone(42)).toBe("America/Chicago");
  });

  it("the option list keeps the four directed values", () => {
    expect(DISPLAY_TIME_ZONE_OPTIONS.map((option) => option.value)).toEqual([
      "device",
      "America/New_York",
      "America/Chicago",
      "UTC"
    ]);
    expect(isConsoleDisplayTimeZoneSetting("device")).toBe(true);
    expect(isConsoleDisplayTimeZoneSetting("Europe/Berlin")).toBe(false);
  });

  it("'device' resolves the browser-reported zone (TZ env in tests)", () => {
    // vitest.config.ts pins TZ=America/New_York for the whole suite.
    expect(resolveDisplayTimeZone("device")).toBe("America/New_York");
  });
});

describe("display timezone — format helpers honor the injected zone", () => {
  it("setDisplayTimeZone switches the active zone", () => {
    expect(setDisplayTimeZone("UTC")).toBe("UTC");
    expect(getDisplayTimeZone()).toBe("UTC");
  });

  it("dayKey groups by the display zone's calendar day", () => {
    expect(dayKey(INSTANT)).toBe("2026-06-14"); // default Central (DST)
    setDisplayTimeZone("UTC");
    expect(dayKey(INSTANT)).toBe("2026-06-15");
    setDisplayTimeZone("America/New_York");
    expect(dayKey(INSTANT)).toBe("2026-06-14"); // 23:30 EDT June 14
  });

  it("fmtClock renders in the display zone", () => {
    const date = new Date(INSTANT);
    expect(fmtClock(date)).toMatch(/10:30/); // Central default: 10:30:00 PM
    setDisplayTimeZone("UTC");
    expect(fmtClock(date)).toMatch(/3:30/);
    expect(fmtClock(date)).not.toMatch(/10:30/);
  });

  it("fmtExact renders in the display zone", () => {
    const central = fmtExact(INSTANT);
    setDisplayTimeZone("UTC");
    const utc = fmtExact(INSTANT);
    expect(central).not.toBe(utc);
    expect(utc).toMatch(/3:30/);
  });

  it("startOfCentralDay stays pinned to Central while the display zone moves (trading boundary)", () => {
    const centralMidnightUtc = startOfCentralDay(new Date(INSTANT)).getTime();
    expect(centralMidnightUtc).toBe(Date.parse("2026-06-14T05:00:00Z")); // CDT midnight
    setDisplayTimeZone("UTC");
    expect(startOfCentralDay(new Date(INSTANT)).getTime()).toBe(centralMidnightUtc);
  });
});

describe("display timezone — the Appearance select renders and persists", () => {
  it("the Appearance card renders the Display Timezone select with Central selected", () => {
    const html = renderToStaticMarkup(<AppearanceCard />);
    expect(html).toContain("Display Timezone");
    expect(html).toContain('id="display-timezone"');
    // All four directed options render.
    for (const option of DISPLAY_TIME_ZONE_OPTIONS) {
      expect(html).toContain(`value="${option.value}"`);
    }
    // The default (first paint, nothing stored) selects Central — never "device".
    expect(html).toMatch(/<option [^>]*selected=""[^>]*value="America\/Chicago"|<option [^>]*value="America\/Chicago"[^>]*selected=""/);
    expect(html).toContain("The default is Central");
  });

  it("the setting round-trips through localStorage (device-local, like useConsoleFont)", () => {
    const backing = new Map<string, string>();
    const fakeWindow = {
      localStorage: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => void backing.set(key, value),
        removeItem: (key: string) => void backing.delete(key)
      },
      dispatchEvent: () => true
    };
    (globalThis as unknown as { window: unknown }).window = fakeWindow;
    try {
      expect(readStoredDisplayTimeZoneSetting()).toBe("America/Chicago"); // default, not "device"
      storeDisplayTimeZoneSetting("UTC");
      expect(backing.get("console:displayTimeZone")).toBe("UTC");
      expect(readStoredDisplayTimeZoneSetting()).toBe("UTC");
      // Applying it moves the formatters to UTC…
      expect(applyDisplayTimeZoneSetting("UTC")).toBe("UTC");
      expect(dayKey(INSTANT)).toBe("2026-06-15");
      // …and a corrupted stored value falls back to Central.
      backing.set("console:displayTimeZone", "Not/AZone");
      expect(readStoredDisplayTimeZoneSetting()).toBe("America/Chicago");
      expect(applyDisplayTimeZoneSetting("Not/AZone" as never)).toBe("America/Chicago");
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it("the shell mounts the hook so the zone applies on every console route", () => {
    const shell = read("app/console/components/shell.tsx");
    expect(shell).toContain("useConsoleDisplayTimeZone()");
    expect(shell).toContain("data-display-tz={displayTimeZone}");
  });
});
