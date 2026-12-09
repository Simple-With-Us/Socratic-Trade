/**
 * Canonical guardrail-semantics and account-environment copy.
 *
 * Import these strings anywhere user-facing copy describes how guardrails behave
 * or how paper vs brokerage accounts are labeled.  iOS mirrors the same sentences
 * in `DeskCopy` (`ios/SocraticTrade/DeskModels.swift`) — keep them in sync.
 *
 * Engine truth: preference gates are advisory tag-not-drop unless you turn
 * overrides off; broker, integrity, and accounting impossibilities still block.
 */

import { getBrokerMarketHours } from "./market-hours";

/** Appended to many Guardrails field hints — one sentence, same everywhere. */
export const ADVISORY_NOTE =
  "Advisory: the agent decides and logs everything — adjust or override this at any time.";

/** Guardrails page subtitle after the account label. */
export const GUARDRAILS_HEADER_SUFFIX = "authority, caps, and adjustable preferences";

/** Crisis regime meaning — below-median buys are tagged, not dropped. */
export const REGIME_BELOW_MEDIAN_CRISIS =
  "VIX above 30 — panic-level volatility.  Buy ideas scoring below the scan median are tagged as advisory pre-vetoes (they stay in the run for override with a thesis unless you turn overrides off), and the optional crisis exposure cap can shrink every newly opened position.";

/** Risk-off regime meaning — same advisory semantics as crisis. */
export const REGIME_BELOW_MEDIAN_RISK_OFF =
  "VIX above 20 (or above 17 with an inverted yield curve) — stressed markets.  Buy ideas scoring below the scan median are tagged as advisory pre-vetoes (they stay in the run for override with a thesis unless you turn overrides off), and a flip into this regime can trigger an immediate strategy run.";

/** Macro regime card — how entries are gated. */
export const REGIME_GATES_ENTRIES =
  "In Risk-Off or Crisis, buys scoring below the scan median are tagged as advisory pre-vetoes (not dropped outright), and an optional cap limits how large any new position may open in Crisis/Inverted regimes.";

/** Chrome kill-switch / breaker error note. */
export const BREAKER_FIRED_NOTE =
  "A breaker fired on this account.  What tripped it, and its current response, is on Guardrails.";

/** Settings glossary — Guardrails entry. */
export const GUARDRAILS_GLOSSARY_DEFINITION =
  "The per-account caps the policy gate applies: per-order and daily notional, symbol/sector exposure, order counts, drift, and the rest.  Editable on Guardrails; typed confirmation for loosening is optional (Settings → Advanced action confirmation).";

/** FLEET-UI-COPY: paper accounts read `Alpaca (paper)` — no ceremony. */
export const ALPACA_PAPER_LABEL = "Alpaca (paper)";
export const ALPACA_BROKERAGE_LABEL = "Alpaca";
export const TRADIER_SANDBOX_LABEL = "Tradier (paper)";
export const TRADIER_PRODUCTION_LABEL = "Tradier";

export const PAPER_ACCOUNT_GLOSSARY_TERM = "Alpaca (paper)";
export const PAPER_ACCOUNT_GLOSSARY_ALIASES = "paper trading practice account";
export const PAPER_ACCOUNT_GLOSSARY_DEFINITION =
  "Paper account — the broker's practice endpoints; orders route the same way, dollars are the broker's practice balance.";
export const BROKERAGE_ACCOUNT_GLOSSARY_DEFINITION =
  "A connected brokerage account.  The app treats every account the same way; paper is distinguished only by the broker's environment label.";

export const ALPACA_CONNECTED_TOAST_PAPER = `Connected as ${ALPACA_PAPER_LABEL}.`;
export const ALPACA_CONNECTED_TOAST_BROKERAGE = "Connected as a brokerage account.";

/** Reality banner / chip word for broker-paper mode (lowercase per FLEET-UI-COPY). */
export const REALITY_PAPER_WORD = "PAPER TRADING" as const;

/** Public /framework invariant — sizing default + optional Socratic override. */
export const FRAMEWORK_SIZING_INVARIANT =
  "Sizing is deterministic and code-side by default; a logged Socratic override may request a larger deployment, bounded by your override cap and the policy gate.";

/** Public /framework invariant — dissent is down-only except logged overrides. */
export const FRAMEWORK_VERDICT_INVARIANT =
  "Verdicts and calibration are down-only by default: dissent and learning can shrink risk, not enlarge it — except where you enable and log a Socratic override on an opening.";

