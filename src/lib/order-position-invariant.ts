// POSITION INVARIANT at the single placement choke point (broker.ts getBrokerGateway).
//
// Every app-originated order — the autopilot inline placement, the approval lane's
// executeProposal, stale-exit market replacements, broker protective stops, and synthetic
// stops — reaches the broker through getBrokerGateway's placeEquityOrder.  This wrapper reads
// the account's CURRENT broker position for the order's symbol just before placement and holds
// four correctness rules (not guardrails — each prevents an order the user never intended):
//
//   1. A sell only ever reduces a long.  Sell with no long held -> refused (it would open a
//      SHORT; Alpaca infers open/close from the position, so a "sell" of a flat symbol IS a short
//      sale).  Sell above the held long -> clamped to the exact broker quantity.  Sell against a
//      held short -> refused with the correct verb ("cover").
//   2. A cover only ever reduces a short.  Cover with no short held -> refused (it would buy a
//      LONG).  Cover above the held short -> clamped.
//   3. A buy against a held short (quantity <= the short) IS a cover: it is re-expressed as side
//      "cover" (Tradier needs buy_to_cover; Alpaca's wire side is "buy" either way).  A DOLLAR-sized
//      buy (deterministic sizing turns every autopilot buy into one) resolves against the short's
//      own per-share value first: at most the short -> a whole-share cover of that many shares;
//      larger than the short -> unchanged (the broker judges a reversal, exactly as for a quantity
//      buy above the short).
//   4. Closing orders carry no bracket legs (Alpaca 422 "bracket orders must be entry orders"),
//      and a closing MARKET order carries no limit/stop price (Alpaca 422 "market orders require
//      no stop or limit price").  A full-exit DOLLAR order resolves to the exact held quantity so
//      the broker's own dollars->shares rounding cannot overshoot the position (Alpaca 403
//      "insufficient qty").
//
// Production receipts (Alpaca Paper PA33IDTHMFK9, long-only mandate): the 2026-07-08 PG
// standalone MARKET SELL 12 placed while the account held zero PG (filled at the open -> a
// 12-share short held until 2026-09-24); twelve buy-to-cover proposals refused 422 "bracket
// orders must be entry orders"; two 422 "market orders require no stop or limit price"; and the
// 2026-09-21 VZ $1.34 full exit refused 403 (requested 0.027910851, available 0.02778376).
//
// LATENCY: the read is FRESH (one getEquityPositions per placement, no cache).  A cached snapshot
// is exactly the hazard being closed: two sells of the same symbol a second apart would both see
// the pre-fill long, and the second would short.  Placements are a handful per run, so the extra
// broker read (~100-300 ms on Alpaca REST) is cheap next to an unintended position.
//
// READ FAILURE (fail-open vs fail-closed, per side and broker).  A fail-closed refusal is code
// "position_unverified": nothing reached the broker and the cause is transient, so the lanes book
// it as retryable "not_placed", never terminal "blocked" (isRetryablePositionInvariantError):
//   - buy / short: fail OPEN.  A buy is only reshaped when a short is proven; a short is never
//     inspected.
//   - sell / cover on Alpaca (and the test broker): fail CLOSED, unless the caller passes
//     `verifiedPositionQuantity` from a position read it just made (protective stops, synthetic
//     stops, stale-exit replacements).  Alpaca infers open vs close from the position, so an
//     unverified sell can silently open a short — the PG incident.  A protective exit of a
//     quantity the caller just verified must not be blocked by a transient read failure.
//   - sell / cover on Tradier and Robinhood: fail OPEN.  Their wire verbs are explicit (Tradier
//     sell vs sell_short / buy vs buy_to_cover; Robinhood cannot short), so the broker itself
//     refuses a close with nothing to close — no unintended position can open.
//
// Brokers outside POSITION_INVARIANT_BROKERS (eToro, Public, Webull, Kalshi) pass through
// untouched: their position shapes/sign conventions are unverified here, and a wrong read would
// block real exits.  Cancels are never inspected (risk-reducing).

import { audit } from "./db";
import { normalizeSymbol } from "./money";
import {
  OrderValidationError,
  type BrokerGateway,
  type EquityOrderInput,
  type EquityPosition,
  type ExecutedOrder,
  type OrderSide,
  type TradeProposal,
  type TradingPolicy
} from "./types";

/** Alpaca's fractional granularity is 1e-9 shares; anything smaller is float noise. */
const QTY_EPSILON = 1e-9;

/**
 * A dollar-amount exit within this fraction of the held market value is a FULL exit: the dollar
 * figure was computed from an earlier quote, so a <= 2% shortfall is price drift, not an intent
 * to leave dust behind (the VZ proposal: $1.34 against a $1.3339 position).
 */
const FULL_EXIT_DOLLAR_TOLERANCE = 0.02;

/** Brokers whose position reads and sign conventions (short = negative quantity) are verified. */
const POSITION_INVARIANT_BROKERS = new Set(["alpaca", "alpaca-mcp", "tradier", "robinhood", "test"]);

