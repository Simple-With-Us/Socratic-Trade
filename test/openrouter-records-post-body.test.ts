// ST-4692 (Kody review, PR 5537): POST /api/admin/openrouter-records checks its body with a strict
// schema instead of reading malformed JSON or a non-boolean value as the defaults.  An empty body
// still means {} (the defaults: force true, backfill false), so a caller that sends nothing keeps
// working.  Anything else that is not { force?: boolean, backfill?: boolean } is a 400 with one
// sentence, and the sync never runs.
//
// The admin gate and the sync are mocked (the admin gate as in
// test/admin-operation-route-behavior.test.ts); the explicit ?userId= keeps the route off the
// request-identity path, so this file opens no database.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  syncOpenRouterRecords: vi.fn(),
  getOpenRouterSyncStatus: vi.fn(),
  loadOpenRouterReconciliation: vi.fn()
}));

vi.mock("@/lib/auth/admin", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/openrouter-records", () => ({
  syncOpenRouterRecords: mocks.syncOpenRouterRecords,
  getOpenRouterSyncStatus: mocks.getOpenRouterSyncStatus,
  loadOpenRouterReconciliation: mocks.loadOpenRouterReconciliation
}));

import { POST } from "../app/api/admin/openrouter-records/route";

const URL_WITH_USER = "https://socratictrade.com/api/admin/openrouter-records?userId=post-body-user";

function post(body?: string): Promise<Response> {
  return POST(new Request(URL_WITH_USER, { method: "POST", headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body }) }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAdmin.mockReturnValue(null);
  mocks.syncOpenRouterRecords.mockResolvedValue({ status: "ok", notes: [] });
  mocks.getOpenRouterSyncStatus.mockReturnValue(null);
  mocks.loadOpenRouterReconciliation.mockResolvedValue({ sinceDays: 30, classes: [] });
});

describe("POST /api/admin/openrouter-records body", () => {
  it("an empty body means the defaults (force true, backfill false)", async () => {
    for (const body of [undefined, "", "   \n "]) {
      mocks.syncOpenRouterRecords.mockClear();
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(mocks.syncOpenRouterRecords).toHaveBeenCalledTimes(1);
      expect(mocks.syncOpenRouterRecords).toHaveBeenCalledWith("post-body-user", expect.objectContaining({ force: true, backfill: false }));
    }
  });

  it("passes force and backfill through as sent", async () => {
    const cases: Array<[string, { force: boolean; backfill: boolean }]> = [
      ['{"force":false}', { force: false, backfill: false }],
      ['{"force":true}', { force: true, backfill: false }],
      ['{"backfill":true}', { force: true, backfill: true }],
      ['{"force":false,"backfill":true}', { force: false, backfill: true }],
      ["{}", { force: true, backfill: false }]
    ];
    for (const [body, expected] of cases) {
      mocks.syncOpenRouterRecords.mockClear();
      const res = await post(body);
      expect(res.status, body).toBe(200);
      expect(((await res.json()) as { ok?: unknown }).ok, body).toBe(true);
      expect(mocks.syncOpenRouterRecords).toHaveBeenCalledWith("post-body-user", expect.objectContaining(expected));
    }
  });

  it("refuses a body that is not { force?: boolean, backfill?: boolean } with a 400, and never syncs", async () => {
    const cases: Array<[string, string]> = [
      ['{"force":"yes"}', "force must be true or false."],
      ['{"backfill":1}', "backfill must be true or false."],
      ['{"force":null}', "force must be true or false."],
      ['{"extra":1}', "The request body may carry only force and backfill, each true or false."],
      ['{"force":true,"extra":1}', "The request body may carry only force and backfill, each true or false."],
      ["not json", "The request body is not valid JSON."],
      ["[]", "The request body must be a JSON object with only force and backfill, each true or false."],
      ["null", "The request body must be a JSON object with only force and backfill, each true or false."],
      ["true", "The request body must be a JSON object with only force and backfill, each true or false."],
      ['"force"', "The request body must be a JSON object with only force and backfill, each true or false."]
    ];
    for (const [body, error] of cases) {
      const res = await post(body);
      expect(res.status, body).toBe(400);
      const payload = (await res.json()) as { error?: unknown };
      expect(payload.error, body).toBe(error);
      // The caller's text is never echoed back.
      expect(JSON.stringify(payload), body).not.toContain("extra");
      expect(JSON.stringify(payload), body).not.toContain("yes");
    }
    expect(mocks.syncOpenRouterRecords).not.toHaveBeenCalled();
  });

  it("checks the admin gate before the body", async () => {
    mocks.requireAdmin.mockReturnValue(new Response("forbidden", { status: 403 }));
    const res = await post("not json");
    expect(res.status).toBe(403);
    expect(mocks.syncOpenRouterRecords).not.toHaveBeenCalled();
  });
});
