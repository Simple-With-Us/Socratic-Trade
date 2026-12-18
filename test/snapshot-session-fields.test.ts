/**
 * Session/trade-date labeling on snapshot rows (improvement report 2026-12-16, sections 4+5:
 * "Both missing (shared gap): session/trade-date labeling on orders and fills").
 *
 * Pins three pure seams the display surfaces read:
 *   1. mapAlpacaOrder — Alpaca's broker-reported `extended_hours` flag → EquityOrder.marketHours;
 *   2. mapTradierOrder — Tradier's `pre`/`post` duration → EquityOrder.marketHours;
 *   3. overnightFillTradeDateEt / enrichSnapshotFillRow — the broker TRADE DATE for fills
 *      inside the overnight session (23/5 rollover: the 21:00–24:00 ET evening leg keys to the
 *      NEXT ET calendar day, the 00:00–04:00 leg to the same day), plus the linked proposal's
 *      placement-time session.
 *
 * The last block is the SERVER half of the iOS contract pin (test/policy-ios-contract-fixture.test.ts
 * pattern): the fixture rows are built by the REAL mappers/enricher and compared against the
 * checked-in ios/SocraticTradeTests/Fixtures/order-fill-session-contract.json that
 * ios/SocraticTradeTests/SessionTradeDateContractTests.swift decodes with the REAL
 * EquityOrder/FillEvent types.  Regenerate deliberately with
 * UPDATE_SESSION_CONTRACT_FIXTURE=1 npx vitest run snapshot-session-fields.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mapAlpacaOrder } from "../src/lib/alpaca";
import { mapTradierOrder } from "../src/lib/tradier";
import { enrichSnapshotFillRow } from "../src/lib/fill-session-fields";
import { overnightFillTradeDateEt } from "../src/lib/market-hours";
import type { FillEvent, TradeProposal } from "../src/lib/types";

const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterEach(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeEach(() => {
  // tradier.ts imports the db barrel at module load; tests get a throwaway file per run
  // (repo convention — never point tests at a dev data/app.db).
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-session-fields-${randomUUID()}.db`)}`;
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = resolve(__dirname, "../ios/SocraticTradeTests/Fixtures/order-fill-session-contract.json");

// All instants below are January 2026 — solidly inside EST (UTC-5), so ET wall-clock times
// are constructed without DST ambiguity.
describe("overnightFillTradeDateEt (23/5 trade-date rollover)", () => {
  it("keys the 21:00–24:00 ET evening leg to the NEXT ET calendar day", () => {
    // Thu 2026-01-15 21:30 ET
    expect(overnightFillTradeDateEt(new Date("2026-01-16T02:30:00Z"))).toBe("2026-01-16");
    // 21:00 exactly is the SIP rollover — already next day's trade date
    expect(overnightFillTradeDateEt(new Date("2026-01-16T02:00:00Z"))).toBe("2026-01-16");
    // 23:59 ET still tonight's session, still tomorrow's trade date
    expect(overnightFillTradeDateEt(new Date("2026-01-16T04:59:59Z"))).toBe("2026-01-16");
    // Sunday evening 2026-01-18 21:30 ET opens Monday's trade date
    expect(overnightFillTradeDateEt(new Date("2026-01-19T02:30:00Z"))).toBe("2026-01-19");
  });

  it("keys the 00:00–04:00 ET after-midnight leg to the SAME ET calendar day", () => {
    // Fri 2026-01-16 00:30 ET — Thursday's session printing after midnight
    expect(overnightFillTradeDateEt(new Date("2026-01-16T05:30:00Z"))).toBe("2026-01-16");
    // 03:59 ET — last minute of the overnight window
    expect(overnightFillTradeDateEt(new Date("2026-01-15T08:59:00Z"))).toBe("2026-01-15");
  });

  it("returns undefined outside the overnight window — no invented trade date", () => {
    // 20:59 ET Thursday: post-market has ended, the overnight session has not begun
    expect(overnightFillTradeDateEt(new Date("2026-01-16T01:59:00Z"))).toBeUndefined();
    // 04:00 ET exactly: the overnight window has ended
    expect(overnightFillTradeDateEt(new Date("2026-01-15T09:00:00Z"))).toBeUndefined();
    // Regular session
    expect(overnightFillTradeDateEt(new Date("2026-01-15T15:00:00Z"))).toBeUndefined();
    // Pre-market
    expect(overnightFillTradeDateEt(new Date("2026-01-15T12:00:00Z"))).toBeUndefined();
    // Post-market
    expect(overnightFillTradeDateEt(new Date("2026-01-15T23:00:00Z"))).toBeUndefined();
  });
});

describe("broker order rows carry the placement session", () => {
  it("mapAlpacaOrder maps the broker extended_hours flag to marketHours", () => {
    const base = {
      id: "o1",
      symbol: "aapl",
      side: "buy",
      type: "limit",
      status: "open",
      qty: "10",
      created_at: "2026-01-16T02:30:00Z"
    };
    expect(mapAlpacaOrder({ ...base, extended_hours: true }).marketHours).toBe("extended_hours");
    expect(mapAlpacaOrder({ ...base, extended_hours: false }).marketHours).toBe("regular_hours");
    // Unknown stays absent — never invented (MCP passthrough gaps, null fields).
    expect(mapAlpacaOrder(base).marketHours).toBeUndefined();
    expect(mapAlpacaOrder({ ...base, extended_hours: null }).marketHours).toBeUndefined();
  });

  it("mapTradierOrder maps the pre/post duration to marketHours, day/gtc to regular", () => {
    const base = {
      id: "t1",
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      status: "open",
      quantity: "10",
      create_date: "2026-01-15T15:00:00Z"
    };
    expect(mapTradierOrder({ ...base, duration: "pre" }).marketHours).toBe("extended_hours");
    expect(mapTradierOrder({ ...base, duration: "post" }).marketHours).toBe("extended_hours");
    // Tradier fills extended-session orders ONLY with a pre/post duration, so day/gtc is a
    // regular-session-only order by the broker's own contract (tradier.ts durationFor docs).
    expect(mapTradierOrder({ ...base, duration: "day" }).marketHours).toBe("regular_hours");
    expect(mapTradierOrder({ ...base, duration: "gtc" }).marketHours).toBe("regular_hours");
    expect(mapTradierOrder(base).marketHours).toBeUndefined();
  });
});

describe("enrichSnapshotFillRow", () => {
  const baseFill: FillEvent = {
    id: "fill-1",
    proposalId: "prop-1",
    accountNumber: "acct-1",
    source: "live",
    symbol: "AAPL",
    side: "buy",
    quantity: 10,
    price: 181.02,
    notional: 1810.2,
    status: "filled",
    filledAt: "2026-01-16T02:31:00Z" // Thu 21:31 ET — inside the overnight evening leg
  };

  it("attaches the linked proposal's placement session and the overnight trade date", () => {
    const enriched = enrichSnapshotFillRow(baseFill, { marketHours: "extended_hours" });
    expect(enriched.marketHours).toBe("extended_hours");
    expect(enriched.tradeDateEt).toBe("2026-01-16"); // next ET calendar day after Thu 21:31
    // The original row is not mutated.
    expect(baseFill.marketHours).toBeUndefined();
    expect(baseFill.tradeDateEt).toBeUndefined();
  });

  it("omits the trade date for regular-hours fills but keeps the session", () => {
    const enriched = enrichSnapshotFillRow(
      { ...baseFill, filledAt: "2026-01-15T15:30:00Z" }, // 10:30 ET regular session
      { marketHours: "regular_hours" }
    );
    expect(enriched.marketHours).toBe("regular_hours");
    expect(enriched.tradeDateEt).toBeUndefined();
  });

  it("attaches the trade date alone when no proposal is linked", () => {
    const enriched = enrichSnapshotFillRow({ ...baseFill, proposalId: undefined }, undefined);
    expect(enriched.marketHours).toBeUndefined();
    expect(enriched.tradeDateEt).toBe("2026-01-16");
  });

  it("returns the original row untouched when nothing is derivable", () => {
    const row: FillEvent = { ...baseFill, proposalId: undefined, filledAt: "2026-01-15T15:30:00Z" };
    expect(enrichSnapshotFillRow(row, undefined)).toBe(row);
  });

  it("ignores an unparseable filledAt and an out-of-union marketHours", () => {
    const enriched = enrichSnapshotFillRow(
      { ...baseFill, filledAt: "not-a-timestamp" },
      { marketHours: "someday_soon" as unknown as TradeProposal["marketHours"] }
    );
    expect(enriched.marketHours).toBeUndefined();
    expect(enriched.tradeDateEt).toBeUndefined();
  });
});

// ── iOS contract fixture (server half) ──────────────────────────────────────

describe("order/fill session contract fixture <-> ios EquityOrder/FillEvent", () => {
  it("pins the wire shape the Swift decoders must match", () => {
    // Built by the REAL mapper + enricher — not a hand-typed literal — so a mapping change
    // that moves the wire shape fails HERE before it ever reaches Xcode.
    const order = mapAlpacaOrder({
      id: "order-ovn-1",
      symbol: "aapl",
      side: "buy",
      type: "limit",
      status: "open",
      qty: "10",
      filled_qty: "0",
      limit_price: "181.25",
      time_in_force: "gtc",
      extended_hours: true,
      created_at: "2026-01-16T02:30:00Z",
      updated_at: "2026-01-16T02:30:00Z",
      client_order_id: "app-ovn-1",
      order_class: "simple"
    });
    const fill = enrichSnapshotFillRow(
      {
        id: "fill-ovn-1",
        proposalId: "prop-ovn-1",
        accountNumber: "acct-1",
        source: "live",
        symbol: "AAPL",
        side: "buy",
        quantity: 10,
        price: 181.02,
        notional: 1810.2,
        status: "filled",
        brokerOrderId: "order-ovn-1",
        filledAt: "2026-01-16T02:31:00Z"
      },
      { marketHours: "extended_hours" }
    );

    // The contract itself: what SessionTradeDateContractTests.swift asserts.
    expect(order.marketHours).toBe("extended_hours");
    expect(order.timeInForce).toBe("gtc");
    expect(fill.marketHours).toBe("extended_hours");
    expect(fill.tradeDateEt).toBe("2026-01-16");

    const serialized = `${JSON.stringify({ order, fill }, null, 2)}\n`;
    if (process.env.UPDATE_SESSION_CONTRACT_FIXTURE === "1") {
      mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
      writeFileSync(FIXTURE_PATH, serialized, "utf8");
    } else {
      expect(
        readFileSync(FIXTURE_PATH, "utf8"),
        "checked-in iOS session-contract fixture is stale: regenerate it with UPDATE_SESSION_CONTRACT_FIXTURE=1 npx vitest run snapshot-session-fields and commit the result with your change"
      ).toBe(serialized);
    }
  });
});
