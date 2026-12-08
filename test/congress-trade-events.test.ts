import { randomUUID, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyCongressEvent,
  applyCongressEvents,
  resetCongressEventDedupe,
  type TradeRetractEvent
} from "../src/lib/congress-trade-events";
import { getServiceHealthSummaries } from "../src/lib/db-health";
import { coerceCongressTrade, CONGRESS_CURSOR_SETTING_KEY, CONGRESS_RETRACT_CURSOR_SETTING_KEY, fetchAppACongressTrades, getCongressSignals, refreshCongress, upsertCongressTrades } from "../src/lib/web-sources/congress";
import { applySseMessage } from "../src/lib/congress-stream";
import { deleteInternalSetting, getDb, getInternalSetting, setInternalSetting } from "../src/lib/db";
import { getCongressDataset, getInsiderSignals, getSymbolWebSignals } from "../src/lib/web-sources";
import { POST as postCongressWebhook } from "../app/api/webhooks/congress/route";
import { RATE_LIMITS, resetRateLimiter } from "../src/lib/rate-limit";

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-congress-events-${randomUUID()}.db`)}`;
});

beforeEach(() => {
  resetRateLimiter();
  resetCongressEventDedupe();
  delete process.env.CONGRESS_WEBHOOK_SECRET;
});

function congressWebhookTestSecret(): string {
  const secret = process.env.CONGRESS_WEBHOOK_TEST_SECRET;
  if (!secret) {
    throw new Error("CONGRESS_WEBHOOK_TEST_SECRET is required");
  }
  return secret;
}

function useCongressWebhookSecret(): string {
  const secret = congressWebhookTestSecret();
  process.env.CONGRESS_WEBHOOK_SECRET = secret;
  return secret;
}

const recent = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

describe("applyCongressEvent — congress.trade", () => {
  it("upserts trades into the dataset and surfaces a per-symbol congress signal", () => {
    const res = applyCongressEvent({
      type: "congress.trade",
      id: `evt-${randomUUID()}`,
      data: {
        trades: [
          { symbol: "aapl", member: "Jane Doe", chamber: "house", side: "buy", tradedAt: recent(5), disclosedAt: recent(2) },
          { symbol: "AAPL", member: "John Roe", chamber: "senate", side: "buy", tradedAt: recent(6), disclosedAt: recent(3) }
        ]
      }
    });
    expect(res.ok).toBe(true);
    expect(res.applied).toBeGreaterThanOrEqual(2);
    expect((getCongressDataset()?.trades ?? []).some((t) => t.symbol === "AAPL")).toBe(true);
    const sig = getSymbolWebSignals(["AAPL"]).AAPL?.congress;
    expect(sig).toBeDefined();
    expect(sig!.netSignal).toBeGreaterThanOrEqual(2); // two distinct members bought
  });

  it("coerces tolerant field aliases (ticker/txDate/type)", () => {
    const res = applyCongressEvent({
      type: "congress.trade",
      id: `evt-${randomUUID()}`,
      data: { trades: [{ ticker: "MSFT", name: "Sam Poe", type: "purchase", txDate: recent(4) }] }
    });
    expect(res.ok).toBe(true);
    expect((getCongressDataset()?.trades ?? []).some((t) => t.symbol === "MSFT")).toBe(true);
  });

  it("ignores rows with no usable ticker/side/date", () => {
    const res = applyCongressEvent({
      type: "congress.trade",
      id: `evt-${randomUUID()}`,
      data: { trades: [{ member: "Nobody" }, { symbol: "GOOG", side: "hold", tradedAt: recent(1) }] }
    });
    expect(res).toMatchObject({ ok: true, applied: 0, reason: "no-trades" });
  });

  it("counts net-new trades and is idempotent on re-send (different event id, same trade)", () => {
    const trade = { symbol: "RBLX", member: "AA", side: "buy", tradedAt: recent(3), disclosedAt: recent(1) };
    expect(applyCongressEvent({ type: "congress.trade", id: `evt-${randomUUID()}`, data: { trades: [trade] } }).applied).toBe(1);
    expect(applyCongressEvent({ type: "congress.trade", id: `evt-${randomUUID()}`, data: { trades: [trade] } }).applied).toBe(0);
  });
});

