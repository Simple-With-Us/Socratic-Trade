// ST-4692: the OpenRouter Reconciliation card on the admin LLM usage page.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ClassComposition,
  OpenRouterReconcile,
  RECONCILE_FOOTNOTE,
  ReconcileTable,
  createReconcileRequester,
  reconcileStatusLine,
  reconciliationForWindow,
  syncSummary,
  type ReconcilePayload
} from "../app/admin/llm-usage/openrouter-reconcile";
import type { OpenRouterReconciliation, OpenRouterReconciliationClass, OpenRouterSyncResult, OpenRouterSyncStatus } from "../src/lib/openrouter-records";

const GAP = "  ";
/** Newer ICU puts a narrow no-break space before AM/PM; compare times on ordinary spaces. */
const plain = (text: string) => text.replace(/ /g, " ");

const flash: OpenRouterReconciliationClass = {
  classId: "google-flash",
  classLabel: "Gemini Flash",
  openRouterRequests: 1400,
  openRouterUsd: 9,
  openRouterByokUsd: 0,
  recordedCalls: 1300,
  recordedUsd: 4.02,
  recordedBilledUsd: 4.02,
  recordedEstimatedUsd: 0,
  recordedLlmCalls: 1300,
  recordedLlmUsd: 4.02,
  recordedRagCalls: 0,
  recordedRagUsd: 0,
  requestGap: 100,
  usdGap: 4.98,
  versions: [
    { modelPermaslug: "google/gemini-3.8-flash-20260902", model: "google/gemini-3.8-flash", requests: 1000, usd: 6.5, firstDate: "2026-09-02", lastDate: "2026-11-28" },
    { modelPermaslug: "google/gemini-3.7-flash-20260715", model: "google/gemini-3.7-flash", requests: 400, usd: 2.5, firstDate: "2026-07-20", lastDate: "2026-07-20" }
  ],
  recordedModels: [{ model: "~google/gemini-flash-latest", calls: 1300, usd: 4.02 }]
};

const sonnet: OpenRouterReconciliationClass = {
  classId: "anthropic-sonnet",
  classLabel: "Claude Sonnet",
  openRouterRequests: 0,
  openRouterUsd: 0,
  openRouterByokUsd: 0,
  recordedCalls: 1,
  recordedUsd: 0.9,
  recordedBilledUsd: 0.9,
  recordedEstimatedUsd: 0,
  recordedLlmCalls: 1,
  recordedLlmUsd: 0.9,
  recordedRagCalls: 0,
  recordedRagUsd: 0,
  requestGap: -1,
  usdGap: -0.9,
  versions: [],
  recordedModels: [{ model: "anthropic/claude-sonnet-latest", calls: 1, usd: 0.9 }]
};

function reconciliation(classes: OpenRouterReconciliationClass[], extra: Partial<OpenRouterReconciliation> = {}): OpenRouterReconciliation {
  return {
    sinceDays: 30,
    hasOpenRouterRecords: true,
    comparedFrom: "2026-10-30T00:00:00.000Z",
    comparedTo: "2026-11-29T12:00:00.000Z",
    copyOlderThanWindow: false,
    coverage: { firstDate: "2026-07-20", lastDate: "2026-11-28", fetchedAt: "2026-11-29T12:00:00.000Z" },
    totals: {
      openRouterRequests: 1400,
      openRouterUsd: 9,
      openRouterByokUsd: 0,
      recordedCalls: 1301,
      recordedUsd: 4.92,
      recordedBilledUsd: 4.92,
      recordedEstimatedUsd: 0,
      requestGap: 99,
      usdGap: 4.08
    },
    classes,
    ...extra
  };
}

function syncStatus(extra: Partial<OpenRouterSyncStatus> = {}): OpenRouterSyncStatus {
  return {
    managementKeyConfigured: true,
    inferenceKeyConfigured: true,
    lastAttemptAt: "2026-11-29T18:00:00.000Z",
    lastSyncAt: "2026-11-29T18:00:00.000Z",
    dailyCopiedAt: "2026-11-29T18:00:00.000Z",
    lastStatus: "ok",
    backfillComplete: true,
    backfillResumeMonth: null,
    retryMonths: [],
    incompleteMonths: [],
    dailyMissingMonths: [],
    running: false,
    due: false,
    nextSyncAt: null,
    notes: [],
    ...extra
  };
}

