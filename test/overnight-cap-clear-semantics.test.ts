/**
 * Overnight liquidity cap — clear semantics (Jet seq 585).
 *
 * The regression: #5589 shipped a 10% default for maxOrderPctOfOvernightVolume in
 * DEFAULT_POLICY.  The web save path strips a cleared field's `null` to an ABSENT key
 * (stripNullsDeep), and mergePolicy's default spread then refills 10 on every read — so an
 * ENABLED account at 2% that blanked the field silently reloaded ENABLED AT 10%, the exact
 * opposite of this field's contract ("cleared while enabled blocks",
 * overnight_liquidity_cap_unset).  On the phone, a null patch was not a clear at all: it
 * coerced silently to 0 (Number(null)) inside finiteNumber.
 *
 * The contract these fixtures pin, on disposable save/reload round trips only (no real
 * policy, no trades):
 *   - "never set" (absent in storage) is distinct from "explicitly cleared" (stored null);
 *   - a clear survives reload AND unrelated saves, on web and phone alike;
 *   - while the toggle is on, a cleared value blocks (fail closed) — it never inherits
 *     the shipped default; reset-to-default is an explicit act (type the value);
 *   - the phone can SET and CLEAR the value (numeric patch / explicit null patch,
 *     both with expectedCurrent preconditions) — the same clear the console has,
 *     per Jay's 2026-12-14 settings-parity directive (the #5591 phone contract
 *     rejected the null; parity supersedes that on this surface only — the stored
 *     tri-state semantics are unchanged);
 *   - an off account stays off through all of it.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `st-overnight-clear-${randomUUID()}.db`)}`;
});

function putPolicy(body: Record<string, unknown>) {
  return new Request("http://localhost/api/policy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

/** The gate's verdict for a reloaded policy, via the same pure evaluator policy.ts calls. */
async function gateFor(policy: { overnightLiquidityCapEnabled?: boolean; maxOrderPctOfOvernightVolume?: number | null }) {
  const { evaluateOvernightLiquidityCap } = await import("../src/lib/overnight-liquidity");
  return evaluateOvernightLiquidityCap({
    enabled: policy.overnightLiquidityCapEnabled === true,
    pct: policy.maxOrderPctOfOvernightVolume,
    isOpening: true,
    marketHours: "all_day_hours",
    estimatedNotional: 1_000,
    gaugeDollarVolume: 500_000,
    symbol: "TSLA"
  });
}

