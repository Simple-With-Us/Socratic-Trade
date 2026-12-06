"use client";

/** The watchlist quote stamp (ST-4725 WC-05). Lives outside page.tsx because a Next.js
 *  page module may only export its default. */

import { Chip, Ago } from "../ui/primitives";
import { fmtMoney, paperDelayNote, timeAgo, EM_DASH, SENTENCE_GAP } from "../lib/format";
import { delayedFallbackStampLabel, delayedFallbackStampTitle } from "@/lib/proposal-price-review";
import { useNow } from "../lib/use-now";

export interface WatchlistQuote {
  symbol: string;
  price?: number;
  asOf?: string;
  provider?: string;
  /** Wall-clock ISO when the venue was fetched (staleness of the snapshot).  The route already
   *  sends it; the page used to drop it, so a minutes-old price printed like a live one. */
  fetchedAt?: string;
  /** True when the price is the delayed Yahoo fallback tape, not the account's live feed. */
  delayedFallback?: boolean;
  /** Set when the price was aligned to the Alpaca PAPER 15-minute clock. */
  priceDelayLabel?: "15-min delayed";
}

/** What a quote's own stamp says, as one line: how old it is and whether it came off the
 *  delayed fallback tape (ST-4725 WC-05).  Empty when there is nothing honest to say.  The
 *  visible age renders as a counting <Ago>; this text feeds the desktop cell's tooltip and the
 *  unit test.  Callers pass the shared clock (useNow) — reading Date.now() during
 *  render would make the tooltip disagree with the counting Ago beside it (Kody). */
export function quoteStamp(quote: WatchlistQuote | undefined, now: number): string {
  if (!quote) return "";
  const parts: string[] = [];
  const iso = quote.fetchedAt ?? quote.asOf;
  const age = iso ? timeAgo(iso, now) : EM_DASH;
  if (age !== EM_DASH) parts.push(age);
  if (quote.delayedFallback) parts.push(delayedFallbackStampLabel());
  return parts.join(" · ");
}

/** The desktop price cell (Kody 4810250331): the shared clock is read HERE — a leaf that
 *  owns the "As of" tooltip — so a clock tick re-renders only this cell, not the whole row's
 *  subtree (SymbolButton, actions, quote cells) for every watched symbol. */
export function WatchlistPriceCell({
  item,
  quote,
  priceDelay
}: {
  item: { symbol: string };
  quote: WatchlistQuote | undefined;
  priceDelay?: { label: "15-min delayed"; asOf: string };
}) {
  const now = useNow();
  const stamp = quoteStamp(quote, now);
  return (
    <td
      className="num con-num"
      title={
        typeof quote?.price === "number"
          ? `${item.symbol}: ${fmtMoney(quote.price)}${quote.provider ? ` via ${quote.provider}` : ""}${priceDelay ? `.${SENTENCE_GAP}${paperDelayNote(priceDelay)}` : `.${SENTENCE_GAP}Quotes may be delayed.`}${stamp ? `${SENTENCE_GAP}As of: ${stamp}.` : ""}`
          : "No quote available — quotes come from the active account's data source and may be delayed."
      }
    >
      <div className="flex flex-col items-end gap-0.5">
        <span>{typeof quote?.price === "number" ? fmtMoney(quote.price) : EM_DASH}</span>
        <QuoteStamp quote={quote} />
      </div>
    </td>
  );
}

/** The stamp rendered beside a price: the counting age, plus the approval cards' warn chip
 *  when the price is the delayed fallback tape.  Nothing renders when there is no quote. */
export function QuoteStamp({ quote }: { quote: WatchlistQuote | undefined }) {
  if (!quote) return null;
  const iso = quote.fetchedAt ?? quote.asOf;
  if (typeof quote.price !== "number" && !iso && !quote.delayedFallback) return null;
  return (
    <div className="flex items-center justify-end gap-1.5 text-[length:var(--con-fs-2xs)] font-normal text-[color:var(--con-faint)]">
      {quote.delayedFallback && (
        <Chip tone="warn" title={delayedFallbackStampTitle()}>
          {delayedFallbackStampLabel()}
        </Chip>
      )}
      {iso && <Ago iso={iso} />}
    </div>
  );
}
