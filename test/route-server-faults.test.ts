// ST-4727 BA-02: every handler in this set used to resolve identity inside its try and answer
// any thrown error as HTTP 400 with the raw internal message, so a database fault was presented
// as the user's mistake. Identity now resolves before any try, and the catches answer only their
// known client-error classes; a server fault escapes the handler and surfaces as a 500 without
// echoing internal text (mirrors app/api/profiles/[id]/activate/route.ts).
import { describe, expect, it, vi } from "vitest";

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
    vi.doMock("@/lib/db", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/lib/db")>()),
      getPolicy: () => {
        throw new Error(FAULT);
      }
    }));
    const { POST } = await import("../app/api/proposals/bulk-approve/route");
    await expect(
      POST(post("http://localhost/api/proposals/bulk-approve", JSON.stringify({ proposalIds: ["p1"] })))
    ).rejects.toThrow(/database is locked/);
  });
});
