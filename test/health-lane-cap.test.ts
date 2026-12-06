import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { describeProbeNetworkError, describeProbeStatus } from "../app/admin/lib/probe-error";

// api_health_log rows are kept forever (2026-10-15). HEALTH_LOG_LANE_CAP is only a read bound for
// streak heuristics. Window counts in ServiceHealthSummary are exact COUNTs over the full table.
// Isolated temp SQLite per file (the db singleton must not leak across files).
beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-health-cap-${randomUUID()}.db`)}`;
});

async function load() {
  return import("../src/lib/db-health");
}

describe("api_health_log forever retention", () => {
  it("keeps every row per lane and reports exact window counts", async () => {
    const { logApiHealth, getServiceHealthSummaries, HEALTH_LOG_LANE_CAP } = await load();
    const service = `cap-lane-${randomUUID().slice(0, 8)}`;
    const extra = 20;

    for (let i = 0; i < HEALTH_LOG_LANE_CAP + extra; i++) {
      logApiHealth({ service, ok: true, latencyMs: 5, keySource: "env" });
    }

    const { getDb } = await import("../src/lib/db");
    const retained = (
      getDb()
        .prepare("SELECT COUNT(*) as cnt FROM api_health_log WHERE service = ? AND key_source IS ?")
        .get(service, "env") as { cnt: number }
    ).cnt;
    expect(retained).toBe(HEALTH_LOG_LANE_CAP + extra);

    const summary = getServiceHealthSummaries().find((s) => s.service === service && s.keySource === "env");
    expect(summary).toBeDefined();
    expect(summary?.callsLast24h).toBe(HEALTH_LOG_LANE_CAP + extra);
    expect(summary?.callsLastHour).toBe(HEALTH_LOG_LANE_CAP + extra);
    expect(summary?.laneLogCap).toBeUndefined();
  });

  it("does not evict, or mark saturated, a lane below the cap", async () => {
    const { logApiHealth, getServiceHealthSummaries, HEALTH_LOG_LANE_CAP } = await load();
    const service = `small-lane-${randomUUID().slice(0, 8)}`;

    for (let i = 0; i < 7; i++) {
      logApiHealth({ service, ok: true, latencyMs: 5, keySource: "env" });
    }

    const summary = getServiceHealthSummaries().find((s) => s.service === service && s.keySource === "env");
    expect(summary?.callsLast24h).toBe(7);
    expect(summary?.callsLast24h).toBeLessThan(HEALTH_LOG_LANE_CAP);
  });

  it("counts each (service, key_source) lane independently without cross-lane deletes", async () => {
    const { logApiHealth, getServiceHealthSummaries, HEALTH_LOG_LANE_CAP } = await load();
    const service = `two-lane-${randomUUID().slice(0, 8)}`;
    const envRows = HEALTH_LOG_LANE_CAP + 5;

    for (let i = 0; i < envRows; i++) {
      logApiHealth({ service, ok: true, keySource: "env" });
    }
    logApiHealth({ service, ok: true, keySource: "user", userId: "local" });

    const summaries = getServiceHealthSummaries().filter((s) => s.service === service);
    expect(summaries.find((s) => s.keySource === "env")?.callsLast24h).toBe(envRows);
    expect(summaries.find((s) => s.keySource === "user")?.callsLast24h).toBe(1);
  });
});

