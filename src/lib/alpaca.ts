import {
  createAlpacaBrokerSdk,
  type LegacyAlpacaRestClient
} from "./alpaca-sdk-legacy-client";
import crypto from "crypto";
import type {
  AccountCapabilities,
  BrokerageAccount,
  BrokerQuote,
  EquityOrder,
  EquityPosition,
  ExecutedOrder,
  MarketHours,
  OrderSide,
  OrderType,
  Portfolio,
  ReviewedOrder,
  TimeInForce,
  BrokerGateway,
  EquityOrderInput,
  GetEquityOrdersOptions,
  OptionPosition,
  OrderCapabilityProbeResult
} from "./types";
import {
  assertOptionOrderInput,
  optionIntentToBrokerSide,
  parseOccSymbol,
  type OptionOrderInput
} from "./option-orders";
import { OrderValidationError } from "./types";
import { z } from "zod";
import { fromAlpacaSymbol, normalizeSymbol, roundAlpacaPrice, toAlpacaSymbol } from "./money";
import {
  ALPACA_PAPER_DELAY_TOLERANCE_SEC,
  ALPACA_PAPER_DELAYED_FEED,
  ALPACA_PAPER_EXPECTED_DELAY_SEC,
  isAlpacaPaperAccount
} from "./alpaca-paper-quotes";
import { mergeAccountCapabilities } from "./venue-contract";
import { normalizeVenueOrder } from "./venue-normalization";

/**
 * Pure resolution matrix for Alpaca time-in-force (Codex review, item 10). Alpaca rejects a
 * GTC order carrying a fractional share quantity, a notional (dollar) amount, or placed in the
 * extended-hours session — all require `time_in_force="day"` (docs.alpaca.markets). Bracket orders also require "day" for an
 * unrelated reason (native OCO leg support), so they always resolve to "day" but are NOT
 * counted as this item's normalization (bracket is the bracket path's own pre-existing reason).
 *
 * The integration side calls this once per order path (REST, MCP, native trailing) so the
 * three call sites can't disagree, then audits `alpaca_tif_normalized_to_day` when
 * `normalized === true` (the caller's intent was overridden).
 */
export function resolveAlpacaTimeInForce(input: {
  requestedTimeInForce: TimeInForce;
  isBracket: boolean;
  quantity?: number;
  notional?: number;
  extendedHours?: boolean;
}): { timeInForce: TimeInForce | "day"; normalized: boolean; reason?: "fractional_quantity" | "notional" | "extended_hours" } {
  const { requestedTimeInForce, isBracket, quantity, notional, extendedHours } = input;
  const isFractionalQty = quantity != null && !Number.isInteger(quantity);
  const isNotional = notional != null && notional > 0;
  // Extended-hours orders are day-only on Alpaca, like fractional/notional — a "gtc" would 422.
  const isExtendedHours = extendedHours === true;

  // Bracket forces day for its own pre-existing reason — don't double-flag as our normalization.
  if (isBracket) {
    return { timeInForce: "day", normalized: false };
  }

  // Whole-share, no notional, regular-hours, gtc: pass through unchanged — Alpaca accepts GTC whole-share orders.
  if (!isFractionalQty && !isNotional && !isExtendedHours && requestedTimeInForce === "gtc") {
    return { timeInForce: "gtc", normalized: false };
  }

  // Whole-share, no notional, regular-hours, gfd: Alpaca's docs treat gfd equivalent to day for the same trading
  // session. Sending "gfd" is redundant — the broker normalizes to "day" anyway. We mirror that
  // locally so the wire field is canonical "day" (matches what the broker will accept).
  if (!isFractionalQty && !isNotional && !isExtendedHours && requestedTimeInForce === "gfd") {
    return { timeInForce: "day", normalized: false };
  }

  // Fractional, notional, or extended-hours: only "gtc" is overridden (flag normalized=true
  // so the override is observable). gfd already resolves to day via Alpaca's own rules; we mirror
  // that and do NOT claim it was our normalization — the caller never asked for gtc so we
  // shouldn't claim a gtc->day override.
  if (requestedTimeInForce === "gtc") {
    return {
      timeInForce: "day",
      normalized: true,
      reason: isExtendedHours ? "extended_hours" : (isFractionalQty ? "fractional_quantity" : "notional")
    };
  }
  return { timeInForce: "day", normalized: false };
}
import { toBrokerSide, isRejectedOrCanceledState } from "./broker-side";
import { audit, getActiveConnectedAccount, getConnectedAccount, resolveApiKey } from "./db";
import { logApiHealth } from "./db-health";
import { providerObservationIso, selectObservedQuotePrice } from "./quote-observation";
import { isAbortOrTimeoutError, isTransientNetworkError } from "./network-errors";
import { SESSION_CLOSE_PROVIDER } from "./quote-delayed-fallback";
import {
  ALPACA_MCP_FETCH_MS,
  alpacaAccountReadBudgetMs,
  awaitWithFirstCallRetry,
  ALPACA_BROKER_IO_DEADLINE_MS,
  isDeadlineTimeoutError,
  BROKER_ORDER_PAGE_CAP,
  EQUITY_QUOTES_MS,
  equityOrdersDefaultSinceIso,
  rejectIfAborted,
  withDeadline
} from "./inflight-deadline";

/**
 * Fill in a usable price for any symbol the broker didn't quote (>0). Alpaca's latest-quote feed
 * returns 0/empty bid-ask outside market hours and on the free IEX tier, which used to leave the chat
 * with no price and the pre-trade review with a MAX_SAFE_INTEGER "can't size it" sentinel (so even a
 * 0.5-share order tripped every cap). A recent daily close (keyless Yahoo, works anytime) is a fine
 * sizing/notional anchor and lets the assistant answer price questions. Exported for testing.
 */
export async function fillMissingQuotesWithClose(
  quotes: Record<string, BrokerQuote>,
  symbols: string[],
  getFallback: (symbol: string) => Promise<{ price: number; asOf?: string } | undefined>
): Promise<Record<string, BrokerQuote>> {
  const missing = symbols.filter((s) => {
    const q = quotes[s];
    return !(q && typeof q.price === "number" && q.price > 0);
  });
  await Promise.all(
    missing.map(async (symbol) => {
      const fb = await getFallback(symbol).catch(() => undefined);
      if (fb && Number.isFinite(fb.price) && fb.price > 0) {
        quotes[symbol] = {
          symbol,
          price: fb.price,
          asOf: fb.asOf,
          provider: SESSION_CLOSE_PROVIDER,
          fetchedAt: new Date().toISOString()
        };
      }
    })
  );
  return quotes;
}

export function getAlpacaGateway(userId: string = "local", connectedAccountId?: string): BrokerGateway {
  return new AlpacaBrokerGateway(userId, connectedAccountId);
}

/** In-process throttle for order-capability probes. */
type AlpacaProbeCacheEntry = {
  at: number;
  ok: boolean;
  reason?: string;
  transientFailure?: OrderCapabilityProbeResult["transientFailure"];
};
// Pinned on globalThis so separate Next.js bundle copies share one throttle and cannot each probe.
declare global {
  var __stAlpacaProbeCache: Map<string, AlpacaProbeCacheEntry> | undefined;
}
const alpacaProbeCache = (globalThis.__stAlpacaProbeCache ??= new Map<string, AlpacaProbeCacheEntry>());
const ALPACA_PROBE_TTL_MS = 2 * 60_000;

/**
 * Dashboard and strategy both call getAccounts + getPortfolio in Promise.all, and each
 * hits Alpaca getAccount().  Two live-account round-trips routinely blow the dashboard's
 * 6s getAccounts deadline (Roth IRA recoverable_issue storm 2026-08-18) even though the
 * second call is the same account.  Collapse in-flight duplicates and reuse a short TTL
 * so one load / one strategy run pays for one GET /v2/account.
 */
type AlpacaAccountReadState = {
  requestStarts: WeakMap<object, string>;
  cache: Map<string, { at: number; account: unknown }>;
  inflight: Map<string, Promise<unknown>>;
};
declare global {
  var __stAlpacaAccountReads: AlpacaAccountReadState | undefined;
}
// One lifecycle for account objects, joins and their producer proof across route bundles.
const alpacaAccountReads = (globalThis.__stAlpacaAccountReads ??= {
  requestStarts: new WeakMap<object, string>(),
  cache: new Map<string, { at: number; account: unknown }>(),
  inflight: new Map<string, Promise<unknown>>()
});
const ALPACA_ACCOUNT_TTL_MS = 15_000;

export function resetAlpacaAccountCacheForTests(): void {
  alpacaAccountReads.cache.clear();
  alpacaAccountReads.requestStarts = new WeakMap<object, string>();
  alpacaAccountReads.inflight.clear();
  alpacaProbeCache.clear();
}