describe("coerceCongressTrade — App A /api/transactions confirmed shape", () => {
  it("maps the confirmed App A object fields", () => {
    expect(
      coerceCongressTrade({
        ticker: "aapl", memberName: "Jane Doe", chamber: "house", txType: "P",
        amountMin: 15000, amountMax: 50000, owner: "Self", txDate: "2026-06-10", filedDate: "2026-06-15", source: "primary"
      })
    ).toMatchObject({
      symbol: "AAPL", member: "Jane Doe", chamber: "house", side: "buy",
      amountLow: 15000, amountHigh: 50000, owner: "Self", tradedAt: "2026-06-10", disclosedAt: "2026-06-15"
    });
  });

  it("maps SEC codes P→buy and S / S_partial→sell, and 'senate'→senate", () => {
    expect(coerceCongressTrade({ ticker: "MSFT", txType: "S", txDate: "2026-06-01", chamber: "senate" })).toMatchObject({ side: "sell", chamber: "senate" });
    expect(coerceCongressTrade({ ticker: "MSFT", txType: "S_partial", txDate: "2026-06-01" })?.side).toBe("sell");
  });

  it("does NOT misclassify 'representative' as senate", () => {
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "2026-06-01", chamber: "representative" })?.chamber).toBe("house");
  });

  it("rejects gifts and unparseable dates at ingestion", () => {
    expect(coerceCongressTrade({ ticker: "T", txType: "G", txDate: "2026-06-01" })).toBeNull();
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "not-a-date" })).toBeNull();
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "2026-13-45" })).toBeNull();
  });

  it("keeps exchange and executive, and does not copy tradedAt into disclosedAt", () => {
    const exchange = coerceCongressTrade({ ticker: "T", txType: "E", txDate: "2026-06-01" });
    expect(exchange).toMatchObject({ side: "exchange", tradedAt: "2026-06-01" });
    expect(exchange?.disclosedAt).toBeUndefined();
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "2026-06-01", chamber: "executive" })?.chamber).toBe("executive");
    expect(coerceCongressTrade({ ticker: "T", txType: "exchange", txDate: "2026-06-01" })?.side).toBe("exchange");
  });

  it("keeps identity, prices, and latency from the feed payload", () => {
    expect(coerceCongressTrade({
      id: "tx-9",
      docId: "doc-9",
      rowKey: "row-9",
      ticker: "T",
      txType: "P",
      txDate: "2026-06-01",
      filedDate: "2026-06-03",
      party: "Democratic",
      bioguideId: "P000197",
      pdfUrl: "/api/documents/doc-9/pdf",
      disclosureLagDays: 3,
      stockActStatus: "on_time",
      priceAtTrade: 10,
      spxAtTrade: 5000,
      priceAtFiling: 11,
      spxAtFiling: 5010,
      latency: {
        provider: "fmp",
        providerDeltaSec: 12,
        status: "matched",
        providerPublishedAt: "2026-06-02T00:00:00.000Z"
      }
    })).toMatchObject({
      id: "tx-9",
      docId: "doc-9",
      rowKey: "row-9",
      party: "Democratic",
      bioguideId: "P000197",
      pdfUrl: "/api/documents/doc-9/pdf",
      disclosureLagDays: 3,
      stockActStatus: "on_time",
      priceAtTrade: 10,
      spxAtTrade: 5000,
      priceAtFiling: 11,
      spxAtFiling: 5010,
      disclosedAt: "2026-06-03",
      latencyProbeDelayMs: 12000,
      latencyProbeHealth: "matched",
      providerPublishedAt: "2026-06-02T00:00:00.000Z"
    });
  });

  it("dedupes on id, otherwise docId+rowKey, and still collapses rows with neither", () => {
    const day = recent(2);
    const self = coerceCongressTrade({ id: "zzz-self", ticker: "ZZZ", memberName: "Jane Doe", txType: "P", txDate: day, amountMin: 1000, owner: "self" });
    const spouse = coerceCongressTrade({ id: "zzz-spouse", ticker: "ZZZ", memberName: "Jane Doe", txType: "P", txDate: day, amountMin: 1000, owner: "spouse" });
    expect(self && spouse).toBeTruthy();
    expect(upsertCongressTrades([self!, spouse!]).added).toBe(2);
    expect((getCongressDataset()?.trades ?? []).filter((t) => t.symbol === "ZZZ")).toHaveLength(2);

    const rowA = coerceCongressTrade({ docId: "doc-q", rowKey: "1", ticker: "QQQ", memberName: "Jane Doe", txType: "P", txDate: day, amountMin: 1000, owner: "self" });
    const rowB = coerceCongressTrade({ docId: "doc-q", rowKey: "2", ticker: "QQQ", memberName: "Jane Doe", txType: "P", txDate: day, amountMin: 1000, owner: "spouse" });
    expect(upsertCongressTrades([rowA!, rowB!]).added).toBe(2);
    expect((getCongressDataset()?.trades ?? []).filter((t) => t.symbol === "QQQ")).toHaveLength(2);

    const first = coerceCongressTrade({ ticker: "YYY", memberName: "Same Person", txType: "P", txDate: day, amountMin: 5, owner: "self" });
    const second = coerceCongressTrade({ ticker: "YYY", memberName: "Same Person", txType: "P", txDate: day, amountMin: 5, owner: "spouse" });
    expect(upsertCongressTrades([first!, second!]).added).toBe(1);
    expect((getCongressDataset()?.trades ?? []).filter((t) => t.symbol === "YYY")).toHaveLength(1);
  });

  it("mentions exchanges in the bulletin without counting them as buys or sells", () => {
    const exchange = coerceCongressTrade({ id: "ex-1", ticker: "EXCH", memberName: "Jane Doe", txType: "E", txDate: recent(1) });
    expect(exchange?.side).toBe("exchange");
    upsertCongressTrades([exchange!]);
    const sig = getCongressSignals(["EXCH"]).EXCH;
    expect(sig?.buyCount).toBe(0);
    expect(sig?.sellCount).toBe(0);
    expect(sig?.netSignal).toBe(0);
    expect(sig?.bulletin).toContain("1 exchange disclosure");
  });

  it("does not call an exchange-only window 'mixed activity' or emit dangling 'by '", () => {
    // Regression: buyCount===0 && sellCount===0 used to fall through to the mixed-activity
    // branch, which rendered `0 buy(s) by  vs 0 sell(s) by .` because names([]) is the empty
    // string. The existing test above only pinned the trailing exchange clause, so it passed
    // while the leading sentence stayed misleading.
    const exchange = coerceCongressTrade({ id: "ex-only-1", ticker: "EXONLY", memberName: "Jane Doe", txType: "E", txDate: recent(1) });
    upsertCongressTrades([exchange!]);
    const bulletin = getCongressSignals(["EXONLY"]).EXONLY?.bulletin ?? "";

    // Honest leading sentence, and no invented buy/sell direction.
    expect(bulletin).toContain("no member buy or sell disclosures for EXONLY");
    expect(bulletin).not.toContain("mixed activity");
    expect(bulletin).not.toMatch(/0 buy\(s\)/);
    expect(bulletin).not.toMatch(/0 sell\(s\)/);
    // The malformed "by  vs" / trailing "by ." shape must not come back.
    expect(bulletin).not.toMatch(/by\s+vs/);
    expect(bulletin).not.toMatch(/by\s*\./);
    // The real signal after the leading sentence must survive the fix.
    expect(bulletin).toContain("1 exchange disclosure");
  });

  it("rejects future-dated and impossible (rolled-over) trade dates", () => {
    // A future trade date is a data error even when a valid disclosure date is present — the row must
    // NOT slip in under the disclosure date.
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "2030-01-01" })).toBeNull();
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "2030-01-01", disclosedAt: "2026-06-01" })).toBeNull();
    // Even a NEAR-future date (within saneIsoDate's ±3-day timestamp skew) is impossible for a
    // timezone-less trade date, so it's rejected too.
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: tomorrow })).toBeNull();
    // Impossible calendar dates that Date.parse would roll over (Feb 30 -> Mar 2) are rejected.
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "2026-02-30" })).toBeNull();
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "2026-04-31" })).toBeNull();
    // A real past date still passes through unchanged.
    expect(coerceCongressTrade({ ticker: "T", txType: "P", txDate: "2026-06-01" })?.tradedAt).toBe("2026-06-01");
  });

  it("skips option trades and very-low-confidence rows (App B is equity-only)", () => {
    expect(coerceCongressTrade({ ticker: "AAPL", txType: "P", txDate: "2026-06-01", isOption: true })).toBeNull();
    expect(coerceCongressTrade({ ticker: "AAPL", txType: "P", txDate: "2026-06-01", confidence: 0.1 })).toBeNull();
    expect(coerceCongressTrade({ ticker: "AAPL", txType: "P", txDate: "2026-06-01", confidence: 0.9 })?.symbol).toBe("AAPL");
  });
});

