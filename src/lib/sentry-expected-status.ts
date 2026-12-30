/**
 * Keeps one designed response out of the Sentry request failure rate.
 *
 * /api/market/prices/[symbol] and /api/market/spx answer 409 { error: "stale" } on purpose
 * when the newest close is behind the latest completed session (ST-3845), so Congress.Trade
 * falls back to its next provider.  Sentry counts that 409 as a failed http.server span, and
 * on a quiet hour a few lagging symbols can trip the failure-rate alert (PagerDuty #813).
 *
 * The signal is not lost: each withheld series still counts in
 * congress_share.stale_price_withheld, and provider errors are still logged.
 */
const STALE_READ_SPANS = new Set(["GET /api/market/prices/[symbol]", "GET /api/market/spx"]);

export function markExpectedStaleRead<
  T extends { name?: string; status?: string; attributes?: Record<string, unknown> }
>(span: T): T {
  if (
    span.name !== undefined &&
    STALE_READ_SPANS.has(span.name) &&
    span.attributes?.["http.response.status_code"] === 409
  ) {
    span.status = "ok";
  }
  return span;
}
