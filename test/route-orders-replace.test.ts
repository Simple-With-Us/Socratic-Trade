import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, it, expect, vi, beforeEach } from "vitest";
import { resetDbForTesting, setPolicy } from "../src/lib/db";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { POST } from "../app/api/orders/replace-market/route";

beforeAll(() => {
  // Per-run temp DB (canonical repo pattern): keeps this test off the production
  // ./data/app.db and matches every other test that exercises setPolicy.
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-route-orders-replace-${randomUUID()}.db`)}`;
  resetDbForTesting();
});

vi.mock("../src/lib/account-mutation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/account-mutation")>();
  return {
    ...actual,
    withAccountMutation: vi.fn().mockImplementation(async (_opts, fn) => {
      const val = await fn({ assertOwned: vi.fn() });
      return { acquired: true, value: val };
    })
  };
});

vi.mock("../src/lib/order-replacement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/order-replacement")>();
  return {
    ...actual,
    replaceStaleLimitOrderWithMarket: vi.fn().mockResolvedValue({ replacementOrderId: "new-order-id" })
  };
});

vi.mock("../src/lib/broker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/broker")>();
  return {
    ...actual,
    getBrokerGateway: vi.fn().mockReturnValue({})
  };
});

vi.mock("../src/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/db")>();
  return {
    ...actual,
    getActiveConnectedAccount: vi.fn().mockReturnValue({
      accountNumber: "TEST_ACCOUNT",
      agenticAllowed: true
    })
  };
});

describe("POST /api/orders/replace-market", () => {
  beforeEach(() => {
    resetDbForTesting();
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "TEST_ACCOUNT", systemState: "active" }, "local");
  });

  it("should replace order", async () => {
    const req = new Request("http://localhost/api/orders/replace-market", {
      method: "POST",
      body: JSON.stringify({ orderId: "old-123" })
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { replacementOrderId?: string };
    expect(data.replacementOrderId).toBe("new-order-id");
  });

  it("answers a post-submit replacement failure with 409 placement_not_confirmed (ST-4727 BA-01)", async () => {
    const { ReplacementPlaceFailedError, replaceStaleLimitOrderWithMarket } = await import("../src/lib/order-replacement");
    // A failed replacement row cannot prove the broker never accepted the replacement, so
    // both failure sentences answer outcome "uncertain", never retryable or rejected.
    vi.mocked(replaceStaleLimitOrderWithMarket).mockRejectedValueOnce(
      new ReplacementPlaceFailedError("Broker rejected the replacement order (state: rejected)")
    );
    const declined = await POST(new Request("http://localhost/api/orders/replace-market", {
      method: "POST",
      body: JSON.stringify({ orderId: "old-123" })
    }));
    expect(declined.status).toBe(409);
    const declinedBody = (await declined.json()) as { error?: string; message?: string; outcome?: string };
    expect(declinedBody.error).toBe("placement_not_confirmed");
    expect(declinedBody.message).toContain("Broker rejected the replacement order");
    expect(declinedBody.outcome).toBe("uncertain");

    vi.mocked(replaceStaleLimitOrderWithMarket).mockRejectedValueOnce(
      new ReplacementPlaceFailedError("Replacement order submission timed out or failed to reach the broker.")
    );
    const uncertain = await POST(new Request("http://localhost/api/orders/replace-market", {
      method: "POST",
      body: JSON.stringify({ orderId: "old-123" })
    }));
    expect(uncertain.status).toBe(409);
    const uncertainBody = (await uncertain.json()) as { error?: string; outcome?: string };
    expect(uncertainBody.error).toBe("placement_not_confirmed");
    expect(uncertainBody.outcome).toBe("uncertain");
  });

  it("should block if system is stopped", async () => {
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "TEST_ACCOUNT", systemState: "halted" }, "local");

    const req = new Request("http://localhost/api/orders/replace-market", {
      method: "POST",
      body: JSON.stringify({ orderId: "old-123" })
    });
    const res = await POST(req);
    expect(res.status).toBe(409);
    const data = (await res.json()) as { error?: string };
    expect(data.error).toBe("system_stopped");
  });
});
