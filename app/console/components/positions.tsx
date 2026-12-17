"use client";

/** Positions table with a per-position protection column derived honestly
 *  from the snapshot (resting broker stop order, app-managed stop rule, or
 *  "—" when nothing protects). Money in tabular numerals; missing = "—". */

import { memo, useMemo, useState } from "react";
import Link from "next/link";
import type { DashboardSnapshot, SymbolMeta } from "../../dashboard-types";
import type { EquityPosition, OptionPosition } from "@/lib/types";
import { deriveProtection, deriveUnmanagedShorts, grossExposure, grossExposureWeightPct, unmanagedShortNotice } from "../lib/derive";
import { cx, fmtMoney, fmtPct, fmtQty, paperDelayNote, EM_DASH, SENTENCE_GAP } from "../lib/format";
import { useIsDesktopConsole } from "../lib/use-media-query";
import { Card, Dash, Empty, SignedText } from "../ui/primitives";
import { SymbolButton } from "../ui/symbol-drilldown";
import { sortRows, SortableTh, useTableSort, type TableSort } from "./table-sort";

/** W31 / OD-11 filter chips: All / Long / Short over the open positions. */
type PositionsSideFilter = "all" | "long" | "short";

/** Concentration cue for a position's weight vs. policy.maxSymbolExposurePct.
 *  Text-first (the label always names "over cap"), color only reinforces —
 *  a colorblind or screen-reader user still gets the same information. */
interface ExposureCue {
  tone?: "warn" | "neg";
  label?: string;
  title?: string;
}

function exposureCue(weightPct: number | undefined, capPct: number | undefined): ExposureCue {
  if (weightPct === undefined || !capPct || capPct <= 0 || weightPct <= capPct) return {};
  const ratio = weightPct / capPct;
  const grossly = ratio >= 1.5;
  return {
    tone: grossly ? "neg" : "warn",
    label: grossly ? "well over cap" : "over cap",
    title: `${fmtPct(weightPct, 1)} of account value exceeds the ${capPct}% max-single-symbol exposure cap (${ratio.toFixed(1)}x).`
  };
}

/** One position's derived values, computed once per payload in PositionsCard and
 *  shared by both layouts. */
interface PositionRowView {
  p: EquityPosition;
  short: boolean;
  unrealized: number | undefined;
  unrealizedPct: number | undefined;
  weightPct: number | undefined;
  protection: ReturnType<typeof deriveProtection>;
  meta: SymbolMeta | undefined;
  exposure: ExposureCue;
}

/** Sort keys over the shared per-position view — one accessor set drives BOTH
 *  layouts so the table and the phone cards can never disagree on order. */
const POSITION_SORT_ACCESSORS: Record<string, (row: PositionRowView) => unknown> = {
  symbol: (row) => row.p.symbol,
  qty: (row) => row.p.quantity,
  avgCost: (row) => row.p.averageCost,
  value: (row) => row.p.marketValue,
  weight: (row) => row.weightPct,
  unrealized: (row) => row.unrealized,
  protection: (row) => row.protection.label ?? undefined
};

/** One open-position row, rendered as the ≥lg table row or the <lg card (W20 /
 *  ST-4689).  Both call sites share this component, so the two layouts cannot drift
 *  apart. */
