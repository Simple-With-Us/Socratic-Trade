/**
 * ST-4607: provider-side embed timeouts on the ingest ("embed documents") lane are timeouts, not hard
 * OpenRouter integration outages.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isRagEmbedProviderTimeout,
  isRagEmbedProviderTimeoutText,
  RAG_EMBED_PROVIDER_TIMEOUT_MESSAGE
} from "../src/lib/rag/embed-resilience";
import { pinRagQualityFlagsOff } from "./rag-test-env";

const mocks = vi.hoisted(() => {
  const upsert = vi.fn();
  const query = vi.fn();
  const index = vi.fn(() => ({ upsert, query }));
  const tags: Array<Record<string, string>> = [];
  const levels: string[] = [];
  return {
    upsert,
    query,
    index,
    listIndexes: vi.fn(),
    createIndex: vi.fn(),
    describeIndex: vi.fn(),
    embed: vi.fn(),
    rerank: vi.fn(),
    captureMessage: vi.fn(),
    tags,
    levels,
    withScope: vi.fn((callback: (scope: {
      setLevel: (level: string) => void;
      setTag: (key: string, value: string) => void;
      setContext: (key: string, value: unknown) => void;
      setFingerprint: (value: string[]) => void;
    }) => void) => {
      const tag: Record<string, string> = {};
      mocks.tags.push(tag);
      callback({
        setLevel: (level) => {
          levels.push(level);
        },
        setTag: (key, value) => {
          tag[key] = value;
        },
        setContext: () => undefined,
        setFingerprint: () => undefined
      });
    })
  };
});

vi.mock("@pinecone-database/pinecone", () => ({
  Pinecone: vi.fn(function Pinecone() {
    return {
      listIndexes: mocks.listIndexes,
      createIndex: mocks.createIndex,
      describeIndex: mocks.describeIndex,
      Index: mocks.index
    };
  })
}));

vi.mock("voyageai", () => ({
  VoyageAIClient: vi.fn(function VoyageAIClient() {
    return { embed: mocks.embed, rerank: mocks.rerank };
  })
}));

vi.mock("@sentry/nextjs", () => ({
  captureMessage: mocks.captureMessage,
  withScope: mocks.withScope
}));

function providerTimeout(): Error {
  return Object.assign(new Error(RAG_EMBED_PROVIDER_TIMEOUT_MESSAGE), { name: "TimeoutError" });
}

function econnrefused(): Error {
  const error = new Error("connect ECONNREFUSED 127.0.0.1:443");
  (error as NodeJS.ErrnoException).code = "ECONNREFUSED";
  return error;
}

function messages(): string[] {
  return mocks.captureMessage.mock.calls.map((call) => String(call[0]));
}

async function insertAgedEmbedTimeoutFailure(minutesAgo: number): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  const ts = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  getDb().prepare(
    `INSERT INTO api_health_log (service, ok, latency_ms, error_text, key_source, user_id, ts)
     VALUES ('rag-embed', 0, 1, ?, 'user', 'local', ?)`
  ).run(`embed documents: ${RAG_EMBED_PROVIDER_TIMEOUT_MESSAGE}`, ts);
}

beforeEach(() => {
  pinRagQualityFlagsOff();
  vi.resetModules();
  vi.clearAllMocks();
  mocks.tags.length = 0;
  mocks.levels.length = 0;
  const cooldown = (globalThis as { __socraticRagSentryLastSentAt?: Map<string, number> }).__socraticRagSentryLastSentAt;
  cooldown?.clear();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `rag-ingest-timeout-${randomUUID()}.db`)}`;
  process.env.PINECONE_API_KEY = "pinecone-test";
  process.env.OPENROUTER_API_KEY = "sk-or-test-not-mock";
  process.env.RAG_EMBED_PROVIDER = "openrouter";
  process.env.PINECONE_INDEX_READY_WAIT_MS = "0";
  process.env.SENTRY_DSN = "https://public@sentry.example/1";
  process.env.EMBED_CIRCUIT_BREAKER = "0";
  process.env.RAG_VECTOR_READ_BACKEND = "pinecone";
  process.env.VECTOR_EMBED_RETRY_ATTEMPTS = "0";
  delete process.env.HEALTH_TRANSIENT_ESCALATION_MINUTES;
  mocks.listIndexes.mockResolvedValue({ indexes: [{ name: "socratic-trade" }] });
  mocks.describeIndex.mockResolvedValue({ dimension: 3, metric: "cosine" });
  mocks.upsert.mockResolvedValue({});
  mocks.query.mockResolvedValue({ matches: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ingest embed provider timeout (ST-4607)", () => {
  it("recognizes provider timeout text and keeps ECONNREFUSED out of that class", () => {
    expect(isRagEmbedProviderTimeout(providerTimeout())).toBe(true);
    expect(isRagEmbedProviderTimeoutText(`embed documents: ${RAG_EMBED_PROVIDER_TIMEOUT_MESSAGE}`)).toBe(true);
    expect(isRagEmbedProviderTimeoutText("embed documents: UND_ERR_CONNECT_TIMEOUT connect timeout")).toBe(true);
    expect(isRagEmbedProviderTimeout(econnrefused())).toBe(false);
    expect(isRagEmbedProviderTimeoutText("embed documents: connect ECONNREFUSED")).toBe(false);
  });

  it("does not file a provider embed timeout as connection failed or hard", async () => {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    env.NODE_ENV = "development";
    vi.stubGlobal("fetch", async () => {
      throw providerTimeout();
    });
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
    upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
    const notifications = await import("../src/lib/notifications");
    const send = vi.spyOn(notifications, "sendNotification").mockResolvedValue({} as never);
    const { storeContexts } = await import("../src/lib/vector-db");
    await storeContexts([
      { text: "AAPL 8-K details", metadata: { symbol: "AAPL", source: "sec-8k", timestamp: "2026-06-18" } }
    ]);
    await vi.waitFor(() => {
      expect(messages()).toContain("RAG embed timed out");
    });
    expect(messages().some((message) => /connection failed/i.test(message))).toBe(false);
    expect(mocks.levels.every((level) => level === "warning")).toBe(true);
    expect(mocks.tags.some((tag) => tag["health.failure_class"] === "timeout")).toBe(true);
    expect(mocks.tags.some((tag) => tag["health.failure_class"] === "hard")).toBe(false);
    expect(send.mock.calls.some((call) => JSON.stringify(call).includes("connection failed"))).toBe(false);

    const { getDb } = await import("../src/lib/db");
    const { connectionHealthFailureClass, isSoftHealthFailure } = await import("../src/lib/db-health");
    const row = getDb().prepare(
      `SELECT error_text FROM api_health_log WHERE service = 'rag-embed' AND ok = 0 ORDER BY rowid DESC LIMIT 1`
    ).get() as { error_text: string } | undefined;
    expect(row?.error_text).toBeTruthy();
    expect(isSoftHealthFailure(row?.error_text)).toBe(true);
    expect(connectionHealthFailureClass(row?.error_text)).toBe("timeout");
    env.NODE_ENV = previousNodeEnv;
  });

  it("arms embed-timeout cooldown at streak start during the warning window", async () => {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    env.NODE_ENV = "development";
    const { transientEscalationWindowMs } = await import("../src/lib/db-health");
    const windowMs = transientEscalationWindowMs();
    await insertAgedEmbedTimeoutFailure(4);
    vi.stubGlobal("fetch", async () => {
      throw providerTimeout();
    });
    const { upsertUserApiKey, getInternalSetting } = await import("../src/lib/db");
    upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
    upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
    const { storeContexts } = await import("../src/lib/vector-db");
    const beforeAlert = Date.now();
    await storeContexts([
      { text: "NVDA 8-K details", metadata: { symbol: "NVDA", source: "sec-8k", timestamp: "2026-06-18" } }
    ]);
    await vi.waitFor(() => {
      expect(messages()).toContain("RAG embed timed out");
    });
    // Warning-window pages stamp the streak start under the :transient key, apart from the escalated
    // page's key, so the first error-level check isn't held by a stale window stamp (Sentry on #5469).
    const anchored = getInternalSetting<string>("vectorStore:connectionAlert:rag-embed:user:local:embed-timeout:transient");
    expect(anchored).toBeTruthy();
    const anchoredMs = Date.parse(anchored!);
    expect(anchoredMs).toBeLessThan(beforeAlert - 3 * 60_000);
    expect(anchoredMs).toBeGreaterThan(beforeAlert - windowMs);
    env.NODE_ENV = previousNodeEnv;
  });

  it("escalates to error after the timeout streak outlasts the escalation window", async () => {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    env.NODE_ENV = "development";
    process.env.HEALTH_TRANSIENT_ESCALATION_MINUTES = "0";
    await insertAgedEmbedTimeoutFailure(15);
    vi.stubGlobal("fetch", async () => {
      throw providerTimeout();
    });
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
    upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
  const notifications = await import("../src/lib/notifications");
    const send = vi.spyOn(notifications, "sendNotification").mockResolvedValue({} as never);
    const { storeContexts } = await import("../src/lib/vector-db");
    await storeContexts([
      { text: "MSFT 8-K details", metadata: { symbol: "MSFT", source: "sec-8k", timestamp: "2026-06-18" } }
    ]);
    await vi.waitFor(() => {
      expect(mocks.levels).toContain("error");
    });
    expect(messages()).toContain("RAG embed timed out");
    expect(mocks.tags.some((tag) => tag["health.failure_class"] === "timeout")).toBe(true);
    expect(mocks.tags.some((tag) => tag["health.failure_class"] === "hard")).toBe(false);
    expect(send).toHaveBeenCalled();

    const sentryCallsAfterEscalation = mocks.captureMessage.mock.calls.length;
    const notifyCallsAfterEscalation = send.mock.calls.length;
    await storeContexts([
      { text: "MSFT 8-K again", metadata: { symbol: "MSFT", source: "sec-8k", timestamp: "2026-06-19" } }
    ]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(mocks.captureMessage.mock.calls.length).toBe(sentryCallsAfterEscalation);
    expect(send.mock.calls.length).toBe(notifyCallsAfterEscalation);
    env.NODE_ENV = previousNodeEnv;
  });

  it("still classifies ECONNREFUSED on embed documents as a hard connection failure", async () => {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    env.NODE_ENV = "development";
    process.env.HEALTH_TRANSIENT_ESCALATION_MINUTES = "0";
    vi.stubGlobal("fetch", async () => {
      throw econnrefused();
    });
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
    upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
    const notifications = await import("../src/lib/notifications");
    vi.spyOn(notifications, "sendNotification").mockResolvedValue({} as never);
    const { storeContexts } = await import("../src/lib/vector-db");
    await storeContexts([
      { text: "AAPL 8-K details", metadata: { symbol: "AAPL", source: "sec-8k", timestamp: "2026-06-18" } }
    ]);
    await vi.waitFor(() => {
      expect(messages().some((message) => /connection failed/i.test(message))).toBe(true);
    });
    expect(mocks.tags.some((tag) => tag["health.failure_class"] === "hard")).toBe(true);
    expect(messages()).not.toContain("RAG embed timed out");
    env.NODE_ENV = previousNodeEnv;
  });

  it("does not start another embed attempt after TimeoutError or caller abort", async () => {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    env.NODE_ENV = "development";
    process.env.VECTOR_EMBED_RETRY_ATTEMPTS = "2";
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
    upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
    let embedFetches = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("/embeddings")) {
        embedFetches += 1;
        throw providerTimeout();
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const { storeContexts } = await import("../src/lib/vector-db");
      await storeContexts([
        { text: "AAPL 8-K details", metadata: { symbol: "AAPL", source: "sec-8k", timestamp: "2026-06-18" } }
      ]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(embedFetches).toBe(1);
      const retryLogs = warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("retrying"));
      expect(retryLogs).toEqual([]);
    } finally {
      warn.mockRestore();
      env.NODE_ENV = previousNodeEnv;
    }
  });

  it("files a retrieval query-embed provider timeout as a timeout, not a hard connection failure (ST-4673)", async () => {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    env.NODE_ENV = "development";
    const { upsertUserApiKey } = await import("../src/lib/db");
    upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
    upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
    const notifications = await import("../src/lib/notifications");
    const send = vi.spyOn(notifications, "sendNotification").mockResolvedValue({} as never);
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      if (String(url).includes("/embeddings")) throw providerTimeout();
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const { retrieveContextDetailed } = await import("../src/lib/vector-db");
      await retrieveContextDetailed("AAPL services margin guidance", "AAPL", 3, "local");
      await vi.waitFor(() => {
        expect(messages()).toContain("RAG embed timed out");
      });
      expect(messages().some((message) => /connection failed/i.test(message))).toBe(false);
      expect(mocks.levels.every((level) => level === "warning")).toBe(true);
      expect(mocks.tags.some((tag) => tag["health.failure_class"] === "hard")).toBe(false);
      expect(send.mock.calls.some((call) => JSON.stringify(call).includes("connection failed"))).toBe(false);
    } finally {
      env.NODE_ENV = previousNodeEnv;
    }
  });
});

describe("query embed provider timeout (SOCRATIC-TRADE-1X)", () => {
  async function retrieveWithFetch(fetchImpl: () => Promise<Response>) {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    const previousSiliconFlowKey = process.env.SILICONFLOW_API_KEY;
    env.NODE_ENV = "development";
    delete process.env.SILICONFLOW_API_KEY;
    vi.stubGlobal("fetch", fetchImpl);
    try {
      const { upsertUserApiKey } = await import("../src/lib/db");
      upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
      upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
      const notifications = await import("../src/lib/notifications");
      vi.spyOn(notifications, "sendNotification").mockResolvedValue({} as never);
      const { retrieveContextDetailed } = await import("../src/lib/vector-db");
      return await retrieveContextDetailed(`query embed ${randomUUID()}`, "AAPL", 3, "local");
    } finally {
      if (previousSiliconFlowKey === undefined) delete process.env.SILICONFLOW_API_KEY;
      else process.env.SILICONFLOW_API_KEY = previousSiliconFlowKey; // scan:allow(restore of the test-fixture value this file overwrote; no real credential)
      env.NODE_ENV = previousNodeEnv;
    }
  }

  it("files an OpenRouter per-attempt query-embed timeout as a timeout, not a hard connection failure", async () => {
    const chunks = await retrieveWithFetch(async () => {
      throw providerTimeout();
    });
    expect(chunks).toEqual([]);
    await vi.waitFor(() => {
      expect(messages()).toContain("RAG embed timed out");
    });
    expect(messages().some((message) => /connection failed/i.test(message))).toBe(false);
    expect(mocks.tags.some((tag) => tag["health.failure_class"] === "timeout")).toBe(true);
    expect(mocks.tags.some((tag) => tag["health.failure_class"] === "hard")).toBe(false);

    const { getDb } = await import("../src/lib/db");
    const { isSoftHealthFailure } = await import("../src/lib/db-health");
    const row = getDb().prepare(
      `SELECT error_text FROM api_health_log WHERE service = 'rag-embed' AND ok = 0 ORDER BY rowid DESC LIMIT 1`
    ).get() as { error_text: string } | undefined;
    expect(row?.error_text).toContain("embed query");
    expect(isSoftHealthFailure(row?.error_text)).toBe(true);
  });

  it("still pages a real OpenRouter query-embed HTTP 502 as a hard connection failure", async () => {
    await retrieveWithFetch(async () => new Response("bad gateway", { status: 502 }));
    await vi.waitFor(() => {
      expect(messages()).toContain("OpenRouter embed connection failed");
    });
    expect(mocks.tags.some((tag) => tag["health.failure_class"] === "hard")).toBe(true);
    expect(messages()).not.toContain("RAG embed timed out");
  });
});

// BD-01 (ST-4726): the rerank HTTP call now carries a per-attempt deadline, so a slow reranker reports the same
// provider-timeout shape as the embed lanes. It must take the same soft path those lanes take since ST-4607 and ST-4673.
describe("rerank provider timeout (BD-01)", () => {
  it("files a rerank provider timeout as a timeout, not a hard connection failure", async () => {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    env.NODE_ENV = "development";
    const { upsertUserApiKey, getDb } = await import("../src/lib/db");
    upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
    upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
    const notifications = await import("../src/lib/notifications");
    const send = vi.spyOn(notifications, "sendNotification").mockResolvedValue({} as never);
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      if (String(url).endsWith("/rerank")) throw providerTimeout();
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const { rerankMatches } = await import("../src/lib/vector-db");
      const out = await rerankMatches({}, "AAPL guidance", [
        { id: "m1", score: 0.5, metadata: { text: "AAPL raised full-year guidance." } },
        { id: "m2", score: 0.4, metadata: { text: "AAPL announced a buyback." } }
      ], 1);
      // The caller still gets the fused order.
      expect(out.map((x) => x.id)).toEqual(["m1", "m2"]);
      await vi.waitFor(() => {
        expect(messages()).toContain("RAG embed timed out");
      });
      expect(messages().some((message) => /connection failed/i.test(message))).toBe(false);
      expect(mocks.levels.every((level) => level === "warning")).toBe(true);
      expect(mocks.tags.some((tag) => tag["health.failure_class"] === "timeout")).toBe(true);
      expect(mocks.tags.some((tag) => tag["health.failure_class"] === "hard")).toBe(false);
      expect(send.mock.calls.some((call) => JSON.stringify(call).includes("connection failed"))).toBe(false);

      const { connectionHealthFailureClass, isSoftHealthFailure } = await import("../src/lib/db-health");
      const row = getDb().prepare(
        `SELECT error_text FROM api_health_log WHERE service = 'rag-rerank' AND ok = 0 ORDER BY rowid DESC LIMIT 1`
      ).get() as { error_text: string } | undefined;
      expect(row?.error_text).toContain("rerank");
      expect(isSoftHealthFailure(row?.error_text)).toBe(true);
      expect(connectionHealthFailureClass(row?.error_text)).toBe("timeout");
    } finally {
      send.mockRestore();
      env.NODE_ENV = previousNodeEnv;
    }
  });
});

// BD-03 (ST-4726): api_health_log stores a provider failure's text verbatim, and the lifetime
// api_health_error_patterns row fingerprints all of it.   A 4 KB provider error page was kept
// whole, and every byte that varied between failures minted a new pattern.   The embed and
// rerank lanes now keep the status and the start of a scrubbed body.
describe("provider error bodies are bounded and scrubbed (BD-03)", () => {
  /** A 4 KB HTML error page with one key-shaped parameter and a tail that differs per call. */
  function htmlErrorBody(tail: string): string {
    const filler = "<div class=\"trace\">upstream route detail</div>".repeat(120);
    return `<!DOCTYPE html><html><body><h1>Provider error</h1><a href="/retry?api_key=sk-live-secret-value&x=1">retry</a>${filler}${tail}</body></html>`;
  }

  /** Answers every embed or rerank call with the provider's error page and every other request with `{}`. */
  function providerPage(status: number, tail: string) {
    return vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/embeddings") || href.endsWith("/rerank")) {
        return new Response(htmlErrorBody(tail), { status, headers: { "content-type": "text/html" } });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
  }

  /** Runs `work` with the provider HTTP lanes open and the push sink mocked, restoring the environment after. */
  async function overProviderHttp<T>(work: () => Promise<T>): Promise<T> {
    const env = process.env as { NODE_ENV?: string };
    const previousNodeEnv = env.NODE_ENV;
    const previousSiliconFlowKey = process.env.SILICONFLOW_API_KEY;
    env.NODE_ENV = "development";
    delete process.env.SILICONFLOW_API_KEY;
    try {
      const { upsertUserApiKey } = await import("../src/lib/db");
      upsertUserApiKey("local", "openrouter", "sk-or-test-not-mock", "test fixture");
      upsertUserApiKey("local", "pinecone", "pinecone-test", "test fixture");
      const notifications = await import("../src/lib/notifications");
      vi.spyOn(notifications, "sendNotification").mockResolvedValue({} as never);
      return await work();
    } finally {
      if (previousSiliconFlowKey === undefined) delete process.env.SILICONFLOW_API_KEY;
      else process.env.SILICONFLOW_API_KEY = previousSiliconFlowKey; // scan:allow(restore of the test-fixture value this file overwrote; no real credential)
      env.NODE_ENV = previousNodeEnv;
    }
  }

  async function failureRows(service: string): Promise<Array<{ error_text: string }>> {
    const { getDb } = await import("../src/lib/db");
    return getDb()
      .prepare("SELECT error_text FROM api_health_log WHERE service = ? AND ok = 0 ORDER BY rowid")
      .all(service) as Array<{ error_text: string }>;
  }

  function expectBoundedAndScrubbed(errorText: string, head: string): void {
    // The status and the shape the classifiers read survive, the row stays small, and no key remains.
    expect(errorText).toContain(head);
    expect(errorText.length).toBeLessThan(600);
    expect(errorText).toContain("api_key=***");
    expect(errorText).not.toContain("sk-live-secret-value");
    expect(errorText.endsWith("...")).toBe(true);
    // The tail of the page sits far past the cut.
    expect(errorText).not.toContain("request one");
    expect(errorText).not.toContain("request two");
  }

  it("keeps the status and a scrubbed head of a 4 KB embed error page, readable to the failure classifiers", async () => {
    await overProviderHttp(async () => {
      const { retrieveContextDetailed, classifyEmbedFailure } = await import("../src/lib/vector-db");
      const { isTransientNetworkErrorText } = await import("../src/lib/network-errors");

      vi.stubGlobal("fetch", providerPage(500, "<p>request one</p>"));
      await retrieveContextDetailed(`bounded error body ${randomUUID()}`, "AAPL", 3, "local");
      const rows = await failureRows("rag-embed");
      const serverError = rows[rows.length - 1]!.error_text;
      expectBoundedAndScrubbed(serverError, "embed query: HttpProviderError Embedding API failed (isOpenRouter=true): 500 <!DOCTYPE html>");
      expect(classifyEmbedFailure(serverError)).toBe("transient");
      expect(isTransientNetworkErrorText(serverError)).toBe(false);

      vi.stubGlobal("fetch", providerPage(400, "<p>request two</p>"));
      await retrieveContextDetailed(`bounded error body ${randomUUID()}`, "MSFT", 3, "local");
      const after = await failureRows("rag-embed");
      const rejected = after[after.length - 1]!.error_text;
      expectBoundedAndScrubbed(rejected, "embed query: HttpProviderError Embedding API failed (isOpenRouter=true): 400 <!DOCTYPE html>");
      expect(classifyEmbedFailure(rejected)).toBe("permanent");
      expect(isTransientNetworkErrorText(rejected)).toBe(false);
    });
  });

  it("files one error pattern for failures whose pages differ only past the cut", async () => {
    await overProviderHttp(async () => {
      const { retrieveContextDetailed } = await import("../src/lib/vector-db");
      vi.stubGlobal("fetch", providerPage(500, "<p>request one</p>"));
      await retrieveContextDetailed(`bounded error body ${randomUUID()}`, "AAPL", 3, "local");
      vi.stubGlobal("fetch", providerPage(500, "<p>request two</p>"));
      await retrieveContextDetailed(`bounded error body ${randomUUID()}`, "MSFT", 3, "local");

      const { getDb } = await import("../src/lib/db");
      const patterns = getDb()
        .prepare("SELECT error_text, count FROM api_health_error_patterns WHERE service = 'rag-embed'")
        .all() as Array<{ error_text: string; count: number }>;
      expect(patterns).toHaveLength(1);
      expect(patterns[0]!.count).toBe(2);
      expect(patterns[0]!.error_text.length).toBeLessThan(600);
    });
  });

  it("bounds and scrubs the rerank error page the same way, in the health row and in the push", async () => {
    await overProviderHttp(async () => {
      const fetchMock = providerPage(500, "<p>request one</p>");
      vi.stubGlobal("fetch", fetchMock);
      const { rerankMatches } = await import("../src/lib/vector-db");
      const out = await rerankMatches({}, "AAPL guidance", [
        { id: "m1", score: 0.5, metadata: { text: "AAPL raised full-year guidance." } },
        { id: "m2", score: 0.4, metadata: { text: "AAPL announced a buyback." } }
      ], 1);
      // The caller still gets the fused order, after the three attempts a 500 is given.
      expect(out.map((x) => x.id)).toEqual(["m1", "m2"]);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      const rows = await failureRows("rag-rerank");
      const rerank = rows[rows.length - 1]!.error_text;
      expectBoundedAndScrubbed(rerank, "rerank: HttpProviderError Rerank API failed (isOpenRouter=true): 500 <!DOCTYPE html>");

      // A 500 is a hard failure, so the lane pages: the push carries the same bounded text.
      const notifications = await import("../src/lib/notifications");
      const push = vi.mocked(notifications.sendNotification);
      await vi.waitFor(() => {
        expect(push.mock.calls.length).toBeGreaterThan(0);
      });
      const pushed = JSON.stringify(push.mock.calls);
      expect(pushed).toContain("api_key=***");
      expect(pushed).not.toContain("sk-live-secret-value");
      expect(pushed.length).toBeLessThan(2_000);
    });
  });
});
