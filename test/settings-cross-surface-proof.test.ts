/**
 * Cross-surface proof — the SAME user, both directions, real handlers.
 *
 * Mobile `policy.patch` (queued command through the real worker) writes are
 * read back through the real GET /api/policy handler; web PUT /api/policy
 * writes are read back through getPolicy (the mobile monitor's policy source).
 * The overnight cap toggle/value/clear sequence is included, and the sequence
 * ends restored to the state captured before it ran.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
  vi.resetModules();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `st-cross-surface-${randomUUID()}.db`)}`;
});

afterEach(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

function putPolicy(body: Record<string, unknown>) {
  return new Request("http://localhost/api/policy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

function getPolicyRequest() {
  return new Request("http://localhost/api/policy", { method: "GET" });
}

describe("settings cross-surface proof", () => {
  it("mobile and web writes read back through each other's surface, cap clear included, ending restored", async () => {
    const { GET, PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const { queueMobileCommand, processPendingMobileCommands, listMobileCommands } = await import(
      "../src/lib/mobile-api"
    );
    const userId = DEFAULT_REQUEST_USER_ID;

    async function webGet() {
      const response = await GET(getPolicyRequest());
      expect(response.status).toBe(200);
      return (await response.json()) as Record<string, unknown>;
    }

    async function mobilePatch(patch: Record<string, unknown>) {
      const { command } = queueMobileCommand({ userId, commandType: "policy.patch", payload: { patch } });
      await processPendingMobileCommands({ limit: 5 });
      const finished = listMobileCommands({ userId }).find((item) => item.id === command.id);
      expect(finished?.status).toBe("succeeded");
    }

    // State captured before the sequence — the restore target.
    const before = await webGet();
    const beforeTouched = {
      maxGrossExposurePct: before.maxGrossExposurePct,
      overnightLiquidityCapEnabled: before.overnightLiquidityCapEnabled,
      maxOrderPctOfOvernightVolume: before.maxOrderPctOfOvernightVolume
    };

    // (1) Mobile patch sets maxGrossExposurePct 42 → the web GET shows 42.
    await mobilePatch({ maxGrossExposurePct: 42 });
    expect((await webGet()).maxGrossExposurePct).toBe(42);

    // (2) Web PUT sets maxGrossExposurePct 55 → getPolicy (the mobile
    // monitor's source) shows 55.
    expect((await PUT(putPolicy({ maxGrossExposurePct: 55 }))).status).toBe(200);
    expect(getPolicy(userId).maxGrossExposurePct).toBe(55);

    // (3) Mobile patch enables the overnight cap at 5 → the web GET shows true/5.
    await mobilePatch({ overnightLiquidityCapEnabled: true, maxOrderPctOfOvernightVolume: 5 });
    const afterCapSet = await webGet();
    expect(afterCapSet.overnightLiquidityCapEnabled).toBe(true);
    expect(afterCapSet.maxOrderPctOfOvernightVolume).toBe(5);

    // (4) Mobile patch clears the cap value with null → the web GET shows the
    // value as null (the stored cleared state, never refilled with 10).
    await mobilePatch({ maxOrderPctOfOvernightVolume: null });
    const afterCapClear = await webGet();
    expect(afterCapClear.overnightLiquidityCapEnabled).toBe(true);
    expect(afterCapClear.maxOrderPctOfOvernightVolume).toBeNull();

    // (5) Restore: mobile patch puts the cap pair back; web PUT clears
    // maxGrossExposurePct (null → key absent → default refills on read).
    await mobilePatch({ maxOrderPctOfOvernightVolume: 10, overnightLiquidityCapEnabled: false });
    expect((await PUT(putPolicy({ maxGrossExposurePct: null }))).status).toBe(200);

    const after = await webGet();
    expect({
      maxGrossExposurePct: after.maxGrossExposurePct,
      overnightLiquidityCapEnabled: after.overnightLiquidityCapEnabled,
      maxOrderPctOfOvernightVolume: after.maxOrderPctOfOvernightVolume
    }).toEqual(beforeTouched);
  });
});
