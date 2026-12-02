import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/admin";
import { getOpenRouterSyncStatus, loadOpenRouterReconciliation, syncOpenRouterRecords } from "@/lib/openrouter-records";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";
import { z } from "zod";

export const dynamic = "force-dynamic";

// ST-4692.  Admin view of OpenRouter's own records for a user's traffic, against what this app
// recorded for the same calls.
//
//   GET   reconciliation (per model class, with the dated versions each class ran as) + the last
//         sync status.  Reads our stored copy only: it never contacts OpenRouter.
//   POST  copy the newest records from OpenRouter now, then return the same payload.
//         Body: { force?: boolean (default true), backfill?: boolean }.  `force: false` keeps the
//         six-hour guard (the page uses it to refresh a stale copy when it opens); `backfill: true`
//         restarts the month-by-month history walk.
//
// Query params (both verbs):
//   sinceDays  0 (all time), 30 or 90.  Default 30.  The reply's reconciliation.sinceDays names the
//              window it answers, so the card can drop a late answer for a window no longer chosen.
//   userId     optional; another tenant's records (admin only, like /api/admin/llm-stats).
//
// No response ever carries a key or a key hash: every note is scrubbed in openrouter-records.ts
// before it is stored or returned.  The recorded side is read in one-day slices (or from a short
// per-span cache) so a long window never holds the trading process's event loop.

const WINDOW_DAYS = new Set([0, 30, 90]);
/** The POST waits for the copy; a long history walk stops here and resumes on the next call. */
const SYNC_MAX_DURATION_MS = 45_000;

/** The only POST body this route accepts: two optional flags and nothing else.  Anything else
 *  (wrong types, extra keys) is a 400, never a silent default (Kody finding, ST-4692). */
const PostBodySchema = z.object({ force: z.boolean().optional(), backfill: z.boolean().optional() }).strict();

function windowDays(value: string | null): number {
  const parsed = value === null || value.trim() === "" ? Number.NaN : Number(value);
  return WINDOW_DAYS.has(parsed) ? parsed : 30;
}

function targetUserId(request: Request, url: URL): string | Response {
  const explicit = url.searchParams.get("userId")?.trim();
  return explicit || resolveRequestUserIdOrResponse(request);
}

async function payloadFor(userId: string, sinceDays: number) {
  const reconciliation = await loadOpenRouterReconciliation(userId, { sinceDays });
  return {
    generatedAt: new Date().toISOString(),
    userId,
    sync: getOpenRouterSyncStatus(userId),
    reconciliation
  };
}

export async function GET(request: Request) {
  const denied = requireAdmin(request);
  if (denied) return denied;

  const url = new URL(request.url);
  const userId = targetUserId(request, url);
  if (userId instanceof Response) return userId;

  return NextResponse.json(await payloadFor(userId, windowDays(url.searchParams.get("sinceDays"))));
}

export async function POST(request: Request) {
  const denied = requireAdmin(request);
  if (denied) return denied;

  const url = new URL(request.url);
  const userId = targetUserId(request, url);
  if (userId instanceof Response) return userId;

  const parsed = PostBodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid payload" }, { status: 400 });
  }
  const result = await syncOpenRouterRecords(userId, {
    force: parsed.data.force !== false,
    backfill: parsed.data.backfill === true,
    maxDurationMs: SYNC_MAX_DURATION_MS
  });

  return NextResponse.json({
    ok: result.status !== "failed",
    result,
    ...(await payloadFor(userId, windowDays(url.searchParams.get("sinceDays"))))
  });
}
