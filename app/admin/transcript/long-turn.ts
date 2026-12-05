/** When a transcript turn is long enough to be worth collapsing.
 *
 *  /admin/transcript is a read-the-whole-conversation audit view: it fetches the
 *  newest turns across every account (200 by default, raisable to the
 *  MAX_ADMIN_TURNS cap of 500 in src/lib/chat-history.ts) and renders every one
 *  fully expanded. That is the right default — putting a click in front of each
 *  turn would defeat the purpose of the page — so the threshold is deliberately
 *  set near the per-turn ceiling rather than at some "typical reply" length.
 *  `sanitizeTranscriptText` truncates each stored turn at 4000 characters, so
 *  this only ever catches the handful of near-maximum walls of text that make
 *  the page an unbounded scroll, and leaves ordinary substantive replies open
 *  where you can read them.
 */
export const LONG_TURN_CHARS = 2000;

export interface LongTurnPresentation {
  /** Render the body inside a <details> instead of inline. */
  collapse: boolean;
  /** Summary text when collapsed. Structured (a length), NOT an excerpt: an
   *  excerpt of markdown source would put the same raw `**`/`###` noise into the
   *  summary that we render properly in the body. */
  label: string;
}

export function describeLongTurn(text: string): LongTurnPresentation {
  return {
    collapse: text.length > LONG_TURN_CHARS,
    label: `Long reply · ${text.length.toLocaleString("en-US")} characters`
  };
}

/** ST-4724: the window the transcript page asks for by default, and the widest
 *  window the server accepts (MAX_ADMIN_TURNS in src/lib/chat-history.ts). The
 *  page used to fetch 200 while its copy said "Every chat turn". */
export const DEFAULT_TURN_WINDOW = 200;
export const MAX_TURN_WINDOW = 500;

/** A stored turn can never be longer than `sanitizeTranscriptText`'s cap, so a
 *  turn at the cap is one whose text was cut mid-sentence. */
export const TURN_TEXT_CAP_CHARS = 4000;

export function turnTextTruncated(text: string): boolean {
  return text.length >= TURN_TEXT_CAP_CHARS;
}

/** What the page says when it filled its window, so older turns may exist that
 *  the page is not showing. Null when the window holds the whole conversation. */
export function transcriptLimitNotice(turnCount: number, limit: number): string | null {
  if (turnCount < limit) return null;
  const next =
    limit < MAX_TURN_WINDOW
      ? `\u00A0 Load ${MAX_TURN_WINDOW} to widen the window.`
      : `\u00A0 ${MAX_TURN_WINDOW} turns is the widest window.`;
  return `Older turns are not shown.${next}`;
}