describe("applyCongressEvent — insider.update", () => {
  it("accepts a precomputed insiderSentiment scalar", () => {
    const res = applyCongressEvent({
      type: "insider.update",
      id: `evt-${randomUUID()}`,
      data: { ticker: "NVDA", insiderSentiment: 80, asOf: recent(1) }
    });
    expect(res.ok).toBe(true);
    expect(res.applied).toBe(1);
    const sig = getInsiderSignals(["NVDA"]).NVDA;
    expect(sig?.insiderSentiment).toBe(80);
  });

  it("accepts raw Form-4 filings", () => {
    const res = applyCongressEvent({
      type: "insider.update",
      id: `evt-${randomUUID()}`,
      data: {
        filings: [{ symbol: "AMD", accession: "0001-25-000001", buyTx: 3, sellTx: 1, filedAt: recent(2) }]
      }
    });
    expect(res.ok).toBe(true);
    expect(res.applied).toBe(1);
  });
});

describe("applyCongressEvent — dedupe + other types", () => {
  it("dedupes by event id (idempotent re-send)", () => {
    const id = `evt-${randomUUID()}`;
    const ev = { type: "congress.trade", id, data: { trades: [{ symbol: "TSLA", member: "X", side: "buy", tradedAt: recent(1) }] } };
    expect(applyCongressEvent(ev).duplicate).toBeFalsy();
    expect(applyCongressEvent(ev)).toMatchObject({ duplicate: true, applied: 0 });
  });

  it("does not commit dedupe id if processing fails (e.g. unknown type)", () => {
    const id = `evt-${randomUUID()}`;
    const ev = { type: "mystery", id };
    expect(applyCongressEvent(ev)).toMatchObject({ ok: false, reason: "unknown-type" });
    const validEv = { type: "congress.trade", id, data: { trades: [{ symbol: "NFLX", member: "Y", side: "buy", tradedAt: recent(1) }] } };
    const res = applyCongressEvent(validEv);
    expect(res.ok).toBe(true);
    expect(res.duplicate).toBeFalsy();
    expect(res.applied).toBe(1);
    expect(applyCongressEvent(validEv)).toMatchObject({ duplicate: true, applied: 0 });
  });

  it("acknowledges ref/price/spx events as informational no-ops", () => {
    for (const type of ["ref.upsert", "price.eod", "spx.eod"]) {
      expect(applyCongressEvent({ type, id: `evt-${randomUUID()}`, data: {} })).toMatchObject({ ok: true, applied: 0, reason: "accepted-noop" });
    }
  });

  it("rejects unknown and invalid events", () => {
    expect(applyCongressEvent({ type: "mystery", id: `evt-${randomUUID()}` })).toMatchObject({ ok: false, reason: "unknown-type" });
    expect(applyCongressEvent(null)).toMatchObject({ ok: false, reason: "invalid-event" });
  });

  it("applyCongressEvents maps a batch", () => {
    const results = applyCongressEvents([
      { type: "ref.upsert", id: `evt-${randomUUID()}`, data: {} },
      { type: "mystery", id: `evt-${randomUUID()}` }
    ]);
    expect(results).toHaveLength(2);
    expect(results[0].ok).toBe(true);
    expect(results[1].ok).toBe(false);
  });
});

describe("upsert latest-wins and trade.retract", () => {
  beforeEach(() => {
    deleteInternalSetting("webSource:congress:dataset");
  });

  it("keeps the latest copy of a re-sent id", () => {
    upsertCongressTrades([{ id: "lw-1", symbol: "AAPL", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4), amountLow: 1000 }]);
    upsertCongressTrades([{ id: "lw-1", symbol: "AAPL", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4), amountLow: 1001 }]);
    const rows = (getCongressDataset()?.trades ?? []).filter((t) => t.id === "lw-1");
    expect(rows).toHaveLength(1);
    expect(rows[0].amountLow).toBe(1001);
  });

  it("removes rows named by a trade.retract event and leaves others", () => {
    upsertCongressTrades([
      { id: "rt-1", symbol: "AAPL", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4) },
      { id: "rt-2", symbol: "MSFT", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4) },
      { id: "rt-3", symbol: "NVDA", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4) }
    ]);
    const event = {
      type: "trade.retract",
      id: `evt-${randomUUID()}`,
      data: { txId: "rt-1", docId: "d1", retractedAt: new Date().toISOString(), transaction: { id: "rt-2" } }
    } satisfies TradeRetractEvent;
    const res = applyCongressEvent(event);
    expect(res).toMatchObject({ ok: true, type: "trade.retract", applied: 2 });
    expect((getCongressDataset()?.trades ?? []).map((t) => t.id)).toEqual(["rt-3"]);
  });

  it("does not treat the event id as a transaction id", () => {
    upsertCongressTrades([{ id: "evt-same", symbol: "AAPL", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4) }]);
    const res = applyCongressEvent({ type: "trade.retract", id: "evt-same", data: {} } satisfies TradeRetractEvent);
    // No transaction id: rejected (the webhook answers 422), nothing removed.
    expect(res).toMatchObject({ ok: false, applied: 0, reason: "no-ids" });
    expect(getCongressDataset()?.trades.some((t) => t.id === "evt-same")).toBe(true);
  });

  it("accepts the legacy event-keyed webhook shape and a bare SSE retract frame", () => {
    upsertCongressTrades([
      { id: "lg-1", symbol: "AAPL", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4) },
      { id: "lg-2", symbol: "MSFT", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4) }
    ]);
    const legacy = { event: "trade.retract", id: `evt-${randomUUID()}`, transaction: { id: "lg-1" } } satisfies TradeRetractEvent;
    expect(applyCongressEvent(legacy).applied).toBe(1);
    expect(applySseMessage({ event: "trade.retract", id: `evt-${randomUUID()}`, data: JSON.stringify({ txId: "lg-2", docId: "d1", retractedAt: new Date().toISOString() }) })).toBe(true);
    expect(getCongressDataset()?.trades ?? []).toHaveLength(0);
  });
});