/** Expected Alpaca trading host for an environment. */
export function alpacaExpectedHost(environment: string | undefined): string {
  return environment === "live" ? "api.alpaca.markets" : "paper-api.alpaca.markets";
}

/**
 * Resolve the REST baseUrl for a stored connected account, mirroring Tradier:
 * `environment` is the venue authority. A stored baseUrl is honored only when
 * its host matches that environment; a mismatched or unparseable value is
 * ignored (undefined lets the SDK derive the host from the paper flag) so a
 * paper key can never be sent to the live host, or vice versa.
 */
export function resolveAlpacaRestBaseUrl(input: {
  environment?: string;
  storedBaseUrl?: string;
}): string | undefined {
  const stored = input.storedBaseUrl?.trim();
  if (!stored) return undefined;
  let host: string | undefined;
  try {
    host = new URL(stored).host.toLowerCase();
  } catch {
    return undefined;
  }
  if (host !== alpacaExpectedHost(input.environment)) return undefined;
  let baseUrl = stored.replace(/\/+$/, "");
  if (baseUrl.toLowerCase().endsWith("/v2")) baseUrl = baseUrl.slice(0, -3);
  return baseUrl;
}

/** Non-reversible credential fingerprint for cache keys. Never the secret itself. */
export function alpacaCredentialFingerprint(keyId: string, secretKey: string): string {
  if (!keyId) return "none";
  return crypto.createHash("sha256").update(`${keyId}:${secretKey}`).digest("hex").slice(0, 16);
}

// Re-exported for existing callers/tests that import symbol conversion from this module — the
// canonical definitions now live in ./money alongside normalizeSymbol so data-providers.ts and
// the Alpaca stream workers can share them without importing this (much heavier) gateway module.
export { toAlpacaSymbol, fromAlpacaSymbol };

export function parseAlpacaOptionsLevel(account: Record<string, unknown>): AccountCapabilities["optionsLevel"] {
  const raw = account.options_approved_level ?? account.options_trading_level ?? account.optionsApprovedLevel;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 4) return undefined;
  return n as AccountCapabilities["optionsLevel"];
}

export function classifyAlpacaAccountType(account: Record<string, unknown>): AccountCapabilities["accountType"] {
  const rawType = String(account.account_type ?? account.accountType ?? "").toLowerCase();
  const rawSubType = String(account.account_sub_type ?? account.account_subtype ?? account.accountSubType ?? "").toLowerCase();
  const combined = `${rawType} ${rawSubType}`;
  if (combined.includes("roth")) return "roth_ira";
  if (combined.includes("traditional") || combined.includes("trad") || combined.includes("ira")) return "traditional_ira";
  return "brokerage";
}

/**
 * Estimate an order's notional for the pre-trade review. NEVER fabricates a price:
 * a wrong notional corrupts the value persisted to `trade_proposals` and the daily
 * cap accounting (a fabricated $100 made a $50k buy count as $10k). Prefers explicit
 * order prices, then the live quote; if none is available and there's no dollar
 * amount, an un-sizable OPENING order is reported as over-cap so it is blocked.
 *
 * Side matters. The over-cap sentinel is ONLY valid for opening orders (buy/short) —
 * for those, "no price" means "can't size it, so don't let it through". For an EXIT
 * (sell/cover) the sentinel is actively harmful: exits are never notional-capped, and a
 * MAX_SAFE_INTEGER value corrupts the persisted/displayed notional AND the gross/net
 * exposure projection (a 1-share sell looked like a ~$9 quadrillion short and tripped the
 * net-exposure cap, blocking a risk-reducing exit). So for exits we fall back to the
 * captured entry anchor (`referencePrice`) and, failing that, report 0 — the exit still
 * executes and exposure caps correctly exempt it.
 */
export function estimateReviewNotional(
  input: { side?: OrderSide; dollarAmount?: number; quantity?: number; limitPrice?: number; stopPrice?: number; referencePrice?: number },
  quotePrice: number | undefined
): { estimatedNotional: number; alerts: string[] } {
  if (input.dollarAmount != null) {
    return { estimatedNotional: input.dollarAmount, alerts: [] };
  }
  const isExit = input.side === "sell" || input.side === "cover";
  // Live quote / explicit order price for either side; for an exit, also fall back to the entry anchor
  // so a missing live quote doesn't corrupt the notional (exits aren't capped, so an approximation is fine).
  const estPrice =
    input.limitPrice ??
    input.stopPrice ??
    (quotePrice && quotePrice > 0 ? quotePrice : undefined) ??
    (isExit && input.referencePrice && input.referencePrice > 0 ? input.referencePrice : undefined);
  if (estPrice != null && estPrice > 0) {
    return { estimatedNotional: (input.quantity ?? 0) * estPrice, alerts: [] };
  }
  if (isExit) {
    // Never use the over-cap sentinel for an exit — exits are exempt from notional caps, and a giant value
    // would corrupt the displayed notional and the net/gross exposure projection. 0 is safe and won't block.
    return {
      estimatedNotional: 0,
      alerts: ["Price unavailable — exit notional could not be estimated; exits are not notional-capped, so this does not block the order."],
    };
  }
  return {
    estimatedNotional: Number.MAX_SAFE_INTEGER,
    alerts: ["Price unavailable — notional could not be estimated; treating as over-cap (set a limit/stop price or dollar amount)."],
  };
}



/** Alpaca's wire word for a stop-market is `stop`.  Keep `stop_limit` and everything else as-is. */
export function mapAlpacaOrderTypeWrite(type: OrderType | string): string {
  return type === "stop_market" ? "stop" : String(type);
}

export type McpCallMode = "read" | "write";

/**
 * MCP place/cancel timed out or otherwise failed after the sidecar may already have
 * forwarded the write.  REST-falling-back would be a second send.
 */
