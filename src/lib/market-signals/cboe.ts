/**
 * Cboe delayed index quotes (free, no API key) via the public CDN. We pull the
 * options-implied risk gauges FRED does not carry:
 *   - SKEW: the cost of tail (crash) hedging; ~100 = normal, >135–145 = elevated tail-risk pricing.
 *   - VVIX: the volatility of VIX itself; high = uncertainty about volatility, often near turning points.
 *   - VIX9D: 9-day (near-term) implied vol — completes the term structure alongside VIX/VIX3M (both
 *     from FRED): VIX9D < VIX is the normal contango state; VIX9D > VIX (backwardation) is a short-term
 *     stress signal that can lead a VIX/VIX3M move.
 * Market-wide, daily. Honest: a failed fetch omits the field.
 *
 * History CSVs (data-cascade item 9/11): the SAME Cboe CDN publishes full daily
 * close history (VIX/VVIX/VIX9D_History.csv). They are an extra series source at a
 * daily TTL: last/previous close + 20-day mean per index, carried on
 * CboeVolStats.history, and — when the delayed-quotes path fails for an index —
 * the history's last close fills vvix/vix9d (never SKEW: no SKEW history file),
 * stamped with the CSV's own date so nothing is presented as newer than it is.
 */

import { getInternalSetting, setInternalSetting } from "../db-settings";

const CBOE_BASE = "https://cdn.cboe.com/api/global/delayed_quotes/quotes";
const CBOE_HISTORY_BASE = "https://cdn.cboe.com/api/global/us_indices/daily_prices";
const HISTORY_DATASET_KEY = "marketSignals:cboeHistory";
const DEFAULT_HISTORY_TTL_MS = 24 * 60 * 60_000;
/** Mean-window for the history series (a ~1-month vol regime read). */
const HISTORY_MEAN_WINDOW = 20;
const HISTORY_UA = "SocraticTrade/1.0 (contact: admin@localhost)";

export interface CboeVolStats {
  skew?: number;
  vvix?: number;
  vix9d?: number;
  asOf?: string;
  /** Daily-close history series (extra source; daily TTL). See CboeHistoryStats. */
  history?: CboeHistoryStats;
}

