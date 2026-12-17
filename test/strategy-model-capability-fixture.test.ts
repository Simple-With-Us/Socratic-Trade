/**
 * ST-4723 (M4 picker gap): ONE shared read-only per-model capability — "available" (explicitly
 * admitted by the serving broker's reported set), "unverified" (an explicit model whose
 * acceptance is not broker-confirmed: the explicit opt-in stays visible and selectable, flagged)
 * and "unknown" (the broker cannot report capabilities: shown as unknown, NEVER as verified, and
 * never a reason to hide an explicit opt-in such as MiniMax M4's).  Broker readiness alone must
 * never produce "available", and a model id merged into this repo is source evidence, not proof
 * the deployed broker or installed CLI accepts a turn.
 *
 * This file is the SERVER half of the pin, in the test/policy-ios-contract-fixture.test.ts
 * style: it drives the REAL state machine and registry (never a hand-typed literal), drives the
 * REAL mobile strategy-models GET route for the Flash-only-admitted class, and pins the
 * checked-in fixture that ios/SocraticTradeTests/StrategyModelCapabilityTests.swift decodes with
 * the REAL StrategyModelOption type — so the web payload and the Swift decoder are pinned
 * together and the three fixture classes stay proven on BOTH sides.  A normal run asserts the
 * fixture and never rewrites it; refresh it deliberately with
 * UPDATE_STRATEGY_CAPABILITY_FIXTURE=1 npx vitest run test/strategy-model-capability-fixture.test.ts
 * after a deliberate registry/machine change, and commit the regenerated fixture with that change.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const __dirname = dirname(fileURLToPath(import.meta.url));

// Checked-in fixture consumed by ios/SocraticTradeTests/StrategyModelCapabilityTests.swift as a
// bundled test resource (XcodeGen picks up non-Swift files under the SocraticTradeTests folder
// path automatically — see ios/project.yml and the policy-contract.json precedent).
const FIXTURE_PATH = resolve(__dirname, "../ios/SocraticTradeTests/Fixtures/strategy-model-capability.json");

/** One catalog entry exactly as the wire carries it (the shape StrategyModelOption decodes). */
interface FixtureOption {
  id: string;
  label: string;
  provider: string;
  available: boolean;
  capability?: string;
}

beforeEach(() => {
  vi.resetModules();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-strategy-capability-${randomUUID()}.db`)}`;
});

