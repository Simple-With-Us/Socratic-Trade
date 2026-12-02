// A dashboard snapshot for rendering the Strategy page in a test (ST-4692 render tests).
//
// Typed through its fields, not force-cast (Kody rule "no silent type escapes", PR 5537): a field
// the snapshot gains, loses or changes is a tsc error here, once, for every test that uses it.
// The one deliberate partial is the policy: the page is rendered with only the policy fields a test
// sets, so a test sees exactly the state it describes.  That one field is cast on its own.
import type { DashboardSnapshot } from "../../app/dashboard-types";
import type { TradingPolicy } from "../../src/lib/types";

export function strategyPageSnapshot(policy: Record<string, unknown> = {}): DashboardSnapshot {
  // Deliberately sparse (see the header): the page reads only the fields the test sets.
  const sparsePolicy = { connectedAccountId: "acct-1", systemState: "active", llmReasoningEffort: "medium", ...policy } as unknown as TradingPolicy;
  return {
    policy: sparsePolicy,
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
