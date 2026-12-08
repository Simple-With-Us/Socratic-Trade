// ST-4727 BA-12: the dashboard event stream must not become an unbounded queue when a
// subscriber stops reading. A stalled stream closes inside the stall window (two heartbeat
// intervals) so the browser's EventSource reconnects; a stream that is actually read stays
// open no matter how many heartbeats pass.
//
// Fake timers are scoped to the clock and interval functions only: faking the microtask
// tickers too stalls the stream's own read resolution, which this test depends on.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dashboardSubscriberCount, emitDashboardEvent } from "../src/lib/events";
import { GET } from "../app/api/events/stream/route";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

async function openStream(): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const response = await GET(new Request("http://localhost/api/events/stream"));
  expect(response.status).toBe(200);
  expect(response.body).toBeInstanceOf(ReadableStream);
  // The route subscribed on start; nothing else in this worker holds a listener.
  expect(dashboardSubscriberCount()).toBe(1);
  return (response.body as ReadableStream<Uint8Array>).getReader();
}

/** Read until the stream reports done (bounded), proving the server closed it. */
async function readUntilDone(reader: ReadableStreamDefaultReader<Uint8Array>, maxFrames: number): Promise<number> {
  let frames = 0;
  while (frames < maxFrames) {
    const { done } = await reader.read();
    if (done) return frames;
    frames += 1;
  }
  return frames;
}

describe("GET /api/events/stream backpressure", () => {
  it("closes a subscriber that never reads once the stall window passes, and unsubscribes it", async () => {
    const reader = await openStream();

    // Zero demand first arrives when the queue reaches the four-frame high-water mark (the
    // third heartbeat tick), so two heartbeat intervals of zero demand end at t=125s.
    await vi.advanceTimersByTimeAsync(75_000);
    expect(dashboardSubscriberCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(dashboardSubscriberCount()).toBe(1);

    // The second zero-demand heartbeat tick crosses the window: the stalled stream closes,
    // the subscriber count returns to zero, and reads report done so the browser reconnects.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(dashboardSubscriberCount()).toBe(0);
    // The stalled queue holds a handful of frames (greeting, ready, heartbeats); draining it
    // ends in done rather than a pending read.
    const frames = await readUntilDone(reader, 12);
    expect(frames, "frames delivered before the close took effect").toBeLessThan(12);
  });

  it("keeps a subscriber that reads normally open across several heartbeats", async () => {
    const reader = await openStream();

    // Read one frame per heartbeat. Six 25s heartbeats pass (t=25 through t=150) and every
    // read proves demand, so the stall guard never arms against this stream.
    for (let i = 0; i < 6; i++) {
      // Start the read before advancing: when the buffer is empty the read waits for the
      // heartbeat that only fires while fake time moves.
      const pending = reader.read();
      await vi.advanceTimersByTimeAsync(25_000);
      const { done, value } = await pending;
      expect(done, `frame ${i}`).toBe(false);
      expect(value?.byteLength).toBeGreaterThan(0);
    }
    expect(dashboardSubscriberCount()).toBe(1);

    // Delivered events still flow to the live subscriber. Older frames sit ahead of it in
    // the queue, so read until the emitted event arrives (bounded).
    emitDashboardEvent({ type: "dirty", at: new Date().toISOString() });
    let delivered = "";
    for (let i = 0; i < 8; i++) {
      const frame = await reader.read();
      if (frame.done) break;
      delivered = new TextDecoder().decode(frame.value);
      if (delivered.includes("event: dirty")) break;
    }
    expect(delivered).toContain("event: dirty");
  });
});
