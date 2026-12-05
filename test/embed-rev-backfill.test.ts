// ST-4682 (OD-6) — embedding representation revision bump + bounded backfill planner/driver.
// NO network: the driver's embed path is a mocked slice runner; the planner reads only a temp
// SQLite ledger. Covers:
//   1. Pure revision logic — managed class gets rev 4, non-managed stays 1/2, clean-text flag
//      semantics preserved; parse rules for stamped/missing/garbage revisions.
//   2. Reuse semantics — rows stamped BELOW the managed target count stale-to-re-embed (trigger);
//      rows AT the target count fresh (the commit-id short-circuit reuses them). Rev 3 (reserved)
//      and pre-tag rows count stale. Older stamps stay readable, never read failures.
//   3. Planner counts + budget math — per-(collection, source) grouping, coverable vs live-touch,
//      estimated embed inputs/tokens.
//   4. Driver — dry-run touches nothing; bounded execute stops on row budget; resume accumulates
//      the settings-table watermark across runs; a watermark under a different target revision is
//      discarded; embed-error cap and lease-busy stop reasons; a slice that loses the live
//      database's write-lock race is retried, then stops cleanly as sqlite-busy.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = `file:${join(tmpdir(), `socratic-embed-rev-backfill-${randomUUID()}.db`)}`;
process.env.ENCRYPTION_KEY = "0".repeat(64);

beforeAll(async () => {
  const { getDb } = await import("../src/lib/db");
  getDb();
}, 180_000);

async function freshTargetRevision(): Promise<string> {
  const { activeEmbeddingModel, currentManagedEmbedRevisionForModel } = await import("../src/lib/vector-db");
  return currentManagedEmbedRevisionForModel(activeEmbeddingModel("local"));
}


let commitSeq = 0;
async function seedCommit(input: {
  source: string;
  embedRevision: string;
  expectedVectors: number;
  state?: string;
  vectorNamespace?: string;
}): Promise<string> {
  const { getDb } = await import("../src/lib/db");
  const id = `vcommit:test:${input.source}:${(commitSeq += 1)}`;
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO vector_ingest_commits (
      id, tenant_scope, user_id, source, accession, document_key, content_version,
      retrieval_metadata_version, parser_revision, embed_revision, expected_vectors,
      vector_namespace, state, created_at, updated_at, committed_at
    ) VALUES (?, 'shared:operator', 'local', ?, ?, ?, 'cv-1',
      'rmv-1', 'parser-v1', ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, input.source, `acc-${commitSeq}`, `key-${commitSeq}`, input.embedRevision,
    input.expectedVectors, input.vectorNamespace ?? "managed", input.state ?? "committed",
    now, now, now
  );
  return id;
}

afterEach(async () => {
  const { getDb } = await import("../src/lib/db");
  getDb().prepare("DELETE FROM vector_ingest_commits").run();
  getDb().prepare("DELETE FROM chunk_occurrences").run();
  const { clearEmbedRevBackfillWatermark } = await import("../src/lib/rag/embed-rev-backfill");
  clearEmbedRevBackfillWatermark();
  delete process.env.VECTOR_EMBED_CLEAN_TEXT;
});

describe("managed embedding revision (ST-4682 OD-6)", () => {
  it("non-managed currentEmbedRev keeps 1/2 clean-text semantics; managed class resolves to 4", async () => {
    const { currentEmbedRev, managedContextEmbedRev, embeddingSpaceRevisionForModel, currentManagedEmbedRevisionForModel } =
      await import("../src/lib/vector-db");
    expect(currentEmbedRev()).toBe(1);
    expect(currentEmbedRev(true)).toBe(4);
    expect(managedContextEmbedRev()).toBe(4);
    // Bge-m3 space: non-managed keeps the historical v1 suffix; managed jumps to v4.
    expect(embeddingSpaceRevisionForModel("baai/bge-m3")).toBe("v1-baai-bge-m3");
    expect(currentManagedEmbedRevisionForModel("baai/bge-m3")).toBe("v4-baai-bge-m3");
    // Voyage keeps the bare `v{rev}` tag form.
    expect(embeddingSpaceRevisionForModel("voyage-finance-2")).toBe("v1");
    expect(currentManagedEmbedRevisionForModel("voyage-finance-2")).toBe("v4");
  });

  it("clean-text flag still moves the non-managed revision to 2; managed stays 4 (rev 3 skipped)", async () => {
    process.env.VECTOR_EMBED_CLEAN_TEXT = "on";
    const { currentEmbedRev, managedContextEmbedRev } = await import("../src/lib/vector-db");
    expect(currentEmbedRev()).toBe(2);
    expect(currentEmbedRev(true)).toBe(4);
    expect(managedContextEmbedRev()).toBe(4);
  });

  it("parseEmbedRevisionNumber: vN prefix parses, missing/garbage parses to 0 (maximally stale, never throws)", async () => {
    const { parseEmbedRevisionNumber } = await import("../src/lib/rag/embed-rev-backfill");
    expect(parseEmbedRevisionNumber("v4-baai-bge-m3")).toBe(4);
    expect(parseEmbedRevisionNumber("v1")).toBe(1);
    expect(parseEmbedRevisionNumber("v2-baai-bge-m3")).toBe(2);
    expect(parseEmbedRevisionNumber("v3")).toBe(3);
    expect(parseEmbedRevisionNumber(undefined)).toBe(0);
    expect(parseEmbedRevisionNumber(null)).toBe(0);
    expect(parseEmbedRevisionNumber("")).toBe(0);
    expect(parseEmbedRevisionNumber("1")).toBe(0);
    expect(parseEmbedRevisionNumber("revision-2")).toBe(0);
    expect(parseEmbedRevisionNumber(4)).toBe(0);
  });
});

