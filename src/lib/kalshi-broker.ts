/**
 * Kalshi broker gateway — implements the BrokerGateway interface for Kalshi
 * event-contract accounts (Demo and Live).
 *
 * INFORMATION-ONLY VENUE (owner ruling 2026-12-16): Kalshi is used for market
 * information only. Order placement is refused at this gateway before any
 * broker network call — no synthesized order ids and no fabricated fills,
 * ever. Existing connected accounts, positions, and orders keep rendering
 * read-only from broker-truth fields only (unknown quantities/prices stay
 * unknown). The information feeds (kalshi.ts, kalshi-macro.ts) are unaffected.
 *
 * Translates portfolio balances, event-contract positions, orders, and market quotes
 * between Socratic-Trade standard account structures and Kalshi trade APIs.
 */

import { audit, getConnectedAccount } from "./db";
import {
  kalshiApiBase,
  kalshiAuthHeaders,
  type KalshiConfig,
  type KalshiEnv
} from "./kalshi";
import type {
  BrokerageAccount,
  BrokerGateway,
  BrokerQuote,
  EquityOrder,
  EquityOrderInput,
  EquityPosition,
  ExecutedOrder,
  GetEquityOrdersOptions,
  Portfolio,
  ReviewedOrder
} from "./types";
import { selectObservedQuotePrice } from "./quote-observation";
import { isLiveOrderState } from "./broker-side";
import { BROKER_ORDER_PAGE_CAP, chunkBrokerSymbols, scopeBrokerOrders } from "./inflight-deadline";
import { mergeAccountCapabilities } from "./venue-contract-pure";
import { logError, logWarn, recordBrokerCall } from "./sentry-metrics";

const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Owner ruling 2026-12-16: Kalshi is for market information, not trade
 * execution. Every placement path must stop here, before any broker call.
 */
export const KALSHI_INFORMATION_ONLY_MESSAGE =
  "Kalshi is an information-only venue (owner ruling, Dec 16, 2026).\u00A0 Order placement is disabled and no order was sent to Kalshi.";

/**
 * Last contract price, then the two-sided mid.  A one-sided book and the
 * 0.5 placeholder are not prices.  Kalshi market rows here have no
 * observation time, so asOf stays unset and the quote is not marked
 * venue-authoritative.
 */
export function kalshiQuoteFromMarket(m: {
  ticker: string;
  yes_bid?: number;
  yes_ask?: number;
  last_price?: number;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
  last_price_dollars?: string;
  volume_24h_fp?: number;
}): BrokerQuote | undefined {
  const bid = m.yes_bid_dollars ? parseFloat(m.yes_bid_dollars) : m.yes_bid != null ? m.yes_bid / 100 : undefined;
  const ask = m.yes_ask_dollars ? parseFloat(m.yes_ask_dollars) : m.yes_ask != null ? m.yes_ask / 100 : undefined;
  const last = m.last_price_dollars ? parseFloat(m.last_price_dollars) : m.last_price != null ? m.last_price / 100 : undefined;
  const selected = selectObservedQuotePrice({ last, bid, ask });
  if (selected.price === undefined) return undefined;
  return {
    symbol: m.ticker,
    price: selected.price,
    bid,
    ask,
    volume: m.volume_24h_fp,
    provider: "kalshi"
  };
}

export class KalshiBrokerGateway implements BrokerGateway {
  readonly ordersListIncludesTerminal = true;
  private config: KalshiConfig;
  private label: string;
  private environment: KalshiEnv;

  constructor(
    private userId: string,
    private connectedAccountId?: string
  ) {
    const acct = connectedAccountId ? getConnectedAccount(connectedAccountId, userId) : undefined;
    this.environment = acct?.environment === "live" ? "prod" : "demo";
    this.label = acct?.label || (this.environment === "prod" ? "Kalshi Live" : "Kalshi Demo");

    const keyId = acct?.apiKey?.trim() || process.env.KALSHI_API_KEY_ID?.trim();
    const pem = acct?.apiSecret?.replace(/\\n/g, "\n").trim() || process.env.KALSHI_PRIVATE_KEY_PEM?.replace(/\\n/g, "\n").trim();

    this.config = {
      env: this.environment,
      baseUrl: kalshiApiBase(this.environment),
      keyId: keyId || undefined,
      privateKeyPem: pem || undefined
    };
  }

