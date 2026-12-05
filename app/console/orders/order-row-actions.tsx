"use client";

/** The shared Replace/Cancel actions row (WC-07's visible reason). Lives outside page.tsx
 *  because a Next.js page module may only export its default. */

import { Btn } from "../ui/primitives";

/** What the actions row needs from the full row view.  The structural type lets the
 *  actions be rendered (and tested) from just these fields. */
export interface OrderActionsView {
  showReplace: boolean;
  replaceEnabled: boolean;
  replaceTitle: string;
}

export function OrderRowActions({
  view,
  onReplace,
  onCancel
}: {
  view: OrderActionsView;
  onReplace: () => void;
  onCancel: () => void;
}) {
  // WC-07: a disabled button shows no tooltip, and a phone has no hover, so the reason the
  // replacement is unavailable prints under the actions instead of living only in the title.
  return (
    <div className="flex flex-col items-end gap-1">
      {!view.replaceEnabled && view.showReplace && (
        <p className="max-w-[280px] text-right text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]" role="note">
          {view.replaceTitle}
        </p>
      )}
      <div className="flex justify-end gap-1.5 whitespace-nowrap">
      {view.showReplace && (
        <Btn
          size="sm"
          variant="outline"
          disabled={!view.replaceEnabled}
          onClick={onReplace}
          title={view.replaceTitle}
          className="max-lg:min-h-10"
          align="right"
        >
          Replace at market
        </Btn>
      )}
      <Btn
        size="sm"
        variant="dangerOutline"
        onClick={onCancel}
        title="Ask the broker to cancel this order.  Risk-reducing — allowed even while the system is stopped; fills that already happened stand."
        className="max-lg:min-h-10"
        align="right"
      >
        Cancel
      </Btn>
      </div>
    </div>
  );
}