describe("planEmbedRevBackfill", () => {
  it("groups committed rows per (namespace, source); stale = stamp below the managed target (4)", async () => {
    const target = await freshTargetRevision();
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 3 });
    await seedCommit({ source: "sec-edgar", embedRevision: "v2-baai-bge-m3", expectedVectors: 2 });
    await seedCommit({ source: "sec-edgar", embedRevision: target, expectedVectors: 10 }); // fresh → reuse
    await seedCommit({ source: "sec-edgar", embedRevision: "v3-baai-bge-m3", expectedVectors: 1 }); // reserved slot → stale
    await seedCommit({ source: "earningscalls-dev", embedRevision: "v1-baai-bge-m3", expectedVectors: 4 });
    await seedCommit({ source: "roic-transcripts", embedRevision: "v2-baai-bge-m3", expectedVectors: 5 });
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1, state: "aborted" });
    await seedCommit({ source: "notes-private", embedRevision: "v1-baai-bge-m3", expectedVectors: 1, vectorNamespace: "private:t1" });

    const { planEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");
    const plan = planEmbedRevBackfill({ tokensPerRow: 600 });

    expect(plan.targetEmbedRevision).toBe(target);
    expect(plan.targetRev).toBe(4);
    // Committed rows only: 3+2+1+4+5+1 = 16 stale across the seeds (fresh v4 row and aborted excluded).
    expect(plan.staleRows).toBe(16);
    // Coverable (sources the live-scan runner can reconstruct): sec-edgar 3+2+1 + earningscalls-dev 4.
    expect(plan.coverableStaleRows).toBe(10);
    expect(plan.uncoverableStaleRows).toBe(6); // roic-transcripts(5) + notes-private(1)
    expect(plan.estimatedEmbedCalls).toBe(10);
    expect(plan.estimatedTokens).toBe(6000);
    expect(plan.collections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ vectorNamespace: "managed", source: "sec-edgar", totalCommits: 4, staleCommits: 3, staleRows: 6, runnerCovers: true }),
        expect.objectContaining({ vectorNamespace: "managed", source: "roic-transcripts", staleRows: 5, runnerCovers: false }),
        expect.objectContaining({ vectorNamespace: "private:t1", source: "notes-private", staleRows: 1, runnerCovers: false })
      ])
    );
  });

  it("coveredSources option extends coverage; a fully-v4 ledger plans zero work", async () => {
    const target = await freshTargetRevision();
    await seedCommit({ source: "insider-filing", embedRevision: "v1-baai-bge-m3", expectedVectors: 2 });
    await seedCommit({ source: "sec-edgar", embedRevision: target, expectedVectors: 4 });
    const { planEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");

    const base = planEmbedRevBackfill();
    expect(base.staleRows).toBe(2);
    expect(base.coverableStaleRows).toBe(0); // insider-filing only covered when selected explicitly

    const extended = planEmbedRevBackfill({ coveredSources: ["insider-filing"] });
    expect(extended.coverableStaleRows).toBe(2);

    // Simulate the re-embed having landed: every committed row now carries the target stamp.
    const { getDb } = await import("../src/lib/db");
    getDb().prepare("UPDATE vector_ingest_commits SET embed_revision = ?").run(target);
    const done = planEmbedRevBackfill({ coveredSources: ["insider-filing"] });
    expect(done.staleRows).toBe(0);
    expect(done.coverableStaleRows).toBe(0);
    expect(done.estimatedEmbedCalls).toBe(0);
    expect(done.estimatedTokens).toBe(0);
  });
});

