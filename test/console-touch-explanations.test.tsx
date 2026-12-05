/** ST-4725 WC-07 — explanations must be reachable on a touch device, not only in a hover title.
 *
 *  The three sites the audit named, and what each fix claims:
 *   - Orders: a disabled "Replace at market" showed no tooltip in most browsers, and a phone has
 *     no hover at all, so the reason (not stale yet, system stopped, no broker account) printed
 *     nowhere.  When the replacement is unavailable, the reason prints under the actions.
 *   - Scan: two or more scan warnings collapsed to "… (+N more — hover for all)" on a screen
 *     that cannot hover.  They now open through a disclosure; one warning still prints
 *     outright.
 *   - Settings: notification hints were truncated to 45% with the full text only in the row's
 *     title.  Below sm the hint wraps onto its own line; from sm up the truncation stays.
 *
 *  This repo's vitest setup is node-only, so the claims are checked by rendering what renders
 *  cheaply and by source slices of the three pages. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Tooltip } from "../app/console/ui/primitives";
import { OrderRowActions, type OrderActionsView } from "../app/console/orders/order-row-actions";

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");

describe("orders: the reason a replacement is unavailable is visible text", () => {
  /** An actions view whose replacement is blocked with a known reason. */
  function blockedView(replaceTitle: string): OrderActionsView {
    return { showReplace: true, replaceEnabled: false, replaceTitle };
  }

  it("prints the title's reason under the actions when the replacement is disabled", () => {
    const tree = OrderRowActions({
      view: blockedView("Start the system first — replacing places a NEW order, which the server refuses while everything is stopped."),
      onReplace: () => {},
      onCancel: () => {}
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("Start the system first");
    expect(html).toMatch(/role="note"/);
    expect(html).toContain("Replace at market");
    // The button stays disabled with its title as before.
    expect(html).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*Replace at market/);
  });

  it("prints nothing extra while the replacement is available", () => {
    const tree = OrderRowActions({
      view: { ...blockedView("irrelevant"), replaceEnabled: true },
      onReplace: () => {},
      onCancel: () => {}
    });
    expect(renderToStaticMarkup(tree)).not.toContain("role=\"note\"");
  });

  it("leaves the Cancel button and its own title alone", () => {
    const html = renderToStaticMarkup(
      OrderRowActions({ view: blockedView("no account"), onReplace: () => {}, onCancel: () => {} })
    );
    expect(html).toContain("Cancel");
    expect(html).toMatch(/Ask the broker to cancel this order/);
  });
});

describe("scan: warnings and the gating note are readable without hover", () => {
  it("several warnings open through a disclosure listing every one", () => {
    const source = read("app/console/scan/page.tsx");
    expect(source).toMatch(/scan\.warnings\.length > 1 && \(\s*<details[\s\S]{0,200}con-disclosure/);
    expect(source).toContain("{scan.warnings.length} warnings");
    expect(source).toContain("scan.warnings.map((warning) => (");
    // The hover-only phrasing is gone.
    expect(source).not.toContain("hover for all");
    // A single warning still prints as the plain notice.
    expect(source).toMatch(/scan\.warnings\.length === 1 && \(\s*<p/);
  });

  it("the gating explanation rides the tap-capable Tooltip, like the Scoring card", () => {
    const source = read("app/console/scan/page.tsx");
    expect(source).toMatch(/<Tooltip content=\{gatingLabel\.title\}>\s*<span className="text-\[color:var\(--con-faint\)\]">\s*Gating:/);
    const html = renderToStaticMarkup(
      <Tooltip content={"Gating is enabled and this fresh FAIL_SIGNIFICANCE verdict is currently zeroing the congress signal in this scan."}>
        <span>Gating: Zeroing</span>
      </Tooltip>
    );
    // The tooltip text is in the DOM for assistive tech, and the trigger is focusable.
    expect(html).toContain("zeroing the congress signal");
    expect(html).toMatch(/tabindex="0"/);
  });
});

describe("settings: notification hints survive a phone row", () => {
  it("wraps the hint below sm and keeps the desktop truncation", () => {
    const source = read("app/console/settings/page.tsx");
    expect(source).toContain("min-w-0 flex-1 basis-full text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)] sm:max-w-[45%] sm:flex-auto sm:basis-auto sm:shrink sm:truncate");
    // The row wraps so the hint has somewhere to go.
    expect(source).toMatch(/flex flex-wrap cursor-pointer items-center gap-2 rounded-control px-2 py-1\.5/);
  });
});
