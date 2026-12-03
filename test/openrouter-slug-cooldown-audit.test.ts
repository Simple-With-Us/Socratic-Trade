/**
 * ST-4692 W9: an OpenRouter per-slug cooldown (model-rotation.ts, an in-memory map) is audited as
 * `openrouter_slug_cooldown_set` { userId, model, status, until, scope, providerDetail? } whenever a
 * cooldown is set for a named user.  Routing is unchanged: the same keys are set as before.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { parseJsonWith } from "./helpers/checked-json";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const FAKE_KEY = "sk-or-v1-FAKEFAKEFAKEFAKE0000";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-slug-cooldown-audit-${randomUUID()}.db`)}`;
});

afterEach(async () => {
  const { clearOpenRouterModelCooldowns } = await import("../src/lib/model-rotation");
  clearOpenRouterModelCooldowns();
});

const AuditRows = z.array(z.object({ payload: z.string() }));
const AuditPayload = z.record(z.string(), z.unknown());

async function slugAudits(userId: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  // Stored rows and their JSON are checked, not cast: a row or payload of another shape fails
  // here with what was wrong.
  const rows = AuditRows.parse(
    getDb().prepare("SELECT payload FROM audit_events WHERE kind = 'openrouter_slug_cooldown_set' AND user_id = ? ORDER BY rowid ASC").all(userId)
  );
  return rows.map((row) => parseJsonWith(AuditPayload, row.payload, "an openrouter_slug_cooldown_set audit payload"));
}

describe("openrouter_slug_cooldown_set (W9)", () => {
  it("audits a 404 as a catalog-wide cooldown with the provider's words, redacted", async () => {
    const { recordOpenRouterModelNotFound, isOpenRouterModelCoolingDown, isOpenRouterModelCoolingDownForUser } = await import("../src/lib/model-rotation");
    const userId = `slug-${randomUUID()}`;
    const body = JSON.stringify({ error: { code: 404, message: `No endpoints found for anthropic/claude-opus-4-8 (key ${FAKE_KEY})` } });
    const before = Date.now();
    expect(recordOpenRouterModelNotFound("anthropic/claude-opus-4-8", { status: 404, userId, detail: body })).toBe(true);

    // Routing unchanged: catalog-wide and per-user keys are both set.
    expect(isOpenRouterModelCoolingDown("anthropic/claude-opus-4-8")).toBe(true);
    expect(isOpenRouterModelCoolingDownForUser("anthropic/claude-opus-4-8", Date.now(), userId)).toBe(true);

    const rows = await slugAudits(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId, model: "anthropic/claude-opus-4-8", status: 404, scope: "catalog" });
    expect(Date.parse(String(rows[0]!.until))).toBeGreaterThanOrEqual(before + 6 * 60 * 60 * 1000 - 1000);
    expect(String(rows[0]!.providerDetail)).toContain("[provider detail: HTTP 404; model anthropic/claude-opus-4-8; code 404;");
    expect(String(rows[0]!.providerDetail)).toContain("No endpoints found");
    expect(JSON.stringify(rows[0])).not.toContain("FAKEFAKEFAKE");
  });

  it("audits a 403 as this user's cooldown, with the run id when the caller gives one", async () => {
    const { recordOpenRouterModelNotFound } = await import("../src/lib/model-rotation");
    const userId = `slug-403-${randomUUID()}`;
    expect(recordOpenRouterModelNotFound("openai/gpt-5.6-sol", { status: 403, userId, detail: "Your key doesn't have access to this model or region", runId: "run-slug" })).toBe(true);
    const rows = await slugAudits(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ model: "openai/gpt-5.6-sol", status: 403, scope: "user", runId: "run-slug" });
  });

  it("caps a long provider detail at 500 characters, still redacted (second pass, verifier GB-3)", async () => {
    const { recordOpenRouterModelNotFound } = await import("../src/lib/model-rotation");
    const { PROVIDER_ERROR_DETAIL_MAX } = await import("../src/lib/llm-errors");
    const userId = `slug-long-${randomUUID()}`;
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 10}`).join(" ");
    const body = JSON.stringify({
      error: { code: words(40), status: words(40), message: `key ${FAKE_KEY} ${words(400)}`, metadata: { provider_name: words(40), reasons: [words(80)], raw: words(200) } }
    });
    expect(recordOpenRouterModelNotFound("anthropic/claude-opus-4-8", { status: 404, userId, detail: body })).toBe(true);
    const detail = String((await slugAudits(userId))[0]!.providerDetail);
    expect(detail.length).toBeLessThanOrEqual(PROVIDER_ERROR_DETAIL_MAX);
    expect(detail).toMatch(/^\[provider detail: HTTP 404; model anthropic\/claude-opus-4-8; .*\.\.\.\]$/);
    expect(detail).not.toContain("FAKEFAKEFAKE");
  });

  it("writes nothing when no cooldown is set (a moderation 403) or no user is named", async () => {
    const { recordOpenRouterModelNotFound } = await import("../src/lib/model-rotation");
    const userId = `slug-none-${randomUUID()}`;
    const moderation = JSON.stringify({ error: { code: 403, message: "Input flagged by moderation", metadata: { reasons: ["violence"] } } });
    expect(recordOpenRouterModelNotFound("openai/gpt-5.6-sol", { status: 403, userId, detail: moderation })).toBe(false);
    expect(await slugAudits(userId)).toEqual([]);
    expect(recordOpenRouterModelNotFound("kimi-latest")).toBe(true);
    expect(await slugAudits("local")).toEqual([]);
  });
});