describe("stoppedReasonKind — hard vs soft stop", () => {
  it("reports the hard kind after five consecutive failures", async () => {
    const { logApiHealth, getServiceHealthSummaries, HEALTH_REASON_CONSECUTIVE_FAILURES } = await load();
    const service = `hard-stop-${randomUUID().slice(0, 8)}`;
    for (let i = 0; i < 5; i++) {
      logApiHealth({ service, ok: false, errorText: "HTTP 500", keySource: "env" });
    }

    const summary = getServiceHealthSummaries().find((s) => s.service === service);
    expect(summary?.stoppedWorking).toBe(true);
    expect(summary?.stoppedReason).toBe(HEALTH_REASON_CONSECUTIVE_FAILURES);
    expect(summary?.stoppedReasonKind).toBe("consecutive-failures");
  });

  it("reports a soft kind for a single cold failure, so it is not counted as a hard stop", async () => {
    const { logApiHealth, getServiceHealthSummaries, HEALTH_REASON_CONSECUTIVE_FAILURES } = await load();
    const service = `soft-stop-${randomUUID().slice(0, 8)}`;
    logApiHealth({ service, ok: false, errorText: "ECONNRESET", keySource: "env" });

    const summary = getServiceHealthSummaries().find((s) => s.service === service);
    // stoppedWorking is still true (unchanged behaviour) — only the KIND distinguishes it.
    expect(summary?.stoppedWorking).toBe(true);
    expect(summary?.stoppedReason).not.toBe(HEALTH_REASON_CONSECUTIVE_FAILURES);
    expect(summary?.stoppedReasonKind).toBe("no-success-ever");
  });

  it("leaves the kind null on a healthy lane", async () => {
    const { logApiHealth, getServiceHealthSummaries } = await load();
    const service = `healthy-${randomUUID().slice(0, 8)}`;
    logApiHealth({ service, ok: true, latencyMs: 12, keySource: "env" });

    const summary = getServiceHealthSummaries().find((s) => s.service === service);
    expect(summary?.stoppedWorking).toBe(false);
    expect(summary?.stoppedReasonKind).toBeNull();
  });
});

describe("admin connections panel count formatting", () => {
  it("renders a saturated count as N+ and any lower count exactly", async () => {
    const { formatLaneCallCount } = await import("../app/admin/connections/connections-health-client");

    expect(formatLaneCallCount(499, 500)).toBe("499");
    expect(formatLaneCallCount(500, 500)).toBe("500+");
    // Defensive: a count somehow above the cap is still reported as the honest floor, not "501".
    expect(formatLaneCallCount(501, 500)).toBe("500+");
    expect(formatLaneCallCount(0, 500)).toBe("0");
    // Placeholder lanes synthesized by the route carry no cap — never fabricate a "+".
    expect(formatLaneCallCount(0, undefined)).toBe("0");
    expect(formatLaneCallCount(1200, undefined)).toBe("1200");
  });

  it("maps earningscalls aliases to one EarningsCalls.dev label", async () => {
    const { formatServiceName } = await import("../app/admin/connections/connections-health-client");
    expect(formatServiceName("earningscalls-dev-rapidapi")).toBe("EarningsCalls.dev");
    expect(formatServiceName("earningscalls")).toBe("EarningsCalls.dev");
    expect(formatServiceName("earningscall")).toBe("EarningsCalls.dev");
  });
});

describe("getServiceHealthSummaries treats retired FilingAPI as intentionalOff", () => {
  it("filingapi is intentionalOff (retired 2026-08-17, ROIC.ai only) and never hard-stops on leftover 401s", async () => {
    const { logApiHealth, getServiceHealthSummaries, HEALTH_REASON_CONSECUTIVE_FAILURES } = await load();
    for (let i = 0; i < 5; i++) {
      logApiHealth({ service: "filingapi", ok: false, errorText: "HTTP 401 Unauthorized", keySource: "env" });
    }
    const summary = getServiceHealthSummaries().find((s) => s.service === "filingapi" && s.keySource === "env");
    expect(summary).toBeDefined();
    expect(summary?.intentionalOff).toBe(true);
    expect(summary?.stoppedReasonKind).not.toBe("consecutive-failures");
    expect(summary?.stoppedReason).not.toBe(HEALTH_REASON_CONSECUTIVE_FAILURES);
  });
});