async function fetchCboeQuote(symbol: string): Promise<number | undefined> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${CBOE_BASE}/${symbol}.json`, { cache: "no-store", signal: controller.signal });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { data?: { current_price?: unknown } };
    const px = json?.data?.current_price;
    return typeof px === "number" && Number.isFinite(px) && px > 0 ? Math.round(px * 100) / 100 : undefined;
  } catch {
    return undefined;
  } finally {
    // The budget covers the body read too (BD-06).
    clearTimeout(timeout);
  }
}

// ── History CSVs (pure parser unit-tested; cached daily) ─────────────────────

export interface CboeHistorySeries {
  last: number;
  /** ISO date (YYYY-MM-DD) of the last close. */
  lastDate: string;
  prev?: number;
  prevDate?: string;
  /** Mean of the trailing HISTORY_MEAN_WINDOW closes ending at `last`. */
  mean20?: number;
}

export interface CboeHistoryStats {
  vix?: CboeHistorySeries;
  vvix?: CboeHistorySeries;
  vix9d?: CboeHistorySeries;
  /** Newest lastDate across the parsed series. */
  asOf?: string;
  fetchedAt: string;
}

/** Parse one Cboe daily_prices CSV (`DATE,OPEN,HIGH,LOW,CLOSE`, dates MM/DD/YYYY). */
export function parseCboeHistoryCsv(text: string): CboeHistorySeries | undefined {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) return undefined;
  const header = lines[0].split(",").map((cell) => cell.trim().toUpperCase());
  const dateIdx = header.indexOf("DATE");
  const closeIdx = header.indexOf("CLOSE");
  if (dateIdx < 0 || closeIdx < 0) return undefined;
  const closes: Array<{ close: number; iso: string }> = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(",");
    const dateRaw = (cells[dateIdx] ?? "").trim();
    const closeRaw = Number((cells[closeIdx] ?? "").trim());
    const m = dateRaw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!m || !Number.isFinite(closeRaw) || closeRaw <= 0) continue;
    closes.push({ close: closeRaw, iso: `${m[3]}-${m[1]}-${m[2]}` });
  }
  if (closes.length === 0) return undefined;
  // The file is chronological ascending; defend against drift by sorting on the ISO date.
  closes.sort((a, b) => (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0));
  const last = closes[closes.length - 1];
  const prev = closes.length >= 2 ? closes[closes.length - 2] : undefined;
  const windowCloses = closes.slice(-HISTORY_MEAN_WINDOW).map((c) => c.close);
  const series: CboeHistorySeries = {
    last: Math.round(last.close * 100) / 100,
    lastDate: last.iso
  };
  if (prev) {
    series.prev = Math.round(prev.close * 100) / 100;
    series.prevDate = prev.iso;
  }
  if (windowCloses.length > 0) {
    series.mean20 = Math.round((windowCloses.reduce((s, c) => s + c, 0) / windowCloses.length) * 100) / 100;
  }
  return series;
}

export function cboeHistoryTtlMs(): number {
  const v = Number(process.env.CBOE_HISTORY_TTL_MS ?? DEFAULT_HISTORY_TTL_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_HISTORY_TTL_MS;
}

export function getCboeHistoryStats(): CboeHistoryStats | undefined {
  return getInternalSetting<CboeHistoryStats>(HISTORY_DATASET_KEY);
}

async function fetchHistoryCsv(name: string): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(`${CBOE_HISTORY_BASE}/${name}_History.csv`, {
      cache: "no-store",
      signal: controller.signal,
      headers: { "user-agent": HISTORY_UA, accept: "text/csv,text/plain,*/*" }
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch + cache the three history CSVs at a daily TTL. Each file is independent;
 * a failure drops that series only. Returns undefined when nothing parsed (the
 * caller must not fabricate), and the cached copy is honored until its TTL lapses.
 */
export async function fetchCboeHistoryStats(now: number = Date.now(), force = false): Promise<CboeHistoryStats | undefined> {
  const cached = getCboeHistoryStats();
  if (!force && cached?.fetchedAt && now - Date.parse(cached.fetchedAt) < cboeHistoryTtlMs()) return cached;

  const [vixText, vvixText, vix9dText] = await Promise.all([
    fetchHistoryCsv("VIX"),
    fetchHistoryCsv("VVIX"),
    fetchHistoryCsv("VIX9D")
  ]);
  const stats: CboeHistoryStats = { fetchedAt: new Date(now).toISOString() };
  const vix = vixText ? parseCboeHistoryCsv(vixText) : undefined;
  const vvix = vvixText ? parseCboeHistoryCsv(vvixText) : undefined;
  const vix9d = vix9dText ? parseCboeHistoryCsv(vix9dText) : undefined;
  if (vix) stats.vix = vix;
  if (vvix) stats.vvix = vvix;
  if (vix9d) stats.vix9d = vix9d;
  const dates = [vix?.lastDate, vvix?.lastDate, vix9d?.lastDate].filter((d): d is string => Boolean(d)).sort();
  if (dates.length > 0) stats.asOf = dates[dates.length - 1];

  if (stats.vix || stats.vvix || stats.vix9d) {
    setInternalSetting(HISTORY_DATASET_KEY, stats);
    return stats;
  }
  // Total failure: keep any prior cached copy rather than wiping it (never fabricate).
  return cached;
}

export async function fetchCboeVolStats(): Promise<CboeVolStats> {
  const [skew, vvix, vix9d, history] = await Promise.all([
    fetchCboeQuote("_SKEW"),
    fetchCboeQuote("_VVIX"),
    fetchCboeQuote("_VIX9D"),
    fetchCboeHistoryStats().catch((): CboeHistoryStats | undefined => undefined)
  ]);
  const out: CboeVolStats = {};
  if (skew !== undefined) out.skew = skew;
  if (vvix !== undefined) out.vvix = vvix;
  if (vix9d !== undefined) out.vix9d = vix9d;
  if (Object.keys(out).length > 0) out.asOf = new Date().toISOString().split("T")[0];
  // History CSVs are the extra series source AND the delayed-quotes fallback:
  // a quotes outage for an index fills from the CSV's own last close (dated honestly).
  // SKEW has no history file and is never fabricated.
  if (history) {
    out.history = history;
    if (out.vvix === undefined && history.vvix) {
      out.vvix = history.vvix.last;
      out.asOf = out.asOf ?? history.vvix.lastDate;
    }
    if (out.vix9d === undefined && history.vix9d) {
      out.vix9d = history.vix9d.last;
      out.asOf = out.asOf ?? history.vix9d.lastDate;
    }
  }
  return out;
}
