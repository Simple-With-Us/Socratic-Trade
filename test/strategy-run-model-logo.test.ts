import { expect, it } from "vitest";
import { knownProviderForModel, providerForModel } from "../app/console/lib/models";
import { attachRunModelReceipts, runModelCallsLabel, runModelReceiptCost } from "../src/lib/strategy-run-model-receipts";
import type { StrategyRunRow } from "../src/lib/types";

it("brands only historically attributable model IDs, not arbitrary or absent values", () => {
  expect(knownProviderForModel("gpt-6.1-sol")).toBe("openai");
  expect(knownProviderForModel("anthropic/claude-sonnet-latest")).toBe("anthropic");
  expect(knownProviderForModel("muse-wonder-1.0-contributor")).toBe("meta");
  expect(knownProviderForModel("custom-fleet-test-id")).toBeNull();
  expect(knownProviderForModel(null)).toBeNull();
  expect(providerForModel("custom-fleet-test-id")).toBe("openai"); // routing compatibility only
});

it("shows on-time call receipts and keeps actual vs requested separate", () => {
  const run = { id: "run-a" } as StrategyRunRow;
  const row = { runId: run.id, context: "strategy", model: "requested", servedModel: "served", status: "success", calls: 1, pricedCalls: 1, costUsd: 0.003 };
  const [result] = attachRunModelReceipts([run], [
    row,
    { ...row, context: "red-team", model: "red-requested", servedModel: null, pricedCalls: 0, costUsd: 0 },
    { ...row, context: "strategy-late", servedModel: "late" },
    { ...row, context: "red-team", status: "error", servedModel: "failed" },
    { ...row, runId: "run-b", servedModel: "other-run" }
  ]);
  expect(result.modelReceipts?.map((r) => [r.role, r.model, r.providerReported, runModelReceiptCost(r)])).toEqual([
    ["green", "served", true, "<$0.01 recorded"],
    ["red", "red-requested", false, "Cost not recorded"]
  ]);
});

it("labels partial metering without rounding a nonzero cost to zero", () => {
  const [result] = attachRunModelReceipts([{ id: "run-a" } as StrategyRunRow], [
    { runId: "run-a", context: "strategy", model: "model", servedModel: "model", status: "success", calls: 2, pricedCalls: 1, costUsd: 0.004 }
  ]);
  expect(runModelReceiptCost(result.modelReceipts![0]!)).toBe("<$0.01 recorded · partial cost");
});


it("labels metered primary and fallback attempts as calls, not verdict authors", () => {
  const run = { id: "run-a" } as StrategyRunRow;
  const row = { runId: run.id, context: "red-team", status: null, calls: 1, pricedCalls: 1 };
  const [result] = attachRunModelReceipts([run], [
    { ...row, model: "primary", servedModel: "served-primary", costUsd: 0.002 },
    { ...row, model: "fallback", servedModel: "served-fallback", costUsd: 0.015 }
  ]);
  expect(result.modelReceipts?.map((r) => [runModelCallsLabel(r.role), r.model, r.recordedCostUsd])).toEqual([
    ["Red Team calls", "served-primary", 0.002],
    ["Red Team calls", "served-fallback", 0.015]
  ]);
  expect(runModelCallsLabel("green")).toBe("Green Team calls");
});
