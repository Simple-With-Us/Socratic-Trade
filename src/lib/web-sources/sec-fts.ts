// SEC EDGAR full-text search (efts.sec.gov) — symbol-scoped catalyst search (keyless).
//
// EDGAR's full-text search API (LATEST/search-index) indexes every filing document,
// including 8-K press-release exhibits. This module wraps it as a bounded catalyst
// source: recent 8-K hits per symbol (default q="press release", 14-day window,
// first page), resolved to the company's own CIK via the existing ticker-CIK map so
// the search is symbol-precise (entityName prefix-matching is ambiguous — "APPLE"
// also matches Apple Hospitality REIT).
//
// Polite pacing: every request goes through politeFetchText, which applies the shared
// SEC limiter (sec-limiter.ts, 4 req/s + 429 Retry-After handling) and the descriptive
// SEC User-Agent for any .sec.gov URL — the same conventions sec-filings.ts encodes —
// plus a per-symbol 300ms spacing via runRateLimited. Results are cached in the
// settings KV for 6h (EDGAR_FTS_TTL_MS), and the module only ever searches the symbol
// list its caller passes (the active scan pool decides coverage; nothing here sweeps
// the universe).
//
// Integration seam (documented, deliberately NOT wired in this change): the strategy
// prompt consumes retrievedFinancialContext (strategy.ts:7248) — budgeted RAG content
// assembled inside strategy.ts. Folding a live provider into that path changes the
// prompt evidence contract and its coverage receipts; until that landing is reviewed,
// callers use collectEdgarCatalystContext(symbols) directly (bounded, cached) and the
// result type below is shaped to drop into a filings-pack builder later.

import { createHash } from "node:crypto";
import { deleteInternalSetting, getInternalSetting, setInternalSetting } from "../db-settings";
import { loadTickerCikMap } from "./sec8k";
import { politeFetchText, runRateLimited } from "./http";

const DEFAULT_TTL_MS = 6 * 60 * 60_000;
const DEFAULT_WINDOW_DAYS = 14;
/** Upper bound per call so a caller bug cannot sweep the universe. */
const MAX_SYMBOLS_PER_CALL = 25;
const SYMBOL_DELAY_MS = 300;
/** Press-release 8-Ks: the exhibit text of a catalyst filing names its own press release. */
const DEFAULT_QUERY = "press release";

export const EDGAR_FTS_URL = "https://efts.sec.gov/LATEST/search-index";

export interface EdgarFtsHit {
  accession: string;
  form: string;
  fileType?: string;
  fileDate: string;
  cik: string;
  displayNames: string;
  description?: string;
}

export interface EdgarFtsResult {
  symbol: string;
  query: string;
  forms: string[];
  windowDays: number;
  total: number;
  hits: EdgarFtsHit[];
  fetchedAt: string;
  cached: boolean;
}

