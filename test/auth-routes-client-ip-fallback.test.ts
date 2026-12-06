// ST-4727 BA-08: every public auth route keys its limiter on a validated client address.
// An address that is absent, malformed, or not vouched for by the origin lock shares one
// fallback bucket, so rotating junk in the header cannot mint a fresh bucket per request.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { RATE_LIMITS, rateLimit, resetRateLimiter } from "../src/lib/rate-limit";
import {
  clearOriginLockForTests,
  ORIGIN_CLIENT_IP_TRUST_HEADER,
  setStampTokenForTests
} from "../src/lib/cloudflare-origin-lock";
import { GET as appleNonce } from "../app/api/mobile/auth/apple/nonce/route";
import { POST as appleSignIn } from "../app/api/mobile/auth/apple/route";
import { POST as mobileExchange } from "../app/api/mobile/auth/exchange/route";
import { POST as handoffPrepare } from "../app/api/mobile/auth/handoff-prepare/route";
import {
  GET as robinhoodCallback,
  POST as robinhoodCallbackPost
} from "../app/api/auth/robinhood/callback/route";

const LIMIT = RATE_LIMITS.oauth.limit;
const STAMP_TOKEN = "a".repeat(64);
const ORIGIN_LOCK_ENV = "REQUIRE_CLOUDFLARE_ORIGIN";
const VOUCHED_MARKER = { [ORIGIN_CLIENT_IP_TRUST_HEADER]: `${STAMP_TOKEN}|1` };

// Values a caller can put in the header that are not one IP address.
const MALFORMED_ADDRESSES = [
  "unknown-ip",
  "not-an-ip",
  "203.0.113.9, 198.51.100.4",
  "<script>alert(1)</script>",
  "x".repeat(300),
  "::ffff:203.0.113.999",
  "203.0.113",
  "999.1.1.1",
  "null",
  "[203.0.113.5]",
  "203.0.113.5:443"
];

interface PublicRoute {
  name: string;
  limiterKey: string;
  // What the route answers once its limiter lets a request through with no usable input.
  servedStatus: number;
  call: (headers: Record<string, string>) => Promise<Response>;
}

const post = (url: string, headers: Record<string, string>) =>
  new Request(url, { method: "POST", headers, body: "{}" });

const routes: PublicRoute[] = [
  {
    name: "GET /api/mobile/auth/apple/nonce",
    limiterKey: "mobile/auth/apple/nonce",
    servedStatus: 200,
    call: async (headers) => appleNonce(new Request("http://localhost/api/mobile/auth/apple/nonce", { headers }))
  },
  {
    name: "POST /api/mobile/auth/apple",
    limiterKey: "mobile/auth/apple",
    servedStatus: 400,
    call: async (headers) => appleSignIn(post("http://localhost/api/mobile/auth/apple", headers))
  },
  {
    name: "POST /api/mobile/auth/exchange",
    limiterKey: "mobile/auth/exchange",
    servedStatus: 400,
    call: async (headers) => mobileExchange(post("http://localhost/api/mobile/auth/exchange", headers))
  },
  {
    name: "POST /api/mobile/auth/handoff-prepare",
    limiterKey: "mobile/auth/handoff-prepare",
    servedStatus: 400,
    call: async (headers) => handoffPrepare(post("http://localhost/api/mobile/auth/handoff-prepare", headers))
  },
  {
    name: "GET /api/auth/robinhood/callback",
    limiterKey: "auth/robinhood/callback",
    servedStatus: 400,
    call: async (headers) =>
      robinhoodCallback(new NextRequest("https://socratictrade.com/api/auth/robinhood/callback", { headers }))
  },
  {
    name: "POST /api/auth/robinhood/callback",
    limiterKey: "auth/robinhood/callback",
    servedStatus: 400,
    call: async (headers) =>
      robinhoodCallbackPost(
        new NextRequest("https://socratictrade.com/api/auth/robinhood/callback", { method: "POST", headers, body: "{}" })
      )
  }
];

beforeEach(() => {
  resetRateLimiter();
  clearOriginLockForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimiter();
  clearOriginLockForTests();
});

describe.each(routes)("$name", (route) => {
  const call = (clientAddress?: string, extra: Record<string, string> = {}): Promise<Response> =>
    route.call(clientAddress === undefined ? extra : { "cf-connecting-ip": clientAddress, ...extra });

  const fillFallbackBucket = (): void => {
    for (let i = 0; i < LIMIT; i++) {
      expect(rateLimit(`unknown-ip:${route.limiterKey}`, RATE_LIMITS.oauth).allowed).toBe(true);
    }
  };

  it("serves requests that carry no Cloudflare address until the shared fallback bucket is full", async () => {
    // Local development and CI have no Cloudflare in front of the app, so these must still work.
    for (let i = 0; i < LIMIT; i++) {
      expect((await call()).status).toBe(route.servedStatus);
    }
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  it("collapses malformed address headers into the fallback bucket instead of minting a key per value", async () => {
    for (let i = 0; i < LIMIT; i++) {
      const address = MALFORMED_ADDRESSES[i];
      expect((await call(address)).status, address).toBe(route.servedStatus);
    }
    expect((await call(MALFORMED_ADDRESSES[LIMIT])).status).toBe(429);
  });

  it("keys a well-formed address on itself", async () => {
    fillFallbackBucket();
    expect((await call("203.0.113.20")).status).toBe(route.servedStatus);
  });

  describe("with the origin lock on", () => {
    beforeEach(() => {
      vi.stubEnv(ORIGIN_LOCK_ENV, "1");
      setStampTokenForTests(STAMP_TOKEN);
    });

    it("treats an address the proxy did not vouch for as the fallback, so rotating it buys nothing", async () => {
      for (let i = 0; i < LIMIT; i++) {
        expect((await call(`203.0.113.${100 + i}`)).status).toBe(route.servedStatus);
      }
      expect((await call("203.0.113.200")).status).toBe(429);
    });

    it("keys a vouched address on itself", async () => {
      fillFallbackBucket();
      expect((await call("198.51.100.77", VOUCHED_MARKER)).status).toBe(route.servedStatus);
    });
  });
});
