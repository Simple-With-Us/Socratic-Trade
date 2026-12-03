# LLM Model Records Audit: Green Team And Red Team (ST-4692)

Sun, Nov 29, 2026.  Owner-directed.  Read-only audit of production plus OpenRouter's own records.  This report is the evidence behind the changes in `docs/rollouts/2026-11-29-st-4692-model-classes-sets-ledger.md`.

## 1.  What Was Examined

- Production SQLite (read-only, short statements, nothing written): `llm_usage` (11,049 rows since Jun 23), `trade_proposals` (1,410), `socratic_decisions` (963), `strategy_runs` (3,290), `skipped_candidate_counterfactuals` (26,349) and 31 audit kinds (22,658 rows) that carry timing, rotation, failover, verdict and outcome records.
- OpenRouter's Analytics API for the Socratic Trade key, through the management key in Infisical Fleet-OPS `/openrouter_admin` (held in memory only).  It reaches back to July 2026: 279,266 requests and $156.64 billed, with dated model versions, hourly latency percentiles, finish reasons and failed-request counts.
- The code paths that write and read these records (nine reader passes with a completeness review).

All figures are one user, both the paper and live accounts, as of the close on Fri, Nov 27.

## 2.  Headline Findings

1. **Cost history is complete; timing history was not.**  Every Green and Red call since Jun 23 has a cost row ($110.22 Green, $52.59 Red, $190.70 across every context).  Timing lived only in an audit trail with three holes: Green before Jul 6, Red from Jul 13 to Aug 30, and every failed call's ledger row.  The `latency_ms` and `status` columns added on Sep 24 were never written by Green or Red (11,049 of 11,049 rows are empty).
2. **Red timing has been invisible on the stats page since Aug 31.**  Red writes its latency under step `red`; the stats reader only accepted `bull` and `bear`.  431 good Red samples were stored and never shown.
3. **Our own July to September timings measured the wrong thing.**  Compared with OpenRouter's generation time for the same calls, our numbers were time to first byte for many models: Grok Build 0.9 s ours against 43 s at OpenRouter, DeepSeek Pro 3.4 s against 71 s, GPT Luna 1.7 s against 8.8 s.  From October the two agree (Muse Spark 63.7 s against 63.7 s; Mistral Medium 31.4 s against 29.9 s).  Any speed comparison that mixes eras was misleading.
4. **One model, many names.**  68 Green and 57 Red spellings for about 24 classes.  Proposals carry the picker name (`mistral-medium-latest`, 169 proposals, no cost rows) while cost rows carry the wire name (`mistralai/mistral-medium-3-5`, 58 calls, 35 proposals).  A reader saw a model with results and no cost next to a model with cost and no results.  Dated versions (`deepseek-v4-flash-0731`), route prefixes (`openrouter/openai/gpt-4o-mini`) and `-latest` aliases all split further.
5. **Vetoes had no durable decision-to-outcome record.**  None of the 328 Red vetoes before Nov 24 has a decision row.  Their hindsight exists only as a counterfactual row keyed by run and symbol, with no model on it.  Joined for this audit: 214 have matured.
6. **Red vetoes have cost money on average.**  Across all matured vetoes Red was right 43.5% of the time and the vetoed ideas returned +0.75% on average over the next five trading days.  This differs a lot by class (section 4).
7. **Half approvals were written and never read.**  113 filled trades carry `approve-at-half`.  No statistic used them.  A halved trade that wins cost half the gain; one that loses saved half the loss.
8. **BYOK calls are ledgered at the fee, not the charge.**  When OpenRouter routes through your own provider key, the response's `cost` is OpenRouter's fee and the real charge is in `cost_details.upstream_inference_cost`.  2,333 query-expansion rows and 60 Green and Red rows are stored at $0.  November shows $4.02 in our ledger against $11.98 at OpenRouter.
9. **July cost was overstated before billed cost existed.**  Until Aug 21 cost was a price-table estimate: our OpenRouter rows for July sum to $49.53 against $35.26 billed.
10. **194 early proposals carry no proposing model.**  144 can be pinned to exactly one model from the run's own cost rows; 34 are ambiguous (a failover inside the run) and 16 have no run row.  Phone and chat staged trades are manual and belong in their own bucket.
11. **A rotating seat silently stopped two things.**  Post-mortem lessons were skipped whenever the Green seat rotated, and a rotating Red seat would send the literal `__rotate__` as a model name on a manual retry or an approval-time re-review.
12. **Rotation ran from Jul 8 to Oct 15 and has been fixed-seat since.**  The last 30 days are three models only, so "thin history" for every current class is real: no offered OpenAI, Anthropic, Google, Mistral, DeepSeek, Kimi or Grok model has run in the last 30 days.

## 3.  Record Coverage By Week

Counts of each record stream per week.  Zero in a column that should have data is a gap.

