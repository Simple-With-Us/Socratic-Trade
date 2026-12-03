import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth/admin";
import { getOpenRouterSyncStatus, loadOpenRouterReconciliation, syncOpenRouterRecords } from "@/lib/openrouter-records";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";

export const dynamic = "force-dynamic";

// ST-4692.  Admin view of OpenRouter's own records for a user's traffic, against what this app
// recorded for the same calls.
//
//   GET   reconciliation (per model class, with the dated versions each class ran as) + the last
//         sync status.  Reads our stored copy only: it never contacts OpenRouter.
//   POST  copy the newest records from OpenRouter now, then return the same payload.
//         Body: { force?: boolean (default true), backfill?: boolean }.  `force: false` keeps the
//         six-hour guard (the page uses it to refresh a stale copy when it opens); `backfill: true`
//         restarts the month-by-month history walk.  An empty body means {}.  Malformed JSON, a
//         value that is not an object, any other key, or a value that is not true or false is
//         refused with a 400 and one sentence, never read as a default.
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

function windowDays(value: string | null): number {
  const parsed = value === null || value.trim() === "" ? Number.NaN : Number(value);
  return WINDOW_DAYS.has(parsed) ? parsed : 30;
}

function targetUserId(request: Request, url: URL): string | Response {
  const explicit = url.searchParams.get("userId")?.trim();
  return explicit || resolveRequestUserIdOrResponse(request);
}

/** The POST body: both fields optional, nothing else allowed. */
const SyncRequestBody = z
  .object({
    force: z.boolean().optional(),
    backfill: z.boolean().optional()
  })
  .strict();

type SyncRequestBodyResult = { ok: true; value: z.infer<typeof SyncRequestBody> } | { ok: false; error: string };

const SYNC_BODY_FIELDS_SENTENCE = "The request body may carry only force and backfill, each true or false.";

/**
 * Read and check the POST body.  An empty body (no bytes, or only whitespace) is {} so a caller
 * that sends nothing keeps the defaults.  Anything else must be a JSON object with at most the two
 * boolean fields.  The error sentence never echoes the caller's text: an unknown key is answered
 * with the fields that are allowed.
 */
async function readSyncRequestBody(request: Request): Promise<SyncRequestBodyResult> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, error: "The request body could not be read." };
  }
  if (text.trim() === "") return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "The request body is not valid JSON." };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "The request body must be a JSON object with only force and backfill, each true or false." };
  }
  const checked = SyncRequestBody.safeParse(parsed);
  if (checked.success) return { ok: true, value: checked.data };
  const issue = checked.error.issues[0];
  const field = issue?.path[0];
  if (issue?.code !== "unrecognized_keys" && (field === "force" || field === "backfill")) {
    return { ok: false, error: `${field} must be true or false.` };
  }
  return { ok: false, error: SYNC_BODY_FIELDS_SENTENCE };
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

  const body = await readSyncRequestBody(request);
  if (!body.ok) return NextResponse.json({ error: body.error }, { status: 400 });
  const result = await syncOpenRouterRecords(userId, {
    force: body.value.force ?? true,
    backfill: body.value.backfill ?? false,
    maxDurationMs: SYNC_MAX_DURATION_MS
  });

  return NextResponse.json({
    ok: result.status !== "failed",
    result,
    ...(await payloadFor(userId, windowDays(url.searchParams.get("sinceDays"))))
  });
}
