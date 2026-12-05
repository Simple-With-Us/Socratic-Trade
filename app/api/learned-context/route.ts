import { listLearnedContext } from "@/lib/db";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// GET /api/learned-context — everything durably recorded for this user: silent fact-tier rows
// (auto-passed, never queued) plus any risk-tier / strategy-directive rows they approved from the
// pending queue. Read-only browse surface for the "what has the AI learned so far" list; mutation
// happens only via DELETE /api/learned-context/[id].
export async function GET(request: Request) {
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const url = new URL(request.url);
  // Only a positive integer is a page size; anything else falls back to the default,
  // and anything past 500 clamps to it.
  const rawLimit = url.searchParams.get("limit");
  const parsedLimit = rawLimit ? Number(rawLimit) : 200;
  const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 200;
  return NextResponse.json(listLearnedContext(userId, limit));
}