/** Brokers that infer open-vs-close from the position (a flat "sell" is a short sale). */
const POSITION_INFERRED_SIDE_BROKERS = new Set(["alpaca", "alpaca-mcp", "test"]);

/** Brokers that cannot hold an equity short: a buy there can never be a cover, so no read for buys. */
const NO_SHORT_BROKERS = new Set(["robinhood"]);

export type PositionInvariantRefusalCode =
  | "sell_without_long"
  | "sell_against_short"
  | "cover_without_short"
  | "position_unverified"
  | "dollar_exit_unpriced";

export type PositionInvariantReceiptKind =
  | "quantity_clamped_to_position"
  | "dollar_exit_resolved_to_quantity"
  | "dollar_amount_dropped_qty_wins"
  | "buy_against_short_is_cover"
  | "closing_bracket_legs_stripped"
  | "closing_market_price_fields_stripped";

export interface PositionInvariantReceipt {
  kind: PositionInvariantReceiptKind;
  detail: string;
  changedFields: string[];
}

/** The account's signed position in the order's symbol (short = negative). */
export interface HeldPosition {
  signedQuantity: number;
  /** Broker market value (negative for a short on Alpaca). Used only for dollar full-exit resolution. */
  marketValue?: number;
  /** "broker" = fresh placement-time read; "caller" = the caller's own just-verified read. */
  source?: "broker" | "caller";
  /**
   * false when any matched row's market value is a cost-basis fallback (no live quote). Such a
   * value must not size a dollar exit. Absent/true = live or broker-reported.
   */
  marketValuePriced?: boolean;
}

/**
 * A deterministic pre-submission refusal.  Extends OrderValidationError so the strategy and
 * approval lanes classify it as proposal status "blocked" (the broker was never contacted).
 */
export class OrderPositionInvariantError extends OrderValidationError {
  readonly code: PositionInvariantRefusalCode;
  constructor(message: string, code: PositionInvariantRefusalCode) {
    super(message);
    this.name = "OrderPositionInvariantError";
    this.code = code;
  }
}

function formatQty(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(9)));
}

function hasBracketLegs(input: Pick<EquityOrderInput, "bracketTakeProfit" | "bracketStopLoss" | "bracketStopLimit">): boolean {
  return input.bracketTakeProfit != null || input.bracketStopLoss != null || input.bracketStopLimit != null;
}

function stripLegs<T extends Pick<EquityOrderInput, "bracketTakeProfit" | "bracketStopLoss" | "bracketStopLimit">>(
  input: T
): { next: T; changedFields: string[] } {
  const changedFields = (["bracketTakeProfit", "bracketStopLoss", "bracketStopLimit"] as const).filter(
    (field) => input[field] != null
  );
  const next = { ...input };
  delete next.bracketTakeProfit;
  delete next.bracketStopLoss;
  delete next.bracketStopLimit;
  return { next, changedFields };
}

type DollarResolution = { kind: "full" | "partial"; quantity: number } | { kind: "exceeds" };

/**
 * Resolve a dollar-sized close against a held position (absolute quantity and market value) to a
 * share quantity, using the position's OWN per-share value.  Within FULL_EXIT_DOLLAR_TOLERANCE of
 * the whole position -> the exact held quantity; beyond it -> "exceeds"; below it -> that many
 * shares, floored to whole shares when the position is whole shares (an equity short always is).
 * undefined when it cannot be priced honestly or rounds to zero shares.
 */
function resolveDollarsAgainstHeld(dollarAmount: number, heldQuantity: number, heldMarketValue: number): DollarResolution | undefined {
  if (!(dollarAmount > 0) || !(heldQuantity > 0) || !(heldMarketValue > 0)) return undefined;
  if (dollarAmount > heldMarketValue * (1 + FULL_EXIT_DOLLAR_TOLERANCE)) return { kind: "exceeds" };
  if (dollarAmount >= heldMarketValue * (1 - FULL_EXIT_DOLLAR_TOLERANCE)) return { kind: "full", quantity: heldQuantity };
  const raw = dollarAmount / (heldMarketValue / heldQuantity);
  const wholeShares = Math.abs(heldQuantity - Math.round(heldQuantity)) < QTY_EPSILON;
  const quantity = Math.min(heldQuantity, wholeShares ? Math.floor(raw + QTY_EPSILON) : Math.floor(raw * 1e9) / 1e9);
  return quantity > 0 ? { kind: "partial", quantity } : undefined;
}

/** Sized by dollars: a positive dollarAmount and no positive share quantity. */
function isDollarSized<T extends Pick<EquityOrderInput, "quantity" | "dollarAmount">>(order: T): order is T & { dollarAmount: number } {
  return !(order.quantity != null && order.quantity > 0) && order.dollarAmount != null && order.dollarAmount > 0;
}

/**
 * When an explicit positive quantity is authoritative, drop a leftover dollarAmount so review
 * and broker adapters size from the same field. The held-position clamp still bounds the shares.
 */