| Week Of | Green Cost Rows | Red Cost Rows | Green Timing | Red Timing | Proposals | With Green Model | With Red Model | Decisions | Graded |
|---|---|---|---|---|---|---|---|---|---|
| Jun 22 | 21 | 20 | 0 | 0 | 28 | 0 | 0 | 0 | 0 |
| Jun 29 | 112 | 112 | 0 | 0 | 75 | 0 | 0 | 0 | 0 |
| Jul 6 | 219 | 184 | 173 | 48 | 134 | 134 | 31 | 111 | 52 |
| Jul 13 | 106 | 90 | 115 | 0 | 130 | 129 | 101 | 103 | 81 |
| Jul 20 | 79 | 62 | 210 | 0 | 102 | 98 | 83 | 78 | 34 |
| Jul 27 | 137 | 124 | 141 | 0 | 206 | 203 | 145 | 162 | 87 |
| Aug 3 | 64 | 47 | 65 | 0 | 79 | 51 | 50 | 52 | 18 |
| Aug 10 | 25 | 8 | 30 | 0 | 32 | 27 | 16 | 29 | 2 |
| Aug 17 | 20 | 8 | 34 | 0 | 17 | 16 | 12 | 14 | 3 |
| Aug 24 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Aug 31 | 26 | 17 | 44 | 18 | 24 | 20 | 18 | 20 | 10 |
| Sep 7 | 18 | 14 | 18 | 15 | 21 | 19 | 13 | 12 | 1 |
| Sep 14 | 21 | 22 | 29 | 23 | 33 | 32 | 23 | 26 | 9 |
| Sep 21 | 37 | 22 | 54 | 29 | 62 | 44 | 29 | 52 | 40 |
| Sep 28 | 2 | 3 | 23 | 6 | 4 | 3 | 3 | 3 | 2 |
| Oct 5 | 34 | 28 | 88 | 32 | 36 | 34 | 22 | 28 | 20 |
| Oct 12 | 81 | 84 | 110 | 100 | 135 | 131 | 83 | 89 | 45 |
| Oct 19 | 23 | 23 | 34 | 23 | 26 | 24 | 23 | 20 | 17 |
| Oct 26 | 62 | 67 | 62 | 67 | 84 | 80 | 67 | 58 | 38 |
| Nov 2 | 39 | 54 | 39 | 54 | 69 | 63 | 54 | 45 | 31 |
| Nov 9 | 45 | 38 | 45 | 38 | 43 | 41 | 36 | 28 | 26 |
| Nov 16 | 65 | 29 | 65 | 29 | 37 | 34 | 29 | 19 | 3 |
| Nov 23 | 36 | 33 | 36 | 33 | 33 | 33 | 33 | 14 | 0 |

The week of Aug 24 is a real outage (149 failed runs, no model calls), not missing records.

What was lost and cannot be restored: audit rows of 90-day kinds created Jun 15 to Jul 17 (run steps, failovers, rotation picks, policy changes) and 14-day kinds before Oct 1 (candidate snapshots, evidence packs, outcome events).  Backups keep 14 to 30 days, so the source is gone.  Cost rows, proposals, decisions, fills and counterfactuals were never pruned.

What was recovered in this work:

| Gap | Recovered From | Result |
|---|---|---|
| Red timing Jul 13 to Aug 30 | OpenRouter hourly generation time, matched by hour and model class | 229 of 249 OpenRouter-routed Red calls |
| Red timing since Aug 31 not shown | Already stored under step `red` | 431 samples now read |
| True generation time Jul to Sep | OpenRouter hourly records | Shown beside our own figure, labelled |
| Concrete version behind `-latest` aliases before Oct 18 | OpenRouter dated model ids | Per class, per month |
| Proposals with no model stamp | The run's own cost rows | 144 Green and 248 Red, marked inferred |
| Veto hindsight per model | Proposal joined to counterfactual by run and symbol | 214 matured vetoes |
| Half approvals | The filled half's own outcome | 113 trades |
| Cost truth since July | OpenRouter billed totals per model and month | Reconciliation view |

## 4.  Statistics By Model Class

Class figures sum every model the class has run as; "Made Of" lists the top contributors.  "Response p50 (Ours)" is our own timer (time to first byte before October for many models); "Generation p50 (OpenRouter)" is OpenRouter's full generation time for calls attributed to that seat.  Graded wins and returns are realized results of filled trades.  "Veto Was Right" means the vetoed idea did not make money over the next five trading days.  Small samples are shown with their n; treat anything under 20 as anecdote.

#### Green Team By Class: All Time

