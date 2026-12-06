"use client";

import { useEffect, useRef } from "react";
import * as Sentry from "@sentry/nextjs";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button, buttonClass } from "../ui/primitives";

// ST-4724: this boundary renders inside app/admin/layout.tsx, so a thrown admin
// page keeps the AdminShell rail instead of collapsing to the root card, and
// its recovery links stay inside the admin tree.
export default function AdminError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    console.error(error);
    Sentry.captureException(error);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).DD_RUM?.addError(error);
    // Moving focus to the heading is what announces the failure to a screen
    // reader after the boundary swaps in.
    headingRef.current?.focus();
  }, [error]);

  // Fixed copy: raw exception text can carry internals and helps no one here;
  // the digest below is the support reference.
  const message =
    "Something went wrong while loading this page.\u00A0 Try again, or head back to the admin overview.";
  return (
    <section className="mx-auto mt-8 w-full max-w-lg rounded-lg border border-line bg-surface/80 p-5 text-center shadow-[var(--shadow-lg)]">
      <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-neg/30 bg-neg/10 text-neg">
        <AlertTriangle size={20} />
      </div>
      <h1 ref={headingRef} tabIndex={-1} className="text-lg font-semibold">
        Something Went Wrong
      </h1>
      <p className="mt-2 text-sm text-muted">{message}</p>
      {error.digest && <p className="mt-2 text-xs text-faint">Reference: {error.digest}</p>}
      <div className="mt-4 flex flex-wrap justify-center gap-2">
        <Button onClick={reset} size="sm">
          <RotateCcw size={14} /> Try Again
        </Button>
        <a href="/admin" className={buttonClass({ variant: "ghost", size: "sm" })}>
          Back to Admin
        </a>
      </div>
    </section>
  );
}
