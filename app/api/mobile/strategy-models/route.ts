import { NextResponse } from "next/server";
import { jsonError, parseRequestJson, resolveRequestUserIdOrApiError } from "@/lib/api-error";
import { getConnectedAccount, getDb, resolveLlmCredential } from "@/lib/db";
import { peekPolicy, writeAccountModelSettings } from "@/lib/db-profiles";
import { DEFAULT_POLICY } from "@/lib/defaults";
import { LLM_MODEL_CATALOG } from "@/lib/llm-model-catalog";
import { codeCliOnlyModelServable, modelCredentialService } from "@/lib/llm-provider";
import { MobileStrategyModelUpdate, mobileStrategyModelSettings } from "@/lib/mobile-strategy-model-contract";
import { stripNullsDeep } from "@/lib/policy-null-stripping";
import { enforceRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { normalizeStrategyModelPools, validateStrategyModelSettings } from "@/lib/strategy-model-settings";
import type { TradingPolicy } from "@/lib/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(request: Request) {
  const userId = resolveRequestUserIdOrApiError(request);
  if (userId instanceof Response) return userId;
  const accountId = new URL(request.url).searchParams.get("accountId");
  if (!accountId || accountId.length > 128) return jsonError(400, "invalid_account", "Select an account.");
  if (!getConnectedAccount(accountId, userId)) return jsonError(404, "account_not_found", "The selected account was not found.");
  const receipt = mobileStrategyModelSettings(accountId, peekPolicy(userId, accountId));
  const catalog = LLM_MODEL_CATALOG.map((model) => ({
    id: model.displaySlug, label: model.label, provider: model.provider,
    available: codeCliOnlyModelServable(model.displaySlug, userId) &&
      Boolean(resolveLlmCredential(modelCredentialService(model.displaySlug, userId), userId).key)
  }));
  return NextResponse.json({ ...receipt, catalog }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function PUT(request: Request) {
  const userId = resolveRequestUserIdOrApiError(request);
  if (userId instanceof Response) return userId;
  const limited = enforceRateLimit(userId, "policy/write", RATE_LIMITS.settingsWrite);
  if (limited) return limited;
  const body = await parseRequestJson(request);
  if (!body.ok) return body.response;
  const checked = MobileStrategyModelUpdate.safeParse(body.body);
  if (!checked.success) return jsonError(400, "invalid_model_settings", "Choose valid model settings for the selected account.");
  const { accountId, expectedRevision, patch } = checked.data;

  return getDb().transaction(() => {
    if (!getConnectedAccount(accountId, userId)) return jsonError(404, "account_not_found", "The selected account was not found.");
    const current = peekPolicy(userId, accountId);
    const before = mobileStrategyModelSettings(accountId, current);
    if (before.revision !== expectedRevision) {
      return jsonError(409, "stale_model_settings", "These model settings changed. Reload before saving again.");
    }
    const next = { ...current, ...patch } as TradingPolicy;
    const poolError = normalizeStrategyModelPools(patch, next, current);
    if (poolError) return jsonError(400, "invalid_model_pool", poolError);
    // Only clean nulls among explicitly patched fields; don't mutate nested references in the current policy.
    const patchRecord = Object.fromEntries(Object.keys(patch).map((key) => [key, next[key as keyof TradingPolicy]]));
    stripNullsDeep(patchRecord);
    for (const key of Object.keys(patch) as Array<keyof TradingPolicy>) {
      if (!Object.prototype.hasOwnProperty.call(patchRecord, key)) delete next[key];
    }
    // Store the effective Green default so an omitted key cannot inherit legacy per-user effort.
    if (patch.llmReasoningEffort === null) next.llmReasoningEffort = DEFAULT_POLICY.llmReasoningEffort;
    const error = validateStrategyModelSettings(next, userId, {
      enforceKeyedGreenModelRule: next.llmModel !== current.llmModel,
      enforceKeyedRedModelRule: next.redTeamLlmModel !== current.redTeamLlmModel,
      enforceInteractiveReasoningRule: next.llmModel !== current.llmModel || next.redTeamLlmModel !== current.redTeamLlmModel ||
        next.llmReasoningEffort !== current.llmReasoningEffort || next.redTeamReasoningEffort !== current.redTeamReasoningEffort
    });
    if (error) return jsonError(400, "invalid_model_settings", error);
    const receipt = mobileStrategyModelSettings(accountId, next);
    if (receipt.revision !== before.revision) writeAccountModelSettings(userId, accountId, current, next);
    return NextResponse.json(mobileStrategyModelSettings(accountId, peekPolicy(userId, accountId)), {
      headers: { "Cache-Control": "private, no-store" }
    });
  })();
}
