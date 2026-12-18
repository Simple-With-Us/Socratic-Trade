// fill-session-fields.ts — snapshot-time session/trade-date attachment for fill rows.
//
// The fill_events table stores no placement-session column, so the snapshot builder attaches
// the two DISPLAY fields here instead of migrating the ledger:
//   marketHours  — the linked proposal's placement-time session (TradeProposal.marketHours);
//                  absent when no proposal is linked (protective stops, external orders) or
//                  the value is not one of the known union members.
//   tradeDateEt  — the broker TRADE DATE for fills inside the overnight session, derived from
//                  filledAt under the 23/5 rollover (overnightFillTradeDateEt); undefined for
//                  day-session fills, whose trade date is just their own ET calendar day.
// Both are pure derivations over data the snapshot already has — nothing is invented, and a
// row with neither field attaches nothing (the original object is returned unchanged).
import { overnightFillTradeDateEt } from "./market-hours";
import type { FillEvent, MarketHours, TradeProposal } from "./types";

const MARKET_HOURS_VALUES: readonly MarketHours[] = ["regular_hours", "extended_hours", "all_day_hours"];

export function enrichSnapshotFillRow(
  fill: FillEvent,
  proposal: Pick<TradeProposal, "marketHours"> | undefined
): FillEvent {
  const marketHours =
    proposal && MARKET_HOURS_VALUES.includes(proposal.marketHours) ? proposal.marketHours : undefined;
  const filledAtMs = Date.parse(fill.filledAt);
  const tradeDateEt = Number.isFinite(filledAtMs) ? overnightFillTradeDateEt(new Date(filledAtMs)) : undefined;
  if (marketHours === undefined && tradeDateEt === undefined) return fill;
  return {
    ...fill,
    ...(marketHours !== undefined ? { marketHours } : {}),
    ...(tradeDateEt !== undefined ? { tradeDateEt } : {})
  };
}
