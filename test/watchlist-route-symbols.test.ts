/** ST-4725 WC-11 — `GET /api/watchlist?symbols=1` answers the star set without broker quotes.
 *
 *  The bug: the Scan table fetches /api/watchlist on mount only to learn which symbols are
 *  starred, but the route ran the whole quote pipeline for every request — broker
 *  `getEquityQuotes`, then `fetchFreshQuotesCascade` for every missing or stale symbol —
 *  landing that work on the shared production box and the broker's rate limit each time the
 *  owner opened Scan.⟪GAP⟫The quotes were never read.
 *
 *  The contract now: `?symbols=1` returns `{ items, quotes: {} }` straight from the watchlist
 *  rows and never touches the gateway or the cascade.%%Every caller WITHOUT the parameter gets
 *  the exact response it got before — the branch is purely additive.
 *
 *  Route-handler style as test/connected-accounts-route.test.ts: vi.mock the gateway, reset
 *  modules per test, a temp SQLite per run, and a dynamic import of the route. */

import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { DEFAULT_REQUEST_USER_ID } from "../src/lib/request-user";


const gateway = vi.hoisted(() => ({ equityQuotes: vi.fn() }));
vi.mock("@/lib/broker", () => ({
  getBrokerGateway: () => ({ getEquityQuotes: gateway.equityQuotes })
}));

beforeEach(() => {
  vi.resetModules();
  gateway.equityQuotes.mockReset();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-watchlist-route-${randomUUID()}.db`)}`;
});

// The route resolves a bare test request to the local fallback identity.
const userId = DEFAULT_REQUEST_USER_ID;

/** Writer and reader must share one module graph per test: the watchlist module caches its
 *  db connection, so a static import here and a dynamic route import would land on two files. */
async function get(url: string, seedSymbols: string[] = []): Promise<Response> {
  const { GET } = await import("../app/api/watchlist/route");
  const watchlist = await import("../src/lib/watchlist");
  for (const symbol of seedSymbols) watchlist.addToWatchlist(userId, symbol);
  return GET(new Request(`http://localhost/api/watchlist${url}`));
}

describe("GET /api/watchlist?symbols=1", () => {
  it("returns the star set without calling the gateway or the quote cascade", async () => {
    const res = await get("?symbols=1", ["nvda", "AAPL"]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { symbol: string }[]; quotes: Record<string, unknown> };
    expect(body.items.map((item) => item.symbol).sort()).toEqual(["AAPL", "NVDA"]);
    expect(body.quotes).toEqual({});
    expect(gateway.equityQuotes).not.toHaveBeenCalled();
  });

  it("answers an empty list the same way, still without touching the gateway", async () => {
    const res = await get("?symbols=1");
    const body = (await res.json()) as { items: unknown[]; quotes: Record<string, unknown> };
    expect(body.items).toEqual([]);
    expect(body.quotes).toEqual({});
    expect(gateway.equityQuotes).not.toHaveBeenCalled();
  });
});

describe("GET /api/watchlist without the parameter keeps its contract", () => {
  it("answers items plus quotes through the same handler shape as before", async () => {
    const res = await get("", ["NVDA"]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { symbol: string }[]; quotes: Record<string, unknown> };
    expect(body.items.map((item) => item.symbol)).toEqual(["NVDA"]);
    expect("quotes" in body).toBe(true);
  });

  it("the symbols branch short-circuits before the policy and quote work is reached", () => {
    const route = readFileSync(resolve(process.cwd(), "app/api/watchlist/route.ts"), "utf8");
    const symbolsAt = route.indexOf('searchParams.get("symbols") === "1"');
    const policyAt = route.indexOf("const policy = getPolicy(userId);");
    expect(symbolsAt).toBeGreaterThan(0);
    expect(policyAt).toBeGreaterThan(symbolsAt);
  });

  it("with an empty watchlist it answers quotes: {} exactly as before", async () => {
    const res = await get("");
    const body = (await res.json()) as { items: unknown[]; quotes: Record<string, unknown> };
    expect(body.items).toEqual([]);
    expect(body.quotes).toEqual({});
    expect(gateway.equityQuotes).not.toHaveBeenCalled();
  });
});

describe("the scan table asks for symbols only", () => {
  it("fetches /api/watchlist?symbols=1 for its star set", () => {
    const source = readFileSync(resolve(process.cwd(), "app/console/scan/scan-table.tsx"), "utf8");
    expect(source).toContain('fetch("/api/watchlist?symbols=1", { cache: "no-store" })');
  });
});