| Class | Calls | Cost | Per Call | Response p50 (Ours) | Generation p50 (OpenRouter) | Failed | Proposals | Filled | Vetoed | Graded Wins | Avg Return | Realized P&L | Made Of |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Grok | 157 | $9.82 | $0.063 | 1.2s | 48.0s | 43% (n=258) | 200 | 15 | 32 | 77% (n=13) | +0.74% | $126 | grok-build-0.1 104, grok-4.3 45, grok-latest 7, grok-4.5 1 |
| Muse Spark | 151 | $1.37 | $0.009 | 16.5s | 13.5s | 10% (n=168) | 188 | 62 | 86 | 29% (n=42) | -1.02% | $-862 | muse-spark-1.3-contributor 145, muse-spark-1.3 6 |
| Mistral Medium | 58 | $6.30 | $0.109 | 30.5s | 29.5s | 26% (n=78) | 204 | 48 | 61 | 41% (n=17) | -1.34% | $-1769 | mistral-medium-3-5 58 |
| MiniMax M-Series | 124 | $2.10 | $0.017 | 3.2s | 2.4s | 2% (n=126) | 104 | 56 | 23 | 12% (n=24) | -3.39% | $-1710 | minimax-m3 123, minimax-m2.7 1 |
| GPT Luna | 113 | $3.68 | $0.033 | 3.0s | 9.5s | 13% (n=95) | 106 | 36 | 25 | 22% (n=27) | -1.69% | $-1320 | gpt-5.4-mini 42, gpt-5.6-luna 34, gpt-5.4-nano 29, gpt-4o-mini 4 |
| GPT Sol | 144 | $23.54 | $0.163 | 24.3s | 13.8s | 36% (n=47) | 34 | 17 | 0 | 27% (n=11) | -1.72% | $-147 | gpt-5.5 141, gpt-5.6-sol 3 |
| Gemini Flash | 113 | $3.92 | $0.035 | 29.5s | 11.5s | 50% (n=135) | 50 | 12 | 23 | 50% (n=10) | +0.99% | $119 | gemini-3.5-flash 73, gemini-flash-latest 27, gemini-2.5-flash 7, gemini-3.7-flash 6 |
| DeepSeek Pro | 97 | $5.81 | $0.060 | 1.0s | 74.2s | 4% (n=99) | 54 | 33 | 5 | 50% (n=4) | -0.42% | $-5 | deepseek-v4-pro 75, deepseek-r1 13, deepseek-v4-pro-0813 7, deepseek-reasoner 2 |
| GPT Terra | 45 | $6.01 | $0.134 | 4.0s | 8.7s | 4% (n=47) | 44 | 18 | 10 | 56% (n=9) | -0.52% | $-286 | gpt-5.6-terra 25, gpt-4o 20 |
| Gemini Flash Lite | 38 | $2.40 | $0.063 | 4.1s | 8.2s | 23% (n=48) | 44 | 15 | 7 | 33% (n=12) | -1.17% | $-27 | gemini-3.5-flash-lite 31, gemini-3.1-flash-lite 7 |
| Mistral Small | 36 | $0.31 | $0.009 | 3.8s | 5.2s | 29% (n=49) | 35 | 7 | 21 | 43% (n=7) | +0.03% | $210 | mistral-small-2603 36 |
| Gemini Pro | 16 | $2.41 | $0.150 | 18.6s | 44.2s | 46% (n=28) | 44 | 18 | 7 | 70% (n=10) | +0.35% | $70 | gemini-3.1-pro-preview 12, gemini-pro-latest 3, gemini-2.5-pro 1 |
| Claude Haiku | 22 | $1.19 | $0.054 | 10.1s | 40.8s | 34% (n=32) | 26 | 5 | 6 | 40% (n=5) | -1.18% | $1 | claude-haiku-latest 13, claude-haiku-4-5 9 |
| DeepSeek Flash | 37 | $0.30 | $0.008 | 4.2s | 38.1s | 12% (n=40) | 0 | 0 | 0 | - | - | $0 | deepseek-v4-flash 30, deepseek-v4-flash-0731 7 |
| Claude Fable | 14 | $12.64 | $0.903 | 19.5s | - | 41% (n=22) | 19 | 10 | 2 | 50% (n=8) | +1.81% | $4 | claude-fable-5 9, claude-fable-latest 5 |
| Llama | 28 | $8.29 | $0.296 | 4.8s | 11.6s | 3% (n=29) | 5 | 1 | 3 | 0% (n=1) | -0.54% | $-13 | llama-3.3-70b-instruct 24, llama-4-maverick 3, llama-4-scout 1 |
| Claude Opus | 16 | $6.71 | $0.420 | 7.1s | 65.3s | 29% (n=21) | 15 | 8 | 2 | 50% (n=6) | +1.58% | $78 | claude-opus-4-8 8, claude-opus-latest 7, claude-opus-5 1 |
| MiniMax Flash | 17 | $0.14 | $0.008 | 8.5s | 76.3s | 0% (n=17) | 11 | 2 | 5 | - | - | $0 | minimax-m3.1-flash 17 |
| Claude Sonnet | 15 | $3.24 | $0.216 | 12.3s | 96.7s | 52% (n=27) | 4 | 2 | 0 | - | - | $0 | claude-sonnet-5 7, claude-sonnet-latest 6, claude-sonnet-4-6 2 |
| GPT Astra | 10 | $7.94 | $0.794 | 11.0s | 9.8s | 29% (n=14) | 5 | 3 | 0 | - | - | $0 | gpt-6-astra 6, gpt-6-astra-pro 4 |
| Muse Glimmer | 9 | $0.19 | $0.021 | 87.3s | 170.6s | 25% (n=12) | 2 | 1 | 0 | - | - | $0 | muse-glimmer-30b 9 |
| Mistral Large | 3 | $0.19 | $0.062 | 5.9s | 18.3s | 75% (n=12) | 5 | 1 | 3 | - | - | $0 | mistral-large-2512 2, mistral-large 1 |

