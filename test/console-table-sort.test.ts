import { describe, expect, it } from "vitest";
import { compareValues, sortRows } from "../app/console/components/table-sort";

// The minimal client-side column sort shared by the positions and orders
// tables (the scan table's pattern without the column picker). The load-bearing
// contract: missing values sort last in BOTH directions, and a null sort
// leaves the server's own order untouched.

describe("compareValues", () => {
  it("orders numbers ascending and flips for desc", () => {
    expect(compareValues(1, 2, "asc")).toBeLessThan(0);
    expect(compareValues(2, 1, "asc")).toBeGreaterThan(0);
    expect(compareValues(1, 2, "desc")).toBeGreaterThan(0);
    expect(compareValues(2, 1, "desc")).toBeLessThan(0);
  });

  it("orders strings case-insensitively via localeCompare", () => {
    expect(compareValues("AAC", "ZZZ", "asc")).toBeLessThan(0);
    expect(compareValues("ZZZ", "AAC", "desc")).toBeLessThan(0);
  });

  it("sorts missing values last in BOTH directions", () => {
    for (const dir of ["asc", "desc"] as const) {
      expect(compareValues(undefined, 5, dir)).toBeGreaterThan(0);
      expect(compareValues(5, undefined, dir)).toBeLessThan(0);
      expect(compareValues(null, 5, dir)).toBeGreaterThan(0);
      expect(compareValues(5, null, dir)).toBeLessThan(0);
      expect(compareValues(Number.NaN, 5, dir)).toBeGreaterThan(0);
      expect(compareValues(undefined, null, dir)).toBe(0);
    }
  });
});

describe("sortRows", () => {
  const accessors: Record<string, (row: { s: string; n?: number }) => unknown> = {
    s: (row) => row.s,
    n: (row) => row.n
  };
  const rows = [
    { s: "CCC", n: 3 },
    { s: "AAA", n: undefined },
    { s: "BBB", n: 1 }
  ];

  it("returns the rows unchanged for a null sort (server order preserved)", () => {
    expect(sortRows(rows, null, accessors)).toEqual(rows);
  });

  it("returns the rows unchanged for an unknown column id", () => {
    expect(sortRows(rows, { col: "nope", dir: "desc" }, accessors)).toEqual(rows);
  });

  it("sorts by an accessor and does not mutate the input", () => {
    const sorted = sortRows(rows, { col: "s", dir: "asc" }, accessors);
    expect(sorted.map((r) => r.s)).toEqual(["AAA", "BBB", "CCC"]);
    expect(rows.map((r) => r.s)).toEqual(["CCC", "AAA", "BBB"]);
  });

  it("keeps missing values last in both directions", () => {
    expect(sortRows(rows, { col: "n", dir: "asc" }, accessors).map((r) => r.n)).toEqual([1, 3, undefined]);
    expect(sortRows(rows, { col: "n", dir: "desc" }, accessors).map((r) => r.n)).toEqual([3, 1, undefined]);
  });
});