  private async authenticatedFetch<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>
  ): Promise<T | null> {
    const url = `${this.config.baseUrl}${path}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        ...kalshiAuthHeaders(this.config, method, path)
      };

      let reqBody: string | undefined;
      if (body && method === "POST") {
        headers["Content-Type"] = "application/json";
        reqBody = JSON.stringify(body);
      }

      const started = Date.now();
      const res = await fetch(url, {
        method,
        headers,
        body: reqBody,
        cache: "no-store",
        signal: controller.signal
      });

      if (!res.ok) {
        await res.text().catch(() => "");
        recordBrokerCall("kalshi", `${method} ${path}`, Date.now() - started, "failure");
        logWarn("broker.call", { broker: "kalshi", method, path, status: res.status });
        return null;
      }

      recordBrokerCall("kalshi", `${method} ${path}`, Date.now() - started, "success");
      return (await res.json()) as T;
    } catch (err) {
      recordBrokerCall("kalshi", `${method} ${path}`, 0, "failure");
      logError("broker.call", {
        broker: "kalshi",
        method,
        path,
        error: err instanceof Error ? err.message : String(err)
      });
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  async getAccounts(): Promise<BrokerageAccount[]> {
    const caps = mergeAccountCapabilities("kalshi", { eventContracts: true });
    return [
      {
        accountNumber: this.config.keyId ? `kalshi-${this.config.keyId.slice(0, 8)}` : "kalshi-account",
        label: this.label,
        agenticAllowed: true,
        capabilities: caps
      }
    ];
  }

  async getPortfolio(accountNumber: string): Promise<Portfolio> {
    const balanceData = await this.authenticatedFetch<{ balance?: number; balance_dollars?: string }>(
      "GET",
      "/portfolio/balance"
    );

    // Broker truth only: cash is whatever Kalshi reports. When the read fails or is
    // absent (including a keyless demo account), cash is unknown -> 0, never an
    // invented practice balance (never-fabricate convention).
    let cash = 0;
    if (balanceData?.balance_dollars != null) {
      cash = parseFloat(balanceData.balance_dollars) || 0;
    } else if (balanceData?.balance != null) {
      cash = balanceData.balance / 100;
    }

    const positions = await this.getEquityPositions(accountNumber);
    const equityMarketValue = positions.reduce((sum, p) => sum + p.marketValue, 0);

    return {
      accountNumber,
      totalMarketValue: cash + equityMarketValue,
      buyingPower: cash,
      equityMarketValue,
      optionMarketValue: 0,
      cash
    };
  }

  async getEquityPositions(_accountNumber: string): Promise<EquityPosition[]> {
    const posData = await this.authenticatedFetch<{
      market_positions?: Array<{
        ticker: string;
        position: number;
        market_exposure?: number;
        market_exposure_dollars?: string;
        realized_pnl?: number;
        total_traded?: number;
        fees_paid?: number;
      }>;
    }>("GET", "/portfolio/positions");

    if (!posData?.market_positions) return [];

    return posData.market_positions
      .filter((p) => p.position !== 0)
      .map((p) => {
        // Broker truth only: exposure (and the average cost derived from it) is
        // reported by Kalshi. When the broker does not report an exposure the
        // value is unknown — quantity still renders, price/value stay unknown
        // (marketValueSource "unknown"), never a fabricated 0.5 or divided zero.
        const exposureKnown = p.market_exposure_dollars != null || p.market_exposure != null;
        const exposure = exposureKnown
          ? p.market_exposure_dollars != null
            ? parseFloat(p.market_exposure_dollars) || 0
            : (p.market_exposure ?? 0) / 100
          : 0;
        const avgCost = exposureKnown && p.position !== 0 ? Math.abs(exposure / p.position) : 0;

        return {
          symbol: p.ticker,
          quantity: p.position,
          averageCost: avgCost,
          marketValue: exposure,
          ...(exposureKnown ? {} : { marketValueSource: "unknown" as const }),
          sector: "Event Contracts",
          industry: "Kalshi"
        };
      });
  }

  async getEquityOrders(_accountNumber: string, options?: GetEquityOrdersOptions): Promise<EquityOrder[]> {
    const collected: Array<{
      order_id: string;
      client_order_id?: string;
      ticker: string;
      side: "yes" | "no";
      action: "buy" | "sell";
      type: "limit" | "market";
      yes_price?: number;
      no_price?: number;
      yes_price_dollars?: string;
      no_price_dollars?: string;
      count: number;
      status: string;
      created_time: string;
      last_update_time?: string;
    }> = [];
    let cursor = "";
    for (let page = 0; page < BROKER_ORDER_PAGE_CAP; page++) {
      const path = `/portfolio/orders?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const orderData = await this.authenticatedFetch<{
        orders?: typeof collected;
        cursor?: string;
      }>("GET", path);
      const batch = orderData?.orders ?? [];
      collected.push(...batch);
      cursor = orderData?.cursor ?? "";
      if (!cursor || batch.length === 0) break;
    }

    const mapped: EquityOrder[] = collected.map((o) => {
      let limitPrice: number | undefined;
      if (o.side === "yes") {
        limitPrice = o.yes_price_dollars ? parseFloat(o.yes_price_dollars) : o.yes_price ? o.yes_price / 100 : undefined;
      } else {
        limitPrice = o.no_price_dollars ? parseFloat(o.no_price_dollars) : o.no_price ? o.no_price / 100 : undefined;
      }

      return {
        id: o.order_id,
        symbol: o.ticker,
        side: o.action === "buy" ? (o.side === "no" ? "short" : "buy") : (o.side === "no" ? "cover" : "sell"),
        type: o.type === "limit" ? "limit" : "market",
        state: o.status,
        quantity: o.count,
        limitPrice,
        createdAt: o.created_time,
        updatedAt: o.last_update_time,
        clientOrderId: o.client_order_id
      };
    });
    return scopeBrokerOrders(mapped, options, (state) => isLiveOrderState(state));
  }

  async getEquityQuotes(_accountNumber: string, symbols: string[]): Promise<Record<string, BrokerQuote>> {
    const out: Record<string, BrokerQuote> = {};
    if (symbols.length === 0) return out;

    for (const chunk of chunkBrokerSymbols(symbols)) {
      const marketsData = await this.authenticatedFetch<{
      markets?: Array<{
        ticker: string;
        yes_bid?: number;
        yes_ask?: number;
        last_price?: number;
        yes_bid_dollars?: string;
        yes_ask_dollars?: string;
        last_price_dollars?: string;
        volume_24h_fp?: number;
        open_interest_fp?: number;
        status?: string;
      }>;
      }>("GET", `/markets?tickers=${encodeURIComponent(chunk.join(","))}`);

      if (marketsData?.markets) {
        for (const m of marketsData.markets) {
          const quote = kalshiQuoteFromMarket(m);
          if (quote) out[m.ticker] = { ...quote, fetchedAt: new Date().toISOString() };
        }
      }
    }

    return out;
  }

  async getEquityTradability(_accountNumber: string, symbols: string[]): Promise<Record<string, { tradable: boolean; fractional: boolean; reason?: string }>> {
    const res: Record<string, { tradable: boolean; fractional: boolean; reason?: string }> = {};
    for (const s of symbols) {
      res[s] = { tradable: true, fractional: false };
    }
    return res;
  }

  async reviewEquityOrder(input: EquityOrderInput): Promise<ReviewedOrder> {
    const count = Math.max(1, Math.round(input.quantity ?? 1));
    const estimatedPrice = input.limitPrice ?? 0.5;
    const estimatedNotional = count * estimatedPrice;

    return {
      estimatedNotional,
      alerts: [KALSHI_INFORMATION_ONLY_MESSAGE],
      raw: { count, estimatedPrice }
    };
  }

  /**
   * Refuse placement BEFORE any broker network call (owner ruling 2026-12-16).
   * No order id is ever synthesized and no fill is ever fabricated: a refused
   * placement produces no ExecutedOrder at all, so callers classify it as a
   * blocked proposal and nothing consumes the daily cap.
   */
  async placeEquityOrder(input: EquityOrderInput & { refId: string }): Promise<ExecutedOrder> {
    audit(
      "kalshi_order_placement_refused",
      {
        refId: input.refId,
        ticker: input.symbol,
        side: input.side,
        type: input.type,
        reason: "information_only_venue"
      },
      this.userId,
      this.connectedAccountId
    );
    throw new Error(KALSHI_INFORMATION_ONLY_MESSAGE);
  }

  async cancelEquityOrder(_accountNumber: string, orderId: string): Promise<ExecutedOrder> {
    // Cancelling stays available (risk-reducing — leftover resting orders from
    // before the halt), but the receipt is broker truth: a failed/unknown
    // cancel is reported as failed, never as a fabricated "canceled".
    const res = await this.authenticatedFetch<unknown>("DELETE", `/portfolio/orders/${encodeURIComponent(orderId)}`);

    if (!res) {
      audit("kalshi_order_cancel_failed", { orderId, reason: "request_failed_or_rejected" }, this.userId);
      return {
        orderId,
        refId: crypto.randomUUID(),
        state: "failed",
        raw: { orderId, canceled: false }
      };
    }

    audit("kalshi_order_cancelled", { orderId }, this.userId);

    return {
      orderId,
      refId: crypto.randomUUID(),
      state: "canceled",
      raw: { orderId }
    };
  }
}

export function getKalshiGateway(userId: string, connectedAccountId?: string): KalshiBrokerGateway {
  return new KalshiBrokerGateway(userId, connectedAccountId);
}
