import { setActiveConnectedAccount } from "@/lib/db";
import { z } from "zod";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

const IdParamsSchema = z.strictObject({ id: z.string().min(1) });

export const dynamic = "force-dynamic";

const ACCOUNT_NOT_FOUND = "Connected account not found.";
const ACCOUNT_DRAINING_PREFIX = "This account is disconnected and being wound down";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsedParams = IdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid route id." }, { status: 400 });
  }
  const { id } = parsedParams.data;
  // Identity resolves outside any try: a fault here is a server fault answered as a 500,
  // not a bad request carrying internal text. (ST-4727 BA-02)
  const userId = resolveRequestUserIdOrResponse(req);
  if (userId instanceof Response) return userId;
  try {
    setActiveConnectedAccount(id, userId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    // Only the two known refusals keep their client-facing codes: 404 for an unknown (or
    // another user's) account, matching DELETE/PATCH above, and 409 for the draining guard.
    // Anything else is a server fault and surfaces as a 500. (ST-4727 BA-02, review)
    if (error instanceof Error && error.message === ACCOUNT_NOT_FOUND) {
      return new NextResponse(ACCOUNT_NOT_FOUND, { status: 404 });
    }
    if (error instanceof Error && error.message.startsWith(ACCOUNT_DRAINING_PREFIX)) {
      return new NextResponse(error.message, { status: 409 });
    }
    throw error;
  }
}
