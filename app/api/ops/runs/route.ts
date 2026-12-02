import { authorizeOpsReadRequest } from "@/lib/ops-auth";
import { getOrBuildOpsRunDetail, getOrBuildOpsRunsList, parseOpsRunsQuery } from "@/lib/ops-runs";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Token-gated, read-only strategy run inspection for agents (ST-4692).  Read token
 * (`OPS_READ_TOKEN`) or the diagnostic token (`OPS_DIAGNOSTIC_TOKEN`), passed as `x-ops-token` or
 * `Authorization: Bearer`.  GET only.  Payloads are built in `src/lib/ops-runs.ts`.
 *
 * List mode (no `runId`): `userId`, `account` (connected account id or label), `status` (comma
 * list of strategy_runs statuses), `origin`, `since` / `until` (ISO; default the last 48 hours; the
 * span is capped at 31 days), `limit` (1-100, default 20).  Newest first.  Each run carries its
 * proposal counts, the Green and Red LLM summary, cost from llm_usage, the last LLM step reached
 * and the first error.
 *
 * Detail mode (`runId=<id>`; other filters ignored): the run plus its timeline (run-scoped audits,
 * projected and redacted), llmCalls, proposals with their Red verdicts and holds, and `errors`, the
 * flat list of every error message the run recorded (read it first).
 *
 * Cached in process for 30 s per parameter set (a finished run's detail for 5 minutes).
 */
export async function GET(request: Request) {
  if (!authorizeOpsReadRequest(request)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized. Pass OPS_READ_TOKEN or OPS_DIAGNOSTIC_TOKEN as x-ops-token or Authorization: Bearer." },
      { status: 401 }
    );
  }

  const parsed = parseOpsRunsQuery(new URL(request.url).searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  }

  if (parsed.value.mode === "detail") {
    const { value: result, meta } = await getOrBuildOpsRunDetail(parsed.value.runId);
    if (!result.ok) {
      return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    }
    return NextResponse.json({ ok: true, ...result.payload, buildMeta: meta });
  }

  const { value: result, meta } = await getOrBuildOpsRunsList(parsed.value);
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  }
  return NextResponse.json({ ok: true, ...result.payload, buildMeta: meta });
}
