/** ST-4725 WC-10 — a Smart Money row keeps its size facts on a phone.
 *
 *  The bug: four facts — the Congress amount band, the insider "3B / 2S" counts, the 13F
 *  share count and the ARK weight — carried `hidden … sm:inline`, so below 640px the row
 *  reduced to who moved and which way: on the screen about how much stock moved, the "how
 *  much" was invisible.  The 13F and ARK rows also printed their dates as raw ISO strings
 *  while `fmtDiscDate` sat in the same file for the congress and insider rows.
 *
 *  The contract now: every row wraps and shows its size fact on any width, and both dates
 *  go through the same formatter as the rest of the card. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");
const source = () => read("app/console/scan/smart-money.tsx");

describe("smart money rows keep their size facts below sm", () => {
  it("shows the congress band, the insider counts, the 13F shares and the ARK weight at every width", () => {
    const s = source();
    expect(s.match(/con-num hidden whitespace-nowrap/g)?.length ?? 0).toBe(0);
    for (const fact of ["{band}", "{f.buyTx}B / {f.sellTx}S", "{r.shares.toLocaleString()} sh", "{r.weightPct.toFixed(2)}%"]) {
      expect(s, fact).toContain(fact);
    }
  });

  it("lets each row wrap to carry the second line", () => {
    const s = source();
    expect(s.match(/con-row flex flex-wrap items-center gap-x-2 gap-y-0\.5 rounded-control/g)?.length).toBe(4);
  });

  it("formats the 13F and ARK dates like the congress and insider dates", () => {
    const s = source();
    expect(s).not.toMatch(/<span className="ml-auto whitespace-nowrap[^"]*">\{r\.periodEnd\}/);
    expect(s).not.toMatch(/<span className="ml-auto whitespace-nowrap[^"]*">\{r\.asOf\}/);
    expect(s).toMatch(/title=\{`Holdings as of \$\{fmtDiscDate\(r\.periodEnd\)\}`\}>\s*\{fmtDiscDate\(r\.periodEnd\)\}/);
    expect(s).toMatch(/title=\{`Holding as of \$\{fmtDiscDate\(r\.asOf\)\}`\}>\s*\{fmtDiscDate\(r\.asOf\)\}/);
  });
});
