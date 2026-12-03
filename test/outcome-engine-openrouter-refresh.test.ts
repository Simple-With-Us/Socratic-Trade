// ST-4692: the outcome maturation pass refreshes the permanent copy of OpenRouter's own records.
//
// Nothing else calls that sync on a schedule, so the pass starts it in the background when it
// ends.  The hook must never throw into, delay or fail the pass; it must make no request when a
// key is missing; and in the test runtime it stays off unless a test asks for it, so no background
// sync can outlive a test.  No test here touches the network: fetch is a spy.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  OPENROUTER_MANAGEMENT_KEY: process.env.OPENROUTER_MANAGEMENT_KEY,
  OPENROUTER_ADMIN_KEY: process.env.OPENROUTER_ADMIN_KEY
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

type Records = typeof import("../src/lib/openrouter-records");

/** Per-test overrides of the two functions the hook calls; unset means the real module. */
const overrides = vi.hoisted(() => ({
  status: undefined as undefined | ((userId: string) => { due: boolean }),
  sync: undefined as undefined | ((userId: string) => Promise<unknown>)
}));

vi.mock("../src/lib/openrouter-records", async (importOriginal) => {
  const actual = await importOriginal<Records>();
  return {
    ...actual,
    getOpenRouterSyncStatus: ((userId: string, opts?: { now?: Date }) =>
      overrides.status ? overrides.status(userId) : actual.getOpenRouterSyncStatus(userId, opts)) as Records["getOpenRouterSyncStatus"],
    syncOpenRouterRecords: ((userId: string, opts?: Parameters<Records["syncOpenRouterRecords"]>[1]) =>
      overrides.sync ? overrides.sync(userId) : actual.syncOpenRouterRecords(userId, opts)) as Records["syncOpenRouterRecords"]
  };
});

vi.mock("../src/lib/vector-db", () => ({
  getCurrentVectorProviderAuthority: async () => "provider:test",
  managedVectorLedgerAuthority: () => "ledger:test",
  storeContexts: async (documents: Array<{ text: string }>) => ({ attempted: documents.length, indexed: documents.length })
}));

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-outcome-openrouter-refresh-${randomUUID()}.db`)}`;
});

beforeEach(() => {
  overrides.status = undefined;
  overrides.sync = undefined;
  // Host shells may export a management key; every test states the keys it wants.
  delete process.env.OPENROUTER_MANAGEMENT_KEY;
  delete process.env.OPENROUTER_ADMIN_KEY;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.OPENROUTER_MANAGEMENT_KEY;
  delete process.env.OPENROUTER_ADMIN_KEY;
});

const NOW = Date.parse("2026-06-20T00:00:00.000Z");
const quiet = { now: NOW, fetchOHLC: async () => null, fetchQuote: async () => undefined };

function newUser(tag: string): string {
  return `or-refresh-${tag}-${randomUUID().slice(0, 8)}`;
}

/** Let a rejected background promise reach its handler (or surface as an unhandled rejection). */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function expectPassResult(result: { scanned: number; coverageDisclosure: string }): void {
  expect(result.scanned).toBe(0);
  expect(result.coverageDisclosure).toContain("decisions:");
}