function dropDollarAmountWhenQuantityWins(
  input: EquityOrderInput,
  receipts: PositionInvariantReceipt[]
): EquityOrderInput {
  const dollars = input.dollarAmount;
  if (!(input.quantity != null && input.quantity > 0) || dollars == null) return input;
  const { dollarAmount: _droppedDollars, ...withoutDollars } = input;
  const next: EquityOrderInput = withoutDollars;
  receipts.push({
    kind: "dollar_amount_dropped_qty_wins",
    detail:
      `The order carried both ${formatQty(input.quantity)} shares and $${dollars.toFixed(2)}; ` +
      "the share count is authoritative, so the dollar amount was dropped.",
    changedFields: ["dollarAmount"]
  });
  return next;
}

/**
 * True for a fail-closed refusal caused by a failed position read (`position_unverified`): nothing
 * reached the broker and the cause is transient, so the lanes book it retryable "not_placed", not
 * terminal "blocked".
 */
export function isRetryablePositionInvariantError(error: unknown): error is OrderPositionInvariantError {
  return error instanceof OrderPositionInvariantError && error.code === "position_unverified";
}

/**
 * The strategist's side enum for this run.  A long-only venue offers buy/sell, but an account can
 * still HOLD a short (the PG short, opened by a flat sell before the choke point existed).  The
 * prompt tells the model to close it with "cover", so the schema must offer "cover" while such a
 * short is held (policy.ts always permits a risk-reducing cover).  Parked venues (no sides) stay
 * parked; shorting-enabled venues already carry cover.
 */
export function proposalSidesForHeldPositions(sides: OrderSide[], positions: EquityPosition[]): OrderSide[] {
  if (sides.length === 0 || sides.includes("cover")) return sides;
  const holdsShort = positions.some((position) => Number(position.quantity) < -QTY_EPSILON);
  return holdsShort ? [...sides, "cover"] : sides;
}

/**
 * Share-class identity for a position match. Internal books are hyphenated (BRK-B, the form
 * Alpaca and Tradier reads are canonicalized to). An order can still arrive as BRK.B. Treating
 * those as different symbols makes a held long look flat, so the choke point refuses the exit
 * as a short it would otherwise have clamped.
 */
function positionKey(symbol: string): string {
  return normalizeSymbol(symbol).replace(/\./g, "-");
}

/** Signed held quantity for one symbol from a broker position list (short = negative). */
export function heldPositionFor(positions: EquityPosition[], symbol: string): HeldPosition {
  const target = positionKey(symbol);
  let signedQuantity = 0;
  let marketValue = 0;
  let matched = 0;
  let marketValuePriced = true;
  for (const position of positions) {
    if (positionKey(position.symbol) !== target) continue;
    const quantity = Number(position.quantity);
    if (!Number.isFinite(quantity)) continue;
    matched += 1;
    // One row per symbol is the norm; keep the broker's own number (no arithmetic) so a
    // fractional clamp sends the exact broker quantity string.
    signedQuantity = matched === 1 ? quantity : signedQuantity + quantity;
    const value = Number(position.marketValue);
    if (Number.isFinite(value)) marketValue = matched === 1 ? value : marketValue + value;
    // Absent source = broker-reported/live price. Any non-quote marker ("cost_basis",
    // "unknown") means the number is not a market price and must not size a dollar exit.
    if (position.marketValueSource != null && position.marketValueSource !== "quote") marketValuePriced = false;
  }
  return { signedQuantity, marketValue, source: "broker", ...(marketValuePriced ? {} : { marketValuePriced: false }) };
}

/**
 * Pure: apply the position invariant to one order.  Returns the (possibly reshaped) order plus a
 * receipt per change, or throws OrderPositionInvariantError.  `position` undefined means the
 * position could not be verified.  Never mutates `order`; never forwards `verifiedPositionQuantity`.
 *
 * `resolvePartialDollarExits` is for brokers with no notional field (Tradier). A partial dollar
 * exit left as dollars is sized from the limit price, and a limit below the position price sells
 * more shares than are held. The position's own per-share value is the cap.
 */
