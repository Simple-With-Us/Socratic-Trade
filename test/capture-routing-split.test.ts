// Thorough-fix routing split (Jay, 2026-12-14) for the two synthetic-capture classes:
//
// Item 5 — provider connection failures (db-health `alertConnectionFailure`): the streak
// walk in `flushApiHealthBuffer` already classified transient blips, but DIRECT callers
// of the helper never passed that classification, so a first transport blip or a 429
// captured at Sentry `error` and paged like a hard outage (SOCRATIC-TRADE-3D alpaca-broker,
// -4H tradier-broker, -45 yahoo-finance, …). The helper now classifies the failure text
// itself: transient-network and expected-limit texts are record-only (`warning` capture
// plus the audit row, no operator push), while genuine failures — HTTP 5xx (the provider
// answered and is down) and 401/403 auth/config — stay `error`/`hard`. A caller that has
// aged a streak past the escalation window passes `escalated` and keeps the page.
//
// Item 4 — liveness warnings (`alertLivenessWarning`): every warning type used to capture
// at `error`. Now only the paging class — `run_failure_streak_halted` (trading auto-halted,
// SOCRATIC-TRADE-2T) and episodes reaching escalation (-2R) — captures at `error`, tagged
// `health.failure_class: paging` for the Sentry → PagerDuty alert rule. The rest
// (run_failure_streak -3V, scheduler, trading-liveness) capture at `warning` as
// diagnostics, and every warning also lands as a structured `liveness.warning` log.
//
// Hermetic: real module graph against a temp SQLite DB; Sentry SDK and the notification
// sender are stubbed.

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => {
  const state = { level: undefined as unknown, tags: {} as Record<string, unknown> };
  return {
    state,
    captureMessage: vi.fn(),
    logger: { warn: vi.fn(), error: vi.fn() },
    metrics: { count: vi.fn(), distribution: vi.fn(), gauge: vi.fn() },
    withScope: vi.fn((fn: (scope: unknown) => void) => {
      fn({
        setLevel: (level: unknown) => {
          state.level = level;
        },
        setTag: (key: string, value: unknown) => {
          state.tags[key] = value;
        },
        setContext: vi.fn(),
        setFingerprint: vi.fn()
      });
    })
  };
});

vi.mock("@sentry/nextjs", () => ({
  captureMessage: sentry.captureMessage,
  withScope: sentry.withScope,
  logger: sentry.logger,
  metrics: sentry.metrics
}));

const notifyMock = vi.hoisted(() => ({ sendNotification: vi.fn(async () => ({})) }));
vi.mock("../src/lib/notifications", () => ({
  sendNotification: notifyMock.sendNotification,
  sendNotificationFireAndForget: (...args: Parameters<typeof notifyMock.sendNotification>) => { void Promise.resolve(notifyMock.sendNotification(...args)).catch(() => {}); }
}));

