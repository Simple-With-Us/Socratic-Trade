// ST-4724: the admin page paths in one framework-free module, shared by the
// edge middleware (short-URL redirects on the admin brand host) and the admin
// shell's navigation, so the two lists can never disagree again. Keep this
// file free of React and next/* imports: middleware.ts is edge-bundled.

/** Every admin page path, keyed by the role the operator thinks of it as. */
export const ADMIN_PATHS = {
  overview: "/admin",
  connections: "/admin/connections",
  llmUsage: "/admin/llm-usage",
  llmStats: "/admin/llm-stats",
  ragCoverage: "/admin/rag-coverage",
  retrievalTelemetry: "/admin/retrieval-telemetry",
  enrichmentCoverage: "/admin/enrichment-coverage",
  dataCatalog: "/admin/data-catalog",
  operations: "/admin/operations",
  backtestIc: "/admin/backtest-ic",
  server: "/admin/server",
  backups: "/admin/backups",
  transcript: "/admin/transcript"
} as const;

/** Every admin page path as a flat list. */
export const ADMIN_PAGE_PATHS: readonly string[] = Object.values(ADMIN_PATHS);

/**
 * The /admin path a short admin-brand-host path maps to, or null when the path
 * is not one of the admin pages. "/" maps to /admin, and a path that is
 * already under /admin stays as it is.
 */
export function adminHostRedirect(pathname: string): string | null {
  if (pathname === "/") return ADMIN_PATHS.overview;
  const candidate = `/admin${pathname}`;
  return ADMIN_PAGE_PATHS.includes(candidate) ? candidate : null;
}
