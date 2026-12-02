import { describe, expect, it } from "vitest";
import { MobileStrategyModelUpdate, mobileStrategyModelSettings } from "../src/lib/mobile-strategy-model-contract";

const saved = {
  llmModel: "gpt-5.5",
  llmRotationModels: ["gpt-5.5", "claude-opus-4.8"],
  llmRotationMode: "thin-history" as const
};
const revision = mobileStrategyModelSettings("paper-a", saved).revision;

describe("mobile strategy model settings contract", () => {
  it("keeps each team and Red inheritance separate", () => {
    const result = MobileStrategyModelUpdate.parse({
      accountId: "paper-a", expectedRevision: revision,
      patch: { redTeamLlmModel: null, llmRotationMode: "random", redTeamRotationModels: ["grok-4.5"] }
    });
    expect(result.patch).toEqual({
      redTeamLlmModel: null, llmRotationMode: "random", redTeamRotationModels: ["grok-4.5"]
    });
  });

  it.each([{}, { llmModel: null }, { strategyAuthority: "decide" }, { systemState: "active" },
    { targetConnectedAccountId: "paper-b" }, { llmRotationMode: "unsupported" }])(
    "rejects empty, non-model, or invalid settings: %j", (patch) => {
      expect(MobileStrategyModelUpdate.safeParse({ accountId: "paper-a", expectedRevision: revision, patch }).success)
        .toBe(false);
    }
  );

  it("requires explicit account identity and a revision", () => {
    const patch = { llmModel: "gpt-5.5" };
    expect(MobileStrategyModelUpdate.safeParse({ expectedRevision: revision, patch }).success).toBe(false);
    expect(MobileStrategyModelUpdate.safeParse({ accountId: "paper-a", patch }).success).toBe(false);
    expect(MobileStrategyModelUpdate.safeParse({ accountId: "paper-a", expectedRevision: revision, userId: "other", patch }).success)
      .toBe(false);
  });

  it("busts stale model revisions without leaking other policy fields", () => {
    const withExtra = { ...saved, accountNumber: "fixture-only", notes: "not part of the contract" };
    expect(mobileStrategyModelSettings("paper-a", withExtra).revision).toBe(revision);
    expect(mobileStrategyModelSettings("paper-a", withExtra).settings).not.toHaveProperty("accountNumber");
    expect(mobileStrategyModelSettings("paper-b", saved).revision).not.toBe(revision);
    expect(mobileStrategyModelSettings("paper-a", { ...saved, redTeamLlmModel: "grok-4.5" }).revision).not.toBe(revision);
    expect(mobileStrategyModelSettings("paper-a", saved).settings.redTeamLlmModel).toBeNull();
  });
});