describe("admin connections intentional OFF (retired FMP/Quiver)", () => {
  it("treats intentionalOff as muted OFF — never hard-stopped / soft-degraded", async () => {
    const {
      isHardStopped,
      isSoftDegraded,
      statusTone,
      laneSortRank
    } = await import("../app/admin/connections/connections-health-client");

    const retiredFmp = {
      service: "fmp",
      keySource: "env" as string | null,
      lastSuccessTs: null,
      lastSuccessLatencyMs: null,
      lastFailureTs: "2026-08-05T00:00:00.000Z",
      lastFailureError: "403",
      callsLastHour: 5,
      callsLast24h: 5,
      stoppedWorking: true,
      stoppedReason: "Last 5 consecutive calls failed",
      stoppedReasonKind: "consecutive-failures" as const,
      intentionalOff: true
    };

    expect(isHardStopped(retiredFmp)).toBe(false);
    expect(isSoftDegraded(retiredFmp)).toBe(false);
    expect(statusTone(retiredFmp)).toBe("muted");
    expect(laneSortRank(retiredFmp)).toBe(3);

    const hard = { ...retiredFmp, intentionalOff: false };
    expect(isHardStopped(hard)).toBe(true);
    expect(statusTone(hard)).toBe("neg");
    expect(laneSortRank(hard)).toBe(0);
  });
});

