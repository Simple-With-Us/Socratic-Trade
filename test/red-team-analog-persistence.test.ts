/**
 * ST-4692 final pass, F6 (wave3-09 handoff 1): the analog block persisted for a later Red review
 * (approval-time final size, manual retry) survives whole now that its header states the sign
 * convention and what is not graded (about 640 characters, was about 410).
 *
 * The block itself is capped at ANALOG_BLOCK_MAX_CHARS (9,600) INCLUDING the header, by
 * packAnalogsBlock in experience-memory.ts.  The persisted cap (PERSISTED_ANALOG_BLOCK_MAX_CHARS)
 * is that plus 600 for the prompt-containment markers that can replace a quarantined span, so a
 * full block with today's header is kept byte for byte, and a longer one is cut only between cards.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-analog-persistence-${randomUUID()}.db`)}`;
});

/** Today's header, as experience-memory.ts analogsBlockHeader writes it with a similarity figure. */
const HEADER =
  "CLOSEST HISTORICAL ANALOGS (episodic memory, advisory; as of 2026-11-30T15:00:00.000Z; top-analog similarity 0.81). Each card says what happened to the idea (action) and how it turned out (outcome); a counterfactual outcome is what an idea that was NOT traded would have returned. Returns are side-adjusted: positive means the decided direction worked (for a sell or a short, the price fell). Filled exits, and ideas that expired, were withdrawn or were never placed, are not graded. Entries labeled COUNTEREXAMPLE had the OPPOSITE outcome sign from most analogs shown (on an even split, the ones that lost) — weigh them as dissent, not noise.";

function card(index: number, rationaleChars: number): string {
  return [
    `ANALOG AAPL buy | thesis Breakout | return_pct ${index}.5 | holding_days 3 | risk_exit no | regime Neutral`,
    "action: traded at full size",
    `outcome: realized ${index}.5% over 3 days`,
    "critic: approve — momentum confirmed by breadth",
    "models: GPT Luna proposed; Gemini Hydrogen reviewed",
    `situation: ${"Technology; momentum 0.8; curve flat; ".repeat(5)}`,
    `rationale: card-${index} ${"x".repeat(rationaleChars)}`
  ].join("\n");
}

/** Eight cards, the last one labelled COUNTEREXAMPLE, padded so the block is exactly `total` long. */
async function fullBlock(total: number): Promise<{ block: string; cards: string[] }> {
  const { COUNTEREXAMPLE_LABEL } = await import("../src/lib/experience-memory");
  const cards = Array.from({ length: 8 }, (_, i) => card(i, 600));
  cards[7] = `${COUNTEREXAMPLE_LABEL}\n${cards[7]}`;
  const short = total - [HEADER, ...cards].join("\n\n").length;
  expect(short).toBeGreaterThanOrEqual(0);
  cards[6] = `${cards[6]}${"y".repeat(short)}`;
  const block = [HEADER, ...cards].join("\n\n");
  expect(block.length).toBe(total);
  return { block, cards };
}

describe("F6: the persisted analog block survives whole with today's header", () => {
  it("today's header is about 640 characters", () => {
    expect(HEADER.length).toBeGreaterThanOrEqual(640);
  });

  it("a full block at the 9,600 cap, header included, is persisted byte for byte and read back whole", async () => {
    const { ANALOG_BLOCK_MAX_CHARS } = await import("../src/lib/experience-memory");
    const { compactAdversaryContextForPersistence, parsePersistedAdversaryContext } = await import("../src/lib/red-team");
    const { block } = await fullBlock(ANALOG_BLOCK_MAX_CHARS);

    const persisted = compactAdversaryContextForPersistence({ closestHistoricalAnalogs: block });

    expect(persisted?.closestHistoricalAnalogs).toBe(block);
    expect(parsePersistedAdversaryContext(JSON.parse(JSON.stringify(persisted)))?.closestHistoricalAnalogs).toBe(block);
  });

  it("the same block with up to 600 characters of containment markers is still kept byte for byte", async () => {
    const { ANALOG_BLOCK_MAX_CHARS } = await import("../src/lib/experience-memory");
    const { compactAdversaryContextForPersistence, PERSISTED_ANALOG_BLOCK_MAX_CHARS } = await import("../src/lib/red-team");
    expect(PERSISTED_ANALOG_BLOCK_MAX_CHARS).toBe(ANALOG_BLOCK_MAX_CHARS + 600);
    const { block } = await fullBlock(PERSISTED_ANALOG_BLOCK_MAX_CHARS);

    expect(compactAdversaryContextForPersistence({ closestHistoricalAnalogs: block })?.closestHistoricalAnalogs).toBe(block);
  });

  it("a longer block is cut only between cards, keeps its COUNTEREXAMPLE card, and says how many were left out", async () => {
    const { COUNTEREXAMPLE_LABEL } = await import("../src/lib/experience-memory");
    const { compactAdversaryContextForPersistence, PERSISTED_ANALOG_BLOCK_MAX_CHARS } = await import("../src/lib/red-team");
    const cards = Array.from({ length: 11 }, (_, i) => card(i, 600));
    cards.push(`${COUNTEREXAMPLE_LABEL}\n${card(11, 600)}`);
    const block = [HEADER, ...cards].join("\n\n");
    expect(block.length).toBeGreaterThan(PERSISTED_ANALOG_BLOCK_MAX_CHARS);

    const persisted = compactAdversaryContextForPersistence({ closestHistoricalAnalogs: block })?.closestHistoricalAnalogs ?? "";

    expect(persisted.length).toBeLessThanOrEqual(PERSISTED_ANALOG_BLOCK_MAX_CHARS);
    const segments = persisted.split("\n\n");
    expect(segments[0]).toBe(HEADER);
    const kept = segments.slice(1, -1);
    for (const segment of kept) expect(cards).toContain(segment);
    expect(kept[kept.length - 1]).toBe(cards[11]);
    expect(segments[segments.length - 1]).toBe(`(${cards.length - kept.length} more analogs not kept for re-review)`);
    expect(kept.length).toBeGreaterThanOrEqual(8);
  });
});
