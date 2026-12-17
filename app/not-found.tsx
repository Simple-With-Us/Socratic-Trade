// Root 404 — the last public surface that rendered unstyled (report
// 2026-12-16 §6.1). Any signed-in typo and the gated public routes land here.
// Styled like the access-denied body (bg-bg/text-fg tokens) with the same
// two exits; /console/* hits keep their own console-scoped 404
// (app/console/not-found.tsx), which the shell wraps.

import { buttonClass } from "./ui/primitives";

export default function NotFound() {
  // A server component cannot call buttonClass, so the links are drawn with
  // its class strings directly — the same contract access-denied-body.tsx
  // documents.
  return (
    <main className="grid min-h-screen place-items-center bg-bg px-6 text-center">
      <div className="max-w-md space-y-3">
        <h1 className="text-xl font-semibold text-fg">Page Not Found</h1>
        <p className="text-sm text-muted">
          That page doesn&apos;t exist.{"\u00A0 "}
          It may have been renamed, moved, or it may be behind a sign-in.
        </p>
        <div className="flex flex-wrap justify-center gap-2 pt-2">
          <a href="/console" className={buttonClass({ variant: "primary" })}>
            Back to Console
          </a>
          <a href="/login" className={buttonClass({ variant: "ghost" })}>
            Sign In
          </a>
        </div>
      </div>
    </main>
  );
}