const priorDatabaseUrl = process.env.DATABASE_URL;
const priorEncryptionKey = process.env.ENCRYPTION_KEY;
const priorSentryDsn = process.env.SENTRY_DSN;

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `capture-routing-split-${randomUUID()}.db`)}`;
  process.env.ENCRYPTION_KEY = "a".repeat(64);
  process.env.SENTRY_DSN = "https://example@o0.ingest.sentry.io/0";
});

afterAll(() => {
  for (const [key, prior] of [
    ["DATABASE_URL", priorDatabaseUrl],
    ["ENCRYPTION_KEY", priorEncryptionKey],
    ["SENTRY_DSN", priorSentryDsn]
  ] as const) {
    if (prior === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prior;
    }
  }
});

async function lib() {
  return await import("../src/lib/db-health");
}

beforeEach(async () => {
  vi.clearAllMocks();
  sentry.state.level = undefined;
  sentry.state.tags = {};
  const { getDb } = await import("../src/lib/db");
  getDb().prepare("DELETE FROM settings").run();
});

describe("alertConnectionFailure text classification (direct callers)", () => {
  it("records a transport connection failure at warning, not error, and does not page", async () => {
    const { alertConnectionFailure } = await lib();
    await alertConnectionFailure(`alpaca-broker-${randomUUID().slice(0, 8)}`, "env", null, "TypeError: fetch failed");
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.state.level).toBe("warning");
    expect(sentry.state.tags["health.failure_class"]).toBe("transient-network");
    expect(notifyMock.sendNotification).not.toHaveBeenCalled();
  });

  it("records an upstream 429 at warning with the expected-limit class", async () => {
    const { alertConnectionFailure } = await lib();
    await alertConnectionFailure(`twelvedata-${randomUUID().slice(0, 8)}`, "env", null, "HTTP 429 Too Many Requests");
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.state.level).toBe("warning");
    expect(sentry.state.tags["health.failure_class"]).toBe("expected-limit");
    expect(notifyMock.sendNotification).not.toHaveBeenCalled();
  });

  it("a transient warning does not suppress a later hard failure on the same lane", async () => {
    const { alertConnectionFailure } = await lib();
    const service = `finnhub-${randomUUID().slice(0, 8)}`;
    await alertConnectionFailure(service, "env", null, "TypeError: fetch failed");
    expect(sentry.state.level).toBe("warning");
    expect(notifyMock.sendNotification).not.toHaveBeenCalled();
    // The record-only capture must land on the `:transient` cooldown key, so the hard
    // failure below — inside the same 6h window — still captures at error and pages.
    await alertConnectionFailure(service, "env", null, "HTTP 502 Bad Gateway");
    expect(sentry.state.level).toBe("error");
    expect(sentry.state.tags["health.failure_class"]).toBe("hard");
    expect(notifyMock.sendNotification).toHaveBeenCalled();
  });

  it("does not downgrade a caller-classified quota alert that carries cooldownUntil", async () => {
    const { alertConnectionFailure } = await lib();
    const cooldownUntil = new Date(Date.now() + 12 * 60 * 60_000).toISOString();
    await alertConnectionFailure(`alpha-vantage-${randomUUID().slice(0, 8)}`, "env", null, "entire key pool exhausted", {
      cooldownUntil
    });
    expect(notifyMock.sendNotification).toHaveBeenCalled();
  });

  it("keeps an upstream 5xx at error/hard — the provider answered and is down", async () => {
    const { alertConnectionFailure } = await lib();
    await alertConnectionFailure(`alpaca-broker-${randomUUID().slice(0, 8)}`, "env", null, "HTTP 502 Bad Gateway");
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.state.level).toBe("error");
    expect(sentry.state.tags["health.failure_class"]).toBe("hard");
    expect(notifyMock.sendNotification).toHaveBeenCalled();
  });

  it("keeps an auth failure at error/hard", async () => {
    const { alertConnectionFailure } = await lib();
    await alertConnectionFailure(`tradier-broker-${randomUUID().slice(0, 8)}`, "env", null, "HTTP 401 Unauthorized");
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.state.level).toBe("error");
    expect(sentry.state.tags["health.failure_class"]).toBe("hard");
  });

  it("keeps the page when the caller marks a transient streak escalated", async () => {
    const { alertConnectionFailure } = await lib();
    await alertConnectionFailure(`tiingo-${randomUUID().slice(0, 8)}`, "env", null, "TypeError: fetch failed", {
      escalated: true
    });
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.state.level).toBe("error");
    expect(sentry.state.tags["health.failure_class"]).toBe("hard");
    expect(notifyMock.sendNotification).toHaveBeenCalled();
  });
});

describe("alertLivenessWarning paging split", () => {
  it("captures a plain run-failure streak as a warning diagnostic, not an error", async () => {
    const { alertLivenessWarning } = await lib();
    await alertLivenessWarning("run_failure_streak", "3 consecutive failed runs", {
      account: { accountKey: `acct-${randomUUID().slice(0, 8)}` }
    });
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.state.level).toBe("warning");
    expect(sentry.state.tags["health.failure_class"]).toBe("persistent-degradation");
    await vi.waitFor(() => expect(sentry.logger.warn).toHaveBeenCalled());
  });

  it("captures a halted run-failure streak at error, tagged as the paging class", async () => {
    const { alertLivenessWarning } = await lib();
    await alertLivenessWarning("run_failure_streak_halted", "AUTO-HALTED after failure streak", {
      account: { accountKey: `acct-${randomUUID().slice(0, 8)}` }
    });
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.state.level).toBe("error");
    expect(sentry.state.tags["health.failure_class"]).toBe("paging");
    expect(sentry.state.tags["health.paging"]).toBe("true");
  });
});