export function applyPositionInvariant(
  order: EquityOrderInput,
  position: HeldPosition | undefined,
  options?: { resolvePartialDollarExits?: boolean }
): { input: EquityOrderInput; receipts: PositionInvariantReceipt[] } {
  const { verifiedPositionQuantity: _hint, ...rest } = order;
  void _hint;
  let input: EquityOrderInput = rest;
  const receipts: PositionInvariantReceipt[] = [];
  const symbol = normalizeSymbol(order.symbol);
  const side = order.side;
  const finish = (): { input: EquityOrderInput; receipts: PositionInvariantReceipt[] } => ({
    input: dropDollarAmountWhenQuantityWins(input, receipts),
    receipts
  });

  if (side === "short") return finish();

  if (!position) {
    if (side === "buy") return finish();
    throw new OrderPositionInvariantError(
      `${symbol} ${side.toUpperCase()} not placed: could not verify the broker's ${symbol} position just before placement, ` +
        `and a ${side} of an unverified position can open an unintended ${side === "sell" ? "SHORT" : "LONG"}.  ` +
        "Nothing was sent to the broker, so this is safe to retry once the position read succeeds.",
      "position_unverified"
    );
  }

  const held = position.signedQuantity;
  const heldLong = held > QTY_EPSILON ? held : 0;
  const heldShort = held < -QTY_EPSILON ? -held : 0;
  const heldMarketValue = Math.abs(Number(position.marketValue ?? 0));

  let closingSide: "sell" | "cover";
  let closable: number;
  if (side === "buy") {
    // A buy only changes shape when it provably closes (part of) a held short.
    if (!(heldShort > 0)) return finish();
    let quantity = input.quantity;
    // Read dollars without isDollarSized() so input stays EquityOrderInput (optional dollarAmount).
    const buyDollars = input.dollarAmount;
    const dollarSizedBuy = buyDollars != null && buyDollars > 0 && !(input.quantity != null && input.quantity > 0);
    if (dollarSizedBuy && position.marketValuePriced === false) {
      // The short's value is a cost-basis fallback (quote failure), not a market price. Sizing a
      // cover from it can buy several times the intended dollars, and whether the buy exceeds
      // the short cannot be told either, so it is refused as retryable (ST-4616). A zero or
      // negative quantity alongside the dollars does not make it a share order.
      throw new OrderPositionInvariantError(
        `${symbol} BUY not placed: the account is short ${formatQty(heldShort)} ${symbol} and no live quote priced it ` +
          `(the position value is cost basis), so a $${buyDollars.toFixed(2)} buy cannot be sized against the short safely.  ` +
          "Nothing was sent to the broker, so this is safe to retry once quotes recover.",
        "position_unverified"
      );
    }
    if (dollarSizedBuy) {
      // Dollar-sized buy (the autopilot's default sizing): resolve it against the short's own
      // per-share value before deciding.  Unpriceable, sub-share, or larger than the short ->
      // unchanged, exactly like a quantity buy above the short.  A stale zero/negative quantity
      // is replaced by the resolved share count.
      const resolved = resolveDollarsAgainstHeld(buyDollars, heldShort, heldMarketValue);
      if (!resolved || resolved.kind === "exceeds") return finish();
      const { dollarAmount: _resolvedDollars, ...withoutDollars } = input;
      const next: EquityOrderInput = { ...withoutDollars, quantity: resolved.quantity };
      input = next;
      quantity = resolved.quantity;
      receipts.push({
        kind: "dollar_exit_resolved_to_quantity",
        detail:
          `$${buyDollars.toFixed(2)} buy against a $${heldMarketValue.toFixed(2)} ${symbol} short ` +
          (resolved.kind === "full" ? "is a full cover" : "is a partial cover") +
          `; placed as ${formatQty(resolved.quantity)} shares.`,
        changedFields: ["dollarAmount", "quantity"]
      });
    }
    if (quantity == null || !(quantity > 0) || quantity > heldShort + QTY_EPSILON) {
      return finish();
    }
    input = { ...input, side: "cover" };
    receipts.push({
      kind: "buy_against_short_is_cover",
      detail: `The account is short ${formatQty(heldShort)} ${symbol}; a buy of ${formatQty(quantity)} closes it, so it is placed as a cover.`,
      changedFields: ["side"]
    });
    closingSide = "cover";
    closable = heldShort;
  } else if (side === "sell") {
    // A sell of a held short keeps the terminal verb refusal even when the short is unpriced:
    // at the choke point a sell can never become a cover. The autopilot's long-only market sell
    // that normalization WOULD flip is held back before normalization instead
    // (holdUnpricedShortDollarProposals), as retryable position_unverified (ST-4616).
    if (heldShort > 0) {
      throw new OrderPositionInvariantError(
        `${symbol} SELL refused: the account is SHORT ${formatQty(heldShort)} ${symbol}, and a sell would ADD to the short, not close it.  ` +
          `Close a short with side "cover" (up to ${formatQty(heldShort)} shares).  Nothing was sent to the broker.`,
        "sell_against_short"
      );
    }
    if (!(heldLong > 0)) {
      throw new OrderPositionInvariantError(
        `${symbol} SELL refused: the account holds no ${symbol} long, so this sell would open a SHORT nobody intended.  ` +
          "Nothing was sent to the broker.  (An intended short is side \"short\".)",
        "sell_without_long"
      );
    }
    closingSide = "sell";
    closable = heldLong;
  } else {
    // cover
    if (!(heldShort > 0)) {
      throw new OrderPositionInvariantError(
        `${symbol} COVER refused: the account holds no ${symbol} short (position ${formatQty(held)}), so this buy-to-cover ` +
          "would open a LONG (or add to one) instead of closing a short.  Nothing was sent to the broker.",
        "cover_without_short"
      );
    }
    closingSide = "cover";
    closable = heldShort;
  }

  // Full-exit dollar orders resolve to the exact held quantity. A partial dollar exit on a broker
  // with no notional field is resolved from the position's own per-share value, or refused: leaving
  // the dollars for the adapter lets a cheap limit or quote turn them into more shares than are held.
  // A cost-basis fallback (quote failure) is the entry price, not the market price. Sizing from
  // it can under- or over-exit, and it can even misread a partial as a full exit, so a dollar
  // exit on an unpriced position is refused as retryable before either branch below. This does
  // not depend on `resolvePartialDollarExits`: the full-exit check also reads the value. A zero
  // or negative quantity alongside the dollars is still a dollar order here. An explicit positive
  // quantity is left alone so the existing clamp (not dollar resolution) bounds it; leftover
  // dollarAmount is dropped on the way out so review and the broker both size by shares.
  // Read dollars without isDollarSized() so input.dollarAmount stays optional (TS2790).
  const dollars = input.dollarAmount;
  if (dollars != null && dollars > 0 && !(input.quantity != null && input.quantity > 0)) {
    if (position.marketValuePriced === false) {
      throw new OrderPositionInvariantError(
        `${symbol} ${closingSide.toUpperCase()} not placed: no live quote priced the held ${formatQty(closable)} ${symbol} shares ` +
          `(the position value is cost basis), so a $${dollars.toFixed(2)} exit cannot be sized safely.  ` +
          "Nothing was sent to the broker, so this is safe to retry once quotes recover.",
        "position_unverified"
      );
    }
    // Drop only a stale zero/negative quantity so the exit is resolved below (or left as dollars)
    // and never sent as a share count of 0 or less. Every resolution below is capped at the held
    // quantity, and the clamp after it too.
    if (input.quantity != null && input.quantity <= 0) {
      const { quantity: _staleQuantity, ...withoutQuantity } = input;
      input = withoutQuantity;
    }
    const fullExit = heldMarketValue > 0 && dollars >= heldMarketValue * (1 - FULL_EXIT_DOLLAR_TOLERANCE);
    if (fullExit) {
      const { dollarAmount: _fullExitDollars, ...withoutDollars } = input;
      input = { ...withoutDollars, quantity: closable };
      receipts.push({
        kind: "dollar_exit_resolved_to_quantity",
        detail: `$${dollars.toFixed(2)} ${closingSide} of a $${heldMarketValue.toFixed(2)} position is a full exit; placed as the exact held quantity ${formatQty(closable)}.`,
        changedFields: ["dollarAmount", "quantity"]
      });
    } else if (options?.resolvePartialDollarExits) {
      const resolved =
        heldMarketValue > 0 ? resolveDollarsAgainstHeld(dollars, closable, heldMarketValue) : undefined;
      if (resolved?.kind === "partial") {
        const { dollarAmount: _partialDollars, ...withoutDollars } = input;
        input = { ...withoutDollars, quantity: resolved.quantity };
        receipts.push({
          kind: "dollar_exit_resolved_to_quantity",
          detail:
            `$${dollars.toFixed(2)} ${closingSide} of a $${heldMarketValue.toFixed(2)} position is a partial exit; ` +
            `placed as ${formatQty(resolved.quantity)} shares so dollar sizing cannot exceed the position.`,
          changedFields: ["dollarAmount", "quantity"]
        });
      } else {
        // A caller-hinted position comes from a FAILED broker read (quantity only, no value), so
        // the refusal is transient and retryable like any other unverified read. Only a
        // broker-verified position that still cannot be priced is the terminal code.
        const unverified = position.source === "caller";
        throw new OrderPositionInvariantError(
          `${symbol} ${closingSide.toUpperCase()} not placed: a $${dollars.toFixed(2)} exit could not be priced inside the held ` +
            `${formatQty(closable)} shares, so the broker's dollar sizing could sell more than the position. Nothing was sent to the broker` +
            (unverified ? ", so this is safe to retry once the position read succeeds." : "."),
          unverified ? "position_unverified" : "dollar_exit_unpriced"
        );
      }
    }
  }

  // Never close more than is held.
  if (input.quantity != null && input.quantity > closable) {
    const from = input.quantity;
    input = { ...input, quantity: closable };
    receipts.push({
      kind: "quantity_clamped_to_position",
      detail: `${closingSide} ${formatQty(from)} exceeds the held ${formatQty(closable)} ${symbol}; clamped to the exact broker quantity.`,
      changedFields: ["quantity"]
    });
  }

  if (hasBracketLegs(input)) {
    const { next, changedFields } = stripLegs(input);
    input = next;
    receipts.push({
      kind: "closing_bracket_legs_stripped",
      detail: `A closing ${closingSide} carries no bracket legs (brokers accept brackets on entry orders only).`,
      changedFields
    });
  }

  if (input.type === "market" && (input.limitPrice != null || input.stopPrice != null)) {
    const changedFields = (["limitPrice", "stopPrice"] as const).filter((field) => input[field] != null);
    const next = { ...input };
    delete next.limitPrice;
    delete next.stopPrice;
    input = next;
    receipts.push({
      kind: "closing_market_price_fields_stripped",
      detail: "A market order carries no limit or stop price.",
      changedFields: [...changedFields]
    });
  }

  return finish();
}

