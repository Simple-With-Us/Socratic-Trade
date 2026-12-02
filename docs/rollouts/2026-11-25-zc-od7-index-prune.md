# 2026-11-25 — ST-4683 OD-7 operational vector index prune, live reconcile, decay on, weekly soft-archive

## 1. Context & Objective

ST-4683 is the OD-7 child of the ST-4668 roadmap: prune the operational vector index (Form 4 XML vectors, empty-ticker 13F vectors, superseded generations), turn decay weighting on, wire the weekly soft-archive, and continue the Pinecone removal (reconciliation rows A2, A4b, C1, C2).  Owner-approved order, three steps with receipts: (1) dry-run counts report first, (2) live junk delete (empty-ticker 13F + superseded generations), (3) weekly soft-archive.  Everything here is code and wiring; the receipts themselves are run by the lead server-side against production and pasted into section 6.

## 2. Changes Made

- `src/lib/memory-decay.ts` — `memoryDecayWeightingEnabled()` default flips from OFF to ON (OD-7); `RAG_MEMORY_DECAY_WEIGHTING=off / 0 / false / no` is the explicit kill switch (envFlagOn fail-closed parsing unchanged).  Header + doc-comment text updated; the bounded +/-15% positional nudge math is untouched.
- `src/lib/soft-archive.ts` (NEW) — the only writer of `vector_doc_lifecycle.archived_at`.  `planSoftArchiveForUser` grades every live lifecycle row with the same `kindStatsFor` selection the retrieval nudge uses; `decideSoftArchiveRow` archives only when: type is socratic-decision or experience, age >= 90 days, recency under the 0.15 floor, and the credited importance <= 25 with >= 5 samples (neutral 50 without evidence).  `softArchiveComposite` reuses `blendedScore` with the outcome hit rate as the semantic-proxy term, so nothing synthetic is invented.  `runSoftArchiveIfDue` is the weekly per-user watermark pass that archives, audits (`soft_archive_sweep`), and never throws.
- `src/lib/db-memory-lifecycle.ts` — new `listArchivedVectorIds(userId, ids)` batched lookup for the read side.
- `src/lib/experience-memory.ts` — `retrieveDecisionExperiences` drops soft-archived ids (fail-open) before the usefulness/affinity/decay re-ranks; comment updated for the default-ON decay flag.
- `src/lib/retrieval-usefulness.ts` — `kindStatsFor` (and `KindStats`) exported so the archive sweep grades docs exactly as retrieval graded them.
- `src/lib/vector-db.ts` — `reconcileManagedVectorRecords` gains `purgeSuperseded` (OD-7): committed non-head commits have their provider vectors deleted under the same claim/CAS/lease fences, then the commit is invalidated in the ledger; dry-run reports the ids without claiming.  `inventoryVectorRecordsByMetadata` now passes its computed 250k envelope to the Qdrant inventory (was silently clamped to 50k).  Stored `parent_text` metadata is bounded to the 6,000 chars retrieval can attach (`boundStoredParentText`).  The 40,896-byte Pinecone metadata soft limit now applies only on the Pinecone write path.
- `src/lib/rag/parent-context.ts` — new `MAX_STORED_PARENT_TEXT_CHARS` + `boundStoredParentText`.
- `src/lib/vector-store/qdrant-write.ts` — `qdrantInventoryByMetadata` hard ceiling raised 50k -> 1,000,000; caller/env may raise the default toward it (`VECTOR_INVENTORY_MAX_SCANNED`); the count pre-check and mid-scroll checks unchanged otherwise.
- `src/lib/scheduler.ts` — scheduled managed-vector reconcile runs `dryRun: false` (lease + CAS fences intact); the journal summary carries promoted/deleted counts; the two Pinecone maintenance ticks (`pinecone-trial-rollback`, `pinecone-wu-breaker-trial-clear`) and their imports are removed; a new `soft-archive-sweep` journal lane runs `runSoftArchiveIfDue` per user.  CODEOWNERS money path - owner merge required.
- `src/lib/rag/thirteen-f-vector-prune.ts` (NEW) — provider-side A4b prune: classifies `13f-holdings` rows by symbol, deletes empty/missing-ticker ones, keeps tickered; dry-run by default, live delete needs the shared `prune-operational-junk` confirm token, audit `od7_thirteen_f_prune`.
- `scripts/od7-vector-prune.ts` (NEW) — the receipts CLI.  No flags: JSON dry-run report (operational prune classes, superseded ledger census, reconcile dry-run with `purgeSuperseded`, 13F empty-ticker inventory).  `--apply --confirm=prune-operational-junk`: live reconcile-with-purge then the live 13F delete; the token is validated before any mutation.
- Tests: `test/memory-decay.test.ts` (default-ON + kill switch), `test/experience-memory.test.ts` (default-ON wiring), `test/soft-archive.test.ts` (NEW, pure classification + composite), `test/thirteen-f-vector-prune.test.ts` (NEW, pure classifier/planner), `test/qdrant-write.test.ts` (ceiling raise + 1M clamp), `test/vector-db-qdrant-retrieval.test.ts` (250k envelope skip), `test/scheduler-managed-vector-reconcile.test.ts` (live-pass contract + count-shaped success receipt).

