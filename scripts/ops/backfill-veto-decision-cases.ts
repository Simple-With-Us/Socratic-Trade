#!/usr/bin/env tsx
/**
 * Backfill decision cases for historical Red vetoes (ST-4692, lead decision D11).
 *
 * Why: decision memory (the analog cards both deciding models read) is built only from
 * `socratic_decisions`.  A Red veto has written a decision case since 2026-11-24
 * (src/lib/red-veto-decision.ts, OD-9 D5c); every veto before that left a `trade_proposals` row
 * (status `rejected_by_red_team`) and a counterfactual row, but no decision case, so no analog
 * card can ever show it.  The owner asked for vetoed recommendations, and how they played out, to
 * reach the models.
 *
 * What `--apply` writes: one decision case per historical vetoed OPENING (buy / short) that has
 * none, through the live veto path's own writer (`recordRedVetoDecisionRow`: same `red-veto:` id
 * scheme, same status `rejected`, same fields).  Vetoes of one idea (same run, symbol, side and
 * thesis tag; a strategy-run retry regenerates the proposal identically) share ONE case, exactly as
 * the live writer's dedupe would have left them: the case points at the newest veto's proposal and
 * is dated at the first veto.  Nothing else is written here: no vector, no outcome, no lesson.
 *
 * What happens after `--apply`, on the app's own schedule (nothing here starts it):
 *  - The outcome engine's maturation pass picks the new cases up (oldest first, a batch per pass)
 *    and grades each from its EXISTING counterfactual row (reference price and veto time), the
 *    same way it grades every live veto.  That pass fetches daily bars for each symbol.
 *  - Each graded case is indexed once through the normal decision-memory indexer (one embedding
 *    each, under the usual embed budget).
 *  - Each graded case with a measured horizon is then owed a post-mortem lesson: one LLM call each,
 *    under the daily LLM budget and the per-pass lesson cap.  The dry run prints the count.
 *  - Because the cases are dated at their veto, they sit at the FRONT of that oldest-first queue;
 *    `--limit` writes them in slices.
 *
 * Which vetoes are left out, and why (each is counted in the summary):
 *  - an exit (sell / cover): the live path records openings only;
 *  - a proposal that already has a decision case, or whose idea already has a `red-veto:` case;
 *  - a proposal whose JSON cannot be read or lacks the thesis tag or rationale the writer needs;
 *  - a run whose `strategy_runs` row is gone: the account the case belongs to cannot be resolved;
 *  - no counterfactual row with a positive reference price: the engine could never grade it, and
 *    an ungradable case would sit at the front of its queue for good.
 *
 * DATES.  A historical case must carry its veto time, not the backfill time: the Decisions ledger,
 * the dashboard and strategy tuning list cases newest first, and the memory vector is dated by it.
 * This script passes `decidedAt` to the live writer, which dates a NEW row with it (ST-4692 F5:
 * recordRedVetoDecisionRow's `decidedAt`, bound by upsertSocraticDecisionCase's `createdAt` to the
 * INSERT only, so an existing case never moves).  It then checks, inside the same transaction,
 * that the written row carries that instant; a writer that ever stops honouring it (or a decided-at
 * that does not parse) rolls the case back, writes nothing and stops the run with REFUSED.
 *
 * DRY RUN is the default: it reads the database and prints what `--apply` would write.  No vector,
 * no network, no row written.  Opening the database through the app's db module applies any
 * pending schema migrations (the same ones the app applies at boot), so run it against a database
 * the deployed app has already opened, or against a copy.
 *
 * `src/lib/db.ts` imports `server-only`, which resolves to an empty module only under the
 * react-server condition (same requirement as scripts/ops/reindex-decision-memory.ts):
 *
 *   NODE_OPTIONS="--conditions react-server" npx tsx scripts/ops/backfill-veto-decision-cases.ts --db <app.db>
 *   NODE_OPTIONS="--conditions react-server" npx tsx scripts/ops/backfill-veto-decision-cases.ts --db <app.db> --apply
 *
 * Options:
 *   --db <path>     database file (required; there is no default path)
 *   --dry-run       print counts only (the default)
 *   --apply         write the decision cases
 *   --user <id>     only this user's vetoes (default: every user)
 *   --limit <n>     at most n decision cases written in one run (default 50); re-run for the rest
 */
