// FINRA consolidated equity short interest ingestion (free, keyless, bi-monthly).
//
// FINRA publishes the consolidated short-interest file twice per month (settlement
// dates on/around the 15th and the last business day) — market-wide, every listed
// security. The keyless route is the public FINRA data API
// (api.finra.org/data/group/otcMarket/name/consolidatedShortInterest), which serves
// CSV rows in the flat-file layout. The existing web-sources/finra.ts reads only the
// DAILY regsho short-VOLUME file; this module is its bi-monthly short-INTEREST
// sibling (data-cascade item 6).
//
// HONEST COVERAGE NOTE (verified live 2026-12-17): the keyless/anonymous tier serves
// a fixed snapshot window capped at 5000 rows per query and ignores sort/filter —
// today that is an older settlement snapshot. The connector therefore records the
// ACTUAL settlement date it received and never presents the data as current: the
// market.ts overlay publishes a row only while its settlement is inside the
// freshness window (default 45 days, FINRA reports bi-monthly), and every bulletin
// carries the settlement date. When FINRA serves a fresher snapshot, the same
// parser picks it up with no code change. Raw shares are stored — the % of FLOAT
// approximation (shares outstanding as the denominator) is computed only at the
// overlay, where the quote's sharesOutstanding lives, and labeled as an
// approximation. Massive stays the registered disagreement tie-breaker in
// data-providers.ts; this module only fills gaps and emits advisory bulletins.

import { audit, deleteInternalSetting, getInternalSetting, setInternalSetting } from "../db";
import { normalizeSymbol } from "../money";
import { retryBackoffMs } from "./congress";
import { politeFetchText } from "./http";

const DATASET_KEY = "webSource:finraShortInterest:dataset";
const ATTEMPT_KEY = "webSource:finraShortInterest:lastAttempt";
const BASE = "https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest";
const UA = "SocraticTrade/1.0 (contact: admin@localhost)";
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60_000; // bi-monthly file: weekly re-check
/** How stale a settlement may be and still publish shortPercentOfFloat (bi-monthly data: ~45d). */
const DEFAULT_MAX_SETTLEMENT_AGE_DAYS = 45;
const DEFAULT_ROW_LIMIT = 5000; // the keyless tier's per-query cap

export interface FinraShortInterestRow {
  /** Current short-interest shares (settlement date). */
  shortShares: number;
  previousShortShares?: number;
  avgDailyVolume?: number;
  /** FINRA days-to-cover (999.99 sentinel is kept as-is, it is FINRA's own marker). */
  daysToCover?: number;
  changePercent?: number;
  marketClass?: string;
}

export interface FinraShortInterestDataset {
  rows: Record<string, FinraShortInterestRow>;
  /** Max settlement date seen in the file (ISO YYYY-MM-DD). */
  settlementDate?: string;
  fetchedAt: string;
  recordCount: number;
}

export function finraShortInterestTtlMs(): number {
  const v = Number(process.env.WEB_SOURCE_FINRA_SHORT_INTEREST_TTL_MS ?? DEFAULT_TTL_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TTL_MS;
}

export function finraShortInterestMaxSettlementAgeDays(): number {
  const v = Number(process.env.FINRA_SHORT_INTEREST_MAX_SETTLEMENT_AGE_DAYS ?? DEFAULT_MAX_SETTLEMENT_AGE_DAYS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_SETTLEMENT_AGE_DAYS;
}

export function getFinraShortInterestDataset(): FinraShortInterestDataset | undefined {
  return getInternalSetting<FinraShortInterestDataset>(DATASET_KEY);
}

// ── Pure parser (unit-tested against the real file shape) ────────────────────

/** Parse one CSV cell honoring the API's double-quote wrapping ("" = literal quote). */
function csvCell(row: string, start: number, end: number): string {
  const raw = row.slice(start, end).trim();
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return raw.slice(1, -1).replace(/""/g, '"');
  }
  return raw;
}

/** Minimal CSV split (the FINRA layout has no embedded newlines; commas can appear in quoted names). */
function csvSplitLine(line: string): string[] {
  const out: Array<{ start: number; end: number }> = [];
  let inQuotes = false;
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      out.push({ start, end: i });
      start = i + 1;
    }
  }
  out.push({ start, end: line.length });
  return out.map(({ start: s, end: e }) => csvCell(line, s, e));
}