/** Public /how-it-works — authority bullets that match shipped controls. */
export const HOW_IT_WORKS_AUTHORITY_ITEMS = [
  "Authority mode: Ask-First (every trade waits for your approval) or Autopilot (the strategy may place orders inside your guardrails).",
  "System state: Running, Exit-only, Winding down, or Stopped — each account's scheduler obeys the state you set.",
  "Caps: max per order, max daily spend, max concurrent positions, symbol/sector concentration, and order-count limits.",
  "Protective preferences: daily loss stop, max drawdown, consecutive-loss breaker, and volatility panic brake — advisory by default, with optional hard enforcement per account.",
  "Socratic override: an optional mode where the agent may argue past a preference gate with a logged thesis; bounded by your override cap and never bypassing broker or integrity blocks.",
  "Notifications: configurable channels for fills, breaker trips, and material events."
] as const;

/**
 * Schedule copy for the Guardrails Schedule block (web) and the iPhone Current
 * Policy card — one text, mirrored in DeskCopy on iOS.
 *
 * Engine truth (src/lib/market-hours.ts, src/lib/scheduler.ts, src/lib/triggers.ts):
 * under the 23/5 schedule the run gate (`isRunAllowedNow`) governs STRATEGY RUNS —
 * the scheduled and event-triggered runs that make LLM calls and generate
 * proposals.  It allows them in EVERY live exchange session and ignores the legacy
 * stored `runDuringExtendedHours` flag.  That flag is retired as a control —
 * no surface may present it as one.  Data-only market scans are NOT gated by it:
 * the scheduler's market-scan freshness lane deliberately bypasses the run gate
 * (it never invokes the LLM and never places an order), so this copy must never
 * present these hours as scan hours.  Eligibility is not obligation: a run still
 * starts only on its cadence or on a triggering event, under the account's policy.
 * `permitExtendedHours` is a separate ORDER permission (the `extended_hours`
 * order tag); overnight routing is a separate per-broker eligibility question
 * (broker-order-constraints.ts).  The three never substitute for each other, and
 * the copy below keeps them separate.
 */
export const SCAN_POLICY_SUMMARY =
  "Strategy runs are eligible in every live exchange session under the 23/5 schedule: overnight 9:00 PM – 4:00 AM ET, pre-market 4:00 AM – 9:30 AM ET, regular 9:30 AM – 4:00 PM ET, and post-market 4:00 PM – 8:00 PM ET.  Early-close days end the day session earlier.  Runs are not eligible when no session is live: the 8:00 PM – 9:00 PM ET daily pause, weekends, and full-close holidays.  Eligible does not mean automatic — a run starts only on its cadence or on a triggering event, and only when the account's policy calls for one.  Market data scans are separate: the app refreshes market data on its own schedule, in and out of these hours, and a data scan never starts a strategy run.  These hours follow the exchange schedule — no account setting turns them on or off.";

/**
 * The strategy run hours as a function of the legacy stored flag, so surfaces
 * and tests can pin the invariant: the flag's value changes nothing.  False
 * and true fixtures render this exact summary.
 */
export function scanPolicySummary(_runDuringExtendedHours?: boolean): string {
  return SCAN_POLICY_SUMMARY;
}

/**
 * Protective-stop monitoring — always on and app-managed, stated as its own
 * item on both surfaces, never folded into the strategy run hours above.
 * Engine truth (src/lib/scheduler.ts): the synthetic-stop monitor runs on its
 * own cadence in every protective account state (active, close-only,
 * liquidating, or halted with protect-while-halted), independent of the run
 * gate and of the LLM spend ceiling that can suppress strategy runs.
 */
export const PROTECTIVE_STOP_MONITORING_NOTE =
  "Always on and app-managed: the app keeps monitoring open positions' protective stops on its own cadence whenever the account is in a protective state, whether or not a strategy run is eligible.  It is not governed by the strategy run hours.";

/** Appended to the extended-hours ORDER permission wherever it is presented. */
export const EXTENDED_HOURS_ORDER_PERMISSION_NOTE =
  "This is an order permission — it covers orders only and does not control when scans run.";

/**
 * One line on overnight ORDERS for the account's broker, derived from
 * getBrokerMarketHours().overnight so the per-broker facts live in exactly
 * one place.  Eligibility wording stays conditional: an overnight session
 * existing never promises a fill.
 */
export function overnightOrdersLine(broker?: string): string {
  const overnight = getBrokerMarketHours(broker).overnight;
  if (overnight) return overnight;
  if (broker === "tradier") {
    return "No overnight session — Tradier does not route orders to the overnight session.";
  }
  return "No overnight session — this broker does not route orders to the overnight session.";
}

/** The no-guarantee rider shown with the overnight line on every surface. */
export const OVERNIGHT_ELIGIBILITY_NOTE =
  "Overnight eligibility is the broker's call for each symbol and account — an overnight session existing never guarantees that an order can trade in it.";

/** iOS proposal typed-confirm sheet — no Live ceremony. */
export const PROPOSAL_CONFIRM_ORDER_TITLE = "Confirm Order";
export const PROPOSAL_APPROVE_ORDER_BUTTON = "Approve Order";
export const PROPOSAL_TYPED_CONFIRM_HINT = "Typed confirmation required for this order";