describe("parseEmbedRevSymbolScope (ST-4682 OD-6)", () => {
  it("reads a CSV scope into unique uppercase symbols; an empty scope means the whole corpus", async () => {
    const { parseEmbedRevSymbolScope } = await import("../src/lib/rag/embed-rev-backfill");
    expect(parseEmbedRevSymbolScope("cvx, EOG ,, vzx")).toEqual(["CVX", "EOG", "VZX"]);
    expect(parseEmbedRevSymbolScope("cvx,CVX")).toEqual(["CVX"]);
    expect(parseEmbedRevSymbolScope("")).toEqual([]);
    expect(parseEmbedRevSymbolScope(undefined)).toEqual([]);
    expect(parseEmbedRevSymbolScope(null)).toEqual([]);
  });
});

describe("planEmbedRevScope (ST-4682 OD-6)", () => {
  it("states the scoped-run semantics: a stateless top-up that rescans the scope from the start", async () => {
    const { planEmbedRevScope } = await import("../src/lib/rag/embed-rev-backfill");
    const plan = planEmbedRevScope({
      symbols: ["CVX", "DIS"],
      docTypes: ["sec-filings", "earningscalls-transcripts"],
      unfilteredDocTypes: ["experience-memory"],
      scopeRows: 18_463,
      scopeEmbeds: 12_000,
      maxRows: 25_000,
      maxEstimatedTokens: 12_000_000
    });
    // A scoped run neither reads nor writes the corpus watermark, so a later full-corpus run
    // resumes from its own cursor: the scope is NOT a watermark reset.
    expect(plan.advancesAnyCorpusWatermark).toBe(false);
    expect(plan.rescansFromStart).toBe(true);
    expect(plan.symbols).toEqual(["CVX", "DIS"]);
    expect(plan.scopeRows).toBe(18_463);
    expect(plan.scopeEmbeds).toBe(12_000);
    // One row of slack, so a filing committed while the run starts cannot leave the scope one
    // candidate short (Kody's finding on #5545).
    expect(plan.requiredMaxRows).toBe(18_464);
    expect(plan.requiredMaxTokens).toBe((18_463 + 1) * 600);
    expect(plan.capsCoverScope).toBe(true);
    expect(plan.notes.join(" ")).toContain("stateless top-up");
    expect(plan.notes.join(" ")).toContain("rescans the scope from the start");
  });

  it("refuses a cap set that cannot cover the scope in one invocation", async () => {
    const { planEmbedRevScope } = await import("../src/lib/rag/embed-rev-backfill");
    // A smaller row cap than the scope would re-visit rows an earlier invocation already
    // embedded and embed nothing.
    const tooFewRows = planEmbedRevScope({
      symbols: ["CVX"],
      docTypes: ["sec-filings"],
      scopeRows: 18_463,
      maxRows: 5_000,
      maxEstimatedTokens: 12_000_000
    });
    expect(tooFewRows.capsCoverScope).toBe(false);
    // A token cap that cannot pay for the scope's rows fails the same way.
    const tooFewTokens = planEmbedRevScope({
      symbols: ["CVX"],
      docTypes: ["sec-filings"],
      scopeRows: 18_463,
      maxRows: 25_000,
      maxEstimatedTokens: 2_000_000
    });
    expect(tooFewTokens.capsCoverScope).toBe(false);
    // An empty scope has nothing to cover.
    const empty = planEmbedRevScope({
      symbols: [],
      docTypes: ["sec-filings"],
      scopeRows: 0,
      maxRows: 5_000,
      maxEstimatedTokens: 2_000_000
    });
    expect(empty.capsCoverScope).toBe(true);
    expect(empty.requiredMaxRows).toBe(1);
  });

  it("does not call an empty scope a finished campaign", async () => {
    const { planEmbedRevScope, embedRevScopeCompleted } = await import("../src/lib/rag/embed-rev-backfill");
    const empty = planEmbedRevScope({
      symbols: ["NOSUCHTICKER"],
      docTypes: ["sec-filings"],
      scopeRows: 0,
      scopeEmbeds: 0,
      maxRows: 1_000,
      maxEstimatedTokens: 1_000_000
    });
    // Nothing matched, so nothing was visited — and that is not a finished scope.
    expect(embedRevScopeCompleted(empty, 0, 0)).toBe(false);
    const covered = planEmbedRevScope({
      symbols: ["CVX"],
      docTypes: ["sec-filings"],
      scopeRows: 100,
      scopeEmbeds: 40,
      maxRows: 1_000,
      maxEstimatedTokens: 1_000_000
    });
    // The verdict is the VISITED candidates (embedded plus reused): a scope that was already in
    // the embedding space counts as covered even though nothing was embedded.
    expect(embedRevScopeCompleted(covered, 40, 60)).toBe(true);
    expect(embedRevScopeCompleted(covered, 40, 0)).toBe(false);
    // One candidate short is not covered.
    expect(embedRevScopeCompleted(covered, 39, 60)).toBe(false);
  });

  it("names the docTypes whose watermark a scoped run DOES advance", async () => {
    const { planEmbedRevScope } = await import("../src/lib/rag/embed-rev-backfill");
    // The symbol-honoring set advances no watermark at all.
    const honoring = planEmbedRevScope({
      symbols: ["CVX"],
      docTypes: ["sec-filings", "earningscalls-transcripts"],
      unfilteredDocTypes: ["experience-memory"],
      scopeRows: 100,
      maxRows: 1_000,
      maxEstimatedTokens: 1_000_000
    });
    expect(honoring.advancesAnyCorpusWatermark).toBe(false);
    expect(honoring.watermarkDocTypes).toEqual([]);

    // A docType that IGNORES the symbol filter keeps its own cursor even under a scope, and the
    // note says so instead of claiming otherwise (Kody's finding on #5545).
    const unfiltered = planEmbedRevScope({
      symbols: ["CVX"],
      docTypes: ["sec-filings", "experience-memory"],
      unfilteredDocTypes: ["experience-memory"],
      scopeRows: 100,
      maxRows: 1_000,
      maxEstimatedTokens: 1_000_000
    });
    expect(unfiltered.advancesAnyCorpusWatermark).toBe(true);
    expect(unfiltered.watermarkDocTypes).toEqual(["experience-memory"]);
    expect(unfiltered.notes.join(" ")).toContain("experience-memory");
    expect(unfiltered.notes.join(" ")).not.toContain("it neither reads nor writes the corpus watermark");
  });
});