describe("trade.retract validation, channels and dedupe", () => {
  const row = (id: string, symbol = "AAPL") =>
    ({ id, symbol, member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4) }) as const;
  const ids = () => (getCongressDataset()?.trades ?? []).map((t) => t.id).sort();

  beforeEach(() => {
    deleteInternalSetting("webSource:congress:dataset");
  });

  it("applies Congress.Trade's webhook body (retraction wrapper)", () => {
    upsertCongressTrades([row("wh-1"), row("wh-2", "MSFT")]);
    const body = {
      type: "trade.retract",
      id: `ct-retract-${Date.now()}`,
      event: "trade.retract",
      retraction: { retractSeq: 7, txId: "wh-1", docId: "H-2026-1", retractedAt: new Date().toISOString() },
      deliveredAt: new Date().toISOString()
    } satisfies TradeRetractEvent;
    expect(applyCongressEvent(body)).toMatchObject({ ok: true, applied: 1 });
    expect(ids()).toEqual(["wh-2"]);
  });

  it("rejects a payload that fails the strict schema, touches nothing, and lets a fixed retry apply", () => {
    upsertCongressTrades([row("bad-1")]);
    const id = `evt-${randomUUID()}`;
    const raw: unknown = { type: "trade.retract", id, txId: "bad-1", surprise: true };
    expect(applyCongressEvent(raw)).toMatchObject({ ok: false, reason: "invalid-retract" });
    expect(applyCongressEvent({ type: "trade.retract", id, txId: 42 })).toMatchObject({ ok: false });
    expect(ids()).toEqual(["bad-1"]);
    // Not marked seen: the corrected retry with the same event id applies.
    expect(applyCongressEvent({ type: "trade.retract", id, txId: "bad-1" } satisfies TradeRetractEvent)).toMatchObject({ ok: true, applied: 1 });
  });

  it("SSE: a bare row whose type is a trade side, and a bare transaction wrapper, both retract", () => {
    upsertCongressTrades([row("sse-p"), row("sse-w", "MSFT")]);
    expect(applySseMessage({ event: "trade.retract", data: JSON.stringify({ id: "sse-p", type: "P", ticker: "AAPL" }) })).toBe(true);
    expect(applySseMessage({ event: "trade.retract", data: JSON.stringify({ transaction: { id: "sse-w", type: "S" } }) })).toBe(true);
    expect(ids()).toEqual([]);
  });

  it("SSE: Congress.Trade's frame dedupes with the webhook for the same retraction", () => {
    upsertCongressTrades([row("dd-1"), row("dd-2", "MSFT")]);
    const seq = 900_000 + Math.floor(Math.random() * 1000);
    expect(applySseMessage({
      event: "trade.retract",
      data: JSON.stringify({ type: "trade.retract", retractSeq: seq, txId: "dd-1", docId: "d", retractedAt: new Date().toISOString() })
    })).toBe(true);
    expect(ids()).toEqual(["dd-2"]);
    // The webhook copy of the same retraction (id ct-retract-<seq>) is a duplicate.
    upsertCongressTrades([row("dd-1")]);
    const dup = applyCongressEvent({ type: "trade.retract", id: `ct-retract-${seq}`, retraction: { txId: "dd-1", retractSeq: seq } } satisfies TradeRetractEvent);
    expect(dup).toMatchObject({ ok: true, duplicate: true });
  });

  it("SSE: a frame that fails the schema is reported dropped", () => {
    expect(applySseMessage({ event: "trade.retract", data: JSON.stringify({ type: "trade.retract", txId: "", extra: 1 }) })).toBe(false);
  });

  it("keyless rows keep the first copy (source preference); id rows keep the latest", () => {
    const keyless = { symbol: "AAPL", member: "Jane Doe", chamber: "senate", side: "buy", tradedAt: recent(4), amountLow: 1001 } as const;
    upsertCongressTrades([{ ...keyless, source: "senate-efd" }]);
    upsertCongressTrades([{ ...keyless, source: "capitol-trades" }]);
    const rows = (getCongressDataset()?.trades ?? []).filter((t) => !t.id);
    expect(rows.map((t) => t.source)).toEqual(["senate-efd"]);
  });

  it("counts a changed re-sent id as applied", () => {
    const ev = (amountLow: number) => ({
      type: "congress.trade" as const,
      id: `evt-${randomUUID()}`,
      data: { trades: [{ ...row("ap-1"), amountLow }] }
    });
    expect(applyCongressEvent(ev(1000)).applied).toBe(1);
    expect(applyCongressEvent(ev(1001)).applied).toBe(1); // replaced
    expect(applyCongressEvent(ev(1001)).applied).toBe(0); // identical: nothing written
  });
});

