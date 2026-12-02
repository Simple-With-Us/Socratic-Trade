import { authorizeOpsReadRequest } from "@/lib/ops-auth";
import { getOrBuildOpsLlmErrors, parseOpsLlmErrorsQuery } from "@/lib/ops-runs";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Token-gated, read-only list of every LLM failure in a window, grouped (ST-4692).  Read token
 * (`OPS_READ_TOKEN`) or the diagnostic token (`OPS_DIAGNOSTIC_TOKEN`), passed as `x-ops-token` or
 * `Authorization: Bearer`.  GET only.
 *
 * Query: `since` (default 24 hours ago), `until` (default now; the span is capped at 31 days),
 * `userId`, `context` (strategy, red-team, rag-hyde, outcome-postmortem, ...; `green` / `red` match
 * a seat), `model`, `kind` (an audit kind or an error kind such as malformed_response or billing).
 *
 * Sources: the failure audit kinds (OPS_LLM_ERROR_AUDIT_SOURCES in src/lib/ops-runs.ts) and
 * llm_usage rows whose status is error, timeout or canceled.  Groups are keyed by (context, model,
 * error kind, HTTP status) with counts, first and last time, up to 5 sample run ids and up to 5
 * distinct latest messages (redacted, capped).  At most 20,000 rows are examined in all (`rowsRead`
 * counts every row examined, failure or not), shared so the rare kinds are read before the
 * per-call receipts; `truncated` is true when a source was cut, and `truncatedSources` names each
 * one.  Cached in process for 30 s per parameter set.
 */
export async function GET(request: Request) {
  if (!authorizeOpsReadRequest(request)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized. Pass OPS_READ_TOKEN or OPS_DIAGNOSTIC_TOKEN as x-ops-token or Authorization: Bearer." },
      { status: 401 }
    );
  }

  const parsed = parseOpsLlmErrorsQuery(new URL(request.url).searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  }

  const { value: result, meta } = await getOrBuildOpsLlmErrors(parsed.value);
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  }
  return NextResponse.json({ ok: true, ...result.payload, buildMeta: meta });
}
