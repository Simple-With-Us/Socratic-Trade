import { setActiveConnectedAccount } from "@/lib/db";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Identity resolves outside any try: a fault here is a server fault answered as a 500,
  // not a bad request carrying internal text. (ST-4727 BA-02)
  const userId = resolveRequestUserIdOrResponse(req);
  if (userId instanceof Response) return userId;
  setActiveConnectedAccount(id, userId);
  return NextResponse.json({ ok: true });
}