describe("fetchAppACongressTrades — public feed with rolling from= window", () => {
  beforeEach(() => {
    deleteInternalSetting(CONGRESS_CURSOR_SETTING_KEY);
    deleteInternalSetting("webSource:congress:lastAttempt");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE;
  });

  it("sends a from= window bound and coerces App A rows (oldest-first feed)", async () => {
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          transactions: [
            {
              id: "test-1", docId: "doc-1", filerId: "filer-1", owner: "self", assetName: "Apple", assetType: "stock", isOption: false,
              capGainsOver200: false, rawText: "AAPL", confidence: 1, source: "primary", createdAt: new Date().toISOString(),
              cursorSeq: 1,
              ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P", txDate: recent(3), amountMin: 1, amountMax: 2
            }
          ],
          count: 1,
          total: 1,
          limit: 100,
          cursor: 1
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal("fetch", fetchSpy);
    const trades = await fetchAppACongressTrades(Date.now()).catch(e => { console.error("fetchAppACongressTrades Error:", e); return []; });
    expect(trades.length).toBeGreaterThanOrEqual(1);
    expect(trades[0]).toMatchObject({ symbol: "AAPL", side: "buy", member: "Jane Doe", chamber: "house" });
    expect(String(fetchSpy.mock.calls[0][0])).toContain("from="); // rolling-window bound is sent
    expect(String(fetchSpy.mock.calls[0][0])).not.toContain("since=");
    expect(trades[0]?.id).toBe("test-1");
  });

  it("pages the first backfill with from, then from plus since", async () => {
    let calls = 0;
    const fetchSpy = vi.fn(async (_url: string) => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({
          transactions: [{ id: "p1", ticker: "AAPL", txType: "P", txDate: recent(3), memberName: "Jane", cursorSeq: 9, confidence: 1, isOption: false }],
          cursor: 9
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ transactions: [], cursor: 9 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchSpy);
    const trades = await fetchAppACongressTrades(Date.now());
    expect(trades).toHaveLength(1);
    const first = String(fetchSpy.mock.calls[0][0]);
    const second = String(fetchSpy.mock.calls[1][0]);
    expect(first).toContain("from=");
    expect(first).not.toContain("since=");
    expect(second).toContain("from=");
    expect(second).toContain("since=9");
  });

  it("uses since alone once a cursor is stored", async () => {
    setInternalSetting(CONGRESS_CURSOR_SETTING_KEY, 42);
    const fetchSpy = vi.fn(async (_url: string) => new Response(JSON.stringify({ transactions: [], cursor: 42 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const trades = await fetchAppACongressTrades(Date.now());
    expect(trades).toEqual([]);
    const url = String(fetchSpy.mock.calls[0][0]);
    expect(url).toContain("since=42");
    expect(url).not.toContain("from=");
  });

  it("stores the cursor after a successful refresh and keeps rows on an empty incremental poll", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const row = {
      id: "keep-1", ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P",
      txDate: recent(3), cursorSeq: 77, confidence: 1, isOption: false, owner: "self"
    };
    let phase: "backfill" | "incremental" = "backfill";
    const fetchSpy = vi.fn(async (url: string) => {
      const u = String(url);
      if (phase === "backfill") {
        if (u.includes("since=")) {
          return new Response(JSON.stringify({ transactions: [], cursor: 77 }), { status: 200 });
        }
        expect(u).toContain("from=");
        return new Response(JSON.stringify({ transactions: [row], cursor: 77 }), { status: 200 });
      }
      expect(u).toContain("since=77");
      expect(u).not.toContain("from=");
      return new Response(JSON.stringify({ transactions: [], cursor: 77 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchSpy);
    const first = await refreshCongress(Date.now(), true);
    expect(first.ok).toBe(true);
    expect(getInternalSetting<number>(CONGRESS_CURSOR_SETTING_KEY)).toBe(77);
    expect(getCongressDataset()?.trades.some((t) => t.id === "keep-1")).toBe(true);
    const fetchedAt = getCongressDataset()?.fetchedAt;
    phase = "incremental";
    const second = await refreshCongress(Date.now() + 1000, true);
    expect(second.ok).toBe(true);
    expect(getCongressDataset()?.trades.some((t) => t.id === "keep-1")).toBe(true);
    expect(getCongressDataset()?.fetchedAt).not.toBe(fetchedAt);
  });

  it("merges a non-empty incremental poll into the prior window instead of replacing it", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const base = { ticker: "AAPL", chamber: "house", txType: "P", confidence: 1, isOption: false, owner: "self" };
    const old1 = { ...base, id: "old-1", memberName: "Jane Doe", txDate: recent(10), cursorSeq: 10 };
    const old2 = { ...base, id: "old-2", ticker: "MSFT", memberName: "John Roe", txDate: recent(9), cursorSeq: 11 };
    const fresh = { ...base, id: "new-1", ticker: "NVDA", memberName: "Ann Poe", txDate: recent(2), cursorSeq: 12 };
    let phase: "backfill" | "incremental" = "backfill";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (phase === "backfill") {
        if (u.includes("since=")) return new Response(JSON.stringify({ transactions: [], cursor: 11 }), { status: 200 });
        return new Response(JSON.stringify({ transactions: [old1, old2], cursor: 11 }), { status: 200 });
      }
      if (u.includes("since=12")) return new Response(JSON.stringify({ transactions: [], cursor: 12 }), { status: 200 });
      expect(u).toContain("since=11");
      return new Response(JSON.stringify({ transactions: [fresh], cursor: 12 }), { status: 200 });
    }));
    await refreshCongress(Date.now(), true);
    expect(getCongressDataset()?.trades.map((t) => t.id).sort()).toEqual(["old-1", "old-2"]);
    phase = "incremental";
    const second = await refreshCongress(Date.now() + 1000, true);
    expect(second.ok).toBe(true);
    expect(getCongressDataset()?.trades.map((t) => t.id).sort()).toEqual(["new-1", "old-1", "old-2"]);
    expect(second.recordCount).toBe(3);
    expect(getInternalSetting<number>(CONGRESS_CURSOR_SETTING_KEY)).toBe(12);
  });

  it("lets a corrected copy from an incremental poll replace the stale row", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const row = { id: "fix-1", ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P", txDate: recent(5), confidence: 1, isOption: false, amountMin: 1000, amountMax: 15000 };
    // Sentinel only in the backfill: it must survive the incremental poll (merge, not replace).
    const keep = { ...row, id: "fix-keep", ticker: "MSFT", cursorSeq: 19 };
    let phase: "backfill" | "incremental" = "backfill";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (phase === "backfill") {
        if (u.includes("since=")) return new Response(JSON.stringify({ transactions: [], cursor: 20 }), { status: 200 });
        return new Response(JSON.stringify({ transactions: [keep, { ...row, cursorSeq: 20 }], cursor: 20 }), { status: 200 });
      }
      if (u.includes("since=21")) return new Response(JSON.stringify({ transactions: [], cursor: 21 }), { status: 200 });
      return new Response(JSON.stringify({ transactions: [{ ...row, amountMin: 1001, cursorSeq: 21 }], cursor: 21 }), { status: 200 });
    }));
    await refreshCongress(Date.now(), true);
    expect((getCongressDataset()?.trades ?? []).find((t) => t.id === "fix-1")?.amountLow).toBe(1000);
    phase = "incremental";
    await refreshCongress(Date.now() + 1000, true);
    const rows = (getCongressDataset()?.trades ?? []).filter((t) => t.id === "fix-1");
    expect(rows).toHaveLength(1);
    expect(rows[0].amountLow).toBe(1001);
    expect(getCongressDataset()?.trades.some((t) => t.id === "fix-keep")).toBe(true);
  });

  it("drops rows the retractions endpoint names, even when read live earlier in the same poll", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    deleteInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY);
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const base = { ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P", txDate: recent(5), confidence: 1, isOption: false };
    let phase: "backfill" | "incremental" = "backfill";
    const retractUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/transactions/retractions")) {
        retractUrls.push(u);
        if (phase === "backfill") return new Response("not found", { status: 404 });
        if (u.includes("since=5")) return new Response(JSON.stringify({ retractions: [], cursor: 5 }), { status: 200 });
        return new Response(JSON.stringify({
          retractions: [
            { txId: "gone-1", docId: "d1", retractedAt: new Date().toISOString() },
            { txId: "back-1", docId: "d1", retractedAt: new Date().toISOString() }
          ],
          cursor: 5
        }), { status: 200 });
      }
      if (phase === "backfill") {
        if (u.includes("since=")) return new Response(JSON.stringify({ transactions: [], cursor: 31 }), { status: 200 });
        return new Response(JSON.stringify({
          transactions: [{ ...base, id: "gone-1", cursorSeq: 30 }, { ...base, id: "back-1", ticker: "MSFT", cursorSeq: 31 }],
          cursor: 31
        }), { status: 200 });
      }
      if (u.includes("since=32")) return new Response(JSON.stringify({ transactions: [], cursor: 32 }), { status: 200 });
      return new Response(JSON.stringify({ transactions: [{ ...base, id: "back-1", ticker: "MSFT", cursorSeq: 32 }], cursor: 32 }), { status: 200 });
    }));
    await refreshCongress(Date.now(), true);
    expect(getCongressDataset()?.trades.map((t) => t.id).sort()).toEqual(["back-1", "gone-1"]);
    expect(getInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY)).toBeUndefined(); // 404: endpoint not deployed yet
    phase = "incremental";
    const res = await refreshCongress(Date.now() + 1000, true);
    expect(res.ok).toBe(true);
    // CT serves only open retractions, so one read after the transactions page
    // is newer than the copy of back-1 read before it: retraction wins.
    expect(getCongressDataset()?.trades ?? []).toHaveLength(0);
    expect(getInternalSetting<number>(CONGRESS_RETRACT_CURSOR_SETTING_KEY)).toBe(5);
    expect(retractUrls.at(-1)).toContain("since=5");
  });

  it("re-adds a revived row on the next poll (its retraction is closed and no longer served)", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    deleteInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY);
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const base = { ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P", txDate: recent(5), confidence: 1, isOption: false };
    let phase: "backfill" | "retracted" | "revived" = "backfill";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/transactions/retractions")) {
        if (phase === "retracted" && !u.includes("since=3")) {
          return new Response(JSON.stringify({ retractions: [{ retractSeq: 3, txId: "rv-1" }], cursor: 3 }), { status: 200 });
        }
        return new Response(JSON.stringify({ retractions: [], cursor: phase === "backfill" ? 0 : 3 }), { status: 200 });
      }
      if (phase === "backfill") {
        if (u.includes("since=")) return new Response(JSON.stringify({ transactions: [], cursor: 40 }), { status: 200 });
        return new Response(JSON.stringify({ transactions: [{ ...base, id: "rv-1", cursorSeq: 40 }, { ...base, id: "rv-keep", ticker: "MSFT", cursorSeq: 39 }], cursor: 40 }), { status: 200 });
      }
      if (phase === "retracted") return new Response(JSON.stringify({ transactions: [], cursor: 40 }), { status: 200 });
      if (u.includes("since=41")) return new Response(JSON.stringify({ transactions: [], cursor: 41 }), { status: 200 });
      return new Response(JSON.stringify({ transactions: [{ ...base, id: "rv-1", cursorSeq: 41 }], cursor: 41 }), { status: 200 });
    }));
    await refreshCongress(Date.now(), true);
    phase = "retracted";
    await refreshCongress(Date.now() + 1000, true);
    expect(getCongressDataset()?.trades.map((t) => t.id)).toEqual(["rv-keep"]);
    phase = "revived";
    await refreshCongress(Date.now() + 2000, true);
    expect(getCongressDataset()?.trades.map((t) => t.id).sort()).toEqual(["rv-1", "rv-keep"]);
  });

  it("backfill path: a retraction read in the same poll drops the row and the cursor advances", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    deleteInternalSetting(CONGRESS_CURSOR_SETTING_KEY);
    deleteInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY);
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const base = { ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P", txDate: recent(5), confidence: 1, isOption: false };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/transactions/retractions")) {
        if (u.includes("since=8")) return new Response(JSON.stringify({ retractions: [], cursor: 8 }), { status: 200 });
        return new Response(JSON.stringify({ retractions: [{ retractSeq: 8, txId: "bf-gone" }], cursor: 8 }), { status: 200 });
      }
      if (u.includes("since=")) return new Response(JSON.stringify({ transactions: [], cursor: 51 }), { status: 200 });
      return new Response(JSON.stringify({ transactions: [{ ...base, id: "bf-gone", cursorSeq: 50 }, { ...base, id: "bf-keep", ticker: "MSFT", cursorSeq: 51 }], cursor: 51 }), { status: 200 });
    }));
    await refreshCongress(Date.now(), true);
    expect(getCongressDataset()?.trades.map((t) => t.id)).toEqual(["bf-keep"]);
    expect(getInternalSetting<number>(CONGRESS_RETRACT_CURSOR_SETTING_KEY)).toBe(8);
  });

  it("an empty poll that read retractions still applies them to the stored dataset", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    deleteInternalSetting(CONGRESS_CURSOR_SETTING_KEY);
    deleteInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY);
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    // A prior row that the retractions page will name; the poll itself brings no
    // new transactions, so the retraction has to be applied to the kept dataset.
    upsertCongressTrades([{ id: "seed-1", symbol: "AAPL", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(6) }]);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/transactions/retractions")) {
        return new Response(JSON.stringify({ retractions: [{ retractSeq: 1, txId: "seed-1" }], cursor: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({ transactions: [], cursor: 5 }), { status: 200 });
    }));
    await refreshCongress(Date.now(), true);
    expect(getCongressDataset()?.trades.some((t) => t.id === "seed-1")).toBe(false);
    // The cursor advanced only because the retraction really was applied.
    expect(getInternalSetting<number>(CONGRESS_RETRACT_CURSOR_SETTING_KEY)).toBe(1);
  });

  it("a retraction read in one poll does not leak into the next poll", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    deleteInternalSetting(CONGRESS_CURSOR_SETTING_KEY);
    deleteInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY);
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const base = { ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P", txDate: recent(5), confidence: 1, isOption: false };
    let phase: "backfill" | "retracted" | "revived" = "backfill";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/transactions/retractions")) {
        if (phase === "retracted") return new Response(JSON.stringify({ retractions: [{ retractSeq: 9, txId: "lk-1" }], cursor: 9 }), { status: 200 });
        return new Response(JSON.stringify({ retractions: [], cursor: phase === "backfill" ? 0 : 9 }), { status: 200 });
      }
      if (phase === "backfill") return new Response(JSON.stringify({ transactions: [{ ...base, id: "lk-1", cursorSeq: 80 }], cursor: 80 }), { status: 200 });
      if (phase === "retracted") return new Response(JSON.stringify({ transactions: [], cursor: 81 }), { status: 200 });
      return new Response(JSON.stringify({ transactions: [{ ...base, id: "lk-1", cursorSeq: 82 }], cursor: 82 }), { status: 200 });
    }));
    await refreshCongress(Date.now(), true);
    expect(getCongressDataset()?.trades.map((t) => t.id)).toEqual(["lk-1"]);
    phase = "retracted";
    await refreshCongress(Date.now() + 1000, true);
    expect(getCongressDataset()?.trades.map((t) => t.id)).toEqual([]);
    // Next poll: the retraction is closed, so the row may come back.  A leaked
    // id set from the previous poll would drop it forever.
    phase = "revived";
    await refreshCongress(Date.now() + 2000, true);
    expect(getCongressDataset()?.trades.map((t) => t.id)).toEqual(["lk-1"]);
  });

  it("a rejected read token (401) fails loudly, names the variable, and never advances the retract cursor", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    deleteInternalSetting(CONGRESS_CURSOR_SETTING_KEY);
    deleteInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY);
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const base = { ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P", txDate: recent(5), confidence: 1, isOption: false };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/transactions/retractions")) return new Response("nope", { status: 401 });
      if (u.includes("since=")) return new Response(JSON.stringify({ transactions: [], cursor: 61 }), { status: 200 });
      return new Response(JSON.stringify({ transactions: [{ ...base, id: "au-1", cursorSeq: 61 }], cursor: 61 }), { status: 200 });
    }));
    // A rejected credential is a configuration failure, not a degraded refresh:
    // it is re-thrown (after the dataset write) instead of a soft warning.
    await expect(refreshCongress(Date.now(), true)).rejects.toThrow(/CONGRESS_TRADE_READ_TOKEN/);
    // The new disclosures still landed — the retractions outage does not block them.
    expect(getCongressDataset()?.trades.map((t) => t.id)).toEqual(["au-1"]);
    // The retraction cursor never advanced past rows that were never applied.
    expect(getInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY)).toBeUndefined();
  });

  it("a 5xx on retractions is a warning that never advances the retract cursor", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    deleteInternalSetting(CONGRESS_CURSOR_SETTING_KEY);
    deleteInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY);
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    const base = { ticker: "AAPL", memberName: "Jane Doe", chamber: "house", txType: "P", txDate: recent(5), confidence: 1, isOption: false };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/api/transactions/retractions")) return new Response("nope", { status: 500 });
      if (u.includes("since=")) return new Response(JSON.stringify({ transactions: [], cursor: 61 }), { status: 200 });
      return new Response(JSON.stringify({ transactions: [{ ...base, id: "au-1", cursorSeq: 61 }], cursor: 61 }), { status: 200 });
    }));
    const res = await refreshCongress(Date.now(), true);
    expect(res.ok).toBe(true); // new trades still land
    expect(res.warning ?? "").toContain("HTTP 500");
    expect(getInternalSetting(CONGRESS_RETRACT_CURSOR_SETTING_KEY)).toBeUndefined();
  });

  it("does not store a cursor when the feed errors", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    process.env.CONGRESS_TRADE_AS_CONGRESS_SOURCE = "on";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const result = await refreshCongress(Date.now(), true);
    expect(result.ok).toBe(false);
    expect(getInternalSetting(CONGRESS_CURSOR_SETTING_KEY)).toBeUndefined();
  });
});