describe("OpenRouter Reconciliation card", () => {
  it("shows both sides and the signed gap per class, with a total row", () => {
    const html = renderToStaticMarkup(<ReconcileTable reconciliation={reconciliation([flash, sonnet])} />);
    for (const header of ["Class", "OpenRouter Requests", "Recorded Calls", "OpenRouter USD", "Recorded USD", "Gap"]) {
      expect(html).toContain(`>${header}</th>`);
    }
    expect(html).toContain("Gemini Flash");
    expect(html).toContain("2 dated versions");
    expect(html).toContain("1,400");
    expect(html).toContain("1,300");
    expect(html).toContain("$9.00");
    expect(html).toContain("$4.02");
    // Plus: OpenRouter has more than was recorded.  Minus: the reverse.
    expect(html).toContain("+$4.98");
    expect(html).toContain("+100 requests");
    expect(html).toContain("-$0.90");
    expect(html).toContain("-1 request<");
    expect(html).toContain("not in OpenRouter&#x27;s records");
    expect(html).toContain("All Classes");
    expect(html).toContain("+$4.08");
    // Nothing estimated and nothing on an own key: no sub-line claims either.
    expect(html).not.toContain("estimated");
    expect(html).not.toContain("own key");
  });

  it("marks the estimated part of Recorded USD and the own-key part of OpenRouter USD (review 2, D13)", () => {
    const july: OpenRouterReconciliationClass = {
      ...flash,
      openRouterUsd: 35.26,
      openRouterByokUsd: 12.5,
      recordedUsd: 49.53,
      recordedBilledUsd: 0,
      recordedEstimatedUsd: 49.53,
      usdGap: -14.27
    };
    const html = renderToStaticMarkup(
      <ReconcileTable
        reconciliation={reconciliation([july], {
          totals: { ...reconciliation([]).totals, openRouterUsd: 35.26, openRouterByokUsd: 12.5, recordedUsd: 49.53, recordedBilledUsd: 0, recordedEstimatedUsd: 49.53, usdGap: -14.27 }
        })}
      />
    );
    expect(html).toContain("$49.53 estimated");
    expect(html).toContain("$12.50 own key");
    // The footnote says an estimate is not a billing difference, and where estimates come from.
    expect(RECONCILE_FOOTNOTE).toContain("price-table estimate");
    expect(RECONCILE_FOOTNOTE).toContain("a gap on an estimate is not a billing difference");
    expect(RECONCILE_FOOTNOTE).toContain("(BYOK)");
    expect(RECONCILE_FOOTNOTE.split(GAP)).toHaveLength(5);
  });

  it("lists the dated versions a class ran as and the ids this app recorded", () => {
    const html = renderToStaticMarkup(<ClassComposition row={flash} />);
    expect(html).toContain("Ran As (OpenRouter)");
    expect(html).toContain("google/gemini-3.8-flash-20260902 · 1,000 requests · $6.50 · Sep 2, 2026 to Nov 28, 2026");
    // A version seen on one day shows that day once.
    expect(html).toContain("google/gemini-3.7-flash-20260715 · 400 requests · $2.50 · Jul 20, 2026<");
    expect(html).toContain("Recorded As (This App)");
    expect(html).toContain("~google/gemini-flash-latest · 1,300 calls · $4.02");
  });

  it("says so when the window holds no OpenRouter traffic, or the copy ends before it starts", () => {
    expect(renderToStaticMarkup(<ReconcileTable reconciliation={reconciliation([])} />)).toContain("No OpenRouter traffic in this window.");
    expect(renderToStaticMarkup(<ReconcileTable reconciliation={reconciliation([], { copyOlderThanWindow: true })} />)).toContain(
      "Nothing to compare: the copy of OpenRouter’s records ends before this window starts."
    );
  });

  it("opens with its title, window choices and Sync Now button", () => {
    const html = renderToStaticMarkup(<OpenRouterReconcile />);
    expect(html).toContain("OpenRouter Reconciliation");
    // Compact labels, the same style as the usage page's own window control.
    for (const label of ["30d", "90d", "All time", "Sync Now"]) expect(html).toContain(label);
    // Before the first answer: loading, and no table.
    expect(html).toContain("Loading…");
    expect(html).not.toContain("<table");
  });

  it("describes a sync honestly, including when nothing could be copied", () => {
    const base: OpenRouterSyncResult = {
      status: "ok",
      windows: 1,
      requests: 4,
      failedRequests: 0,
      dailyRows: 12,
      hourlyRows: 1200,
      backfillComplete: true,
      lastSyncAt: "2026-11-29T12:00:00.000Z",
      nextSyncAt: null,
      notes: []
    };
    expect(syncSummary(base)).toBe("Copied 12 daily and 1,200 hourly rows from OpenRouter.");
    expect(syncSummary({ ...base, status: "failed", notes: ["2026-11 daily usage: HTTP 401"] })).toBe(
      `OpenRouter's records could not be read.${GAP}2026-11 daily usage: HTTP 401.`
    );
    expect(syncSummary({ ...base, status: "no-key", missingKey: "management" })).toBe("No OpenRouter management key is set, so nothing was copied.");
    expect(syncSummary({ ...base, status: "no-key", missingKey: "inference" })).toBe("This account has no OpenRouter key of its own, so nothing was copied.");
    expect(syncSummary({ ...base, status: "skipped", reason: "recent" })).toBe("Already copied in the last six hours.");
    expect(syncSummary({ ...base, status: "skipped", reason: "running" })).toBe(
      "A sync for this account is already running; its figures appear when it finishes."
    );
  });

  it("says history is still to come only while the history walk is unfinished (review x1)", () => {
    const partial: OpenRouterSyncResult = {
      status: "partial",
      windows: 1,
      requests: 4,
      failedRequests: 1,
      dailyRows: 3,
      hourlyRows: 40,
      backfillComplete: true,
      lastSyncAt: null,
      nextSyncAt: null,
      notes: ["last days hourly cost: HTTP 429"]
    };
    // The walk finished long ago and one request failed: say that, not "history to come".
    expect(syncSummary(partial)).toBe(`Copied 3 daily and 40 hourly rows; 1 of 4 requests to OpenRouter failed.${GAP}last days hourly cost: HTTP 429.`);
    expect(syncSummary({ ...partial, failedRequests: 0, notes: ["Stopped at the time limit; the next sync continues from here."] })).toBe(
      `Copied 3 daily and 40 hourly rows; the sync stopped before it finished.${GAP}Stopped at the time limit; the next sync continues from here.`
    );
    expect(syncSummary({ ...partial, backfillComplete: false, failedRequests: 0, notes: [] })).toBe(
      "Copied 3 daily and 40 hourly rows; some of the history is still to come."
    );
  });
});

