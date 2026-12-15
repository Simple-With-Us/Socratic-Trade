/**
 * `policy.patch` settings parity — the extended field set the iPhone settings
 * surface writes: one representative of each new class applies and reads back
 * through getPolicy, an invalid enum is refused at queue time with the named
 * error and leaves the policy untouched, explicit nulls clear (the web's
 * "key absent, default refills on read" end state), and expectedCurrent
 * preconditions guard the new text fields.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const originalDatabaseUrl = process.env.DATABASE_URL;

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-mobile-policy-parity-${randomUUID()}.db`)}`;
});

afterAll(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

async function seedUser(policy: Record<string, unknown>) {
  const { getPolicy, setPolicy } = await import("../src/lib/db");
  const userId = `mobile-parity-${randomUUID()}`;
  setPolicy({ ...getPolicy(userId), ...policy }, userId);
  return userId;
}

async function runPatch(userId: string, payload: Record<string, unknown>) {
  const { queueMobileCommand, processPendingMobileCommands, listMobileCommands } = await import(
    "../src/lib/mobile-api"
  );
  const { command } = queueMobileCommand({ userId, commandType: "policy.patch", payload });
  await processPendingMobileCommands({ limit: 5 });
  const finished = listMobileCommands({ userId }).find((item) => item.id === command.id);
  if (!finished) throw new Error("command vanished from the queue");
  return finished;
}

describe("policy.patch settings parity", () => {
  it("applies one representative of each new field class and reads it back via getPolicy", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const userId = await seedUser({});

    const finished = await runPatch(userId, {
      patch: {
        // A new numeric (bounded 0..1).
        maxAvgCorrelation: 0.5,
        // A new boolean.
        atrStops: false,
        // A new enum scalar.
        socraticOverrideMode: "propose",
        // A riskRules accuracy-breaker field and the symbol-lock enum.
        riskRules: { accuracyBreakerConsecutiveLosses: 4, symbolLockAction: "close_only" },
        // A taxSettings enum.
        taxSettings: { washSaleHandling: "block" },
        // universeFloor deep merge.
        universeFloor: { minPrice: 5 },
        // tuning deep merge.
        tuning: { volTargeting: true },
        // triggerSettings deep merge.
        triggerSettings: { mode: "event" },
        // Collections / maps / pin.
        permittedOrderTypes: ["market", "limit", "market"],
        sectorCaps: { Technology: 40 },
        rotationPin: { green: "claude-fable-latest", label: "parity probe", weights: { "claude-fable-latest": 50 } }
      }
    });

    expect(finished.status).toBe("succeeded");
    const policy = getPolicy(userId);
    expect(policy.maxAvgCorrelation).toBe(0.5);
    expect(policy.atrStops).toBe(false);
    expect(policy.socraticOverrideMode).toBe("propose");
    expect(policy.riskRules.accuracyBreakerConsecutiveLosses).toBe(4);
    expect(policy.riskRules.symbolLockAction).toBe("close_only");
    expect(policy.taxSettings?.washSaleHandling).toBe("block");
    expect(policy.universeFloor?.minPrice).toBe(5);
    expect(policy.tuning?.volTargeting).toBe(true);
    expect(policy.triggerSettings?.mode).toBe("event");
    // Deduped on the way in.
    expect(policy.permittedOrderTypes).toEqual(["market", "limit"]);
    expect(policy.sectorCaps.Technology).toBe(40);
    expect(policy.rotationPin?.green).toBe("claude-fable-latest");
    expect(policy.rotationPin?.label).toBe("parity probe");
    expect(policy.rotationPin?.weights).toEqual({ "claude-fable-latest": 50 });
  });

  it("refuses an invalid enum value with the named error and leaves the policy untouched", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const { queueMobileCommand, MobileCommandValidationError } = await import("../src/lib/mobile-api");
    const userId = await seedUser({ socraticOverrideMode: "off" });

    expect(() =>
      queueMobileCommand({
        userId,
        commandType: "policy.patch",
        payload: { patch: { socraticOverrideMode: "yolo" } }
      })
    ).toThrow(MobileCommandValidationError);
    expect(() =>
      queueMobileCommand({
        userId,
        commandType: "policy.patch",
        payload: { patch: { socraticOverrideMode: "yolo" } }
      })
    ).toThrow("socraticOverrideMode must be off, propose, or execute.");
    expect(getPolicy(userId).socraticOverrideMode).toBe("off");
  });

  it("an explicit null clears a top-level field back to the default/absent end state", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    const userId = await seedUser({ maxGrossExposurePct: 42 });
    expect(getPolicy(userId).maxGrossExposurePct).toBe(42);

    const finished = await runPatch(userId, { patch: { maxGrossExposurePct: null } });
    expect(finished.status).toBe("succeeded");
    // Key deleted on write; mergePolicy refills the shipped default on read.
    expect(getPolicy(userId).maxGrossExposurePct).toBe(DEFAULT_POLICY.maxGrossExposurePct);
  });

  it("an explicit null clears a nested riskRules subfield", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    const userId = await seedUser({});
    const seeded = await runPatch(userId, { patch: { riskRules: { takeProfitTrimPct: 25 } } });
    expect(seeded.status).toBe("succeeded");
    expect(getPolicy(userId).riskRules.takeProfitTrimPct).toBe(25);

    const cleared = await runPatch(userId, { patch: { riskRules: { takeProfitTrimPct: null } } });
    expect(cleared.status).toBe("succeeded");
    expect(getPolicy(userId).riskRules.takeProfitTrimPct).toBe(DEFAULT_POLICY.riskRules.takeProfitTrimPct);
  });

  it("an explicit null clears notificationSettings.enabledEvents back to the default set", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    const userId = await seedUser({});
    const seeded = await runPatch(userId, {
      patch: { notificationSettings: { enabledEvents: ["order_filled"] } }
    });
    expect(seeded.status).toBe("succeeded");
    expect(getPolicy(userId).notificationSettings.enabledEvents).toEqual(["order_filled"]);

    const cleared = await runPatch(userId, {
      patch: { notificationSettings: { enabledEvents: null } }
    });
    expect(cleared.status).toBe("succeeded");
    expect(getPolicy(userId).notificationSettings.enabledEvents).toEqual(
      DEFAULT_POLICY.notificationSettings.enabledEvents
    );
  });

  it("guards socraticOverrideMode with an expectedCurrent precondition: match applies, mismatch refuses", async () => {
    const { getPolicy } = await import("../src/lib/db");
    const userId = await seedUser({ socraticOverrideMode: "off" });

    const matched = await runPatch(userId, {
      patch: { socraticOverrideMode: "propose" },
      expectedCurrent: { socraticOverrideMode: "off" }
    });
    expect(matched.status).toBe("succeeded");
    expect(getPolicy(userId).socraticOverrideMode).toBe("propose");

    const mismatched = await runPatch(userId, {
      patch: { socraticOverrideMode: "execute" },
      expectedCurrent: { socraticOverrideMode: "off" }
    });
    expect(mismatched.status).toBe("failed");
    expect(mismatched.error).toContain("socraticOverrideMode changed since this was sent");
    expect(getPolicy(userId).socraticOverrideMode).toBe("propose");
  });
});