function sign(secret: string, bodyText: string) {
  return createHmac("sha256", secret).update(bodyText).digest("hex");
}

describe("webhook endpoint (POST)", () => {
  it("retains idempotency from DB even after memory cache reset (simulating restart/HMR)", () => {
    const id = `evt-${randomUUID()}`;
    const ev = { type: "ref.upsert", id, data: {} };
    expect(applyCongressEvent(ev).duplicate).toBeFalsy();
    resetCongressEventDedupe();
    expect(applyCongressEvent(ev)).toMatchObject({ duplicate: true, applied: 0 });
  });

  it("returns 429 after the per-IP rate limit is exceeded", async () => {
    const secret = useCongressWebhookSecret();
    const body = "{}";
    const originalLimit = RATE_LIMITS.congressWebhook.limit;
    (RATE_LIMITS.congressWebhook as { limit: number }).limit = 2;
    try {
      const headers = {
        "x-signature": sign(secret, body),
        "cf-connecting-ip": "203.0.113.99"
      };
      for (let i = 0; i < 2; i++) {
        const res = await postCongressWebhook(
          new Request("https://b.example/api/webhooks/congress", { method: "POST", headers, body })
        );
        expect(res.status).not.toBe(429);
      }
      const blocked = await postCongressWebhook(
        new Request("https://b.example/api/webhooks/congress", { method: "POST", headers, body })
      );
      expect(blocked.status).toBe(429);
    } finally {
      (RATE_LIMITS.congressWebhook as { limit: number }).limit = originalLimit;
    }
  });

  it("rejects unauthorized and oversized requests early", async () => {
    const secret = useCongressWebhookSecret();
    const resNoAuth = await postCongressWebhook(
      new Request("https://b.example/api/webhooks/congress", { method: "POST" })
    );
    expect(resNoAuth.status).toBe(401);

    const reqOversized = new Request("https://b.example/api/webhooks/congress", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "203.0.113.40",
        "x-signature": sign(secret, "{}"),
        "content-length": String(10 * 1024 * 1024)
      }
    });
    const resOversized = await postCongressWebhook(reqOversized);
    expect(resOversized.status).toBe(413);
  });

  // ITEM 13 (bounded body): the pre-fix code trusted the declared content-length ALONE — a
  // missing/understated header (chunked transfer, or a lying client) sailed straight through to
  // an unbounded req.text() read. readBodyWithLimit aborts mid-stream on the ACTUAL byte count
  // regardless of any header, so this must still 413 even with no content-length header at all.
  it("rejects an actually-oversized body via the streaming cap even with NO content-length header", async () => {
    const secret = useCongressWebhookSecret();
    const bigBody = JSON.stringify({ padding: "a".repeat(6 * 1024 * 1024) });
    const req = new Request("https://b.example/api/webhooks/congress", {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.40", "x-signature": sign(secret, bigBody) },
      body: bigBody
    });
    expect(req.headers.get("content-length")).toBeNull(); // proves this exercises the stream path, not the header fast-path
    const res = await postCongressWebhook(req);
    expect(res.status).toBe(413);
  });

  it("accepts shared-package HMAC signatures with supported prefix forms", async () => {
    const secret = useCongressWebhookSecret();
    // An authenticated but invalid event returns 400; an auth failure returns 401. Using an
    // invalid event keeps this auth-only regression from writing a successful provider-health row.
    const body = `{"foo":"bar"}`;
    const signature = sign(secret, body);

    for (const signatureHeader of [signature, `sha256=${signature}`, `SHA256=${signature}`]) {
      const response = await postCongressWebhook(
        new Request("https://b.example/api/webhooks/congress", {
          method: "POST",
          headers: { "cf-connecting-ip": "203.0.113.40", "x-signature": signatureHeader, "content-type": "application/json" },
          body,
        })
      );
      expect(response.status).toBe(422);
      const payload = await response.json();
      expect(payload).toMatchObject({ receiptVersion: 1, delivered: true, consumed: false });
    }
  });

  it("retains constant-time legacy bearer authentication and rejects a bad token", async () => {
    const secret = useCongressWebhookSecret();
    const body = `{"foo":"bar"}`;

    const accepted = await postCongressWebhook(
      new Request("https://b.example/api/webhooks/congress", {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.40", authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body,
      })
    );
    expect(accepted.status).toBe(422);

    const rejected = await postCongressWebhook(
      new Request("https://b.example/api/webhooks/congress", {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.40", authorization: "Bearer wrong", "content-type": "application/json" },
        body,
      })
    );
    expect(rejected.status).toBe(401);
  });

  it("rejects a mismatched shared-package HMAC signature", async () => {
    useCongressWebhookSecret();
    const body = JSON.stringify({ type: "ref.upsert", id: `evt-${randomUUID()}`, data: {} });
    const signature = sign("different-secret", body);
    const response = await postCongressWebhook(
      new Request("https://b.example/api/webhooks/congress", {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.40", "x-signature": `sha256=${signature}`, "content-type": "application/json" },
        body,
      })
    );
    expect(response.status).toBe(401);
  });

  it("records webhook health from the ingest result, not just successful authentication", async () => {
    const secret = useCongressWebhookSecret();
    const body = `{"foo":"bar"}`;
    const sig = sign(secret, body);

    const res = await postCongressWebhook(
      new Request("https://b.example/api/webhooks/congress", {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.40", "x-signature": sig, "content-type": "application/json" },
        body: body,
      })
    );

    expect(res.status).toBe(422);
    const summary = getServiceHealthSummaries().find((item) => item.service === "congress.trade:webhook");
    expect(summary?.lastFailureError).toBe("invalid-event");
    expect(summary?.lastSuccessTs).toBeNull();
    const payload = await res.json();
    expect(payload).toMatchObject({ receiptVersion: 1, consumed: false, reason: "invalid-event" });
  });

  it("returns a consumption receipt on successful ingest", async () => {
    const secret = useCongressWebhookSecret();
    const id = `evt-${randomUUID()}`;
    const body = JSON.stringify({
      type: "congress.trade",
      id,
      data: {
        trades: [{ symbol: "ZZZ", member: "Jane", chamber: "house", side: "buy", tradedAt: recent(3), disclosedAt: recent(1) }],
      },
    });
    const res = await postCongressWebhook(
      new Request("https://b.example/api/webhooks/congress", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.40",
          "x-signature": sign(secret, body),
          "content-type": "application/json",
        },
        body,
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      receiptVersion: 1,
      delivered: true,
      consumed: true,
      eventId: id,
      applied: 1,
    });
  });
});