import fs from "node:fs";
import path from "node:path";
// Pure, no imports of its own: safe to load before the database module is.
import { isRecord } from "../../src/lib/is-record";
import type { TradeProposal } from "../../src/lib/types";

type RecordRedVetoDecisionRow = typeof import("../../src/lib/red-veto-decision").recordRedVetoDecisionRow;
/** The live writer's input plus the historical decided-at it needs (see DATES above). */
type VetoWriterInput = Parameters<RecordRedVetoDecisionRow>[0] & { decidedAt: string };

export interface VetoBackfillOptions {
  /** Only this user's vetoes.  Undefined means every user. */
  userId?: string;
  /** False (the default at the CLI) is a dry run: nothing is written. */
  apply: boolean;
  /** At most this many decision cases written in one run. */
  limit: number;
  log?: (line: string) => void;
}

export interface VetoBackfillSample {
  userId: string;
  runId: string;
  symbol: string;
  side: string;
  thesisTag: string;
  decidedAt: string;
  vetoes: number;
  counterfactual: string;
}

export interface VetoBackfillResult {
  mode: "dry-run" | "apply";
  /** `trade_proposals` rows with status `rejected_by_red_team` in scope. */
  vetoedProposals: number;
  /** Proposal JSON missing or unparseable. */
  unreadable: number;
  /** Vetoed exits (sell / cover): the live path records openings only. */
  exits: number;
  /** Vetoed openings (buy / short). */
  openings: number;
  /** Openings a decision case already points at. */
  withCase: number;
  /** Openings with no decision case: the gap this script closes. */
  withoutCase: number;
  /** ...of which an existing `red-veto:` case of the same idea already covers. */
  coveredBySameIdea: number;
  /** ...of which the proposal lacks the thesis tag or rationale the writer needs. */
  missingFields: number;
  /** ...of which the strategy run row is gone, so the case's account cannot be resolved. */
  runMissing: number;
  /** ...of which no counterfactual row carries a positive reference price. */
  withoutCounterfactual: number;
  /** Decision cases `--apply` writes (one per idea). */
  cases: number;
  /** Vetoed proposals those cases cover. */
  vetoesCovered: number;
  /** The counterfactual row behind each case (matured: its 5-day return is already known). */
  counterfactualMatured: number;
  counterfactualPending: number;
  counterfactualUnresolvable: number;
  /** Where each case's `authority` comes from: another decision of the same run, or the app default. */
  authorityFromRun: number;
  authorityDefault: number;
  /** Cases past `limit`, left for a later run. */
  remaining: number;
  /** Up to ten of the cases `--apply` writes, oldest first. */
  samples: VetoBackfillSample[];
  /** Apply only: cases written. */
  written: number;
  /** Apply only: a case appeared for the idea between planning and writing (a live run). */
  skippedExisting: number;
  /** Apply only: the writer or the database refused the case (for example an account write fence). */
  failed: number;
  /** Apply only: the written row did not carry the historical decided-at; that case was rolled back. */
  stoppedEarly?: "writer-cannot-date";
}

interface VetoMember {
  proposalId: string;
  createdAt: string;
  accountNumber: string;
  proposal: TradeProposal;
  reason: string;
}

interface VetoCasePlan {
  userId: string;
  runId: string;
  symbol: string;
  side: "buy" | "short";
  thesisTag: string;
  connectedAccountId?: string;
  authority: "propose" | "decide";
  /** Ascending by veto time: the first dates the case, the last is the proposal it points at. */
  members: VetoMember[];
  counterfactualStatus: string;
}

