"use client";

/** One clock for everything on screen that says how long ago, or how long until.
 *
 *  WHY (ST-4725 WC-04)
 *  `timeAgo` and `timeUntil` take a `now`, and every caller used to let them read the clock
 *  once per render.  A page renders again when the dashboard poll replaces its snapshot, so
 *  while polls succeed the labels advance as a side effect of that.  When polls fail the store
 *  keeps the last good snapshot, nothing renders again, and "4m ago" and "in 3m" rest at the age
 *  they had when the feed stopped: the stale-data-looks-live case, at the one moment the age on
 *  screen matters most.
 *
 *  WHAT
 *  - One module-level timer per interval, shared by every subscriber: a table of two hundred
 *    ages costs one timer, not two hundred.
 *  - Paused while the tab is hidden.  On return the clock is read once and every subscriber is
 *    told, so a label never shows the age the tab had before an hour away.
 *  - `useNow()` returns a plain number, so a caller's own `useMemo` and equality checks keep
 *    working, and nothing reads `Date.now()` during render.
 */

import { useSyncExternalStore } from "react";

/** How often the default subscribers (every `Ago`) are told. */
export const DEFAULT_NOW_INTERVAL_MS = 30_000;

type Listener = () => void;
type Unsubscribe = () => void;
/** The shape `useSyncExternalStore` takes: stable per interval, so a re-render never resubscribes. */
type Subscribe = (listener: Listener) => Unsubscribe;

/** The clock every subscriber reads.  Moved only by a tick, a return to view, or a subscriber
 *  arriving after the clock has rested (see `subscribeTo`). */
let now = Date.now();

const groups = new Map<number, Set<Listener>>();
const timers = new Map<number, ReturnType<typeof setInterval>>();
const subscribeFns = new Map<number, Subscribe>();
let watchingVisibility = false;

function readClock(): void {
  now = Date.now();
}

function tell(intervalMs: number): void {
  // Copy first: a listener may unsubscribe while it is being told.
  for (const listener of Array.from(groups.get(intervalMs) ?? [])) listener();
}

function start(intervalMs: number): void {
  // No document means no tab to hide and no React subscription: this is the server.
  if (timers.has(intervalMs) || typeof document === "undefined" || document.hidden) return;
  timers.set(
    intervalMs,
    setInterval(() => {
      readClock();
      tell(intervalMs);
    }, intervalMs)
  );
}

function stop(intervalMs: number): void {
  const timer = timers.get(intervalMs);
  if (timer !== undefined) clearInterval(timer);
  timers.delete(intervalMs);
}

function watchVisibility(): void {
  if (watchingVisibility || typeof document === "undefined") return;
  watchingVisibility = true;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      for (const intervalMs of Array.from(timers.keys())) stop(intervalMs);
      return;
    }
    for (const intervalMs of Array.from(groups.keys())) {
      readClock();
      tell(intervalMs);
      start(intervalMs);
    }
  });
}

function subscribeTo(intervalMs: number): Subscribe {
  const cached = subscribeFns.get(intervalMs);
  if (cached) return cached;
  const subscribe: Subscribe = (listener) => {
    const group = groups.get(intervalMs) ?? new Set<Listener>();
    group.add(listener);
    groups.set(intervalMs, group);
    watchVisibility();
    // A subscriber arriving after the clock has rested deserves the real time, not the time
    // of the last tick.  Right after hydration that is a few milliseconds, and re-rendering
    // every age on the page to correct them would be waste.
    if (Date.now() - now >= 1_000) {
      readClock();
      listener();
    }
    start(intervalMs);
    return () => {
      group.delete(listener);
      if (group.size === 0) {
        groups.delete(intervalMs);
        stop(intervalMs);
      }
    };
  };
  subscribeFns.set(intervalMs, subscribe);
  return subscribe;
}

function getSnapshot(): number {
  return now;
}

/** The server render reads the real clock, since nothing ticks there.  Hydration reads the
 *  client's clock instead, the value `getSnapshot` returns, so the page does not re-render every
 *  age the moment it becomes interactive. */
function getServerSnapshot(): number {
  return typeof document === "undefined" ? Date.now() : now;
}

/** The store under `useNow`, exported for its node-only test. */
export const nowStore = {
  getSnapshot,
  getServerSnapshot,
  subscribeTo
} as const;

/** The current time, kept current.  Returns a number, so callers can memo on it. */
export function useNow(intervalMs: number = DEFAULT_NOW_INTERVAL_MS): number {
  return useSyncExternalStore(subscribeTo(intervalMs), getSnapshot, getServerSnapshot);
}
