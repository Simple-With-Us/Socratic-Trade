import { describe, expect, it } from "vitest";
import { markExpectedStaleRead } from "../src/lib/sentry-expected-status";

const span = (name: string, code: number) => ({
  name,
  status: "error",
  attributes: { "http.response.status_code": code } as Record<string, unknown>
});

describe("markExpectedStaleRead", () => {
  it.each(["GET /api/market/prices/[symbol]", "GET /api/market/spx"])("treats a stale 409 from %s as ok", (name) => {
    expect(markExpectedStaleRead(span(name, 409)).status).toBe("ok");
  });

  it.each([401, 429, 500, 502, 503])("leaves a %i from the price route as an error", (code) => {
    expect(markExpectedStaleRead(span("GET /api/market/prices/[symbol]", code)).status).toBe("error");
  });

  it("leaves a 409 from any other route as an error", () => {
    expect(markExpectedStaleRead(span("POST /api/proposals/from-draft", 409)).status).toBe("error");
  });

  it("does not throw on a span with no attributes", () => {
    expect(markExpectedStaleRead({ name: "GET /api/market/spx", status: "error" }).status).toBe("error");
  });
});