const RED_TEAM_VETO_PREFIX = "red_team_veto:";
const MAX_SAMPLES = 10;

class WriterCannotDateError extends Error {}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The Red rationale the live path recorded (`red_team_veto: <reason>` on the policy decision). */
function vetoReason(decision: unknown, proposal: TradeProposal): string {
  // The stored policy decision is JSON: a runtime guard, never a cast.
  const reasons = isRecord(decision) ? decision.reasons : undefined;
  const recorded = Array.isArray(reasons)
    ? reasons.find((reason): reason is string => typeof reason === "string" && reason.startsWith(RED_TEAM_VETO_PREFIX))
    : undefined;
  return (
    text(recorded?.slice(RED_TEAM_VETO_PREFIX.length)) ??
    text(proposal.redTeamVerdict?.reason) ??
    "Red Team veto (no reason recorded)."
  );
}

/**
 * Plan (dry run) or perform (apply) the backfill.  Exported so the planning and the writer wiring
 * are unit-tested; the CLI below only parses arguments and prints the result.
 */
export async function backfillVetoDecisionCases(options: VetoBackfillOptions): Promise<VetoBackfillResult> {
  const log = options.log ?? (() => undefined);
  const { getDb, getProposal, getSocraticDecisionCase, getSkippedCounterfactualByRunSymbol } = await import("../../src/lib/db");
  const { normalizeSymbol } = await import("../../src/lib/money");
  const { DEFAULT_POLICY } = await import("../../src/lib/defaults");
  const db = getDb();

  const result: VetoBackfillResult = {
    mode: options.apply ? "apply" : "dry-run",
    vetoedProposals: 0,
    unreadable: 0,
    exits: 0,
    openings: 0,
    withCase: 0,
    withoutCase: 0,
    coveredBySameIdea: 0,
    missingFields: 0,
    runMissing: 0,
    withoutCounterfactual: 0,
    cases: 0,
    vetoesCovered: 0,
    counterfactualMatured: 0,
    counterfactualPending: 0,
    counterfactualUnresolvable: 0,
    authorityFromRun: 0,
    authorityDefault: 0,
    remaining: 0,
    samples: [],
    written: 0,
    skippedExisting: 0,
    failed: 0
  };

  const hasCaseStatement = db.prepare(
    "SELECT 1 FROM socratic_decisions WHERE user_id = ? AND (proposal_id = ? OR (proposal_id IS NULL AND id = ?)) LIMIT 1"
  );
  const hasCase = (userId: string, proposalId: string) => Boolean(hasCaseStatement.get(userId, proposalId, proposalId));
  // The live writer's id is red-veto:<run>:<SYMBOL>:<hash of side|thesis tag>, and its row stores
  // run, symbol, side and thesis tag, so this finds the row the writer would upsert onto without
  // re-deriving its hash.  Such a row is never retargeted to a historical proposal.
  const sameIdeaStatement = db.prepare(
    `SELECT 1 FROM socratic_decisions
      WHERE user_id = ? AND run_id = ? AND symbol = ? AND side = ? AND COALESCE(thesis_tag, '') = ? AND id LIKE 'red-veto:%'
      LIMIT 1`
  );
  const sameIdeaExists = (plan: Pick<VetoCasePlan, "userId" | "runId" | "symbol" | "side" | "thesisTag">) =>
    Boolean(sameIdeaStatement.get(plan.userId, plan.runId, plan.symbol, plan.side, plan.thesisTag));
  const runStatement = db.prepare("SELECT connected_account_id FROM strategy_runs WHERE user_id = ? AND id = ?");
  // The run's own authority, read from any other decision of that run.  getPolicy is never used
  // here: it migrates and seeds on read, and it would give TODAY's setting, not the run's.
  const runAuthorityStatement = db.prepare(
    "SELECT authority FROM socratic_decisions WHERE user_id = ? AND run_id = ? AND authority IN ('propose', 'decide') ORDER BY created_at ASC LIMIT 1"
  );

  const clauses = ["status = 'rejected_by_red_team'"];
  const args: string[] = [];
  if (options.userId) {
    clauses.push("user_id = ?");
    args.push(options.userId);
  }
  const rows = db
    .prepare(
      `SELECT id, user_id, run_id, account_number, created_at FROM trade_proposals WHERE ${clauses.join(" AND ")} ORDER BY user_id ASC, created_at ASC, rowid ASC`
    )
    .all(...args) as Array<{ id: string; user_id: string; run_id: string; account_number: string; created_at: string }>;

  const groups = new Map<string, { key: Omit<VetoCasePlan, "members" | "connectedAccountId" | "authority" | "counterfactualStatus">; members: VetoMember[] }>();
  for (const row of rows) {
    result.vetoedProposals += 1;
    let record: ReturnType<typeof getProposal>;
    try {
      record = getProposal(row.id, row.user_id);
    } catch {
      record = undefined;
    }
    if (!record || !record.proposal || typeof record.proposal !== "object") {
      result.unreadable += 1;
      continue;
    }
    const side = record.proposal.side;
    if (side !== "buy" && side !== "short") {
      result.exits += 1;
      continue;
    }
    result.openings += 1;
    if (hasCase(row.user_id, row.id)) {
      result.withCase += 1;
      continue;
    }
    result.withoutCase += 1;
    // The writer needs a thesis tag and a rationale (NOT NULL columns).  The proposal row's own
    // thesis column is the documented fallback for proposals that predate the tag in the JSON.
    const thesisTag = text(record.proposal.tradeThesisTag) ?? text(record.tradeThesisTag);
    const rationale = text(record.proposal.rationale);
    const symbol = normalizeSymbol(text(record.proposal.symbol) ?? "");
    if (!thesisTag || !rationale || !symbol || !row.run_id) {
      result.missingFields += 1;
      continue;
    }
    const regime = text(record.proposal.entryMarketRegime) ?? text(record.entryMarketRegime);
    const proposal: TradeProposal = {
      ...record.proposal,
      tradeThesisTag: thesisTag,
      ...(regime ? { entryMarketRegime: regime } : {})
    };
    const groupKey = [row.user_id, row.run_id, symbol, side, thesisTag].join("\u0000");
    const group = groups.get(groupKey) ?? {
      key: { userId: row.user_id, runId: row.run_id, symbol, side, thesisTag },
      members: []
    };
    group.members.push({
      proposalId: row.id,
      createdAt: row.created_at,
      accountNumber: row.account_number,
      proposal,
      reason: vetoReason(record.decision, proposal)
    });
    groups.set(groupKey, group);
  }

  const plans: VetoCasePlan[] = [];
  for (const group of groups.values()) {
    const { key, members } = group;
    if (sameIdeaExists(key)) {
      result.coveredBySameIdea += members.length;
      continue;
    }
    const run = runStatement.get(key.userId, key.runId) as { connected_account_id: string | null } | undefined;
    if (!run) {
      result.runMissing += members.length;
      continue;
    }
    const counterfactual = getSkippedCounterfactualByRunSymbol(key.userId, key.runId, key.symbol, key.side);
    if (!counterfactual || !(typeof counterfactual.refPrice === "number" && counterfactual.refPrice > 0)) {
      result.withoutCounterfactual += members.length;
      continue;
    }
    const runAuthority = (runAuthorityStatement.get(key.userId, key.runId) as { authority: string } | undefined)?.authority;
    const authority: "propose" | "decide" =
      runAuthority === "propose" || runAuthority === "decide" ? runAuthority : DEFAULT_POLICY.strategyAuthority;
    if (runAuthority === "propose" || runAuthority === "decide") result.authorityFromRun += 1;
    else result.authorityDefault += 1;
    plans.push({
      ...key,
      ...(run.connected_account_id ? { connectedAccountId: run.connected_account_id } : {}),
      authority,
      members,
      counterfactualStatus: counterfactual.status
    });
  }
  plans.sort((a, b) => a.members[0]!.createdAt.localeCompare(b.members[0]!.createdAt));

  for (const plan of plans) {
    result.cases += 1;
    result.vetoesCovered += plan.members.length;
    if (plan.counterfactualStatus === "matured") result.counterfactualMatured += 1;
    else if (plan.counterfactualStatus === "unresolvable") result.counterfactualUnresolvable += 1;
    else result.counterfactualPending += 1;
    if (result.samples.length < MAX_SAMPLES) {
      result.samples.push({
        userId: plan.userId,
        runId: plan.runId,
        symbol: plan.symbol,
        side: plan.side,
        thesisTag: plan.thesisTag,
        decidedAt: plan.members[0]!.createdAt,
        vetoes: plan.members.length,
        counterfactual: plan.counterfactualStatus
      });
    }
  }
  const limit = Math.max(1, Math.floor(options.limit));
  const batch = plans.slice(0, limit);
  result.remaining = Math.max(0, plans.length - batch.length);
  if (!options.apply) return result;

  const { recordRedVetoDecisionRow } = await import("../../src/lib/red-veto-decision");
  const writeCase = db.transaction((plan: VetoCasePlan): "written" | "existing" => {
    // Planning ran outside this transaction; a live run may have recorded the idea since.
    if (sameIdeaExists(plan) || plan.members.some((member) => hasCase(plan.userId, member.proposalId))) return "existing";
    const first = plan.members[0]!;
    const newest = plan.members[plan.members.length - 1]!;
    const input: VetoWriterInput = {
      userId: plan.userId,
      ...(plan.connectedAccountId ? { connectedAccountId: plan.connectedAccountId } : {}),
      runId: plan.runId,
      proposalId: newest.proposalId,
      ...(newest.accountNumber ? { accountNumber: newest.accountNumber } : {}),
      authority: plan.authority,
      proposal: newest.proposal,
      reason: newest.reason,
      decidedAt: first.createdAt
    };
    const id = recordRedVetoDecisionRow(input);
    if (!id) throw new Error("the veto writer returned no decision id");
    const written = getSocraticDecisionCase(id, plan.userId);
    // Throwing rolls the whole case back: a historical veto dated today would sit at the top of
    // every newest-first list as if it had just happened.  Compared as instants, so a writer that
    // normalises the stamp (toISOString) is accepted.
    const writtenMs = written ? Date.parse(written.createdAt) : Number.NaN;
    if (!Number.isFinite(writtenMs) || writtenMs !== Date.parse(first.createdAt)) {
      throw new WriterCannotDateError(
        `the veto writer stamped ${written?.createdAt ?? "nothing"} instead of the veto time ${first.createdAt}`
      );
    }
    return "written";
  });

  for (const plan of batch) {
    try {
      const outcome = writeCase(plan);
      if (outcome === "written") result.written += 1;
      else result.skippedExisting += 1;
    } catch (err) {
      if (err instanceof WriterCannotDateError) {
        result.stoppedEarly = "writer-cannot-date";
        log(`[backfill-veto-decision-cases] REFUSED: ${err.message}; nothing was written for this case.`);
        break;
      }
      result.failed += 1;
      log(
        `[backfill-veto-decision-cases] ${plan.userId} ${plan.runId} ${plan.symbol}: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`
      );
    }
  }
  return result;
}