describe("web /api/policy — overnight cap clear semantics", () => {
  it("an enabled account that clears its cap reloads CLEARED and blocks — never refilled with the 10% default", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");

    expect((await PUT(putPolicy({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: 2 }))).status).toBe(200);
    const afterSet = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(afterSet.overnightLiquidityCapEnabled).toBe(true);
    expect(afterSet.maxOrderPctOfOvernightVolume).toBe(2);

    expect((await PUT(putPolicy({ maxOrderPctOfOvernightVolume: null }))).status).toBe(200);
    const afterClear = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(afterClear.overnightLiquidityCapEnabled).toBe(true);
    // The regression read 10 here.  Cleared is a stored state of its own.
    expect(afterClear.maxOrderPctOfOvernightVolume).toBeNull();

    const verdict = await gateFor(afterClear);
    expect(verdict.verdict).toBe("block");
    if (verdict.verdict === "block") expect(verdict.reason).toContain("overnight_liquidity_cap_unset");
  });

  it("never set is distinct from cleared: a fresh account reads the shipped 10% default, and enabling alone keeps it", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");

    const fresh = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(fresh.overnightLiquidityCapEnabled).toBe(false);
    expect(fresh.maxOrderPctOfOvernightVolume).toBe(10);

    expect((await PUT(putPolicy({ overnightLiquidityCapEnabled: true }))).status).toBe(200);
    const enabled = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(enabled.maxOrderPctOfOvernightVolume).toBe(10);
    const verdict = await gateFor(enabled);
    expect(verdict.verdict).toBe("pass");
    if (verdict.verdict === "pass") expect(verdict.capNotional).toBe(50_000);
  });

  it("a clear survives an unrelated save", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");

    await PUT(putPolicy({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: 2 }));
    await PUT(putPolicy({ maxOrderPctOfOvernightVolume: null }));
    expect((await PUT(putPolicy({ maxQuoteAgeSec: 30 }))).status).toBe(200);

    const reloaded = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(reloaded.maxQuoteAgeSec).toBe(30);
    expect(reloaded.overnightLiquidityCapEnabled).toBe(true);
    expect(reloaded.maxOrderPctOfOvernightVolume).toBeNull();
  });

  it("a cleared cap is set again by typing a value — reset is an explicit act, not a blanking side effect", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");

    await PUT(putPolicy({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: 2 }));
    await PUT(putPolicy({ maxOrderPctOfOvernightVolume: null }));
    expect((await PUT(putPolicy({ maxOrderPctOfOvernightVolume: 4 }))).status).toBe(200);

    const reloaded = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(reloaded.maxOrderPctOfOvernightVolume).toBe(4);
    const verdict = await gateFor(reloaded);
    expect(verdict.verdict).toBe("pass");
    if (verdict.verdict === "pass") expect(verdict.capNotional).toBe(20_000);
  });

  it("clearing in the same save that enables the cap blocks from the start", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");

    expect((await PUT(putPolicy({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: null }))).status).toBe(200);
    const reloaded = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(reloaded.overnightLiquidityCapEnabled).toBe(true);
    expect(reloaded.maxOrderPctOfOvernightVolume).toBeNull();
    expect((await gateFor(reloaded)).verdict).toBe("block");
  });

  it("an off account stays off through a clear — and enabling it later meets the cleared value, not the default", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");

    await PUT(putPolicy({ maxOrderPctOfOvernightVolume: 2 }));
    await PUT(putPolicy({ maxOrderPctOfOvernightVolume: null }));
    const off = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(off.overnightLiquidityCapEnabled).toBe(false);
    expect(off.maxOrderPctOfOvernightVolume).toBeNull();
    expect((await gateFor(off)).verdict).toBe("not_applicable");

    expect((await PUT(putPolicy({ overnightLiquidityCapEnabled: true }))).status).toBe(200);
    const on = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(on.maxOrderPctOfOvernightVolume).toBeNull();
    expect((await gateFor(on)).verdict).toBe("block");
  });
});