export function edgarFtsTtlMs(): number {
  const v = Number(process.env.EDGAR_FTS_TTL_MS ?? DEFAULT_TTL_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TTL_MS;
}

// ── Pure helpers (unit-tested against the live response shape) ───────────────

export function buildEdgarFtsUrl(options: {
  q: string;
  ciks?: string[];
  forms?: string[];
  startdt?: string;
  enddt?: string;
}): string {
  const params = new URLSearchParams();
  params.set("q", options.q);
  params.set("dateRange", "custom");
  if (options.startdt) params.set("startdt", options.startdt);
  if (options.enddt) params.set("enddt", options.enddt);
  const forms = (options.forms ?? []).filter(Boolean);
  if (forms.length > 0) params.set("forms", forms.join(","));
  const ciks = (options.ciks ?? []).filter(Boolean);
  if (ciks.length > 0) params.set("ciks", ciks.join(","));
  return `${EDGAR_FTS_URL}?${params.toString()}`;
}

interface RawEdgarFtsHit {
  _id?: unknown;
  _source?: {
    adsh?: unknown;
    form?: unknown;
    file_type?: unknown;
    file_date?: unknown;
    ciks?: unknown;
    display_names?: unknown;
    file_description?: unknown;
  };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : [];
}

/** Parse the live response shape ({"hits":{"total":{"value":N},"hits":[{"_source":{...}}]}}). */
export function parseEdgarFtsResponse(json: unknown): { total: number; hits: EdgarFtsHit[] } {
  const root = (json ?? {}) as { hits?: { total?: { value?: unknown }; hits?: RawEdgarFtsHit[] } };
  const rawHits = Array.isArray(root.hits?.hits) ? root.hits!.hits : [];
  const totalRaw = root.hits?.total?.value;
  const total = typeof totalRaw === "number" && Number.isFinite(totalRaw) ? totalRaw : rawHits.length;
  const hits: EdgarFtsHit[] = [];
  for (const raw of rawHits.slice(0, 25)) {
    const src = raw._source ?? {};
    const accession = str(src.adsh) ?? str(raw._id)?.split(":")[0];
    const form = str(src.form);
    const fileDate = str(src.file_date);
    const cik = strList(src.ciks)[0];
    if (!accession || !form || !fileDate || !cik) continue;
    hits.push({
      accession,
      form,
      fileType: str(src.file_type),
      fileDate: fileDate.slice(0, 10),
      cik,
      displayNames: strList(src.display_names)[0] ?? "",
      description: str(src.file_description)
    });
  }
  return { total, hits };
}

function isoDaysBefore(now: number, days: number): string {
  return new Date(now - days * 24 * 60 * 60_000).toISOString().slice(0, 10);
}

/** Deterministic settings-KV key for one (symbol, query, forms, window) cache entry. */
export function edgarFtsCacheKey(symbol: string, q: string, forms: string[], windowDays: number): string {
  const digest = createHash("sha256").update(`${q}|${forms.join(",")}|${windowDays}`).digest("hex").slice(0, 12);
  return `webSource:edgarFts:${symbol}:${digest}`;
}

function cacheKey(symbol: string, q: string, forms: string[], windowDays: number): string {
  return edgarFtsCacheKey(symbol, q, forms, windowDays);
}

/**
 * Search EDGAR full-text for ONE symbol's recent 8-K press releases (bounded, cached
 * 6h). `now`/fetchText are injectable for tests. Returns undefined when the symbol has
 * no CIK mapping or the request failed — never a fabricated result.
 */
export async function searchEdgarFilingsForSymbol(
  symbol: string,
  options?: {
    q?: string;
    forms?: string[];
    windowDays?: number;
    tickerCik?: Record<string, string>;
    now?: number;
    fetchText?: (url: string) => Promise<string>;
  }
): Promise<EdgarFtsResult | undefined> {
  const sym = symbol.trim().toUpperCase();
  const q = options?.q ?? DEFAULT_QUERY;
  const forms = options?.forms ?? ["8-K"];
  const windowDays = options?.windowDays ?? DEFAULT_WINDOW_DAYS;
  const now = options?.now ?? Date.now();
  if (!sym) return undefined;

  const key = cacheKey(sym, q, forms, windowDays);
  const cached = getInternalSetting<EdgarFtsResult>(key);
  if (cached?.fetchedAt && now - Date.parse(cached.fetchedAt) < edgarFtsTtlMs()) {
    return { ...cached, cached: true };
  }

  const tickerCik = options?.tickerCik ?? (await loadTickerCikMap(now));
  const cik = tickerCik[sym];
  if (!cik) return undefined;

  const url = buildEdgarFtsUrl({ q, ciks: [cik], forms, startdt: isoDaysBefore(now, windowDays), enddt: new Date(now).toISOString().slice(0, 10) });
  let text: string;
  try {
    text = options?.fetchText ? await options.fetchText(url) : await politeFetchText(url, {
      headers: { accept: "application/json" },
      timeoutMs: 12_000
    });
  } catch {
    return cached ? { ...cached, cached: true } : undefined;
  }
  let parsed: { total: number; hits: EdgarFtsHit[] };
  try {
    parsed = parseEdgarFtsResponse(JSON.parse(text));
  } catch {
    return cached ? { ...cached, cached: true } : undefined;
  }
  const result: EdgarFtsResult = {
    symbol: sym,
    query: q,
    forms,
    windowDays,
    total: parsed.total,
    hits: parsed.hits,
    fetchedAt: new Date(now).toISOString(),
    cached: false
  };
  setInternalSetting(key, result);
  return result;
}

/**
 * Catalyst context for a bounded pool of symbols (the caller passes the ACTIVE scan
 * pool; at most MAX_SYMBOLS_PER_CALL symbols are searched per call, spaced politely).
 * Returns entries only for symbols with hits — no fabrication.
 */
export async function collectEdgarCatalystContext(
  symbols: string[],
  options?: {
    q?: string;
    forms?: string[];
    windowDays?: number;
    now?: number;
    tickerCik?: Record<string, string>;
    fetchText?: (url: string) => Promise<string>;
  }
): Promise<Record<string, EdgarFtsResult>> {
  const now = options?.now ?? Date.now();
  const pool = symbols.map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, MAX_SYMBOLS_PER_CALL);
  const out: Record<string, EdgarFtsResult> = {};
  if (pool.length === 0) return out;
  const tickerCik = options?.tickerCik ?? (await loadTickerCikMap(now));
  await runRateLimited(pool, SYMBOL_DELAY_MS, async (symbol) => {
    const result = await searchEdgarFilingsForSymbol(symbol, {
      q: options?.q,
      forms: options?.forms,
      windowDays: options?.windowDays,
      now,
      tickerCik,
      fetchText: options?.fetchText
    });
    if (result && result.hits.length > 0) out[symbol] = result;
  });
  return out;
}

/** Test helper: drop the cache entry for the exact (symbol, q, forms, window). */
export function resetEdgarFtsCacheForTests(symbol: string, q = DEFAULT_QUERY, forms: string[] = ["8-K"], windowDays = DEFAULT_WINDOW_DAYS): void {
  deleteInternalSetting(edgarFtsCacheKey(symbol, q, forms, windowDays));
}
