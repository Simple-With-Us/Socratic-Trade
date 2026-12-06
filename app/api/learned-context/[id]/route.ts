import { audit, deleteLearnedContext } from "@/lib/db";
import { z } from "zod";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

const IdParamsSchema = z.strictObject({ id: z.string().min(1) });

export const dynamic = "force-dynamic";

// DELETE /api/learned-context/[id] — erase a durably-recorded learned-context row (fact-tier or an
// approved risk/strategy-directive row). Ownership is enforced inside deleteLearnedContext itself
// (DELETE ... WHERE id = ? AND user_id = ?), so a foreign or missing id is indistinguishable from a
// 404 here — never leaks whether the row exists under another user.
// Identity resolves outside any try: a fault here is a server fault answered as a 500, not a
// bad request carrying internal text. (ST-4727 BA-02)
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsedParams = IdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid route id." }, { status: 400 });
  }
  const { id } = parsedParams.data;
  const userId = resolveRequestUserIdOrResponse(request);
  if (userId instanceof Response) return userId;
  const deleted = deleteLearnedContext(id, userId);
  if (!deleted) return new NextResponse("Learned-context item not found.", { status: 404 });

  audit("learned_context.delete", { userId, id }, userId);
  return NextResponse.json({ status: "deleted" });
}