function brokerInScope(activeBroker: string | undefined): boolean {
  return typeof activeBroker === "string" && POSITION_INVARIANT_BROKERS.has(activeBroker);
}

/**
 * Wrap a gateway so `placeEquityOrder` applies the position invariant with a FRESH broker
 * position read.  Composed into getBrokerGateway (broker.ts) inside the live preflight and
 * outside the per-broker constraint tables, so a reshaped order (e.g. buy -> cover) is still
 * validated by the constraint rows.  A Proxy keeps the underlying gateway untouched.
 */
export function withPositionInvariant(gateway: BrokerGateway, policy: TradingPolicy, userId: string): BrokerGateway {
  return new Proxy(gateway, {
    get(target, prop, receiver) {
      if (prop === "placeEquityOrder") {
        return async (rawInput: EquityOrderInput & { refId: string }): Promise<ExecutedOrder> => {
          const { verifiedPositionQuantity, ...withoutHint } = rawInput;
          if (
            !brokerInScope(policy.activeBroker) ||
            rawInput.side === "short" ||
            (rawInput.side === "buy" && NO_SHORT_BROKERS.has(policy.activeBroker ?? ""))
          ) {
            // Shorts and no-short-broker buys skip the position read, but a leftover
            // dollarAmount next to a positive quantity must still be dropped so the
            // adapter and review agree on share sizing (Alpaca TIF also keys off the field).
            if (brokerInScope(policy.activeBroker)) {
              const receipts: PositionInvariantReceipt[] = [];
              const input = dropDollarAmountWhenQuantityWins(withoutHint, receipts);
              for (const receipt of receipts) {
                audit(
                  "order_position_invariant_reshaped",
                  {
                    symbol: normalizeSymbol(rawInput.symbol),
                    side: rawInput.side,
                    placedSide: input.side,
                    type: rawInput.type,
                    refId: rawInput.refId,
                    receipt: receipt.kind,
                    changedFields: receipt.changedFields,
                    detail: receipt.detail,
                    positionQuantity: null,
                    positionSource: null
                  },
                  userId,
                  policy.connectedAccountId
                );
              }
              return target.placeEquityOrder({ ...input, refId: rawInput.refId });
            }
            return target.placeEquityOrder(withoutHint as EquityOrderInput & { refId: string });
          }
          const symbol = normalizeSymbol(rawInput.symbol);
          let position: HeldPosition | undefined;
          try {
            const positions = await target.getEquityPositions(rawInput.accountNumber);
            if (!Array.isArray(positions)) throw new Error("broker returned a non-list position payload");
            position = heldPositionFor(positions, symbol);
          } catch (error) {
            const hasHint = typeof verifiedPositionQuantity === "number" && Number.isFinite(verifiedPositionQuantity);
            const failClosed = POSITION_INFERRED_SIDE_BROKERS.has(policy.activeBroker ?? "");
            audit(
              "order_position_read_failed",
              {
                symbol,
                side: rawInput.side,
                type: rawInput.type,
                refId: rawInput.refId,
                error: error instanceof Error ? error.message : String(error),
                fallback: hasHint ? "caller_verified_quantity" : failClosed ? "none" : "broker_enforces_close_verb"
              },
              userId,
              policy.connectedAccountId
            );
            if (hasHint) {
              position = { signedQuantity: verifiedPositionQuantity as number, source: "caller" };
            } else if (!failClosed) {
              // Tradier/Robinhood: explicit close verbs — the broker itself refuses a close with
              // nothing to close, so pass through unchanged rather than block a real exit.
              return target.placeEquityOrder(withoutHint as EquityOrderInput & { refId: string });
            }
          }

          let applied: ReturnType<typeof applyPositionInvariant>;
          try {
            applied = applyPositionInvariant(rawInput, position, {
              resolvePartialDollarExits: policy.activeBroker === "tradier"
            });
          } catch (error) {
            if (error instanceof OrderPositionInvariantError) {
              audit(
                "order_position_invariant_refused",
                {
                  symbol,
                  side: rawInput.side,
                  type: rawInput.type,
                  quantity: rawInput.quantity,
                  dollarAmount: rawInput.dollarAmount,
                  refId: rawInput.refId,
                  code: error.code,
                  positionQuantity: position?.signedQuantity ?? null,
                  positionSource: position?.source ?? null,
                  reason: error.message
                },
                userId,
                policy.connectedAccountId
              );
            }
            throw error;
          }

          for (const receipt of applied.receipts) {
            audit(
              "order_position_invariant_reshaped",
              {
                symbol,
                side: rawInput.side,
                placedSide: applied.input.side,
                type: rawInput.type,
                refId: rawInput.refId,
                receipt: receipt.kind,
                changedFields: receipt.changedFields,
                detail: receipt.detail,
                positionQuantity: position?.signedQuantity ?? null,
                positionSource: position?.source ?? null
              },
              userId,
              policy.connectedAccountId
            );
          }
          return target.placeEquityOrder({ ...applied.input, refId: rawInput.refId });
        };
      }
      return Reflect.get(target, prop, receiver);
    }
  });
}

