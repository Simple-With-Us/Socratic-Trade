/**
 * web-ios-snapshot-parity fixture (zc/4741-ios-parity-2) — the SERVER half of the pin for the
 * three additive mobile-snapshot seams this wave shipped:
 *
 *   1. `policy.staleLimitOrderMinutes` + the compact `policy.riskRules` stop trio
 *      (stopLossPct / shortStopLossPct / trailingStopPct) — the phone's replace-at-market gate
 *      and Positions Protection line read them (ios OrderReplacement / PositionProtection).
 *   2. the snapshot's top-level `stopPlanBySymbol` — the compact { style, rationale } per-symbol
 *      projection of the dashboard's PositionStopPlan map, feeding the same Protection derive.
 *   3. the GET /api/mobile/notification-events receipt's `watchlistDigestEnabled` — the
 *      Settings → Delivery digest switch the phone now renders (the write side is the
 *      policy.patch bridge, pinned by test/mobile-policy-patch-digest-bridge.test.ts).
 *
 * Same pattern as test/policy-ios-contract-fixture.test.ts (the GET /api/policy ↔ FullPolicy
 * pin): this test drives the REAL mappers (mobileSnapshotPolicyProjection over a REAL stored
 * policy, mobileStopPlanProjection over REAL recorded stop-plan rows, and the REAL
 * notification-events route handler), asserts the wire shape, and pins the checked-in fixture
 * that ios/SocraticTradeTests decodes with the REAL Swift types (PolicySummary,
 * [String: MobileStopPlan], NotificationEventSettings) — so a rename on either side fails here
 * before it ever reaches Xcode.  A normal run asserts the fixture and never rewrites it
 * (ST-3900 precedent); refresh it deliberately with
 * `UPDATE_MOBILE_PARITY_FIXTURE=1 npx vitest run test/mobile-snapshot-parity-contract.test.ts`,
 * commit the regenerated fixture with the change, then re-run the iOS test to confirm the
 * Swift decoders still match.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let priorDatabaseUrl: string | undefined;
let directory: string;
beforeAll(() => {
  priorDatabaseUrl = process.env.DATABASE_URL;
  directory = mkdtempSync(join(tmpdir(), "st-mobile-parity-contract-"));
  process.env.DATABASE_URL = `file:${join(directory, "fixture.db")}`;
});
afterAll(() => {
  if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = priorDatabaseUrl;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

const __dirname = dirname(fileURLToPath(import.meta.url));
// Checked-in fixture consumed by ios/SocraticTradeTests/MobileSnapshotParityFixtureTests.swift
// as a bundled test resource (XcodeGen ships non-Swift files under the Fixtures folder — same
// mechanism as policy-contract.json).
const FIXTURE_PATH = resolve(__dirname, "../ios/SocraticTradeTests/Fixtures/mobile-snapshot-parity-contract.json");

// FIXED identity (not random): the receipt's revision hash derives from the user id, so the
// pinned fixture stays byte-stable across runs.
const FIXTURE_EMAIL = "mobile-parity-contract-fixture@example.com";

// Deliberately non-default values so a decoder reading the wrong key (or a default instead of
// the wire value) is caught rather than matching by coincidence.
const CONTRACT_STOP_RULES = { stopLossPct: 8, trailingStopPct: 3, shortStopLossPct: 5 };

describe("mobile snapshot parity contract <-> iOS fixture", () => {
  it("projects the additive seams the Swift decoders must match, and pins the fixture", async () => {
    const db = await import("../src/lib/db");
    const { mobileSnapshotPolicyProjection, mobileStopPlanProjection } = await import(
      "../src/lib/mobile-snapshot-contract"
    );
    const { resolveRequestUserFromEmail } = await import("../src/lib/request-user");
    const userId = resolveRequestUserFromEmail(FIXTURE_EMAIL).userId;

    // A REAL stored policy (defaults + explicit overrides), exactly what the snapshot route
    // projects — not a hand-typed literal.
    db.setPolicy(
      {
        ...db.getPolicy(userId),
        staleLimitOrderMinutes: 20,
        riskRules: {
          ...db.getPolicy(userId).riskRules,
          stopLossPct: CONTRACT_STOP_RULES.stopLossPct,
          trailingStopPct: CONTRACT_STOP_RULES.trailingStopPct,
          shortStopLossPct: CONTRACT_STOP_RULES.shortStopLossPct
        }
      },
      userId
    );
    const policyProjection = mobileSnapshotPolicyProjection(db.getPolicy(userId));

    // The wire contract the Swift PolicySummary decoder must match.
    expect(policyProjection.staleLimitOrderMinutes).toBe(20);
    expect(policyProjection.riskRules).toEqual({
      stopLossPct: CONTRACT_STOP_RULES.stopLossPct,
      shortStopLossPct: CONTRACT_STOP_RULES.shortStopLossPct,
      trailingStopPct: CONTRACT_STOP_RULES.trailingStopPct
    });
    // The pre-existing keys are untouched by the projection.
    expect(policyProjection.requireTypedConfirmation).toBe(true);
    expect(policyProjection.accountNumber).toBeNull();

    // REAL stop-plan rows through the real writer, then the real projection.  Only style +
    // rationale survive (avgCost/side/openingOrderId are display-irrelevant on the phone).
    const accountNumber = "PARITY-FIXTURE-ACCT";
    db.recordStopPlan(accountNumber, "NVDA", "atr", "Trail the runner", 120, userId);
    db.recordStopPlan(accountNumber, "SOFI", "none", "Deliberate lot sizing", 15, userId, new Date().toISOString(), "short");
    const plans = db.getStopPlans(accountNumber, userId);
    expect(plans.NVDA?.style).toBe("atr");
    expect(plans.SOFI?.style).toBe("none");
    const planProjection = mobileStopPlanProjection(plans);
    expect(planProjection).toEqual({
      NVDA: { style: "atr", rationale: "Trail the runner" },
      SOFI: { style: "none", rationale: "Deliberate lot sizing" }
    });

    // The REAL notification-events receipt (route handler, not a copy of its shape): the digest
    // flag rides beside `events`, and `watchlist_digest` itself stays OUT of the events list
    // (the flag is notification_prefs state, not an event toggle).
    db.setNotifyPrefs(userId, { watchlistDigestEnabled: true });
    const { GET } = await import("../app/api/mobile/notification-events/route");
    const response = await GET(
      new Request("http://localhost/api/mobile/notification-events", {
        headers: { "x-authenticated-user-email": FIXTURE_EMAIL }
      })
    );
    expect(response.status).toBe(200);
    const receipt = (await response.json()) as { watchlistDigestEnabled?: boolean; events: Array<{ id: string }> };
    expect(receipt.watchlistDigestEnabled).toBe(true);
    expect(receipt.events.some((event) => event.id === "watchlist_digest")).toBe(false);

    const serialized = `${JSON.stringify(
      { policy: policyProjection, stopPlanBySymbol: planProjection, notificationEvents: receipt },
      null,
      2
    )}\n`;
    if (process.env.UPDATE_MOBILE_PARITY_FIXTURE === "1") {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
      writeFileSync(FIXTURE_PATH, serialized, "utf8");
    } else {
      expect(
        readFileSync(FIXTURE_PATH, "utf8"),
        "checked-in iOS mobile-parity fixture is stale: regenerate it with UPDATE_MOBILE_PARITY_FIXTURE=1 npx vitest run test/mobile-snapshot-parity-contract.test.ts and commit the result with your change"
      ).toBe(serialized);
    }
  });
});
