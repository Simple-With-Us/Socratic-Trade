/**
 * Additive mobile-snapshot projections for the iOS parity wave (zc/4741-ios-parity-2).
 *
 * The phone's Markets screen gained three console-parity features that read values the
 * snapshot's `policy` object did not carry:
 *   1. Replace-at-market  — needs `policy.staleLimitOrderMinutes` (the stale threshold the
 *      server's own listStaleLimitOrders/replace precondition enforces; the phone mirrors it
 *      exactly like app/console/orders/lib.ts does, so a row it offers Replace on is a row the
 *      server accepts).
 *   2. Positions Protection line — needs the three stop percentages from
 *      `policy.riskRules` (stopLossPct / shortStopLossPct / trailingStopPct — the same fields
 *      app/console/lib/derive.ts's deriveProtection reads) plus the per-position stop PLANS
 *      (`stopPlanBySymbol`, the dashboard snapshot field feeding the same derive).
 *   3. (digest toggle — notification_prefs, NOT here; see normalizePolicyPatch's bridged
 *      `watchlistDigestEnabled` in src/lib/mobile-api.ts.)
 *
 * Everything here is a projection of data the dashboard snapshot ALREADY computes for the web —
 * no new state, no new reads. Fields are additive: an older phone decodes them as nil and
 * omits the feature (unknown stays absent, never invented). The wire shape is pinned by
 * test/mobile-snapshot-parity-contract.test.ts, which writes the fixture that
 * ios/SocraticTradeTests decodes with the real Swift types — see that test's header.
 */
import type { PositionStopPlan } from "./db-api-keys";
import type { TradingPolicy } from "./types";

/** The compact stop-rule projection shipped at `policy.riskRules`. Only the fields the
 *  Protection derive needs — the phone never receives the full RiskRules blob. Null (not
 *  omitted) when unset, so the key always exists and a decoder can tell "unset" (null → nil)
 *  from "old server" (key absent → nil) by shape if it ever needs to. */
export interface MobileSnapshotStopRules {
  stopLossPct: number | null;
  shortStopLossPct: number | null;
  trailingStopPct: number | null;
}

/** The compact per-symbol stop-plan projection shipped at the snapshot's top-level
 *  `stopPlanBySymbol`. The full PositionStopPlan (avgCost/side/openingOrderId/resolvedStopPct)
 *  is display-irrelevant on the phone — the Protection derive reads style + rationale only. */
export interface MobileSnapshotStopPlan {
  style: string;
  rationale?: string;
}

/** Project the dashboard snapshot's stop-plan map for the phone. Unknown/shape-broken rows are
 *  dropped rather than guessed: a plan without a style can never label a position. */
export function mobileStopPlanProjection(
  plans: Record<string, PositionStopPlan> | undefined
): Record<string, MobileSnapshotStopPlan> {
  const out: Record<string, MobileSnapshotStopPlan> = {};
  if (!plans) return out;
  for (const [symbol, plan] of Object.entries(plans)) {
    if (!plan || typeof plan.style !== "string" || !plan.style) continue;
    out[symbol] = {
      style: plan.style,
      ...(typeof plan.rationale === "string" && plan.rationale ? { rationale: plan.rationale } : {})
    };
  }
  return out;
}

/** The snapshot route's `policy` object, extracted verbatim from
 *  app/api/mobile/snapshot/route.ts so the contract fixture is built from the same mapper the
 *  live route runs (not a hand-typed literal). The additive fields this wave introduced are
 *  marked below; everything else is unchanged from the pre-existing wire shape. */
export function mobileSnapshotPolicyProjection(policy: TradingPolicy): {
  systemState: TradingPolicy["systemState"];
  strategyAuthority: TradingPolicy["strategyAuthority"];
  accountNumber: string | null;
  connectedAccountId: string | null;
  includedIndices?: TradingPolicy["includedIndices"];
  additionalSymbols?: TradingPolicy["additionalSymbols"];
  blocklist: string[];
  holdingHorizon?: TradingPolicy["holdingHorizon"];
  runCadenceMinutes?: TradingPolicy["runCadenceMinutes"];
  runDuringExtendedHours?: TradingPolicy["runDuringExtendedHours"];
  permitExtendedHours?: TradingPolicy["permitExtendedHours"];
  maxOrderNotional?: TradingPolicy["maxOrderNotional"];
  maxOrderPctOfNav?: TradingPolicy["maxOrderPctOfNav"];
  maxDailyNotional?: TradingPolicy["maxDailyNotional"];
  maxDailyPctOfNav?: TradingPolicy["maxDailyPctOfNav"];
  maxDailyOrders?: TradingPolicy["maxDailyOrders"];
  requireTypedConfirmation: boolean;
  // Additive (zc/4741-ios-parity-2): stale-limit threshold for the phone's replace-at-market
  // gate. Undefined (key omitted in JSON) on unset policies — the phone defaults to 15 the
  // same way app/console/orders/lib.ts mirrors DEFAULT_POLICY.
  staleLimitOrderMinutes?: TradingPolicy["staleLimitOrderMinutes"];
  // Additive (zc/4741-ios-parity-2): the three stop percentages the Protection derive reads,
  // compact-projected from riskRules (null = unset).
  riskRules: MobileSnapshotStopRules;
} {
  const riskRules = policy.riskRules ?? {};
  return {
    systemState: policy.systemState,
    strategyAuthority: policy.strategyAuthority,
    accountNumber: policy.accountNumber ?? null,
    connectedAccountId: policy.connectedAccountId ?? null,
    includedIndices: policy.includedIndices,
    additionalSymbols: policy.additionalSymbols,
    blocklist: policy.blocklist ?? [],
    holdingHorizon: policy.holdingHorizon,
    runCadenceMinutes: policy.runCadenceMinutes,
    // Lets iOS share the console's market-aware run-state vocabulary
    // (deriveStateInfo): without it "active" outside market hours renders
    // "Running" on the phone while the console says "Paused · market closed".
    runDuringExtendedHours: policy.runDuringExtendedHours,
    // The pre/post ORDER permission, shown on the phone as its own Guardrails row,
    // separate from scan hours (which the retired flag above no longer controls).
    permitExtendedHours: policy.permitExtendedHours,
    maxOrderNotional: policy.maxOrderNotional,
    maxOrderPctOfNav: policy.maxOrderPctOfNav,
    maxDailyNotional: policy.maxDailyNotional,
    maxDailyPctOfNav: policy.maxDailyPctOfNav,
    maxDailyOrders: policy.maxDailyOrders,
    requireTypedConfirmation: policy.requireTypedConfirmation !== false,
    staleLimitOrderMinutes: policy.staleLimitOrderMinutes,
    riskRules: {
      stopLossPct: typeof riskRules.stopLossPct === "number" ? riskRules.stopLossPct : null,
      shortStopLossPct: typeof riskRules.shortStopLossPct === "number" ? riskRules.shortStopLossPct : null,
      trailingStopPct: typeof riskRules.trailingStopPct === "number" ? riskRules.trailingStopPct : null
    }
  };
}
