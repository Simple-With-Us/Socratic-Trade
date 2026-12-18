"use client";

/** OpenRouter Reconciliation card (ST-4692).
 *
 *  OpenRouter keeps its own record of every call made with this account's key: the dated model
 *  version that served it, what it charged and how long it took.  This card puts that record next
 *  to what this app wrote down for the same calls, per model class, so a spend or call gap is
 *  visible, and it is the only place that shows which concrete dated version an alias such as
 *  `gemini-flash-latest` actually ran as.
 *
 *  The server copies OpenRouter's records into its own tables; this card reads that copy.  When
 *  the copy is older than six hours the card asks for a refresh once on open ("Sync Now" always
 *  asks).
 *
 *  Every answer names the window it is for (reconciliation.sinceDays), and the card shows figures
 *  only under the window they belong to: a slow sync or an older request that answers after the
 *  window changed never puts another window's numbers under the selected control. */

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  OpenRouterReconciliation,
  OpenRouterReconciliationClass,
  OpenRouterSyncResult,
  OpenRouterSyncStatus
} from "@/lib/openrouter-records";
import { SENTENCE_GAP } from "../../console/lib/format";
import { Btn, Card, Segmented, Tooltip } from "../../console/ui/primitives";
import { describeProbeNetworkError, describeProbeStatus, type ProbeErrorDescription } from "../lib/probe-error";

export interface ReconcilePayload {
  generatedAt: string;
  userId: string;
  sync: OpenRouterSyncStatus;
  reconciliation: OpenRouterReconciliation;
  /** Present on the response to a sync request. */
  result?: OpenRouterSyncResult;
}

const ENDPOINT = "/api/admin/openrouter-records";

// Compact labels matching the window control on the same page
// (WINDOW_OPTIONS in llm-usage-client.tsx) instead of a second style.
const WINDOW_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "30", label: "30d" },
  { value: "90", label: "90d" },
  { value: "0", label: "All time" }
];

/** Below half a hundredth of a cent a figure is a rounding remainder, not money. */
const USD_EPSILON = 0.00005;

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtUsd(usd: number): string {
  const abs = Math.abs(usd);
  if (abs === 0) return "$0.00";
  return abs < 0.01 ? `$${abs.toFixed(4)}` : `$${abs.toFixed(2)}`;
}

/** A gap keeps its sign: plus means OpenRouter has more than this app recorded. */
function fmtSignedUsd(usd: number): string {
  if (Math.abs(usd) < USD_EPSILON) return "$0.00";
  return `${usd > 0 ? "+" : "-"}${fmtUsd(usd)}`;
}

function fmtSignedInt(n: number): string {
  if (n === 0) return "0";
  return `${n > 0 ? "+" : "-"}${fmtInt(Math.abs(n))}`;
}

