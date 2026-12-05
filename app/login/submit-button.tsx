"use client";

import type { ReactNode } from "react";
import { useFormStatus } from "react-dom";

// The provider buttons sit in server-action forms, so on a slow network the
// OAuth hop can be submitted twice before the redirect lands. useFormStatus
// disables the submit button for as long as its own form is pending.
export function SubmitButton({ className, children }: { className?: string; children?: ReactNode }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending} aria-busy={pending}>
      {children}
    </button>
  );
}
