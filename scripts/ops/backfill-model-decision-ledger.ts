// ST-4692: fill (or rebuild) the permanent model decision ledger from the proposals a database
// still holds.  The app keeps the ledger current on its own (after every outcome maturation pass
// and before every stats read), so this script is an operator convenience for the first backfill
// or for a full re-projection after a ledger fix.  It goes through the app's own sync
// (src/lib/model-decision-ledger.ts): there is no second write path.
//
// DRY RUN by default: prints, per user, how many proposals would be scanned, inserted and updated
// and how their proposers are established: recorded / inferred (a model), manual (the owner staged
// it), app rules (the app's own rules wrote it) and unknown.  Only `unknown` is missing data.
// Nothing is written to the ledger without --apply.  The sync never deletes, and a ledger row
// whose source proposal is gone is never touched.
//
// `src/lib/db.ts` imports `server-only`, which resolves to an empty module only under the
// react-server condition (same requirement as scripts/backfill-embed-rev.ts).  Invoke as:
//
//   NODE_OPTIONS="--conditions react-server" npx tsx scripts/ops/backfill-model-decision-ledger.ts --db <path-to-app.db>
//       DRY RUN over every user that has proposals (full re-projection).
//   NODE_OPTIONS="--conditions react-server" npx tsx scripts/ops/backfill-model-decision-ledger.ts --db <path> --apply
//       Write the ledger rows.
//   ... --user <userId>      limit to one user
//   ... --incremental        only rows that can still change (what the app itself runs)
//
// After a change to how the ledger projects a proposal, run the full re-projection (the default,
// without --incremental) with --apply once: the app's own incremental pass only re-reads a row
// when one of its sources has something new, so it never corrects a row an earlier version wrote.
// The ST-4692 review fixes are such a change (an order the broker ended without a fill is not
// executed, an order still working records no outcome, a counterfactual graded before a fill is
// not the position's result, `human_override` means the owner's applied override only).  Dry run
// first: "would update" is the number of rows the fixes change.
//
// Opening the database through the app's db module applies any pending schema migration, dry run
// included, so point this at a database the deployed app already opened (or at a copy).  Reads no
// secrets and makes no network calls.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
let dbPath: string | undefined;
let userFilter: string | undefined;
let apply = false;
let incremental = false;
let help = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--db") dbPath = args[++i];
  else if (arg?.startsWith("--db=")) dbPath = arg.slice("--db=".length);
  else if (arg === "--user") userFilter = args[++i];
  else if (arg?.startsWith("--user=")) userFilter = arg.slice("--user=".length);
  else if (arg === "--apply") apply = true;
  else if (arg === "--dry-run") apply = false;
  else if (arg === "--incremental") incremental = true;
  else if (arg === "--help" || arg === "-h") help = true;
  else {
    console.error(`[backfill-model-decision-ledger] unknown argument: ${arg}`);
    process.exit(2);
  }
}
if (help) {
  console.log(
    "usage: npx tsx scripts/ops/backfill-model-decision-ledger.ts --db <app.db> [--user <id>] [--incremental] [--apply] (dry run unless --apply)"
  );
  process.exit(0);
}
if (!dbPath) {
  console.error("[backfill-model-decision-ledger] REFUSED: an explicit --db <path> is required (no default database path).");
  process.exit(2);
}
const resolvedDb = path.resolve(dbPath);
if (!fs.existsSync(resolvedDb)) {
  console.error(`[backfill-model-decision-ledger] REFUSED: database file not found: ${resolvedDb}`);
  process.exit(2);
}
// Point the app's db module at the operator-named file BEFORE any src/lib import resolves getDb().
process.env.DATABASE_URL = `file:${resolvedDb}`;

const { getDb } = await import("../../src/lib/db");
const { MODEL_DECISION_LEDGER_TABLE, describeModelDecisionAttributionSplit, previewModelDecisionLedgerSync, syncModelDecisionLedger } = await import(
  "../../src/lib/model-decision-ledger"
);

const db = getDb();
const users = userFilter?.trim()
  ? [userFilter.trim()]
  : (db.prepare("SELECT DISTINCT user_id FROM trade_proposals ORDER BY user_id").all() as Array<{ user_id: string }>).map((row) => row.user_id);

const countRows = (table: string, userId: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId) as { n: number }).n;

console.log(
  `[backfill-model-decision-ledger] ${apply ? "APPLY" : "DRY RUN"} (${incremental ? "incremental" : "full re-projection"}) over ${users.length} user(s)`
);
const totals = { scanned: 0, inserted: 0, updated: 0 };
for (const userId of users) {
  const proposals = countRows("trade_proposals", userId);
  const ledgerBefore = countRows(MODEL_DECISION_LEDGER_TABLE, userId);
  // The preview runs first in both modes: it is the only pass that reports the attribution split.
  const preview = previewModelDecisionLedgerSync(userId, { full: !incremental });
  const result = apply ? syncModelDecisionLedger(userId, { full: !incremental }) : preview;
  const ledgerAfter = countRows(MODEL_DECISION_LEDGER_TABLE, userId);
  totals.scanned += result.scanned;
  totals.inserted += result.inserted;
  totals.updated += result.updated;
  const split = preview.attribution;
  console.log(
    `  user ${userId}: proposals ${proposals}, ledger rows ${ledgerBefore} -> ${ledgerAfter}; ` +
      `scanned ${result.scanned}, ${apply ? "inserted" : "would insert"} ${result.inserted}, ${apply ? "updated" : "would update"} ${result.updated}; ` +
      `proposer ${describeModelDecisionAttributionSplit(split)}`
  );
}
console.log(
  `[backfill-model-decision-ledger] ${apply ? "done" : "dry run only, nothing written"}: scanned ${totals.scanned}, ` +
    `${apply ? "inserted" : "would insert"} ${totals.inserted}, ${apply ? "updated" : "would update"} ${totals.updated}` +
    (apply ? "" : "  (re-run with --apply to write)")
);