describe("the card's status line (review 7)", () => {
  it("keeps a refused key visible after the run, and does not claim older months are being copied", () => {
    const line = plain(
      reconcileStatusLine(
        syncStatus({ lastSyncAt: null, dailyCopiedAt: null, lastStatus: "failed", backfillComplete: false, notes: ["2026-11 daily usage: HTTP 401"] }),
        reconciliation([], { hasOpenRouterRecords: false, comparedFrom: null, comparedTo: null })
      )
    );
    expect(line).toContain("The newest records have not been copied yet.");
    expect(line).toMatch(/The last sync \(Sun, Nov 29, 12:00 PM\) copied nothing: 2026-11 daily usage: HTTP 401\./);
    expect(line).not.toContain("Older months are still being copied");
  });

  it("names an incomplete run, the months missing from the copy, and the span compared", () => {
    const line = plain(
      reconcileStatusLine(
        syncStatus({
          lastStatus: "partial",
          notes: ["2026-09 hourly timing: HTTP 400 time range not available"],
          retryMonths: ["2026-10"],
          incompleteMonths: ["2026-09", "2026-08"],
          dailyMissingMonths: ["2026-10", "2026-08"]
        }),
        reconciliation([flash])
      )
    );
    const parts = line.split(GAP);
    expect(parts[0]).toBe("Last synced Sun, Nov 29, 12:00 PM.");
    expect(parts).toContain("The last sync (Sun, Nov 29, 12:00 PM) did not finish everything: 2026-09 hourly timing: HTTP 400 time range not available.");
    expect(parts).toContain("Not fully copied yet, asked again on the next sync: Oct 2026.");
    expect(parts).toContain("Could not be fully copied: Sep 2026, Aug 2026.");
    expect(parts).toContain("OpenRouter's daily figures for Oct 2026, Aug 2026 are not in the copy, so a minus gap there may not be real.");
    expect(parts.at(-1)).toBe("Comparing Oct 30, 2026 to Nov 29, 2026.");
  });

  it("says the daily figures are current when only the hourly copy lags (review vor-2)", () => {
    // The daily query reached now at 9:30 AM; an hourly query has failed on every run since.
    const never = plain(
      reconcileStatusLine(
        syncStatus({ lastSyncAt: null, dailyCopiedAt: "2026-11-29T15:30:00.000Z", lastStatus: "partial", notes: ["2026-11 hourly cost: HTTP 503"] }),
        reconciliation([flash])
      )
    ).split(GAP);
    expect(never[0]).toBe("Daily figures copied Sun, Nov 29, 9:30 AM.");
    expect(never[1]).toBe("The newest hourly figures have not been fully copied yet.");
    expect(never).not.toContain("The newest records have not been copied yet.");
    expect(never.at(-1)).toBe("Comparing Oct 30, 2026 to Nov 29, 2026.");

    const lagging = plain(
      reconcileStatusLine(syncStatus({ lastSyncAt: "2026-11-28T15:30:00.000Z", dailyCopiedAt: "2026-11-29T15:30:00.000Z" }), reconciliation([flash]))
    ).split(GAP);
    expect(lagging.slice(0, 2)).toEqual(["Daily figures copied Sun, Nov 29, 9:30 AM.", "The newest hourly figures were last fully copied Sat, Nov 28, 9:30 AM."]);

    // Same moment, or a state stored before the daily stamp existed: one plain sentence.
    expect(plain(reconcileStatusLine(syncStatus(), null)).split(GAP)[0]).toBe("Last synced Sun, Nov 29, 12:00 PM.");
    expect(plain(reconcileStatusLine(syncStatus({ dailyCopiedAt: null }), null)).split(GAP)[0]).toBe("Last synced Sun, Nov 29, 12:00 PM.");
  });

  it("does not doubt a gap when only hourly timing is missing for a month", () => {
    // September's latency query was refused; its daily figures, which the table compares, are whole.
    const line = reconcileStatusLine(syncStatus({ incompleteMonths: ["2026-09"], dailyMissingMonths: [] }), reconciliation([flash]));
    expect(line).toContain("Could not be fully copied: Sep 2026.");
    expect(line).not.toContain("minus gap");
  });

  it("says the copy is older than the window instead of printing a span that runs backwards", () => {
    const line = reconcileStatusLine(
      syncStatus(),
      reconciliation([], { comparedFrom: "2026-10-30T00:00:00.000Z", comparedTo: "2026-09-10T00:00:00.000Z", copyOlderThanWindow: true })
    );
    expect(line).toContain("The copy reaches only Sep 10, 2026, before this window starts, so nothing is compared; Sync Now refreshes it.");
    expect(line).not.toContain("Comparing");
  });

  it("shows an unfinished history walk and a run in progress", () => {
    const line = reconcileStatusLine(syncStatus({ backfillComplete: false, running: true }), null);
    expect(line).toContain("A sync is running now.");
    expect(line).toContain("Older months are still being copied; Sync Now continues.");
  });
});

