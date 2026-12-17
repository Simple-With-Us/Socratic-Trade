import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchCboeVolStats } from "../src/lib/market-signals/cboe";

function mockCboeQuote(symbol: string, price: number) {
  return {
    ok: true,
    json: async () => ({ data: { current_price: price }, symbol: `_${symbol}` })
  };
}

describe("fetchCboeVolStats", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches SKEW, VVIX, and VIX9D concurrently and returns all three", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("_SKEW")) return mockCboeQuote("SKEW", 128.4);
        if (url.includes("_VVIX")) return mockCboeQuote("VVIX", 96.2);
        if (url.includes("_VIX9D")) return mockCboeQuote("VIX9D", 13.05);
        throw new Error(`unexpected url: ${url}`);
      })
    );

    const stats = await fetchCboeVolStats();
    expect(stats.skew).toBe(128.4);
    expect(stats.vvix).toBe(96.2);
    expect(stats.vix9d).toBe(13.05);
    expect(stats.asOf).toBe(new Date().toISOString().split("T")[0]);
  });

  it("omits vix9d (never fabricates) when only that lane fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("_SKEW")) return mockCboeQuote("SKEW", 120);
        if (url.includes("_VVIX")) return mockCboeQuote("VVIX", 90);
        if (url.includes("_VIX9D")) return { ok: false };
        throw new Error(`unexpected url: ${url}`);
      })
    );

    const stats = await fetchCboeVolStats();
    expect(stats.skew).toBe(120);
    expect(stats.vvix).toBe(90);
    expect("vix9d" in stats).toBe(false);
  });

  it("returns an empty object with no asOf when every lane fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));

    const stats = await fetchCboeVolStats();
    expect(stats).toEqual({});
  });
});

// BD-06 (ST-4726): the six-second lane budget used to be cancelled after the headers and before the
// body read, so a server that answered and stalled held res.json() past any budget.   The
// budget must now also cut off the body.
describe("fetchCboeVolStats body-read budget (BD-06)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A 200 whose body stream never emits and errors only when the caller's signal aborts —
   *  the fetch-level shape of a server that answers and then stalls. History CSV lanes
   *  (added 2026-12-17) fail fast so this test stays about the QUOTE lane budget. */
  function stalledBodyFetch() {
    return vi.fn((url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("us_indices")) {
        return Promise.resolve(new Response("csv down", { status: 503 }));
      }
      return new Promise<Response>((resolve) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              "abort",
              () => controller.error(init.signal?.reason ?? new Error("aborted")),
              { once: true }
            );
          }
        });
        resolve(new Response(body));
      });
    });
  }

  it("gives up on a stalled quote body at the lane budget instead of reading forever", async () => {
    const fetchMock = stalledBodyFetch();
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers();

    const pending = fetchCboeVolStats();
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(settled).toBe(false); // still inside the 6s budget
    await vi.advanceTimersByTimeAsync(3_000);
    const stats = await pending;
    // 3 quote lanes stall (budgeted) + 3 history CSV lanes fail fast (503).
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(stats.skew).toBeUndefined();
    expect(stats.vvix).toBeUndefined();
    expect(stats.vix9d).toBeUndefined();
    expect(stats.asOf).toBeUndefined();
    expect(stats.history).toBeUndefined();
  });
});
