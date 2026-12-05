/** ST-4725 WC-03 — the phone freshness bar while refreshes are failing.
 *
 *  The bug: the bar printed a bold "delayed" whose only explanation was a hover
 *  title.  On a phone "delayed" reads as the 15-minute quote tape, the title cannot be
 *  opened, and the clock time beside it never moved, so a feed that had stopped three hours
 *  ago looked current.
 *
 *  The contract now:
 *   - a failing refresh is labeled "stale", never "delayed", on the phone bar and the desktop
 *     strip alike, since both share deriveFreshnessLabel;
 *   - the phone bar shows the AGE of the data beside the clock, not only the clock time;
 *   - "Refresh failing" is a button that opens a sheet holding the error text and a Retry that
 *     runs the console's own refresh;
 *   - the healthy, loading, aging and offline states lay out exactly as before.
 *
 *  This repo's vitest setup is node-only (no jsdom, no testing-library), so the bar is checked
 *  with renderToStaticMarkup over the real console store, as test/console-stop-microlabel.test.tsx
 *  does, and the click wiring of the sheet is checked on the element tree it returns. */

import { isValidElement, type ReactElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FreshnessStrip, MobileFreshnessBar, RefreshFailingSheet } from "../app/console/components/chrome";
import { ConsoleStore, initialConsoleState, type ConsoleStreamHealth } from "../app/console/lib/console-store";
import { ConsoleStoreContext } from "../app/console/lib/useConsoleData";
import { Btn } from "../app/console/ui/primitives";
import { strategyPageSnapshot } from "./helpers/strategy-page-snapshot";

const LIVE_STREAM: ConsoleStreamHealth = {
  status: "live",
  connectedAt: null,
  lastEventAt: null,
  lastEventType: null,
  lastErrorAt: null
};

/** Five minutes before the test runs, so the age reads "5m ago". */
const FIVE_MINUTES_AGO = () => new Date(Date.now() - 5 * 60_000);

type BarState = { error?: string | null; fetchedAt?: Date | null; online?: boolean };

function renderBar({ error = null, fetchedAt = FIVE_MINUTES_AGO(), online = true }: BarState = {}) {
  const refresh = vi.fn(async () => {});
  const store = new ConsoleStore({ ...initialConsoleState(refresh), snapshot: strategyPageSnapshot() });
  const html = renderToStaticMarkup(
    <ConsoleStoreContext.Provider value={store}>
      <MobileFreshnessBar
        snapshot={strategyPageSnapshot()}
        fetchedAt={fetchedAt}
        error={error}
        stream={LIVE_STREAM}
        online={online}
      />
    </ConsoleStoreContext.Provider>
  );
  // React's static markup separates adjacent text nodes with a comment; drop them so the
  // visible text can be matched as one string.
  return html.replace(/<!-- -->/g, "");
}

function renderStrip({ error = null, fetchedAt = FIVE_MINUTES_AGO() }: BarState = {}) {
  return renderToStaticMarkup(
    <FreshnessStrip snapshot={strategyPageSnapshot()} fetchedAt={fetchedAt} error={error} stream={LIVE_STREAM} />
  ).replace(/<!-- -->/g, "");
}

/** Depth-first search of an element tree, outside React: the sheet has no hooks of its own,
 *  so calling it like a function returns the tree a render would produce.   */
type TreeElement = ReactElement<{ children?: ReactNode; onClick?: () => void }>;

/** A React element whose props carry the fields this test drives (children, an optional
 *  handler) — narrowing instead of an `as` cast that would accept any object (Kody). */
function isTreeElement(node: ReactNode): node is TreeElement {
  if (!isValidElement(node)) return false;
  const props = node.props as { children?: unknown; onClick?: unknown } | null;
  if (props === null || typeof props !== "object") return false;
  if (props.onClick !== undefined && typeof props.onClick !== "function") return false;
  return true;
}

function findElement(node: ReactNode, matches: (element: TreeElement) => boolean): TreeElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, matches);
      if (found) return found;
    }
    return null;
  }
  if (!isTreeElement(node)) return null;
  if (matches(node)) return node;
  return findElement(node.props.children, matches);
}

