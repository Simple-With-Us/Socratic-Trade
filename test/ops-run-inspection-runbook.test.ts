/**
 * ST-4692 (Group G-D second pass, verifier findings GD-2 and GD-3): docs/runbooks/ops-run-inspection.md
 * is what agents read before they call the ops routes, so it must not promise a value, a field or a
 * token behaviour the code does not have.  Each check reads the code the claim is about, so a later
 * change on either side shows up here instead of misleading an agent.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const runbook = read("docs/runbooks/ops-run-inspection.md");

function glossaryRow(kind: string): string {
  const row = runbook.split("\n").find((line) => line.startsWith(`| \`${kind}\` |`));
  if (!row) throw new Error(`the runbook has no glossary row for ${kind}`);
  return row;
}

function quotedMembers(text: string): string[] {
  return [...text.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
}

function section(heading: string): string {
  const start = runbook.indexOf(heading);
  if (start < 0) throw new Error(`the runbook has no section ${heading}`);
  const rest = runbook.slice(start + heading.length);
  const next = rest.search(/\n#{2,4} /);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("ops run inspection runbook", () => {
  it("lists every rag_hyde_failed kind the HyDE writer can record", () => {
    const source = read("src/lib/rag/multi-query.ts");
    const union = source.match(/export type HydeFailureKind = ([^;]+);/);
    expect(union).not.toBeNull();
    const kinds = quotedMembers(union![1]);
    expect(kinds.length).toBeGreaterThan(0);
    const row = glossaryRow("rag_hyde_failed");
    for (const kind of kinds) expect(row).toContain(`\`${kind}\``);
  });

  it("names the llm_fallback_skipped reasons the writer records, and calls only the others reserved", () => {
    const source = read("src/lib/red-team.ts");
    const signature = source.slice(source.indexOf("export function recordLlmFallbackSkipped("));
    const union = signature.match(/reason: ([^;]+);/);
    expect(union).not.toBeNull();
    const written = quotedMembers(union![1]);
    expect(written.length).toBeGreaterThan(0);
    const row = glossaryRow("llm_fallback_skipped");
    const sentences = row.split(/\.\s+/);
    for (const reason of written) {
      expect(row).toContain(`\`${reason}\``);
      // A reason the writer records is never described as reserved or not yet recorded.
      for (const sentence of sentences.filter((s) => s.includes(`\`${reason}\``))) {
        expect(sentence).not.toMatch(/reserved|not recorded|no skip/i);
      }
    }
    // The spec's other names appear only as reserved while no writer records them.
    for (const reason of ["over_budget", "cooling"].filter((name) => !written.includes(name))) {
      const mentions = sentences.filter((s) => s.includes(`\`${reason}\``));
      for (const sentence of mentions) expect(sentence).toMatch(/reserved/);
    }
  });

  it("does not promise a lastStep field while the restart sweep does not write one", () => {
    const sweep = read("src/lib/db-execution.ts");
    const crashAudit = sweep.slice(sweep.indexOf('"strategy_run_crashed",'), sweep.indexOf('"strategy_run_crashed",') + 1200);
    const writesLastStep = /\blastStep\b/.test(crashAudit);
    expect(runbook.includes("`lastStep`")).toBe(writesLastStep);
  });

  it("lists exactly the GET routes that still take only the diagnostic token", () => {
    const opsDir = join(ROOT, "app/api/ops");
    const routes: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name === "route.ts") routes.push(path);
      }
    };
    walk(opsDir);
    const diagnosticOnlyGets = routes
      .filter((path) => {
        const source = readFileSync(path, "utf8");
        return /export async function GET\(/.test(source) && !source.includes("authorizeOpsReadRequest(");
      })
      .map((path) => `/api/ops/${path.slice(opsDir.length + 1, -"/route.ts".length)}`)
      .sort();
    expect(diagnosticOnlyGets).toEqual(["/api/ops/account-activity", "/api/ops/fill-reconcile"]);

    // Plain `GET /api/ops/<route>` names only; `GET /api/ops/snapshot?orders=1` is not matched.
    const listed = [...section("### Routes That Stay On The Diagnostic Token").matchAll(/`GET (\/api\/ops\/[a-z/-]+)`/g)].map(
      (match) => match[1]
    );
    expect([...new Set(listed)].sort()).toEqual(diagnosticOnlyGets);
    // The general token line names the exceptions instead of saying every GET route takes the read token.
    expect(runbook).not.toContain("The ops GET routes accept `OPS_READ_TOKEN`");
  });

  it("says which read-token parameters make outside calls, and the routes still have them", () => {
    const snapshotRoute = read("app/api/ops/snapshot/route.ts");
    const performanceRoute = read("app/api/ops/performance/route.ts");
    expect(snapshotRoute).toContain("authorizeOpsReadRequest(");
    expect(snapshotRoute).toContain('searchParams.get("orders")');
    expect(read("src/lib/ops-snapshot.ts")).toContain("gateway.getEquityOrders(");
    expect(performanceRoute).toContain("authorizeOpsReadRequest(");
    expect(performanceRoute).toMatch(/marksParam === "live"/);

    const tokenSection = section("### Routes That Stay On The Diagnostic Token");
    expect(tokenSection).toContain("`GET /api/ops/snapshot?orders=1`");
    expect(tokenSection).toContain("`GET /api/ops/performance?marks=live`");
    expect(runbook).not.toContain("The read token is meant for routes that only read the app's own records.");
  });

  it("documents the final-size Red re-review as an error only when available is false, as the read side treats it", () => {
    const row = glossaryRow("red_team_rereview_after_broker_minimum");
    expect(row).toContain("A row with `available` false is an error");
    expect(row).toContain("llm-errors source");
    expect(row).toContain("A row with `available` true is not an error");
    // auditErrorMessage puts the phase and error name first for every kind, this one included.
    expect(row).toContain("leads with `ownerApprovalReason`, after the error name when one was recorded");
    expect(row).not.toContain("starts with `ownerApprovalReason`");
    expect(row).toContain("`recentAudit`");
    // The code the row describes: an llm-errors source matched on available = 0, and a recentAudit kind.
    expect(read("src/lib/ops-runs.ts")).toContain(`{ kind: "red_team_rereview_after_broker_minimum", where: "json_extract(payload, '$.available') = 0" }`);
    const snapshot = read("src/lib/ops-snapshot.ts");
    const start = snapshot.indexOf("export const OPS_AUDIT_KINDS");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(snapshot.slice(start, snapshot.indexOf("]);", start))).toContain('"red_team_rereview_after_broker_minimum"');
  });

  it("documents the snapshot's 31-day floor for status and account filters", () => {
    expect(read("src/lib/ops-runs.ts")).toMatch(/export const OPS_WINDOW_MAX_DAYS = 31;/);
    expect(read("app/api/ops/snapshot/route.ts")).toContain("OPS_WINDOW_MAX_DAYS");
    const snapshot = section("### `GET /api/ops/snapshot` (Existing)");
    expect(snapshot).toMatch(/With `account` or `status`, the server never looks back more than 31 days/);
  });
});
