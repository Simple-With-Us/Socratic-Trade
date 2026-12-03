# ST-4682 — the OD-6 corpus re-embed, scoped to the account's universe

## 1. Context & Objective

ST-4682's live re-embed measured out as a multi-week job (63 documents in 91 seconds, one provider call per chunk, so 2,011,644 coverable rows is about 34 days of continuous running), and its recommendation was to narrow the campaign rather than run all of it.  The runner could already filter candidates by symbol, but the operator script could not ask for it, so a narrowed campaign had no way to be started.  This change gives the script a symbol scope.

## 2. Changes Made

- `src/lib/rag/embed-rev-backfill.ts`: new `parseEmbedRevSymbolScope(raw)` — a CSV of symbols into unique uppercase tickers, empty for an unset scope.
- `scripts/backfill-embed-rev.ts`: reads `BACKFILL_EMBED_REV_SYMBOLS`, passes the scope to the corpus re-embed, and prints the scope and its watermark consequence on every run.
- `test/embed-rev-backfill.test.ts`: a case for the parser (CSV, case, duplicates, blanks, unset).
- `docs/rollouts/2026-12-02-zc-od6-universe-scope.md`: this note.

## 3. Decisions & Trade-offs

- The scope is a SYMBOL list, not a date bound.  Measured on the production corpus: the SEC filing corpus holds 2,569,083 chunks across 764 issuers, and 2,559,273 of those chunks (99.6%) have no row in `sec_filings` at all, so a `filed_at` bound cannot select a slice of this corpus.  The issuer is the only value signal the data carries.
- The account's universe is the scope: the six symbols it holds (CVX, DIS, EOG, MDT, VZ, XEL) and the two it watches (SPCX, XOM) are 18,463 chunks, 0.72% of the corpus.  That is the slice whose retrieval the account can feel.
- A scoped run is NOT a watermark reset.  The corpus re-embed resumes from its durable per-docType cursor, so a scoped run advances that cursor over the whole corpus and a later full-corpus run must clear the watermark to start over.  The script says so on every scoped run, and the scoped campaign therefore stays a top-up rather than a replacement for the full run.
- The daily embed cap is untouched.  18,463 texts is a fraction of the headroom the 250,000-text cap leaves after live ingest, so the scoped campaign spends about $0.03 of embedding and needs no cap raise.

## 4. Verification State

- `npx vitest run test/embed-rev-backfill.test.ts` — 19 tests passed.
- `npx tsc --noEmit` — clean.
- `npx eslint src/lib/rag/embed-rev-backfill.ts scripts/backfill-embed-rev.ts test/embed-rev-backfill.test.ts` — 0 errors.

## 5. Next Steps & Blockers

- Run the scoped campaign against production (off hours) and take the receipts: coverage of the account's universe, the measured rate, and what is left for the other 756 issuers.
- The remaining corpus (2,550,620 chunks) is the owner's next scope decision; it is about 34 days of provider time at the measured rate, and the batching of provider calls is the only change that would make it shorter.

## 6. Zero-Code Findings

- 99.6% of the SEC filing corpus has no filing-date row, so "the filings that carry the most retrieval value" cannot be selected by date.  Any campaign scope for this corpus has to be an issuer scope.
- The corpus holds 764 issuers for one account that holds eight.  The bulk of the corpus is text the account cannot ask about, which is what makes a narrow scope the right shape rather than a compromise.
