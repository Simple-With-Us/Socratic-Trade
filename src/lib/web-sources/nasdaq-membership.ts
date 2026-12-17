// NasdaqTrader listing-file membership + delisting markers (daily, keyless).
//
// nasdaq-universe-fallback.ts uses the NasdaqTrader symbol directories only as an
// EMERGENCY universe fallback; nothing refreshes membership daily, so a delisting
// or a symbol change surfaces only as a silent screener miss (data-cascade item 9).
// This connector pulls both official directories every day, keeps the durable
// membership map with each row's listing metadata (market category, financial
// status, ETF flag, test issue), and computes DELISTING MARKERS: symbols present
// in the previous membership but absent from the fresh files, with the date the
// removal was observed. Never fabricates: a failed fetch keeps the prior dataset.

import { audit, deleteInternalSetting, getInternalSetting, setInternalSetting } from "../db";
import { normalizeSymbol } from "../money";
import { retryBackoffMs } from "./congress";
import { politeFetchText, BROWSER_UA } from "./http";
import { NASDAQ_LISTED_URL, OTHER_LISTED_URL } from "../nasdaq-universe-fallback";

const DATASET_KEY = "webSource:nasdaqMembership:dataset";
const ATTEMPT_KEY = "webSource:nasdaqMembership:lastAttempt";
const DEFAULT_TTL_MS = 24 * 60 * 60_000; // daily
/** Bounded delisting-marker tail so the dataset row stays small. */
const MAX_DELISTED_MARKERS = 500;
const UA = `${BROWSER_UA} (contact: admin@localhost)`;

export type NasdaqListingSource = "nasdaqlisted" | "otherlisted";

export interface NasdaqMembershipRow {
  name: string;
  source: NasdaqListingSource;
  /** nasdaqlisted Market Category / otherlisted Exchange code (N, Q, A, P, Z, V...). */
  marketOrExchange?: string;
  /** nasdaqlisted Financial Status (D=deficient, Q=bankrupt, ...); empty when normal. */
  financialStatus?: string;
  etf?: boolean;
  testIssue: boolean;
}

export interface NasdaqDelistingMarker {
  symbol: string;
  /** ISO date the symbol was observed missing from the listing files. */
  observedAt: string;
  /** Listing metadata from the last membership where it appeared. */
  lastKnown: NasdaqMembershipRow;
}

export interface NasdaqMembershipDataset {
  members: Record<string, NasdaqMembershipRow>;
  /** "File Creation Time" footer of the listing files (the exchange's own stamp). */
  fileCreationTime?: string;
  delisted: NasdaqDelistingMarker[];
  fetchedAt: string;
  recordCount: number;
}

export function nasdaqMembershipTtlMs(): number {
  const v = Number(process.env.WEB_SOURCE_NASDAQ_MEMBERSHIP_TTL_MS ?? DEFAULT_TTL_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TTL_MS;
}

export function getNasdaqMembershipDataset(): NasdaqMembershipDataset | undefined {
  return getInternalSetting<NasdaqMembershipDataset>(DATASET_KEY);
}

// ── Pure parser (unit-tested against the real file shape) ────────────────────

function truthyFlag(raw: string | undefined): boolean {
  return (raw ?? "").trim().toUpperCase() === "Y";
}

/**
 * Parse one NasdaqTrader pipe-delimited directory file. Real shapes:
 *   nasdaqlisted:  Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares
 *   otherlisted:   Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol
 * The trailing "File Creation Time|MM/DD/YYYY HH:MM" footer is captured, not parsed as a row.
 */
export function parseNasdaqMembershipFile(
  text: string,
  source: NasdaqListingSource
): { rows: Record<string, NasdaqMembershipRow>; fileCreationTime?: string } {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) return { rows: {} };
  const header = lines[0].split("|").map((cell) => cell.trim());
  const idx = (name: string): number => header.indexOf(name);
  const colSymbol = idx("Symbol");
  const colName = idx("Security Name");
  const colMarket = source === "nasdaqlisted" ? idx("Market Category") : idx("Exchange");
  const colTest = idx("Test Issue");
  const colFinancial = source === "nasdaqlisted" ? idx("Financial Status") : -1;
  const colEtf = idx("ETF");
  if (colSymbol < 0 || colName < 0) return { rows: {} };

  const rows: Record<string, NasdaqMembershipRow> = {};
  let fileCreationTime: string | undefined;
  for (const line of lines.slice(1)) {
    if (line.startsWith("File Creation Time")) {
      fileCreationTime = (line.split("|")[1] ?? "").trim() || undefined;
      continue;
    }
    const cells = line.split("|");
    const symbol = normalizeSymbol(cells[colSymbol] ?? "");
    if (!symbol) continue;
    const testIssue = truthyFlag(colTest >= 0 ? cells[colTest] : undefined);
    // Test issues never join the membership map (matches the fallback universe rule).
    if (testIssue) continue;
    const row: NasdaqMembershipRow = {
      name: (colName >= 0 ? (cells[colName] ?? "") : "").trim(),
      source,
      testIssue
    };
    const marketOrExchange = (colMarket >= 0 ? (cells[colMarket] ?? "") : "").trim();
    if (marketOrExchange) row.marketOrExchange = marketOrExchange;
    const financialStatus = (colFinancial >= 0 ? (cells[colFinancial] ?? "") : "").trim().toUpperCase();
    if (financialStatus && financialStatus !== "N") row.financialStatus = financialStatus;
    if (colEtf >= 0) row.etf = truthyFlag(cells[colEtf]);
    rows[symbol] = row;
  }
  return { rows, fileCreationTime };
}

