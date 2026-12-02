import type { StrategyRunModelReceipt, StrategyRunRow } from "./types";

export interface RunModelUsageReceipt {
  runId: string;
  context: string;
  model: string | null;
  servedModel: string | null;
  status: string | null;
  calls: number;
  pricedCalls: number;
  costUsd: number;
}

/**
 * On-time call receipts, not decision authorship. A legacy null status can mean
 * a billed HTTP 200 whose output did not pass verdict validation.
 */
export function attachRunModelReceipts(
  runs: StrategyRunRow[],
  usage: readonly RunModelUsageReceipt[]
): StrategyRunRow[] {
  const byRun = new Map<string, Map<string, StrategyRunModelReceipt>>();
  const visibleRunIds = new Set(runs.map((run) => run.id));
  for (const row of usage) {
    const role = row.context === "strategy" ? "green" : row.context === "red-team" ? "red" : null;
    if (!role || (row.status !== null && row.status !== "success") || !visibleRunIds.has(row.runId)) continue;
    const model = row.servedModel?.trim() || row.model?.trim() || null;
    const providerReported = Boolean(row.servedModel?.trim());
    const key = JSON.stringify([role, model, providerReported]);
    const team = byRun.get(row.runId) ?? new Map<string, StrategyRunModelReceipt>();
    byRun.set(row.runId, team);
    const prev = team.get(key) ?? { role, model, providerReported, calls: 0, pricedCalls: 0, recordedCostUsd: 0 };
    prev.calls += row.calls;
    prev.pricedCalls += row.pricedCalls;
    prev.recordedCostUsd += row.costUsd;
    team.set(key, prev);
  }
  return runs.map((run) => ({ ...run, modelReceipts: [...(byRun.get(run.id)?.values() ?? [])] }));
}

export function runModelCallsLabel(role: StrategyRunModelReceipt["role"]): string {
  return role === "green" ? "Green Team calls" : "Red Team calls";
}

export function runModelReceiptCost(receipt: StrategyRunModelReceipt): string {
  if (receipt.pricedCalls === 0) return "Cost not recorded";
  const cost = receipt.recordedCostUsd;
  const amount = cost > 0 && cost < 0.01 ? "<$0.01" : `$${cost.toFixed(2)}`;
  return receipt.pricedCalls < receipt.calls ? `${amount} recorded · partial cost` : `${amount} recorded`;
}
