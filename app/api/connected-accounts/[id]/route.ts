import { deleteConnectedAccount, renameConnectedAccount } from "@/lib/db";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";
import { z } from "zod";

export const dynamic = "force-dynamic";

// This route owns the PATCH envelope, so it is strict: unknown keys (e.g. a client-sent accountNumber)
// fail validation with HTTP 400 instead of being silently dropped. Only `label` is renameable.
const RenameConnectedAccountBodySchema = z.object({ label: z.string() }).strict();

const IdParamsSchema = z.strictObject({ id: z.string().min(1) });

// Both handlers resolve identity before doing anything, and both 404s are plain returns, so a
// thrown error here is always a server fault: it surfaces as a 500, never a 400 with internal
// text. (ST-4727 BA-02)

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsedParams = IdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid route id." }, { status: 400 });
  }
  const { id } = parsedParams.data;
  const userId = resolveRequestUserIdOrResponse(req);
  if (userId instanceof Response) return userId;
  const deleted = deleteConnectedAccount(id, userId);
  if (!deleted) return new NextResponse("Connected account not found.", { status: 404 });
  return NextResponse.json({ ok: true });
}

// Rename a connected account's cosmetic display label ONLY. The broker-sourced account number
// and credentials are intentionally out of reach here — this endpoint cannot mutate them.
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsedParams = IdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "bad_request", message: "Invalid route id." }, { status: 400 });
  }
  const { id } = parsedParams.data;
  const parsedBody = RenameConnectedAccountBodySchema.safeParse(await req.json().catch(() => ({})));
  if (!parsedBody.success) {
    return new NextResponse("Only a `label` string is accepted.", { status: 400 });
  }
  const userId = resolveRequestUserIdOrResponse(req);
  if (userId instanceof Response) return userId;
  try {
    const renamed = renameConnectedAccount(id, parsedBody.data.label, userId);
    if (!renamed) return new NextResponse("Connected account not found.", { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    // The store's two input refusals (empty label, over-long label) are client mistakes and
    // keep their readable 400; anything else is a server fault. (ST-4727 BA-02, review)
    if (
      error instanceof Error &&
      (error.message === "Account name cannot be empty." || error.message === "Account name is too long (max 120 characters).")
    ) {
      return new NextResponse(error.message, { status: 400 });
    }
    throw error;
  }
}
