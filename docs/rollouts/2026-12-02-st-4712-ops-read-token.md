# 2026-12-02 [CLAUDE] ST-4712: OPS_READ_TOKEN set in Infisical

## Context & Objective

ST-4692 (PR #5537) made the read-only ops routes (`snapshot`, `performance`, `runs`, `llm-errors`, `model-stats`, `llm-stats`) accept `OPS_READ_TOKEN`, so an agent that only reads production never needs `OPS_DIAGNOSTIC_TOKEN`, which also opens the control routes.  The token itself was left to the owner (ST-4712).  On December 2, 2026 at about 10:05 PM the owner asked Claude to set it.

## Changes Made

- Infisical, project `socratic-trade`, environment `prod`, path `/`: new shared secret `OPS_READ_TOKEN`, 64 hexadecimal characters (32 random bytes, the same form as `OPS_DIAGNOSTIC_TOKEN`).  Written once under the owner's existing Infisical login on the fleet server.
- `docs/runbooks/ops-run-inspection.md`: the token section now says where the token is and when production accepts it.
- `STATUS.md`: this entry.
- `docs/rollouts/2026-12-02-st-4712-ops-read-token.md`: this note.

No application code changed.

## Decisions & Trade-offs

- **One copy, at the project root.**  `scripts/infisical-run.mjs` exports only `prod` at path `/` (no subfolders), so the app can only see the token there.  A second copy in another project for agents would drift on rotation, and a secret import into the root would change what production loads at boot on its pinned CLI, so neither was done.
- **No new service token.**  One write under the owner's own login, on his instruction, is a smaller footprint than minting a write-capable token for a single write.
- **The value never left one process.**  It was generated in memory, piped to the CLI on standard input (`OPS_READ_TOKEN=@/dev/stdin`), and read back in memory for an equality check.  It never appeared on a command line, on disk, in output or in a log.
- **No restart.**  Production reads Infisical when the container starts.  The token is accepted from the next deploy (any runtime merge to `main` after the weekday market-hours latch); no agent restarts production.
- **Agent read route not built.**  Only the app reads the project root, and a read token scoped to `prod:/` would expose every app secret.  How agents should read `OPS_READ_TOKEN` is the owner's choice, raised on ST-4712.

## Verification State

- Before the write, names and lengths only: `OPS_DIAGNOSTIC_TOKEN` present (64 characters) at `socratic-trade` `prod:/`, which also proved the login worked; `OPS_READ_TOKEN` absent there and in the shared project (`shared-at-ct`, checked against `QDRANT_URL` as a control).
- The write exited 0, and the CLI output did not contain the value.
- Read back in the same process: present, 64 characters, equal to the generated value.
- `prod:/` now lists 293 secrets.  The production boot log at 9:22 PM on December 2 merged 292 app secrets.
- The production boot log at 3:24 AM on December 3 merged 293 app secrets, one more than before the write.  No token, and a wrong token, were refused on `GET /api/ops/runs` (401 each) the same day.  The probe that sends the real token waited for the owner's Infisical login on the server, which had expired.
- Verified December 8, 2026 at 5:00 PM with `verify-ops-read-token.py` (Claude's scratch folder; every probe is a GET, and the token reaches curl on standard input): `GET /api/ops/runs?limit=1` with `OPS_READ_TOKEN` answered 200 (`ok: true`), `GET /api/ops/llm-stats` with it answered 200, and `GET /api/ops/account-activity` (a control-only route) refused it with 401.  No token and a wrong token were refused with 401 again.  The value was not echoed in any response, output or log.

## Next Steps & Blockers

- Done: production accepts `OPS_READ_TOKEN` on the read routes and refuses it on the control-only routes (see Verification State).
- Owner decision: how agents read the token.  Options include a scoped read-only service token for a dedicated folder (which needs the root to import that folder), a runtime secret on the agent platform, or the owner's login on the server.

## Zero-Code Findings

None beyond the above.
