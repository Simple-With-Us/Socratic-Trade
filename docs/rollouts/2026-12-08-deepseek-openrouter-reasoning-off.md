# 2026-12-08 [CLAUDE] DeepSeek through OpenRouter: turn reasoning off with OpenRouter's own field

## Context & Objective

Reading production with `OPS_READ_TOKEN` on December 8 showed the owner's Green set member `~deepseek/deepseek-flash-latest` failing on 7 Green calls between December 3 and 8 (against 4 answered Green calls in the last 30 days): each time it used all 4000 output tokens and returned empty content (`finish_reason=length`, audit `strategy_bull_truncated`), and the run failed over to another model.

## Changes Made

The call is made at reasoning effort "none" (DeepSeek's default tier, `normalizeReasoningEffortForModel`), and `withLlmRequestBounds` sent DeepSeek's own switch, `thinking: { type: "disabled" }`, on every route.  OpenRouter does not know that field: its unified switch is `reasoning: { effort }`, and `"none"` "disables reasoning entirely" (openrouter.ai reasoning tokens guide).  So through OpenRouter the model kept reasoning, with no reasoning headroom on the cap (effort "none" adds none), and ran out of tokens before writing any answer.  Evidence, December 8:

- OpenRouter's public model list (`GET https://openrouter.ai/api/v1/models`) for `~deepseek/deepseek-flash-latest` (served as `deepseek/deepseek-v4.1-flash-1017`): `reasoning.default_enabled: true`, `default_effort: "high"`, `mandatory: false`, `supported_efforts: ["max", "high", "low", "none"]`; `supported_parameters` lists `reasoning` and `reasoning_effort` but not `thinking`.
- The model's four answered Green calls (Dec 7 and 8) used 2,534 to 3,590 output tokens each to return zero proposals; Grok returned the same zero-proposal answer in 567.  So reasoning was on in the calls that succeeded too, and the failures were the ones whose reasoning outran the 4000-token cap.


- `src/lib/llm-request.ts`: a DeepSeek call through OpenRouter now sends `reasoning: { effort: "none" }` (with temperature, as before) or `reasoning: { effort: "high" | "max" }` (no temperature), and never `thinking` or `reasoning_effort`.  A call on DeepSeek's own endpoint keeps `thinking`.  The route rule is the one the MiniMax/Muse branch already uses: the endpoint's provider, or, when it is absent, a vendor-prefixed wire id means OpenRouter.
- `test/llm-request.test.ts`: the old test asserted the native `thinking` field for `~deepseek/deepseek-flash-latest`; it now asserts OpenRouter's field for three OpenRouter routes and the native field for native ids and for DeepSeek's own endpoint.

Files: `src/lib/llm-request.ts`, `test/llm-request.test.ts`, `STATUS.md`, this note.

## Decisions & Trade-offs

- No change to the output cap.  With reasoning off, 4000 tokens is the proposal cap every other non-reasoning call gets (Grok served the same runs in 567 tokens).
- Not changed: how rotation weighs a member that keeps failing.  The in-process failure streak (ST-4692 decision D5) did not demote DeepSeek because its failures were more than six hours apart and deploys restart the process.  The draw counts only answered calls as history by design (decision D8).  That is a separate question; this fix removes the cause of these failures.

## Verification State

- `npx vitest run test/llm-request.test.ts`: 53 passed.  `test/llm-call.test.ts`, `test/chat-openrouter-routing.test.ts`, `test/llm-reasoning.test.ts`, `test/strategy-production-shape.test.ts`: 110 passed.
- An independent adversarial review (two reviewers on this diff: wire-shape correctness, and the same bug or an old-shape test elsewhere) returned no findings.  A 400 from a refused effort fails over: `isFailoverLlmStatus` includes 400 for Green and Red.
- Full gate (`npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run build`): see the PR.

## Other Findings From The Same Production Read (Not Changed Here)

- Each run spends 6 to 13 minutes before its first model call (Dec 8 `56340838`: started 2:33 PM, market scan done 2:38 PM, first Green call 2:46 PM), and Red rejected the Dec 4 ABBV opening partly because its quotes were about 15 minutes old against a 120-second tolerance.  Worth its own look.
- The owner's sets include `muse-wonder-full-1.0-contributor`, which is reported "not available on this route" on every run.

## Next Steps & Blockers

- After deploy: `bash scripts/fetch-prod-ops-runs.sh errors --model '~deepseek/deepseek-flash-latest'` should show no new `empty_truncated_response` for Green, and the DeepSeek `llm_step` audits should end `finish_reason=stop`.
- If OpenRouter ever refuses an effort for this model (a model with mandatory reasoning refuses "none"; OpenRouter's docs do not say whether an unlisted effort such as "max" on `deepseek/deepseek-v4-pro`, whose list is `xhigh`, `high`, `none`, is mapped or refused), the HTTP 400 fails over to the next model like any other (`isFailoverLlmStatus` includes 400 for Green and Red) and the error names it.

## Zero-Code Findings

None beyond the above.
