/** ST-4725 WC-05 — a watchlist price says how old it is, and says so when it came off the
 *  delayed fallback tape.
 *
 *  The bug: `GET /api/watchlist` already sent `fetchedAt`, `delayedFallback` and
 *  `priceDelayLabel` on every quote (they are `BrokerQuote` fields the route passes through
 *  `alignBrokerQuoteRecord`), but the page's `WatchlistQuote` type declared none of them and
 *  rendered only the number.  A price fetched minutes ago — or the delayed Yahoo tape the
 *  cascade kept when the live snapshot missed — printed exactly like a live one, on the screen
 *  used to judge a quote before acting on it.
 *
 *  The contract now: `quoteStamp` reads the age off `fetchedAt` (falling back to the trade-time
 *  `asOf`) and appends the approval cards' "Delayed Quote" label when the fallback tape is in
 *  use; `QuoteStamp` renders that as a counting `<Ago>` beside the price, on the phone card and
 *  the desktop row alike.  No quote, no stamp — the dash stays honest. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QuoteStamp, quoteStamp, type WatchlistQuote } from "../app/console/watchlist/quote-stamp";

const NOW = Date.parse("2026-12-04T22:00:00.000Z");
const minutesAgo = (n: number) => new Date(NOW - n * 60_000).toISOString();

function quote(partial: Partial<WatchlistQuote>): WatchlistQuote {
  return { symbol: "AAPL", ...partial };
}

describe("quoteStamp", () => {
  it("says how old the snapshot is, from fetchedAt, falling back to the trade-time asOf", () => {
    expect(quoteStamp(quote({ fetchedAt: minutesAgo(4), asOf: minutesAgo(90) }), NOW)).toBe("4m ago");
    expect(quoteStamp(quote({ asOf: minutesAgo(2) }), NOW)).toBe("2m ago");
  });

  it("appends the Delayed Quote label when the price is the fallback tape", () => {
    expect(quoteStamp(quote({ fetchedAt: minutesAgo(1), delayedFallback: true }), NOW)).toBe("1m ago · Delayed Quote");
    // The fallback flag alone is still worth saying, even with no readable time.
    expect(quoteStamp(quote({ delayedFallback: true }), NOW)).toBe("Delayed Quote");
  });

  it("stays empty when there is nothing honest to say: no quote, no times, no fallback", () => {
    expect(quoteStamp(undefined, NOW)).toBe("");
    expect(quoteStamp(quote({}), NOW)).toBe("");
    // An unreadable timestamp is not an age.
    expect(quoteStamp(quote({ asOf: "not a date" }), NOW)).toBe("");
  });
});

describe("the stamp renders beside the price", () => {
  it("renders the age as a counting Ago, with the exact time hidden beside it", () => {
    // Ago reads the real clock on a static render, so the timestamp is relative to now.
    const recent = new Date(Date.now() - 4 * 60_000).toISOString();
    const html = renderToStaticMarkup(<QuoteStamp quote={quote({ fetchedAt: recent })} />).replace(/<!-- -->/g, "");
    expect(html).toMatch(/<span aria-hidden="true">4m ago<\/span>/);
    expect(html).toMatch(/<time dateTime="[^"]+"/);
    expect(html).not.toContain("Delayed Quote");
  });

  it("renders the warn Delayed Quote chip only when the fallback tape is in use", () => {
    const html = renderToStaticMarkup(<QuoteStamp quote={quote({ delayedFallback: true })} />);
    expect(html).toContain("Delayed Quote");
    expect(html).toMatch(/con-chip-warn/);
    // The chip's hover text is the approval cards' delayed-quote note (rendered as the
    // tooltip's visually hidden content on the server).
    expect(html).toContain("This price is delayed.");
  });

  it("renders nothing for a missing quote, so the dash stays alone", () => {
    expect(renderToStaticMarkup(<QuoteStamp quote={undefined} />)).toBe("");
    // A priced quote with no times and no fallback flag gets the price only.
    expect(renderToStaticMarkup(<QuoteStamp quote={quote({})} />)).toBe("");
  });
});

describe("the price and the stamp share the row", () => {
  it("the phone card keeps the price prominent and parks the stamp under it", () => {
    // The row lives in the page; the stamp classes live in the stamp module (a page module
    // may only export its default).
    const page = read("app/console/watchlist/page.tsx");
    expect(page).toMatch(/flex flex-col items-end gap-0\.5[^>]*">\s*<div className="con-num text-right[^"]*">\s*\{typeof quote\?\.price === "number" \? fmtMoney\(quote\.price\) : EM_DASH\}\s*<\/div>\s*<QuoteStamp quote=\{quote\} \/>/);
    expect(read("app/console/watchlist/quote-stamp.tsx")).toContain("text-[length:var(--con-fs-2xs)] font-normal text-[color:var(--con-faint)]");
  });

  it("the type carries what the route already sends", () => {
    const source = read("app/console/watchlist/quote-stamp.tsx");
    for (const field of ["fetchedAt?: string;", "delayedFallback?: boolean;", 'priceDelayLabel?: "15-min delayed";']) {
      expect(source, field).toContain(field);
    }
  });
});

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");