describe("webhook endpoint (POST) — trade.retract", () => {
  it("answers 422 for an invalid retract and 200 for a valid one", async () => {
    deleteInternalSetting("webSource:congress:dataset");
    upsertCongressTrades([{ id: "rt-route", symbol: "AAPL", member: "Jane Doe", chamber: "house", side: "buy", source: "congress.trade", tradedAt: recent(4) }]);
    const secret = useCongressWebhookSecret();
    const send = (payload: unknown) => {
      const body = JSON.stringify(payload);
      return postCongressWebhook(new Request("https://b.example/api/webhooks/congress", {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.41", "x-signature": sign(secret, body), "content-type": "application/json" },
        body
      }));
    };
    const bad = await send({ type: "trade.retract", id: `evt-${randomUUID()}`, data: { nope: true } });
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ consumed: false, reason: "invalid-retract" });
    const good = await send({ type: "trade.retract", id: `evt-${randomUUID()}`, txId: "rt-route" });
    expect(good.status).toBe(200);
    expect(getCongressDataset()?.trades.some((t) => t.id === "rt-route")).toBe(false);
  });
});

// ST-4727 BA-04: the unauth rejection audit budget is aggregate, so a caller rotating
// claimed IPs cannot grow the audit ledger without bound. Every rejected caller still
// gets its 401; only the audit row is skipped once the budget is spent.
describe("webhook endpoint (POST) — unauth audit budget", () => {
  it("bounds rotating-IP rejection floods in aggregate while audit rows stay capped", async () => {
    useCongressWebhookSecret();
    try {
      await runBudgetTest();
    } finally {
      // The secret override must not outlive this test.
      delete process.env.CONGRESS_WEBHOOK_SECRET;
    }

    async function runBudgetTest(): Promise<void> {
      // The aggregate bucket is process-wide and sliding: reset it here so this test measures
      // its own flood from an empty bucket, not whatever earlier tests left inside the window
      // (the file-level beforeEach also resets, but the invariant belongs to this test).
      resetRateLimiter();
      const rejectedRows = () =>
        (getDb().prepare("SELECT COUNT(*) AS count FROM audit_events WHERE kind = 'congress_webhook_rejected'").get() as { count: number }).count;
      const before = rejectedRows();

    const budget = RATE_LIMITS.congressWebhookUnauthAggregate.limit;
    for (let i = 0; i < budget; i++) {
      const res = await postCongressWebhook(new Request("https://b.example/api/webhooks/congress", {
        method: "POST",
        headers: {
          authorization: "Bearer wrong-token",
          "content-type": "application/json",
          // Every request claims a fresh source IP, so the per-IP cap never trips.
          "cf-connecting-ip": `198.51.${Math.floor(i / 250) + 1}.${i % 250}`
        },
        body: "{}"
      }));
      expect(res.status, `request ${i}`).toBe(401);
    }
    expect(rejectedRows() - before).toBe(budget);

      // Past the budget, fresh claimed IPs keep their proper 401s with no new audit rows.
      for (let i = 0; i < 5; i++) {
        const res = await postCongressWebhook(new Request("https://b.example/api/webhooks/congress", {
          method: "POST",
          headers: {
            authorization: "Bearer wrong-token",
            "content-type": "application/json",
            "cf-connecting-ip": `203.0.113.${200 + i}`
          },
          body: "{}"
        }));
        expect(res.status).toBe(401);
      }
      expect(rejectedRows() - before).toBe(budget);
    }
  });
});