#### Red Team By Class: All Time

| Class | Calls | Cost | Per Call | Response p50 (Ours) | Generation p50 (OpenRouter) | Reviewed | Approve | Half | Veto | Veto Was Right | Avg Forgone 5d Return | Approved Wins | Halved Wins | Made Of |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| MiniMax M-Series | 159 | $0.77 | $0.005 | 5.5s | 5.5s | 159 | 25 | 55 | 79 | 50% (n=16) | -1.84% | 58% (n=12) | 16% (n=25) | minimax-m3 157, minimax-m2.7 2 |
| Gemini Flash | 224 | $2.72 | $0.012 | 13.4s | 15.1s | 46 | 8 | 10 | 28 | 29% (n=28) | +2.41% | 17% (n=6) | 33% (n=9) | gemini-3.5-flash 180, gemini-flash-latest 40, gemini-3.7-flash 4 |
| GPT Luna | 127 | $3.42 | $0.027 | 5.3s | 10.1s | 102 | 23 | 23 | 56 | 43% (n=51) | +0.92% | 11% (n=9) | 82% (n=11) | gpt-5.6-luna 44, gpt-5.4-nano 32, gpt-5.4-mini 31, gpt-mini-latest 12 |
| Muse Spark | 87 | $0.26 | $0.003 | 25.0s | 23.2s | 85 | 52 | 8 | 25 | 67% (n=6) | +0.12% | 10% (n=20) | 0% (n=5) | muse-spark-1.3-contributor 83, muse-spark-1.3 4 |
| GPT Terra | 54 | $7.90 | $0.146 | - | 10.0s | 54 | 6 | 19 | 29 | 24% (n=29) | +2.18% | 0% (n=1) | 50% (n=6) | gpt-5.6-terra 37, gpt-4o 17 |
| DeepSeek Pro | 76 | $0.79 | $0.010 | 3.4s | 29.0s | 29 | 6 | 2 | 21 | 50% (n=20) | -1.31% | - | - | deepseek-v4-pro 72, deepseek-r1 3, deepseek-v4-pro-0813 1 |
| Gemini Flash Lite | 36 | $1.69 | $0.047 | 5.2s | 4.7s | 36 | 24 | 4 | 8 | 50% (n=8) | -1.16% | 25% (n=12) | 0% (n=1) | gemini-3.5-flash-lite 29, gemini-3.1-flash-lite 7 |
| Mistral Small | 33 | $0.33 | $0.010 | - | 5.6s | 33 | 9 | 18 | 6 | 67% (n=6) | -1.03% | 0% (n=3) | 40% (n=5) | mistral-small-2603 33 |
| Gemini Pro | 31 | $2.59 | $0.083 | 11.5s | 11.9s | 31 | 9 | 6 | 16 | 64% (n=11) | -0.59% | 50% (n=6) | 100% (n=4) | gemini-pro-latest 16, gemini-3.1-pro-preview 12, gemini-2.5-pro 3 |
| DeepSeek Flash | 37 | $0.24 | $0.006 | 16.1s | 18.9s | 21 | 11 | 3 | 7 | 33% (n=6) | +1.64% | 0% (n=1) | 0% (n=1) | deepseek-v4-flash 30, deepseek-v4-flash-0731 7 |
| Llama | 26 | $10.80 | $0.415 | - | 17.1s | 26 | 18 | 2 | 6 | 67% (n=3) | -1.28% | 0% (n=3) | 100% (n=1) | llama-3.3-70b-instruct 26 |
| GPT Sol | 46 | $1.58 | $0.034 | - | 26.6s | 2 | 0 | 1 | 1 | - | - | - | 100% (n=1) | gpt-5.5 44, gpt-5.6-sol 2 |
| Claude Haiku | 24 | $1.58 | $0.066 | 9.3s | 31.5s | 24 | 8 | 14 | 2 | 50% (n=2) | +12.44% | 71% (n=7) | 60% (n=10) | claude-haiku-latest 14, claude-haiku-4-5 10 |
| MiniMax Flash | 22 | $0.05 | $0.002 | 2.0s | - | 22 | 7 | 1 | 14 | - | - | - | - | minimax-m3.1-flash 22 |
| Grok | 29 | $0.77 | $0.027 | 49.0s | 59.8s | 12 | 4 | 3 | 5 | 0% (n=4) | +3.45% | 100% (n=1) | 67% (n=3) | grok-4.3 17, grok-latest 8, grok-build-0.1 2, grok-4.5 2 |
| Claude Sonnet | 14 | $2.25 | $0.161 | 41.7s | 40.9s | 14 | 9 | 3 | 2 | 50% (n=2) | -0.44% | 33% (n=3) | 100% (n=1) | claude-sonnet-5 9, claude-sonnet-latest 5 |
| Claude Fable | 11 | $7.52 | $0.683 | 4.0s | 29.8s | 11 | 6 | 3 | 2 | 0% (n=1) | +2.89% | 0% (n=1) | 0% (n=1) | claude-fable-5 10, claude-fable-latest 1 |
| Claude Opus | 10 | $2.54 | $0.254 | 14.7s | 37.2s | 10 | 5 | 2 | 3 | 67% (n=3) | -0.64% | 100% (n=2) | 0% (n=2) | claude-opus-4-8 5, claude-opus-latest 5 |
| GPT Astra | 13 | $2.37 | $0.182 | 1.6s | 29.1s | 7 | 1 | 1 | 5 | 80% (n=5) | -2.78% | - | - | gpt-6-astra 8, gpt-6-astra-pro 5 |
| Mistral Medium | 9 | $0.48 | $0.053 | 7.7s | 7.4s | 9 | 6 | 1 | 2 | 0% (n=2) | +1.04% | 80% (n=5) | 0% (n=1) | mistral-medium-3-5 9 |
| Kimi | 9 | $0.63 | $0.070 | 33.3s | 32.6s | 3 | 1 | 2 | 0 | - | - | 100% (n=1) | - | kimi-latest 9 |
| Mistral Large | 5 | $0.05 | $0.010 | 10.3s | 10.8s | 5 | 0 | 3 | 2 | 100% (n=1) | -4.47% | - | 0% (n=1) | mistral-large-2512 5 |

