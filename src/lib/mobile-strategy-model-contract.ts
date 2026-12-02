import { createHash } from "node:crypto";
import { z } from "zod";
import { PolicyUpdateSchema } from "./policy-update-schema";
import type { TradingPolicy } from "./types";

const fields = {
  llmModel: true,
  redTeamLlmModel: true,
  llmReasoningEffort: true,
  redTeamReasoningEffort: true,
  llmFallbackModels: true,
  redTeamFallbackModels: true,
  llmRotationModels: true,
  redTeamRotationModels: true,
  llmRotationMode: true,
  redTeamRotationMode: true
} as const;
type ModelField = keyof typeof fields;
type ModelPolicy = Pick<TradingPolicy, ModelField>;

// The web schema keeps the method fields as plain strings so the web route's 400 can name the
// field (normalizeRotationMode); the phone contract pins the two stored values here as well.
const rotationMode = z.enum(["random", "thin-history"]).nullable().optional();

const modelPatch = PolicyUpdateSchema.pick(fields).extend({
  llmModel: z.string().trim().min(1).max(64).optional(),
  llmRotationMode: rotationMode,
  redTeamRotationMode: rotationMode
}).strict().refine(
  (patch) => Object.values(patch).some((value) => value !== undefined),
  { message: "Choose at least one model setting to change." }
);

export const MobileStrategyModelUpdate = z.object({
  accountId: z.string().min(1).max(128),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  patch: modelPatch
}).strict();

/** The read/receipt projection excludes brokerage data, credentials and other policy settings. */
export function mobileStrategyModelSettings(accountId: string, policy: ModelPolicy) {
  const settings = {
    llmModel: policy.llmModel ?? null,
    redTeamLlmModel: policy.redTeamLlmModel ?? null,
    llmReasoningEffort: policy.llmReasoningEffort ?? null,
    redTeamReasoningEffort: policy.redTeamReasoningEffort ?? null,
    llmFallbackModels: policy.llmFallbackModels ?? null,
    redTeamFallbackModels: policy.redTeamFallbackModels ?? null,
    llmRotationModels: policy.llmRotationModels ?? null,
    redTeamRotationModels: policy.redTeamRotationModels ?? null,
    llmRotationMode: policy.llmRotationMode ?? null,
    redTeamRotationMode: policy.redTeamRotationMode ?? null
  };
  const revision = createHash("sha256").update(JSON.stringify([accountId, settings])).digest("hex");
  return { accountId, revision, settings };
}