## 3. Decisions & Trade-offs

- The routine scheduled reconcile goes live WITHOUT `purgeSuperseded`: overnight crash repair stays exactly as fenced as before, and the superseded-generation delete is the operator-flagged step-2 receipt, so the two changes land separately reviewable.
- Superseded-generation invalidation reuses `invalidateVectorCommitForReconciliation`: the retired commit moves to aborted, its receipts go pending, its `vector_document_versions` row is dropped in the same transaction that deletes its provider vectors (one version row without vectors cannot be replayed, and a later backfill rebuilds from the preserved receipts because v3 ids are content-derived).
- The soft-archive predicate manufactures nothing: no credited history means neutral importance 50, which can never pass the 0.25 blend floor, so unjudged docs are never archived by this pass.  `lesson`/`coach-note` remain unarchivable, matching `shouldSoftArchive`.
- The archive READ side excludes only in `retrieveDecisionExperiences` (the sole lifecycle-tracked episodic reader).  Chat-search paths may still surface an archived decision; that is deliberate and noted as a follow-up, not a bug.
- Empty-ticker 13F vectors are deleted even though `refreshThirteenF` will recreate them on the next refresh (the producer still embeds with `ticker: ""`).  That producer decision (stop embedding, or resolve the filer ticker) is a separate follow-up kept off this PR; re-running the receipt CLI re-prunes until then.
- Qdrant inventory ceilings: 50k was a cheap private default that parked the whole reconcile behind "over scan ceiling" skips; the new 1M hard cap preserves the one-bad-scroll guard while the wrapper defaults to 250k.

## 4. Verification State

Run in this lane (Linux, Node v22 - the box hosts production, so full `npm test`/`npm run build` are deliberately left to the lead; swift is untouched):

```bash
npx tsc --noEmit     # clean, no output
npm run lint         # 0 errors, 918 warnings (all grandfathered backlog)
npx vitest run test/memory-decay.test.ts test/soft-archive.test.ts test/thirteen-f-vector-prune.test.ts test/experience-memory.test.ts test/scheduler-managed-vector-reconcile.test.ts test/rag-parent-context.test.ts test/memory-lifecycle-wiring.test.ts test/pinecone-trial-window.test.ts test/qdrant-write.test.ts test/qdrant-read.test.ts test/vector-db-qdrant-retrieval.test.ts test/vector-db-document-receipts.test.ts test/vector-db.test.ts test/operational-index-prune.test.ts test/pinecone-write-class.test.ts test/scheduler-cadence.test.ts test/scheduler-connectivity-skip-row.test.ts test/scheduler-boot-halt-notify.test.ts test/scheduler-draining.test.ts test/auto-tune-scheduler-lease.test.ts   # 20 files, 202 passed
```

No console (`app/console/**`) files touched, so `copy-rules-lint` has nothing to run on.

## Next Steps & Blockers

- Lead sync (Nov 25 night): base includes ST-4677/#5476 and #5479; this amendment is the real tip commit so the Kody review has a changed head.
- PR is READY with CODEOWNERS: src/lib/scheduler.ts touched — OWNER MERGE REQUIRED; do not auto-merge or enqueue.
- After the owner merge: run the three receipts server-side in order (dry-run, live prune with --confirm, weekly soft-archive lane) and paste results into section 6.


