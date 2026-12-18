/**
 * Kalshi event-contract trading — SEPARATE from equity BrokerGateway.
 *
 * INFORMATION-ONLY (owner ruling 2026-12-16): `placeKalshiEventOrder` is
 * disabled at the source — it returns a blocked result before any policy
 * evaluation, credential check, or network call, so no strategy path can
 * trade through it. `cancelKalshiEventOrder` stays available (risk-reducing:
 * it can still clean up leftover resting orders from before the halt).
 * Kalshi remains a market-information source via kalshi.ts / kalshi-macro.ts.
 */

import { audit } from "./db";
import {
  getKalshiConfig,
  kalshiApiBase,
  kalshiAuthHeaders,
  type KalshiConfig
} from "./kalshi";

/**
 * Owner ruling 2026-12-16: Kalshi is for market information, not trade
 * execution. Placement stops here, before any broker call.
 */
export const KALSHI_INFORMATION_ONLY_BLOCK_REASON =
  "Kalshi is an information-only venue (owner ruling, Dec 16, 2026).\u00A0 Event-contract order placement is disabled and no order was sent to Kalshi.";

export type KalshiContractSide = "yes" | "no";
export type KalshiOrderAction = "buy" | "sell";

export interface KalshiEventOrderInput {
  ticker: string;
  side: KalshiContractSide;
  action: KalshiOrderAction;
  count: number;
  type?: "limit" | "market";
  /** Integer cents 1-99 for the chosen side. Required for limit. */
  priceCents?: number;
  clientOrderId?: string;
}

export interface KalshiOrderPolicy {
  eventContractsEnabled?: boolean;
  kalshiLiveOrdersEnabled?: boolean;
}

export interface KalshiOrderResult {
  status: "dry_run" | "paper" | "live" | "blocked";
  reason?: string;
  orderId?: string;
  clientOrderId?: string;
  submitted?: Record<string, unknown>;
  raw?: unknown;
}

const REQUEST_TIMEOUT_MS = 10_000;

type EnvMap = Record<string, string | undefined>;
function asProcessEnv(env: EnvMap): NodeJS.ProcessEnv {
  return env as NodeJS.ProcessEnv;
}

export function kalshiLiveOrdersEnvEnabled(env: EnvMap = process.env): boolean {
  const raw = env.KALSHI_LIVE_ORDERS?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function evaluateKalshiOrderPolicy(
  policy: KalshiOrderPolicy,
  env: EnvMap = process.env
): { allowed: true; live: false } | { allowed: true; live: true } | { allowed: false; reason: string } {
  if (policy.eventContractsEnabled !== true) {
    return { allowed: false, reason: "Event-contract trading is off. Enable Event Contracts in Guardrails for paper/dry-run." };
  }
  const config = getKalshiConfig(asProcessEnv(env));
  if (!config) {
    return { allowed: false, reason: "Kalshi is unconfigured (set KALSHI_ENV=demo or prod)." };
  }
  if (!config.keyId || !config.privateKeyPem) {
    return { allowed: false, reason: "Kalshi trading needs KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY_PEM. Market-data-only config cannot place orders." };
  }
  const live = kalshiLiveOrdersEnvEnabled(env) && policy.kalshiLiveOrdersEnabled === true;
  return { allowed: true, live };
}

export function assertKalshiOrderInput(input: KalshiEventOrderInput): string | undefined {
  if (!input.ticker.trim()) return "ticker is required.";
  if (!Number.isInteger(input.count) || input.count <= 0) return "count must be a positive integer contract count.";
  if ((input.type ?? "limit") === "limit") {
    const px = input.priceCents;
    if (!(typeof px === "number" && Number.isInteger(px) && px > 0 && px < 100)) {
      return "limit orders require priceCents as an integer in 1-99.";
    }
  }
  return undefined;
}

export async function kalshiSignedRequest(
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { body?: unknown; config?: KalshiConfig; fetchImpl?: typeof fetch } = {}
): Promise<{ ok: boolean; status: number; body: unknown } | null> {
  const config = options.config ?? getKalshiConfig();
  if (!config) return null;
  const url = `${config.baseUrl}${path}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...kalshiAuthHeaders(config, method, new URL(url).pathname)
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const fetchImpl = options.fetchImpl ?? fetch;
    const res = await fetchImpl(url, {
      method,
      cache: "no-store",
      signal: controller.signal,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, body: parsed };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function placeKalshiEventOrder(input: {
  order: KalshiEventOrderInput;
  policy: KalshiOrderPolicy;
  userId?: string;
  connectedAccountId?: string;
  env?: EnvMap;
  fetchImpl?: typeof fetch;
}): Promise<KalshiOrderResult> {
  // Disabled at the source (owner ruling 2026-12-16): Kalshi is information-only.
  // This returns before input validation, policy evaluation, credential checks, and
  // any network call — no dry-run receipts, no synthesized client order ids, no
  // broker submission. No strategy path can trade through this module.
  void input;
  return {
    status: "blocked",
    reason: KALSHI_INFORMATION_ONLY_BLOCK_REASON
  };
}

export async function cancelKalshiEventOrder(input: {
  orderId: string;
  policy: KalshiOrderPolicy;
  userId?: string;
  connectedAccountId?: string;
  env?: EnvMap;
  fetchImpl?: typeof fetch;
}): Promise<KalshiOrderResult> {
  const decision = evaluateKalshiOrderPolicy(input.policy, input.env ?? process.env);
  if (!decision.allowed) return { status: "blocked", reason: decision.reason };
  if (!decision.live) {
    audit("kalshi_order_cancel_dry_run", { orderId: input.orderId }, input.userId, input.connectedAccountId);
    return { status: "dry_run", orderId: input.orderId, reason: "Live Kalshi orders are off. Cancel was a dry-run." };
  }
  const res = await kalshiSignedRequest("DELETE", `/portfolio/orders/${encodeURIComponent(input.orderId)}`, {
    config: getKalshiConfig(input.env ? asProcessEnv(input.env) : undefined),
    fetchImpl: input.fetchImpl
  });
  if (!res) return { status: "blocked", reason: "Kalshi cancel request failed (network or unconfigured)." };
  if (!res.ok) return { status: "blocked", reason: `Kalshi rejected the cancel (HTTP ${res.status}).`, raw: res.body };
  audit("kalshi_order_cancelled", { orderId: input.orderId }, input.userId, input.connectedAccountId);
  return { status: "live", orderId: input.orderId, raw: res.body };
}

export { kalshiApiBase };