describe("phone freshness bar while a refresh is failing", () => {
  it("no longer calls a failing feed delayed", () => {
    const html = renderBar({ error: "Dashboard request timed out (524)." });
    expect(html).not.toContain("delayed");
    expect(html).toMatch(/Data as of [\d:]+ [AP]M \(/);
    expect(html).toMatch(/\) · stale<\/span>/);
  });

  it("shows how old the data is, not only the clock time", () => {
    const html = renderBar({ error: "Dashboard request timed out (524)." });
    expect(html).toMatch(/<time dateTime="\d{4}-[^"]*" class="cursor-default whitespace-nowrap">/);
    expect(html).toMatch(/<span aria-hidden="true">5m ago<\/span>/);
  });

  it("offers Refresh failing as a touch-sized warn button instead of a hover-only word", () => {
    const html = renderBar({ error: "Dashboard request timed out (524)." });
    expect(html).toMatch(
      /<button type="button" class="con-btn con-btn-ghost con-btn-sm[^"]*" style="color:var\(--con-warn\)" aria-haspopup="dialog" aria-expanded="false">Refresh failing<\/button>/
    );
  });

  it("lets the failing state wrap, since the age and the control no longer fit one phone line", () => {
    const failing = renderBar({ error: "Dashboard request timed out (524)." });
    expect(failing).toMatch(/^<div class="[^"]*flex-wrap[^"]*">/);
    // The control, not the spend, is pushed to the end of the line.
    expect(failing).toMatch(/<span class="con-num flex items-center gap-1\.5"/);
  });

  it("lays out the healthy, aging and offline states as before", () => {
    for (const state of [{}, { online: false }, { fetchedAt: null }]) {
      const html = renderBar(state);
      expect(html, JSON.stringify(state)).not.toContain("Refresh failing");
      expect(html, JSON.stringify(state)).not.toContain("<time");
      expect(html, JSON.stringify(state)).not.toContain("flex-wrap");
      expect(html, JSON.stringify(state)).not.toContain("stale");
    }
    expect(renderBar({ online: false })).toMatch(/<span class="con-num ml-auto flex items-center gap-1\.5"/);
    expect(renderBar()).toMatch(/Fresh/);
  });

  it("opens the reason sheet from the bar and runs the console refresh from its Retry", () => {
    const onClose = vi.fn();
    const onRetry = vi.fn();
    const tree = RefreshFailingSheet({
      error: "Dashboard request timed out (524).",
      fetchedAt: new Date("2026-12-04T21:15:00.000Z"),
      onClose,
      onRetry
    });
    const retry = findElement(tree, (element) => element.type === Btn);
    if (!retry) throw new Error("the sheet renders a Retry button");
    const onClick = retry.props.onClick;
    if (!onClick) throw new Error("the Retry button handles a click");
    onClick();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("wires the sheet's Retry to the console's own refresh", () => {
    const source = readFileSync(resolve(process.cwd(), "app/console/components/chrome.tsx"), "utf8");
    const start = source.indexOf("export function MobileFreshnessBar(");
    const end = source.indexOf("export function FreshnessStrip(");
    if (start < 0 || end < 0) throw new Error("could not slice MobileFreshnessBar");
    const bar = source.slice(start, end);
    expect(bar).toContain("const { refresh } = useConsoleActions();");
    // Portaled: Sheet paints inline, and inside the sticky top bar the tab bar would cover it.
    expect(bar).toMatch(
      /createPortal\(\s*<RefreshFailingSheet[\s\S]*?onRetry=\{refresh\}[\s\S]*?document\.querySelector\("\.console-root"\) \?\? document\.body/
    );
  });

  it("says what failed and what is on screen in the sheet", () => {
    const html = renderToStaticMarkup(
      <RefreshFailingSheet
        error="Dashboard request timed out (524)."
        fetchedAt={new Date("2026-12-04T21:15:00.000Z")}
        onClose={() => {}}
        onRetry={() => {}}
      />
    ).replace(/<!-- -->/g, "");
    expect(html).toContain('role="dialog"');
    expect(html).toMatch(/<h2[^>]*>Refresh failing<\/h2>/);
    expect(html).toMatch(/<p class="[^"]*" role="alert">Dashboard request timed out \(524\)\.<\/p>/);
    expect(html).toContain("Showing the last good data from Dec 4, 2026, 3:15:00 PM.\u00A0 The console keeps retrying on its own.");
    expect(html).toMatch(/Retry now<\/button>/);
  });
});

describe("desktop freshness strip while a refresh is failing", () => {
  it("shares the stale label and keeps its own explanation", () => {
    const html = renderStrip({ error: "Dashboard request timed out (524)." });
    expect(html).toMatch(/Data as of [\d:]+ [AP]M · stale · quotes may be delayed/);
    expect(html).not.toMatch(/· delayed/);
    expect(html).toContain("refresh failing — showing last good data");
  });

  it("reads fresh again once a refresh lands", () => {
    const html = renderStrip();
    expect(html).toMatch(/Data as of [\d:]+ [AP]M · fresh · quotes may be delayed/);
    expect(html).not.toContain("refresh failing");
  });
});
