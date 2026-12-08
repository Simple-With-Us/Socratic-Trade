// ST-4727 BA-02: every handler in this set used to resolve identity inside its try and answer
// any thrown error as HTTP 400 with the raw internal message, so a database fault was presented
// as the user's mistake. Identity now resolves before any try, and the catches answer only their
// known client-error classes; a server fault escapes the handler and surfaces as a 500 without
// echoing internal text (mirrors app/api/profiles/[id]/activate/route.ts).
import { afterEach, describe, expect, it, vi } from "vitest";

const FAULT = "SQLITE_BUSY: database is locked";

function withIdentityFault(): void {
  vi.doMock("@/lib/request-user", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/lib/request-user")>()),
    resolveRequestUserIdOrResponse: () => {
      throw new Error(FAULT);
    }
  }));
}

const params = { params: Promise.resolve({ id: "row-1" }) };
const post = (url: string, body?: string): Request =>
  new Request(url, {
    method: "POST",
    ...(body ? { body, headers: { "content-type": "application/json" } } : {})
  });

describe("ST-4727 BA-02 server faults escape instead of answering 400", () => {
  afterEach(() => {
    // Mock registrations and the module registry must not outlive a test.
    vi.doUnmock("@/lib/request-user");
    vi.doUnmock("@/lib/db");
    vi.resetModules();
  });

  it("connected-accounts/[id] DELETE", async () => {
    withIdentityFault();
    const { DELETE } = await import("../app/api/connected-accounts/[id]/route");
    await expect(DELETE(post("http://localhost/api/connected-accounts/row-1"), params)).rejects.toThrow(
      /database is locked/
    );
  });

  it("connected-accounts/[id] PATCH", async () => {
    withIdentityFault();
    const { PATCH } = await import("../app/api/connected-accounts/[id]/route");
    await expect(
      PATCH(post("http://localhost/api/connected-accounts/row-1", JSON.stringify({ label: "L" })), params)
    ).rejects.toThrow(/database is locked/);
  });

  it("connected-accounts/[id] activate", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/connected-accounts/[id]/activate/route");
    await expect(POST(post("http://localhost/api/connected-accounts/row-1/activate"), params)).rejects.toThrow(
      /database is locked/
    );
  });

  it("connected-accounts/[id] import-settings", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/connected-accounts/[id]/import-settings/route");
    await expect(
      POST(post("http://localhost/api/connected-accounts/row-1/import-settings", JSON.stringify({ sourceConnectedAccountId: "src" })), params)
    ).rejects.toThrow(/database is locked/);
  });

  it("connected-accounts/[id] performance", async () => {
    withIdentityFault();
    const { GET } = await import("../app/api/connected-accounts/[id]/performance/route");
    await expect(GET(new Request("http://localhost/api/connected-accounts/row-1/performance"), params)).rejects.toThrow(
      /database is locked/
    );
  });

  it("learned-context/[id] DELETE", async () => {
    withIdentityFault();
    const { DELETE } = await import("../app/api/learned-context/[id]/route");
    await expect(DELETE(new Request("http://localhost/api/learned-context/row-1", { method: "DELETE" }), params)).rejects.toThrow(
      /database is locked/
    );
  });

  it("learned-context pending approve", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/learned-context/pending/[id]/approve/route");
    await expect(POST(post("http://localhost/api/learned-context/pending/row-1/approve"), params)).rejects.toThrow(
      /database is locked/
    );
  });

  it("learned-context pending reject", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/learned-context/pending/[id]/reject/route");
    await expect(POST(post("http://localhost/api/learned-context/pending/row-1/reject"), params)).rejects.toThrow(
      /database is locked/
    );
  });

  it("profiles/[id] copy", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/profiles/[id]/copy/route");
    await expect(
      POST(post("http://localhost/api/profiles/row-1/copy", JSON.stringify({ connectedAccountId: "acct" })), params)
    ).rejects.toThrow(/database is locked/);
  });

  it("profiles/[id] copy answers a stale profile id with its readable 404", async () => {
    vi.resetModules();
    vi.doMock("@/lib/request-user", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/lib/request-user")>()),
      resolveRequestUserIdOrResponse: () => "local"
    }));
    vi.doMock("@/lib/db", () => ({
      applyProfileToAccount: () => {
        throw new Error("Strategy profile not found.");
      }
    }));
    const { POST } = await import("../app/api/profiles/[id]/copy/route");
    const res = await POST(
      post("http://localhost/api/profiles/row-1/copy", JSON.stringify({ connectedAccountId: "acct" })),
      params
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Strategy profile not found.");
  });

  it("profiles/[id] copy answers a removed connected account with its readable 404", async () => {
    vi.resetModules();
    vi.doMock("@/lib/request-user", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/lib/request-user")>()),
      resolveRequestUserIdOrResponse: () => "local"
    }));
    vi.doMock("@/lib/db", () => ({
      applyProfileToAccount: () => {
        throw new Error("Connected account not found for this user.");
      }
    }));
    const { POST } = await import("../app/api/profiles/[id]/copy/route");
    const res = await POST(
      post("http://localhost/api/profiles/row-1/copy", JSON.stringify({ connectedAccountId: "acct" })),
      params
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Connected account not found for this user.");
  });

  it("proposals/[id] reject", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/proposals/[id]/reject/route");
    await expect(POST(post("http://localhost/api/proposals/row-1/reject"), params)).rejects.toThrow(/database is locked/);
  });

  it("proposals/[id] retry-red-team", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/proposals/[id]/retry-red-team/route");
    await expect(POST(post("http://localhost/api/proposals/row-1/retry-red-team"), params)).rejects.toThrow(
      /database is locked/
    );
  });

  it("orders/replace-market", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/orders/replace-market/route");
    await expect(POST(post("http://localhost/api/orders/replace-market", JSON.stringify({ orderId: "o1" })))).rejects.toThrow(
      /database is locked/
    );
  });

  it("proposals/bulk-approve (identity)", async () => {
    withIdentityFault();
    const { POST } = await import("../app/api/proposals/bulk-approve/route");
    await expect(
      POST(post("http://localhost/api/proposals/bulk-approve", JSON.stringify({ proposalIds: ["p1"] })))
    ).rejects.toThrow(/database is locked/);
  });

  it("proposals/bulk-approve (policy lookup)", async () => {
    // Fresh registry and resolving identity, so this test exercises ITS fault, not a leaked
    // identity mock from an earlier test (review).
    vi.resetModules();
    vi.doUnmock("@/lib/request-user");
    type GetPolicy = typeof import("../src/lib/db")["getPolicy"];
    const getPolicy = vi.fn<(...args: Parameters<GetPolicy>) => ReturnType<GetPolicy>>(() => {
      throw new Error("SQLITE_BUSY: policy lookup failed");
    });
    vi.doMock("@/lib/db", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/lib/db")>()),
      getPolicy: (...args: Parameters<typeof import("../src/lib/db")["getPolicy"]>) => getPolicy(...args)
    }));
    const { POST } = await import("../app/api/proposals/bulk-approve/route");
    await expect(
      POST(post("http://localhost/api/proposals/bulk-approve", JSON.stringify({ proposalIds: ["p1"] })))
    ).rejects.toThrow(/policy lookup failed/);
    expect(getPolicy).toHaveBeenCalled();
  });

  it("connected-accounts/[id] activate answers an unknown account with its 404 (review)", async () => {
    vi.doMock("@/lib/db", () => ({
      setActiveConnectedAccount: () => {
        throw new Error("Connected account not found.");
      }
    }));
    const { POST } = await import("../app/api/connected-accounts/[id]/activate/route");
    const res = await POST(post("http://localhost/api/connected-accounts/row-1/activate"), params);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Connected account not found.");
  });

  it("connected-accounts/[id] activate answers the draining guard with 409 (review)", async () => {
    vi.doMock("@/lib/db", () => ({
      setActiveConnectedAccount: () => {
        throw new Error("This account is disconnected and being wound down - it can no longer be made active.");
      }
    }));
    const { POST } = await import("../app/api/connected-accounts/[id]/activate/route");
    const res = await POST(post("http://localhost/api/connected-accounts/row-1/activate"), params);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("being wound down");
  });

  it("connected-accounts/[id] PATCH answers the label refusals with 400 (review)", async () => {
    vi.doMock("@/lib/db", () => ({
      renameConnectedAccount: (_id: string, label: string) => {
        throw new Error(label.length > 120 ? "Account name is too long (max 120 characters)." : "Account name cannot be empty.");
      }
    }));
    const { PATCH } = await import("../app/api/connected-accounts/[id]/route");
    const empty = await PATCH(post("http://localhost/api/connected-accounts/row-1", JSON.stringify({ label: " " })), params);
    expect(empty.status).toBe(400);
    expect(await empty.text()).toBe("Account name cannot be empty.");
    const long = await PATCH(
      post("http://localhost/api/connected-accounts/row-1", JSON.stringify({ label: "x".repeat(121) })),
      params
    );
    expect(long.status).toBe(400);
    expect(await long.text()).toBe("Account name is too long (max 120 characters).");
  });

  it("rejects an empty route id with 400 (review)", async () => {
    const { DELETE } = await import("../app/api/learned-context/[id]/route");
    const res = await DELETE(new Request("http://localhost/api/learned-context/", { method: "DELETE" }), {
      params: Promise.resolve({ id: "" })
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "bad_request", message: "Invalid route id." });
  });

  it("rejects route ids carrying undeclared keys with 400 (review round 4)", async () => {
    const { DELETE } = await import("../app/api/learned-context/[id]/route");
    const res = await DELETE(new Request("http://localhost/api/learned-context/row-1", { method: "DELETE" }), {
      params: Promise.resolve({ id: "row-1", extra: "x" } as { id: string })
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "bad_request", message: "Invalid route id." });
  });

  it("profiles/[id] copy answers a non-string account id and unknown body keys with 400 (review round 4)", async () => {
    vi.doMock("@/lib/request-user", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/lib/request-user")>()),
      resolveRequestUserIdOrResponse: () => "local"
    }));
    const { POST } = await import("../app/api/profiles/[id]/copy/route");
    const numeric = await POST(
      post("http://localhost/api/profiles/row-1/copy", JSON.stringify({ connectedAccountId: 5 })),
      params
    );
    expect(numeric.status).toBe(400);
    await expect(numeric.text()).resolves.toBe("connectedAccountId is required.");
    const extra = await POST(
      post("http://localhost/api/profiles/row-1/copy", JSON.stringify({ connectedAccountId: "acct", extra: true })),
      params
    );
    expect(extra.status).toBe(400);
  });

  it("rejects an empty route id on profiles copy with 400 (review)", async () => {
    vi.doMock("@/lib/request-user", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/lib/request-user")>()),
      resolveRequestUserIdOrResponse: () => "local"
    }));
    const { POST } = await import("../app/api/profiles/[id]/copy/route");
    const res = await POST(post("http://localhost/api/profiles//copy", JSON.stringify({ connectedAccountId: "acct" })), {
      params: Promise.resolve({ id: "" })
    });
    expect(res.status).toBe(400);
  });
});