describe("shared per-model capability: state machine and registry (ST-4723)", () => {
  // -- Fixture class (a): Flash-only admitted -----------------------------------------------
  // The deployed minimax Code CLI broker's reported set admits exactly MiniMax-M3.1-Flash: Flash
  // is "available"; MiniMax-M4 — added to the BROKER SOURCE by PR #5569, never confirmed on the
  // deployed broker — is "unverified" (explicit opt-in, flagged, never auto-available).
  it("a) Flash-only admitted: Flash available, MiniMax-M4 unverified and never readiness-available", async () => {
    const catalog = await import("../src/lib/llm-model-catalog");
    const { modelCapabilityFromBrokerRecord, MINIMAX_CODE_CLI_BROKER_RECORD } = catalog;

    // The registry itself is the Flash-only set, pinned so widening it is a deliberate, reviewed
    // edit (fixture class (b) already proves the machine for the widened state).
    expect(MINIMAX_CODE_CLI_BROKER_RECORD.reportsCapabilities).toBe(true);
    expect([...MINIMAX_CODE_CLI_BROKER_RECORD.admittedModels]).toEqual(["MiniMax-M3.1-Flash"]);

    expect(modelCapabilityFromBrokerRecord(MINIMAX_CODE_CLI_BROKER_RECORD, "MiniMax-M3.1-Flash")).toBe("available");
    // Case-insensitive wire-id matching, like the broker contract.
    expect(modelCapabilityFromBrokerRecord(MINIMAX_CODE_CLI_BROKER_RECORD, "minimax-m3.1-flash")).toBe("available");
    expect(modelCapabilityFromBrokerRecord(MINIMAX_CODE_CLI_BROKER_RECORD, "MiniMax-M4")).toBe("unverified");
    // Readiness is not an input: the machine answers from the reported set alone.
    expect(modelCapabilityFromBrokerRecord(MINIMAX_CODE_CLI_BROKER_RECORD, "MiniMax-M4")).not.toBe("available");
  });

  it("a) through the real mobile GET route: minimax route on Code CLI marks Flash available and M4 unverified", async () => {
    const email = "capability-owner@example.com";
    vi.stubEnv("PRIMARY_USER_EMAIL", email);
    vi.stubEnv("CODE_CLI_ENABLED", "true");
    vi.stubEnv("CODE_CLI_OWNER_EMAIL", email);
    vi.stubEnv("CODE_CLI_OWNER_USER_ID", "local");
    vi.stubEnv("CODE_CLI_BROKER_URL", "https://broker.internal/generate");
    vi.stubEnv("CODE_CLI_BROKER_TOKEN", "test-broker-token");

    const db = await import("../src/lib/db");
    const { userIdForEmail } = await import("../src/lib/auth/identity");
    expect(userIdForEmail(email)).toBe("local");
    const { setUserSetting } = await import("../src/lib/db-settings");
    setUserSetting("local", "llm_route_minimax", "code-cli");

    const accountId = randomUUID();
    db.upsertConnectedAccount({ id: accountId, userId: "local", broker: "alpaca", environment: "paper", accountNumber: accountId, label: "Capability", isActive: true });

    const route = await import("../app/api/mobile/strategy-models/route");
    // Code CLI enabled requires a verified identity source on the request (request-user.ts).
    const read = await route.GET(new Request(`http://localhost/api/mobile/strategy-models?accountId=${accountId}`, {
      headers: { "x-authenticated-user-email": email, "x-authenticated-identity-source": "authjs-session" }
    })).json();
    const catalog = read.catalog as Array<{ id: string; label: string; provider: string; available: boolean; capability?: string }>;

    const flash = catalog.find((entry) => entry.id === "minimax-m3.1-flash");
    const m4 = catalog.find((entry) => entry.id === "minimax-m4");
    expect(flash).toBeDefined();
    expect(m4).toBeDefined();
    // The additive field sits beside the legacy enablement boolean, never replacing it.
    expect(Object.keys(flash!).sort()).toEqual(["available", "capability", "id", "label", "provider"]);
    expect(flash!.capability).toBe("available");
    expect(flash!.available).toBe(true);
    // M4 on the Flash-only Code CLI route: explicitly opt-in-flagged, never readiness-available,
    // never silently normal.
    expect(m4!.capability).toBe("unverified");
    expect(m4!.capability).not.toBe("available");
    // The endpoint refuses M4 on this route (failover skips it; no paid fallback follows).
    const provider = await import("../src/lib/llm-provider");
    let caught: unknown;
    try { provider.resolveLlmEndpoint({ llmModel: "minimax-m4" }, "local"); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(provider.LlmModelUnavailableError);
    expect(provider.isUnavailableModelResolutionError(caught)).toBe(true);
    expect((caught as Error).message).toContain("minimax-m4");
    // Flash keeps resolving to the Code CLI endpoint unchanged.
    const flashEndpoint = provider.resolveLlmEndpoint({ llmModel: "minimax-m3.1-flash" }, "local");
    expect(flashEndpoint.url).toBe("code-cli://minimax/local");
    expect(flashEndpoint.model).toBe("MiniMax-M3.1-Flash");
    // Rotation must not draw M4 here either: the route-servability check (used by
    // eligibleRotationPool for picks and implicit failover) refuses it and admits Flash.
    expect(provider.modelServableOnUserRoute("minimax-m4", "local")).toBe(false);
    expect(provider.modelServableOnUserRoute("minimax-m3.1-flash", "local")).toBe(true);
    // The chat path refuses M4 too (the Kody finding: it used to reach the Flash-only chat Code
    // CLI adapter), degrading offline instead of sending the turn.
    const chat = await import("../src/lib/chat/llm");
    expect(chat.llmForModel("minimax-m4", "local")).toBeInstanceOf(chat.MockLLM);
    expect(chat.llmForModel("minimax-m3.1-flash", "local")).not.toBeInstanceOf(chat.MockLLM);
  });

  // -- Fixture class (b): exact MiniMax-M4 admitted ------------------------------------------
  // When the deployed broker's reported set explicitly contains MiniMax-M4, M4 is "available":
  // usable when explicitly selected, rendered normal, refused nowhere.  Widening the registry is
  // ONE edit (add "MiniMax-M4" to MINIMAX_CODE_CLI_BROKER_RECORD); this class proves the machine
  // handles that state today, and class (a)'s registry pin makes the flip deliberate.
  it("b) exact MiniMax-M4 admitted: usable when explicitly selected, rendered available", async () => {
    const catalog = await import("../src/lib/llm-model-catalog");
    const { modelCapabilityFromBrokerRecord } = catalog;
    const m4Admitted = { reportsCapabilities: true, admittedModels: ["MiniMax-M4"] };
    expect(modelCapabilityFromBrokerRecord(m4Admitted, "MiniMax-M4")).toBe("available");
    expect(modelCapabilityFromBrokerRecord(m4Admitted, "minimax-m4")).toBe("available");
    // The same set keeps non-members unverified: admission is per exact id, not per family.
    expect(modelCapabilityFromBrokerRecord(m4Admitted, "MiniMax-M3.1-Flash")).toBe("unverified");
    // The OpenRouter and native routes already admit the exact M4 id (its catalog row was
    // verified against OpenRouter's public list when PR #5569 added it), so M4 is usable when
    // explicitly selected there.
    const provider = await import("../src/lib/llm-provider");
    expect(provider.strategyModelCapability("minimax-m4", "u_someone-with-openrouter")).toBe("available");
  });

  // -- Fixture class (c): capability unknown --------------------------------------------------
  // A broker that cannot report capabilities leaves every model on the route "unknown": rendered
  // as unknown, NEVER as verified, and never a reason to hide the explicit M4 opt-in.
  it("c) capability unknown: cannot-report renders unknown, never verified, opt-in stays", async () => {
    const catalog = await import("../src/lib/llm-model-catalog");
    const { modelCapabilityFromBrokerRecord } = catalog;
    const cannotReport = { reportsCapabilities: false, admittedModels: ["MiniMax-M3.1-Flash"] };
    expect(modelCapabilityFromBrokerRecord(cannotReport, "MiniMax-M3.1-Flash")).toBe("unknown");
    expect(modelCapabilityFromBrokerRecord(cannotReport, "MiniMax-M4")).toBe("unknown");
    // No record at all (no broker answers for this id) is unknown too — never available.
    expect(modelCapabilityFromBrokerRecord(undefined, "MiniMax-M4")).toBe("unknown");
    expect(modelCapabilityFromBrokerRecord(cannotReport, undefined)).toBe("unknown");
    // A hand-typed id with no catalog row: nothing vouches for it, so unknown — never verified.
    const provider = await import("../src/lib/llm-provider");
    expect(provider.strategyModelCapability("my-lab/unlisted-model", "local")).toBe("unknown");
  });

  it("keeps MiniMax M4 out of every default and out of Select All (owner rulings)", async () => {
    const catalog = await import("../src/lib/llm-model-catalog");
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    // No model default exists at all (owner 2026-07-07); assert M4 nowhere in the shipped defaults.
    expect(DEFAULT_POLICY.llmModel).toBeUndefined();
    expect(DEFAULT_POLICY.redTeamLlmModel).toBeUndefined();
    expect(JSON.stringify(DEFAULT_POLICY)).not.toContain("minimax-m4");
    // Select All / rotation pool: M4 stays opt-in-only (pinned with #5572).
    expect(catalog.isRotationOptInOnly("minimax-m4")).toBe(true);
    expect(catalog.CATALOG_ROTATION_POOL).not.toContain("minimax-m4");
    expect(catalog.ROTATION_EXCLUDED_DISPLAY_SLUGS).toContain("minimax-m4");
  });
});

describe("strategy-model capability <-> ios StrategyModelOption contract fixture", () => {
  it("pins the checked-in Swift fixture to real machine/route output", async () => {
    const catalog = await import("../src/lib/llm-model-catalog");
    const { modelCapabilityFromBrokerRecord, MINIMAX_CODE_CLI_BROKER_RECORD } = catalog;

    // Every entry is computed from the REAL machine and registry — the fixture is a projection,
    // never a hand-typed literal.
    const entries: FixtureOption[] = [
      // (a) Flash-only admitted, through the real Code CLI record.
      {
        id: "minimax-m3.1-flash", label: "minimax-m3.1-flash — fast low-cost MiniMax reasoning",
        provider: "minimax", available: true,
        capability: modelCapabilityFromBrokerRecord(MINIMAX_CODE_CLI_BROKER_RECORD, "MiniMax-M3.1-Flash")
      },
      {
        id: "minimax-m4", label: "minimax-m4 — MiniMax M4",
        provider: "minimax", available: false,
        capability: modelCapabilityFromBrokerRecord(MINIMAX_CODE_CLI_BROKER_RECORD, "MiniMax-M4")
      },
      // (b) exact MiniMax-M4 admitted: the widened state the registry can flip to.
      {
        id: "minimax-m4-confirmed", label: "minimax-m4 — broker-reported set contains MiniMax-M4",
        provider: "minimax", available: true,
        capability: modelCapabilityFromBrokerRecord({ reportsCapabilities: true, admittedModels: ["MiniMax-M4"] }, "MiniMax-M4")
      },
      // (c) capability unknown: the broker cannot report.
      {
        id: "minimax-m4-unknown-broker", label: "minimax-m4 — broker cannot report capabilities",
        provider: "minimax", available: false,
        capability: modelCapabilityFromBrokerRecord({ reportsCapabilities: false, admittedModels: [] }, "MiniMax-M4")
      },
      // The legacy shape: no capability field (an older server) decodes nil and keeps the
      // legacy `available` behavior exactly.
      { id: "legacy-no-capability", label: "legacy entry from a server before the capability field", provider: "openai", available: false }
    ];
    // Sanity: the three classes really are three different states.
    expect(entries[0].capability).toBe("available");
    expect(entries[1].capability).toBe("unverified");
    expect(entries[3].capability).toBe("unknown");

    const payload = {
      // The document names the contract version, not a deployment fact.
      version: 1,
      catalog: entries
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    if (process.env.UPDATE_STRATEGY_CAPABILITY_FIXTURE === "1") {
      mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
      writeFileSync(FIXTURE_PATH, serialized, "utf8");
    } else {
      expect(
        readFileSync(FIXTURE_PATH, "utf8"),
        "checked-in iOS strategy-model capability fixture is stale: regenerate it with UPDATE_STRATEGY_CAPABILITY_FIXTURE=1 npx vitest run test/strategy-model-capability-fixture.test.ts and commit the result with your change"
      ).toBe(serialized);
    }
  });
});
