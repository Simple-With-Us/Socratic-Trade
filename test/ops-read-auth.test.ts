/**
 * ST-4692 (Part R1): the read-only ops token.
 *
 * authorizeOpsReadRequest accepts OPS_READ_TOKEN (when set) or OPS_DIAGNOSTIC_TOKEN through the same
 * three headers and constant-time compare as authorizeOpsRequest, and fails closed when neither is
 * set.  authorizeOpsRequest is unchanged and stays the only check on the control routes, so the read
 * token reaches every read route and is refused by every control route.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  OPS_READ_TOKEN: process.env.OPS_READ_TOKEN,
  OPS_DIAGNOSTIC_TOKEN: process.env.OPS_DIAGNOSTIC_TOKEN,
  ADMIN_REINDEX_TOKEN: process.env.ADMIN_REINDEX_TOKEN
};
afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const READ = "ops-read-test-token";
const DIAG = "ops-diag-test-token";
const ADMIN = "ops-admin-test-token";

type Handler = (request: Request) => Promise<Response>;
let auth: typeof import("../src/lib/ops-auth");
const readRoutes: Array<[string, Handler]> = [];
const controlRoutes: Array<[string, Handler]> = [];

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-read-auth-${randomUUID()}.db`)}`;
  auth = await import("../src/lib/ops-auth");
  readRoutes.push(
    ["/api/ops/snapshot", (await import("../app/api/ops/snapshot/route")).GET],
    ["/api/ops/performance", (await import("../app/api/ops/performance/route")).GET],
    ["/api/ops/runs", (await import("../app/api/ops/runs/route")).GET],
    ["/api/ops/llm-errors", (await import("../app/api/ops/llm-errors/route")).GET],
    ["/api/ops/model-stats", (await import("../app/api/ops/model-stats/route")).GET],
    ["/api/ops/llm-stats", (await import("../app/api/ops/llm-stats/route")).GET]
  );
  controlRoutes.push(
    ["/api/ops/account-control", (await import("../app/api/ops/account-control/route")).POST],
    ["/api/ops/hwm/recompute", (await import("../app/api/ops/hwm/recompute/route")).POST],
    ["/api/ops/fill-reconcile", (await import("../app/api/ops/fill-reconcile/route")).POST]
  );
}, 300_000);

afterEach(() => {
  delete process.env.OPS_READ_TOKEN;
  delete process.env.OPS_DIAGNOSTIC_TOKEN;
  delete process.env.ADMIN_REINDEX_TOKEN;
});

function armBoth(): void {
  process.env.OPS_READ_TOKEN = READ;
  process.env.OPS_DIAGNOSTIC_TOKEN = DIAG;
  process.env.ADMIN_REINDEX_TOKEN = ADMIN;
}

const req = (headers: Record<string, string> = {}, method = "GET", path = "/api/ops/runs") =>
  new Request(`http://localhost${path}`, { method, headers, ...(method === "POST" ? { body: "not json" } : {}) });

describe("authorizeOpsReadRequest", () => {
  it("accepts the read token and the diagnostic token on all three headers", () => {
    armBoth();
    for (const token of [READ, DIAG]) {
      expect(auth.authorizeOpsReadRequest(req({ "x-ops-token": token }))).toBe(true);
      expect(auth.authorizeOpsReadRequest(req({ "x-admin-token": token }))).toBe(true);
      expect(auth.authorizeOpsReadRequest(req({ authorization: `Bearer ${token}` }))).toBe(true);
    }
  });

  it("refuses no token, a wrong token and ADMIN_REINDEX_TOKEN", () => {
    armBoth();
    expect(auth.authorizeOpsReadRequest(req())).toBe(false);
    expect(auth.authorizeOpsReadRequest(req({ "x-ops-token": "wrong" }))).toBe(false);
    expect(auth.authorizeOpsReadRequest(req({ "x-ops-token": `${READ}x` }))).toBe(false);
    expect(auth.authorizeOpsReadRequest(req({ "x-ops-token": ADMIN }))).toBe(false);
  });

  it("fails closed when neither token is set, and treats a blank read token as unset", () => {
    expect(auth.authorizeOpsReadRequest(req({ "x-ops-token": READ }))).toBe(false);
    process.env.OPS_READ_TOKEN = "   ";
    expect(auth.opsReadSecrets()).toEqual([]);
    expect(auth.authorizeOpsReadRequest(req({ "x-ops-token": "   " }))).toBe(false);
  });

  it("works with only the read token set, and never widens the diagnostic gate", () => {
    process.env.OPS_READ_TOKEN = READ;
    expect(auth.authorizeOpsReadRequest(req({ "x-ops-token": READ }))).toBe(true);
    expect(auth.authorizeOpsRequest(req({ "x-ops-token": READ }))).toBe(false);
    expect(auth.opsDiagnosticSecrets()).toEqual([]);
    expect(auth.opsDiagnosticTokenConfigured()).toBe(false);
    process.env.OPS_DIAGNOSTIC_TOKEN = DIAG;
    expect(auth.authorizeOpsRequest(req({ "x-ops-token": READ }))).toBe(false);
    expect(auth.authorizeOpsRequest(req({ "x-ops-token": DIAG }))).toBe(true);
    expect(auth.opsDiagnosticSecrets()).toEqual([DIAG]);
  });
});

describe("routes", () => {
  it("the read token reaches every read route", async () => {
    armBoth();
    for (const [path, GET] of readRoutes) {
      const response = await GET(req({ "x-ops-token": READ }, "GET", path));
      expect(response.status, path).not.toBe(401);
      expect(response.status, path).toBeLessThan(500);
    }
  }, 120_000);

  it("the diagnostic token reaches every read route and every control route", async () => {
    armBoth();
    for (const [path, GET] of readRoutes) {
      expect((await GET(req({ authorization: `Bearer ${DIAG}` }, "GET", path))).status, path).not.toBe(401);
    }
    for (const [path, POST] of controlRoutes) {
      // An invalid body (or no account) is a 400 from the handler, after the gate passed.
      const response = await POST(req({ "x-ops-token": DIAG }, "POST", path));
      expect(response.status, path).toBe(400);
    }
  }, 120_000);

  it("every control route refuses the read token", async () => {
    armBoth();
    for (const [path, POST] of controlRoutes) {
      const headerSets: Array<Record<string, string>> = [{ "x-ops-token": READ }, { "x-admin-token": READ }, { authorization: `Bearer ${READ}` }];
      for (const headers of headerSets) {
        expect((await POST(req(headers, "POST", path))).status, path).toBe(401);
      }
    }
  });

  it("no token, a wrong token, or an unset environment is 401 on every read route", async () => {
    armBoth();
    for (const [path, GET] of readRoutes) {
      expect((await GET(req({}, "GET", path))).status, path).toBe(401);
      expect((await GET(req({ "x-ops-token": "wrong" }, "GET", path))).status, path).toBe(401);
      expect((await GET(req({ "x-ops-token": ADMIN }, "GET", path))).status, path).toBe(401);
    }
    delete process.env.OPS_READ_TOKEN;
    delete process.env.OPS_DIAGNOSTIC_TOKEN;
    for (const [path, GET] of readRoutes) {
      expect((await GET(req({ "x-ops-token": READ }, "GET", path))).status, path).toBe(401);
      expect((await GET(req({ "x-ops-token": DIAG }, "GET", path))).status, path).toBe(401);
    }
  });
});