describe("admin connections raw-log panel (ST-4724)", () => {
  const LANE = { service: "svc-a", keySource: "env" as string | null };
  const ROW = {
    id: "r1",
    service: "svc-a",
    ts: "2026-12-04T12:00:00.000Z",
    ok: 1,
    latency_ms: 12,
    error_text: null,
    key_source: "env",
    user_id: null
  };
  // The route's verified envelope: { service, keySource, log, limit, offset }.
  const envelope = (log: unknown, keySource: string | null = "env") => ({
    service: "svc-a",
    keySource,
    log,
    limit: 100,
    offset: 0
  });

  /** A fetch stand-in that answers every call with what `reply` returns and records the request. */
  function fetchReplying(reply: () => Response | Promise<Response>) {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return reply();
    }) as unknown as typeof fetch;
    return { fetchImpl, urls };
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const loadClient = () => import("../app/admin/connections/connections-health-client");

  it("turns a failed request into the error state instead of an empty log", async () => {
    const { loadServiceLog } = await loadClient();
    const { fetchImpl, urls } = fetchReplying(() => json({ error: "db is locked" }, 500));

    const result = await loadServiceLog(LANE, new AbortController().signal, fetchImpl);

    expect(result).toEqual({ kind: "error", error: describeProbeStatus(500) });
    expect(urls).toEqual(["/api/admin/connections-health?service=svc-a&limit=100&keySource=env"]);
  });

  it("reports a refused caller with the operator copy rather than an empty log", async () => {
    const { loadServiceLog } = await loadClient();
    const { fetchImpl } = fetchReplying(() => new Response("Forbidden", { status: 403 }));

    expect(await loadServiceLog(LANE, new AbortController().signal, fetchImpl)).toEqual({
      kind: "error",
      error: describeProbeStatus(403)
    });
  });

  it("reports a reply that never arrived or was not JSON as a network failure", async () => {
    const { loadServiceLog } = await loadClient();
    const offline = fetchReplying(() => Promise.reject(new TypeError("Failed to fetch")));
    const notJson = fetchReplying(() => new Response("<html>upstream error page</html>", { status: 200 }));

    expect(await loadServiceLog(LANE, new AbortController().signal, offline.fetchImpl)).toEqual({
      kind: "error",
      error: describeProbeNetworkError()
    });
    expect(await loadServiceLog(LANE, new AbortController().signal, notJson.fetchImpl)).toEqual({
      kind: "error",
      error: describeProbeNetworkError()
    });
  });

  it("writes nothing for a request that was aborted while in flight", async () => {
    const { loadServiceLog } = await loadClient();
    const controller = new AbortController();
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      })) as unknown as typeof fetch;

    const pending = loadServiceLog(LANE, controller.signal, fetchImpl);
    controller.abort();

    expect(await pending).toBeNull();
  });

  it("returns only schema-checked rows from a good reply", async () => {
    const { loadServiceLog } = await loadClient();
    const withRows = fetchReplying(() => json(envelope([ROW])));
    const empty = fetchReplying(() => json(envelope([])));

    expect(await loadServiceLog(LANE, new AbortController().signal, withRows.fetchImpl)).toEqual({
      kind: "rows",
      rows: [ROW]
    });
    expect(await loadServiceLog(LANE, new AbortController().signal, empty.fetchImpl)).toEqual({ kind: "rows", rows: [] });
  });

  it("routes the no-keySource lane request to the empty keySource parameter", async () => {
    const { loadServiceLog } = await loadClient();
    const noKeySource = fetchReplying(() => json(envelope([], null)));

    await loadServiceLog({ service: "svc-b", keySource: null }, new AbortController().signal, noKeySource.fetchImpl);
    expect(noKeySource.urls).toEqual(["/api/admin/connections-health?service=svc-b&limit=100&keySource="]);
  });

  it("shows an unexpected-reply error, never empty rows, when the reply is not in shape", async () => {
    const { loadServiceLog, UNEXPECTED_LOG_REPLY } = await loadClient();
    const bare = fetchReplying(() => json({}));
    const extraKey = fetchReplying(() => json({ ...envelope([ROW]), surprise: true }));
    const extraRowKey = fetchReplying(() => json(envelope([{ ...ROW, surprise: 1 }])));
    const badShape = fetchReplying(() => json(envelope("not-a-list")));

    for (const fetchImpl of [bare.fetchImpl, extraKey.fetchImpl, extraRowKey.fetchImpl, badShape.fetchImpl]) {
      const result = await loadServiceLog(LANE, new AbortController().signal, fetchImpl);
      if (result?.kind !== "error") throw new Error("expected the error state");
      expect(result.error).toBe(UNEXPECTED_LOG_REPLY);
      expect(result.error.rawLabel).toBe("unexpected reply");
    }
  });

  async function render(state: {
    loading: boolean;
    rows: typeof ROW[];
    error: ReturnType<typeof describeProbeStatus> | null;
  }) {
    const { ServiceLogBody } = await loadClient();
    return renderToStaticMarkup(createElement(ServiceLogBody, { state }));
  }

  it("renders a failed load as an alert and never as an empty log", async () => {
    const html = await render({ loading: false, rows: [], error: describeProbeStatus(500) });

    expect(html).toContain('role="alert"');
    expect(html).toContain('title="HTTP 500"');
    expect(html).toContain(describeProbeStatus(500).message);
    expect(html).not.toContain("No log entries");
    expect(html).not.toContain("Loading");
  });

  it("shows a loading row only until the first answer arrives", async () => {
    expect(await render({ loading: true, rows: [], error: null })).toContain("Loading");
    expect(await render({ loading: true, rows: [], error: null })).not.toContain("No log entries");
    expect(await render({ loading: false, rows: [], error: null })).toContain("No log entries");
  });

  it("keeps the mounted table on screen while the log reloads", async () => {
    const html = await render({ loading: true, rows: [ROW], error: null });

    expect(html).toContain("<table");
    expect(html).not.toContain("Loading");
    expect(html).not.toContain("No log entries");
  });

  it("refreshes the log on each summary poll, aborts the request it replaces, and keeps rows mounted", async () => {
    const source = readFileSync("app/admin/connections/connections-health-client.tsx", "utf8");
    const effect = source.slice(source.indexOf("function ServiceDetail("));

    expect(effect).toMatch(/return \(\) => controller\.abort\(\);/);
    // The poll's asOf timestamp is a dependency, so the log keeps up with the
    // 30 s summary refresh instead of freezing after its first lane load.
    expect(effect).toMatch(/\}, \[summary\.service, summary\.keySource, tab, asOf\]\);/);
    expect(source).toContain("asOf={data.asOf}");
    // The reload keeps the lane's rows on screen instead of a loading flash.
    expect(effect).toContain("prev?.lane === lane ? prev.rows : []");
  });
});
