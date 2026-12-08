import { afterEach, describe, expect, it, vi } from "vitest";
import { getObject } from "../src/lib/market-signals/massive-s3";

// BD-06 (ST-4726): the 30s download budget used to be cancelled after the headers and before the
// body read, so a stalled S3 body held the download past any budget.   The budget must cut off
// the body too.   SigV4 credentials come from the env fallback so the fetch is actually reached.
describe("massive-s3 getObject body-read budget (BD-06)", () => {
  const originalMassiveAccessKeyId = process.env.MASSIVE_ACCESS_KEY_ID;
  const originalMassiveSecretAccessKey = process.env.MASSIVE_SECRET_ACCESS_KEY;
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    // Restore the credentials the surrounding environment supplied, deleting only the ones
    // that were unset before this file ran (Kody review of PR #5556).
    if (originalMassiveAccessKeyId === undefined) delete process.env.MASSIVE_ACCESS_KEY_ID;
    else process.env.MASSIVE_ACCESS_KEY_ID = originalMassiveAccessKeyId;
    if (originalMassiveSecretAccessKey === undefined) delete process.env.MASSIVE_SECRET_ACCESS_KEY;
    else process.env.MASSIVE_SECRET_ACCESS_KEY = originalMassiveSecretAccessKey;
  });

  it("gives up on a stalled flat-file body at its 30s budget and returns null", async () => {
    process.env.MASSIVE_ACCESS_KEY_ID = "massive-access-test";
    process.env.MASSIVE_SECRET_ACCESS_KEY = "massive-secret-test";
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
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
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers();

    const pending = getObject("us_stocks_sip/day_aggs_v1/2026/12/2026-12-03.csv.gz");
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(settled).toBe(false); // still inside the 30s budget
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await pending).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