describe("mobile policy.patch — overnight cap clear contract", () => {
  async function seedUser(policy: Record<string, unknown>) {
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const userId = `overnight-clear-${randomUUID()}`;
    setPolicy({ ...getPolicy(userId), ...policy } as never, userId);
    return userId;
  }

  async function runPatch(userId: string, payload: Record<string, unknown>) {
    const { queueMobileCommand, processPendingMobileCommands, listMobileCommands } = await import("../src/lib/mobile-api");
    const { command } = queueMobileCommand({ userId, commandType: "policy.patch", payload });
    await processPendingMobileCommands({ limit: 5 });
    const finished = listMobileCommands({ userId }).find((item) => item.id === command.id);
    if (!finished) throw new Error("command vanished from the queue");
    return finished;
  }

  it("a null patch CLEARS the stored value — stored null, gate blocks, no silent 0 and no default refill", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const userId = await seedUser({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: 2 });

    const finished = await runPatch(userId, { patch: { maxOrderPctOfOvernightVolume: null } });
    expect(finished.status).toBe("succeeded");
    // The phone now performs the console's clear verbatim: a stored null of its own,
    // not 0 (the pre-#5591 coercion) and not the shipped 10% default.
    const reloaded = getPolicy(userId);
    expect(reloaded.maxOrderPctOfOvernightVolume).toBeNull();
    expect(reloaded.overnightLiquidityCapEnabled).toBe(true);
    expect((await gateFor(reloaded)).verdict).toBe("block");
  });

  it("a clear honours expectedCurrent preconditions: a match clears, a mismatch refuses and changes nothing", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const userId = await seedUser({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: 2 });

    const mismatched = await runPatch(userId, {
      patch: { maxOrderPctOfOvernightVolume: null },
      expectedCurrent: { maxOrderPctOfOvernightVolume: 9 }
    });
    expect(mismatched.status).toBe("failed");
    expect(mismatched.error).toContain("maxOrderPctOfOvernightVolume changed since this was sent");
    expect(getPolicy(userId).maxOrderPctOfOvernightVolume).toBe(2);

    const matched = await runPatch(userId, {
      patch: { maxOrderPctOfOvernightVolume: null },
      expectedCurrent: { maxOrderPctOfOvernightVolume: 2 }
    });
    expect(matched.status).toBe("succeeded");
    expect(getPolicy(userId).maxOrderPctOfOvernightVolume).toBeNull();
  });

  it("applies a numeric patch", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const userId = await seedUser({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: 2 });

    const finished = await runPatch(userId, { patch: { maxOrderPctOfOvernightVolume: 3 } });
    expect(finished.status).toBe("succeeded");
    expect(getPolicy(userId).maxOrderPctOfOvernightVolume).toBe(3);
  });

  it("honours expectedCurrent preconditions: a match applies, a mismatch refuses and changes nothing", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const userId = await seedUser({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: 2 });

    const matched = await runPatch(userId, {
      patch: { maxOrderPctOfOvernightVolume: 3 },
      expectedCurrent: { maxOrderPctOfOvernightVolume: 2 }
    });
    expect(matched.status).toBe("succeeded");
    expect(getPolicy(userId).maxOrderPctOfOvernightVolume).toBe(3);

    const mismatched = await runPatch(userId, {
      patch: { maxOrderPctOfOvernightVolume: 4 },
      expectedCurrent: { maxOrderPctOfOvernightVolume: 9 }
    });
    expect(mismatched.status).toBe("failed");
    expect(mismatched.error).toContain("maxOrderPctOfOvernightVolume changed since this was sent");
    expect(getPolicy(userId).maxOrderPctOfOvernightVolume).toBe(3);
  });

  it("reads a cleared value as null for preconditions — distinct from the 10% default — and a numeric patch lifts the clear", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const userId = await seedUser({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: null });
    expect(getPolicy(userId).maxOrderPctOfOvernightVolume).toBeNull();

    const finished = await runPatch(userId, {
      patch: { maxOrderPctOfOvernightVolume: 5 },
      expectedCurrent: { maxOrderPctOfOvernightVolume: null }
    });
    expect(finished.status).toBe("succeeded");
    expect(getPolicy(userId).maxOrderPctOfOvernightVolume).toBe(5);
  });

  it("an unrelated mobile patch preserves a stored clear", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const userId = await seedUser({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: null });

    const finished = await runPatch(userId, { patch: { maxOrderNotional: 5_000 } });
    expect(finished.status).toBe("succeeded");
    const reloaded = getPolicy(userId);
    expect(reloaded.maxOrderNotional).toBe(5_000);
    expect(reloaded.maxOrderPctOfOvernightVolume).toBeNull();
    expect((await gateFor(reloaded)).verdict).toBe("block");
  });
});

describe("console guardrails — cleared-field honesty for the overnight cap", () => {
  it("reports no default fallback for a cleared overnight cap, while default-backed fields keep theirs", async () => {
    const { clearedFallback } = await import("../app/console/lib/policy-diff");
    const { ALL_DEFS } = await import("../app/console/guardrails/field-defs");
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    const defByPath = (path: string) => {
      const def = ALL_DEFS.find((d) => d.path === path);
      if (!def) throw new Error(`No guardrails FieldDef for ${path}`);
      return def;
    };

    // Clearing this field does NOT bring the 10% back — the console must not claim it does.
    expect(clearedFallback(defByPath("maxOrderPctOfOvernightVolume"))).toBeUndefined();
    // The generic contract is untouched for fields the server really does refill.
    expect(clearedFallback(defByPath("riskRules.stopLossPct"))).toBe(DEFAULT_POLICY.riskRules.stopLossPct);
    expect(clearedFallback(defByPath("maxOrderPctOfAdv"))).toBe(DEFAULT_POLICY.maxOrderPctOfAdv);
  });
});