describe("outcome maturation pass: background OpenRouter refresh (ST-4692)", () => {
  it("still succeeds when the sync rejects, and the rejection is handled", async () => {
    const userId = newUser("rejects");
    overrides.status = () => ({ due: true });
    overrides.sync = vi.fn(() => Promise.reject(new Error("request details that must not be logged")));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
      expectPassResult(await matureSocraticDecisionOutcomes(userId, { ...quiet, refreshOpenRouterRecords: true }));
      await settle();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
    expect(overrides.sync).toHaveBeenCalledTimes(1);
    expect(overrides.sync).toHaveBeenCalledWith(userId);
    expect(unhandled).not.toHaveBeenCalled();
    // The failure is noted by the error's name only, never its message.
    const refreshWarnings = warn.mock.calls.filter((call) => String(call[0]).includes("OpenRouter records refresh"));
    expect(refreshWarnings).toEqual([["[outcome-engine] OpenRouter records refresh failed:", "Error"]]);
  });

  it("still succeeds when the sync throws before returning a promise, or the status check throws", async () => {
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    overrides.status = () => ({ due: true });
    overrides.sync = vi.fn(() => {
      throw new Error("synchronous fault");
    });
    expectPassResult(await matureSocraticDecisionOutcomes(newUser("sync-throw"), { ...quiet, refreshOpenRouterRecords: true }));
    expect(overrides.sync).toHaveBeenCalledTimes(1);

    const neverCalled = vi.fn(() => Promise.resolve());
    overrides.status = () => {
      throw new Error("status fault");
    };
    overrides.sync = neverCalled;
    expectPassResult(await matureSocraticDecisionOutcomes(newUser("status-throw"), { ...quiet, refreshOpenRouterRecords: true }));
    expect(neverCalled).not.toHaveBeenCalled();
  });

  it("does not wait for the sync: a refresh that never settles does not delay the pass", async () => {
    overrides.status = () => ({ due: true });
    overrides.sync = vi.fn(() => new Promise<never>(() => undefined));
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    expectPassResult(await matureSocraticDecisionOutcomes(newUser("pending"), { ...quiet, refreshOpenRouterRecords: true }));
    expect(overrides.sync).toHaveBeenCalledTimes(1);
  });

  it("starts nothing when the refresh is not due, when it is switched off, and by default in the test runtime", async () => {
    const sync = vi.fn(() => Promise.resolve());
    const status = vi.fn(() => ({ due: false }));
    overrides.sync = sync;
    overrides.status = status;
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");

    // Not due (a key is missing, or the last sync was under six hours ago).
    await matureSocraticDecisionOutcomes(newUser("not-due"), { ...quiet, refreshOpenRouterRecords: true });
    expect(status).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();

    // Switched off by the caller: not even the status is read.
    overrides.status = vi.fn(() => ({ due: true }));
    await matureSocraticDecisionOutcomes(newUser("off"), { ...quiet, refreshOpenRouterRecords: false });
    expect(overrides.status).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();

    // The test runtime's default: off, so no background sync outlives a test that did not ask.
    expect(process.env.VITEST).toBeTruthy();
    await matureSocraticDecisionOutcomes(newUser("default"), quiet);
    expect(overrides.status).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it("is on by default outside the test runtime (ST-4692 review, ledger-engine-9)", async () => {
    // Production does not set VITEST: there the pass must check whether a refresh is due without
    // being asked to.  Not due here, so nothing starts and nothing outlives the test.
    const status = vi.fn(() => ({ due: false }));
    const sync = vi.fn(() => Promise.resolve());
    overrides.status = status;
    overrides.sync = sync;
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const userId = newUser("production-default");
    const saved = process.env.VITEST;
    delete process.env.VITEST;
    try {
      expectPassResult(await matureSocraticDecisionOutcomes(userId, quiet));
    } finally {
      if (saved === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved;
    }
    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith(userId);
    expect(sync).not.toHaveBeenCalled();
  });

  it("makes no request without keys (the real sync module, fetch spied)", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const { upsertUserApiKey } = await import("../src/lib/db");
    const { getOpenRouterSyncStatus } = await vi.importActual<Records>("../src/lib/openrouter-records");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");

    // Neither key.
    const bare = newUser("no-keys");
    expectPassResult(await matureSocraticDecisionOutcomes(bare, { ...quiet, refreshOpenRouterRecords: true }));
    expect(getOpenRouterSyncStatus(bare)).toMatchObject({ managementKeyConfigured: false, inferenceKeyConfigured: false, due: false });

    // The user's own OpenRouter key, but no operator management key.
    const userKeyOnly = newUser("user-key-only");
    upsertUserApiKey(userKeyOnly, "openrouter", "test-inference-key");
    expectPassResult(await matureSocraticDecisionOutcomes(userKeyOnly, { ...quiet, refreshOpenRouterRecords: true }));
    expect(getOpenRouterSyncStatus(userKeyOnly)).toMatchObject({ managementKeyConfigured: false, inferenceKeyConfigured: true, due: false });

    // The management key, but the user has no OpenRouter key of their own.
    process.env.OPENROUTER_MANAGEMENT_KEY = "test-management-key";
    const managementOnly = newUser("management-only");
    expectPassResult(await matureSocraticDecisionOutcomes(managementOnly, { ...quiet, refreshOpenRouterRecords: true }));
    expect(getOpenRouterSyncStatus(managementOnly)).toMatchObject({ managementKeyConfigured: true, inferenceKeyConfigured: false, due: false });

    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("starts the real sync once both keys are present, and only OpenRouter's analytics endpoint is asked", async () => {
    // 401 makes the sync give up after one request, so the test ends with nothing in flight.
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    process.env.OPENROUTER_MANAGEMENT_KEY = "test-management-key";
    const { upsertUserApiKey } = await import("../src/lib/db");
    const actual = await vi.importActual<Records>("../src/lib/openrouter-records");
    const { matureSocraticDecisionOutcomes } = await import("../src/lib/outcome-engine");
    const userId = newUser("both-keys");
    upsertUserApiKey(userId, "openrouter", "test-inference-key");
    expect(actual.getOpenRouterSyncStatus(userId).due).toBe(true);

    expectPassResult(await matureSocraticDecisionOutcomes(userId, { ...quiet, refreshOpenRouterRecords: true }));
    // Join the run the pass started (the sync shares one run per user), so nothing is left behind.
    await actual.syncOpenRouterRecords(userId);
    await settle();

    expect(fetchSpy).toHaveBeenCalled();
    expect(fetchSpy.mock.calls.every((call) => String((call as unknown[])[0]) === actual.OPENROUTER_ANALYTICS_URL)).toBe(true);
    // The six-hour guard is now closed: the next pass starts nothing.
    expect(actual.getOpenRouterSyncStatus(userId).due).toBe(false);
    const callsAfterFirst = fetchSpy.mock.calls.length;
    expectPassResult(await matureSocraticDecisionOutcomes(userId, { ...quiet, refreshOpenRouterRecords: true }));
    await settle();
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
  });
});