#### Green Team By Class: Last 90 Days

| Class | Calls | Cost | Per Call | Response p50 (Ours) | Generation p50 (OpenRouter) | Failed | Proposals | Filled | Vetoed | Graded Wins | Avg Return | Realized P&L | Made Of |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Muse Spark | 151 | $1.37 | $0.009 | 16.5s | 13.5s | 10% (n=168) | 188 | 62 | 86 | 29% (n=42) | -1.02% | $-862 | muse-spark-1.3-contributor 145, muse-spark-1.3 6 |
| MiniMax M-Series | 124 | $2.10 | $0.017 | 3.2s | 2.4s | 2% (n=126) | 104 | 56 | 23 | 12% (n=24) | -3.39% | $-1710 | minimax-m3 123, minimax-m2.7 1 |
| Mistral Medium | 45 | $5.02 | $0.111 | 31.3s | 29.5s | 27% (n=62) | 160 | 43 | 51 | 43% (n=14) | -1.47% | $-1762 | mistral-medium-3-5 45 |
| Gemini Flash | 26 | $0.37 | $0.014 | 39.9s | 16.3s | 63% (n=70) | 10 | 7 | 2 | 50% (n=6) | +0.80% | $118 | gemini-flash-latest 26 |
| MiniMax Flash | 17 | $0.14 | $0.008 | 8.5s | 76.3s | 0% (n=17) | 11 | 2 | 5 | - | - | $0 | minimax-m3.1-flash 17 |
| GPT Luna | 14 | $0.12 | $0.009 | 6.8s | - | 26% (n=19) | 13 | 4 | 2 | 25% (n=4) | -2.12% | $-197 | gpt-5.6-luna 9, gpt-5.4-nano 3, gpt-4o-mini 1, gpt-mini-latest 1 |
| Gemini Flash Lite | 11 | $0.06 | $0.006 | 10.3s | 8.2s | 39% (n=18) | 7 | 2 | 2 | 0% (n=1) | -3.67% | $-69 | gemini-3.5-flash-lite 11 |
| Claude Opus | 7 | $3.04 | $0.435 | 16.5s | 65.3s | 22% (n=9) | 11 | 7 | 2 | 50% (n=6) | +1.58% | $78 | claude-opus-latest 7 |
| Claude Haiku | 13 | $0.63 | $0.049 | 10.1s | 40.8s | 19% (n=16) | 4 | 2 | 1 | 50% (n=2) | -0.02% | $2 | claude-haiku-latest 13 |
| GPT Astra | 10 | $7.94 | $0.794 | 11.0s | 9.8s | 29% (n=14) | 5 | 3 | 0 | - | - | $0 | gpt-6-astra 6, gpt-6-astra-pro 4 |
| Mistral Small | 4 | $0.04 | $0.009 | 8.7s | 8.0s | 73% (n=15) | 11 | 2 | 9 | 50% (n=2) | +2.41% | $210 | mistral-small-2603 4 |
| Gemini Pro | 3 | $0.54 | $0.180 | 47.6s | 44.2s | 73% (n=11) | 12 | 6 | 4 | 75% (n=4) | +0.77% | $53 | gemini-pro-latest 3 |
| DeepSeek Pro | 12 | $0.58 | $0.048 | 7.8s | 90.9s | 20% (n=15) | 0 | 0 | 0 | - | - | $0 | deepseek-v4-pro-0813 7, deepseek-r1 3, deepseek-v4-pro 2 |
| Muse Glimmer | 9 | $0.19 | $0.021 | 87.3s | 170.6s | 25% (n=12) | 2 | 1 | 0 | - | - | $0 | muse-glimmer-30b 9 |
| Claude Sonnet | 6 | $1.20 | $0.200 | 13.6s | 96.7s | 50% (n=12) | 4 | 2 | 0 | - | - | $0 | claude-sonnet-latest 6 |
| Claude Fable | 5 | $5.48 | $1.097 | 8.0s | - | 44% (n=9) | 5 | 2 | 0 | 50% (n=2) | +1.32% | $0 | claude-fable-latest 5 |
| Llama | 6 | $0.05 | $0.009 | 4.7s | 37.2s | 0% (n=6) | 4 | 1 | 3 | 0% (n=1) | -0.54% | $-13 | llama-4-maverick 3, llama-3.3-70b-instruct 2, llama-4-scout 1 |
| Grok | 7 | $0.78 | $0.111 | 32.7s | 26.1s | 30% (n=10) | 1 | 0 | 0 | - | - | $0 | grok-latest 7 |
| DeepSeek Flash | 8 | $0.09 | $0.011 | 56.9s | 37.2s | 27% (n=11) | 0 | 0 | 0 | - | - | $0 | deepseek-v4-flash-0731 7, deepseek-v4-flash 1 |
| Mistral Large | 3 | $0.19 | $0.062 | 5.9s | 18.3s | 75% (n=12) | 5 | 1 | 3 | - | - | $0 | mistral-large-2512 2, mistral-large 1 |
| Kimi | 7 | $1.06 | $0.151 | 75.1s | 41.0s | 12% (n=8) | 0 | 0 | 0 | - | - | $0 | kimi-latest 7 |