/** Owner-facing clock time: America/Chicago, 12-hour, no zone label. */
function fmtWhen(iso: string | null): string {
  if (!iso) return "never";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "never";
  return at.toLocaleString("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

/** A UTC calendar day ("2026-07-01") or instant as "Jul 1, 2026". */
function fmtDay(value: string | null): string {
  if (!value) return "";
  const at = new Date(value.length === 10 ? `${value}T12:00:00Z` : value);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
}

/** A month key ("2026-10") as "Oct 2026". */
function fmtMonth(month: string): string {
  const at = new Date(`${month}-15T12:00:00Z`);
  if (Number.isNaN(at.getTime())) return month;
  return at.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", year: "numeric" });
}

function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function gapColor(value: number, threshold: number): string | undefined {
  return Math.abs(value) >= threshold ? "var(--con-warn)" : undefined;
}

/** What a finished sync request did, in one or two sentences. */
export function syncSummary(result: OpenRouterSyncResult): string {
  const firstNote = result.notes[0] ? `${SENTENCE_GAP}${asSentence(result.notes[0])}` : "";
  const copied = `Copied ${fmtInt(result.dailyRows)} daily and ${fmtInt(result.hourlyRows)} hourly rows`;
  switch (result.status) {
    case "ok":
      return `${copied} from OpenRouter.`;
    case "partial":
      // Only an unfinished history walk leaves history to come; otherwise say what went wrong.
      if (!result.backfillComplete) return `${copied}; some of the history is still to come.${firstNote}`;
      if (result.failedRequests > 0) {
        return `${copied}; ${fmtInt(result.failedRequests)} of ${fmtInt(result.requests)} requests to OpenRouter failed.${firstNote}`;
      }
      return `${copied}; the sync stopped before it finished.${firstNote}`;
    case "failed":
      return `OpenRouter's records could not be read.${firstNote}`;
    case "skipped":
      return result.reason === "running"
        ? "A sync for this account is already running; its figures appear when it finishes."
        : "Already copied in the last six hours.";
    case "no-key":
      return result.missingKey === "management"
        ? "No OpenRouter management key is set, so nothing was copied."
        : "This account has no OpenRouter key of its own, so nothing was copied.";
    case "fenced":
      return "This account is being deleted, so nothing was copied.";
  }
}

/**
 * How fresh the copy is.  The table compares the daily figures through `dailyCopiedAt`, which can
 * be newer than `lastSyncAt` (every query succeeded) while an hourly query keeps failing; the
 * line then names both, so it never says nothing new was copied above a span that runs to today.
 */
function freshnessSentences(status: OpenRouterSyncStatus): string[] {
  const { lastSyncAt, dailyCopiedAt } = status;
  const dailyNewer = dailyCopiedAt !== null && (lastSyncAt === null || Date.parse(dailyCopiedAt) > Date.parse(lastSyncAt));
  if (!dailyNewer) return [lastSyncAt ? `Last synced ${fmtWhen(lastSyncAt)}.` : "The newest records have not been copied yet."];
  return [
    `Daily figures copied ${fmtWhen(dailyCopiedAt)}.`,
    lastSyncAt ? `The newest hourly figures were last fully copied ${fmtWhen(lastSyncAt)}.` : "The newest hourly figures have not been fully copied yet."
  ];
}

/**
 * The card's status line: when the copy was last good, what the last attempt did when it was
 * not good (a refused key stays visible through the six-hour guard), which months are missing
 * from the copy, and the span compared.  Pure so it is testable without rendering.
 */
export function reconcileStatusLine(status: OpenRouterSyncStatus, reconciliation: OpenRouterReconciliation | null): string {
  const keysReady = status.managementKeyConfigured && status.inferenceKeyConfigured;
  const parts: string[] = freshnessSentences(status);
  if (status.running) parts.push("A sync is running now.");
  const firstNote = status.notes[0];
  if (status.lastAttemptAt && status.lastStatus === "failed") {
    parts.push(asSentence(`The last sync (${fmtWhen(status.lastAttemptAt)}) copied nothing${firstNote ? `: ${firstNote}` : ""}`));
  } else if (status.lastAttemptAt && status.lastStatus === "partial" && firstNote) {
    parts.push(asSentence(`The last sync (${fmtWhen(status.lastAttemptAt)}) did not finish everything: ${firstNote}`));
  }
  if (status.retryMonths.length > 0) parts.push(`Not fully copied yet, asked again on the next sync: ${status.retryMonths.map(fmtMonth).join(", ")}.`);
  if (status.incompleteMonths.length > 0) parts.push(`Could not be fully copied: ${status.incompleteMonths.map(fmtMonth).join(", ")}.`);
  // The table compares daily figures only, so only a month whose daily figures are missing makes
  // its gap unreliable; a month missing only hourly timing still has a real gap.
  if (status.dailyMissingMonths.length > 0) {
    parts.push(
      `OpenRouter's daily figures for ${status.dailyMissingMonths.map(fmtMonth).join(", ")} are not in the copy, so a minus gap there may not be real.`
    );
  }
  // After a failure the line above says what happened; "still being copied" would not be true.
  if (keysReady && !status.backfillComplete && status.lastAttemptAt && status.lastStatus !== "failed") {
    parts.push("Older months are still being copied; Sync Now continues.");
  }
  if (reconciliation?.hasOpenRouterRecords && reconciliation.comparedFrom && reconciliation.comparedTo) {
    parts.push(
      reconciliation.copyOlderThanWindow
        ? `The copy reaches only ${fmtDay(reconciliation.comparedTo)}, before this window starts, so nothing is compared${keysReady ? "; Sync Now refreshes it." : "."}`
        : `Comparing ${fmtDay(reconciliation.comparedFrom)} to ${fmtDay(reconciliation.comparedTo)}.`
    );
  }
  return parts.join(SENTENCE_GAP);
}

/** The figures to show under the selected window, or null while that window's answer is on its
 *  way.  An answer always names its window, so another window's figures are never shown. */
export function reconciliationForWindow(data: ReconcilePayload | null, window: string): OpenRouterReconciliation | null {
  if (!data?.reconciliation) return null;
  return String(data.reconciliation.sinceDays) === window ? data.reconciliation : null;
}

export interface ReconcileRequestOutcome {
  payload: ReconcilePayload | null;
  /** False when the window changed, or a newer request started, before the answer came. */
  current: boolean;
}

export interface ReconcileRequester {
  /** GET (or, with init, POST) for one window.  Its answer is handed on only while it is current. */
  request(window: string, init?: RequestInit): Promise<ReconcileRequestOutcome>;
  /** Ask the server to copy OpenRouter's records now; returns what the sync did. */
  sync(force: boolean): Promise<OpenRouterSyncResult | null>;
}

/**
 * The card's requests, kept out of the component so the ordering rules are testable: an answer
 * (or an error) is handed on only when no newer request has started and its window is still the
 * one selected, and a request for the selected window clears the error of an earlier one when it
 * starts.  A sync answers for the window it started on; when the window has moved on since, its
 * result is still reported but its figures are not shown, and the selected window is read again
 * instead.
 */
export function createReconcileRequester(deps: {
  fetcher: (input: string, init?: RequestInit) => Promise<Response>;
  currentWindow: () => string;
  onData: (payload: ReconcilePayload) => void;
  onError: (error: ProbeErrorDescription | null) => void;
}): ReconcileRequester {
  let generation = 0;

  async function request(window: string, init?: RequestInit): Promise<ReconcileRequestOutcome> {
    generation += 1;
    const ticket = generation;
    const isCurrent = () => ticket === generation && deps.currentWindow() === window;
    // An error on screen belongs to an earlier request; until this one answers the card shows
    // Loading (or this window's figures), never that error under the selected control.
    if (isCurrent()) deps.onError(null);
    try {
      const res = await deps.fetcher(`${ENDPOINT}?sinceDays=${encodeURIComponent(window)}`, { cache: "no-store", ...init });
      if (!res.ok) {
        if (isCurrent()) deps.onError(describeProbeStatus(res.status, "operator"));
        return { payload: null, current: isCurrent() };
      }
      const payload = (await res.json()) as ReconcilePayload;
      if (!isCurrent()) return { payload, current: false };
      deps.onError(null);
      deps.onData(payload);
      return { payload, current: true };
    } catch {
      if (isCurrent()) deps.onError(describeProbeNetworkError());
      return { payload: null, current: isCurrent() };
    }
  }

  async function sync(force: boolean): Promise<OpenRouterSyncResult | null> {
    const outcome = await request(deps.currentWindow(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force })
    });
    // The copy is newer now: read the window that is selected, rather than show the old one.
    if (outcome.payload && !outcome.current) await request(deps.currentWindow());
    return outcome.payload?.result ?? null;
  }

  return { request, sync };
}

