import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataCatalogClient } from "../app/admin/data-catalog/data-catalog-client";
import { ADMIN_PAGE_PATHS, adminHostRedirect } from "../app/admin/nav-paths";
import { DualLineChart, SparklineChart } from "../app/admin/server/server-metrics-client";

function tsxFilesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? tsxFilesUnder(path) : path.endsWith(".tsx") ? [path] : [];
  });
}

describe("admin phone navigation drawer (ST-4724)", () => {
  const shell = readFileSync("app/admin/admin-shell.tsx", "utf8");

  it("is a modal that uses the shared focus trap and closes on Escape", () => {
    expect(shell).toContain('import { useFocusTrap } from "../console/ui/focus-trap";');
    expect(shell).toMatch(/useFocusTrap\(drawerRef, mobileMenuOpen, \{ onEscape: \(\) => setMobileMenuOpen\(false\) \}\);/);
    expect(shell).toMatch(
      /<div\s+ref=\{drawerRef\}\s+role="dialog"\s+aria-modal="true"\s+aria-label="Admin navigation"/
    );
  });
});

describe("admin server charts (ST-4724)", () => {
  const points = [
    { timestamp: 1, value: 10 },
    { timestamp: 2, value: 20 },
    { timestamp: 3, value: 15 }
  ];

  it("are named images instead of silent drawings", () => {
    const spark = renderToStaticMarkup(
      createElement(SparklineChart, { points, stroke: "red", fill: "red", label: "CPU usage over the last hour" })
    );
    expect(spark).toContain('role="img"');
    expect(spark).toContain('aria-label="CPU usage over the last hour"');

    const dual = renderToStaticMarkup(
      createElement(DualLineChart, {
        seriesA: points,
        seriesB: points,
        labelA: "Rx (Inbound)",
        labelB: "Tx (Outbound)",
        label: "Network bandwidth",
        formatValue: String
      })
    );
    expect(dual).toContain('role="img"');
    expect(dual).toContain('aria-label="Network bandwidth: Rx (Inbound) and Tx (Outbound) over time"');
  });
});

describe("admin data catalog search (ST-4724)", () => {
  it("names its search field", () => {
    const html = renderToStaticMarkup(createElement(DataCatalogClient));
    expect(html).toMatch(/<input[^>]*type="search"[^>]*aria-label="Filter fields"/);
  });
});

describe("admin table headers (ST-4724)", () => {
  it("give every column header its scope so a screen reader pairs cells with their column", () => {
    const unscoped: string[] = [];
    let headers = 0;
    for (const path of tsxFilesUnder("app/admin")) {
      for (const match of readFileSync(path, "utf8").matchAll(/<th(?![a-zA-Z])([^>]*)>/g)) {
        headers += 1;
        if (!/\bscope="col"/.test(match[1])) unscoped.push(`${path}: ${match[0]}`);
      }
    }

    expect(headers).toBeGreaterThan(40);
    expect(unscoped).toEqual([]);
  });
});

describe("admin page paths (ST-4724)", () => {
  it("keeps one list for the shell and the middleware", () => {
    expect(ADMIN_PAGE_PATHS).toHaveLength(13);
    expect(ADMIN_PAGE_PATHS).toContain("/admin");
    expect(ADMIN_PAGE_PATHS).toContain("/admin/transcript");

    expect(adminHostRedirect("/")).toBe("/admin");
    expect(adminHostRedirect("/llm-stats")).toBe("/admin/llm-stats");
    expect(adminHostRedirect("/admin")).toBeNull();
    expect(adminHostRedirect("/console")).toBeNull();
    expect(adminHostRedirect("/admin/")).toBeNull();
  });

  it("is the only place the shell spells an admin href", () => {
    const shell = readFileSync("app/admin/admin-shell.tsx", "utf8");
    expect(shell).toContain('ADMIN_PATHS');
    expect(shell).not.toMatch(/href: "\/admin/);
  });
});

describe("admin page titles (ST-4724)", () => {
  function adminPageFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? adminPageFiles(path) : entry.name === "page.tsx" ? [path] : [];
    });
  }

  it("gives every admin page a unique tab title with no brand suffix", () => {
    // app/admin/page.tsx is a "use client" page and cannot export metadata; it
    // resolves to the layout's "Admin Portal", which is unique now that every
    // server page carries its own title.
    const resolved: Array<[string, string]> = [];
    for (const file of adminPageFiles("app/admin").sort()) {
      const source = readFileSync(file, "utf8");
      const match = source.match(/title: "([^"]+)"/);
      if (!match) {
        expect(file, "only the client admin page inherits the layout title").toContain("app/admin/page.tsx");
        resolved.push([file, "Admin Portal"]);
        continue;
      }
      const title = match[1];
      expect(title, file).not.toContain("Socratic Trade");
      resolved.push([file, title]);
    }
    const duplicates = resolved.filter(([, titleA], i) => resolved.some(([, titleB], j) => i !== j && titleA === titleB));
    expect(duplicates).toEqual([]);
    expect(resolved).toHaveLength(13);
  });

  it("keeps the nav and the page on one name for the overview and the catalog", () => {
    const shell = readFileSync("app/admin/admin-shell.tsx", "utf8");
    expect(shell).toContain('label: "Overview"');
    expect(shell).toContain('label: "Data Catalog"');
    expect(shell).not.toContain('label: "Data catalog"');
    const adminPage = readFileSync("app/admin/page.tsx", "utf8");
    expect(adminPage).toContain(">Overview</h1>");
    expect(adminPage).not.toContain("Operator Overview");
    const catalog = readFileSync("app/admin/data-catalog/data-catalog-client.tsx", "utf8");
    expect(catalog).toContain("Data Catalog & Completeness");
    const telemetry = readFileSync("app/admin/retrieval-telemetry/retrieval-telemetry-client.tsx", "utf8");
    expect(telemetry).toContain("<h1");
  });
});
