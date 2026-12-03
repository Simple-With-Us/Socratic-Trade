/**
 * ST-4692 W8: the cooldown audits say WHY a lane cooled.
 * - `llm_provider_cooldown_set`, `_skip` and `_exhausted` carry `providerDetail` (status, model,
 *   upstream provider and message; redacted and capped).
 * - The durable record's short `detail` is redacted when stored, and a record stored before this
 *   change (raw, unredacted) is redacted when read for the skip / exhaustion audits.
 * - Classification still reads the RAW text (unchanged), and the notification payload is unchanged.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const FAKE_KEY = "sk-or-v1-FAKEFAKEFAKEFAKE0000";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-llm-cooldown-detail-${randomUUID()}.db`)}`;
});

beforeEach(async () => {
  const { resetLlmProviderCooldownsForTests } = await import("../src/lib/llm-provider-cooldown");
  resetLlmProviderCooldownsForTests();
});

const OPENAI_ATTEMPT = { provider: "openai", model: "gpt-5.4-mini", keySource: "user" as const };
const GEMINI_ATTEMPT = { provider: "gemini", model: "gemini-2.5-flash", keySource: "user" as const };

const billingBody = JSON.stringify({
  error: {
    code: 402,
    message: `Please resolve your last payment failure to restore access. (key ${FAKE_KEY})`,
    metadata: { provider_name: "Mistral" }
  }
});

async function auditsOf(kind: string, userId: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return (getDb().prepare("SELECT payload FROM audit_events WHERE kind = ? AND user_id = ? ORDER BY rowid ASC").all(kind, userId) as Array<{ payload: string }>).map(
    (row) => JSON.parse(row.payload) as Record<string, unknown>
  );
}

describe("llm_provider_cooldown_set carries the provider detail (W8)", () => {
  it("records status, model, upstream and message, redacted; the stored detail is redacted too", async () => {
    const { recordLlmProviderFailure, getLlmProviderCooldown } = await import("../src/lib/llm-provider-cooldown");
    const userId = `cool-${randomUUID()}`;
    const kind = recordLlmProviderFailure({
      provider: "openrouter",
      keySource: "user",
      status: 402,
      detail: billingBody,
      model: "mistralai/mistral-small-2603",
      step: "bull",
      runId: "run-w8",
      userId
    });
    // Classification still reads the raw body: a 402 is billing.
    expect(kind).toBe("billing");

    const set = await auditsOf("llm_provider_cooldown_set", userId);
    expect(set).toHaveLength(1);
    expect(set[0]).toMatchObject({ provider: "openrouter", kind: "billing", httpStatus: 402, runId: "run-w8" });
    const detail = String(set[0]!.providerDetail);
    expect(detail).toContain("[provider detail: HTTP 402; model mistralai/mistral-small-2603; code 402; upstream Mistral;");
    expect(detail).toContain("Please resolve your last payment failure");
    expect(JSON.stringify(set[0])).not.toContain("FAKEFAKEFAKE");

    const stored = getLlmProviderCooldown("openrouter", "user", userId, Date.now(), "mistralai/mistral-small-2603");
    expect(stored?.record.detail).toBeDefined();
    expect(stored!.record.detail).not.toContain("FAKEFAKEFAKE");
    expect(stored!.record.detail!.length).toBeLessThanOrEqual(243);
    expect(stored!.record.providerDetail).toBe(detail);
  });
});

describe("skip and exhaustion audits carry the cooldown's provider detail (W8)", () => {
  it("a skip names the failure that cooled the lane", async () => {
    const { recordLlmProviderFailure, planLlmProviderAttempts } = await import("../src/lib/llm-provider-cooldown");
    const userId = `skip-${randomUUID()}`;
    recordLlmProviderFailure({ provider: "openai", keySource: "user", status: 429, detail: `{"error":{"message":"Rate limit reached for gpt-5.4-mini","type":"requests"}}`, model: "gpt-5.4-mini", userId });
    const planned = planLlmProviderAttempts([OPENAI_ATTEMPT, GEMINI_ATTEMPT], { step: "bull", runId: "run-skip-w8", userId });
    expect(planned).toEqual([GEMINI_ATTEMPT]);
    const skips = await auditsOf("llm_provider_cooldown_skip", userId);
    expect(skips).toHaveLength(1);
    expect(String(skips[0]!.providerDetail)).toContain('message "Rate limit reached for gpt-5.4-mini"');
    expect(String(skips[0]!.providerDetail)).toContain("HTTP 429");
  });

  it("every exhausted lane carries its detail on the audit; the notification payload is unchanged", async () => {
    const { recordLlmProviderFailure, planLlmProviderAttempts } = await import("../src/lib/llm-provider-cooldown");
    const { listNotificationEvents } = await import("../src/lib/db");
    // "local": the user the existing cooldown test proves the notification gate passes for.
    const userId = "local";
    recordLlmProviderFailure({ provider: "gemini", keySource: "user", status: 429, detail: "Resource has been exhausted (e.g. check quota).", model: "gemini-2.5-flash", userId });
    recordLlmProviderFailure({ provider: "openai", keySource: "user", status: 429, detail: `rate limited, key ${FAKE_KEY}`, model: "gpt-5.4-mini", userId });
    planLlmProviderAttempts([OPENAI_ATTEMPT, GEMINI_ATTEMPT], { step: "red", runId: "run-exh-w8", userId });

    const exhausted = await auditsOf("llm_provider_cooldown_exhausted", userId);
    expect(exhausted).toHaveLength(1);
    const providers = exhausted[0]!.providers as Array<Record<string, unknown>>;
    expect(providers).toHaveLength(2);
    for (const lane of providers) expect(String(lane.providerDetail)).toContain("[provider detail: HTTP 429;");
    expect(JSON.stringify(exhausted[0])).not.toContain("FAKEFAKEFAKE");

    const degraded = () =>
      listNotificationEvents(userId, 50).filter(
        (n) => n.type === "provider_degraded" && (n.payload as { runId?: string }).runId === "run-exh-w8"
      );
    await vi.waitFor(() => expect(degraded()).toHaveLength(1));
    const payload = degraded()[0]!.payload as { providers?: Array<Record<string, unknown>> };
    expect(payload.providers).toHaveLength(2);
    expect(JSON.stringify(payload)).not.toContain("providerDetail");
  });

  it("a record stored before W8 (raw, unredacted detail) is redacted when read for the skip audit", async () => {
    const { seedLlmProviderCooldownRecordForTests, planLlmProviderAttempts } = await import("../src/lib/llm-provider-cooldown");
    const userId = `legacy-${randomUUID()}`;
    const now = Date.now();
    seedLlmProviderCooldownRecordForTests(
      { provider: "openai", keySource: "user", userId },
      { until: now + 60_000, failedAt: now, kind: "transient", model: "gpt-5.4-mini", detail: `too many requests; Authorization: Bearer ${FAKE_KEY}` }
    );
    planLlmProviderAttempts([OPENAI_ATTEMPT, GEMINI_ATTEMPT], { step: "bull", runId: "run-legacy", userId });
    const skips = await auditsOf("llm_provider_cooldown_skip", userId);
    expect(skips).toHaveLength(1);
    expect(String(skips[0]!.providerDetail)).toContain("too many requests");
    expect(JSON.stringify(skips[0])).not.toContain("FAKEFAKEFAKE");
  });
});

describe("cooldown provider details are capped at 500 (second pass, verifier GB-3)", () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 10}`).join(" ");
  const longBody = JSON.stringify({
    error: { code: words(40), status: words(40), message: `key ${FAKE_KEY} ${words(400)}`, metadata: { provider_name: words(40), reasons: [words(80)], raw: words(200) } }
  });

  it("the set audit, the stored record and the skip audit each carry at most 500 characters", async () => {
    const { recordLlmProviderFailure, getLlmProviderCooldown, planLlmProviderAttempts } = await import("../src/lib/llm-provider-cooldown");
    const { PROVIDER_ERROR_DETAIL_MAX } = await import("../src/lib/llm-errors");
    const userId = `cool-long-${randomUUID()}`;
    recordLlmProviderFailure({ provider: "openai", keySource: "user", status: 429, detail: longBody, model: "gpt-5.4-mini", userId });
    planLlmProviderAttempts([OPENAI_ATTEMPT, GEMINI_ATTEMPT], { step: "bull", runId: "run-long-cool", userId });

    const setDetail = String((await auditsOf("llm_provider_cooldown_set", userId))[0]!.providerDetail);
    const stored = getLlmProviderCooldown("openai", "user", userId, Date.now(), "gpt-5.4-mini")!.record.providerDetail!;
    const skipDetail = String((await auditsOf("llm_provider_cooldown_skip", userId))[0]!.providerDetail);
    for (const detail of [setDetail, stored, skipDetail]) {
      expect(detail.length).toBeLessThanOrEqual(PROVIDER_ERROR_DETAIL_MAX);
      expect(detail).toMatch(/^\[provider detail: HTTP 429; .*\.\.\.\]$/);
      expect(detail).not.toContain("FAKEFAKEFAKE");
    }
  });

  it("an over-long stored providerDetail (an older writer) is capped when read for the skip audit", async () => {
    const { seedLlmProviderCooldownRecordForTests, planLlmProviderAttempts } = await import("../src/lib/llm-provider-cooldown");
    const { PROVIDER_ERROR_DETAIL_MAX } = await import("../src/lib/llm-errors");
    const userId = `legacy-long-${randomUUID()}`;
    const now = Date.now();
    seedLlmProviderCooldownRecordForTests(
      { provider: "openai", keySource: "user", userId },
      { until: now + 60_000, failedAt: now, kind: "transient", model: "gpt-5.4-mini", providerDetail: `[provider detail: HTTP 429; message "${words(400)} Bearer ${FAKE_KEY}"]` }
    );
    planLlmProviderAttempts([OPENAI_ATTEMPT, GEMINI_ATTEMPT], { step: "bull", runId: "run-legacy-long", userId });
    const skipDetail = String((await auditsOf("llm_provider_cooldown_skip", userId))[0]!.providerDetail);
    expect(skipDetail.length).toBeLessThanOrEqual(PROVIDER_ERROR_DETAIL_MAX);
    expect(skipDetail.endsWith("...]")).toBe(true);
  });
});