export class AlpacaMcpWriteAmbiguousError extends Error {
  readonly code = "ALPACA_MCP_WRITE_AMBIGUOUS" as const;
  constructor(toolName: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Alpaca MCP ${toolName} failed ambiguously; REST write fallback skipped to avoid a double-submit. ${detail}`,
      cause instanceof Error ? { cause } : undefined
    );
    this.name = "AlpacaMcpWriteAmbiguousError";
  }
}

/**
 * REST-fallback is safe for a WRITE only when the sidecar never dispatched the tool
 * (unknown tool / method-not-found / 4xx before send).  Timeouts, aborts, 5xx, 408/409/429,
 * and network errors are ambiguous — the order may already exist at Alpaca.
 */
export function mcpWriteFailureAllowsRestFallback(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const lower = text.toLowerCase();
  if (
    /-32601\b/.test(lower) ||
    /method not found/.test(lower) ||
    /unknown tool/.test(lower) ||
    /tool not found/.test(lower) ||
    /not implemented/.test(lower)
  ) {
    return true;
  }
  const http = text.match(/alpaca mcp http (\d{3})/i);
  if (http) {
    const status = Number(http[1]);
    return status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 501;
  }
  return false;
}

class AlpacaBrokerGateway implements BrokerGateway {
  // Default getEquityOrders returns open orders plus terminal orders inside a bounded window.
  readonly ordersListIncludesTerminal = true;
  private alpaca: LegacyAlpacaRestClient;
  private label: string;
  private isMcp: boolean;
  private mcpUrl?: string;
  // Credential lane for health logging: a per-user connected account resolves to "user",
  // the operator env fallback (local only, no stored account) to "env".
  private keySource: string;
  /** Stable per-credential cache key.  Never includes the secret. */
  private accountCacheKey: string;
  private credentialFingerprint: string;
  private hasRestKeys: boolean;
  /**
   * Connected-account identity for the quote tape.  Alpaca PAPER trades on
   * Alpaca's `delayed_sip` feed (expected ~900s delay); every other account
   * keeps the broker's default feed.  ACCOUNT SCOPED — the connected account
   * row decides, never a process-global env var.
   */
  private connectedAccountBroker?: string;
  private connectedAccountEnvironment?: string;

  constructor(private userId: string, connectedAccountId?: string) {
    const targeted = connectedAccountId ? getConnectedAccount(connectedAccountId, userId) : undefined;
    const activeAccount = getActiveConnectedAccount(userId);
    const brokerAccount = targeted ?? activeAccount;
    const accountKeys =
      brokerAccount?.broker === "alpaca" || brokerAccount?.broker === "alpaca-mcp"
        ? brokerAccount
        : undefined;
    this.keySource = accountKeys ? "user" : "env";
    this.connectedAccountBroker = accountKeys?.broker;
    this.connectedAccountEnvironment = accountKeys?.environment;
    this.credentialFingerprint = alpacaCredentialFingerprint(
      accountKeys?.apiKey?.trim() || "",
      accountKeys?.apiSecret?.trim() || ""
    );
    this.accountCacheKey = `${userId}|${accountKeys?.id ?? connectedAccountId ?? "env"}|${accountKeys?.environment ?? "paper"}|${this.credentialFingerprint}`;
    this.isMcp = brokerAccount?.broker === "alpaca-mcp";
    this.label = accountKeys?.label || (accountKeys?.environment === "live" ? "Alpaca Brokerage" : "Alpaca Paper");
    // A connected-account key (per-user account data) wins. If an Alpaca account is explicitly
    // selected, never fall back to generic/operator Alpaca keys: those can belong to a different
    // account and surface as a misleading "Account Mismatch" instead of the real credential problem.
    // SECURITY: route through resolveApiKey so the env fallback is operator-only (alpaca keys are
    // a per-user-only tier). A non-`local` user with no stored key gets "" → broker construction
    // fails loudly instead of silently trading on the operator's Alpaca account via process.env.
    const keyId = accountKeys?.apiKey?.trim() || (!accountKeys ? resolveApiKey("alpaca_paper_api_key", userId) || "" : "");
    const secretKey = accountKeys?.apiSecret?.trim() || (!accountKeys ? resolveApiKey("alpaca_paper_secret_key", userId) || "" : "");
    this.hasRestKeys = !!keyId;
    // Recompute with the resolved credentials (covers the operator env fallback).
    this.credentialFingerprint = alpacaCredentialFingerprint(keyId, secretKey);
    this.accountCacheKey = `${userId}|${accountKeys?.id ?? connectedAccountId ?? "env"}|${accountKeys?.environment ?? "paper"}|${this.credentialFingerprint}`;

    let baseUrl = accountKeys?.baseUrl?.trim();
    if (this.isMcp) {
      this.mcpUrl = baseUrl || undefined;
    }

    if (accountKeys && !this.isMcp && !keyId) {
      throw new Error(
        `Alpaca credentials are missing for ${this.label}. Open Connections and re-save the API key.`
      );
    }
    if (accountKeys && this.isMcp && !this.mcpUrl && !keyId) {
      throw new Error(
        `Alpaca MCP credentials are missing for ${this.label}. Open Connections and re-save the MCP endpoint or API key.`
      );
    }
    // Alpaca API keys are a key-ID + secret pair. A key ID alone was previously
    // sent as an OAuth access token, which 401s every run with an opaque auth
    // failure. Fail at construction with the actionable cause instead. MCP
    // accounts are exempt: their key may be a genuine OAuth/bearer token.
    if (!this.isMcp && keyId && !secretKey) {
      throw new Error(
        `Alpaca API secret is missing for ${this.label}. Open Connections and re-save both the API key ID and the secret key.`
      );
    }

    if (!this.isMcp) {
      baseUrl = resolveAlpacaRestBaseUrl({
        environment: accountKeys?.environment,
        storedBaseUrl: baseUrl
      });
    }

    const legacyOpts = {
      paper: accountKeys?.environment !== "live",
      keyId: keyId && secretKey ? keyId : undefined,
      secretKey: keyId && secretKey ? secretKey : undefined,
      oauth: this.isMcp && keyId && !secretKey ? keyId : undefined,
      baseUrl: baseUrl && !this.isMcp ? baseUrl : undefined
    };

    this.alpaca = createAlpacaBrokerSdk(legacyOpts);
  }

  // Wrap a raw Alpaca SDK call so the admin connections-health page can show whether the
  // broker gateway itself is reachable ("alpaca-broker"), distinct from the market-data
  // enrichment services. logApiHealth already swallows its own errors, but the timing/log
  // is still wrapped so a health-logging failure can never affect the real broker call.
  // The Alpaca SDK ships no types, so this.alpaca.* calls are already `any`; a constrained
  // generic here would collapse those returns to `unknown` at every call site.
  //
  // `signal` is supplied ONLY by idempotent read paths (getAccount / getPositions /
  // getOrders / getLatestQuotes), which route through awaitWithFirstCallRetry.  It fires when
  // that wrapper has stopped waiting on this attempt — the loser of the first/retry race, or
  // both attempts once the combined budget expires.  Order placement, cancel, and replace
  // deliberately pass no signal, so they can never be abandoned mid-flight (see #2960/#2962).
  private async trackHealth(
    fn: () => Promise<any>,
    opts?: { deadlineMs?: number; retryTransient?: boolean; signal?: AbortSignal }
  ): Promise<any> {
    const start = Date.now();
    // Reads may retry a dead keep-alive socket. createOrder must not: if Alpaca
    // accepted the first POST and the response socket died, a retry with the
    // same client_order_id returns HTTP 409, which the placement catch treated
    // as rejected_by_broker and hid the live order.
    const attempts = opts?.retryTransient === false ? 1 : 2;
    let lastErr: unknown;
    const runOnce = () => {
      const call = rejectIfAborted(fn(), opts?.signal);
      return opts?.deadlineMs != null
        ? withDeadline(call, opts.deadlineMs, "Alpaca broker call timed out")
        : call;
    };
    for (let attempt = 0; attempt < attempts; attempt++) {
      // The abort can also land during the backoff sleep below — re-check so a cancelled
      // read never opens a second connection.
      if (attempt > 0 && opts?.signal?.aborted) throw lastErr;
      try {
        const result = await runOnce();
        logApiHealth({ service: "alpaca-broker", ok: true, latencyMs: Date.now() - start, keySource: this.keySource, userId: this.userId });
        return result;
      } catch (err) {
        lastErr = err;
        // This attempt was abandoned by our own deadline, not by Alpaca.  Do not spend a
        // fresh connection on work nobody is waiting for, and do not write a broker-failure
        // health row: that row feeds the consecutive-failure streak that auto-halts autonomy,
        // so a slow-but-healthy broker would look like an outage.
        if (opts?.signal?.aborted) throw err;
        // Alpaca's keep-alive pool reuses a socket the origin already closed
        // (UND_ERR_SOCKET / "other side closed").  One retry on a fresh
        // connection recovers the quote/account read; the first miss is not
        // logged so a recovered blip cannot feed the consecutive-failure streak.
        if (attempt + 1 < attempts && isTransientNetworkError(err)) {
          await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
          continue;
        }
        logApiHealth({
          service: "alpaca-broker",
          ok: false,
          latencyMs: Date.now() - start,
          errorText: err instanceof Error ? err.message : String(err),
          keySource: this.keySource,
          userId: this.userId
        });
        throw err;
      }
    }
    throw lastErr;
  }

  /** Account GET used by getAccounts / getPortfolio.  First wait is above the
   *  live alpaca-broker max (14s).  One fresh retry if that call stays pending.
   *  A thrown credential / 401 is not retried here — trackHealth already retries
   *  UND_ERR_SOCKET. */
  private async readAccount(): Promise<any> {
    const { firstMs, retryMs } = alpacaAccountReadBudgetMs();
    return awaitWithFirstCallRetry(
      ({ signal }) => this.trackHealth(() => this.alpaca.getAccount(), { signal }),
      {
        firstMs,
        retryMs,
        onFinalTimeout: () => {
          throw new Error(`Timed out waiting for alpaca.getAccount after ${firstMs}+${retryMs}ms.`);
        }
      }
    );
  }

  private getAccountCached(): Promise<any> {
    const key = this.accountCacheKey;
    const hit = alpacaAccountReads.cache.get(key);
    if (hit && Date.now() - hit.at < ALPACA_ACCOUNT_TTL_MS) {
      return Promise.resolve(hit.account);
    }
    const pending = alpacaAccountReads.inflight.get(key);
    if (pending) return pending;
    const cashRequestStartedAt = new Date().toISOString();
    const requestStarts = alpacaAccountReads.requestStarts;
    const request = this.readAccount()
      .then((account) => {
        // A test reset swaps this identity; an older request cannot populate the new generation.
        if (requestStarts !== alpacaAccountReads.requestStarts) return account;
        if (account && typeof account === "object" && !alpacaAccountReads.requestStarts.has(account)) {
          alpacaAccountReads.requestStarts.set(account, cashRequestStartedAt);
        }
        alpacaAccountReads.cache.set(key, { at: Date.now(), account });
        return account;
      })
      .finally(() => {
        if (alpacaAccountReads.inflight.get(key) === request) alpacaAccountReads.inflight.delete(key);
      });
    alpacaAccountReads.inflight.set(key, request);
    return request;
  }

  private async callMcp<T>(
    toolName: string,
    args: Record<string, unknown>,
    fallbackFn: () => Promise<T>,
    opts?: { mode?: McpCallMode; reconcile?: () => Promise<T | undefined> }
  ): Promise<T> {
    if (!this.isMcp || !this.mcpUrl) {
      return fallbackFn();
    }
    const mode: McpCallMode = opts?.mode ?? "read";
    try {
      const response = await fetch(this.mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json"
        },
        signal: AbortSignal.timeout(ALPACA_MCP_FETCH_MS),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: crypto.randomUUID(),
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args
          }
        })
      });
      if (!response.ok) {
        throw new Error(`Alpaca MCP HTTP ${response.status}`);
      }
      const body = await response.json();
      if (body.error) {
        const code = body.error.code != null ? String(body.error.code) : "";
        const message = body.error.message || JSON.stringify(body.error);
        throw new Error(code ? `Alpaca MCP ${code} ${message}` : message);
      }
      const content = body.result?.content;
      if (Array.isArray(content) && content[0]?.type === "text") {
        try {
          return JSON.parse(content[0].text);
        } catch {
          return content[0].text;
        }
      }
      return body.result;
    } catch (e) {
      const { logWarn, recordBrokerCall } = await import("./sentry-metrics");
      recordBrokerCall("alpaca", `mcp:${toolName}`, 0, "failure");
      logWarn("broker.call", {
        broker: "alpaca",
        endpoint: `mcp:${toolName}`,
        error: e instanceof Error ? e.message : String(e)
      });
      // Reads may always REST-fallback.  Writes fallback only when the sidecar
      // never dispatched the tool; otherwise reconcile by client_order_id / id
      // and refuse a second send.
      if (mode === "read" || mcpWriteFailureAllowsRestFallback(e)) {
        return fallbackFn();
      }
      if (opts?.reconcile) {
        try {
          const recovered = await opts.reconcile();
          if (recovered !== undefined) return recovered;
        } catch (reconcileErr) {
          logWarn("broker.call", {
            broker: "alpaca",
            endpoint: `mcp:${toolName}:reconcile`,
            error: reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)
          });
        }
      }
      throw new AlpacaMcpWriteAmbiguousError(toolName, e);
    }
  }

  private async fetchAlpacaOrderByClientOrderId(clientOrderId: string): Promise<Record<string, unknown> | undefined> {
    try {
      const raw = await this.trackHealth(
        () => this.alpaca.sendRequest(
          `/orders:by_client_order_id/${encodeURIComponent(clientOrderId)}`,
          null,
          null,
          "GET"
        ),
        { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS, retryTransient: true }
      );
      if (raw && typeof raw === "object" && (raw as { id?: unknown }).id) {
        return raw as Record<string, unknown>;
      }
      return undefined;
    } catch (error) {
      const status = alpacaErrorHttpStatus(error);
      if (status === 404) return undefined;
      const msg = error instanceof Error ? error.message : String(error);
      if (/\b404\b|not found/i.test(msg)) return undefined;
      throw error;
    }
  }

  private async reconcilePlacedOrderByClientOrderId(clientOrderId: string): Promise<ExecutedOrder | undefined> {
    const raw = await this.fetchAlpacaOrderByClientOrderId(clientOrderId);
    if (!raw?.id) return undefined;
    return executedOrderFromRaw(raw, clientOrderId);
  }

  private async reconcileCanceledOrder(orderId: string): Promise<ExecutedOrder | undefined> {
    try {
      const raw = await this.trackHealth(
        () => this.alpaca.getOrder(orderId),
        { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS, retryTransient: true }
      );
      // Boundary rule: the broker payload is untrusted — narrow it before reading the fields that
      // downstream code books as a fill (status / executed quantity / average price).
      const parsedOrder = AlpacaReconciledOrderSchema.safeParse(raw);
      if (!parsedOrder.success) {
        throw new Error(`Invalid broker order payload for order ${orderId}`);
      }
      const state = String(parsedOrder.data.status ?? "");
      if (isRejectedOrCanceledState(state) || state.toLowerCase() === "filled") {
        // The order was just read back: report the broker's real terminal state (lower-cased, the way
        // the Tradier adapter does), not the canned cancel acknowledgement — "cancel_requested" on an
        // order that already filled told the owner a cancel was in flight for an executed order. The
        // executed quantity and price ride along (same extraction as the placement path) so a
        // consumer that learns the order filled from this receipt has something to book.
        const filledQuantity = optionalNumber(parsedOrder.data.filled_qty);
        const averagePrice = optionalNumber(parsedOrder.data.filled_avg_price);
        return {
          orderId,
          refId: crypto.randomUUID(),
          state: state.toLowerCase(),
          ...(filledQuantity !== undefined ? { filledQuantity } : {}),
          ...(averagePrice !== undefined ? { averagePrice } : {}),
          raw: raw ?? { reconciled: true }
        };
      }
      return undefined;
    } catch (error) {
      const status = alpacaErrorHttpStatus(error);
      if (status === 404) {
        return { orderId, refId: crypto.randomUUID(), state: "cancel_requested", raw: { reconciled: true, missing: true } };
      }
      throw error;
    }
  }


  /**
   * Side-effect-free order-path probe via Alpaca account flags (no order submitted).
   * `trading_blocked` / non-ACTIVE status means strategy runs would only mint unplaceable proposals.
   */
  async probeOrderCapability(accountNumber: string): Promise<OrderCapabilityProbeResult> {
    const key = `alpaca|${accountNumber}|${this.keySource}|${this.credentialFingerprint}`;
    const cached = alpacaProbeCache.get(key);
    if (cached && Date.now() - cached.at < ALPACA_PROBE_TTL_MS) {
      return {
        ok: cached.ok,
        reason: cached.reason,
        ...(cached.transientFailure ? { transientFailure: cached.transientFailure } : {}),
        cached: true
      };
    }
    try {
      const account = await this.getAccountCached();
      if (account && String(account.account_number ?? "") && accountNumber) {
        const live = String(account.account_number).trim().toLowerCase();
        const want = String(accountNumber).trim().toLowerCase();
        if (live && want && live !== want) {
          const reason = `Alpaca credentials are for account ${account.account_number}, not ${accountNumber}`;
          alpacaProbeCache.set(key, { at: Date.now(), ok: false, reason });
          return { ok: false, reason };
        }
      }
      if (account?.trading_blocked === true || account?.account_blocked === true) {
        const reason = "Alpaca reports this account is blocked from trading";
        alpacaProbeCache.set(key, { at: Date.now(), ok: false, reason });
        return { ok: false, reason };
      }
      const status = String(account?.status ?? "").toUpperCase();
      if (status && status !== "ACTIVE") {
        const reason = `Alpaca account status is ${status} (not ACTIVE)`;
        alpacaProbeCache.set(key, { at: Date.now(), ok: false, reason });
        return { ok: false, reason };
      }
      alpacaProbeCache.set(key, { at: Date.now(), ok: true });
      return { ok: true };
    } catch (error) {
      const reason = `Alpaca order capability probe failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240);
      // No answer is not "the account cannot trade" (ST-4636): tag it so broker-health streak-gates
      // it instead of halting on the first one.  Auth/HTTP errors stay untagged and still halt.
      const transientFailure =
        isDeadlineTimeoutError(error) || isAbortOrTimeoutError(error)
          ? ("timeout" as const)
          : isTransientNetworkError(error)
            ? ("network" as const)
            : undefined;
      alpacaProbeCache.set(key, { at: Date.now(), ok: false, reason, ...(transientFailure ? { transientFailure } : {}) });
      return { ok: false, reason, ...(transientFailure ? { transientFailure } : {}) };
    }
  }

  async getAccounts(): Promise<BrokerageAccount[]> {
    const getCapabilities = (acc: any): AccountCapabilities => {
      const shortSelling = Boolean(acc.shorting_enabled);
      const rawAccountType = String(acc.account_type ?? "").toUpperCase();
      const accountType = classifyAlpacaAccountType(acc);
      const marginEnabled = accountType === "brokerage" && (shortSelling || rawAccountType === "MARGIN");
      const optionsLevel = parseAlpacaOptionsLevel(acc);
      return mergeAccountCapabilities(this.isMcp ? "alpaca-mcp" : "alpaca", {
        equityTrading: true,
        shortSelling,
        optionsTrading: optionsLevel != null ? optionsLevel > 0 : false,
        optionsOrders: optionsLevel != null && optionsLevel >= 2,
        optionsLevel,
        futuresTrading: false,
        cryptoTrading: false,
        marginEnabled,
        accountType
      });
    };

    return this.callMcp<any>("get_account_info", {}, async () => {
      const account = await this.getAccountCached();
      return [
        {
          accountNumber: account.account_number,
          label: this.label,
          agenticAllowed: true,
          capabilities: getCapabilities(account)
        }
      ];
    }).then((res: any) => {
      if (res && res.account_number) {
        return [
          {
            accountNumber: res.account_number,
            label: this.label,
            agenticAllowed: true,
            capabilities: getCapabilities(res)
          }
        ];
      }
      return res;
    });
  }

  async getPortfolio(accountNumber: string): Promise<Portfolio> {
    let cashRequestStartedAt: string | undefined;
    return this.callMcp<any>("get_account_info", {}, async () => {
      const account = await this.getAccountCached();
      cashRequestStartedAt = account && typeof account === "object" ? alpacaAccountReads.requestStarts.get(account) : undefined;
      // Alpaca API credentials are scoped to exactly one account, so getAccount() always returns THE
      // account these keys belong to. Only flag a GENUINE cross-account mismatch (both numbers present
      // and actually different, ignoring case/whitespace) — a blank configured number or a mere
      // formatting difference must never block a run. The message is actionable so the operator can
      // correct the stored number in Connections.
      const liveNum = String(account.account_number ?? "").trim();
      const wantNum = String(accountNumber ?? "").trim();
      if (wantNum && liveNum && liveNum.toLowerCase() !== wantNum.toLowerCase()) {
        throw new Error(
          `Account Mismatch: the connected Alpaca credentials are for account ${liveNum}, but this profile is configured for ${wantNum}. Update the account number in Connections.`
        );
      }
      return {
        accountNumber,
        totalMarketValue: number(account.portfolio_value),
        buyingPower: number(account.buying_power),
        equityMarketValue: number(account.equity) - number(account.cash),
        optionMarketValue: 0,
        cash: number(account.cash),
        cashRequestStartedAt
      };
    }).then((res: any) => {
      let result: Portfolio;
      if (res && res.account_number) {
        result = {
          accountNumber,
          totalMarketValue: number(res.portfolio_value),
          buyingPower: number(res.buying_power),
          equityMarketValue: number(res.equity) - number(res.cash),
          optionMarketValue: 0,
          cash: number(res.cash)
        };
      } else {
        result = res;
      }
      // Only our REST fallback can vouch for this metadata, never the remote MCP body.
      return { ...result, cashRequestStartedAt };
    });
  }

  async getEquityPositions(accountNumber: string): Promise<EquityPosition[]> {
    return this.callMcp<any>("get_positions", {}, async () => {
      const { firstMs, retryMs } = alpacaAccountReadBudgetMs();
      const positions = await awaitWithFirstCallRetry(
        ({ signal }) => this.trackHealth(() => this.alpaca.getPositions(), { signal }),
        {
          firstMs,
          retryMs,
          onFinalTimeout: () => {
            throw new Error(`Timed out waiting for alpaca.getPositions after ${firstMs}+${retryMs}ms.`);
          }
        }
      );
      return positions.map(parseAlpacaPosition);
    }).then((res: any) => {
      if (Array.isArray(res)) {
        return res.map(parseAlpacaPosition);
      }
      return res;
    });
  }

  async getEquityOrders(accountNumber: string, options?: GetEquityOrdersOptions): Promise<EquityOrder[]> {
    if (options?.fullHistory) {
      return this.getEquityOrdersFullHistory(accountNumber);
    }
    const sinceIso = options?.since ?? equityOrdersDefaultSinceIso();
    const sinceMs = Date.parse(sinceIso);
    // MCP must request status:"all".  status:"open" is live-only, but
    // ordersListIncludesTerminal=true tells reconcilePlacementError that a
    // missing refId means never-placed (safe to retry).  A market fill that
    // leaves "open" before the place deadline returns would then double-submit.
    // REST fallback stays open + closed-since (bounded).
    return this.callMcp<any>("get_orders", { status: "all", limit: 500 }, async () => {
      const open = await this.fetchAlpacaOrderPages({ status: "open" });
      const closed = await this.fetchAlpacaOrderPages({
        status: "closed",
        after: sinceIso,
        stopBeforeMs: Number.isFinite(sinceMs) ? sinceMs : undefined
      });
      const merged = new Map<string, Record<string, unknown>>();
      for (const row of [...open, ...closed]) merged.set(String(row.id), row);
      return Array.from(merged.values());
    }).then((res: any) => (Array.isArray(res) ? res.map((o: any) => mapAlpacaOrder(o as Record<string, unknown>)) : res));
  }

  /** Legacy full-history walk — explicit opt-in via GetEquityOrdersOptions.fullHistory. */
  private async getEquityOrdersFullHistory(accountNumber: string): Promise<EquityOrder[]> {
    return this.callMcp<any>("get_orders", { status: "all", limit: 500 }, async () => {
      const all = await this.fetchAlpacaOrderPages({ status: "all" });
      return all;
    }).then((res: any) => (Array.isArray(res) ? res.map((o: any) => mapAlpacaOrder(o as Record<string, unknown>)) : res));
  }

  private async fetchAlpacaOrderPages(params: {
    status: "open" | "closed" | "all";
    after?: string;
    until?: string;
    stopBeforeMs?: number;
  }): Promise<Record<string, unknown>[]> {
    const all: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    const PAGE = 500;
    let until: string | undefined = params.until;
    for (let guard = 0; guard < BROKER_ORDER_PAGE_CAP; guard++) {
      const { firstMs, retryMs } = alpacaAccountReadBudgetMs();
      const page = (await awaitWithFirstCallRetry(
        ({ signal }) => this.trackHealth(() => this.alpaca.getOrders({
          status: params.status,
          limit: PAGE,
          direction: "desc",
          ...(params.after ? { after: params.after } : {}),
          ...(until ? { until } : {})
        } as Parameters<typeof this.alpaca.getOrders>[0]), { signal }),
        {
          firstMs,
          retryMs,
          onFinalTimeout: () => {
            throw new Error(`Timed out waiting for alpaca.getOrders after ${firstMs}+${retryMs}ms.`);
          }
        }
      )) as Record<string, unknown>[];
      if (!Array.isArray(page) || page.length === 0) break;
      let added = 0;
      let oldest: string | undefined;
      let oldestMs = Number.POSITIVE_INFINITY;
      for (const o of page) {
        const id = String(o.id);
        const createdAt = String(o.created_at);
        const createdMs = Date.parse(createdAt);
        if (!seen.has(id)) {
          seen.add(id);
          all.push(o);
          added += 1;
        }
        if (!oldest || createdAt < oldest) oldest = createdAt;
        if (Number.isFinite(createdMs)) oldestMs = Math.min(oldestMs, createdMs);
      }
      if (params.stopBeforeMs != null && oldestMs < params.stopBeforeMs) break;
      if (page.length < PAGE || added === 0 || !oldest || oldest === until) break;
      until = oldest;
    }
    return all;
  }

  async getEquityQuotes(accountNumber: string, symbols: string[]): Promise<Record<string, BrokerQuote>> {
    // Standard quotes method: fall back to REST directly to avoid multi-ticker latency
    const aliasesByCanonical = new Map<string, Set<string>>();
    for (const rawSymbol of symbols) {
      const requested = normalizeSymbol(rawSymbol);
      const canonical = fromAlpacaSymbol(toAlpacaSymbol(requested));
      if (!canonical) continue;
      const aliases = aliasesByCanonical.get(canonical) ?? new Set<string>();
      aliases.add(canonical);
      if (requested) aliases.add(requested);
      aliasesByCanonical.set(canonical, aliases);
    }
    const normalizedSymbols = Array.from(aliasesByCanonical.keys());
    const quotes: Record<string, BrokerQuote> = {};
    const wireSymbols = normalizedSymbols.map(toAlpacaSymbol);
    // Alpaca PAPER trades on the `delayed_sip` feed (expected ~900s delay).
    // ACCOUNT SCOPED: only the connected Alpaca paper account switches feed;
    // live Alpaca and every other account keep the broker default.
    const delayedPaper = isAlpacaPaperAccount({
      broker: this.connectedAccountBroker,
      environment: this.connectedAccountEnvironment
    });
    const feed = delayedPaper ? ALPACA_PAPER_DELAYED_FEED : undefined;
    let quoteResponse: Record<string, Record<string, unknown>> = {};
    let tradeResponse: Record<string, Record<string, unknown>> = {};
    try {
      const { firstMs, retryMs } = alpacaAccountReadBudgetMs();
      quoteResponse = await awaitWithFirstCallRetry(
        ({ signal }) => this.trackHealth(
          () => this.alpaca.getLatestQuotes(wireSymbols, feed ? { feed } : undefined),
          { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS, signal }
        ),
        {
          firstMs: EQUITY_QUOTES_MS,
          retryMs,
          onFinalTimeout: () => {
            throw new Error(`Timed out waiting for alpaca.getLatestQuotes after ${firstMs}+${retryMs}ms.`);
          }
        }
      );
    } catch (error) {
      console.warn(`[alpaca] getLatestQuotes failed for ${normalizedSymbols.join(",")}:`, error instanceof Error ? error.message : error);
    }
    const latestTrades = this.alpaca.getLatestTrades;
    if (typeof latestTrades === "function") {
      try {
        tradeResponse = await this.trackHealth(
          () => latestTrades.call(this.alpaca, wireSymbols, feed ? { feed } : undefined),
          { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS }
        );
      } catch (error) {
        console.warn(`[alpaca] getLatestTrades failed for ${normalizedSymbols.join(",")}:`, error instanceof Error ? error.message : error);
      }
    }
    const rawSymbols = new Set<string>([...Object.keys(quoteResponse), ...Object.keys(tradeResponse)]);
    for (const rawSymbol of rawSymbols) {
      const symbol = fromAlpacaSymbol(rawSymbol);
      const anyQ = (quoteResponse[rawSymbol] ?? {}) as Record<string, unknown>;
      const anyT = (tradeResponse[rawSymbol] ?? {}) as Record<string, unknown>;
      const bid = optionalNumber(anyQ.bp);
      const ask = optionalNumber(anyQ.ap);
      // Last print, then the two-sided mid.  Quote size (`as`/`bs`) and trade
      // size (`s`) are not prices, and a one-sided book is not a mid.
      const selected = selectObservedQuotePrice({ last: anyT.p, bid, ask });
      if (selected.price === undefined) continue;
      const asOf = providerObservationIso(selected.basis === "last" ? anyT.t : anyQ.t);
      quotes[symbol] = {
        symbol,
        price: selected.price,
        bid,
        ask,
        ...(asOf ? { asOf } : {}),
        provider: "alpaca",
        fetchedAt: new Date().toISOString(),
        // Alpaca PAPER `delayed_sip`: the venue tape is authoritative and the
        // ~900s publication delay is EXPECTED.  Consumers must age the snapshot
        // by `fetchedAt`, must not overlay a fresher realtime quote, and must
        // still flag lag beyond expected + tolerance as excess delay.
        ...(delayedPaper
          ? {
              venuePriceAuthoritative: true,
              expectedDelaySec: ALPACA_PAPER_EXPECTED_DELAY_SEC,
              delayToleranceSec: ALPACA_PAPER_DELAY_TOLERANCE_SEC
            }
          : {})
      };
    }
    for (const [canonical, aliases] of aliasesByCanonical) {
      const quote = quotes[canonical];
      if (!quote) continue;
      for (const alias of aliases) {
        if (!quotes[alias]) quotes[alias] = { ...quote, symbol: alias };
      }
    }
    return quotes;
  }

  async getEquityTradability(accountNumber: string, symbols: string[]) {
    const results: Record<string, { tradable: boolean; fractional: boolean; reason?: string }> = {};
    for (const symbol of symbols) {
      try {
        const asset = await this.trackHealth(() => this.alpaca.getAsset(toAlpacaSymbol(symbol)), {
          deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS
        });
        results[normalizeSymbol(symbol)] = {
          tradable: asset.tradable === true,
          fractional: asset.fractionable === true
        };
      } catch (error) {
        // A 404 is the broker's terminal answer for an unknown, delisted or unsupported symbol, so it
        // is recorded as an explicit refusal (callers block, as they did before the failed-lookup
        // split) instead of a missing entry that would retry forever.
        if (alpacaErrorHttpStatus(error) === 404) {
          results[normalizeSymbol(symbol)] = {
            tradable: false,
            fractional: false,
            reason: "Symbol not found at the broker."
          };
          continue;
        }
        // Any other failed asset read is not a broker verdict: leave the symbol out of the result so
        // callers treat it as a failed lookup and retry (the failed call is already recorded by `trackHealth`).
      }
    }
    return results;
  }

  async reviewEquityOrder(input: EquityOrderInput): Promise<ReviewedOrder> {
    const quotes = await this.getEquityQuotes(input.accountNumber, [input.symbol]);
    const quotePrice = quotes[normalizeSymbol(input.symbol)]?.price;
    const { estimatedNotional, alerts } = estimateReviewNotional(input, quotePrice);
    return { estimatedNotional, alerts, raw: { alpaca: true } };
  }

  async placeEquityOrder(rawInput: EquityOrderInput & { refId: string }): Promise<ExecutedOrder> {
    const input = normalizeVenueOrder(rawInput, "alpaca", this.userId) as typeof rawInput;
    const isBracket = !!(input.bracketTakeProfit || input.bracketStopLoss);
    const isTrailing = input.trailPercent != null && input.trailPercent > 0;

    // Single TIF resolution per order — used by all three submission paths below (native
    // trailing, REST, MCP) so they can't disagree, and audited once when we override the
    // caller's intent (Codex review, item 10).
    //
    // Use the ORIGINAL rawInput.timeInForce (the caller's expressed intent) — normalizeVenueOrder
    // already coerced fractional/notional gtc -> day, so by the time we reach this line the
    // request looks like a 'day' request and we couldn't tell what the caller actually asked
    // for. The audit payload's requestedTimeInForce field must reflect the original 'gtc'/'gfd'
    // so the override is observable downstream.
    const tifResolution = resolveAlpacaTimeInForce({
      requestedTimeInForce: rawInput.timeInForce,
      isBracket,
      quantity: input.quantity,
      notional: input.dollarAmount,
      extendedHours: input.marketHours === "extended_hours" || input.marketHours === "all_day_hours"
    });
    if (tifResolution.normalized) {
      audit("alpaca_tif_normalized_to_day", {
        symbol: input.symbol,
        requestedTimeInForce: rawInput.timeInForce,
        reason: tifResolution.reason,
        ...(input.quantity != null ? { quantity: input.quantity } : {}),
        ...(input.dollarAmount != null ? { dollarAmount: input.dollarAmount } : {})
      }, this.userId);
    }
    const resolvedTimeInForce = tifResolution.timeInForce;

    // Native trailing stop: Alpaca's `trailing_stop` order type with `trail_percent` — the broker
    // trails the high-water mark itself. Mutually exclusive with brackets (both would claim the
    // same shares), quantity-based only, and Alpaca rejects limit/stop price params on it, so any
    // caller-supplied stopPrice (a ratchet anchor meant for brokers without native trailing) is
    // deliberately dropped.
    if (isTrailing) {
      if (isBracket) {
        throw new OrderValidationError("Alpaca trailing stop cannot carry bracket legs — place one or the other.");
      }
      if (!input.quantity || !(input.quantity > 0)) {
        throw new OrderValidationError("Alpaca trailing stop requires a positive share quantity (no notional trailing stops).");
      }
      
      try {
        const raw = await this.trackHealth(
          () => this.alpaca.createOrder({
            symbol: toAlpacaSymbol(input.symbol),
            side: toBrokerSide(input.side),
            type: "trailing_stop",
            trail_percent: String(input.trailPercent),
            qty: input.quantity,
            time_in_force: resolvedTimeInForce,
            client_order_id: input.refId
          }),
          { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS, retryTransient: false }
        );
        return {
          orderId: raw.id,
          refId: input.refId,
          state: raw.status,
          filledQuantity: optionalNumber(raw.filled_qty),
          averagePrice: optionalNumber(raw.filled_avg_price),
          raw
        };
      } catch (error: unknown) {
        throw new Error(`Alpaca trailing stop order failed: ${formatAlpacaOrderError(error)}`);
      }
    }

    // Alpaca does not support notional (dollar) bracket orders — only qty-based.
    // If a bracketed dollar order reaches this gateway, it must carry a real entry
    // anchor from review/proposal enrichment. Never fall back to 1; that can turn a
    // $500 market bracket into 500 shares.
    let bracketQty: number | undefined;
    if (isBracket && input.dollarAmount && !input.quantity) {
      const estPrice = input.limitPrice ?? input.referencePrice;
      if (estPrice == null || !(estPrice > 0)) {
        throw new OrderValidationError("Alpaca bracket dollar orders require a positive limitPrice or referencePrice.");
      }
      bracketQty = Math.floor(input.dollarAmount / estPrice);
      if (bracketQty < 1) {
        throw new OrderValidationError("Alpaca bracket dollar order is too small for a whole-share bracket at the reference price.");
      }
    }

    // The ACTUAL quantity/notional this order will submit — resolved once (post bracket-floor
    // resolution above) so the REST and MCP paths below, and the tif normalization right after,
    // can't drift from each other or from what really gets sent.
    const effectiveQty = bracketQty ?? (input.quantity || undefined);
    const effectiveNotional = effectiveQty == null && input.dollarAmount && !isBracket ? input.dollarAmount : undefined;
    // Bracket orders require time_in_force="day" (native OCO leg support); independently, Alpaca
    // rejects "gtc" on any fractional-share-quantity or notional (dollar) order — fractional trading
    // is day-only (docs.alpaca.markets). A caller-requested "gtc" (an LLM proposal, or any
    // dollar-routed entry) that would otherwise 422 gets normalized instead of reaching the broker;
    // the original intent is preserved via an audit receipt (Codex review, item 10).


    const fallbackFn = async () => {
      try {
        const orderOptions: Record<string, unknown> = {
          symbol: toAlpacaSymbol(input.symbol),
          side: toBrokerSide(input.side), // short→sell, cover→buy; Alpaca infers open/close from position
          type: mapAlpacaOrderTypeWrite(input.type),
          time_in_force: resolvedTimeInForce,
          client_order_id: input.refId
        };

        if (effectiveQty != null) {
          orderOptions.qty = effectiveQty;
        } else if (effectiveNotional != null) {
          orderOptions.notional = effectiveNotional;
        }

        // limit_price is only legal on limit-family order types — Alpaca rejects a market order that
        // carries one with HTTP 422 "market orders require no stop or limit price" (the PG cover,
        // 2026-07-16 and 07-22: a market buy-to-cover still wearing the proposal's limitPrice).
        if (input.limitPrice && (input.type === "limit" || input.type === "stop_limit")) {
          orderOptions.limit_price = roundAlpacaPrice(input.limitPrice);
        }
        // stop_price is only legal on stop-family order types — Alpaca rejects a limit order that
        // carries one with HTTP 422 40010001 "limit orders require no stop price" (proposals may
        // carry a protective stopPrice idea; that intent rides the bracket stop_loss /
        // protective-stop systems, never this field).
        if (input.stopPrice && (input.type === "stop_market" || input.type === "stop_limit")) {
          orderOptions.stop_price = roundAlpacaPrice(input.stopPrice);
        }
        // 23/5: all_day_hours is the overnight tag — Alpaca expresses overnight eligibility with the
        // same extended_hours=true flag (overnight orders are limit + day/gtc under it).
        if (input.marketHours === "extended_hours" || input.marketHours === "all_day_hours") orderOptions.extended_hours = true;

        if (isBracket) {
          orderOptions.order_class = "bracket";
          if (input.bracketTakeProfit != null) {
            orderOptions.take_profit = { limit_price: roundAlpacaPrice(input.bracketTakeProfit) };
          }
          if (input.bracketStopLoss != null) {
            orderOptions.stop_loss = {
              stop_price: roundAlpacaPrice(input.bracketStopLoss),
              ...(input.bracketStopLimit != null ? { limit_price: roundAlpacaPrice(input.bracketStopLimit) } : {})
            };
          }
        }

        const raw = await this.trackHealth(
          () => this.alpaca.createOrder(orderOptions),
          { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS, retryTransient: false }
        );
        return {
          orderId: raw.id,
          refId: input.refId,
          state: raw.status,
          filledQuantity: optionalNumber(raw.filled_qty),
          averagePrice: optionalNumber(raw.filled_avg_price),
          raw
        };
      } catch (error: unknown) {
        throw new Error(`Alpaca order failed: ${formatAlpacaOrderError(error)}`);
      }
    };

    if (!this.isMcp || !this.mcpUrl) {
      return fallbackFn();
    }

    const toolName = input.type === "limit"
      ? "place_limit_order"
      : (input.type === "stop_market" || input.type === "stop_limit")
        ? "place_stop_order"
        : "place_market_order";

    const orderArgs: Record<string, any> = {
      symbol: toAlpacaSymbol(input.symbol),
      side: toBrokerSide(input.side), // short→sell, cover→buy; Alpaca infers open/close from position
      type: mapAlpacaOrderTypeWrite(input.type),
      time_in_force: resolvedTimeInForce,
      client_order_id: input.refId
    };

    if (effectiveQty != null) orderArgs.qty = String(effectiveQty);
    else if (effectiveNotional != null) orderArgs.notional = String(effectiveNotional);

    // Same constraints as the REST path: limit_price only on limit-family types (Alpaca 422s a
    // market order carrying one), stop_price only on stop-family types (Alpaca 422s a limit order
    // carrying one).
    if (input.limitPrice && (input.type === "limit" || input.type === "stop_limit")) {
      orderArgs.limit_price = String(roundAlpacaPrice(input.limitPrice));
    }
    if (input.stopPrice && (input.type === "stop_market" || input.type === "stop_limit")) {
      orderArgs.stop_price = String(roundAlpacaPrice(input.stopPrice));
    }
    if (input.marketHours === "extended_hours" || input.marketHours === "all_day_hours") {
      orderArgs.extended_hours = true;
    }

    if (isBracket) {
      orderArgs.order_class = "bracket";
      if (input.bracketTakeProfit != null) {
        orderArgs.take_profit = { limit_price: roundAlpacaPrice(input.bracketTakeProfit) };
      }
      if (input.bracketStopLoss != null) {
        orderArgs.stop_loss = {
          stop_price: roundAlpacaPrice(input.bracketStopLoss),
          ...(input.bracketStopLimit != null ? { limit_price: roundAlpacaPrice(input.bracketStopLimit) } : {})
        };
      }
    }

    return this.callMcp<any>(toolName, orderArgs, fallbackFn, {
      mode: "write",
      reconcile: () => this.reconcilePlacedOrderByClientOrderId(input.refId)
    }).then((res: any) => {
      if (res && res.id) {
        return executedOrderFromRaw(res, input.refId);
      }
      return res;
    });
  }

  async placeOptionOrder(input: OptionOrderInput): Promise<ExecutedOrder> {
    const parsed = parseOccSymbol(input.occSymbol);
    if (!parsed) throw new OrderValidationError("Invalid OCC option symbol.");
    const bad = assertOptionOrderInput(input);
    if (bad) throw new OrderValidationError(bad);
    const symbol = input.occSymbol.trim().toUpperCase().replace(/\s+/g, "");
    try {
      const raw = await this.trackHealth(
        () => this.alpaca.createOrder({
          symbol,
          qty: String(input.quantity),
          side: optionIntentToBrokerSide(input.intent),
          type: input.type,
          time_in_force: "day",
          limit_price: input.type === "limit" && input.limitPrice != null ? String(roundAlpacaPrice(input.limitPrice)) : undefined,
          client_order_id: input.refId
        }),
        { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS, retryTransient: false }
      );
      return {
        orderId: raw.id,
        refId: input.refId,
        state: raw.status,
        filledQuantity: optionalNumber(raw.filled_qty),
        averagePrice: optionalNumber(raw.filled_avg_price),
        raw
      };
    } catch (error: unknown) {
      throw new Error(`Alpaca option order failed: ${formatAlpacaOrderError(error)}`);
    }
  }

  async cancelOptionOrder(accountNumber: string, orderId: string): Promise<ExecutedOrder> {
    return this.cancelEquityOrder(accountNumber, orderId);
  }

  async getOptionPositions(accountNumber: string): Promise<OptionPosition[]> {
    const rows = await this.getEquityPositions(accountNumber);
    const out: OptionPosition[] = [];
    for (const row of rows) {
      const parsed = parseOccSymbol(row.symbol);
      if (!parsed) continue;
      out.push({
        symbol: parsed.occSymbol,
        underlyingSymbol: parsed.underlyingSymbol,
        expirationDate: parsed.expirationDate,
        optionType: parsed.optionType,
        strikePrice: parsed.strikePrice,
        quantity: row.quantity,
        averageCost: row.averageCost,
        marketValue: row.marketValue
      });
    }
    return out;
  }

  async cancelEquityOrder(accountNumber: string, orderId: string): Promise<ExecutedOrder> {
    const restCancel = async (): Promise<ExecutedOrder> => {
      await this.trackHealth(() => this.alpaca.cancelOrder(orderId), { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS });
      return { orderId, refId: crypto.randomUUID(), state: "cancel_requested", raw: {} };
    };
    // A reconcile result already carries the broker's real state, so it must pass through the
    // normalizer below untouched (otherwise the reconciled "filled" would be re-canned to
    // "cancel_requested" and the fix would be a no-op).
    let reconciled: ExecutedOrder | undefined;
    return this.callMcp<any>("cancel_order", { order_id: orderId }, restCancel, {
      mode: "write",
      reconcile: async () => {
        reconciled = await this.reconcileCanceledOrder(orderId);
        return reconciled;
      }
    }).then((res: any) => {
      if (reconciled) return reconciled;
      if (res && typeof res === "object") {
        return { orderId, refId: crypto.randomUUID(), state: "cancel_requested", raw: res };
      }
      return res;
    });
  }

  // Identifies and cancels a bracket's still-resting sibling legs given the ORIGINAL entry order's
  // own ID. Alpaca's `GET /v2/orders/{id}?nested=true` returns the entry order with a `legs` array
  // — each leg is ALSO independently listed in the plain (non-nested) order list with its own real
  // order ID, and Alpaca cascades a cancel across the whole OCO group on its own once any one leg is
  // cancelled/filled. This always goes through native REST (this.alpaca), never the MCP tool
  // surface — this repo's alpaca-mcp integration has no documented equivalent for a nested-legs
  // fetch, and `this.alpaca` is constructed with the same REST-capable keys regardless of isMcp
  // whenever an underlying API key is configured (see the constructor).  An MCP-only account
  // with no REST key cannot inspect or cancel siblings — throw so teardown stays pending.
  async cancelBracketSiblingLegs(accountNumber: string, originalOrderId: string): Promise<{ cancelledOrderIds: string[] }> {
    if (this.isMcp && !this.hasRestKeys) {
      audit("alpaca_mcp_bracket_cancel_unsupported", { message: "Bracket sibling legs cannot be cancelled on MCP accounts without REST credentials", originalOrderId, accountNumber });
      throw new Error("Alpaca MCP-only account cannot cancel bracket sibling legs without REST keys");
    }
    let raw: any;
    try {
      raw = await this.trackHealth(
        () => this.alpaca.sendRequest(`/orders/${originalOrderId}`, { nested: true }, null, "GET"),
        { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS }
      );
    } catch (error) {
      // A 404 means the entry order is genuinely gone (expired/purged) — nothing to tear down, safe
      // to resolve as done. Any OTHER failure (network, rate-limit, 5xx) is transient and must
      // propagate so reconcilePendingBracketTeardowns' bounded-retry sweep actually retries it,
      // instead of the row being silently and permanently dropped on the first hiccup (adversarial
      // review of PR #1661, 2026-07-16).
      if (alpacaErrorHttpStatus(error) === 404) {
        return { cancelledOrderIds: [] };
      }
      throw error;
    }
    const legs = Array.isArray(raw?.legs) ? raw.legs : [];
    const cancelledOrderIds: string[] = [];
    for (const leg of legs) {
      const legId = leg?.id != null ? String(leg.id) : undefined;
      if (!legId) continue;
      const legState = String(leg?.status ?? "");
      if (isRejectedOrCanceledState(legState) || legState.toLowerCase() === "filled") continue;
      try {
        await this.trackHealth(() => this.alpaca.cancelOrder(legId), { deadlineMs: ALPACA_BROKER_IO_DEADLINE_MS });
        cancelledOrderIds.push(legId);
      } catch {
        // best-effort — a leg that filled/cancelled between the fetch above and this cancel is fine
        // to skip; Alpaca's own OCO cascade may have already resolved it
      }
    }
    return { cancelledOrderIds };
  }
}

function optionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function executedOrderFromRaw(raw: { id?: unknown; status?: unknown; filled_qty?: unknown; filled_avg_price?: unknown }, refId: string): ExecutedOrder {
  return {
    orderId: String(raw.id),
    refId,
    state: raw.status != null ? String(raw.status) : "accepted",
    filledQuantity: optionalNumber(raw.filled_qty),
    averagePrice: optionalNumber(raw.filled_avg_price),
    raw
  };
}

function number(value: unknown): number {
  return optionalNumber(value) ?? 0;
}

// Map Alpaca's raw order `type` to our OrderType union. Alpaca uses "stop" (not "stop_market") and
// "trailing_stop"; a raw `as OrderType` cast silently leaked those non-union values downstream.
export function mapAlpacaOrderType(raw: unknown): OrderType {
  switch (String(raw)) {
    case "market":
      return "market";
    case "limit":
      return "limit";
    case "stop":
      return "stop_market";
    case "stop_limit":
      return "stop_limit";
    case "trailing_stop":
      return "stop_market"; // closest representation in our union (a stop-triggered exit)
    default:
      return "market"; // unknown/absent → safe default rather than leaking an invalid value
  }
}

// Map a raw Alpaca order object (REST or MCP shape — same field names) to our EquityOrder.
export function mapAlpacaOrder(o: Record<string, unknown>): EquityOrder {
  return {
    id: String(o.id),
    symbol: fromAlpacaSymbol(String(o.symbol)),
    side: o.side as OrderSide,
    type: mapAlpacaOrderType(o.type),
    state: String(o.status),
    quantity: optionalNumber(o.qty),
    dollarAmount: optionalNumber(o.notional),
    filledQuantity: optionalNumber(o.filled_qty),
    averagePrice: optionalNumber(o.filled_avg_price),
    limitPrice: optionalNumber(o.limit_price),
    stopPrice: optionalNumber(o.stop_price),
    timeInForce: o.time_in_force ? String(o.time_in_force) : undefined,
    marketHours: mapAlpacaMarketHoursRead(o.extended_hours),
    createdAt: String(o.created_at),
    updatedAt: o.updated_at ? String(o.updated_at) : undefined,
    clientOrderId: o.client_order_id ? String(o.client_order_id) : undefined,
    orderClass: o.order_class ? String(o.order_class) : undefined,
    placedAgent: "alpaca"
  };
}