export interface ExitSideNormalization {
  symbol: string;
  from: "sell" | "buy";
  to: "cover";
  heldShortQuantity: number;
  quantity: number;
  strippedLegs: string[];
}

/**
 * Closing a short is side "cover".  Upstream of sizing, Red Team, and policy, rewrite:
 *   - a BUY of at most the held short -> cover (same wire direction; strips its bracket legs).  A
 *     DOLLAR buy resolves against the short's own per-share value (a partial cover of that many
 *     whole shares); a dollar buy larger than the short is left alone.  No dollar proposal is
 *     rewritten when the short's value is cost basis (marketValuePriced false); it is returned
 *     unchanged (see holdUnpricedShortDollarProposals).
 *   - a SELL of a symbol held SHORT -> cover, ONLY with `convertSellToCover: true`, which the
 *     autopilot passes only on a LONG-ONLY venue (there a short can only be unintended and a
 *     "sell" can only mean "exit").  On a shorting-enabled venue a sell of a short is ambiguous
 *     (it may mean "add to the short"), and in the approval lane the owner confirmed a sell, so
 *     both leave it for the choke point to refuse with the correct verb.  Even then only a MARKET
 *     sell flips: a sell's limit/stop price sits on the wrong side of the market for a
 *     buy-to-cover (a sell limit 55 above a 50 market would become a buy limit 55 that fills at
 *     once).  Quantity -> min(quantity, short); dollars -> that many whole shares of the short,
 *     never the whole short; size-less -> the whole short (sizing's full-exit rule).
 * Returns the SAME object when nothing changes.
 */