#### Red Team By Class: Last 90 Days

| Class | Calls | Cost | Per Call | Response p50 (Ours) | Generation p50 (OpenRouter) | Reviewed | Approve | Half | Veto | Veto Was Right | Avg Forgone 5d Return | Approved Wins | Halved Wins | Made Of |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| MiniMax M-Series | 159 | $0.77 | $0.005 | 5.5s | 5.5s | 159 | 25 | 55 | 79 | 50% (n=16) | -1.84% | 58% (n=12) | 16% (n=25) | minimax-m3 157, minimax-m2.7 2 |
| Muse Spark | 87 | $0.26 | $0.003 | 25.0s | 23.2s | 85 | 52 | 8 | 25 | 67% (n=6) | +0.12% | 10% (n=20) | 0% (n=5) | muse-spark-1.3-contributor 83, muse-spark-1.3 4 |
| Gemini Flash | 39 | $0.64 | $0.016 | 17.0s | 20.3s | 36 | 4 | 7 | 25 | 24% (n=25) | +2.72% | 25% (n=4) | 43% (n=7) | gemini-flash-latest 39 |
| MiniMax Flash | 22 | $0.05 | $0.002 | 2.0s | - | 22 | 7 | 1 | 14 | - | - | - | - | minimax-m3.1-flash 22 |
| GPT Luna | 20 | $0.17 | $0.008 | 5.3s | - | 20 | 4 | 4 | 12 | 67% (n=12) | -0.86% | 50% (n=2) | 50% (n=2) | gpt-5.6-luna 10, gpt-mini-latest 6, gpt-4o-mini 4 |
| Gemini Pro | 16 | $0.75 | $0.047 | 11.5s | 11.9s | 16 | 3 | 2 | 11 | 64% (n=11) | -0.59% | 0% (n=2) | 100% (n=1) | gemini-pro-latest 16 |
| Gemini Flash Lite | 15 | $0.00 | $0.000 | 5.2s | 4.6s | 15 | 9 | 2 | 4 | 50% (n=4) | -0.28% | 43% (n=7) | 0% (n=1) | gemini-3.5-flash-lite 15 |
| Claude Haiku | 11 | $0.24 | $0.022 | 9.3s | 35.1s | 11 | 0 | 9 | 2 | 50% (n=2) | +12.44% | - | 57% (n=7) | claude-haiku-latest 11 |
| GPT Astra | 13 | $2.37 | $0.182 | 1.6s | 29.1s | 7 | 1 | 1 | 5 | 80% (n=5) | -2.78% | - | - | gpt-6-astra 8, gpt-6-astra-pro 5 |
| Grok | 7 | $0.37 | $0.053 | 49.0s | 59.8s | 7 | 2 | 1 | 4 | 0% (n=4) | +3.45% | - | 100% (n=1) | grok-latest 7 |
| Kimi | 9 | $0.63 | $0.070 | 33.3s | 32.6s | 3 | 1 | 2 | 0 | - | - | 100% (n=1) | - | kimi-latest 9 |
| Mistral Medium | 6 | $0.18 | $0.029 | 7.7s | 7.4s | 6 | 4 | 1 | 1 | 0% (n=1) | +1.75% | 75% (n=4) | 0% (n=1) | mistral-medium-3-5 6 |
| Claude Opus | 5 | $0.64 | $0.129 | 14.7s | 14.1s | 5 | 0 | 2 | 3 | 67% (n=3) | -0.64% | - | 0% (n=2) | claude-opus-latest 5 |
| Mistral Large | 5 | $0.05 | $0.010 | 10.3s | 10.8s | 5 | 0 | 3 | 2 | 100% (n=1) | -4.47% | - | 0% (n=1) | mistral-large-2512 5 |
| DeepSeek Flash | 7 | $0.02 | $0.003 | 16.1s | 38.8s | 2 | 1 | 0 | 1 | 0% (n=1) | +4.43% | - | - | deepseek-v4-flash-0731 7 |
| Claude Sonnet | 4 | $0.27 | $0.067 | 41.7s | 40.9s | 4 | 0 | 2 | 2 | 50% (n=2) | -0.44% | - | 100% (n=1) | claude-sonnet-latest 4 |
| Muse Glimmer | 4 | $0.03 | $0.007 | 141.1s | 295.7s | 3 | 0 | 1 | 2 | 0% (n=2) | +10.17% | - | 100% (n=1) | muse-glimmer-30b 4 |
| DeepSeek Pro | 4 | $0.04 | $0.011 | 3.4s | 126.0s | 2 | 0 | 0 | 2 | 100% (n=2) | -1.38% | - | - | deepseek-r1 3, deepseek-v4-pro-0813 1 |