/**
 * Alpaca's broker-reported `extended_hours` order flag → our `MarketHours` vocabulary, so the
 * placement-time `EquityOrderInput.marketHours` survives onto the snapshot's order rows (the
 * write path folds BOTH "extended_hours" and "all_day_hours" into `extended_hours: true` —
 * see the order-options assembly above — so the read side cannot distinguish them and reports
 * the wider "extended_hours").  Only an explicit boolean maps: absent/null (MCP passthrough
 * gaps) stays undefined — display surfaces show no session chip rather than inventing one.
 */
function mapAlpacaMarketHoursRead(raw: unknown): MarketHours | undefined {
  if (raw === true) return "extended_hours";
  if (raw === false) return "regular_hours";
  return undefined;
}

export function parseAlpacaPosition(p: Record<string, unknown>): EquityPosition {
  return {
    symbol: fromAlpacaSymbol(String(p.symbol)),
    quantity: number(p.qty ?? p.quantity),
    averageCost: number(p.avg_entry_price ?? p.average_entry_price ?? p.averageCost),
    marketValue: number(p.market_value ?? p.marketValue),
    sector: undefined,
    industry: undefined
  };
}

function optionalIso(value: unknown): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const time = Date.parse(String(value));
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/** Broker-error shape shared by the v3 axios envelope (`response.status` / `response.data`)
 *  and the v5 fetch `ApiError` (top-level `status`, broker text folded into `message`).
 *  Parsed with safeParse — never asserted — so a timeout abort or foreign throw cannot
 *  crash the order path; unparseable input behaves as "no status, no body". */