export function normalizeExitSideForHeldPosition(
  proposal: TradeProposal,
  positions: EquityPosition[],
  options: { convertSellToCover?: boolean } = {}
): { proposal: TradeProposal; change?: ExitSideNormalization } {
  if (proposal.side !== "sell" && proposal.side !== "buy") return { proposal };
  const held = heldPositionFor(positions, proposal.symbol);
  const heldShort = held.signedQuantity < -QTY_EPSILON ? -held.signedQuantity : 0;
  if (!(heldShort > 0)) return { proposal };
  const heldMarketValue = Math.abs(Number(held.marketValue ?? 0));
  const symbol = normalizeSymbol(proposal.symbol);
  const byQuantity = proposal.quantity != null && proposal.quantity > 0;
  const byDollars = !byQuantity && proposal.dollarAmount != null && proposal.dollarAmount > 0;
  // A cost-basis value (quote failure) cannot size a dollar exit, and nothing here rewrites it:
  // no side flip, no leg stripping, no quantity. The proposal is returned unchanged; the autopilot
  // holds it back before this point (holdUnpricedShortDollarProposals) and the placement choke
  // point refuses it (ST-4616).
  if (byDollars && held.marketValuePriced === false) return { proposal };

  let quantity: number;
  if (proposal.side === "sell") {
    if (options.convertSellToCover !== true) return { proposal };
    if (proposal.type !== "market") return { proposal };
    if (byQuantity) {
      quantity = Math.min(proposal.quantity as number, heldShort);
    } else if (byDollars) {
      const resolved = resolveDollarsAgainstHeld(proposal.dollarAmount as number, heldShort, heldMarketValue);
      if (!resolved) return { proposal };
      quantity = resolved.kind === "partial" ? resolved.quantity : heldShort;
    } else {
      quantity = heldShort;
    }
  } else if (byQuantity) {
    if ((proposal.quantity as number) > heldShort + QTY_EPSILON) return { proposal };
    quantity = Math.min(proposal.quantity as number, heldShort);
  } else if (byDollars) {
    const resolved = resolveDollarsAgainstHeld(proposal.dollarAmount as number, heldShort, heldMarketValue);
    if (!resolved || resolved.kind === "exceeds") return { proposal };
    quantity = resolved.quantity;
  } else {
    return { proposal };
  }

  const { next, changedFields } = stripLegs(proposal);
  const rewritten: TradeProposal = { ...next, side: "cover", quantity };
  delete rewritten.dollarAmount;
  const from = proposal.side;
  if (from === "sell") {
    // A flipped sell is always a market order here; a stray price field would 422 at Alpaca.
    delete rewritten.limitPrice;
    delete rewritten.stopPrice;
  }
  const sizedFromDollars = byDollars ? ` (resolved from $${(proposal.dollarAmount as number).toFixed(2)})` : "";
  rewritten.rationale =
    `${proposal.rationale} [Side normalized: ${symbol} is held SHORT ${formatQty(heldShort)}; ` +
    (from === "sell"
      ? `a sell would add to the short, so this exit is a cover of ${formatQty(quantity)}${sizedFromDollars}.]`
      : `a buy of ${formatQty(quantity)}${sizedFromDollars} closes it, so it is a cover${changedFields.length > 0 ? " (bracket legs removed — exits carry none)" : ""}.]`);
  return {
    proposal: rewritten,
    change: { symbol, from, to: "cover", heldShortQuantity: heldShort, quantity, strippedLegs: changedFields }
  };
}

