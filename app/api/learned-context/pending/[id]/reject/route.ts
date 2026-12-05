import { audit, getPendingLearnedContext, setPendingLearnedContextStatus } from "@/lib/db";
import { z } from "zod";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

const IdParamsSchema = z.strictObject({ id: z.string().min(1) });

export const dynamic = "force-dynamic";

// POST /api/learned-context/pending/[id]/reject — discard a pending candidate. Nothing is applied:
// no learned_context row, no strategy-prompt change, no policy change. Ownership 404 mirrors the
// existing [id]-route pattern.
// Identity resolves outside any try: a fault here is a server fault answered as a 500, not a
// bad request carrying internal text. (ST-4727 BA-02)
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsedParams = IdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid route id." }, { status: 400 });
  }
  const { id } = parsedParams.data;
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const pending = getPendingLearnedContext(id, userId);
  if (!pending || pending.status !== "pending") {
    return new NextResponse("Pending learned-context item not found.", { status: 404 });
  }

  const updated = setPendingLearnedContextStatus(id, userId, "rejected");
  if (!updated) return new NextResponse("Pending learned-context item not found.", { status: 404 });

  audit("learned_context.reject", { userId, pendingId: id, tier: pending.riskTier, subject: pending.subject }, userId);
  return NextResponse.json({ status: "rejected" });
}