function int(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.replace(/[",\s]/g, ""));
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function float(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.replace(/[",\s]/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

/** ISO YYYY-MM-DD settlement date, else undefined. */
function settlement(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
}

/**
 * Parse a FINRA consolidated-short-interest CSV (the API serves the flat-file
 * layout: symbolCode, issueName, marketClassCode, currentShortPositionQuantity,
 * previousShortPositionQuantity, averageDailyVolumeQuantity, daysToCoverQuantity,
 * changePercent, settlementDate). Returns per-symbol rows plus the newest
 * settlement date seen. Invalid/empty rows are skipped — never fabricated.
 */
export function parseFinraShortInterestCsv(text: string): {
  rows: Record<string, FinraShortInterestRow>;
  settlementDate?: string;
} {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) return { rows: {} };
  const header = csvSplitLine(lines[0]).map((cell) => cell.trim());
  const idx = (name: string): number => header.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const colSymbol = idx("symbolCode");
  const colCurrent = idx("currentShortPositionQuantity");
  const colPrev = idx("previousShortPositionQuantity");
  const colAdv = idx("averageDailyVolumeQuantity");
  const colDtc = idx("daysToCoverQuantity");
  const colChange = idx("changePercent");
  const colSettle = idx("settlementDate");
  const colClass = idx("marketClassCode");
  if (colSymbol < 0 || colCurrent < 0 || colSettle < 0) return { rows: {} };

  const rows: Record<string, FinraShortInterestRow> = {};
  let settlementDate: string | undefined;
  for (const line of lines.slice(1)) {
    const cells = csvSplitLine(line);
    const symbol = normalizeSymbol(cells[colSymbol] ?? "");
    const shortShares = int(cells[colCurrent]);
    const asOf = settlement(cells[colSettle]);
    if (!symbol || shortShares === undefined) continue;
    const row: FinraShortInterestRow = { shortShares };
    const prev = int(cells[colPrev]);
    if (prev !== undefined) row.previousShortShares = prev;
    const adv = int(cells[colAdv]);
    if (adv !== undefined) row.avgDailyVolume = adv;
    const dtc = float(cells[colDtc]);
    if (dtc !== undefined) row.daysToCover = dtc;
    const change = float(cells[colChange]);
    if (change !== undefined) row.changePercent = change;
    const marketClass = (cells[colClass] ?? "").trim();
    if (marketClass) row.marketClass = marketClass;
    if (asOf && (!settlementDate || asOf > settlementDate)) settlementDate = asOf;
    // Last write wins per symbol: the API may repeat a symbol across market classes.
    rows[symbol] = row;
  }
  return { rows, settlementDate };
}

// ── Publishability + percent math (pure) ─────────────────────────────────────

/** True when the dataset's settlement is inside the freshness window at `now`. */
export function finraShortInterestPublishable(
  dataset: Pick<FinraShortInterestDataset, "settlementDate"> | undefined,
  now: number,
  maxAgeDays = finraShortInterestMaxSettlementAgeDays()
): boolean {
  const asOf = dataset?.settlementDate;
  if (!asOf) return false;
  const ts = Date.parse(asOf);
  if (!Number.isFinite(ts)) return false;
  return now - ts <= maxAgeDays * 24 * 60 * 60_000;
}

/**
 * Short interest as % of FLOAT, approximated with shares outstanding as the
 * denominator (free sources publish no float; float <= shares outstanding, so
 * this UNDERSTATES the true % of float — the caller must label it). Rounded to
 * 2dp like the cascade's Yahoo/Massive percentages.
 */
export function finraShortInterestPercentOfShares(
  shortShares: number,
  sharesOutstanding: number
): number | undefined {
  if (!Number.isFinite(shortShares) || shortShares <= 0) return undefined;
  if (!Number.isFinite(sharesOutstanding) || sharesOutstanding <= 0) return undefined;
  return Math.round((shortShares / sharesOutstanding) * 100 * 100) / 100;
}

export interface FinraShortInterestSignal extends FinraShortInterestRow {
  settlementDate: string;
  bulletin?: string;
}

/** Days-to-cover at/above which the row is bulletin-worthy on its own. */
const NOTABLE_DAYS_TO_COVER = 5;
/** Settlement-over-settlement % change at/above which the row is bulletin-worthy. */
const NOTABLE_CHANGE_PCT = 25;

/** Per-symbol read API over the cached dataset (no network, no fabrication).
 *  Bulletins are gated to NOTABLE rows (high days-to-cover or a big change vs the
 *  prior settlement) so a market-wide file does not add a prompt line per candidate. */
export function getFinraShortInterestSignals(
  symbols: string[],
  now: number = Date.now()
): Record<string, FinraShortInterestSignal> {
  const dataset = getFinraShortInterestDataset();
  if (!dataset?.rows || Object.keys(dataset.rows).length === 0) return {};
  const publishable = finraShortInterestPublishable(dataset, now);
  const out: Record<string, FinraShortInterestSignal> = {};
  for (const raw of symbols) {
    const symbol = normalizeSymbol(raw);
    const row = symbol ? dataset.rows[symbol] : undefined;
    if (!row) continue;
    const signal: FinraShortInterestSignal = { ...row, settlementDate: dataset.settlementDate ?? "" };
    const notable =
      (row.daysToCover !== undefined && row.daysToCover >= NOTABLE_DAYS_TO_COVER) ||
      (Math.abs(row.changePercent ?? 0) >= NOTABLE_CHANGE_PCT);
    if (publishable && notable) {
      const dtc = row.daysToCover !== undefined ? `, ${row.daysToCover.toFixed(2)} days to cover` : "";
      const change = row.changePercent !== undefined ? `, ${row.changePercent > 0 ? "+" : ""}${row.changePercent.toFixed(1)}% vs prior settlement` : "";
      signal.bulletin =
        `FINRA short interest: ${row.shortShares.toLocaleString()} shares short as of ${dataset.settlementDate}${dtc}${change}`;
    }
    out[symbol] = signal;
  }
  return out;
}

// ── Scan overlay decision (pure; applied in market.ts) ──────────────────────

export interface FinraShortInterestOverlayDecision {
  /** Approximate % of shares outstanding to publish on a quote missing a primary value. */
  fillPercent?: number;
  /** Advisory bulletin for the gap fill or the primary-vs-FINRA disagreement. */
  bulletin?: string;
  /** True when the FINRA row actually contributed (fill or disagreement). */
  contributed: boolean;
}

/**
 * Decide what the market.ts overlay does with a FINRA short-interest row for one quote:
 *   - publishable only while the settlement is inside the freshness window,
 *   - GAP FILL: the quote has no primary shortPercentOfFloat and the quote carries a
 *     positive sharesOutstanding denominator — publish the APPROXIMATE % of shares
 *     outstanding, stamped `finra-short-interest` by the caller, with an honest bulletin,
 *   - DISAGREEMENT: a primary value exists and differs from the approximation by at least
 *     the threshold — an advisory bulletin only (the primary value is never overwritten;
 *     Massive stays the cascade's registered second source / tie-breaker in
 *     data-providers.ts, which this module does not touch).
 */
export function planFinraShortInterestOverlay(args: {
  primaryShortPercentOfFloat?: number | null;
  primarySource?: string;
  sharesOutstanding?: number | null;
  signal?: FinraShortInterestSignal;
  now?: number;
  /** Percentage-point gap that counts as a disagreement (default: the cascade's threshold). */
  disagreementThresholdPp?: number;
  maxSettlementAgeDays?: number;
}): FinraShortInterestOverlayDecision {
  const { signal } = args;
  if (!signal?.shortShares) return { contributed: false };
  if (!finraShortInterestPublishable({ settlementDate: signal.settlementDate }, args.now ?? Date.now(), args.maxSettlementAgeDays)) {
    return { contributed: false };
  }
  const approx = finraShortInterestPercentOfShares(signal.shortShares, args.sharesOutstanding ?? 0);
  if (approx === undefined) return { contributed: false };
  const primary = args.primaryShortPercentOfFloat;
  if (typeof primary !== "number" || !Number.isFinite(primary)) {
    return {
      contributed: true,
      fillPercent: approx,
      bulletin:
        `Short interest (FINRA bi-monthly file, settled ${signal.settlementDate}): approx ${approx.toFixed(1)}% of ` +
        `shares outstanding (${signal.shortShares.toLocaleString()} shares short; float unknown — shares outstanding used ` +
        `as the denominator, so the true % of float is at least this high).`
    };
  }
  const threshold = args.disagreementThresholdPp ?? 5;
  const delta = Math.abs(primary - approx);
  if (delta >= threshold) {
    return {
      contributed: true,
      bulletin:
        `Short interest disagreement: ${args.primarySource ?? "primary"} ${primary.toFixed(1)}% (of float) vs ` +
        `FINRA settled ${signal.settlementDate} approx ${approx.toFixed(1)}% (of shares outstanding; basis differs) ` +
        `— ${delta.toFixed(1)}pp apart.`
    };
  }
  return { contributed: false };
}

// ── Refresh ──────────────────────────────────────────────────────────────────

export function isFinraShortInterestRefreshDue(now: number = Date.now()): boolean {
  const lastAttempt = getInternalSetting<string>(ATTEMPT_KEY);
  if (lastAttempt && now - Date.parse(lastAttempt) < retryBackoffMs()) return false;
  const dataset = getFinraShortInterestDataset();
  if (!dataset?.fetchedAt) return true;
  return now - Date.parse(dataset.fetchedAt) >= finraShortInterestTtlMs();
}

async function fetchShortInterestCsv(): Promise<string | null> {
  try {
    return await politeFetchText(BASE, {
      method: "POST",
      body: JSON.stringify({ limit: DEFAULT_ROW_LIMIT, compareResults: false }),
      headers: {
        "user-agent": UA,
        "content-type": "application/json",
        accept: "text/csv,application/csv,text/plain"
      },
      timeoutMs: 30_000
    });
  } catch {
    return null;
  }
}

export async function refreshFinraShortInterest(
  now: number = Date.now(),
  force = false
): Promise<import("./types").WebSourceRefreshResult> {
  if (!force && !isFinraShortInterestRefreshDue(now)) {
    const ds = getFinraShortInterestDataset();
    return {
      id: "finra-short-interest",
      ok: true,
      recordCount: ds?.recordCount ?? 0,
      sources: ds ? ["finra-short-interest"] : [],
      fetchedAt: ds?.fetchedAt ?? "",
      skipped: true
    };
  }
  setInternalSetting(ATTEMPT_KEY, new Date(now).toISOString());

  const text = await fetchShortInterestCsv();
  if (!text) {
    const prior = getFinraShortInterestDataset();
    audit("web_source_refresh", { id: "finra-short-interest", ok: false, recordCount: 0 });
    return {
      id: "finra-short-interest",
      ok: false,
      recordCount: prior?.recordCount ?? 0,
      sources: [],
      fetchedAt: prior?.fetchedAt ?? "",
      warning: "no file available"
    };
  }

  const { rows, settlementDate } = parseFinraShortInterestCsv(text);
  const recordCount = Object.keys(rows).length;
  if (recordCount === 0) {
    audit("web_source_refresh", { id: "finra-short-interest", ok: false, recordCount: 0, warning: "empty parse" });
    return {
      id: "finra-short-interest",
      ok: false,
      recordCount: 0,
      sources: [],
      fetchedAt: getFinraShortInterestDataset()?.fetchedAt ?? "",
      warning: "empty parse"
    };
  }

  const fetchedAt = new Date(now).toISOString();
  const dataset: FinraShortInterestDataset = { rows, settlementDate, fetchedAt, recordCount };
  setInternalSetting(DATASET_KEY, dataset);
  audit("web_source_refresh", { id: "finra-short-interest", ok: true, recordCount, settlementDate });
  return { id: "finra-short-interest", ok: true, recordCount, sources: ["finra-short-interest"], fetchedAt };
}

/** Test helper. */
export function resetFinraShortInterestStateForTests(): void {
  deleteInternalSetting(DATASET_KEY);
  deleteInternalSetting(ATTEMPT_KEY);
}
