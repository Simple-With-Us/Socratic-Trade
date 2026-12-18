"use client";

/** Console-scoped error boundary. Next.js mounts this wherever a /console/*
 *  page segment throws, so the desk shell (top bar, rail, freshness strip)
 *  stays mounted and the owner never gets ejected into the legacy-styled
 *  global error page. Renders with the console's own con-* tokens (the
 *  .console-root scope on the shell supplies the variables), a Retry button
 *  bound to the boundary's reset, and the server digest as the support
 *  reference. Raw exception text is never rendered — it can carry internals;
 *  the digest below is the support reference. */

import { useEffect, useRef } from "react";
import * as Sentry from "@sentry/nextjs";
import { AlertTriangle, RotateCcw } from "lucide-react";

export default function ConsoleError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    console.error(error);
    Sentry.captureException(error);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).DD_RUM?.addError(error);
    // Same announcement contract as the global boundary (ST-4724): moving
    // focus to the heading is what tells a screen reader the page failed.
    headingRef.current?.focus();
  }, [error]);

  const message = "Something went wrong while loading this console screen.\u00A0 Retry, or head back to Home.";
  return (
    <section className="mx-auto mt-8 flex max-w-lg flex-col items-center gap-3 px-4 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-control border border-[color:var(--con-neg-border)] bg-[color:var(--con-neg-soft)] text-[color:var(--con-neg)]">
        <AlertTriangle size={20} />
      </div>
      <h1 ref={headingRef} tabIndex={-1} className="con-card-title">
        Something Went Wrong
      </h1>
      <p className="text-[length:var(--con-fs-sm)] leading-relaxed text-[color:var(--con-muted)]">{message}</p>
      {error.digest && (
        <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">Reference: {error.digest}</p>
      )}
      <div className="mt-2 flex flex-wrap justify-center gap-2">
        <button type="button" onClick={reset} className="con-btn con-btn-primary con-btn-sm">
          <RotateCcw size={14} />
          Retry
        </button>
        <a href="/console" className="con-btn con-btn-ghost con-btn-sm">
          Back to Home
        </a>
      </div>
    </section>
  );
}
