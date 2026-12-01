# 2026-12-01 [ZC:   RR.3.S] ST-4696: the OD-7 census judges only what it can read, and --apply deletes

Parent: ST-4668 (AG roadmap takeover).  Linear: ST-4696.  Follows the ST-4691 receipt run (PR #5507).

## 1. Context & Objective

The owner-approved OD-7 receipt has three steps: a dry-run counts report, a live junk delete, and the weekly soft-archive.  Step 1 ran in production on 2026-11-30 with the ST-4691 fix in place (the census finished in 90 seconds where it had read 1.3 TB in 21 minutes without finishing).  The report came back with 12,663 delete candidates, 11,907 of them in the `junk` class.  Before running the live delete, that number was checked against the ledger, and three defects surfaced in the tool that had to be fixed first.

## 2. Changes Made

`src/lib/rag/operational-index-prune.ts`

- **An unresolved text is not junk.** `classifyOperationalVector` read a row with no text as an empty string, and `isJunkText("")` is true (shorter than 40 characters), so every occurrence whose chunk text could not be resolved locally landed on the delete list.  Measured on the production ledger: 8,044 of the 20,000 sampled rows (40%) have no resolvable text, and only 3,863 resolve to text that is genuinely short.  The classifier now returns the new reason `keep-unresolved-text` for those rows and never deletes them.  A missing local mirror is not evidence that the vector is junk.
- **The census covers the live generations.** The old query read `chunk_occurrences` with a bare `LIMIT`, so it took the OLDEST rows of the table: the legacy `v1:` generations, whose vectors the provider no longer serves (0 of 300 retrieved by id).  It also mixed in superseded generations.  The census now joins the ledger to the committed commit and to the document head, so every row is a vector the provider currently serves, and `countLivePruneCandidates()` reports the population the census did not sample.
- **The live delete only touches ids the provider still serves.** `applyOperationalIndexPrune` takes an `existingIds` callback and deletes only the ids it confirms; the rest are reported as `absentIds` and audited as `providerAbsentCount`, never counted as deletions.

`scripts/od7-vector-prune.ts`

- Section 1 was a dry run in BOTH modes, so the owner's "live junk delete" receipt deleted nothing of the operational junk it counted.  It now performs the delete under the same confirm token, with the provider check, and the report carries `livePopulation`, the class counts, the provider-absent count and the deleted count.

Tests: `test/operational-index-prune-inventory.test.ts` (12) covers the live-population scope, the unresolved-text keep, the provider-verified delete and the token refusal.  The former join and the per-call `hasLocalFilingCopy` stay in the file as the classification oracle.

Docs: this note, `STATUS.md`, and a Linear comment on ST-4696.

## 3. Decisions & Trade-offs

- **An unreadable row is kept, not deleted.** The prune exists to remove junk from the index, and a missing local mirror tells us nothing about the vector's content.  The cost is that genuinely junk rows whose text was never mirrored stay until their text is mirrored; the alternative is deleting real vectors for lack of data.
- **The census reads the live population.** The superseded generations are the reconcile's business (OD-7 step 2, the provider-side purge), not the operational prune's.  Mixing them in one census produced a report whose numbers described rows the provider does not serve.
- **An unresolved row takes no part in the content-hash deduplication, in either direction.** It must not be deleted as a duplicate (its content is unknown), and it must not vouch for a later row (it cannot stand in for a copy that was actually read).  Otherwise a readable row is deleted as a duplicate of an unreadable one, and the vector that survives is the one nobody can check.
- **The provider check is a read, not a guess.** `fetchExistingVectorRecordIds` confirms each candidate by id before the delete, so the receipt says what was actually deleted.  The ids are deleted in the `managed` namespace, which is where the live `occ:v3:` vectors live.

## 4. Verification State

```bash
npx tsc --noEmit     # clean
npx eslint src/lib/rag/operational-index-prune.ts scripts/od7-vector-prune.ts test/operational-index-prune-inventory.test.ts   # 0 errors
npx vitest run test/operational-index-prune-inventory.test.ts test/operational-index-prune.test.ts test/embed-rev-backfill.test.ts \
  test/operator-sqlite.test.ts test/text-payload-codec.test.ts test/audit-chain.test.ts test/persistence-hardening.test.ts \
  test/cash-request-persistence.test.ts   # 76 passed across 8 files
```

Production measurements behind the fix (read-only, 2026-11-30 / 2026-12-01):

| measurement | value | 
|--- | --- | 
| census rows sampled before the fix | 20,000 of 2,717,621 occurrence rows for the two sources | 
| live occurrences (committed commit, document head) | 2,662,051, all managed `occ:v3:` ids | 
| sampled rows with no resolvable text | 8,044 (40%) | 
| sampled rows resolving to genuinely short text | 3,863 | 
| legacy `v1:` ids retrieved from the provider | 0 of 300 | 
| newest managed `occ:v3:` ids retrieved from the provider | 300 of 300 | 

CI: `verify` on the PR is the full gate (lint, tsc, vitest, build).  No iOS files changed.

## 5. Next Steps & Blockers

1. Merge and confirm the deploy (`bash scripts/verify-deploy-sha.sh`).
2. Re-run the OD-7 dry-run census on the deployed code and paste the corrected report into section 6 of `docs/rollouts/2026-11-25-zc-od7-index-prune.md`.
3. Run the live delete (`--apply --confirm=prune-operational-junk`) and record the deleted count, the provider-absent count and the class breakdown.
4. Check the weekly `soft-archive-sweep` lane and the `soft_archive_sweep` audit event (receipt step 3).

## 6. Zero-Code Findings

- The OD-7 census had no test against a real table shape. `test/operational-index-prune.test.ts` covers the pure planner only, which is how a census that reads 40% unresolvable rows reached production.
- The receipt script's section 1 was a dry run in both modes, so the "live junk delete" receipt could not delete operational junk.  Anyone reading the rollout note would have believed it did.