#### Green Team By Class: Last 30 Days

| Class | Calls | Cost | Per Call | Response p50 (Ours) | Generation p50 (OpenRouter) | Failed | Proposals | Filled | Vetoed | Graded Wins | Avg Return | Realized P&L | Made Of |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Muse Spark | 105 | $0.59 | $0.006 | 13.3s | 11.1s | 0% (n=105) | 116 | 20 | 68 | 9% (n=11) | -2.79% | $-664 | muse-spark-1.3-contributor 105 |
| MiniMax M-Series | 74 | $1.20 | $0.016 | 2.8s | 2.0s | 0% (n=74) | 61 | 37 | 11 | 7% (n=14) | -3.06% | $-770 | minimax-m3 74 |
| MiniMax Flash | 17 | $0.14 | $0.008 | 8.5s | 76.3s | 0% (n=17) | 11 | 2 | 5 | - | - | $0 | minimax-m3.1-flash 17 |

#### Red Team By Class: Last 30 Days

| Class | Calls | Cost | Per Call | Response p50 (Ours) | Generation p50 (OpenRouter) | Reviewed | Approve | Half | Veto | Veto Was Right | Avg Forgone 5d Return | Approved Wins | Halved Wins | Made Of |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| MiniMax M-Series | 93 | $0.46 | $0.005 | 4.9s | 4.7s | 93 | 13 | 26 | 54 | - | - | 50% (n=2) | 0% (n=9) | minimax-m3 93 |
| Muse Spark | 55 | $0.11 | $0.002 | 23.4s | 40.8s | 53 | 33 | 4 | 16 | - | - | 9% (n=11) | 0% (n=3) | muse-spark-1.3-contributor 55 |
| MiniMax Flash | 22 | $0.05 | $0.002 | 2.0s | - | 22 | 7 | 1 | 14 | - | - | - | - | minimax-m3.1-flash 22 |

Reading the tables.  Three cautions matter more than any single row.  First, the eras differ: rotation spread calls across about 40 models from July to mid October in a mostly neutral market, while the last six weeks are two models in a risk-off market, so a class's win rate is confounded with when it ran.  Second, most classes have fewer than 20 graded trades.  Third, Red's value is asymmetric by class: GPT Terra and Gemini Flash vetoed ideas that went on to gain about 2% (right 24% and 29% of the time), while Gemini Pro and GPT Astra vetoes were right 64% and 80% of the time on small samples.

## 5.  OpenRouter Reconciliation (Socratic Trade Key)

| Month | OpenRouter Chat Requests | OpenRouter Billed | Our Ledger Rows | Our Ledger Cost | Request Gap | Cost Gap | Embeddings And Rerank |
|---|---|---|---|---|---|---|---|
| Jul | 583 | $35.26 | 549 | $49.53 | +34 | -$14.27 | 20,157 / $3.43 |
| Aug | 1,019 | $18.94 | 859 | $20.65 | +160 | -$1.71 | 62,040 / $8.77 |
| Sep | 1,448 | $29.30 | 1,197 | $25.37 | +251 | +$3.93 | 59,046 / $9.85 |
| Oct | 3,784 | $27.00 | 3,717 | $25.48 | +67 | +$1.53 | 69,680 / $8.02 |
| Nov | 3,733 | $11.98 | 3,502 | $4.02 | +231 | +$7.96 | 57,776 / $4.08 |

Request gaps are calls that reached OpenRouter and left no ledger row: failed and late calls, and retries.  The July cost gap is the estimate era; the November gap is the BYOK bug.  OpenRouter also reports 19 provider errors and 149 length-truncated generations for the key since July.

Dated versions each alias actually ran as (unknown to our ledger before Oct 18): Gemini Flash ran as 2.5, 3.5 (May 19), 3.6 (Jul 21), 3.7 (Aug 13) and 3.8 (Sep 2); Claude Sonnet as 5 (Jun 30) then 5.5 (Sep 28); Claude Haiku as 4.5 then 5.5 (Oct 7); Claude Opus as 4.8, 5 (Jul 23) and 5.5 (Sep 21); Grok as 4.3, 4.5, 4.6 and 4.7; DeepSeek Pro as v4 (Apr 23) then v4 (Aug 13).

## 6.  RAG And Decision Memory: Evaluation