/**
 * Diff the fresh membership against the prior one: symbols that disappeared get a
 * delisting marker (bounded, newest first, one row per symbol). A symbol absent
 * from BOTH maps is not a delisting.
 */
export function diffNasdaqMembership(
  prior: Record<string, NasdaqMembershipRow> | undefined,
  fresh: Record<string, NasdaqMembershipRow>,
  observedAt: string,
  priorDelisted: NasdaqDelistingMarker[] = []
): NasdaqDelistingMarker[] {
  const markers = new Map<string, NasdaqDelistingMarker>();
  // Keep prior markers so a one-day listing-file glitch does not erase history;
  // a re-listed symbol's marker is retired below.
  for (const marker of priorDelisted) {
    if (!fresh[marker.symbol]) markers.set(marker.symbol, marker);
  }
  if (prior) {
    for (const [symbol, row] of Object.entries(prior)) {
      if (fresh[symbol]) continue; // still listed (or re-listed: marker retired above)
      if (markers.has(symbol)) continue; // already marked earlier
      markers.set(symbol, { symbol, observedAt, lastKnown: row });
    }
  }
  const out = [...markers.values()].sort((a, b) => (a.observedAt < b.observedAt ? 1 : a.observedAt > b.observedAt ? -1 : 0));
  return out.slice(0, MAX_DELISTED_MARKERS);
}

/** Delisting markers observed within the trailing `days` (default 30). */
export function getRecentlyDelistedSymbols(now: number = Date.now(), days = 30): NasdaqDelistingMarker[] {
  const dataset = getNasdaqMembershipDataset();
  if (!dataset?.delisted?.length) return [];
  const cutoff = now - days * 24 * 60 * 60_000;
  return dataset.delisted.filter((m) => {
    const ts = Date.parse(m.observedAt);
    return Number.isFinite(ts) && ts >= cutoff;
  });
}

// ── Refresh ──────────────────────────────────────────────────────────────────

export function isNasdaqMembershipRefreshDue(now: number = Date.now()): boolean {
  const lastAttempt = getInternalSetting<string>(ATTEMPT_KEY);
  if (lastAttempt && now - Date.parse(lastAttempt) < retryBackoffMs()) return false;
  const dataset = getNasdaqMembershipDataset();
  if (!dataset?.fetchedAt) return true;
  return now - Date.parse(dataset.fetchedAt) >= nasdaqMembershipTtlMs();
}

async function fetchListingFile(url: string): Promise<string | null> {
  try {
    return await politeFetchText(url, { headers: { "user-agent": UA, accept: "text/plain,*/*" }, timeoutMs: 15_000 });
  } catch {
    return null;
  }
}

export async function refreshNasdaqMembership(
  now: number = Date.now(),
  force = false
): Promise<import("./types").WebSourceRefreshResult> {
  if (!force && !isNasdaqMembershipRefreshDue(now)) {
    const ds = getNasdaqMembershipDataset();
    return {
      id: "nasdaq-membership",
      ok: true,
      recordCount: ds?.recordCount ?? 0,
      sources: ds ? ["nasdaqtrader"] : [],
      fetchedAt: ds?.fetchedAt ?? "",
      skipped: true
    };
  }
  setInternalSetting(ATTEMPT_KEY, new Date(now).toISOString());

  const [nasdaqText, otherText] = await Promise.all([fetchListingFile(NASDAQ_LISTED_URL), fetchListingFile(OTHER_LISTED_URL)]);
  const nasdaqParsed = nasdaqText ? parseNasdaqMembershipFile(nasdaqText, "nasdaqlisted") : { rows: {} as Record<string, NasdaqMembershipRow> };
  const otherParsed = otherText ? parseNasdaqMembershipFile(otherText, "otherlisted") : { rows: {} as Record<string, NasdaqMembershipRow> };
  const members: Record<string, NasdaqMembershipRow> = { ...otherParsed.rows, ...nasdaqParsed.rows };
  const recordCount = Object.keys(members).length;
  if (recordCount === 0) {
    // Both files failed: keep the prior dataset untouched (never wipe membership on an outage).
    const prior = getNasdaqMembershipDataset();
    audit("web_source_refresh", { id: "nasdaq-membership", ok: false, recordCount: 0 });
    return {
      id: "nasdaq-membership",
      ok: false,
      recordCount: prior?.recordCount ?? 0,
      sources: [],
      fetchedAt: prior?.fetchedAt ?? "",
      warning: "listing files unavailable"
    };
  }

  const prior = getNasdaqMembershipDataset();
  const fetchedAt = new Date(now).toISOString();
  const dataset: NasdaqMembershipDataset = {
    members,
    fileCreationTime: nasdaqParsed.fileCreationTime ?? otherParsed.fileCreationTime,
    delisted: diffNasdaqMembership(prior?.members, members, fetchedAt.slice(0, 10), prior?.delisted ?? []),
    fetchedAt,
    recordCount
  };
  setInternalSetting(DATASET_KEY, dataset);
  audit("web_source_refresh", {
    id: "nasdaq-membership",
    ok: true,
    recordCount,
    delistedNew: dataset.delisted.filter((m) => m.observedAt === fetchedAt.slice(0, 10)).length
  });
  return { id: "nasdaq-membership", ok: true, recordCount, sources: ["nasdaqtrader"], fetchedAt };
}

/** Test helper. */
export function resetNasdaqMembershipStateForTests(): void {
  deleteInternalSetting(DATASET_KEY);
  deleteInternalSetting(ATTEMPT_KEY);
}
