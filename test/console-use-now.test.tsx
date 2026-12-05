/** ST-4725 WC-04 — every relative time on screen keeps counting, even when the feed stops.
 *
 *  The bug: `timeAgo`/`timeUntil` read the clock once per render, and a page renders again only
 *  when the dashboard poll replaces its snapshot.  While polls succeed the labels advance as a
 *  side effect of the poll; when polls fail the store keeps the last good snapshot, nothing
 *  re-renders, and "4m ago", "in 3m" and the Scan "fresh" chip rest at the age they had when the
 *  feed stopped — the stale-data-looks-live case, at the moment the age matters most.
 *
 *  The fix under test:
 *   - `app/console/lib/use-now.ts` keeps one module clock per interval, tells its subscribers on
 *     each tick, pauses while the tab is hidden, and catches a subscriber up when the clock has
 *     rested.  Its store is exported (`nowStore`) so this node-only suite can drive it without
 *     React.
 *   - `Ago` and the new `Until` read that clock, so every timestamp they render counts.
 *   - `scanAgeMs` reads it, so a scan ages out of "fresh" during an outage; the two private
 *     tickers in Orders and the Alerts Center are deleted in favor of the shared one; and the
 *     inline `timeUntil(nextRun)` sites render `<Until>`.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Ago, Until } from "../app/console/ui/primitives";
import type { nowStore as NowStore } from "../app/console/lib/use-now";

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");

const MINUTE = 60_000;
/** A moment the tests measure from; each module under test resets, so each test picks its own. */
function isoAt(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

type FakeDocument = { hidden: boolean; addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> };

/** Fresh module + fake timers + a minimal `document`, since this suite runs without a DOM and
 *  the module skips its timer when there is no tab to hide. */
async function freshStore(hidden = false): Promise<{ store: typeof NowStore; doc: FakeDocument }> {
  vi.useFakeTimers();
  const doc: FakeDocument = { hidden, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("document", doc);
  vi.resetModules();
  const mod = await import("../app/console/lib/use-now");
  return { store: mod.nowStore, doc };
}

const withStore = async <T,>(body: (store: typeof NowStore, doc: FakeDocument) => Promise<T> | T): Promise<T> => {
  const { store, doc } = await freshStore();
  return body(store, doc);
};

describe("the shared console clock (useNow store)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("tells subscribers on each tick, and the snapshot moves with the clock", async () =>
    withStore((store) => {
      const listener = vi.fn();
      const before = store.getSnapshot();
      const unsubscribe = store.subscribeTo(30_000)(listener);
      vi.advanceTimersByTime(30_000);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot()).toBeGreaterThan(before);
      unsubscribe();
    }));

  it("runs one timer per interval no matter how many subscribers share it", async () =>
    withStore((store) => {
      const listeners = [vi.fn(), vi.fn(), vi.fn()];
      const unsubscribes = listeners.map((listener) => store.subscribeTo(30_000)(listener));
      vi.advanceTimersByTime(30_000);
      for (const listener of listeners) expect(listener).toHaveBeenCalledTimes(1);
      // A second interval group ticks on its own cadence.
      const minuteListener = vi.fn();
      store.subscribeTo(60_000)(minuteListener);
      vi.advanceTimersByTime(30_000);
      expect(minuteListener).not.toHaveBeenCalled();
      vi.advanceTimersByTime(30_000);
      expect(minuteListener).toHaveBeenCalledTimes(1);
      for (const unsubscribe of unsubscribes) unsubscribe();
    }));

  it("stops the interval once its last subscriber leaves, so nothing keeps ticking", async () =>
    withStore((store) => {
      const listener = vi.fn();
      const unsubscribe = store.subscribeTo(30_000)(listener);
      unsubscribe();
      const frozen = store.getSnapshot();
      vi.advanceTimersByTime(5 * MINUTE);
      expect(store.getSnapshot()).toBe(frozen);
      expect(listener).not.toHaveBeenCalled();
    }));

  it("pauses while the tab is hidden and catches up the moment it comes back", async () =>
    withStore(async (store, doc) => {
      const listener = vi.fn();
      const unsubscribe = store.subscribeTo(30_000)(listener);
      expect(doc.addEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
      const onVisibility = doc.addEventListener.mock.calls.find(([type]) => type === "visibilitychange")?.[1] as () => void;
      expect(onVisibility).toBeTypeOf("function");

      const visibleSnapshot = store.getSnapshot();
      doc.hidden = true;
      onVisibility();
      vi.advanceTimersByTime(10 * MINUTE);
      // Hidden: no tick, no notify, no lying age.
      expect(listener).not.toHaveBeenCalled();
      expect(store.getSnapshot()).toBe(visibleSnapshot);

      doc.hidden = false;
      onVisibility();
      // Back: the clock is read once, everyone is told, and the timer resumes.
      expect(listener).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot()).toBeGreaterThan(visibleSnapshot);
      listener.mockClear();
      vi.advanceTimersByTime(30_000);
      expect(listener).toHaveBeenCalledTimes(1);
      unsubscribe();
    }));

  it("never starts a timer while hidden", async () =>
    withStore((store, doc) => {
      doc.hidden = true;
      const listener = vi.fn();
      const unsubscribe = store.subscribeTo(30_000)(listener);
      vi.advanceTimersByTime(5 * MINUTE);
      expect(listener).not.toHaveBeenCalled();
      unsubscribe();
    }));

  it("catches a subscriber up when it arrives after the clock has rested", async () =>
    withStore((store) => {
      // No subscribers yet, so no timer has been running and the module clock is stale.
      vi.advanceTimersByTime(10 * MINUTE);
      const rested = store.getSnapshot();
      expect(Date.now() - rested).toBeGreaterThanOrEqual(MINUTE);
      const listener = vi.fn();
      const unsubscribe = store.subscribeTo(30_000)(listener);
      // The subscription itself reads the clock and tells the newcomer.
      expect(listener).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot()).toBe(Date.now());
      unsubscribe();
    }));

  it("is quiet on the server: no document, no timer, and the render snapshot is the real clock", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const mod = await import("../app/console/lib/use-now");
    expect(typeof document).toBe("undefined");
    expect(mod.nowStore.getServerSnapshot()).toBe(Date.now());
    const listener = vi.fn();
    const unsubscribe = mod.nowStore.subscribeTo(30_000)(listener);
    vi.advanceTimersByTime(MINUTE);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});