function PositionRow({ row, layout }: { row: PositionRowView; layout: "table" | "card" }) {
  const { p, short, unrealized, unrealizedPct, weightPct, protection, meta, exposure } = row;

  if (layout === "card") {
    return (
      <div className="flex flex-col gap-2 px-4 py-3 text-[length:var(--con-fs-sm)]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <SymbolButton symbol={p.symbol} />
              {short && <span className="text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-warn)]">SHORT</span>}
              {meta?.companyName && (
                <span className="truncate text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                  {meta.companyName}
                </span>
              )}
            </div>
          </div>
          {weightPct !== undefined && (
            <span
              className="con-num shrink-0 text-right font-semibold"
              style={exposure.tone ? { color: exposure.tone === "neg" ? "var(--con-neg)" : "var(--con-warn)" } : undefined}
              title={exposure.title}
            >
              <span className="font-normal text-[color:var(--con-faint)]">Weight:</span>&nbsp;&nbsp;{fmtPct(weightPct, 1, false)}
              {exposure.label && <span className="block text-[length:var(--con-fs-xs)]">{exposure.label}</span>}
            </span>
          )}
        </div>
        <div className="con-num grid grid-cols-2 gap-x-3 gap-y-1.5 mt-1">
          <div>
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">Qty:</span>&nbsp;&nbsp;<span>{fmtQty(p.quantity)}</span>
          </div>
          <div className="text-right">
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">P&amp;L:</span>&nbsp;&nbsp;<span>
              {unrealized === undefined ? (
                <Dash />
              ) : (
                <SignedText value={unrealized}>
                  {`${unrealized > 0 ? "+" : ""}${fmtMoney(unrealized)}`}
                  {unrealizedPct !== undefined ? ` (${fmtPct(unrealizedPct, 1, true)})` : ""}
                </SignedText>
              )}
            </span>
          </div>
          <div>
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">Value:</span>&nbsp;&nbsp;<span>{fmtMoney(p.marketValue)}</span>
          </div>
          <div className="text-right" title={protection.detail}>
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">Protection:</span>&nbsp;&nbsp;<span>
              {protection.label === null ? (
                <span className="text-[color:var(--con-faint)]">{EM_DASH}</span>
              ) : (
                <span
                  className="font-semibold"
                  style={{ color: protection.tone === "warn" ? "var(--con-warn)" : protection.tone === "pos" ? "var(--con-pos)" : "var(--con-muted)" }}
                >
                  {protection.label}
                </span>
              )}
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <tr>
      <td>
        <SymbolButton symbol={p.symbol} />
        {short && (
          <span className="ml-1.5 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-warn)]">SHORT</span>
        )}
        {meta?.companyName && (
          <span className="block max-w-44 truncate pl-[26px] text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
            {meta.companyName}
          </span>
        )}
      </td>
      <td className="num con-num">{fmtQty(p.quantity)}</td>
      <td className="num con-num">{fmtMoney(p.averageCost)}</td>
      <td className="num con-num">{fmtMoney(p.marketValue)}</td>
      <td className="num con-num" title={exposure.title}>
        {weightPct === undefined ? (
          <Dash />
        ) : (
          <span style={exposure.tone ? { color: exposure.tone === "neg" ? "var(--con-neg)" : "var(--con-warn)" } : undefined}>
            {fmtPct(weightPct, 1, false)}
            {exposure.label && (
              <span className="ml-1 text-[length:var(--con-fs-xs)] font-semibold">({exposure.label})</span>
            )}
          </span>
        )}
      </td>
      <td className="num">
        {unrealized === undefined ? (
          <Dash />
        ) : (
          <SignedText value={unrealized}>
            {`${unrealized > 0 ? "+" : ""}${fmtMoney(unrealized)}`}
            {unrealizedPct !== undefined ? ` (${fmtPct(unrealizedPct, 1, true)})` : ""}
          </SignedText>
        )}
      </td>
      <td title={protection.detail}>
        {protection.label === null ? (
          <span className="text-[color:var(--con-faint)]">{EM_DASH}</span>
        ) : (
          <span
            className="text-[length:var(--con-fs-xs)] font-semibold"
            style={{ color: protection.tone === "warn" ? "var(--con-warn)" : protection.tone === "pos" ? "var(--con-pos)" : "var(--con-muted)" }}
          >
            {protection.label}
          </span>
        )}
      </td>
    </tr>
  );
}

/** One option contract row, rendered as the ≥lg table row or the <lg card (W20 /
 *  ST-4689).  Same derivation in both layouts — never duplicated. */
function OptionPositionRow({ opt, layout }: { opt: OptionPosition; layout: "table" | "card" }) {
  const qty = opt.quantity;
  const short = qty < 0;
  const costBasis = opt.averageCost * qty * 100;
  const unrealized = opt.marketValue - costBasis;
  const unrealizedPct = costBasis !== 0 ? (unrealized / Math.abs(costBasis)) * 100 : undefined;

  if (layout === "card") {
    return (
      <div className="flex flex-col gap-2 px-4 py-3 text-[length:var(--con-fs-sm)]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-xs">{opt.symbol}</span>
              {short && <span className="text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-warn)]">SHORT</span>}
            </div>
            <div className="mt-0.5 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)] flex items-center gap-1">
              <span>Underlying:</span>
              <SymbolButton symbol={opt.underlyingSymbol} />
              <span>| Strike: ${opt.strikePrice} | {opt.optionType.toUpperCase()} | Exp: {opt.expirationDate}</span>
            </div>
          </div>
        </div>
        <div className="con-num grid grid-cols-2 gap-x-3 gap-y-1.5 mt-1">
          <div>
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">Qty:</span>&nbsp;&nbsp;<span>{fmtQty(qty)}</span>
          </div>
          <div className="text-right">
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">P&amp;L:</span>&nbsp;&nbsp;<span>
              <SignedText value={unrealized}>
                {`${unrealized > 0 ? "+" : ""}${fmtMoney(unrealized)}`}
                {unrealizedPct !== undefined ? ` (${fmtPct(unrealizedPct, 1, true)})` : ""}
              </SignedText>
            </span>
          </div>
          <div>
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">Value:</span>&nbsp;&nbsp;<span>{fmtMoney(opt.marketValue)}</span>
          </div>
          <div className="text-right">
            <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">Avg Cost:</span>&nbsp;&nbsp;<span>{fmtMoney(opt.averageCost)}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <tr>
      <td className="font-mono text-xs">{opt.symbol}</td>
      <td>
        <SymbolButton symbol={opt.underlyingSymbol} />
      </td>
      <td>
        <span className="font-semibold">${opt.strikePrice}</span>{" "}
        <span className={opt.optionType === "call" ? "text-indigo-400" : "text-pink-400"}>
          {opt.optionType.toUpperCase()}
        </span>
      </td>
      <td>{opt.expirationDate}</td>
      <td className="num con-num">{fmtQty(qty)}</td>
      <td className="num con-num">{fmtMoney(opt.averageCost)}</td>
      <td className="num con-num">{fmtMoney(opt.marketValue)}</td>
      <td className="num">
        <SignedText value={unrealized}>
          {`${unrealized > 0 ? "+" : ""}${fmtMoney(unrealized)}`}
          {unrealizedPct !== undefined ? ` (${fmtPct(unrealizedPct, 1, true)})` : ""}
        </SignedText>
      </td>
    </tr>
  );
}

export const PositionsCard = memo(function PositionsCard({ snapshot }: { snapshot: DashboardSnapshot }) {
  const positions = snapshot.positions ?? [];
  const equity = snapshot.portfolio?.totalMarketValue;
  const exposureCap = snapshot.policy.maxSymbolExposurePct;
  // Advisory only (mirrors the per-row muted protection state): shorts the app's stop
  // monitors deliberately skip while short selling is off. Same copy as Guardrails.
  const unmanaged = deriveUnmanagedShorts(positions, snapshot.policy);
  const unmanagedShorts = unmanagedShortNotice(unmanaged.count, unmanaged.reason ?? undefined);

  // Computed once per position and shared by both the ≥lg table and the
  // <lg card list below, so the two layouts can never drift out of sync.
  // Weight is the UNSIGNED share of gross exposure (owner decision 2026-08-08):
  // a signed weight rendered "-0.0%"/"-1.8%" artifacts for shorts, whose
  // direction the SHORT tag already carries.
  const grossTotal = grossExposure(positions);
  const rows: PositionRowView[] = positions.map((p) => {
    const short = p.quantity < 0;
    const costBasis = p.averageCost * p.quantity;
    const unrealized =
      Number.isFinite(p.marketValue) && Number.isFinite(costBasis) ? p.marketValue - costBasis : undefined;
    const unrealizedPct =
      unrealized !== undefined && costBasis !== 0 ? (unrealized / Math.abs(costBasis)) * 100 : undefined;
    const weightPct = grossExposureWeightPct(p.marketValue, grossTotal);
    // The over-cap cue keeps the policy cap's own basis — |value| as a share of ACCOUNT
    // value (maxSymbolExposurePct is defined against account value, not gross exposure);
    // its tooltip spells out that percentage.
    const equitySharePct =
      equity && equity !== 0 && Number.isFinite(p.marketValue) ? (Math.abs(p.marketValue) / Math.abs(equity)) * 100 : undefined;
    const protection = deriveProtection(p, snapshot.orders ?? [], snapshot.policy, snapshot.stopPlanBySymbol?.[p.symbol]);
    const meta = snapshot.symbolMetaBySymbol?.[p.symbol];
    const exposure = exposureCue(equitySharePct, exposureCap);
    return { p, short, unrealized, unrealizedPct, weightPct, protection, meta, exposure };
  });

  // W20 / ST-4689: mount ONE tree per breakpoint (the scan-table pattern), so a
  // position is not rendered twice in the DOM on every width.
  const isDesktop = useIsDesktopConsole();
  // W31 / OD-11: side filter over BOTH tables (stocks and option contracts).
  const [sideFilter, setSideFilter] = useState<PositionsSideFilter>("all");
  // Client-side column sort (the scan table's pattern, no column picker).
  // Starts null — the snapshot's own order — and both layouts share the
  // result, so table and phone cards stay in the same order.
  const { sort, toggle } = useTableSort();
  const shownRows = useMemo(
    () =>
      sortRows(
        rows.filter((r) => sideFilter === "all" || (sideFilter === "long" ? !r.short : r.short)),
        sort as TableSort,
        POSITION_SORT_ACCESSORS
      ),
    [rows, sideFilter, sort]
  );
  const shownOptions = (snapshot.options ?? []).filter((opt) => sideFilter === "all" || (sideFilter === "long" ? opt.quantity >= 0 : opt.quantity < 0));

  return (
    <>
      <Card title={`Positions (${positions.length})`} padded={false}>
        {paperDelayNote(snapshot.priceDelay) && (
          <p className="border-b border-[color:var(--con-line)] px-4 py-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
            {paperDelayNote(snapshot.priceDelay)}
          </p>
        )}
        {unmanagedShorts && (
          <div className="border-b border-[color:var(--con-line)] px-4 py-2 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-warn)]">
            {unmanagedShorts}{" "}
            <Link href="/console/guardrails" className="font-semibold text-[color:var(--con-accent)]">
              Open Guardrails
            </Link>
          </div>
        )}
        {positions.length === 0 ? (
        <Empty>No open positions in this account.</Empty>
      ) : (
        <>
          {/* W31 / OD-11: side filter chips with honest counts. */}
          <div className="flex flex-wrap gap-1 border-b border-[color:var(--con-line)] px-4 py-2" role="group" aria-label="Filter positions by side">
            {(
              [
                { id: "all", label: "All", count: rows.length },
                { id: "long", label: "Long", count: rows.filter((r) => !r.short).length },
                { id: "short", label: "Short", count: rows.filter((r) => r.short).length }
              ] as Array<{ id: PositionsSideFilter; label: string; count: number }>
            ).map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={() => setSideFilter(chip.id)}
                className={cx(
                  "min-h-11 rounded-control px-3 text-[length:var(--con-fs-xs)] font-semibold",
                  sideFilter === chip.id
                    ? "bg-[color:var(--con-accent-soft)] text-[color:var(--con-accent)]"
                    : "text-[color:var(--con-muted)] hover:text-[color:var(--con-fg)]"
                )}
              >
                {chip.label} <span className="con-num">{chip.count}</span>
              </button>
            ))}
          </div>
          {isDesktop && (
          <div className="overflow-x-auto">
            <table className="con-table">
              <thead>
                <tr>
                  <SortableTh id="symbol" sort={sort} onToggle={toggle} title="Ticker — click a symbol to open its price history and details.">
                    Symbol
                  </SortableTh>
                  <SortableTh id="qty" sort={sort} onToggle={toggle} className="num" title="Shares held; negative means a short position.">
                    Qty
                  </SortableTh>
                  <SortableTh id="avgCost" sort={sort} onToggle={toggle} className="num" title="Average price paid per share.">
                    Avg cost
                  </SortableTh>
                  <SortableTh id="value" sort={sort} onToggle={toggle} className="num" title="Current market value of the position.">
                    Value
                  </SortableTh>
                  <SortableTh id="weight" sort={sort} onToggle={toggle} className="num" title={"Share of gross exposure (absolute): this position's |market value| as a percent of the sum of |market value| across all open positions." + SENTENCE_GAP + "Direction is carried by the SHORT tag, so shorts never show a negative weight."}>
                    Weight
                  </SortableTh>
                  <SortableTh id="unrealized" sort={sort} onToggle={toggle} className="num" title="Market value minus cost basis — the gain or loss if you closed now.">
                    Unrealized
                  </SortableTh>
                  <SortableTh id="protection" sort={sort} onToggle={toggle} title="What protects this position: a resting broker stop order, an app-managed stop rule, or nothing (—).">
                    Protection
                  </SortableTh>
                </tr>
              </thead>
              <tbody>
                {shownRows.map((row) => (
                  <PositionRow key={row.p.symbol} row={row} layout="table" />
                ))}
              </tbody>
            </table>
          </div>
          )}

          {/* <lg: the table's horizontal scroll isn't a good hand-held experience —
              one card per position instead, same fields plus the same honest
              protection/exposure cues. */}
          {!isDesktop && (
          <div className="flex flex-col divide-y divide-[color:var(--con-line)]">
            {shownRows.map((row) => (
                <PositionRow key={row.p.symbol} row={row} layout="card" />
              ))}
          </div>
          )}
        </>
      )}
    </Card>
    {snapshot.options && snapshot.options.length > 0 && (
      <Card title="Unmanaged Options (no automated exit protection)" padded={false} className="mt-4">
        {isDesktop && (
        <div className="overflow-x-auto">
          <table className="con-table">
            <thead>
              <tr>
                <th title="OCC option symbol.">Symbol</th>
                <th title="Underlying symbol.">Underlying</th>
                <th title="Option type (Call/Put) and strike price.">Strike / Type</th>
                <th title="Expiration date.">Expiration</th>
                <th className="num" title="Number of contracts held; negative means short/written.">Qty</th>
                <th className="num" title="Average price paid per contract (not multiplier-adjusted).">Avg cost</th>
                <th className="num" title="Current market value of the option position (multiplier-adjusted).">Value</th>
                <th className="num" title="Gain or loss if closed now.">Unrealized P&amp;L</th>
              </tr>
            </thead>
            <tbody>
              {shownOptions.map((opt) => (
                <OptionPositionRow key={opt.symbol} opt={opt} layout="table" />
              ))}
            </tbody>
          </table>
        </div>
        )}

        {!isDesktop && (
        <div className="flex flex-col divide-y divide-[color:var(--con-line)]">
          {shownOptions.map((opt) => (
              <OptionPositionRow key={opt.symbol} opt={opt} layout="card" />
            ))}
        </div>
        )}
      </Card>
    )}
  </>
);
});
