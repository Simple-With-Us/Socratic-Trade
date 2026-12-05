import { listLearnedContext } from "@/lib/db";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";
import { z } from "zod";

export const dynamic = "force-dynamic";

// Strict query boundary: an unknown key or an unusable limit is a client mistake and is
// answered 400 rather than silently falling back to a default page. (review, ST-4727)
const LearnedContextQuerySchema = z.strictObject({
  limit: z.coerce.number().int().positive().max(500).optional()
});

// GET /api/learned-context — everything durably recorded for this user: silent fact-tier rows
// (auto-passed, never queued) plus any risk-tier / strategy-directive rows they approved from the
// pending queue. Read-only browse surface for the "what has the AI learned so far" list; mutation
// happens only via DELETE /api/learned-context/[id].
export async function GET(request: Request) {
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const url = new URL(request.url);
  const parsedQuery = LearnedContextQuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!parsedQuery.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid query." }, { status: 400 });
  }
  const limit = parsedQuery.data.limit ?? 200;
  return NextResponse.json(listLearnedContext(userId, limit));
}