describe("Ago and Until render against the shared clock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Ago says how long ago, with the exact time hidden beside it", () => {
    const html = renderToStaticMarkup(<Ago iso={isoAt(-5 * MINUTE)} />).replace(/<!-- -->/g, "");
    expect(html).toMatch(/<span aria-hidden="true">5m ago<\/span>/);
    expect(html).toMatch(/<time dateTime="[^"]+" class="cursor-default whitespace-nowrap">/);
    expect(html).toMatch(/<span class="sr-only">[^<]*<\/span>/);
  });

  it("Until says how long until, and reads now once the moment has passed", () => {
    const ahead = renderToStaticMarkup(<Until iso={isoAt(3 * MINUTE)} />).replace(/<!-- -->/g, "");
    expect(ahead).toMatch(/<span aria-hidden="true">in 3m<\/span>/);
    const passed = renderToStaticMarkup(<Until iso={isoAt(-MINUTE)} />).replace(/<!-- -->/g, "");
    expect(passed).toMatch(/<span aria-hidden="true">now<\/span>/);
  });

  it("renders the dash for a missing or unreadable time, as Ago always has", () => {
    for (const iso of [null, undefined, "not a date"]) {
      expect(renderToStaticMarkup(<Ago iso={iso} />)).toContain(">—</span>");
      expect(renderToStaticMarkup(<Until iso={iso} />)).toContain(">—</span>");
    }
  });
});

describe("every console relative time reads the shared clock", () => {
  it("the scan's age chip reads the shared clock, so fresh expires during an outage", () => {
    const source = read("app/console/scan/page.tsx");
    expect(source).toContain("const now = useNow();");
    expect(source).toContain("const scanAgeMs = scan ? now - Date.parse(scan.generatedAt) : 0;");
    // The impure-render escape hatch has nothing left to excuse.
    expect(source).not.toContain("react-hooks/purity");
  });

  it("orders and the alerts center dropped their private tickers for the shared one", () => {
    for (const [file, interval] of [["app/console/orders/page.tsx", "useNow(30_000)"], ["app/console/components/alert-center.tsx", "useNow(60_000)"]] as const) {
      const source = read(file);
      expect(source, file).toContain(interval);
      expect(source, file).not.toContain("setInterval");
    }
  });

  it("the named countdown sites render Until, and no console code calls the formatters bare", () => {
    for (const file of ["app/console/guardrails/page.tsx", "app/console/page.tsx", "app/console/components/chrome.tsx"]) {
      const source = read(file);
      expect(source, file).toContain("<Until iso={nextRun} />");
      expect(source, file).not.toMatch(/timeUntil\(/);
    }
    expect(read("app/console/components/approval-card.tsx")).toContain("it expires <Until iso={expiresAt} />");
  });
});
