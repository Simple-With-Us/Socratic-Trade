"use client";

/** The coach note outcome line (WC-09).  Lives outside page.tsx because a Next.js page
 *  module may only export its default.  The outcome line beside Save Note: a failed send is an alert in the negative
 *  color with a fixed prefix and the full server text on its title; success is a polite
 *  status in the positive color.  Nothing renders while a send is in flight. */
export function CoachNoteStatus({ message, failed }: { message: string | null; failed: boolean }) {
  if (!message) return null;
  if (failed) {
    return (
      <span
        className="max-w-[280px] truncate text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-neg)]"
        role="alert"
        title={message}
      >
        Note not saved.  {message}
      </span>
    );
  }
  return (
    <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-pos)]" role="status">
      {message}
    </span>
  );
}
