import { listPendingLearnedContext } from "@/lib/db";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// GET /api/learned-context/pending — list this user's pending risk-tier confirmation queue.
export async function GET(request: Request) {
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const url = new URL(request.url);
  // Only a positive integer is a page size; anything else falls back to the default,
  // and anything past 500 clamps to it.
  const rawLimit = url.searchParams.get("limit");
  const parsedLimit = rawLimit ? Number(rawLimit) : 200;
  const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 200;
  return NextResponse.json(listPendingLearnedContext(userId, "pending", limit));
}
