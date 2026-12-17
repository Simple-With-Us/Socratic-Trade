"use client";

/** Minimal client-side column sorting for the console's mid-size tables
 *  (positions, orders) — the scan table's sort pattern (scan-table.tsx)
 *  without the column picker: each sortable header is a button that flips
 *  desc/asc, missing values sort last in BOTH directions so the interesting
 *  rows stay on top, and a `null` sort state leaves the server's own order
 *  (stale-first open orders, newest-first history) untouched. Report
 *  2026-12-16 §5: these tables lacked the scan table's sort affordance. */

import { useState } from "react";
import { cx } from "../lib/format";

export type SortDir = "asc" | "desc";
export type TableSort = { col: string; dir: SortDir } | null;

/** Missing values (undefined/null/NaN) sort last in BOTH directions — the
 *  same contract as the scan table's compareValues. */
export function compareValues(a: unknown, b: unknown, dir: SortDir): number {
  const aMissing = a === undefined || a === null || (typeof a === "number" && !Number.isFinite(a));
  const bMissing = b === undefined || b === null || (typeof b === "number" && !Number.isFinite(b));
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  const base = typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b));
  return dir === "asc" ? base : -base;
}

/** Stable copy of `rows` ordered by the selected column's accessor. An unknown
 *  column id (or null sort) returns the rows unchanged. */
export function sortRows<T>(rows: T[], sort: TableSort, accessors: Record<string, (row: T) => unknown>): T[] {
  if (!sort) return rows;
  const accessor = accessors[sort.col];
  if (!accessor) return rows;
  return [...rows].sort((a, b) => compareValues(accessor(a), accessor(b), sort.dir));
}

/** Sort state starts null (the server's own order); the first click on a
 *  column sorts descending, the second flips it ascending — the scan table's
 *  toggle. */
export function useTableSort(): { sort: TableSort; toggle: (col: string) => void } {
  const [sort, setSort] = useState<TableSort>(null);
  const toggle = (col: string) =>
    setSort((current) => ({ col, dir: current !== null && current.col === col && current.dir === "desc" ? "asc" : "desc" }));
  return { sort, toggle };
}

/** A table header whose label is a sort button. Inactive headers keep the
 *  plain look (the direction glyph reserves its space at opacity 0, so no
 *  column shifts when a sort engages); `aria-sort` announces the active one. */
export function SortableTh({
  id,
  sort,
  onToggle,
  title,
  className,
  children
}: {
  id: string;
  sort: TableSort;
  onToggle: (col: string) => void;
  title?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const active = sort !== null && sort.col === id ? sort : null;
  return (
    <th
      scope="col"
      title={title}
      aria-sort={active ? (active.dir === "asc" ? "ascending" : "descending") : undefined}
      className={className}
    >
      <button type="button" onClick={() => onToggle(id)} className="inline-flex cursor-pointer select-none items-center gap-1">
        {children}
        <span aria-hidden className={cx("text-[length:var(--con-fs-2xs)]", !active && "opacity-0")}>
          {active && active.dir === "asc" ? "▲" : "▼"}
        </span>
      </button>
    </th>
  );
}