describe("formatEmbedRevScopeReceipt (ST-4682 OD-6)", () => {
  async function scopePlan() {
    const { planEmbedRevScope } = await import("../src/lib/rag/embed-rev-backfill");
    return planEmbedRevScope({
      symbols: ["CVX", "DIS"],
      docTypes: ["sec-filings", "earningscalls-transcripts"],
      unfilteredDocTypes: ["experience-memory"],
      scopeRows: 18_463,
      scopeEmbeds: 12_000,
      maxRows: 25_000,
      maxEstimatedTokens: 12_000_000
    });
  }

  it("names the scope it covered, so the receipt can be read back on its own", async () => {
    const { formatEmbedRevScopeReceipt } = await import("../src/lib/rag/embed-rev-backfill");
    const receipt = formatEmbedRevScopeReceipt({
      plan: await scopePlan(),
      visited: 18_463,
      embedded: 12_000,
      reused: 6_463,
      elapsedMs: 600_000,
      complete: true,
      reason: "exhausted"
    });
    expect(receipt).toContain("scope COMPLETE");
    expect(receipt).toContain("symbols=CVX,DIS");
    expect(receipt).toContain("docTypes=sec-filings,earningscalls-transcripts");
    expect(receipt).toContain("visited=18463");
    expect(receipt).toContain("embedded=12000");
    expect(receipt).toContain("reused=6463");
    expect(receipt).toContain("scope-rows=18463");
    expect(receipt).toContain("scope-needed-an-embed=12000");
    expect(receipt).toContain("reason=exhausted");
  });

  it("reports the rate the run worked at, over the embedding run itself", async () => {
    const { formatEmbedRevScopeReceipt } = await import("../src/lib/rag/embed-rev-backfill");
    const receipt = formatEmbedRevScopeReceipt({
      plan: await scopePlan(),
      visited: 18_463,
      embedded: 12_000,
      reused: 6_463,
      elapsedMs: 600_000,
      invocationMs: 900_000,
      complete: true
    });
    // 12000 texts in 10 minutes.
    expect(receipt).toContain("elapsedMs=600000");
    expect(receipt).toContain("textsPerMinute=1200");
    // The scope measurement in front of the run is reported separately, so the operator can see
    // what the whole invocation cost without it distorting the rate.
    expect(receipt).toContain("invocationMs=900000");
  });

  it("reports no rate rather than an infinite one when the run took no measurable time", async () => {
    const { formatEmbedRevScopeReceipt } = await import("../src/lib/rag/embed-rev-backfill");
    const receipt = formatEmbedRevScopeReceipt({
      plan: await scopePlan(),
      visited: 0,
      embedded: 0,
      reused: 0,
      elapsedMs: 0,
      complete: false
    });
    expect(receipt).toContain("scope INCOMPLETE");
    expect(receipt).toContain("textsPerMinute=0");
    expect(receipt).not.toContain("Infinity");
    expect(receipt).not.toContain("NaN");
  });

  it("does not call a run clean when its terminal record did not land", async () => {
    const { formatEmbedRevScopeReceipt } = await import("../src/lib/rag/embed-rev-backfill");
    const receipt = formatEmbedRevScopeReceipt({
      plan: await scopePlan(),
      visited: 18_463,
      embedded: 18_463,
      reused: 0,
      elapsedMs: 60_000,
      complete: true,
      terminalRecordPersisted: false
    });
    // The scope WAS covered, but the run's terminal record (the watermark and the run audit) did
    // not land, so the receipt must not claim a clean run — the exit code says 1, and the two
    // must not disagree (Sentry's finding on #5549).
    expect(receipt).toContain("scope INCOMPLETE");
    expect(receipt).toContain("terminalRecord=missing");
    expect(receipt).toContain("embedded=18463");
  });
});

