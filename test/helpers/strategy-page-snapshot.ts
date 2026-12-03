// A dashboard snapshot for rendering the Strategy page in a test (ST-4692 render tests).
//
// Typed through its fields, not force-cast (Kody rule "no silent type escapes", PR 5537): a field
// the snapshot gains, loses or changes is a tsc error here, once, for every test that uses it.
// The policy is the app's defaults (which name no model for either team) with the fields a test
// sets on top, typed as a partial policy, so tsc checks every field a test passes and the page
// sees a whole policy, as it does in production.
import type { DashboardSnapshot } from "../../app/dashboard-types";
import { DEFAULT_POLICY } from "../../src/lib/defaults";
import type { TradingPolicy } from "../../src/lib/types";

export function strategyPageSnapshot(policy: Partial<TradingPolicy> = {}): DashboardSnapshot {
  const fullPolicy: TradingPolicy = { ...DEFAULT_POLICY, connectedAccountId: "acct-1", systemState: "active", llmReasoningEffort: "medium", ...policy };
  return {
    policy: fullPolicy,
    strategyPrompt: "Trade carefully.",
    accounts: [],
    connectedAccounts: [],
    positions: [],
    symbolMetaBySymbol: {},
    orders: [],
    auditFeed: [],
    unifiedFeed: [],
    dailyStats: { orderCount: 0, openingOrderCount: 0, notional: 0 },
    strategyRuns: [],
    pendingProposals: [],
    profiles: [],
    notifications: [],
    notificationStatus: { configured: false, enabledEvents: [] },
    robinhoodMcpConnected: false,
    autoResumeOnBoot: false,
    currentUser: { userId: "local", isAdmin: false }
  };
}
