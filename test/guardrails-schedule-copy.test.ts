import { describe, expect, it } from "vitest";
import {
  EXTENDED_HOURS_ORDER_PERMISSION_NOTE,
  OVERNIGHT_ELIGIBILITY_NOTE,
  SCAN_POLICY_SUMMARY,
  overnightOrdersLine,
  scanPolicySummary
} from "../src/lib/guardrail-copy";
import { isRunAllowedNow } from "../src/lib/market-hours";
import { ALL_DEFS } from "../app/console/guardrails/field-defs";

/**
 * Jet's acceptance for the Guardrails wording fix (2026-12-08): the retired
 * "Run during extended hours" control is gone from both surfaces; the actual
 * 23/5 scan hours, the separate pre/post ORDER permission, and per-broker
 * overnight eligibility are what the surfaces state instead.
 */
describe("guardrails schedule copy: legacy fixtures render identical scan policy", () => {
  it("returns the same scan summary for false and true stored flags", () => {
    expect(scanPolicySummary(false)).toBe(SCAN_POLICY_SUMMARY);
    expect(scanPolicySummary(true)).toBe(SCAN_POLICY_SUMMARY);
    expect(scanPolicySummary(false)).toBe(scanPolicySummary(true));
    expect(scanPolicySummary(undefined)).toBe(SCAN_POLICY_SUMMARY);
  });

  it("the run gate itself ignores the stored flag at every instant", () => {
    // Sweep a full trading week (Sun Dec 6 – Sat Dec 12, 2026) in 30-minute steps:
    // scheduled and event-triggered scans share this one gate, so flag-invariance
    // here is the engine truth the copy states.
    const start = Date.UTC(2026, 11, 6, 0, 0);
    for (let offset = 0; offset < 7 * 24 * 2; offset++) {
      const at = new Date(start + offset * 30 * 60_000);
      expect(isRunAllowedNow(false, at)).toBe(isRunAllowedNow(true, at));
    }
  });

  it("pins the gate at the named sessions the copy describes", () => {
    // Overnight (Tue Dec 8, 2026, 2:00 AM ET): runs allowed, both flag values.
    expect(isRunAllowedNow(false, new Date("2026-12-08T07:00:00Z"))).toBe(true);
    expect(isRunAllowedNow(true, new Date("2026-12-08T07:00:00Z"))).toBe(true);
    // Daily pause (Tue Dec 8, 8:30 PM ET): no session, both flag values.
    expect(isRunAllowedNow(false, new Date("2026-12-09T01:30:00Z"))).toBe(false);
    expect(isRunAllowedNow(true, new Date("2026-12-09T01:30:00Z"))).toBe(false);
    // Weekend (Sat Dec 12, 12:00 PM ET): closed, both flag values.
    expect(isRunAllowedNow(false, new Date("2026-12-12T17:00:00Z"))).toBe(false);
    expect(isRunAllowedNow(true, new Date("2026-12-12T17:00:00Z"))).toBe(false);
    // Full-close holiday (Fri Dec 25, 2026, 12:00 PM ET): closed, both flag values.
    expect(isRunAllowedNow(false, new Date("2026-12-25T17:00:00Z"))).toBe(false);
    expect(isRunAllowedNow(true, new Date("2026-12-25T17:00:00Z"))).toBe(false);
  });
});

describe("guardrails schedule copy: the stated hours are the code's hours", () => {
  it("names every 23/5 session window and the pause", () => {
    expect(SCAN_POLICY_SUMMARY).toContain("overnight 9:00 PM – 4:00 AM ET");
    expect(SCAN_POLICY_SUMMARY).toContain("pre-market 4:00 AM – 9:30 AM ET");
    expect(SCAN_POLICY_SUMMARY).toContain("regular 9:30 AM – 4:00 PM ET");
    expect(SCAN_POLICY_SUMMARY).toContain("post-market 4:00 PM – 8:00 PM ET");
    expect(SCAN_POLICY_SUMMARY).toContain("8:00 PM – 9:00 PM ET daily pause");
    expect(SCAN_POLICY_SUMMARY).toContain("full-close holidays");
    expect(SCAN_POLICY_SUMMARY).toContain("no account setting turns them on or off");
  });

  it("never claims a scan is an order", () => {
    expect(SCAN_POLICY_SUMMARY.toLowerCase()).not.toContain("order");
  });
});

describe("guardrails schedule copy: order permission and overnight eligibility stay separate", () => {
  it("labels the pre/post permission as an order permission, not a scan control", () => {
    expect(EXTENDED_HOURS_ORDER_PERMISSION_NOTE).toContain("order permission");
    expect(EXTENDED_HOURS_ORDER_PERMISSION_NOTE).toContain("does not control when scans run");
    const def = ALL_DEFS.find((d) => d.path === "permitExtendedHours");
    expect(def?.label).toContain("orders");
    expect(def?.hint).toContain("order permission");
    expect(def?.hint).toContain("does not control when scans run");
  });

  it("states overnight eligibility per broker, with no guarantee anywhere", () => {
    const tradier = overnightOrdersLine("tradier");
    expect(tradier).toContain("Tradier");
    expect(tradier).toContain("does not route");
    const alpaca = overnightOrdersLine("alpaca");
    expect(alpaca).toContain("limit orders only");
    expect(alpaca).toContain("must be enabled for overnight trading");
    expect(overnightOrdersLine("robinhood")).toContain("select stocks/ETFs only");
    for (const broker of [undefined, "tradier", "alpaca", "alpaca-mcp", "robinhood", "public", "etoro", "webull"]) {
      expect(overnightOrdersLine(broker).toLowerCase()).not.toContain("guarantee");
    }
    expect(OVERNIGHT_ELIGIBILITY_NOTE).toContain("never guarantees");
  });

  it("the retired field def no longer promises a scan control", () => {
    const def = ALL_DEFS.find((d) => d.path === "runDuringExtendedHours");
    expect(def).toBeDefined();
    expect(def?.label).toBe("Scan hours");
    expect(def?.hint).toBe(SCAN_POLICY_SUMMARY);
    expect(def?.hint).not.toContain("Allows the system to run");
    expect(def?.label).not.toContain("extended hours");
  });
});
