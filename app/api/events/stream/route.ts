import { shouldDeliverDashboardEvent, subscribeDashboardEvents, type DashboardEvent } from "@/lib/events";
import { resolveRequestUserIdOrResponse } from "@/lib/request-user";

export const dynamic = "force-dynamic";
// Must run on the Node runtime so it shares the in-process event bus with the scheduler/strategy.
export const runtime = "nodejs";

// Server-Sent Events stream of dashboard-relevant events. The browser opens one EventSource
// here and refreshes /api/dashboard when an event arrives, instead of polling every 30s.

// Heartbeat cadence; the proxy keep-alive comment rides on it.
const HEARTBEAT_INTERVAL_MS = 25_000;
// Zero demand for two whole heartbeat intervals is a stalled reader (a sleeping laptop behind
// a proxy), not a slow one. Demand is measured against a high-water mark of four frames, so
// "desiredSize at or below zero" means at least four frames arrived with no read in between;
// a consumer that reads anything within the window keeps demand positive and the clock reset.
const STALL_CLOSE_AFTER_MS = HEARTBEAT_INTERVAL_MS * 2;
// Unread bytes tolerated before closing outright. A reading client never comes close: this
// only bounds the queue when demand vanished and events keep arriving faster than the stall
// window would notice.
const MAX_UNREAD_BYTES = 1_048_576;
// Queuing strategy for the stream: without a mark of its own the high-water mark is one
// frame, and a consumer reading one frame per heartbeat would then sit at exactly zero
// demand forever, which the stall guard would misread as a stalled reader.
const STREAM_HIGH_WATER_MARK = 4;

export async function GET(request: Request) {
  // Tenant isolation: only forward events belonging to this subscriber. The in-process bus is
  // shared across all connected clients, so without a server-side filter every EventSource would
  // receive other tenants' order/proposal/symbol metadata (relying on the client to ignore it).
  const subscriberId = resolveRequestUserIdOrResponse(request);
  if (subscriberId instanceof Response) return subscriberId;
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  // When demand vanished (desiredSize at or below zero), the fake-clock time it vanished at,
  // else null. Any pull or positive-demand send clears it.
  let stalledSince: number | null = null;
  let unreadBytes = 0;
  // Assigned inside start, where the controller lives; the stall guard, pull and cancel all
  // share one idempotent teardown.
  let close: () => void = () => undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const noteDemand = () => {
        stalledSince = null;
        unreadBytes = 0;
      };
      const send = (chunk: string) => {
        try {
          const demand = controller.desiredSize;
          if (demand !== null && demand <= 0) {
            // The queue already holds at least the high-water mark and nothing has read it.
            stalledSince ??= Date.now();
            unreadBytes += encoder.encode(chunk).byteLength;
            if (unreadBytes > MAX_UNREAD_BYTES) {
              close();
              return;
            }
          } else if (demand !== null) {
            noteDemand();
          }
          controller.enqueue(encoder.encode(chunk));
        } catch {
          // controller already closed — ignore.
        }
      };

      close = () => {
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      // Open the stream and signal readiness.
      send(": connected\n\n");
      send("event: ready\ndata: {}\n\n");

      unsubscribe = subscribeDashboardEvents((event: DashboardEvent) => {
        // Tagged events only reach their owner; untagged events only reach everyone when
        // their type is on the global allowlist (see GLOBAL_DASHBOARD_EVENT_TYPES).
        if (!shouldDeliverDashboardEvent(event, subscriberId)) return;
        send(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      });

      // Heartbeat comment keeps the tunnel/proxy from dropping an idle connection, and is
      // also the stall checker: a subscriber that has shown no demand for two intervals
      // gets its stream closed so the browser's EventSource reconnects on its own.
      heartbeat = setInterval(() => {
        if (stalledSince !== null && Date.now() - stalledSince >= STALL_CLOSE_AFTER_MS) {
          close();
          return;
        }
        send(": ping\n\n");
      }, HEARTBEAT_INTERVAL_MS);

      request.signal.addEventListener("abort", close);
    },
    pull() {
      // The consumer drained the queue; the stall clock restarts from here.
      stalledSince = null;
      unreadBytes = 0;
    },
    cancel() {
      close();
    }
  }, { highWaterMark: STREAM_HIGH_WATER_MARK });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    }
  });
}