## 6. Receipts (live numbers, 2026-12-01)

Run inside the app container against the deployed image `d83b1aykr03uwr32yhgzaiay:05b9b54585a32b7b920fee5ed2c3c2de2932aa0f` (the #5516 merge), with the Infisical environment.

| Step | Command | Result | 
|--- | --- | --- | 
| 1. dry-run counts | `npx tsx scripts/od7-vector-prune.ts` | `operationalPrune`: deleteCount 6,907, keepCount 13,093, livePopulation 2,706,940.  Classes: junk 6,009, duplicate 813, low-value 85, raw-html 0; keeps: useful body 9,897, unresolved text 3,196.  `supersededLedger`: 40,704 committed commits, 9,998 without a head, 5,048,265 expected vectors, 9,703 aborted, 64 pending.  `reconcile`: SKIPPED, "inventory over scan ceiling (3,305,444 > 250,000)".  `thirteenF`: no rows matched (0/0/0).  The pre-fix attempt of 2026-11-29 stopped after 21 min at 1.3 TB of logical reads with an empty report; the ST-4691 keyed lookups finish the census in about two minutes. | 
| 2. live junk delete | `npx tsx scripts/od7-vector-prune.ts --apply --confirm=prune-operational-junk` | 6,602 vectors DELETED, 305 candidate ids the provider no longer held (providerAbsentCount).  Afterwards all 6,907 candidate ids were re-fetched by point id and none of them remained; the 305 that were already absent stayed absent.  Audit row `operational_index_prune` (dryRun false, deleteCount 6,907, deleted 6,602, providerAbsentCount 305) at 2026-12-01T10:15:47Z.  The delete needed the operator path described in 6a; the app's own purge path aborted on the provider timeout before deleting anything. | 
| 3. weekly soft-archive | scheduler lane `soft-archive-sweep` + audit event `soft_archive_sweep` | Ran 2026-11-28T06:10:06Z for both users: `local` scanned 108 rows, planned 0, archived 0 (keep counts: type-exempt 86, young 22); the second user scanned 0.  The weekly watermark `soft_archive:lastRunDate:<user>` is set for both, so the next pass is due 2026-12-05.  The lane is alive. | 

Spot check of the delete set against the provider, before the delete: the sampled junk rows are sec-8k GRAPHIC chunks whose whole text is an image filename (`ctgo-ex99_1s1.jpg`), the duplicate rows are content-hash copies of a kept row (an address line, an exhibit index), and the low-value rows are an index sentence and a markdown table rendered as pipe soup.  Every sampled keep row was left alone.

### 6a.  The live delete needed an operator path, and why

`qdrantDeleteByIds` (`src/lib/vector-store/qdrant-write.ts`) deletes with a PAYLOAD FILTER on `pc_id`, in batches of 64.  The production collection has 3,324,331 points and NO payload index on `pc_id`: the indexed payload keys are embed_model, provider_authority, scope, section, source, ns, receipt_required, ledger_authority, symbol, as_of_epoch_ms, userId, tenant_scope, ingest_state and doc_type.  Every batch therefore scans the tenant's points to match `pc_id`, and the run aborted with "The operation was aborted due to timeout" on the 60 s per-request timeout before it could delete the set.  A single point delete takes about 27 s on this collection even in the acknowledged (wait=false) form.

The operator path used for this receipt runs the app's OWN plan, confirmation and audit (`applyOperationalIndexPrune`, with the same confirm token) and only replaces the provider DELETE call with the equivalent POINT-ID form, `POST /collections/{c}/points/delete { points: [...] }`, which is a direct lookup with no payload scan.  The ids are the same ids: `qdrantPointId()` is a deterministic function of the namespace and the `pc_id` the filter would have matched.  6,602 ids in 125 s; the whole candidate set of 6,907 ids was re-fetched by point id afterwards and nothing remained, the 305 already-absent ids included.

The app-level defect is real and wider than OD-7: every purge path that goes through `purgeVectorRecordIds` (account deletion included) meets the same unindexed payload filter on this collection.

### 6b.  What this receipt covers, and what it does not

- The census SAMPLES 20,000 of the 2,706,940 live occurrences (`inventoryPruneCandidatesFromLocal(limit = 20_000)`), and the live delete removed the junk inside that sample.  The window does not advance, so a second run re-selects the same rows, finds their provider ids absent, and makes no further progress.  Sweeping the rest of the population needs a census window, which is a code change and not part of this receipt.
- The provider-side reconcile, and with it the superseded-generation purge, is SKIPPED in production: the managed namespace holds 3,305,444 records and the inventory ceiling is 250,000 (hard cap 1,000,000), so the reconcile cannot run at all on the live namespace.
- The census label `supersededCommitted` counts commits of EVERY state without a head, not only superseded committed ones.  One snapshot of the same query that produces the label, taken after the OD-6 drain's own commits had landed, gives 10,054 commits without a head and 5,048,331 expected vectors, split as 9,703 aborted (4,697,089 vectors), 281 committed (57,145 vectors), 64 pending (291,697 vectors) and 6 receipts_persisted (2,400 vectors).  The truly superseded set is the 281 committed ones, about 36 times smaller than the label says.  Step 1 reports 9,998 because the census ran at 09:55 UTC and the ledger took 56 more commits from the OD-6 drain between then and this snapshot, which is the whole of the difference.
- The 13F inventory matched no rows at all (0 tickered, 0 empty ticker, 0 wrong doc type), so that class is empty in the provider today rather than already clean.

## 7. Zero-Code Findings

- `scripts/prune-operational-index.ts` (the existing operator CLI) already covers the Form 4 XML vector class through item code 0 / "XML Document" low-value rules, which is why OD-7 adds a separate CLI only for the two provider-side classes (superseded generations, empty-ticker 13F) instead of a third planner.
- The `pinecone-wu-breaker` trial-clear lane had a side effect (lazily clearing a stale Starter WU marker); with writes on Qdrant that breaker only gates the retired Pinecone fallback, so removing the tick is safe, and any remaining read of the getter still self-clears.

## 8. Kody review fixes (PR #5489)

- 68JLQI: the sweep now reads PER-DOCUMENT credited evidence only (`docIdStatsFor` in `src/lib/retrieval-usefulness.ts`); the kind-level fallback is removed, so a strong held document can never be archived on its type's aggregate weakness.
- 68JNsp: the usefulness-weighting failure fallback in `src/lib/experience-memory.ts` stays on `live`, so a failed re-rank can never reintroduce soft-archived ids.
- 68JNwg: archived rows carry the distinct `keepReason: "archived"` bucket in the audit counts.
- 68JNoK: the superseded-ledger census in `scripts/od7-vector-prune.ts` is wrapped in try/catch and degrades to a per-section error instead of discarding the whole receipt.
- 68JNzk: `qdrantInventoryByMetadata` and `inventoryVectorRecordsByMetadata` gained a streamed `visit` mode that consumes each matching page as it is parsed; the managed-vector reconcile now streams into its single filtered accumulation instead of materializing and sorting up to a million payloads.
- 68JN3C: the `VECTOR_INVENTORY_MAX_SCANNED` override in `test/qdrant-write.test.ts` is restored in a finally block, and the two inventory env names joined `KNOB_ENV_VARS`.

## 9. Kody review fixes, round two (PR #5489)

- 68LHbS: `docIdStatsFor` now reads the PER-DOCUMENT stat rows through the new `listPerDocRetrievalUsefulnessStats` in `src/lib/db-retrieval-usefulness.ts`; the kind-level read pins doc_id to '' and could never return per-doc rows, so the previous per-document fix was ineffective.
- 68LHem: every decision increments its own reason bucket in `planSoftArchiveForUser`, so archived rows count under `archived` instead of leaving the bucket at zero.
- 68L7yq: the streamed reconcile inventory sorts `providerRows` back into id order after accumulation, so receipts no longer depend on scroll page order.
- A real-temp-DB test in `test/soft-archive.test.ts` pins all three: a winner doc with a losing kind aggregate stays, the loser archives, and `counts.archived` is 1.