const AlpacaErrorSchema = z
  .object({
    status: z.number().optional(),
    message: z.string().optional(),
    response: z
      .object({
        status: z.number().optional(),
        data: z.unknown().optional()
      })
      .passthrough()
      .optional()
  })
  .passthrough();

/** The fields the cancel reconcile reads off the broker's GET /orders/{id} payload (boundary
 *  narrowing per the repo's zod rule — the values become a booked fill's quantity and price).
 *  Passthrough keeps the untouched payload on `data` for the raw receipt. */
const AlpacaReconciledOrderSchema = z
  .object({
    status: z.string().nullish(),
    filled_qty: z.union([z.string(), z.number()]).nullish(),
    filled_avg_price: z.union([z.string(), z.number()]).nullish()
  })
  .passthrough();

function alpacaErrorHttpStatus(error: unknown): number | undefined {
  const parsed = AlpacaErrorSchema.safeParse(error);
  if (!parsed.success) return undefined;
  if (typeof parsed.data.status === "number") return parsed.data.status;
  return parsed.data.response?.status;
}

function formatAlpacaOrderError(error: unknown): string {
  const parsed = AlpacaErrorSchema.safeParse(error);
  const err = parsed.success ? parsed.data : undefined;
  const status = alpacaErrorHttpStatus(error);
  const data = err?.response?.data;
  const body = typeof data === "string"
    ? data
    : data && typeof data === "object"
      ? JSON.stringify(data)
      : "";
  const message = err?.message ?? String(error);
  const detail = [status ? `HTTP ${status}` : "", message, body].filter(Boolean).join(" — ");
  // The v5 SDK folds the broker `{code, message}` envelope into `message` (there is no
  // `response.data` to test), so match the permission keywords against both.
  if (status === 403 && !/position|short|permission|forbidden|insufficient/i.test(`${message} ${body}`)) {
    return `${detail} — broker forbade the order; verify the account has permission and a matching open position if this was a sell/cover.`;
  }
  return detail;
}