function printResult(result: VetoBackfillResult): void {
  const p = (line: string) => console.log(`[backfill-veto-decision-cases] ${line}`);
  p(`${result.mode}: ${result.vetoedProposals} vetoed proposals; ${result.unreadable} unreadable, ${result.exits} exits, ${result.openings} openings`);
  p(`openings: ${result.withCase} already have a decision case; ${result.withoutCase} have none`);
  p(
    `of those ${result.withoutCase}: ${result.coveredBySameIdea} covered by an existing case of the same idea, ` +
      `${result.missingFields} missing a thesis tag or rationale, ${result.runMissing} whose run row is gone, ` +
      `${result.withoutCounterfactual} with no counterfactual reference price`
  );
  p(
    `--apply writes ${result.cases} decision cases covering ${result.vetoesCovered} vetoes ` +
      `(counterfactual matured ${result.counterfactualMatured}, pending ${result.counterfactualPending}, unresolvable ${result.counterfactualUnresolvable}); ` +
      `authority from the same run ${result.authorityFromRun}, app default ${result.authorityDefault}`
  );
  for (const sample of result.samples) {
    p(
      `  e.g. ${sample.decidedAt} ${sample.symbol} ${sample.side} ${sample.thesisTag} run ${sample.runId} ` +
        `(${sample.vetoes} veto${sample.vetoes === 1 ? "" : "es"}, counterfactual ${sample.counterfactual})`
    );
  }
  p(
    "after --apply the outcome engine grades these on its scheduled passes from their counterfactual rows " +
      `(oldest first, ahead of newer cases), embeds each once, and owes each graded case one post-mortem lesson (up to ${result.cases} LLM calls, budget-gated)`
  );
  if (result.mode === "apply") {
    p(`apply: written ${result.written}, already present ${result.skippedExisting}, failed ${result.failed}${result.stoppedEarly ? `, stopped: ${result.stoppedEarly}` : ""}`);
  }
  if (result.remaining > 0) p(`${result.remaining} more cases remain past --limit; re-run to continue`);
  if (result.stoppedEarly === "writer-cannot-date") {
    p("REFUSED: the live veto writer did not stamp the historical decision time (recordRedVetoDecisionRow decidedAt / upsertSocraticDecisionCase createdAt). That case was rolled back.");
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let dbPath: string | undefined;
  let apply = false;
  let limit = 50;
  let userId: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db") dbPath = argv[++i];
    else if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = false;
    else if (arg === "--user") userId = argv[++i];
    else if (arg === "--limit") limit = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: npx tsx scripts/ops/backfill-veto-decision-cases.ts --db <app.db> [--apply] [--user <id>] [--limit <n>]");
      return;
    } else {
      console.error(`[backfill-veto-decision-cases] unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!dbPath) {
    console.error("[backfill-veto-decision-cases] REFUSED: an explicit --db <path> is required (no default database path).");
    process.exit(2);
  }
  const resolvedDb = path.resolve(dbPath);
  if (!fs.existsSync(resolvedDb)) {
    console.error(`[backfill-veto-decision-cases] REFUSED: database file not found: ${resolvedDb}`);
    process.exit(2);
  }
  if (!Number.isFinite(limit) || limit < 1) {
    console.error("[backfill-veto-decision-cases] REFUSED: --limit must be at least 1.");
    process.exit(2);
  }
  // Point the app's db module at the operator-named file BEFORE any src/lib import resolves getDb().
  process.env.DATABASE_URL = `file:${resolvedDb}`;
  console.log(
    `[backfill-veto-decision-cases] ${backfillModeBanner(apply)} db=${resolvedDb} user=${userId ?? "all"} limit=${limit}`
  );
  const result = await backfillVetoDecisionCases({
    ...(userId ? { userId } : {}),
    apply,
    limit,
    log: (line) => console.log(line)
  });
  printResult(result);
  if (apply && (result.stoppedEarly || result.failed > 0)) process.exitCode = 1;
}

/** The first line the CLI prints.  A dry run writes no row, but opening the database file through
 *  the app's db module applies pending migrations. */
export function backfillModeBanner(apply: boolean): string {
  return apply
    ? "APPLY (writes decision cases through the live veto writer; no vector, no LLM call from this script)"
    : "DRY RUN (no rows written, no network; opening the database applies pending migrations)";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("[backfill-veto-decision-cases] failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
