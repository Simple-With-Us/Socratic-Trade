/**
 * Hard prompt-budget caps in compactCandidateForPrompt (improvement report item 12, Dec 2026
 * cascade pass): smart-money bulletins are backend strings with no length contract and headlines
 * are provider text — the count caps alone let a pathological item dominate the candidate's LLM
 * evidence window. Bulletins get a per-entry character cap (the one sanctioned mid-item cut);
 * headlines get a total-character budget that drops WHOLE items (their never-truncate-mid-claim
 * invariant is pinned by test/strategy-headlines-prompt.test.ts and must not regress).
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compactHeadlinesForPrompt, HEADLINES_MAX_TOTAL_CHARS, HEADLINES_PER_CANDIDATE } from "../src/lib/prompt-headlines";
import type { MarketScan } from "../src/lib/types";

const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;

afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-prompt-caps-${randomUUID()}.db`)}`;
});

type Candidate = MarketScan["topCandidates"][number];

function candidate(overrides: Partial<Candidate>): Candidate {
  return {
    symbol: "TEST",
    price: 100,
    asOf: "2026-12-16T14:30:00.000Z",
    ...overrides
  } as Candidate;
}

describe("compactHeadlinesForPrompt total-character budget (HEADLINES_MAX_TOTAL_CHARS)", () => {
  it("is enabled by compactCandidateForPrompt via a 600-char default budget constant", () => {
    expect(HEADLINES_MAX_TOTAL_CHARS).toBe(600);
  });

  it("drops whole later headlines once the budget is exceeded — never truncating mid-claim", () => {
    const headlines = [
      "Short headline one",
      "Short headline two",
      // Each ~300 chars: two fit under 600, the third would exceed it and is dropped WHOLE.
      "A".repeat(300),
      "B".repeat(300),
      "C".repeat(300)
    ];
    const out = compactHeadlinesForPrompt(headlines, HEADLINES_PER_CANDIDATE, HEADLINES_MAX_TOTAL_CHARS);
    expect(out).toEqual(["Short headline one", "Short headline two", "A".repeat(300)]);
    for (const kept of out) {
      expect(headlines).toContain(kept); // every kept headline is an UNMODIFIED original
    }
  });

  it("always keeps at least one headline, even when the first alone exceeds the budget", () => {
    const oversized = "X".repeat(2000);
    const out = compactHeadlinesForPrompt([oversized, "Second headline that fits fine"], HEADLINES_PER_CANDIDATE, HEADLINES_MAX_TOTAL_CHARS);
    expect(out).toEqual([oversized]); // kept whole; the rest cannot fit
  });

  it("keeps everything when the sample already fits the budget (short samples unaffected)", () => {
    const headlines = ["Real headline one about earnings", "Real headline two about guidance"];
    const out = compactHeadlinesForPrompt(headlines, HEADLINES_PER_CANDIDATE, HEADLINES_MAX_TOTAL_CHARS);
    expect(out).toEqual(headlines);
  });
});

describe("compactCandidateForPrompt smartMoney caps (report item 12)", () => {
  it("caps the bulletin sample at the first 3 entries", async () => {
    const { compactCandidateForPrompt } = await import("../src/lib/strategy");
    const bulletins = ["Bulletin one", "Bulletin two", "Bulletin three", "Bulletin four (over the cap)"];
    const compact = compactCandidateForPrompt(candidate({ evidenceBulletins: bulletins }), 0);
    const smartMoney = compact.smartMoney as string[];
    expect(smartMoney).toEqual(["Bulletin one", "Bulletin two", "Bulletin three"]);
  });

  it("truncates a pathological bulletin at the per-entry cap with an ellipsis marker (the one sanctioned mid-item cut)", async () => {
    const { compactCandidateForPrompt } = await import("../src/lib/strategy");
    const long = "Insider sell bulletin with an unusually verbose trailing narrative ".padEnd(2000, "x");
    const compact = compactCandidateForPrompt(candidate({ evidenceBulletins: [long, "Short bulletin"] }), 0);
    const smartMoney = compact.smartMoney as string[];
    expect(smartMoney[0]).toHaveLength(240);
    expect(smartMoney[0].endsWith("…")).toBe(true);
    expect(smartMoney[0].startsWith("Insider sell bulletin")).toBe(true);
    expect(smartMoney[1]).toBe("Short bulletin"); // other entries untouched
  });

  it("leaves ordinary short bulletins byte-identical", async () => {
    const { compactCandidateForPrompt } = await import("../src/lib/strategy");
    const bulletins = ["Congress: net buying $25k in last 30d", "Insider: CFO sale filed 12/01"];
    const compact = compactCandidateForPrompt(candidate({ evidenceBulletins: bulletins }), 0);
    expect(compact.smartMoney).toEqual(bulletins);
  });

  it("omits `smartMoney` entirely when nothing usable survives — never an empty scaffold", async () => {
    const { compactCandidateForPrompt } = await import("../src/lib/strategy");
    expect("smartMoney" in compactCandidateForPrompt(candidate({}), 0)).toBe(false);
    expect("smartMoney" in compactCandidateForPrompt(candidate({ evidenceBulletins: [] }), 0)).toBe(false);
    expect("smartMoney" in compactCandidateForPrompt(candidate({ evidenceBulletins: ["", "   "] }), 0)).toBe(false);
  });
});

describe("compactCandidateForPrompt headlines budget wiring (report item 12)", () => {
  it("applies the total-character budget at the compactor seam (clone == injection)", async () => {
    const { compactCandidateForPrompt } = await import("../src/lib/strategy");
    const headlines = [
      "Short headline one",
      "Short headline two",
      "A".repeat(300),
      "B".repeat(300),
      "C".repeat(300)
    ];
    const compact = compactCandidateForPrompt(candidate({ headlines }), 0);
    const news = compact.news as string[];
    expect(news).toEqual(["Short headline one", "Short headline two", "A".repeat(300)]);
    const total = news.reduce((sum, h) => sum + h.length, 0);
    expect(total).toBeLessThanOrEqual(HEADLINES_MAX_TOTAL_CHARS);
  });
});
