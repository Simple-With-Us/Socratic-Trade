# A spent OpenRouter key limit is no longer reported as an access problem (2026-12-29)

## Symptom
PagerDuty #811.  The OpenRouter key reached its per-key daily limit and OpenRouter answered 403
"Key limit exceeded (daily limit)".  The app said the key had no access to the model or region.

## Change
`humanizeLlmError` recognizes that reply before its generic 403 branch and says which limit was
reached.  The provider detail is still appended.

## Not changed
The limit itself, run-failure counting, the auto-halt, provider and model cooldowns, and retries.
A limit reply still cools the model slug like other 403s;  that is left for a separate decision.

## Verify
`test/llm-errors.test.ts`.