What works.  The filings corpus is well built: section-aware chunks with a ticker, form and section header, dense retrieval fused with corpus-wide lexical recall, a cross-encoder rerank, as-of filtering, and receipts that show which chunks the prompt actually consumed.  Decisions are written to memory at decision time and re-indexed when the outcome matures.  Both teams see the same evidence, with a parity hash.  Structured scorecards (thesis, regime, sector, factor, confidence calibration, veto efficacy) reach the prompt as data, outside the text budget.

What limits learning from past recommendations.

1.  The outcome can fall off the memory.  The decision document puts `outcome` near the end and the store keeps the first 2,400 characters.  A long rationale pushes the outcome out, and because the trimmed text is unchanged the re-index after maturity is skipped as a duplicate.  The lesson the system most needs is the part most likely to be missing.
2.  No memory carries model identity, the verdict or the result as fields.  A vetoed idea, a halved trade and a full fill read alike on the analog card, and "counterexample" was keyed on a field decision documents never had.
3.  Retrieval of past cases is one blended query per run for up to six candidates, fetched before any proposal exists.  Red reviews a specific trade with analogs chosen for the whole scan.  Symbol, thesis and regime only nudge the order inside twelve fetched items; nothing filters on them.
4.  Filings queries are generic.  One fixed sentence per symbol, with no thesis, regime or catalyst terms.  Multi-query and hypothetical-answer expansion exist and are off.
5.  Budget starvation.  Held names are served first at 6,000 characters each against a 24,000 filings budget, so four held names leave nothing for the candidates actually being considered.  Red's filings pack is built once per run and can omit the symbol under review while its prompt says the slices are for this name.
6.  The scorecards say "your track record" and are the account's blend of every model.  With several models in play, a model is shown calibration feedback for other models' confidence scores.
7.  Neither schema lets a model cite evidence, so outcome credit goes to every chunk the run consumed and the usefulness signal stays coarse.
8.  Unchanged macro values are omitted from the prompt as a saving, though every call is stateless and may be a different model.
9.  Aged losing decisions are soft-archived out of retrieval, and they are the most instructive counterexamples.
10.  A replay can see the future: the decision document keeps its creation timestamp while its text later gains one-day and one-week returns.

## 7.  What This Change Does About It

See the rollout note for the full list.  In short: one class registry for every surface (Gemini Pro now holds 2.5 Pro, 3.1 Pro, Argon, Carbon and Neon; Gemini Flash holds every Flash version and Hydrogen); class statistics with 30 day, 90 day and all time windows applied to every figure, a hover breakdown of what each figure is made of, and a per-model table underneath; a permanent decision ledger (model, class, options, verdict, final status, outcome at each horizon, counterfactual result) that survives a broker disconnect; Green and Red timing, run, seat, effort and attempt written on every cost row; Model Sets per seat with Random or Favor Thin History selection and failover inside the set; OpenRouter's records copied into our own tables with a reconciliation view; the decision memory rebuilt so the verdict and outcome lead the document and every historical card is enriched at read time from the ledger.

## 8.  Recommendations Not Built Here

Ranked by expected value for decision quality.

1. **Per-trade analogs for Red.**  When Red reviews a proposal, fetch past cases filtered to that symbol, thesis and side (SQL from the ledger first, vectors second) and show Red its own class's veto record on that thesis.  This is the highest-value use of the new ledger.
2. **Class-keyed track record in the prompt.**  Give each model its own class's graded record and calibration beside the account blend, labelled as such.  Needed for calibration feedback to mean anything under Model Sets.
3. **Evidence citations.**  Add an optional list of evidence ids to both schemas.  It makes outcome credit precise, lets the usefulness ranking learn per document, and shows which retrieved text the model ignored.
4. **Thesis-aware filings queries.**  Build the query from the candidate's thesis tag, regime and catalyst; give candidates a reserved share of the filings budget ahead of held names; slice Red's pack for the symbol under review.
5. **Fixed-arm comparison.**  Rotation confounds model with market era.  Run two or three sets as fixed arms on the same candidates (shadow proposals that are graded, not traded) so classes are compared on identical inputs.  The ledger and counterfactual grading already support it.
6. **Longer horizons.**  Grade one month and three months as well as one week; real holds ran 3 to 12 days and vetoes are scored at 5.
7. **Grade the ungraded.**  Expired, withdrawn and not-placed proposals and vetoed exits never get an outcome.  They are a third of all proposals.
8. **Keep every Red review.**  A proposal reviewed twice keeps only the last reviewer.  Store each review as its own ledger event.
9. **Restate cost from OpenRouter.**  Backfill billed cost for the July estimate era and the BYOK rows from OpenRouter's per-model monthly totals, labelled as restated.
10. **Disconnect policy.**  Disconnecting a broker account deletes that account's proposals, fills, runs and audits.  The new ledger survives it; decide whether the timing audits and policy history should too.
11. **Send full macro values every call**, and exempt losing decisions from the soft archive when they serve as counterexamples.
12. **Seeded picks.**  Record the random draw so a set's selection can be replayed in an audit.
13. **iOS.**  Show Model Sets and class statistics on the phone; today the seats are read-only strings there.
14. **Re-embed decision memory once** (script included, dry run by default) so the stored vectors themselves carry the new layout.  It is a small embedding spend and waits for your go-ahead.