/** Hover content of a class: the dated versions OpenRouter served and the ids this app recorded. */
export function ClassComposition({ row }: { row: OpenRouterReconciliationClass }) {
  return (
    <div className="space-y-2 text-left">
      {row.versions.length > 0 && (
        <div>
          <div className="font-semibold">Ran As (OpenRouter)</div>
          {row.versions.map((version) => (
            <div key={version.modelPermaslug} className="con-mono">
              {version.modelPermaslug} · {fmtInt(version.requests)} requests · {fmtUsd(version.usd)} · {fmtDay(version.firstDate)}
              {version.lastDate !== version.firstDate ? ` to ${fmtDay(version.lastDate)}` : ""}
            </div>
          ))}
        </div>
      )}
      {row.recordedModels.length > 0 && (
        <div>
          <div className="font-semibold">Recorded As (This App)</div>
          {row.recordedModels.map((model) => (
            <div key={model.model} className="con-mono">
              {model.model} · {fmtInt(model.calls)} calls · {fmtUsd(model.usd)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const SUBLINE = "text-[length:var(--con-fs-xs)] font-normal text-[color:var(--con-faint)]";

/** The money cells, each with the part a reader must not mistake for something else beneath. */
function UsdCells({
  openRouterUsd,
  openRouterByokUsd,
  recordedUsd,
  recordedEstimatedUsd,
  strong
}: {
  openRouterUsd: number;
  openRouterByokUsd: number;
  recordedUsd: number;
  recordedEstimatedUsd: number;
  strong?: boolean;
}) {
  const weight = strong ? "num font-semibold" : "num";
  return (
    <>
      <td className={weight}>
        <div>{fmtUsd(openRouterUsd)}</div>
        {openRouterByokUsd >= USD_EPSILON && <div className={SUBLINE}>{fmtUsd(openRouterByokUsd)} own key</div>}
      </td>
      <td className={weight}>
        <div>{fmtUsd(recordedUsd)}</div>
        {recordedEstimatedUsd >= USD_EPSILON && <div className={SUBLINE}>{fmtUsd(recordedEstimatedUsd)} estimated</div>}
      </td>
    </>
  );
}

export function ReconcileTable({ reconciliation }: { reconciliation: OpenRouterReconciliation }) {
  const { classes, totals } = reconciliation;
  if (reconciliation.copyOlderThanWindow) {
    return (
      <div className="py-8 text-center text-[length:var(--con-fs-sm)] text-[color:var(--con-muted)]">
        Nothing to compare: the copy of OpenRouter&rsquo;s records ends before this window starts.
      </div>
    );
  }
  if (classes.length === 0) {
    return (
      <div className="py-8 text-center text-[length:var(--con-fs-sm)] text-[color:var(--con-muted)]">
        No OpenRouter traffic in this window.
      </div>
    );
  }
  return (
    <div className="overflow-x-auto rounded-[var(--con-radius-sm)] border border-[color:var(--con-line)]">
      <table className="con-table">
        <thead>
          <tr>
            <th scope="col">Class</th>
            <th scope="col" className="num">OpenRouter Requests</th>
            <th scope="col" className="num">Recorded Calls</th>
            <th scope="col" className="num">OpenRouter USD</th>
            <th scope="col" className="num">Recorded USD</th>
            <th scope="col" className="num">Gap</th>
          </tr>
        </thead>
        <tbody>
          {classes.map((row) => (
            <tr key={row.classId}>
              <td>
                <Tooltip content={<ClassComposition row={row} />} align="left">
                  <span className="font-medium text-[color:var(--con-fg)]">{row.classLabel}</span>
                </Tooltip>
                <div className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                  {row.versions.length === 0
                    ? "not in OpenRouter's records"
                    : `${row.versions.length} dated version${row.versions.length === 1 ? "" : "s"}`}
                </div>
              </td>
              <td className="num">{fmtInt(row.openRouterRequests)}</td>
              <td className="num">{fmtInt(row.recordedCalls)}</td>
              <UsdCells
                openRouterUsd={row.openRouterUsd}
                openRouterByokUsd={row.openRouterByokUsd}
                recordedUsd={row.recordedUsd}
                recordedEstimatedUsd={row.recordedEstimatedUsd}
              />
              <td className="num">
                <div style={{ color: gapColor(row.usdGap, 0.01) }}>{fmtSignedUsd(row.usdGap)}</div>
                <div className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                  {fmtSignedInt(row.requestGap)} request{Math.abs(row.requestGap) === 1 ? "" : "s"}
                </div>
              </td>
            </tr>
          ))}
          <tr>
            <td className="font-semibold">All Classes</td>
            <td className="num font-semibold">{fmtInt(totals.openRouterRequests)}</td>
            <td className="num font-semibold">{fmtInt(totals.recordedCalls)}</td>
            <UsdCells
              openRouterUsd={totals.openRouterUsd}
              openRouterByokUsd={totals.openRouterByokUsd}
              recordedUsd={totals.recordedUsd}
              recordedEstimatedUsd={totals.recordedEstimatedUsd}
              strong
            />
            <td className="num font-semibold">
              <div style={{ color: gapColor(totals.usdGap, 0.01) }}>{fmtSignedUsd(totals.usdGap)}</div>
              <div className={SUBLINE}>
                {fmtSignedInt(totals.requestGap)} request{Math.abs(totals.requestGap) === 1 ? "" : "s"}
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/** What the figures are, so an estimate is never read as a billing difference. */
export const RECONCILE_FOOTNOTE = [
  "OpenRouter figures are OpenRouter's own record of calls made with this account's key; the part billed through the account's own provider key (BYOK) is shown beneath as own key.",
  "Recorded figures are this app's ledger of calls sent through OpenRouter, including embedding and rerank calls.",
  "Recorded USD is the amount returned with each call where the ledger has one, and a price-table estimate otherwise (older ledger rows and every embedding and rerank call); the estimated part is shown beneath, and a gap on an estimate is not a billing difference.",
  "A plus gap means OpenRouter counted or charged more than was recorded here; a minus gap means the reverse.",
  "Hover a class to see the dated model versions it ran as."
].join(SENTENCE_GAP);

export function OpenRouterReconcile() {
  const [days, setDays] = useState("30");
  const [data, setData] = useState<ReconcilePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<ProbeErrorDescription | null>(null);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  // One automatic refresh per page open; "Sync Now" is always available after that.
  const autoSynced = useRef(false);
  // The window the control shows right now: a late answer for any other window is dropped.
  const windowRef = useRef(days);
  // Made on first use from an effect or a click, never during render (it reads windowRef later).
  const requesterRef = useRef<ReconcileRequester | null>(null);
  const requester = useCallback((): ReconcileRequester => {
    if (!requesterRef.current) {
      requesterRef.current = createReconcileRequester({
        fetcher: (input, init) => fetch(input, init),
        currentWindow: () => windowRef.current,
        onData: setData,
        onError: setError
      });
    }
    return requesterRef.current;
  }, []);

  const runSync = useCallback(
    async (force: boolean) => {
      setSyncing(true);
      try {
        const result = await requester().sync(force);
        // An automatic refresh that found nothing to do stays quiet.
        if (result && (force || result.status !== "skipped")) setSyncMessage(syncSummary(result));
      } finally {
        setSyncing(false);
      }
    },
    [requester]
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      // chooseWindow already set it; set again where the request starts, so the answer to this
      // request can never be dropped as "another window's" whatever path changed the window.
      windowRef.current = days;
      const { payload } = await requester().request(days);
      if (cancelled) return;
      setLoading(false);
      if (payload?.sync.due && !autoSynced.current) {
        autoSynced.current = true;
        await runSync(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [days, requester, runSync]);

  const chooseWindow = (value: string) => {
    windowRef.current = value;
    // The previous window's error is not this window's: Loading shows until its own answer.
    setError(null);
    setDays(value);
  };

  const status = data?.sync;
  const hasRecords = Boolean(data?.reconciliation?.hasOpenRouterRecords);
  // Only the figures of the window the control shows; until they arrive the card says it is loading.
  const reconciliation = reconciliationForWindow(data, days);
  const keysReady = Boolean(status?.managementKeyConfigured && status.inferenceKeyConfigured);

  return (
    <Card
      title="OpenRouter Reconciliation"
      stackAction
      action={
        <div className="flex flex-wrap items-center gap-2">
          <Segmented value={days} onChange={chooseWindow} ariaLabel="Reconciliation window" options={WINDOW_OPTIONS} />
          <Btn variant="outline" size="sm" onClick={() => void runSync(true)} disabled={syncing || loading || !keysReady}>
            {syncing ? "Syncing…" : "Sync Now"}
          </Btn>
        </div>
      }
    >
      <div className="space-y-3">
        {error && (
          <div
            className="rounded-[var(--con-radius-sm)] border border-[color:var(--con-neg-border)] bg-[color:var(--con-neg-soft)] p-3 text-[length:var(--con-fs-sm)] text-[color:var(--con-neg)]"
            title={error.rawLabel}
          >
            {error.message}
          </div>
        )}

        {!reconciliation && !error && (
          <div className="py-8 text-center text-[length:var(--con-fs-sm)] text-[color:var(--con-muted)]">Loading…</div>
        )}

        {status && !status.managementKeyConfigured && (
          <div className="con-tile text-[length:var(--con-fs-sm)] leading-relaxed text-[color:var(--con-muted)]">
            No OpenRouter management key is set, so OpenRouter&rsquo;s own records cannot be read.{SENTENCE_GAP}Add one in the
            secrets manager as <code>OPENROUTER_MANAGEMENT_KEY</code> and this card fills in on the next sync.
            {hasRecords ? `${SENTENCE_GAP}The figures below are from the last copy.` : ""}
          </div>
        )}

        {status && status.managementKeyConfigured && !status.inferenceKeyConfigured && (
          <div className="con-tile text-[length:var(--con-fs-sm)] leading-relaxed text-[color:var(--con-muted)]">
            This account has no OpenRouter key of its own, so there is nothing new to compare.
            {hasRecords ? `${SENTENCE_GAP}The figures below are from the last copy.` : ""}
          </div>
        )}

        {status && (
          <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]">{reconcileStatusLine(status, reconciliation)}</p>
        )}

        {syncMessage && (
          <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]" role="status">
            {syncMessage}
          </p>
        )}

        {reconciliation &&
          (reconciliation.hasOpenRouterRecords ? (
            <ReconcileTable reconciliation={reconciliation} />
          ) : (
            keysReady && (
              <div className="py-8 text-center text-[length:var(--con-fs-sm)] text-[color:var(--con-muted)]">
                {syncing ? "Copying OpenRouter's records…" : "No OpenRouter records have been copied yet."}
              </div>
            )
          ))}

        {reconciliation?.hasOpenRouterRecords && (
          <p className="text-[length:var(--con-fs-xs)] leading-relaxed text-[color:var(--con-faint)]">{RECONCILE_FOOTNOTE}</p>
        )}
      </div>
    </Card>
  );
}
