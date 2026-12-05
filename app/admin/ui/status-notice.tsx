import type { ReactNode } from "react";

// Shared admin notice card: the same chrome the rag-coverage and transcript
// pages use for warnings and honest scope statements (ST-4724).
export function StatusNotice({
  tone,
  title,
  children
}: {
  tone: "warning" | "danger" | "info";
  title: string;
  children: ReactNode;
}) {
  const styles = {
    warning: "border-[color:var(--con-warn-border)] bg-[color:var(--con-warn-soft)] text-[color:var(--con-warn)]",
    danger: "border-[color:var(--con-neg-border)] bg-[color:var(--con-neg-soft)] text-[color:var(--con-neg)]",
    info: "border-[color:var(--con-line)] bg-[color:var(--con-surface-2)] text-[color:var(--con-fg)]"
  }[tone];
  return (
    <div className={`rounded-[var(--con-radius-sm)] border p-3 text-[length:var(--con-fs-sm)] ${styles}`}>
      <strong>{title}</strong>
      <div className="mt-1 opacity-90">{children}</div>
    </div>
  );
}
