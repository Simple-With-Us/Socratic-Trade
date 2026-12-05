"use client";

// Admin transcript view: the chat conversation with the MODEL that produced each assistant reply
// (chat_turns.model). Reads GET /api/admin/transcript — the requireAdmin-gated, cross-user read —
// in chronological order.
//
// This deliberately does NOT read /api/chat-history. That endpoint is the per-caller Coach history
// shared with the console assistant and iOS, so it only ever returned the viewing admin's own turns
// instead of the cross-user record this page shows. Each turn now carries its userId so a turn from
// another account is attributable rather than silently blended in.

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Btn, Card } from "../../console/ui/primitives";
import { StatusNotice } from "../ui/status-notice";
import { Markdown } from "./markdown";
import {
  DEFAULT_TURN_WINDOW,
  MAX_TURN_WINDOW,
  describeLongTurn,
  transcriptLimitNotice,
  turnTextTruncated
} from "./long-turn";
import { describeProbeNetworkError, describeProbeStatus, type ProbeErrorDescription } from "../lib/probe-error";

// ST-4724 review: the route's JSON is boundary data, so the page reads only
// values a schema checked. The keys mirror app/api/admin/transcript/route.ts ->
// listAllTurns' rows (mapChatTurn). Unknown server-owned keys are stripped, so
// a field the server adds later never flips the panel to its error state;
// every declared field is still required and type-checked.
export const TranscriptTurnSchema = z.object({
  id: z.string(),
  userId: z.string(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  citations: z.array(z.string()),
  intent: z.string().nullable(),
  redacted: z.boolean(),
  model: z.string().nullable(),
  clientTurnId: z.string().nullable(),
  connectedAccountId: z.string().nullable(),
  createdAt: z.string()
});

export type Turn = z.infer<typeof TranscriptTurnSchema>;

export const TranscriptResponseSchema = z.object({ turns: z.array(TranscriptTurnSchema) });

/** A reply outside the schema is a server-side fault, not a connection failure. */
const UNEXPECTED_REPLY_ERROR: ProbeErrorDescription = {
  rawLabel: "unexpected reply",
  message: "The server's reply was not in the expected shape.\u00A0 Try refreshing.",
  shortMessage: "Unexpected reply"
};

export function TranscriptClient() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ProbeErrorDescription | null>(null);
  const [limit, setLimit] = useState(DEFAULT_TURN_WINDOW);
  // The newest request wins: a slower older reply must never overwrite newer
  // state, and the window only moves when its own reply is the one applied.
  const loadSeqRef = useRef(0);
  // Read by load's default argument so its identity never changes with the
  // window and the mount effect below runs exactly once.
  const limitRef = useRef(DEFAULT_TURN_WINDOW);

  const load = useCallback(async (nextLimit: number = limitRef.current) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/transcript?limit=${nextLimit}`);
      if (seq !== loadSeqRef.current) return;
      if (!res.ok) {
        setError(describeProbeStatus(res.status));
        return;
      }
      const parsed = TranscriptResponseSchema.safeParse(await res.json());
      if (seq !== loadSeqRef.current) return;
      if (!parsed.success) {
        setError(UNEXPECTED_REPLY_ERROR);
        return;
      }
      setTurns(parsed.data.turns);
      limitRef.current = nextLimit;
      setLimit(nextLimit);
    } catch {
      if (seq !== loadSeqRef.current) return;
      setError(describeProbeNetworkError());
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">Chat Transcript</h1>
          {/* ST-4724: this page fetches a window, not the whole conversation;
              the copy states the window instead of claiming every turn. */}
          <p className="mt-1 text-[length:var(--con-fs-sm)] text-[color:var(--con-muted)]">
            The newest {limit} turns, with the model that produced each assistant reply.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          {!loading && !error && turns.length >= limit && limit < MAX_TURN_WINDOW && (
            <Btn variant="outline" size="sm" onClick={() => void load(MAX_TURN_WINDOW)}>
              Load 500
            </Btn>
          )}
          <Btn variant="outline" size="sm" onClick={() => void load()}>
            Refresh
          </Btn>
        </div>
      </div>

      {loading && <p className="text-[length:var(--con-fs-sm)] text-[color:var(--con-muted)]">Loading…</p>}
      {!loading && !error && turns.length >= limit && (
        <StatusNotice tone="info" title="Transcript Window">
          {transcriptLimitNotice(turns.length, limit)}
        </StatusNotice>
      )}
      {error && (
        <p className="text-[length:var(--con-fs-sm)] text-[color:var(--con-neg)]" title={error.rawLabel}>
          {error.message}
        </p>
      )}
      {!loading && !error && turns.length === 0 && (
        <p className="text-[length:var(--con-fs-sm)] text-[color:var(--con-muted)]">No chat turns yet.</p>
      )}

      <div className="space-y-3">
        {turns.map((t) => {
          const long = describeLongTurn(t.text);
          const body =
            t.role === "assistant" ? (
              <Markdown>{t.text}</Markdown>
            ) : (
              <p className="whitespace-pre-wrap text-[length:var(--con-fs-sm)]">{t.text}</p>
            );
          return (
            <Card key={t.id}>
              {/* Metadata header stays OUTSIDE the disclosure: who spoke, which model,
                  intent, redaction, and when are what you scan an audit view for, and they
                  must stay readable whether or not the body is collapsed. */}
              <div className="mb-1 flex flex-wrap items-center gap-2 text-[length:var(--con-fs-xs)]">
                {/* Display label only — the persisted role stays "assistant"; the product
                    calls this voice the Coach everywhere else. The user side reads "User", not
                    "You": this view spans every account, so a turn here need not be the viewer's. */}
                <span className={t.role === "assistant" ? "font-medium text-[color:var(--con-accent)]" : "font-medium text-[color:var(--con-fg)]"}>
                  {t.role === "assistant" ? "Coach" : "User"}
                </span>
                <span className="con-chip con-mono" title="Account this turn belongs to">{t.userId}</span>
                {t.role === "assistant" && (
                  <span className="con-chip con-mono">{t.model ?? "—"}</span>
                )}
                {/* ST-4724: a turn at the storage cap had its text cut, so say so
                    instead of letting a mid-sentence end read as complete. */}
                {turnTextTruncated(t.text) && (
                  <span className="con-chip con-mono" title="Stored text was cut at the 4000-character cap">
                    Truncated
                  </span>
                )}
                {t.intent && <span className="text-[color:var(--con-muted)]">· {t.intent}</span>}
                {t.redacted && <span className="text-[color:var(--con-neg)]">· redacted</span>}
                <span className="ml-auto text-[color:var(--con-faint)]">{new Date(t.createdAt).toLocaleString(undefined, { timeZone: "America/Chicago" })}</span>
              </div>
              {long.collapse ? (
                <details className="con-disclosure">
                  <summary className="flex items-center gap-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]">
                    <span className="con-disclosure-label" />
                    <span>{long.label}</span>
                  </summary>
                  <div className="mt-2">{body}</div>
                </details>
              ) : (
                body
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}