describe("the card never shows another window's figures (review 8, ui-copy-intent-8 and -18)", () => {
  function payload(sinceDays: number, result?: OpenRouterSyncResult): ReconcilePayload {
    return {
      generatedAt: "2026-11-29T18:00:00.000Z",
      userId: "u",
      sync: syncStatus(),
      reconciliation: reconciliation([flash], { sinceDays }),
      ...(result ? { result } : {})
    };
  }

  function respond(body: ReconcilePayload, status = 200): Response {
    return { ok: status === 200, status, json: async () => body } as unknown as Response;
  }

  function controlledFetch() {
    const pending: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }> = [];
    const fetcher = (url: string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        pending.push({ url, init, resolve, reject });
      });
    return { fetcher, pending };
  }

  it("shows figures only under the window they were asked for", () => {
    expect(reconciliationForWindow(payload(30), "30")?.sinceDays).toBe(30);
    expect(reconciliationForWindow(payload(30), "0")).toBeNull();
    expect(reconciliationForWindow(payload(0), "0")?.sinceDays).toBe(0);
    expect(reconciliationForWindow(null, "30")).toBeNull();
  });

  it("drops a slow sync's 30-day answer after All Time was chosen, keeps its result, and reads All Time again", async () => {
    const { fetcher, pending } = controlledFetch();
    let selected = "30";
    const shown: Array<{ selected: string; sinceDays: number }> = [];
    const errors: unknown[] = [];
    const requester = createReconcileRequester({
      fetcher,
      currentWindow: () => selected,
      onData: (body) => shown.push({ selected, sinceDays: body.reconciliation.sinceDays }),
      onError: (error) => errors.push(error)
    });

    // Sync Now on 30 Days; the POST is slow.
    const syncing = requester.sync(true);
    expect(pending[0].url).toBe("/api/admin/openrouter-records?sinceDays=30");
    expect(pending[0].init?.method).toBe("POST");
    // The admin chooses All Time; its GET answers first.
    selected = "0";
    const switching = requester.request("0");
    pending[1].resolve(respond(payload(0)));
    await switching;
    expect(shown).toEqual([{ selected: "0", sinceDays: 0 }]);

    // Now the 30-day POST answers.  Its figures are not shown under All Time ...
    const result: OpenRouterSyncResult = { ...syncStatusResult(), status: "ok" };
    pending[0].resolve(respond(payload(30, result)));
    // ... and All Time is read again, because the copy is newer now.
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2].url).toBe("/api/admin/openrouter-records?sinceDays=0");
    expect(pending[2].init?.method).toBeUndefined();
    pending[2].resolve(respond(payload(0)));
    expect(await syncing).toEqual(result);

    expect(shown).toEqual([
      { selected: "0", sinceDays: 0 },
      { selected: "0", sinceDays: 0 }
    ]);
    expect(shown.every((entry) => String(entry.sinceDays) === entry.selected)).toBe(true);
    expect(errors.filter((error) => error !== null)).toEqual([]);
  });

  it("drops an older answer for the same window, and an error of a window no longer chosen", async () => {
    const { fetcher, pending } = controlledFetch();
    let selected = "30";
    const shown: string[] = [];
    const errors: unknown[] = [];
    const requester = createReconcileRequester({
      fetcher,
      currentWindow: () => selected,
      onData: (body) => shown.push(body.generatedAt),
      onError: (error) => errors.push(error)
    });
    const older = requester.request("30");
    const newer = requester.request("30");
    pending[1].resolve(respond({ ...payload(30), generatedAt: "newer" }));
    await newer;
    pending[0].resolve(respond({ ...payload(30), generatedAt: "older" }));
    expect((await older).current).toBe(false);
    expect(shown).toEqual(["newer"]);

    // A request for 90 Days fails after the admin moved on to 30 Days: no error on screen.
    selected = "90";
    const failing = requester.request("90");
    selected = "30";
    pending[2].resolve(respond(payload(90), 500));
    await failing;
    pending.length = 0;
    expect(errors.filter((error) => error !== null)).toEqual([]);
  });

  it("clears a shown error as soon as the next window's request starts, before it answers (review vor-4)", async () => {
    const { fetcher, pending } = controlledFetch();
    let selected = "30";
    let shownError: unknown = null;
    const requester = createReconcileRequester({
      fetcher,
      currentWindow: () => selected,
      onData: () => {},
      onError: (error) => {
        shownError = error;
      }
    });
    // 30 Days fails: its error is on screen.
    const failing = requester.request("30");
    pending[0].resolve(respond(payload(30), 500));
    await failing;
    expect(shownError).not.toBeNull();

    // The admin chooses All Time.  The error leaves when the request starts, so the card shows
    // Loading under All Time instead of the 30-day error, and only All Time's own answer decides.
    selected = "0";
    const switching = requester.request("0");
    expect(shownError).toBeNull();
    pending[1].resolve(respond(payload(0), 500));
    await switching;
    expect(shownError).not.toBeNull();
  });
});

function syncStatusResult(): OpenRouterSyncResult {
  return {
    status: "ok",
    windows: 1,
    requests: 4,
    failedRequests: 0,
    dailyRows: 3,
    hourlyRows: 3,
    backfillComplete: true,
    lastSyncAt: "2026-11-29T18:00:00.000Z",
    nextSyncAt: null,
    notes: []
  };
}