describe("runEmbedRevBackfill driver", () => {
  it("dry-run reports the plan and touches neither the runner nor the watermark", async () => {
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 3 });
    const { runEmbedRevBackfill, EMBED_REV_BACKFILL_WATERMARK_KEY } = await import("../src/lib/rag/embed-rev-backfill");
    const { getDb } = await import("../src/lib/db");
    let runnerCalls = 0;

    const outcome = await runEmbedRevBackfill({
      execute: false,
      runner: async () => { runnerCalls += 1; return null; }
    });
    expect(runnerCalls).toBe(0);
    expect(outcome.dryRun).toBe(true);
    expect(outcome.reason).toBe("dry-run");
    expect(outcome.finalPlan.coverableStaleRows).toBe(3);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key = ?").get(EMBED_REV_BACKFILL_WATERMARK_KEY)).toEqual({ n: 0 });
  });

  it("execute drives bounded slices through the embed path and stops 'exhausted' when the ledger is fresh", async () => {
    const target = await freshTargetRevision();
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 2 });
    await seedCommit({ source: "sec-edgar", embedRevision: "v2-baai-bge-m3", expectedVectors: 3 });
    const { runEmbedRevBackfill, readEmbedRevWatermark } = await import("../src/lib/rag/embed-rev-backfill");
    const { getDb } = await import("../src/lib/db");

    const slices = await runEmbedRevBackfill({
      execute: true,
      budget: { maxRows: 100, maxEstimatedTokens: 1_000_000, maxEmbedErrors: 5, batchDocs: 10 },
      runner: async () => {
        // Mock embed path: re-stamps every committed stale row it was handed.
        getDb().prepare("UPDATE vector_ingest_commits SET embed_revision = ? WHERE state = 'committed' AND CAST(substr(embed_revision, 2) AS INTEGER) < 4").run(target);
        return { embedded: 5, reused: 0, failed: 0, completed: true, stoppedForBudget: false };
      }
    });
    expect(slices.reason).toBe("exhausted");
    expect(slices.slices).toBe(1);
    expect(slices.embedded).toBe(5);
    expect(slices.rowsConsumed).toBe(5);
    expect(slices.finalPlan.coverableStaleRows).toBe(0);
    const watermark = readEmbedRevWatermark(target);
    expect(watermark?.slices).toBe(1);
    expect(watermark?.rowsConsumed).toBe(5);
    expect(watermark?.estimatedTokensConsumed).toBe(5 * slices.finalPlan.tokensPerRow);
    expect(watermark?.lastReason).toBe("exhausted");
  });

  it("stops on the row budget, then a second run RESUMES from the persisted watermark (cumulative totals)", async () => {
    const target = await freshTargetRevision();
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    const { runEmbedRevBackfill, readEmbedRevWatermark } = await import("../src/lib/rag/embed-rev-backfill");
    const { getDb } = await import("../src/lib/db");

    // Each slice promotes exactly one commit (one stale row).
    const runner = async () => {
      const row = getDb().prepare(
        "SELECT id FROM vector_ingest_commits WHERE state = 'committed' AND CAST(substr(embed_revision, 2) AS INTEGER) < 4 ORDER BY rowid LIMIT 1"
      ).get() as { id: string } | undefined;
      if (!row) return { embedded: 0, reused: 0, failed: 0, completed: false, stoppedForBudget: false };
      getDb().prepare("UPDATE vector_ingest_commits SET embed_revision = ? WHERE id = ?").run(target, row.id);
      return { embedded: 1, reused: 0, failed: 0, completed: false, stoppedForBudget: false };
    };

    const run1 = await runEmbedRevBackfill({
      execute: true,
      runner,
      budget: { maxRows: 2, maxEstimatedTokens: 1_000_000, maxEmbedErrors: 5, batchDocs: 1 }
    });
    expect(run1.reason).toBe("budget-rows");
    expect(run1.slices).toBe(2);
    expect(run1.rowsConsumed).toBe(2);
    expect(run1.finalPlan.coverableStaleRows).toBe(1);

    const run2 = await runEmbedRevBackfill({
      execute: true,
      runner,
      budget: { maxRows: 2, maxEstimatedTokens: 1_000_000, maxEmbedErrors: 5, batchDocs: 1 }
    });
    expect(run2.reason).toBe("exhausted");
    expect(run2.rowsConsumed).toBe(1); // per-run accounting
    const watermark = readEmbedRevWatermark(target);
    expect(watermark?.rowsConsumed).toBe(3); // cumulative across the resume chain
    expect(watermark?.slices).toBe(3);
    expect(watermark?.embeddedTotal).toBe(3);
  });

  it("hands the runner the invocation's remaining budget, and a slice that hits its OWN cap does not end the run", async () => {
    // ST-4697: the corpus re-embed stops on its own document cap and reports it. That cap is
    // not the shared daily fuse, so it must not end the run — the invocation's own row and
    // token budgets decide when the operator's slice is done.
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    const { runEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");

    const remaining: number[] = [];
    const runner = async (_maxDocs: number, remainingDocs: number) => {
      remaining.push(remainingDocs);
      return {
        embedded: 1,
        reused: 0,
        failed: 0,
        completed: false,
        stoppedForBudget: false,
        stoppedForCap: true
      };
    };

    const run = await runEmbedRevBackfill({
      execute: true,
      runner,
      budget: { maxRows: 2, maxEstimatedTokens: 1_000_000, maxEmbedErrors: 5, batchDocs: 10 }
    });
    expect(run.reason).toBe("budget-rows");
    expect(run.slices).toBe(2);
    expect(run.embedded).toBe(2);
    // The work is counted even though the ledger movement is zero (the runner does not touch
    // the commits the plan counts), so the invocation's own budget can stop the run.
    expect(run.rowsConsumed).toBe(2);
    // The runner was handed the invocation's REMAINING budget, which shrinks as work lands.
    expect(remaining[0]).toBe(2);
    expect(remaining[1]).toBe(1);
  });

  it("stops on the shared daily fuse even when the runner also reports its own cap", async () => {
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    const { runEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");

    const run = await runEmbedRevBackfill({
      execute: true,
      runner: async () => ({
        embedded: 0,
        reused: 0,
        failed: 0,
        completed: false,
        stoppedForBudget: true,
        stoppedForCap: true
      }),
      budget: { maxRows: 10, maxEstimatedTokens: 1_000_000, maxEmbedErrors: 5, batchDocs: 10 }
    });
    expect(run.reason).toBe("embed-path-budget-fuse");
    expect(run.slices).toBe(1);
  });

  it("deducts a failed attempt's reported work from the budget the retry is handed", async () => {
    // ST-4697: the documents a failed attempt already embedded are durable. The retry must not
    // be handed a budget that still counts them, or the invocation's row and token limits
    // could be spent twice on the same documents.
    const target = await freshTargetRevision();
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    const { runEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");
    const { getDb } = await import("../src/lib/db");

    const remaining: number[] = [];
    let attempts = 0;
    const run = await runEmbedRevBackfill({
      execute: true,
      runner: async (_maxDocs: number, remainingDocs: number) => {
        remaining.push(remainingDocs);
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("database is locked"), {
            code: "SQLITE_BUSY",
            partialSlice: { embedded: 1, reused: 0, failed: 0 }
          });
        }
        getDb()
          .prepare("UPDATE vector_ingest_commits SET embed_revision = ? WHERE state = 'committed' AND CAST(substr(embed_revision, 2) AS INTEGER) < 4")
          .run(target);
        return { embedded: 1, reused: 0, failed: 0, completed: true, stoppedForBudget: false };
      },
      budget: {
        maxRows: 5,
        maxEstimatedTokens: 100_000,
        maxEmbedErrors: 5,
        batchDocs: 10,
        sliceBusyRetries: 2,
        sliceBusyRetryDelayMs: 1
      }
    });
    // The retry was handed the invocation's budget minus the document the failed attempt
    // reported.
    expect(remaining[0]).toBe(5);
    expect(remaining[1]).toBe(4);
    // And that document is counted once, not twice.
    expect(run.embedded).toBe(2);
    expect(run.rowsConsumed).toBe(2);
    expect(run.reason).toBe("exhausted");
  });

  it("discards a watermark stamped for a different target revision", async () => {
    const target = await freshTargetRevision();
    const { getDb, setInternalSetting } = await import("../src/lib/db");
    setInternalSetting("embedRevBackfill:progress", {
      targetEmbedRevision: "v999-legacy-space",
      slices: 7,
      rowsConsumed: 700,
      estimatedTokensConsumed: 420_000,
      embeddedTotal: 700,
      reusedTotal: 0,
      failedTotal: 0,
      lastReason: "exhausted",
      updatedAt: new Date().toISOString()
    });
    const { runEmbedRevBackfill, readEmbedRevWatermark } = await import("../src/lib/rag/embed-rev-backfill");
    expect(readEmbedRevWatermark(target)).toBeUndefined();

    // A fresh run replaces the foreign-revision chain rather than resuming it.
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    const run = await runEmbedRevBackfill({
      execute: true,
      runner: async () => {
        getDb().prepare("UPDATE vector_ingest_commits SET embed_revision = ? WHERE state = 'committed'").run(target);
        return { embedded: 1, reused: 0, failed: 0, completed: true, stoppedForBudget: false };
      },
      budget: { maxRows: 10, maxEstimatedTokens: 100_000, maxEmbedErrors: 5, batchDocs: 10 }
    });
    expect(run.reason).toBe("exhausted");
    const watermark = readEmbedRevWatermark(target);
    expect(watermark?.slices).toBe(1);
    expect(watermark?.rowsConsumed).toBe(1);
    expect(readEmbedRevWatermark("v999-legacy-space")).toBeUndefined();
  });

  it("hard-stops at the embed-error cap and stops on lease-busy / no-progress", async () => {
    const target = await freshTargetRevision();
    for (let i = 0; i < 6; i += 1) {
      await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    }
    const { runEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");
    const { getDb } = await import("../src/lib/db");

    // Each slice embeds one row AND reports one failure → cumulative failures hit the cap of 2.
    const flaky = async () => {
      const row = getDb().prepare(
        "SELECT id FROM vector_ingest_commits WHERE state = 'committed' AND CAST(substr(embed_revision, 2) AS INTEGER) < 4 ORDER BY rowid LIMIT 1"
      ).get() as { id: string } | undefined;
      if (row) getDb().prepare("UPDATE vector_ingest_commits SET embed_revision = ? WHERE id = ?").run(target, row.id);
      return { embedded: row ? 1 : 0, reused: 0, failed: 1, completed: false, stoppedForBudget: false };
    };
    const errored = await runEmbedRevBackfill({
      execute: true,
      runner: flaky,
      budget: { maxRows: 100, maxEstimatedTokens: 1_000_000, maxEmbedErrors: 2, batchDocs: 1 }
    });
    expect(errored.reason).toBe("embed-error-limit");
    expect(errored.failed).toBe(2);

    const busy = await runEmbedRevBackfill({ execute: true, runner: async () => null });
    expect(busy.reason).toBe("lease-busy");
    expect(busy.slices).toBe(1);

    // A runner that reports nothing and changes no rows → loud no-progress stop, no spinning.
    const stuck = await runEmbedRevBackfill({
      execute: true,
      runner: async () => ({ embedded: 0, reused: 0, failed: 0, completed: false, stoppedForBudget: false }),
      budget: { maxRows: 100, maxEstimatedTokens: 1_000_000, maxEmbedErrors: 5, batchDocs: 10 }
    });
    expect(stuck.reason).toBe("no-progress");
    expect(stuck.slices).toBe(1);
  });

  it("execute with a fully-fresh ledger stops immediately without calling the runner", async () => {
    const target = await freshTargetRevision();
    await seedCommit({ source: "sec-edgar", embedRevision: target, expectedVectors: 4 });
    const { runEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");
    let called = 0;
    const outcome = await runEmbedRevBackfill({
      execute: true,
      runner: async () => { called += 1; return null; }
    });
    expect(called).toBe(0);
    expect(outcome.reason).toBe("exhausted");
    expect(outcome.slices).toBe(0);
  });

  it("retries a slice that lost the live database's write-lock race and counts its partial work (ST-4691)", async () => {
    const target = await freshTargetRevision();
    for (let i = 0; i < 3; i += 1) {
      await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    }
    const { runEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");
    const { getDb } = await import("../src/lib/db");
    let attempts = 0;
    const outcome = await runEmbedRevBackfill({
      execute: true,
      runner: async () => {
        attempts += 1;
        if (attempts === 1) {
          // The real slice embedded 15 filings on 2026-11-29 before audit() threw.
          getDb().prepare("UPDATE vector_ingest_commits SET embed_revision = ? WHERE id = (SELECT id FROM vector_ingest_commits ORDER BY rowid LIMIT 1)").run(target);
          throw Object.assign(new Error("database is locked"), {
            code: "SQLITE_BUSY",
            partialSlice: { embedded: 1, reused: 0, failed: 0 }
          });
        }
        getDb().prepare("UPDATE vector_ingest_commits SET embed_revision = ? WHERE CAST(substr(embed_revision, 2) AS INTEGER) < 4").run(target);
        return { embedded: 2, reused: 0, failed: 0, completed: true, stoppedForBudget: false };
      },
      budget: { maxRows: 10, maxEstimatedTokens: 100_000, maxEmbedErrors: 5, batchDocs: 10, sliceBusyRetries: 2, sliceBusyRetryDelayMs: 1 }
    });
    expect(attempts).toBe(2);
    expect(outcome.reason).toBe("exhausted");
    expect(outcome.slices).toBe(1);
    expect(outcome.rowsConsumed).toBe(3);
    expect(outcome.embedded).toBe(3);
    expect(outcome.finalPlan.coverableStaleRows).toBe(0);
  });

  it("keeps the stop reason when a terminal write cannot land (ST-4691)", async () => {
    const { persistWithBusyRetry } = await import("../src/lib/rag/embed-rev-backfill");
    const busy = () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); };
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (message: string) => { errors.push(String(message)); };
    try {
      let attempts = 0;
      const recovered = await persistWithBusyRetry(
        () => { attempts += 1; if (attempts < 3) busy(); },
        { retries: 5, delayMs: 1, label: "the watermark" }
      );
      expect(recovered).toBe(true);
      expect(attempts).toBe(3);

      let refused = 0;
      const failed = await persistWithBusyRetry(
        () => { refused += 1; busy(); },
        { retries: 2, delayMs: 1, label: "the watermark" }
      );
      expect(failed).toBe(false);
      expect(refused).toBe(3);
      expect(errors.join(" ")).toContain("the watermark");

      // A write that fails for any other reason is a fault, not contention: it is raised.
      let other = 0;
      await expect(
        persistWithBusyRetry(
          () => { other += 1; throw new TypeError("boom"); },
          { retries: 5, delayMs: 1, label: "the audit" }
        )
      ).rejects.toThrow("boom");
      expect(other).toBe(1);
    } finally {
      console.error = originalError;
    }
  });

  it("reports an unpersisted terminal record when the live database keeps the write lock (ST-4691)", async () => {
    const { runEmbedRevBackfill } = await import("../src/lib/rag/embed-rev-backfill");
    const { getDb } = await import("../src/lib/db");
    const commitId = await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });

    // A second connection that holds the write lock: every write from this process loses the
    // race, exactly as it does against the serving container during a busy minute.
    const Database = (await import("better-sqlite3")).default;
    const dbPath = String(process.env.DATABASE_URL ?? "").replace(/^file:/, "");
    const blocker = new Database(dbPath);
    blocker.pragma("busy_timeout = 100");
    blocker.exec("BEGIN IMMEDIATE");
    try {
      const outcome = await runEmbedRevBackfill({
        execute: true,
        runner: async () => {
          // A write that cannot get the lock: the driver sees SQLITE_BUSY, retries, and stops.
          getDb().prepare("UPDATE vector_ingest_commits SET updated_at = updated_at WHERE id = ?")
            .run(commitId);
          return { embedded: 0, reused: 0, failed: 0, completed: false, stoppedForBudget: false };
        },
        budget: { sliceBusyRetries: 1, sliceBusyRetryDelayMs: 1 }
      });
      expect(outcome.reason).toBe("sqlite-busy");
      expect(outcome.terminalRecordPersisted).toBe(false);
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }
  });

  it("stops cleanly on sqlite-busy when the lock never frees, and raises anything else", async () => {
    const target = await freshTargetRevision();
    await seedCommit({ source: "sec-edgar", embedRevision: "v1-baai-bge-m3", expectedVectors: 1 });
    const { runEmbedRevBackfill, readEmbedRevWatermark } = await import("../src/lib/rag/embed-rev-backfill");
    let attempts = 0;
    const outcome = await runEmbedRevBackfill({
      execute: true,
      runner: async () => {
        attempts += 1;
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      },
      budget: { sliceBusyRetries: 2, sliceBusyRetryDelayMs: 1 }
    });
    expect(outcome.reason).toBe("sqlite-busy");
    expect(outcome.slices).toBe(1);
    expect(attempts).toBe(3);
    expect(readEmbedRevWatermark(target)?.lastReason).toBe("sqlite-busy");

    // The work a failed attempt reported is charged to the invocation's budget even when the
    // ledger did not move, so the persisted watermark cannot let a later run spend it again.
    const charged = await runEmbedRevBackfill({
      execute: true,
      runner: async () => {
        throw Object.assign(new Error("database is locked"), {
          code: "SQLITE_BUSY",
          partialSlice: { embedded: 1, reused: 0, failed: 0 }
        });
      },
      budget: { sliceBusyRetries: 0, sliceBusyRetryDelayMs: 1 }
    });
    expect(charged.reason).toBe("sqlite-busy");
    expect(charged.embedded).toBe(1);
    expect(charged.rowsConsumed).toBe(1);

    await expect(
      runEmbedRevBackfill({ execute: true, runner: async () => { throw new TypeError("boom"); } })
    ).rejects.toThrow("boom");
  });
});
