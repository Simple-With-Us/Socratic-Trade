import { applyProfileToAccount } from "@/lib/db";
import { z } from "zod";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

const IdParamsSchema = z.strictObject({ id: z.string().min(1) });

const CopyBodySchema = z.object({ connectedAccountId: z.string() }).strict();

export const dynamic = "force-dynamic";

const PROFILE_NOT_FOUND = "Strategy profile not found.";
const ACCOUNT_NOT_FOUND = "Connected account not found for this user.";

// Copy a saved library strategy into a CHOSEN connected account's live state.
// Body: { connectedAccountId: string }. Unlike activate (which targets the active account and
// flips the library active flag), this only writes the target account's live row — and never
// changes that account's run-state.
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const parsedParams = IdParamsSchema.safeParse(await context.params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid route id." }, { status: 400 });
  }
  const { id } = parsedParams.data;
  // Identity resolves outside any try: a fault here is a server fault answered as a 500,
  // not a bad request carrying internal text. (ST-4727 BA-02)
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  // Strict body boundary: a non-string account id or an unknown key is a client mistake
  // answered 400 instead of escaping as a 500. (review, ST-4727)
  const parsedBody = CopyBodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsedBody.success) {
    return new NextResponse("connectedAccountId is required.", { status: 400 });
  }
  const connectedAccountId = parsedBody.data.connectedAccountId.trim();
  if (!connectedAccountId) {
    return new NextResponse("connectedAccountId is required.", { status: 400 });
  }
  try {
    return NextResponse.json(applyProfileToAccount(id, connectedAccountId, userId));
  } catch (error) {
    // Only the two expected client errors are answered here: a stale profile id or a removed
    // connected account keeps its readable 404 (matching activate and PUT/DELETE
    // /api/profiles/[id]). Database and other server faults propagate as a 500 without
    // echoing internal text. (ST-4727 BA-02, review fix)
    if (error instanceof Error && (error.message === PROFILE_NOT_FOUND || error.message === ACCOUNT_NOT_FOUND)) {
      return new NextResponse(error.message, { status: 404 });
    }
    throw error;
  }
}
