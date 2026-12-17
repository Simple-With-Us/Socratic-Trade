"use client";

/** Device-local Display Timezone preference (Settings → Appearance, THIS BROWSER card).
 *
 *  The console's timestamps render in America/Chicago by default — the owner's
 *  standing display ruling (format.ts, 2026-08-11) — and this preference can
 *  override that per device. It never changes how anything TRADES: the server's
 *  trading-day boundaries stay Central (see startOfCentralDay in format.ts).
 *
 *  Storage follows the same localStorage pattern as useConsoleFont /
 *  useTickerLogoDisplay: one key under the "console:" namespace, a custom
 *  change event so every mounted consumer re-syncs, plus the native "storage"
 *  event for other tabs of the same browser. The RESOLVED IANA zone is what
 *  the hook exposes (format.ts's setDisplayTimeZone consumes it); the raw
 *  SETTING is what the select persists, so "device" keeps following the
 *  device as it moves. */

import { useCallback, useEffect, useState } from "react";
import { DEFAULT_DISPLAY_TIME_ZONE, setDisplayTimeZone } from "./format";

/** The stored select value. `device` = follow the browser's own timezone. */
export type ConsoleDisplayTimeZoneSetting = "device" | "America/New_York" | "America/Chicago" | "UTC";

export interface ConsoleDisplayTimeZoneOption {
  value: ConsoleDisplayTimeZoneSetting;
  label: string;
  /** One sentence shown as the option's tooltip and in the field hint's per-option detail. */
  description: string;
}

export const DISPLAY_TIME_ZONE_OPTIONS: ConsoleDisplayTimeZoneOption[] = [
  {
    value: "device",
    label: "Device",
    description: "Follow the timezone this browser reports."
  },
  {
    value: "America/New_York",
    label: "New York",
    description: "Eastern Time (America/New_York)."
  },
  {
    value: "America/Chicago",
    label: "Chicago",
    description: "Central Time (America/Chicago) — the console's default."
  },
  {
    value: "UTC",
    label: "UTC",
    description: "Coordinated Universal Time."
  }
];

const STORAGE_KEY = "console:displayTimeZone";
const CHANGE_EVENT = "console:displayTimeZoneChange";

/** The setting used when nothing (or something invalid) is stored: Central, per
 *  the standing display ruling. NOT "device" — a user who never opens Settings
 *  must keep seeing exactly what they saw before this preference existed. */
export const DEFAULT_DISPLAY_TIME_ZONE_SETTING: ConsoleDisplayTimeZoneSetting = "America/Chicago";

export function isConsoleDisplayTimeZoneSetting(value: unknown): value is ConsoleDisplayTimeZoneSetting {
  return DISPLAY_TIME_ZONE_OPTIONS.some((option) => option.value === value);
}

/** Resolve a raw setting to the IANA zone the formatters should use.
 *  Exported (only) for direct unit testing and boot application. */
export function resolveDisplayTimeZone(setting: unknown): string {
  if (!isConsoleDisplayTimeZoneSetting(setting)) return DEFAULT_DISPLAY_TIME_ZONE;
  if (setting === "device") {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_DISPLAY_TIME_ZONE;
    } catch {
      return DEFAULT_DISPLAY_TIME_ZONE;
    }
  }
  return setting;
}

/** Reads the stored setting. Window-guarded (SSR + plain-node tests): returns
 *  the default when there is no window, no localStorage, or a bad value. */
export function readStoredDisplayTimeZoneSetting(): ConsoleDisplayTimeZoneSetting {
  if (typeof window === "undefined") return DEFAULT_DISPLAY_TIME_ZONE_SETTING;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isConsoleDisplayTimeZoneSetting(stored) ? stored : DEFAULT_DISPLAY_TIME_ZONE_SETTING;
  } catch {
    return DEFAULT_DISPLAY_TIME_ZONE_SETTING;
  }
}

/** Persists the setting. Best-effort like the other console device prefs:
 *  private mode etc. keeps the choice alive for the session only. */
export function storeDisplayTimeZoneSetting(setting: ConsoleDisplayTimeZoneSetting): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, setting);
  } catch {
    /* best-effort */
  }
}

/** Applies a setting to the format helpers' module state and returns the zone
 *  actually in force. Exported (only) for direct unit testing and the hook. */
export function applyDisplayTimeZoneSetting(setting: ConsoleDisplayTimeZoneSetting): string {
  return setDisplayTimeZone(resolveDisplayTimeZone(setting));
}

export function useConsoleDisplayTimeZone(): {
  /** The raw stored setting (what the select binds to). */
  setting: ConsoleDisplayTimeZoneSetting;
  /** The resolved IANA zone now in force. */
  displayTimeZone: string;
  setSetting: (next: ConsoleDisplayTimeZoneSetting) => void;
} {
  // First render (and SSR) always reports the default Central so hydrated markup
  // matches the server; the stored choice is applied in an effect, exactly like
  // useTickerLogoDisplay — a one-frame flip instead of a hydration mismatch.
  const [setting, setSettingState] = useState<ConsoleDisplayTimeZoneSetting>(DEFAULT_DISPLAY_TIME_ZONE_SETTING);
  const [displayTimeZone, setDisplayTimeZoneState] = useState<string>(DEFAULT_DISPLAY_TIME_ZONE);

  useEffect(() => {
    const sync = () => {
      const stored = readStoredDisplayTimeZoneSetting();
      setSettingState(stored);
      setDisplayTimeZoneState(applyDisplayTimeZoneSetting(stored));
    };
    sync();
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const setSetting = useCallback((next: ConsoleDisplayTimeZoneSetting) => {
    storeDisplayTimeZoneSetting(next);
    setSettingState(next);
    setDisplayTimeZoneState(applyDisplayTimeZoneSetting(next));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, []);

  return { setting, displayTimeZone, setSetting };
}
