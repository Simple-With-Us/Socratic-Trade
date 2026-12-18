"use client";

import { useMemo } from "react";
import type { FillEvent } from "@/lib/types";
import { realityForMode } from "../lib/derive";
import { fmtMoney, fmtQty } from "../lib/format";
import { feedStatusLabel } from "../lib/labels";
import { Ago, Chip } from "../ui/primitives";
import { fillMarketHoursTitle, SessionChip, tradeDateWeekdayLabel } from "../lib/session-labels";
import { SymbolButton } from "../ui/symbol-drilldown";
import { DayGroups } from "./day-groups";
import { activityStatusTone } from "./status-tone";

const SIDE_LABEL: Record<string, string> = { buy: "BUY", sell: "SELL", short: "SHORT", cover: "COVER" };

function fillSentence(f: FillEvent): string {
  const qty = fmtQty(f.quantity);
  const price = fmtMoney(f.price);
  switch (f.side) {
    case "sell":
      return `Sold ${qty} shares at ${price}.`;
    case "short":
      return `Shorted ${qty} shares at ${price}.`;
    case "cover":
      return `Covered ${qty} shares at ${price}.`;
    default:
      return `Bought ${qty} shares at ${price}.`;
  }
}

export function OrderFillsList({ fills }: { fills: FillEvent[] }) {
  const sorted = useMemo(
    () => [...fills].sort((a, b) => new Date(b.filledAt).getTime() - new Date(a.filledAt).getTime()).slice(0, 100),
    [fills]
  );
  // The cap used to be silent: a desk with more than 100 fills looked complete
  // while everything older was dropped. One honest line, like the phone app's
  // truncation sentence (report 2026-12-16 §5).
  const capped = fills.length > sorted.length;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[length:var(--con-fs-sm)] leading-relaxed text-[color:var(--con-muted)]">
        Most recent executions.
      </p>
      {capped && (
        <p className="text-[length:var(--con-fs-xs)] leading-relaxed text-[color:var(--con-faint)]">
          Showing the newest 100 of {fills.length} executions — older fills stay in the broker&apos;s history.
        </p>
      )}
    <DayGroups
      items={sorted}
      timestamp={(f) => f.filledAt}
      emptyText="No order fills yet."
      renderItem={(f) => {
        const r = realityForMode(f.executionMode ?? (f.source === "live" ? "broker/live" : undefined));
        return (
          <div
            key={f.id}
            className="con-card flex flex-col gap-2 px-4 py-3 text-[length:var(--con-fs-sm)] sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3 sm:gap-y-1"
          >
            <span className="font-bold">
              {SIDE_LABEL[f.side] ?? f.side} <SymbolButton symbol={f.symbol} />
            </span>
            <span className="con-num text-[color:var(--con-muted)]">
              {fmtQty(f.quantity)} @ {fmtMoney(f.price)} = {fmtMoney(f.notional)}
            </span>
            <Chip tone={r.tone} title={r.clarification}>
              {r.word}
            </Chip>
            {/* Placement-time session of the order this fill came from, plus the broker
                TRADE DATE when the fill executed inside the overnight session (the 21:00 ET
                SIP rollover keys the evening leg to the NEXT ET calendar day) — the group
                header above stays Central by owner ruling; this sub-label is the ET fact. */}
            <SessionChip marketHours={f.marketHours} title={fillMarketHoursTitle(f.marketHours)} />
            {tradeDateWeekdayLabel(f.tradeDateEt) && (
              <span
                className="text-[length:var(--con-fs-xs)] font-medium text-[color:var(--con-faint)]"
                title={`Broker trade date ${f.tradeDateEt} (ET).  Fills executed in the overnight session book to the session's trade date, not the calendar day they printed.`}
              >
                Trade date {tradeDateWeekdayLabel(f.tradeDateEt)}
              </span>
            )}
            {f.status !== "filled" && (
              <Chip
                tone={activityStatusTone(f.status)}
                title="Recorded intent awaiting broker-truth reconciliation — it cannot double-place."
              >
                {feedStatusLabel(f.status)}
              </Chip>
            )}
            <p className="w-full text-[length:var(--con-fs-xs)] leading-relaxed text-[color:var(--con-muted)] sm:w-auto sm:flex-1">
              {fillSentence(f)}
            </p>
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)] sm:ml-auto">
              <Ago iso={f.filledAt} />
            </span>
          </div>
        );
      }}
    />
    </div>
  );
}
