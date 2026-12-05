/** ST-4725 WC-12 — a truncated Alerts Center preview says so and links onward.
 *
 *  The bug: Proposals renders <AlertCenter maxItems={8} />, the component silently
 *  sliced its rows, and the filter chips above still count every alert — so twelve
 *  attention alerts showed eight rows under an "Attention 12" chip with no "showing 8"
 *  and no way to the other four from that screen.%%The bell's preview was already cut
 *  for exactly this reason (2026-11-23); this one kept hiding alerts where approvals
 *  are decided.
 *
 *  The contract now: when maxItems truncates, a footer link — "View all N alerts" to
 *  the Alerts Center's own href — renders under the rows.%%No truncation, no footer;
 *  the full Alerts Center on Activity is untouched. */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { NotificationEvent } from "@/lib/types";
import { ALERTS_CENTER_HREF } from "../app/console/components/notification-inbox";
import { computeTruncatedCount } from "../app/console/components/alert-center";

vi.mock("../app/console/lib/useConsoleData", () => ({
  useConsoleActions: () => ({ refresh: vi.fn(async () => {}) })
}));

function alert(id: string, createdAt = "2026-12-04T21:00:00.000Z"): NotificationEvent {
  return {
    id,
    type: "run_failed",
    title: `Alert ${id}`,
    status: "delivered",
    payload: {},
    createdAt
  } as unknown as NotificationEvent;
}

describe("computeTruncatedCount", () => {
  // Rows, not raw events, and typed like the component's own AlertCenterRow (which is
  // module-private) instead of an `as never` cast that would accept anything (Kody).
  type PreviewRow = {
    event: NotificationEvent;
    title: string;
    detail: string;
    tone: "neg" | "warn" | "accent" | "muted";
    repeatCount: number;
    firstAt: string;
    eventIds: string[];
  };
  const rows: PreviewRow[] = Array.from({ length: 12 }, (_, i) => {
    const event = alert(`a${i}`);
    return {
      event,
      title: `Alert a${i}`,
      detail: "",
      tone: "neg",
      repeatCount: 1,
      firstAt: event.createdAt,
      eventIds: [event.id]
    };
  });

  it("counts what maxItems hides", () => {
    expect(computeTruncatedCount(rows, 8, "attention", "")).toBe(4);
    expect(computeTruncatedCount(rows, undefined, "attention", "")).toBe(0);
    expect(computeTruncatedCount(rows, 12, "attention", "")).toBe(0);
    expect(computeTruncatedCount(rows, 20, "attention", "")).toBe(0);
  });
});

describe("the preview footer", () => {
  it("renders a link to the Alerts Center reading View all N alerts, by source", () => {
    const source = readAlertCenter();
    expect(source).toMatch(/truncatedCount > 0 && \(\s*<Link\s*href=\{ALERTS_CENTER_HREF\}/);
    expect(source).toContain("View all {visibleRows.length + truncatedCount} alerts");
    // The helper returns zero without a cap, so the full center stays footerless.
    expect(source).toMatch(/export function computeTruncatedCount\([\s\S]{0,200}if \(typeof maxItems !== "number"\) return 0;/);
  });

  it("the href is the Alerts Center tab the bell already uses", () => {
    expect(ALERTS_CENTER_HREF).toBe("/console/activity?tab=alerts");
  });

  it("renders nothing without truncation", () => {
    expect(renderToStaticMarkup(<PreviewProbe notifications={[alert("a1")]} maxItems={8} />)).not.toContain("View all");
    expect(renderToStaticMarkup(<PreviewProbe notifications={[alert("a1")]} />)).not.toContain("View all");
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AlertCenter } from "../app/console/components/alert-center";
import type { ConnectedAccount } from "@/lib/types";
import type { DashboardSnapshot } from "../app/dashboard-types";

function readAlertCenter(): string {
  return readFileSync(resolve(process.cwd(), "app/console/components/alert-center.tsx"), "utf8");
}

/** Twelve real rows through the real component: the footer renders and counts honestly. */
function PreviewProbe({ notifications, maxItems }: { notifications: NotificationEvent[]; maxItems?: number }) {
  return (
    <AlertCenter
      notifications={notifications}
      connectedAccounts={[] as unknown as ConnectedAccount[]}
      symbolMetaBySymbol={{} as unknown as DashboardSnapshot["symbolMetaBySymbol"]}
      activeAccountId={undefined}
      maxItems={maxItems}
    />
  );
}

describe("AlertCenter with twelve rows and maxItems=8", () => {
  const notifications = Array.from({ length: 12 }, (_, i) => alert(`a${i}`));

  it("renders the View all link with the honest count", () => {
    const html = renderToStaticMarkup(<PreviewProbe notifications={notifications} maxItems={8} />).replace(/<!-- -->/g, "");
    expect(html).toContain("View all 12 alerts");
    expect(html).toMatch(new RegExp(`href="${ALERTS_CENTER_HREF.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
    // The preview itself still stops at eight rows (the provider rollup aside, none here).
    expect(html.match(/Alert a\d+</g)?.length).toBe(8);
  });

  it("twelve rows with no cap render everything and no footer", () => {
    const html = renderToStaticMarkup(<PreviewProbe notifications={notifications} />).replace(/<!-- -->/g, "");
    expect(html).not.toContain("View all");
    expect(html.match(/Alert a\d+</g)?.length).toBe(12);
  });
});
