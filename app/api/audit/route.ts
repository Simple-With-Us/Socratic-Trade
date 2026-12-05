import { listAudit } from "@/lib/db";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// A page of audit rows with full payloads is heavy, so the page cap matches the default:
// a caller that needs more walks `since` rather than pulling one huge page.
const AUDIT_PAGE_MAX = 200;
// Caps the SQL `IN (...)` list so a caller cannot ask for an arbitrary number of kinds.
const AUDIT_KIND_MAX = 25;

export async function GET(request: Request) {
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const url = new URL(request.url);
  // kind is a comma-separated allowlist applied in SQL before LIMIT, so a search for a rare
  // kind finds it even when it is outside the newest page.
  const kinds = url.searchParams.get("kind")?.split(",").map((kind) => kind.trim()).filter(Boolean);
  if (kinds && kinds.length > AUDIT_KIND_MAX) {
    return NextResponse.json(
      { error: "bad_request", message: `At most ${AUDIT_KIND_MAX} kind filters are allowed.` },
      { status: 400 }
    );
  }
  // Only a positive integer is a page size; anything else falls back to the default,
  // and anything past the cap clamps to it.
  const rawLimit = url.searchParams.get("limit");
  const parsedLimit = rawLimit ? Number(rawLimit) : 200;
  const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, AUDIT_PAGE_MAX) : 200;
  const since = url.searchParams.get("since")?.trim() || undefined;
  const kindFilter = {
    ...(kinds && kinds.length > 0 ? { onlyKinds: kinds } : {}),
    ...(since ? { sinceCreatedAt: since } : {})
  };
  return NextResponse.json(listAudit(limit, userId, undefined, false, kindFilter));
}