/** Normalize a batch of proposals and audit each rewrite (`proposal_exit_side_normalized`). */
export function normalizeExitSidesForHeldPositions(
  proposals: TradeProposal[],
  positions: EquityPosition[],
  context: { userId: string; connectedAccountId?: string; lane: "autopilot" | "approval"; runId?: string; proposalId?: string },
  options: { convertSellToCover?: boolean } = {}
): TradeProposal[] {
  return proposals.map((proposal) => {
    const result = normalizeExitSideForHeldPosition(proposal, positions, options);
    if (result.change) {
      audit(
        "proposal_exit_side_normalized",
        { ...result.change, lane: context.lane, ...(context.runId ? { runId: context.runId } : {}), ...(context.proposalId ? { proposalId: context.proposalId } : {}) },
        context.userId,
        context.connectedAccountId
      );
    }
    return result.proposal;
  });
}

/** Label each position long/short so the strategist sees the sign (short = negative quantity). */
export function withPositionSides<T extends EquityPosition>(positions: T[]): Array<T & { side: "long" | "short" }> {
  return positions.map((position) => {
    const side: "long" | "short" = Number(position.quantity) < 0 ? "short" : "long";
    return { ...position, side };
  });
}

/**
 * Why a proposal must wait for a live quote, or undefined. A dollar-sized BUY against a held short
 * whose value is cost basis (Tradier quote batch failed) cannot be told apart as a cover or an
 * oversized opening, and opening sizing would replace its dollars. A dollar-sized COVER of such a
 * short cannot be sized either, and is held rather than booked as a failed placement. A dollar-sized MARKET SELL of
 * such a short on a long-only venue (`convertSellToCover`) is an exit that normalization would turn
 * into a cover, and it cannot be sized either. Every other sell of a short keeps the terminal
 * sell_against_short refusal at the choke point, since it can never become a cover.
 */
export function unpricedShortDollarHold(
  proposal: TradeProposal,
  positions: EquityPosition[],
  options: { convertSellToCover?: boolean } = {}
): { heldShortQuantity: number; reason: string } | undefined {
  if (!isDollarSized(proposal)) return undefined;
  const mayWait =
    proposal.side === "buy" ||
    proposal.side === "cover" ||
    (proposal.side === "sell" && options.convertSellToCover === true && proposal.type === "market");
  if (!mayWait) return undefined;
  const held = heldPositionFor(positions, proposal.symbol);
  const heldShort = held.signedQuantity < -QTY_EPSILON ? -held.signedQuantity : 0;
  if (!(heldShort > 0) || held.marketValuePriced !== false) return undefined;
  const symbol = normalizeSymbol(proposal.symbol);
  return {
    heldShortQuantity: heldShort,
    reason:
      `${symbol} ${proposal.side.toUpperCase()} not placed: the account is short ${formatQty(heldShort)} ${symbol} and no live quote priced it ` +
      `(the position value is cost basis), so a $${proposal.dollarAmount.toFixed(2)} ${proposal.side} cannot be sized against the short safely.  ` +
      "Nothing was sent to the broker, so this is safe to retry once quotes recover."
  };
}

/**
 * Autopilot: drop the proposals `unpricedShortDollarHold` flags BEFORE side normalization, sizing,
 * Red Team, and placement, and audit each as `proposal_position_unverified` (code
 * position_unverified). Nothing is reshaped; the next run re-proposes once quotes recover.
 */
export function holdUnpricedShortDollarProposals(
  proposals: TradeProposal[],
  positions: EquityPosition[],
  context: { userId: string; connectedAccountId?: string; lane: "autopilot" | "approval"; runId?: string },
  options: { convertSellToCover?: boolean } = {}
): TradeProposal[] {
  return proposals.filter((proposal) => {
    const hold = unpricedShortDollarHold(proposal, positions, options);
    if (!hold) return true;
    // A fixed status only: the symbol, size, and position details go to the audit row below.
    console.log("[PositionInvariant] proposal held: position_unverified");
    audit(
      "proposal_position_unverified",
      {
        symbol: normalizeSymbol(proposal.symbol),
        side: proposal.side,
        type: proposal.type,
        dollarAmount: proposal.dollarAmount,
        heldShortQuantity: hold.heldShortQuantity,
        code: "position_unverified" satisfies PositionInvariantRefusalCode,
        lane: context.lane,
        ...(context.runId ? { runId: context.runId } : {}),
        reason: hold.reason
      },
      context.userId,
      context.connectedAccountId
    );
    return false;
  });
}
