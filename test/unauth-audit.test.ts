// ST-4727 review: a failed audit write must not abort the caller's rejection response.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({
  audit: () => {
    throw new Error("disk I/O error");
  }
}));

import { auditRejectionWithinBudget } from "../src/lib/unauth-audit";
import { RATE_LIMITS, resetRateLimiter } from "../src/lib/rate-limit";

describe("auditRejectionWithinBudget", () => {
  it("keeps the rejection response path intact when the audit write fails", () => {
    resetRateLimiter();
    // The mocked audit write throws; the helper must answer false, not throw.
    expect(auditRejectionWithinBudget("kind_x", { reason: "signature" }, RATE_LIMITS.congressWebhookUnauthAggregate)).toBe(false);
  });

  it("answers false without throwing for every rejected call while the write keeps failing", () => {
    resetRateLimiter();
    const limits = { limit: 3, windowMs: 60_000 };
    for (let i = 0; i < 5; i++) {
      expect(auditRejectionWithinBudget("kind_y", { attempt: i }, limits)).toBe(false);
    }
  });
});
