import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, it, expect, vi, beforeEach } from "vitest";
import { resetDbForTesting, setPolicy } from "../src/lib/db";
import { resetRateLimiter } from "../src/lib/rate-limit";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { POST } from "../app/api/proposals/[id]/approve/route";

beforeAll(() => {
  // Per-run temp DB (canonical repo pattern): keeps this test off the production
  // ./data/app.db and matches every other test that exercises setPolicy.
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-route-proposals-approve-${randomUUID()}.db`)}`;
  resetDbForTesting();
});

const executeProposal = vi.fn();

vi.mock("../src/lib/strategy-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/strategy-execution")>();
  return {
    ...actual,
    executeProposal: (...args: unknown[]) => executeProposal(...args)
  };
});

describe("POST /api/proposals/[id]/approve", () => {
  beforeEach(() => {
    resetDbForTesting();
    resetRateLimiter();
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "TEST_ACCOUNT", systemState: "active" }, "local");
    executeProposal.mockReset();
    executeProposal.mockResolvedValue({ status: "placed", orderId: "ord-1" });
  });

  it("should block if system is stopped", async () => {
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "TEST_ACCOUNT", systemState: "halted" }, "local");

    const req = new Request("http://localhost/api/proposals/123/approve", {
      method: "POST",
      body: JSON.stringify({})
    });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(409);
    const data = (await res.json()) as { error?: string };
    expect(data.error).toBe("system_stopped");
  });

  it("should execute proposal", async () => {
    const req = new Request("http://localhost/api/proposals/123/approve", {
      method: "POST",
      body: JSON.stringify({})
    });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { status?: string; outcome?: string; orderId?: string };
    expect(data.status).toBe("placed");
    expect(data.outcome).toBe("placed");
    expect(data.orderId).toBe("ord-1");
  });

  it("does not report success when the order was not placed", async () => {
    executeProposal.mockResolvedValue({
      status: "not_placed",
      reasons: ["Broker reachable; no order carries our idempotency key. Safe to retry."]
    });
    const req = new Request("http://localhost/api/proposals/123/approve", {
      method: "POST",
      body: JSON.stringify({})
    });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(409);
    const data = (await res.json()) as { status?: string; outcome?: string };
    expect(data.status).toBe("not_placed");
    expect(data.outcome).toBe("retryable");
  });

  it("keeps a retryable broker error off the success status", async () => {
    executeProposal.mockResolvedValue({
      status: "error",
      reasons: ["Alpaca order failed: HTTP 503 Service Unavailable"]
    });
    const req = new Request("http://localhost/api/proposals/123/approve", {
      method: "POST",
      body: JSON.stringify({})
    });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(409);
    const data = (await res.json()) as { outcome?: string };
    expect(data.outcome).toBe("retryable");
  });

  it("passes a valid live confirmation object through to execution", async () => {
    const liveConfirmation = {
      proposalId: "123",
      accountNumber: "TEST_ACCOUNT",
      executionMode: "broker/paper",
      estimatedNotional: 10,
      typedText: "PLACE LIVE ORDER"
    };
    const req = new Request("http://localhost/api/proposals/123/approve", {
      method: "POST",
      body: JSON.stringify({ liveConfirmation })
    });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(200);
    expect(executeProposal).toHaveBeenCalledWith("123", "local", { liveConfirmation });
  });

  it("rejects malformed live confirmation payloads before execution", async () => {
    for (const body of [JSON.stringify({ liveConfirmation: "PLACE LIVE ORDER" }), JSON.stringify(["bad"])]) {
      const req = new Request("http://localhost/api/proposals/123/approve", { method: "POST", body });
      const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
      expect(res.status).toBe(400);
      const data = (await res.json()) as { error?: string };
      expect(data.error).toBe("bad_request");
    }
    expect(executeProposal).not.toHaveBeenCalled();
  });

  it("rejects unknown fields and oversized bodies before execution", async () => {
    const unknownField = await POST(
      new Request("http://localhost/api/proposals/123/approve", {
        method: "POST",
        body: JSON.stringify({ liveConfirmation: { typedText: "PLACE LIVE ORDER", backdoor: true } })
      }),
      { params: Promise.resolve({ id: "123" }) }
    );
    expect(unknownField.status).toBe(400);

    const oversized = await POST(
      new Request("http://localhost/api/proposals/123/approve", {
        method: "POST",
        body: JSON.stringify({ liveConfirmation: { typedText: "x".repeat(20_000) } })
      }),
      { params: Promise.resolve({ id: "123" }) }
    );
    expect(oversized.status).toBe(413);
    expect(executeProposal).not.toHaveBeenCalled();
  });

  it("answers an uncertain post-submit result with 409 placement_not_confirmed (ST-4727 BA-01)", async () => {
    executeProposal.mockResolvedValue({
      status: "uncertain",
      orderId: "ord-77",
      brokerState: "filled",
      fillStatus: "filled",
      reasons: ["Broker confirmed order ord-77, but its local fill receipt could not be committed: boom"]
    });
    const req = new Request("http://localhost/api/proposals/123/approve", { method: "POST", body: "{}" });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(409);
    const data = (await res.json()) as { error?: string; status?: string; outcome?: string; orderId?: string };
    expect(data.error).toBe("placement_not_confirmed");
    expect(data.status).toBe("uncertain");
    expect(data.outcome).toBe("uncertain");
    expect(data.orderId).toBe("ord-77");
  });

  it("keeps every intentional refusal at 400 bad_request with its message (ST-4727 BA-01)", async () => {
    const { ProposalApprovalRefusedError } = await import("../src/lib/strategy-execution");
    const intentional = [
      "No account selected.",
      "No connected account. Connect a broker account before approving trades.",
      "System is halted.",
      "Proposal is already filled.",
      "Proposal account no longer matches the selected account. Re-run the strategy before approving.",
      "Broker declined the order (state: rejected).",
      "Order not placed (safe to retry): timeout"
    ];
    for (const message of intentional) {
      executeProposal.mockRejectedValueOnce(new ProposalApprovalRefusedError(message));
      const req = new Request("http://localhost/api/proposals/123/approve", { method: "POST", body: "{}" });
      const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
      expect(res.status, message).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: "bad_request", message });
    }
  });

  it("keeps a not-found refusal at 404 not_found (ST-4727 BA-01)", async () => {
    const { ProposalApprovalRefusedError } = await import("../src/lib/strategy-execution");
    executeProposal.mockRejectedValueOnce(new ProposalApprovalRefusedError("Proposal not found."));
    const req = new Request("http://localhost/api/proposals/123/approve", { method: "POST", body: "{}" });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: "not_found", message: "Proposal not found." });
  });

  it("lets an unknown server fault escape instead of answering 400 (ST-4727 BA-01)", async () => {
    executeProposal.mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"));
    const req = new Request("http://localhost/api/proposals/123/approve", { method: "POST", body: "{}" });
    await expect(POST(req, { params: Promise.resolve({ id: "123" }) })).rejects.toThrow(/database is locked/);
  });

  it("lets an identity server fault escape (identity resolves outside the try)", async () => {
    vi.resetModules();
    vi.doMock("@/lib/request-user", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/lib/request-user")>()),
      resolveRequestUserIdOrResponse: () => {
        throw new Error("SQLITE_BUSY: database is locked");
      }
    }));
    try {
      const { POST: freshPost } = await import("../app/api/proposals/[id]/approve/route");
      const req = new Request("http://localhost/api/proposals/123/approve", { method: "POST", body: "{}" });
      await expect(freshPost(req, { params: Promise.resolve({ id: "123" }) })).rejects.toThrow(/database is locked/);
    } finally {
      // The throwing identity resolver must not outlive this test.
      vi.doUnmock("@/lib/request-user");
      vi.resetModules();
    }
  });

  it("names the refusal error for serializers (review round 4)", async () => {
    const { ProposalApprovalRefusedError } = await import("../src/lib/strategy-execution");
    expect(new ProposalApprovalRefusedError("refused").name).toBe("ProposalApprovalRefusedError");
  });

  it("keeps a terminal broker rejection off the success status", async () => {
    executeProposal.mockResolvedValue({
      status: "error",
      reasons: ["Broker declined the order (state: rejected)."]
    });
    const req = new Request("http://localhost/api/proposals/123/approve", {
      method: "POST",
      body: JSON.stringify({})
    });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(409);
    const data = (await res.json()) as { outcome?: string };
    expect(data.outcome).toBe("rejected");
  });

  it("answers a pre-claim tradability lookup failure as a retryable 400, not a server fault", async () => {
    executeProposal.mockRejectedValueOnce(
      new Error("Order not placed (safe to retry): the broker's tradability lookup for AAPL failed.")
    );
    const req = new Request("http://localhost/api/proposals/123/approve", {
      method: "POST",
      body: JSON.stringify({})
    });
    const res = await POST(req, { params: Promise.resolve({ id: "123" }) });
    expect(res.status).toBe(400);
    const data = (await res.json()) as { error?: string; message?: string };
    expect(data.error).toBe("bad_request");
    expect(data.message).toContain("safe to retry");
  });

  it("still lets an unknown executeProposal fault surface as a server fault", async () => {
    executeProposal.mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"));
    const req = new Request("http://localhost/api/proposals/123/approve", {
      method: "POST",
      body: JSON.stringify({})
    });
    await expect(POST(req, { params: Promise.resolve({ id: "123" }) })).rejects.toThrow(/database is locked/);
  });
});
