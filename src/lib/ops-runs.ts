// ops-runs.ts -- read-only run inspection for agents (ST-4692 addendum, Part R).
//
// Agents cannot log into the website.  These payloads back the token-gated routes
// GET /api/ops/runs (list + one-run detail) and GET /api/ops/llm-errors, so an agent holding only
// the read token can see what each strategy run did, which models served it, and every specific
// error message the run recorded.
//
// Shape of this module:
//   - PURE projections (cleanOpsText, projectAuditPayload, auditEventError, summaries, grouping),
//     unit-tested without a server.  `projectAuditPayload` is the security boundary for audit
//     payloads: every string is HTML-stripped, redacted (redactProviderText plus a few extra
//     patterns) and capped; fields whose NAME suggests a secret, a prompt, a header, a request body
//     or an account number are never returned.
//   - THIN SQL readers.  The production SQLite file is 16-24 GB and better-sqlite3 blocks the
//     trading process's event loop, so every read is an index-served range with a row cap and says
//     when it was cut (`truncated`).  Audit rows are read ONE KIND AT A TIME
//     (`kind = ? [AND user_id = ?] AND created_at` window), which only idx_audit_events_kind_created
//     / idx_audit_events_kind_user_created can serve, then matched on json_extract(payload,
//     '$.runId').  strategy_runs is read per user (idx_strategy_runs_user_started); llm_usage per
//     user and time window (idx_llm_usage_user) with the run_id filter on top (idx_llm_usage_run
//     when the lane migration created it).  The llm-errors reads examine at most 20,000 rows in
//     all: each statement's LIMIT bounds the rows it examines, and the budget is shared so a
//     flood of one kind cannot starve a rarer one.  The process yields the event loop between
//     statements.  Nothing here adds an index or writes a row.
//   - An in-process cache (30 s, single-flight per parameter set), like the ops snapshot.
//
// Times are ISO 8601 UTC, as stored.  User scope is the opaque userId only; this module never
// reads or returns an e-mail, a name, an account number or any credential column.

import "server-only";
import { getDb, listUsers } from "./db";
import { redactProviderText } from "./llm-errors";
import { yieldEventLoop } from "./slow-sync-guard";

// ── Limits ───────────────────────────────────────────────────────────────────────────────────

/** Cap for an error detail and for any projected string. */
export const OPS_TEXT_DETAIL_MAX = 500;
/** Cap for a run summary. */
export const OPS_TEXT_SUMMARY_MAX = 2_000;
/** Cap for arrays inside a projected payload. */
export const OPS_ARRAY_CAP = 20;
/** Approximate character budget for one projected audit event. */
export const OPS_EVENT_CHAR_BUDGET = 6_000;
/** Audit payloads larger than this are not parsed (the event says so instead). */
export const OPS_AUDIT_PAYLOAD_MAX_CHARS = 262_144;

export const OPS_RUNS_DEFAULT_LIMIT = 20;
export const OPS_RUNS_MAX_LIMIT = 100;
export const OPS_RUNS_DEFAULT_WINDOW_HOURS = 48;
export const OPS_LLM_ERRORS_DEFAULT_WINDOW_HOURS = 24;
export const OPS_WINDOW_MAX_DAYS = 31;

/** A run's audit window: its start minus 5 minutes to its finish plus 60 minutes (late replies). */
export const OPS_RUN_AUDIT_BEFORE_MS = 5 * 60_000;
export const OPS_RUN_AUDIT_AFTER_MS = 60 * 60_000;

export const OPS_RUN_TIMELINE_CAP = 2_000;
export const OPS_RUN_LIST_AUDIT_ROW_CAP = 20_000;
export const OPS_RUN_USAGE_ROW_CAP = 20_000;
export const OPS_RUN_LLM_CALLS_CAP = 500;
export const OPS_RUN_PROPOSALS_CAP = 200;
export const OPS_RUN_ERRORS_CAP = 500;
export const OPS_LLM_ERRORS_ROW_CAP = 20_000;
export const OPS_LLM_ERRORS_GROUP_CAP = 500;

export const OPS_READ_CACHE_TTL_MS = 30_000;
/** Detail of a finished run may be cached longer. */
export const OPS_RUN_DETAIL_FINISHED_TTL_MS = 5 * 60_000;
const OPS_READ_CACHE_MAX_ENTRIES = 200;

// ── Audit kinds ──────────────────────────────────────────────────────────────────────────────
//
// Part W (the write side of ST-4692) adds new audit kinds.  Add each one to the lists below so the
// routes surface it; the generic projection already carries any new FIELD on an existing kind.

/** Summary kinds except the one-per-call latency receipt (kept last everywhere, see below). */
const RUN_SUMMARY_BASE_KINDS: readonly string[] = [
  "strategy_run",
  "strategy_run_crashed",
  "llm_step",
  "strategy_llm_failover",
  "red_team_llm_failover",
  "red_team_self_review_skipped",
  "strategy_red_team_unavailable",
  "proposal_rejected_by_red_team",
  "red_team_approved_at_half",
  "llm_late_response",
  "llm_late_response_capture_error",
  "llm_provider_cooldown_set",
  "llm_provider_cooldown_exhausted",
  "rag_hyde_failed",
  // Part W kinds named by the spec (W4, W11).
  "strategy_bull_unparseable",
  "llm_side_call_failed"
];

/**
 * Kinds the run LIST reads: enough for the llm block, the Red verdict counts and firstError.
 * Reads go kind by kind under a row cap, so `llm_call_latency` (one row per call, the most
 * numerous) is read LAST: a flood of latency receipts can never starve the rarer error kinds.
 */
export const OPS_RUN_SUMMARY_KINDS: readonly string[] = [...RUN_SUMMARY_BASE_KINDS, "llm_call_latency"];

/**
 * Run-scoped kinds for the DETAIL timeline: the spec's starting list plus every kind the code
 * writes with a runId that describes what the run did or why it stopped.  Deliberately left out:
 * input dumps whose payloads are large and say nothing about the outcome (signal_snapshot,
 * candidates_considered, strategy_evidence_pack, experience_retrieval, strategy_source_coverage,
 * strategy_rag_prompt_consumption, rag_candidate_pool*, alternative_data_analysis).
 */
export const OPS_RUN_TIMELINE_KINDS: readonly string[] = [
  ...RUN_SUMMARY_BASE_KINDS,
  "llm_provider_cooldown_skip",
  // Part W9: a fallback or set member skipped without a call (once per run per model), an
  // OpenRouter slug cooldown, and a skipped HyDE rewrite.  Timeline rows, not llm-errors sources.
  // The two skips are not errors.  The slug cooldown carries the HTTP status that caused it in
  // `status` (403 or 404), so isAuditError counts it as one of the run's errors; it carries a
  // runId only when it was set during a run, so only then does it reach a run at all.
  "llm_fallback_skipped",
  "openrouter_slug_cooldown_set",
  "rag_hyde_skipped",
  "model_rotation_pick",
  "usage_budget_enforced",
  "usage_budget_status",
  "socratic_lessons_skipped",
  "strategy_bull_truncated",
  "strategy_bull_repaired_partial_dropped",
  "strategy_bull_json_object_incomplete_dropped",
  "deterministic_bear_veto",
  "red_team_veto_override_requested",
  "red_team_half_size_unplaceable",
  "red_team_rereview_after_broker_minimum",
  "red_team_approved_at_half_after_broker_minimum",
  "proposal_rejected_off_candidate_opening",
  "proposal_escalated",
  "proposal_blocked_account_action_required",
  "proposal_blocked_broker_held_exit",
  "proposal_exit_side_normalized",
  "proposal_position_unverified",
  "socratic_override_applied",
  "socratic_override_refused",
  "socratic_case_write_failed",
  "strategy_rationale_collapse_gated",
  "rationale_diversity",
  "thesis_tag_assigned",
  "order_rejected_by_broker",
  "order_placement_uncertain",
  "order_placement_recovered_inline",
  "order_place_infrastructure_failed",
  "order_not_placed_retryable_http",
  "order_not_placed_lease_lost",
  "order_not_placed_position_unverified",
  "order_not_placed_exit_stop_release",
  "order_confirmed_not_placed",
  "order_blocked_live_preflight",
  "order_blocked_fresh_protective_state",
  "order_skipped_broker_minimum",
  "order_bumped_broker_minimum",
  "quote_staleness_warn",
  "evidence_age_anomaly",
  "run_failed_rotation",
  "run_state_override",
  "run_skipped_broker_unhealthy",
  "run_skipped_insufficient_equity",
  "run_skipped_market_closed",
  "run_skipped_over_budget",
  "run_skipped_score_threshold",
  "strategy_run_suppressed_budget",
  "strategy_run_suppressed_budget_reservation",
  "strategy_gather_used_last_good",
  "strategy_gather_broker_universe_recovery",
  "congress_gate_applied",
  "policy_violation_accuracy",
  "policy_violation_drawdown",
  "policy_violation_vol_panic",
  "accuracy_breaker_rearmed",
  "accuracy_breaker_recovered",
  "rag_retrieval_status",
  "rag_doc_type_coverage_empty",
  "account_action_required_probe",
  // Last, for the same reason as in OPS_RUN_SUMMARY_KINDS.
  "llm_call_latency"
];

/** One failure source of GET /api/ops/llm-errors. */
export interface OpsLlmErrorAuditSource {
  kind: string;
  /**
   * Narrows a kind that also records successes.  It is evaluated per row as a `matched` flag in
   * the SELECT list, NOT in the WHERE clause, so the statement's LIMIT bounds the rows examined
   * (every row of the kind in the window counts toward the 20,000-row cap, matched or not).
   */
  where?: string;
  /** A kind written for most calls or steps (thousands a day).  Heavy sources are read last. */
  heavy?: true;
}

/**
 * Failure sources for GET /api/ops/llm-errors.  Read order (buildOpsLlmErrors): every source
 * WITHOUT `heavy` in list order, then the llm_usage error rows, then the heavy sources in list
 * order.  Each read takes at most floor(rows left / reads left) of the 20,000-row cap, and what a
 * read leaves unused carries to the next, so a flood of one kind can never starve a rarer one.
 * Part W: append a new kind WITHOUT `heavy` (it is then read early); keep llm_call_latency last.
 */
export const OPS_LLM_ERROR_AUDIT_SOURCES: readonly OpsLlmErrorAuditSource[] = [
  { kind: "strategy_llm_failover" },
  { kind: "red_team_llm_failover" },
  { kind: "strategy_red_team_unavailable" },
  { kind: "llm_late_response_capture_error" },
  { kind: "llm_provider_cooldown_set" },
  { kind: "llm_provider_cooldown_exhausted" },
  { kind: "rag_hyde_failed" },
  {
    kind: "socratic_lessons_skipped",
    where: "json_extract(payload, '$.reason') IN ('llm_error', 'llm_empty', 'unparseable_llm_response', 'no_llm_key')"
  },
  { kind: "learning_review_failed" },
  { kind: "post_mortem_reflection", where: "json_extract(payload, '$.status') = 'failed'" },
  // Part W kinds named by the spec (W4, W11).
  { kind: "strategy_bull_unparseable" },
  { kind: "llm_side_call_failed" },
  // W2: a final-size Red re-review that could not run (a served re-review is not a failure).
  { kind: "red_team_rereview_after_broker_minimum", where: "json_extract(payload, '$.available') = 0" },
  // Heavy: read after everything above and after the llm_usage error rows.
  {
    kind: "llm_step",
    // W4: a completed step that carries a reason (an unparseable reply) is a failure too.
    where:
      "(json_extract(payload, '$.status') IN ('failed', 'fallback') OR (json_extract(payload, '$.status') = 'completed' AND json_extract(payload, '$.reason') IS NOT NULL))",
    heavy: true
  },
  { kind: "llm_late_response", where: "json_extract(payload, '$.ok') = 0", heavy: true },
  // One receipt per LLM call: always the very last read.
  { kind: "llm_call_latency", where: "json_extract(payload, '$.ok') = 0", heavy: true }
];

/** llm_usage statuses that record a failure (the column is NULL, success or one of these). */
export const OPS_LLM_USAGE_ERROR_STATUSES: readonly string[] = ["error", "timeout", "canceled"];
/** At most this many distinct llm_usage providers are read by /api/ops/llm-errors. */
export const OPS_LLM_USAGE_PROVIDER_CAP = 50;

/** Statuses strategy_runs.status may hold (src/lib/strategy-run-status.ts). */
export const OPS_RUN_STATUSES: readonly string[] = [
  "running",
  "completed",
  "failed",
  "skipped_budget",
  "skipped_market_closed",
  "skipped_broker_unhealthy",
  "skipped",
  "no_proposals",
  "no_proposals_degraded",
  "no_valid_result",
  "no_proposals_score_filtered"
];

const LESSON_ERROR_REASONS = new Set(["llm_error", "llm_empty", "unparseable_llm_response", "no_llm_key"]);

/** The final-size Red re-review after a broker-minimum bump: an error only when `available` is false. */
const REREVIEW_KIND = "red_team_rereview_after_broker_minimum";

/** Kinds that are an error by their very existence. */
const ALWAYS_ERROR_KINDS = new Set([
  "strategy_run_crashed",
  "strategy_llm_failover",
  "red_team_llm_failover",
  "strategy_red_team_unavailable",
  "llm_provider_cooldown_set",
  "llm_provider_cooldown_exhausted",
  "llm_late_response_capture_error",
  "rag_hyde_failed",
  "learning_review_failed",
  "strategy_bull_unparseable",
  "llm_side_call_failed",
  "socratic_case_write_failed",
  "order_rejected_by_broker",
  "order_place_infrastructure_failed"
]);

// ── Text cleaning (pure) ─────────────────────────────────────────────────────────────────────

const HTML_BLOCK = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const HTML_TAG = /<\/?[A-Za-z!][^<>]{0,2000}>/g;
const HTML_ENTITIES: Record<string, string> = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
/** 32+ hex characters: digests and key hashes (a UUID's dashes keep it out). */
const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g;
/** A value next to a key-, token-, secret-, password- or hash-named word, when it has letters. */
const SECRET_NAMED_VALUE =
  /\b([A-Za-z_-]*(?:key|token|secret|passw(?:or)?d|hash|signature|credential)[A-Za-z_-]*)(["']?\s*[:=]\s*["']?)(?=[^\s,;"'}<>]*[A-Za-z])[^\s,;"'}<>]{8,}/gi;

/**
 * One line of provider, exception, summary or payload text, safe to return to an agent: pre-sliced
 * (so a 50,000-character body costs bounded regex work), `<script>`/`<style>` bodies and tags
 * stripped, credentials redacted, whitespace collapsed, then capped.  Redaction runs BEFORE the
 * final cap so a key cut at the cap can never leave a fragment.  PURE.
 */
export function cleanOpsText(value: unknown, max: number = OPS_TEXT_DETAIL_MAX): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "string" ? value : String(value);
  const preSlice = Math.max(max * 8, 4_000);
  if (text.length > preSlice) {
    // Drop the token the slice cut through, so no partial credential survives the cut.
    text = text.slice(0, preSlice).replace(/[A-Za-z0-9._~+/=-]+$/, "");
  }
  text = text
    .replace(HTML_BLOCK, " ")
    .replace(HTML_TAG, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITIES[entity] ?? " ");
  text = redactProviderText(text).replace(LONG_HEX, "[redacted]").replace(SECRET_NAMED_VALUE, "$1$2[redacted]");
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// ── Field-name policy (pure) ─────────────────────────────────────────────────────────────────

function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** A field with any of these words is never returned, whatever its value. */
const SECRET_WORDS = new Set([
  "key",
  "keys",
  "apikey",
  "secret",
  "secrets",
  "password",
  "passwd",
  "passphrase",
  "authorization",
  "auth",
  "cookie",
  "cookies",
  "bearer",
  "credential",
  "credentials",
  "hash",
  "signature",
  "jwt",
  "headers",
  "header",
  "messages"
]);
/** Words that make a `prompt` / `token` field a count, a version or an id rather than text. */
const COUNT_WORDS = new Set(["tokens", "count", "counts", "limit", "cap", "budget", "version", "id", "chars", "length", "bytes", "max", "min", "today", "total", "used"]);
/** Enum-valued fields whose names contain a secret word but whose values are not secrets. */
const ENUM_FIELD_ALLOW = new Set(["keySource"]);

/**
 * True when a payload field must never leave the server: a secret-ish name (key, token, secret,
 * authorization, password, cookie, hash...), prompt text, headers, a request body, or an account
 * number.  `value` matters only for `token`/`prompt` names: a NUMBER under such a name is a count
 * (`completionTokens`, `tokenLimit`) and is kept.  PURE.
 */
export function isWithheldFieldName(name: string, value?: unknown): boolean {
  if (ENUM_FIELD_ALLOW.has(name)) {
    return !(typeof value === "string" && /^[a-z_-]{1,20}$/.test(value));
  }
  const words = nameWords(name);
  if (words.length === 0) return false;
  if (words.some((word) => SECRET_WORDS.has(word))) return true;
  if (words.includes("account") && words.includes("number")) return true;
  if ((words.includes("request") || words.includes("req")) && words.some((w) => w === "body" || w === "payload" || w === "raw")) return true;
  const isCountLike = typeof value === "number" || typeof value === "boolean" || value === null;
  if (words.includes("token") || words.includes("prompt") || words.includes("prompts")) {
    if (isCountLike) return false;
    return !words.some((word) => COUNT_WORDS.has(word));
  }
  return false;
}

// ── Generic audit payload projection (pure; the security boundary) ───────────────────────────

export interface ProjectedAuditPayload {
  fields: Record<string, unknown>;
  /** True when an array, the key cap or the event budget cut something. */
  truncated: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textCapFor(name: string): number {
  return name === "summary" ? OPS_TEXT_SUMMARY_MAX : OPS_TEXT_DETAIL_MAX;
}

/**
 * Project an audit payload into fields an agent may read: scalars kept (strings cleaned and capped,
 * 2,000 for `summary`, 500 otherwise), nested objects flattened ONE level (`parent.child`), arrays
 * capped at 20 items (array items that are objects keep only their own scalar and scalar-array
 * fields), deeper structure dropped.  Withheld names (see isWithheldFieldName) are skipped at every
 * level.  Bounded by OPS_EVENT_CHAR_BUDGET.  PURE.
 */
export function projectAuditPayload(payload: unknown): ProjectedAuditPayload {
  const fields: Record<string, unknown> = {};
  let truncated = false;
  let budget = OPS_EVENT_CHAR_BUDGET;
  if (!isPlainObject(payload)) {
    if (payload === null || payload === undefined) return { fields, truncated };
    return { fields: { value: projectScalar("value", payload) ?? null }, truncated };
  }

  const spend = (value: unknown): boolean => {
    const cost = typeof value === "string" ? value.length + 8 : 12;
    if (budget - cost < 0) {
      truncated = true;
      return false;
    }
    budget -= cost;
    return true;
  };

  function projectScalar(name: string, value: unknown): string | number | boolean | null | undefined {
    if (value === null) return null;
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string") return cleanOpsText(value, textCapFor(name));
    return undefined;
  }

  const projectScalarArray = (name: string, items: unknown[]): unknown[] => {
    const out: unknown[] = [];
    for (const item of items.slice(0, OPS_ARRAY_CAP)) {
      const scalar = projectScalar(name, item);
      if (scalar === undefined) {
        truncated = true;
        continue;
      }
      if (!spend(scalar)) break;
      out.push(scalar);
    }
    if (items.length > OPS_ARRAY_CAP) truncated = true;
    return out;
  };

  const projectItemObject = (item: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    let keys = 0;
    for (const [key, value] of Object.entries(item)) {
      if (isWithheldFieldName(key, value)) continue;
      if (keys >= 30) {
        truncated = true;
        break;
      }
      if (Array.isArray(value)) {
        // Only arrays of scalars survive inside an array item; deeper structure is dropped.
        if (value.some((entry) => isPlainObject(entry) || Array.isArray(entry))) {
          truncated = true;
          continue;
        }
        out[key] = projectScalarArray(key, value);
        keys += 1;
        continue;
      }
      const scalar = projectScalar(key, value);
      if (scalar === undefined) {
        truncated = true;
        continue;
      }
      if (!spend(scalar)) break;
      out[key] = scalar;
      keys += 1;
    }
    return out;
  };

  let keys = 0;
  const put = (name: string, value: unknown): boolean => {
    if (keys >= 80) {
      truncated = true;
      return false;
    }
    fields[name] = value;
    keys += 1;
    return true;
  };

  for (const [key, value] of Object.entries(payload)) {
    if (budget <= 0) {
      truncated = true;
      break;
    }
    if (isWithheldFieldName(key, value)) continue;
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value.slice(0, OPS_ARRAY_CAP)) {
        if (isPlainObject(item)) out.push(projectItemObject(item));
        else if (Array.isArray(item)) truncated = true;
        else {
          const scalar = projectScalar(key, item);
          if (scalar !== undefined && spend(scalar)) out.push(scalar);
        }
      }
      if (value.length > OPS_ARRAY_CAP) truncated = true;
      if (!put(key, out)) break;
      continue;
    }
    if (isPlainObject(value)) {
      for (const [childKey, childValue] of Object.entries(value)) {
        if (isWithheldFieldName(childKey, childValue)) continue;
        const name = `${key}.${childKey}`;
        if (Array.isArray(childValue)) {
          if (childValue.some((item) => isPlainObject(item) || Array.isArray(item))) {
            truncated = true;
            continue;
          }
          if (!put(name, projectScalarArray(childKey, childValue))) break;
          continue;
        }
        const scalar = projectScalar(childKey, childValue);
        if (scalar === undefined) {
          truncated = true;
          continue;
        }
        if (!spend(scalar)) break;
        if (!put(name, scalar)) break;
      }
      continue;
    }
    const scalar = projectScalar(key, value);
    if (scalar === undefined) continue;
    if (!spend(scalar)) break;
    if (!put(key, scalar)) break;
  }
  return { fields, truncated };
}

// ── Error extraction (pure) ──────────────────────────────────────────────────────────────────

export type OpsSeat = "green" | "red";

export interface OpsRunError {
  at: string | null;
  source: "audit" | "llm_usage" | "run" | "proposal";
  kind: string;
  seat: OpsSeat | null;
  model: string | null;
  httpStatus: number | null;
  message: string;
}

export interface OpsAuditErrorFacts extends OpsRunError {
  /** Grouping key for /api/ops/llm-errors: a failure code (malformed_response, billing, timeout...). */
  errorKind: string;
  context: string;
  runId: string | null;
}

/** Green or Red, from an audit's own seat / step fields or its kind. */
export function auditSeat(kind: string, payload: Record<string, unknown>): OpsSeat | null {
  if (payload.seat === "green" || payload.seat === "red") return payload.seat;
  const step = str(payload.step);
  if (step === "bull" || step === "green") return "green";
  if (step === "red" || step === "bear") return "red";
  if (kind.startsWith("red_team_") || kind === "strategy_red_team_unavailable" || kind === "proposal_rejected_by_red_team") return "red";
  if (kind === "strategy_llm_failover" || kind.startsWith("strategy_bull_")) return "green";
  return null;
}

const KIND_CONTEXT: Record<string, string> = {
  rag_hyde_failed: "rag-hyde",
  socratic_lessons_skipped: "outcome-postmortem",
  learning_review_failed: "learning-review",
  post_mortem_reflection: "post-mortem"
};

/** The llm_usage-style context an audit belongs to (strategy, red-team, rag-hyde, ...). */
export function auditContext(kind: string, payload: Record<string, unknown>, seat: OpsSeat | null): string {
  const own = str(payload.context);
  if (own) return cleanOpsText(own, 60);
  if (KIND_CONTEXT[kind]) return KIND_CONTEXT[kind];
  if (kind === "llm_side_call_failed") return cleanOpsText(str(payload.job) ?? "side-call", 60);
  if (seat === "green") return "strategy";
  if (seat === "red") return "red-team";
  return "other";
}

function auditHttpStatus(payload: Record<string, unknown>): number | null {
  const http = num(payload.httpStatus);
  if (http !== null) return http;
  return num(payload.status);
}

function auditModel(payload: Record<string, unknown>): string | null {
  const model = str(payload.model) ?? str(payload.fromModel) ?? str(payload.servedModel);
  return model ? cleanOpsText(model, 160) : null;
}

/** Top-level string fields named like an error (`error`, `errorMessage`, `availabilityError`...). */
function errorNamedStrings(payload: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (!/error(message)?$/i.test(key) || isWithheldFieldName(key, value)) continue;
    const text = str(value);
    if (text) out.push(text);
  }
  return out;
}

/** True when this audit row records a failure (spec R3 errors / R4 sources). */
export function isAuditError(kind: string, payload: Record<string, unknown>): boolean {
  if (ALWAYS_ERROR_KINDS.has(kind)) return true;
  // W2: a final-size Red re-review that could not run is a failure even with no diagnostics (a D1
  // hold with no independent reviewer, or the approval-time writer, which records none).
  if (kind === REREVIEW_KIND && payload.available === false) return true;
  if (errorNamedStrings(payload).length > 0 || str(payload.providerDetail)) return true;
  const http = auditHttpStatus(payload);
  if (http !== null && http >= 400) return true;
  if (payload.ok === false) return true;
  if (str(payload.failureKind)) return true;
  if (kind === "llm_step") {
    const status = str(payload.status);
    if (status === "failed" || status === "fallback") return true;
    // W4: a completed step that carries a reason (an unparseable reply) is an error too.
    return status === "completed" && str(payload.reason) !== null;
  }
  if (kind === "strategy_run") return payload.status === "failed";
  if (kind === "socratic_lessons_skipped") return LESSON_ERROR_REASONS.has(String(payload.reason ?? ""));
  if (kind === "post_mortem_reflection") return payload.status === "failed";
  return false;
}

/** A failure code for grouping: billing, a failureKind, a reason code, http_error, no_response... */
export function auditErrorKind(kind: string, payload: Record<string, unknown>): string {
  if (payload.billing === true) return "billing";
  const failureKind = str(payload.failureKind);
  if (failureKind) return cleanOpsText(failureKind, 60);
  if (kind === "llm_provider_cooldown_set" && str(payload.kind)) return `cooldown_${cleanOpsText(payload.kind, 40)}`;
  if ((kind === "llm_side_call_failed" || kind === "rag_hyde_failed") && str(payload.kind)) return cleanOpsText(payload.kind, 60);
  const reason = str(payload.reason);
  if (reason && /^[a-z][a-z0-9_]{2,40}$/.test(reason)) return reason;
  if (auditHttpStatus(payload) !== null && (auditHttpStatus(payload) ?? 0) >= 400) return "http_error";
  if (payload.ok === false) return "no_response";
  if (kind === "llm_step") return "step_failed";
  // The re-review records no failureKind: a timeout groups as one, anything else as unavailable.
  if (kind === REREVIEW_KIND && payload.available === false) return str(payload.timedOut) ? "timeout" : "unavailable";
  return kind;
}

/**
 * A Part W field whose writer may store a string, a list (models tried, stack frames) or a flat
 * object (a thrown cause's code and message) as one line, or null when it holds nothing to show.
 * Withheld names are dropped; the caller cleans and caps the joined message.  PURE.
 */
function textList(value: unknown): string | null {
  if (typeof value === "string") return str(value);
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 20)
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (typeof item === "number" && Number.isFinite(item)) return String(item);
        if (isPlainObject(item)) return [str(item.model), str(item.provider)].filter(Boolean).join(" ");
        return "";
      })
      .filter(Boolean);
    return items.length > 0 ? items.join(", ") : null;
  }
  if (isPlainObject(value)) {
    const pairs = Object.entries(value)
      .filter(([name, member]) => !isWithheldFieldName(name, member) && (typeof member === "string" || typeof member === "number"))
      .slice(0, 10)
      .map(([name, member]) => `${name} ${String(member).trim()}`);
    return pairs.length > 0 ? pairs.join(", ") : null;
  }
  return null;
}

function pushDistinct(parts: string[], value: unknown, prefix = ""): void {
  const text = str(value);
  if (!text) return;
  const full = `${prefix}${text}`;
  if (parts.some((part) => part === full || part.includes(text))) return;
  parts.push(full);
}

/** The specific message an error audit carries, assembled from its text fields, cleaned. */
export function auditErrorMessage(kind: string, payload: Record<string, unknown>): string {
  const parts: string[] = [];
  const errorName = str(payload.errorName);
  const phase = str(payload.phase);
  if (errorName || phase) parts.push([phase ? `[${phase}]` : "", errorName ?? ""].filter(Boolean).join(" "));
  if (kind === "llm_provider_cooldown_set") {
    const lane = [str(payload.kind), "cooldown on", str(payload.provider) ?? "provider"].filter(Boolean).join(" ");
    const http = num(payload.httpStatus);
    parts.push(http !== null ? `${lane} after HTTP ${http}` : lane);
  }
  if (kind === "llm_provider_cooldown_exhausted" && Array.isArray(payload.providers)) {
    const lanes = payload.providers
      .slice(0, 10)
      .map((item) => (typeof item === "string" ? item : isPlainObject(item) ? [str(item.provider), str(item.model), str(item.kind)].filter(Boolean).join(" ") : ""))
      .filter(Boolean);
    parts.push(`every provider lane is cooling: ${lanes.join(", ")}`);
  }
  // The re-review's own hold text says what could not run and why; a D1 hold and the approval-time
  // writer record nothing else.  Cleaned and capped with the rest below.
  if (kind === REREVIEW_KIND && payload.available === false) pushDistinct(parts, payload.ownerApprovalReason);
  pushDistinct(parts, payload.reason);
  for (const text of errorNamedStrings(payload)) pushDistinct(parts, text);
  pushDistinct(parts, payload.detail);
  pushDistinct(parts, payload.message);
  if (kind === "strategy_run" || kind === "strategy_run_crashed") pushDistinct(parts, payload.summary);
  // ST-4713: a crashed run's receipt records the last pipeline step reached; surface it in the
  // run inspector's error detail instead of leaving the stopping point invisible.
  if (kind === "strategy_run_crashed") pushDistinct(parts, payload.lastStep, "last step: ");
  pushDistinct(parts, payload.providerDetail);
  // Part W2 and W12: the thrown cause, which timeout fired, the models a review tried, and a
  // failed run's stack head (file names only).  Each passes through cleanOpsText with the rest.
  pushDistinct(parts, textList(payload.cause), "cause: ");
  const timedOut = str(payload.timedOut);
  const timeoutMs = num(payload.timeoutMs);
  if (timedOut === "soft" || timedOut === "hard") parts.push(`${timedOut} timeout fired${timeoutMs !== null ? ` after ${Math.round(timeoutMs)} ms` : ""}`);
  pushDistinct(parts, textList(payload.triedModels), "tried: ");
  pushDistinct(parts, textList(payload.stackHead), "at: ");
  pushDistinct(parts, payload.bodySnippet, "body: ");
  const finishReason = str(payload.finishReason);
  if (finishReason && (kind.endsWith("_failover") || kind === "strategy_bull_unparseable")) parts.push(`finish_reason=${finishReason}`);
  if (kind === "strategy_bull_unparseable") pushDistinct(parts, payload.textSnippet, "text: ");
  if (parts.length === 0) {
    const http = auditHttpStatus(payload);
    if (http !== null) parts.push(`HTTP ${http}`);
    else if (payload.ok === false) parts.push("call failed with no response");
    else parts.push(kind);
  }
  return cleanOpsText(parts.join(" | "), OPS_TEXT_DETAIL_MAX);
}

/** Error facts for one audit row, or null when the row is not a failure.  PURE. */
export function auditEventError(kind: string, at: string | null, payload: unknown): OpsAuditErrorFacts | null {
  if (!isPlainObject(payload)) return null;
  if (!isAuditError(kind, payload)) return null;
  const seat = auditSeat(kind, payload);
  const http = auditHttpStatus(payload);
  return {
    at,
    source: "audit",
    kind,
    seat,
    model: auditModel(payload),
    httpStatus: http !== null && http >= 100 ? http : null,
    message: auditErrorMessage(kind, payload),
    errorKind: auditErrorKind(kind, payload),
    context: auditContext(kind, payload, seat),
    runId: str(payload.runId)
  };
}

// ── Run rows and summaries ───────────────────────────────────────────────────────────────────

interface StrategyRunRow {
  id: string;
  user_id: string;
  connected_account_id: string | null;
  started_at: string;
  finished_at: string | null;
  status: string;
  summary: string | null;
  origin: string | null;
  owner_instance: string | null;
}

/** One audit row read for a run.  `payload` is null when unparseable or over the size cap. */
export interface RunAuditRow {
  rowid: number;
  at: string;
  kind: string;
  runId: string | null;
  payload: Record<string, unknown> | null;
  payloadChars: number;
}

export interface RunUsageRow {
  created_at: string;
  run_id: string | null;
  context: string | null;
  seat: string | null;
  model: string | null;
  served_model: string | null;
  status: string | null;
  latency_ms: number | null;
  cost_usd: number | null;
  cost_source: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  /** The provider's own total when it reported one (else the sum of the parts); optional so
   *  hand-built rows stay valid.  Read for the D9 "cost on record" rule, as the receipts read it. */
  total_tokens?: number | null;
  attempt_index: number | null;
  selection_mode: string | null;
  reasoning_effort: string | null;
  provider_request_id: string | null;
}

/** Red facts read from one stored proposal (trade_proposals.proposal JSON). */
export interface ProposalRedFacts {
  runId: string;
  status: string;
  held: boolean;
  /** approve | approve-at-half | reject | unavailable | not-reviewed */
  redVerdict: string;
  reviewedByModel: string | null;
  /** Owner ruling 7: the proposal's `modelSelection.green.servedFrom` / `.red.servedFrom`.
   *  Optional so older callers and fixtures keep working; absent reads as null. */
  greenServedFrom?: "chosen" | "named-fallback" | null;
  redServedFrom?: "chosen" | "named-fallback" | null;
  /** The proposal's symbol and side, which pair a stored Red rejection with its
   *  `proposal_rejected_by_red_team` audit (`auditOnlyRedRejections`).  Optional like the above. */
  symbol?: string | null;
  side?: string | null;
}

export interface OpsRunProposalCounts {
  total: number;
  proposed: number;
  heldForHuman: number;
  placed: number;
  filled: number;
  blocked: number;
  rejectedByRed: number;
  rejectedByBroker: number;
  expired: number;
  other: number;
  byStatus: Record<string, number>;
}

export interface OpsRunLlmSummary {
  green: {
    triedModels: string[];
    servedModel: string | null;
    attempts: number;
    failovers: number;
    lastStatus: string | null;
    /** Owner ruling 7: whether one of Green's chosen models or one of its named fallbacks served
     *  (the completed Green step, else the run's stored proposals).  Absent for a single-model
     *  Green, a run where Green did not serve, or an older run. */
    servedFrom?: "chosen" | "named-fallback";
  };
  red: {
    reviews: number;
    verdicts: { approve: number; approveAtHalf: number; reject: number; unavailable: number };
    failovers: number;
    selfReviewSkips: number;
    models: string[];
    /** Owner ruling 7: how many of the run's reviews were served by one of Red's chosen models and
     *  how many by one of its named fallbacks (stored proposals only; a review with no such stamp,
     *  a single-model Red or a held review, counts in neither).  Absent when both are 0. */
    servedFrom?: { chosen: number; namedFallback: number };
  };
  /** llm_usage rows charged to this run: every row with this run_id written before the run
   *  finished, plus its late replies ("strategy-late" / "red-team-late") whenever they arrived.
   *  Failed attempts are included (see failedAttempts).  A row with the run's id written AFTER the
   *  run finished that is not a late reply (an owner's manual Red retry of one of the run's
   *  proposals) is not the run's spend and is counted in afterRunCalls instead, the same finish
   *  rule as the run receipts (getLlmUsageByStrategyRun).  Null when llm_usage has no run_id column. */
  calls: number | null;
  failedAttempts: number | null;
  /** Total cost of the rows counted in `calls`, late rows included; null when no row carries a cost. */
  costUsd: number | null;
  /** The part of costUsd paid for replies that arrived after the run stopped waiting. */
  lateCostUsd: number | null;
  /** Rows counted in `calls` that are not failed attempts (status NULL or "success") and whose cost
   *  is NOT on record: no cost, a cost that is not a finite non-negative amount, or $0 although
   *  tokens were used (lead decision D9: such a call is never read as free).  When above 0,
   *  `costUsd` is a floor, not the run's whole cost.  Null when `calls` is null. */
  uncostedCalls: number | null;
  /** Rows with this run_id written after the run finished that are not late replies (a manual Red
   *  retry of one of the run's proposals, made later from the proposal page).  Shown so they are
   *  never silently dropped, but not the run's spend.  Null when `calls` is null. */
  afterRunCalls: number | null;
  /** What those after-run rows cost; null when none of them carries a cost. */
  afterRunCostUsd: number | null;
  phaseReached: { step: string; status: string | null; model: string | null; at: string | null } | null;
}

export interface OpsRunSummary {
  id: string;
  userId: string;
  connectedAccountId: string | null;
  accountLabel: string | null;
  origin: string | null;
  ownerInstance: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  status: string;
  summary: string;
  proposals: OpsRunProposalCounts;
  llm: OpsRunLlmSummary;
  firstError: Omit<OpsRunError, "seat"> | null;
}

/** Final verdict word for a stored Red verdict object.  PURE. */
export function redVerdictWord(verdict: unknown): string {
  if (!isPlainObject(verdict)) return "not-reviewed";
  if (verdict.available === false) return "unavailable";
  if (verdict.verdict === "approve" || verdict.verdict === "approve-at-half" || verdict.verdict === "reject") return verdict.verdict;
  if (verdict.rejected === true) return "reject";
  return "approve";
}

/** A symbol or side read only to pair records, never returned: the raw text, trimmed, so a long value
 *  is not cut (as display text is) before it is compared with the audit's own raw value. */
function pairingText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Pairs a Red rejection audit with its stored proposal row: upper-case symbol and lower-case side. */
function redRejectionKey(symbol: unknown, side: unknown): string | null {
  const cleanSymbol = typeof symbol === "string" ? symbol.trim().toUpperCase() : "";
  const cleanSide = typeof side === "string" ? side.trim().toLowerCase() : "";
  return cleanSymbol ? `${cleanSymbol}|${cleanSide}` : null;
}

/**
 * The run's `proposal_rejected_by_red_team` audits that no stored proposal row already shows.  PURE.
 *
 * A Red veto is written twice: as a `trade_proposals` row with status `rejected_by_red_team`
 * (./strategy, since the single-adversary consolidation of July 2026) and as this audit.  The row
 * insert is best-effort, so an audit whose row was never written is the only rejection the stored
 * rows miss.  Audits pair one-to-one with stored rejections by symbol and side, in order; an audit
 * with no symbol cannot pair and is kept.
 */
export function auditOnlyRedRejections<T extends Pick<RunAuditRow, "kind" | "payload">>(
  audits: readonly T[],
  stored: readonly Pick<ProposalRedFacts, "status" | "symbol" | "side">[]
): T[] {
  const unpaired = new Map<string, number>();
  for (const fact of stored) {
    if (fact.status !== "rejected_by_red_team") continue;
    const key = redRejectionKey(fact.symbol, fact.side);
    if (key) unpaired.set(key, (unpaired.get(key) ?? 0) + 1);
  }
  const auditOnly: T[] = [];
  for (const row of audits) {
    if (row.kind !== "proposal_rejected_by_red_team" || !row.payload) continue;
    const key = redRejectionKey(row.payload.symbol, row.payload.side);
    const left = key ? unpaired.get(key) ?? 0 : 0;
    if (key && left > 0) {
      unpaired.set(key, left - 1);
      continue;
    }
    auditOnly.push(row);
  }
  return auditOnly;
}

/** Proposal counts by final status for one run.  PURE.  `auditOnlyRejections` is the number of Red
 *  rejections known only from audits (`auditOnlyRedRejections`); a stored `rejected_by_red_team`
 *  row counts as a Red rejection itself. */
export function countRunProposals(facts: readonly ProposalRedFacts[], auditOnlyRejections: number): OpsRunProposalCounts {
  const counts: OpsRunProposalCounts = {
    total: 0,
    proposed: 0,
    heldForHuman: 0,
    placed: 0,
    filled: 0,
    blocked: 0,
    rejectedByRed: auditOnlyRejections,
    rejectedByBroker: 0,
    expired: 0,
    other: 0,
    byStatus: {}
  };
  for (const fact of facts) {
    counts.total += 1;
    counts.byStatus[fact.status] = (counts.byStatus[fact.status] ?? 0) + 1;
    if (fact.status === "proposed") {
      if (fact.held) counts.heldForHuman += 1;
      else counts.proposed += 1;
    } else if (fact.status === "placed") counts.placed += 1;
    else if (fact.status === "filled") counts.filled += 1;
    else if (fact.status === "blocked") counts.blocked += 1;
    else if (fact.status === "rejected_by_red_team") counts.rejectedByRed += 1;
    else if (fact.status === "rejected_by_broker") counts.rejectedByBroker += 1;
    else if (fact.status === "expired") counts.expired += 1;
    else counts.other += 1;
  }
  // A Red rejection whose stored row was never written is known only from its audit, so those are
  // counted on top of the stored rows.  Paired audits are already counted through their rows.
  counts.total += auditOnlyRejections;
  return counts;
}

function pushModel(list: string[], model: string | null): void {
  if (!model) return;
  const clean = cleanOpsText(model, 160);
  if (list[list.length - 1] !== clean) list.push(clean);
}

/** Late-reply contexts that stay the run's spend whenever they arrive (getLlmUsageByStrategyRun's
 *  finish rule).  "red-team-retry-late" is a late reply to the owner's manual retry: not a run's. */
const RUN_LATE_REPLY_CONTEXTS: ReadonlySet<string> = new Set(["strategy-late", "red-team-late"]);

/** A row written after the run finished that is not one of its late replies.  PURE. */
function isAfterRunUsage(row: RunUsageRow, finishedAt: string | null | undefined): boolean {
  return Boolean(finishedAt) && row.created_at > finishedAt! && !RUN_LATE_REPLY_CONTEXTS.has(row.context ?? "");
}

/** The cost of a usage row is on record (the receipts' `priced` rule, lead decision D9).  PURE. */
function usageCostOnRecord(row: RunUsageRow): boolean {
  if (typeof row.cost_usd !== "number" || !Number.isFinite(row.cost_usd) || row.cost_usd < 0) return false;
  // The receipts read total_tokens; fall back to the parts for a row (or an older database) without it.
  const tokens = typeof row.total_tokens === "number" ? row.total_tokens : (row.prompt_tokens ?? 0) + (row.completion_tokens ?? 0);
  return !(row.cost_usd === 0 && tokens > 0);
}

/** The llm block of a run, from its audits, its stored proposals and its llm_usage rows.  PURE.
 *  `finishedAt` (the run's finished_at) applies the receipts' finish rule; without it every row
 *  is the run's (a run still running, or an older caller). */
export function summarizeRunLlm(
  audits: readonly RunAuditRow[],
  proposals: readonly ProposalRedFacts[],
  usage: readonly RunUsageRow[] | null,
  finishedAt?: string | null
): OpsRunLlmSummary {
  const ofKind = (kind: string) => audits.filter((row) => row.kind === kind && row.payload);
  const hops = ofKind("strategy_llm_failover").filter((row) => row.payload!.action !== "skip");
  const llmSteps = ofKind("llm_step");
  const bullSteps = llmSteps.filter((row) => row.payload!.step === "bull");

  const triedModels: string[] = [];
  for (const hop of hops) {
    pushModel(triedModels, str(hop.payload!.fromModel));
    pushModel(triedModels, str(hop.payload!.toModel));
  }
  if (triedModels.length === 0) {
    for (const step of bullSteps) {
      const model = str(step.payload!.model);
      if (model && !triedModels.includes(cleanOpsText(model, 160))) pushModel(triedModels, model);
    }
  }
  const served = [...bullSteps].reverse().find((row) => row.payload!.status === "completed");
  const lastBull = bullSteps[bullSteps.length - 1];

  let approve = 0;
  let approveAtHalf = 0;
  // Stored rejections count through their facts below; add only the audit-only ones.
  let reject = auditOnlyRedRejections(audits, proposals).length;
  let unavailable = 0;
  const redModels: string[] = [];
  // Owner ruling 7: which kind of model served each team (chosen model or named fallback).
  const redServedFrom = { chosen: 0, namedFallback: 0 };
  let proposalGreenServedFrom: "chosen" | "named-fallback" | null = null;
  for (const fact of proposals) {
    // A stored rejected_by_red_team row is a Red rejection whatever its verdict object says: an
    // older row may carry none (read as "not-reviewed"), and its audit has been paired away above.
    const verdict = fact.status === "rejected_by_red_team" ? "reject" : fact.redVerdict;
    if (verdict === "approve") approve += 1;
    else if (verdict === "approve-at-half") approveAtHalf += 1;
    else if (verdict === "reject") reject += 1;
    else if (verdict === "unavailable") unavailable += 1;
    if (fact.reviewedByModel && !redModels.includes(fact.reviewedByModel)) redModels.push(fact.reviewedByModel);
    if (fact.redServedFrom === "chosen") redServedFrom.chosen += 1;
    else if (fact.redServedFrom === "named-fallback") redServedFrom.namedFallback += 1;
    if (!proposalGreenServedFrom && fact.greenServedFrom) proposalGreenServedFrom = fact.greenServedFrom;
  }
  for (const kind of ["proposal_rejected_by_red_team", "red_team_approved_at_half", "strategy_red_team_unavailable"]) {
    for (const row of ofKind(kind)) {
      const model = str(row.payload!.model);
      const clean = model ? cleanOpsText(model, 160) : null;
      if (clean && !redModels.includes(clean)) redModels.push(clean);
    }
  }

  let calls: number | null = null;
  let failedAttempts: number | null = null;
  let costUsd: number | null = null;
  let lateCostUsd: number | null = null;
  let uncostedCalls: number | null = null;
  let afterRunCalls: number | null = null;
  let afterRunCostUsd: number | null = null;
  if (usage) {
    const inRun = usage.filter((row) => !isAfterRunUsage(row, finishedAt));
    const afterRun = usage.filter((row) => isAfterRunUsage(row, finishedAt));
    const failed = (row: RunUsageRow) => row.status !== null && row.status !== "success";
    calls = inRun.length;
    failedAttempts = inRun.filter(failed).length;
    uncostedCalls = inRun.filter((row) => !failed(row) && !usageCostOnRecord(row)).length;
    for (const row of inRun) {
      if (typeof row.cost_usd !== "number" || !Number.isFinite(row.cost_usd)) continue;
      costUsd = (costUsd ?? 0) + row.cost_usd;
      if ((row.context ?? "").endsWith("-late")) lateCostUsd = (lateCostUsd ?? 0) + row.cost_usd;
    }
    if (costUsd !== null) costUsd = Math.round(costUsd * 1e6) / 1e6;
    if (lateCostUsd !== null) lateCostUsd = Math.round(lateCostUsd * 1e6) / 1e6;
    else if (costUsd !== null) lateCostUsd = 0;
    afterRunCalls = afterRun.length;
    for (const row of afterRun) {
      if (typeof row.cost_usd !== "number" || !Number.isFinite(row.cost_usd)) continue;
      afterRunCostUsd = (afterRunCostUsd ?? 0) + row.cost_usd;
    }
    if (afterRunCostUsd !== null) afterRunCostUsd = Math.round(afterRunCostUsd * 1e6) / 1e6;
  }

  let phaseReached: OpsRunLlmSummary["phaseReached"] = null;
  const lastStep = llmSteps[llmSteps.length - 1];
  if (lastStep) {
    phaseReached = {
      step: cleanOpsText(lastStep.payload!.step ?? "unknown", 40),
      status: str(lastStep.payload!.status),
      model: str(lastStep.payload!.model) ? cleanOpsText(lastStep.payload!.model, 160) : null,
      at: lastStep.at
    };
  } else {
    const runRow = ofKind("strategy_run").pop();
    const steps = runRow && Array.isArray(runRow.payload!.llmSteps) ? (runRow.payload!.llmSteps as unknown[]) : [];
    const last = steps[steps.length - 1];
    if (isPlainObject(last)) {
      phaseReached = {
        step: cleanOpsText(last.step ?? "unknown", 40),
        status: str(last.status),
        model: str(last.model) ? cleanOpsText(last.model, 160) : null,
        at: runRow?.at ?? null
      };
    }
  }

  const greenServedFrom = (served ? servedFromWord(served.payload!.servedFrom) : null) ?? proposalGreenServedFrom;
  return {
    green: {
      triedModels: triedModels.slice(0, OPS_ARRAY_CAP),
      servedModel: served && str(served.payload!.model) ? cleanOpsText(served.payload!.model, 160) : null,
      attempts: bullSteps.length > 0 || hops.length > 0 ? hops.length + 1 : 0,
      failovers: hops.length,
      lastStatus: lastBull ? str(lastBull.payload!.status) : null,
      ...(greenServedFrom ? { servedFrom: greenServedFrom } : {})
    },
    red: {
      reviews: approve + approveAtHalf + reject + unavailable,
      verdicts: { approve, approveAtHalf, reject, unavailable },
      failovers: ofKind("red_team_llm_failover").length,
      selfReviewSkips: ofKind("red_team_self_review_skipped").length,
      models: redModels.slice(0, OPS_ARRAY_CAP),
      ...(redServedFrom.chosen + redServedFrom.namedFallback > 0 ? { servedFrom: redServedFrom } : {})
    },
    calls,
    failedAttempts,
    costUsd,
    lateCostUsd,
    uncostedCalls,
    afterRunCalls,
    afterRunCostUsd,
    phaseReached
  };
}

function usageSeat(value: string | null): OpsSeat | null {
  return value === "green" || value === "red" ? value : null;
}

/** Every error found in a run, oldest first: audits, failed llm_usage rows, the failed summary.  PURE. */
export function collectRunErrors(
  run: { status: string; summary: string | null; finished_at: string | null; started_at: string },
  audits: readonly RunAuditRow[],
  usage: readonly RunUsageRow[] | null,
  proposalErrors: ReadonlyArray<{ at: string; message: string }> = []
): OpsRunError[] {
  const errors: OpsRunError[] = [];
  for (const row of audits) {
    if (!row.payload) continue;
    const facts = auditEventError(row.kind, row.at, row.payload);
    if (!facts) continue;
    errors.push({ at: facts.at, source: "audit", kind: facts.kind, seat: facts.seat, model: facts.model, httpStatus: facts.httpStatus, message: facts.message });
  }
  for (const row of usage ?? []) {
    if (row.status === null || row.status === "success") continue;
    errors.push({
      at: row.created_at,
      source: "llm_usage",
      kind: row.status,
      seat: usageSeat(row.seat),
      model: row.model ? cleanOpsText(row.model, 160) : null,
      httpStatus: null,
      message: cleanOpsText(
        `llm_usage status ${row.status} (context ${row.context ?? "unknown"}${row.attempt_index !== null ? `, attempt ${row.attempt_index}` : ""}); the error text is on the run's audits`,
        OPS_TEXT_DETAIL_MAX
      )
    });
  }
  for (const proposal of proposalErrors) {
    errors.push({ at: proposal.at, source: "proposal", kind: "proposal_error", seat: null, model: null, httpStatus: null, message: cleanOpsText(proposal.message) });
  }
  if (run.status === "failed" && str(run.summary)) {
    errors.push({
      at: run.finished_at ?? run.started_at,
      source: "run",
      kind: "run_failed",
      seat: null,
      model: null,
      httpStatus: null,
      message: cleanOpsText(run.summary, OPS_TEXT_DETAIL_MAX)
    });
  }
  return errors
    .map((error, index) => ({ error, index }))
    .sort((a, b) => (a.error.at ?? "").localeCompare(b.error.at ?? "") || a.index - b.index)
    .map(({ error }) => error);
}

// ── Query parsing ────────────────────────────────────────────────────────────────────────────

export interface OpsWindow {
  since: string;
  until: string;
  /** True when the requested span was longer than OPS_WINDOW_MAX_DAYS and was cut. */
  clamped: boolean;
}

function parseIsoParam(value: string | null, name: string): { ok: true; ms: number | null } | { ok: false; error: string } {
  if (value === null || value.trim() === "") return { ok: true, ms: null };
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) return { ok: false, error: `${name} must be an ISO 8601 date or time.` };
  return { ok: true, ms };
}

/** since/until with a default span and the 31-day cap (the newest end is kept).  PURE. */
export function resolveOpsWindow(
  sinceRaw: string | null,
  untilRaw: string | null,
  defaultHours: number,
  now: Date
): { ok: true; window: OpsWindow } | { ok: false; error: string } {
  const since = parseIsoParam(sinceRaw, "since");
  if (!since.ok) return since;
  const until = parseIsoParam(untilRaw, "until");
  if (!until.ok) return until;
  const untilMs = until.ms ?? now.getTime();
  let sinceMs = since.ms ?? untilMs - defaultHours * 3_600_000;
  if (sinceMs > untilMs) return { ok: false, error: "since must be before until." };
  const maxSpan = OPS_WINDOW_MAX_DAYS * 86_400_000;
  let clamped = false;
  if (untilMs - sinceMs > maxSpan) {
    sinceMs = untilMs - maxSpan;
    clamped = true;
  }
  return { ok: true, window: { since: new Date(sinceMs).toISOString(), until: new Date(untilMs).toISOString(), clamped } };
}

function cleanIdParam(value: string | null, max = 200): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

export interface OpsRunsListQuery {
  mode: "list";
  userId?: string;
  account?: string;
  statuses?: string[];
  origin?: string;
  sinceRaw: string | null;
  untilRaw: string | null;
  limit: number;
}

export interface OpsRunsDetailQuery {
  mode: "detail";
  runId: string;
}

/** Parse GET /api/ops/runs query parameters.  PURE. */
export function parseOpsRunsQuery(params: URLSearchParams): { ok: true; value: OpsRunsListQuery | OpsRunsDetailQuery } | { ok: false; error: string } {
  const runId = cleanIdParam(params.get("runId"));
  if (runId) return { ok: true, value: { mode: "detail", runId } };

  const statusRaw = params.get("status");
  let statuses: string[] | undefined;
  if (statusRaw && statusRaw.trim()) {
    statuses = [...new Set(statusRaw.split(",").map((s) => s.trim()).filter(Boolean))];
    const unknown = statuses.filter((s) => !OPS_RUN_STATUSES.includes(s));
    if (unknown.length > 0) return { ok: false, error: `status must be a comma list of ${OPS_RUN_STATUSES.join(", ")}.` };
  }
  const origin = cleanIdParam(params.get("origin"), 40);
  if (origin && !/^[a-z_]{1,40}$/.test(origin)) return { ok: false, error: "origin must be a word such as autonomous, manual, request or run_state_override." };
  const limitRaw = params.get("limit");
  let limit = OPS_RUNS_DEFAULT_LIMIT;
  if (limitRaw !== null && limitRaw.trim() !== "") {
    const parsed = Number(limitRaw);
    if (!Number.isFinite(parsed)) return { ok: false, error: `limit must be a number from 1 to ${OPS_RUNS_MAX_LIMIT}.` };
    limit = Math.min(OPS_RUNS_MAX_LIMIT, Math.max(1, Math.floor(parsed)));
  }
  const sinceRaw = params.get("since");
  const untilRaw = params.get("until");
  // Validate the window now so a bad value is a 400, not a cached failure.
  const window = resolveOpsWindow(sinceRaw, untilRaw, OPS_RUNS_DEFAULT_WINDOW_HOURS, new Date());
  if (!window.ok) return window;
  return {
    ok: true,
    value: {
      mode: "list",
      userId: cleanIdParam(params.get("userId")),
      account: cleanIdParam(params.get("account")),
      statuses,
      origin,
      sinceRaw: sinceRaw?.trim() || null,
      untilRaw: untilRaw?.trim() || null,
      limit
    }
  };
}

export interface OpsLlmErrorsQuery {
  userId?: string;
  context?: string;
  model?: string;
  kind?: string;
  sinceRaw: string | null;
  untilRaw: string | null;
}

/** Parse GET /api/ops/llm-errors query parameters.  PURE. */
export function parseOpsLlmErrorsQuery(params: URLSearchParams): { ok: true; value: OpsLlmErrorsQuery } | { ok: false; error: string } {
  const sinceRaw = params.get("since");
  const untilRaw = params.get("until");
  const window = resolveOpsWindow(sinceRaw, untilRaw, OPS_LLM_ERRORS_DEFAULT_WINDOW_HOURS, new Date());
  if (!window.ok) return window;
  return {
    ok: true,
    value: {
      userId: cleanIdParam(params.get("userId")),
      context: cleanIdParam(params.get("context"), 80),
      model: cleanIdParam(params.get("model"), 200),
      kind: cleanIdParam(params.get("kind"), 80),
      sinceRaw: sinceRaw?.trim() || null,
      untilRaw: untilRaw?.trim() || null
    }
  };
}

// ── SQL readers (exported so tests can EXPLAIN QUERY PLAN each statement) ────────────────────

export const OPS_SQL = {
  runsForUser: (opts: { accounts: number; statuses: number; origin: boolean }) =>
    `SELECT id, user_id, connected_account_id, started_at, finished_at, status, substr(summary, 1, 20000) AS summary, origin, owner_instance
     FROM strategy_runs
     WHERE user_id = ? AND started_at >= ? AND started_at <= ?` +
    (opts.accounts > 0 ? ` AND connected_account_id IN (${placeholders(opts.accounts)})` : "") +
    (opts.statuses > 0 ? ` AND status IN (${placeholders(opts.statuses)})` : "") +
    (opts.origin ? " AND origin = ?" : "") +
    " ORDER BY started_at DESC LIMIT ?",
  runById: `SELECT id, user_id, connected_account_id, started_at, finished_at, status, substr(summary, 1, 20000) AS summary, origin, owner_instance
     FROM strategy_runs WHERE id = ?`,
  accountLabels: (n: number) => `SELECT id, label FROM connected_accounts WHERE id IN (${placeholders(n)})`,
  /** connected_accounts is a handful of rows per user; a label match scans it (by design). */
  accountByIdOrLabel: `SELECT id, user_id, label FROM connected_accounts WHERE id = ? OR lower(label) = lower(?)`,
  proposalFacts: (n: number) =>
    `SELECT run_id, status,
       CASE WHEN json_extract(proposal, '$.holdReason') IS NOT NULL
              OR COALESCE(json_array_length(proposal, '$.humanReviewReasons'), 0) > 0 THEN 1 ELSE 0 END AS held,
       json_extract(proposal, '$.redTeamVerdict') AS red_verdict,
       json_extract(proposal, '$.reviewedByModel') AS reviewed_by,
       json_extract(proposal, '$.modelSelection.green.servedFrom') AS green_served_from,
       json_extract(proposal, '$.modelSelection.red.servedFrom') AS red_served_from,
       COALESCE(symbol, json_extract(proposal, '$.symbol')) AS symbol,
       json_extract(proposal, '$.side') AS side
     FROM trade_proposals WHERE run_id IN (${placeholders(n)}) LIMIT ?`,
  /** `pair_symbol` and `pair_side` come from the whole row, not the capped `proposal` text, so a
   *  stored Red rejection still pairs with its audit when its JSON is too long to parse here. */
  proposalsOfRun: `SELECT id, created_at, status, trade_thesis_tag, error_message, substr(proposal, 1, 400000) AS proposal,
       COALESCE(symbol, CASE WHEN json_valid(proposal) THEN json_extract(proposal, '$.symbol') END) AS pair_symbol,
       CASE WHEN json_valid(proposal) THEN json_extract(proposal, '$.side') END AS pair_side
     FROM trade_proposals WHERE run_id = ? ORDER BY created_at ASC, id ASC LIMIT ?`,
  ledgerByIds: (n: number) =>
    `SELECT id, red_verdict, executed, outcome_basis, outcome_status, return_pct, alpha_pct, pnl_usd, ret_15m, ret_1h, ret_1d, ret_1w,
       excess_1d, excess_1w, cf_return_5d, cf_status, outcome_measured_at, attribution, green_class, red_class
     FROM model_decision_ledger WHERE id IN (${placeholders(n)})`,
  /** One kind per statement: served by idx_audit_events_kind_user_created. */
  runAuditsOfKind: (runIds: number) =>
    `SELECT rowid AS rowid, created_at, kind, json_extract(payload, '$.runId') AS run_id,
       CASE WHEN length(payload) > ${OPS_AUDIT_PAYLOAD_MAX_CHARS} THEN NULL ELSE payload END AS payload,
       length(payload) AS payload_chars
     FROM audit_events
     WHERE kind = ? AND user_id = ? AND created_at >= ? AND created_at <= ?
       AND json_extract(payload, '$.runId') IN (${placeholders(runIds)})
     ORDER BY created_at ASC
     LIMIT ?`,
  /** Served by idx_llm_usage_run when present, else by idx_llm_usage_user (user + time range). */
  usageOfRuns: (columns: string, runIds: number) =>
    `SELECT ${columns} FROM llm_usage
     WHERE user_id = ? AND created_at >= ? AND created_at <= ? AND run_id IN (${placeholders(runIds)})
     ORDER BY created_at ASC
     LIMIT ?`,
  /**
   * One kind per statement: idx_audit_events_kind_created, or kind_user_created with a user.  The
   * WHERE clause is only the index range, so LIMIT bounds the rows EXAMINED; a source's `where`
   * becomes the `matched` flag, and the payload comes back only for a matched row (NULL with
   * matched = 1 means the payload was too large to read).
   */
  errorAuditsOfKind: (opts: { user: boolean; where?: string }) => {
    const matched = opts.where ? `(CASE WHEN (${opts.where}) THEN 1 ELSE 0 END)` : "1";
    return `SELECT rowid AS rowid, created_at, kind, user_id, ${matched} AS matched,
       CASE WHEN ${matched} = 0 THEN NULL WHEN length(payload) > ${OPS_AUDIT_PAYLOAD_MAX_CHARS} THEN NULL ELSE payload END AS payload,
       length(payload) AS payload_chars
     FROM audit_events
     WHERE kind = ?${opts.user ? " AND user_id = ?" : ""} AND created_at >= ? AND created_at <= ?
     ORDER BY created_at DESC
     LIMIT ?`;
  },
  /** Distinct llm_usage providers by a loose index scan (one seek each on idx_llm_usage_provider_status). */
  usageProviderFirst: "SELECT MIN(provider) AS provider FROM llm_usage",
  usageProviderNext: "SELECT MIN(provider) AS provider FROM llm_usage WHERE provider > ?",
  /**
   * Failed llm_usage rows of one provider and status: idx_llm_usage_provider_status (provider,
   * status, created_at), newest first.  Only failed rows are examined; a userId is matched in code
   * so LIMIT still bounds the rows examined.
   */
  usageErrorsOfProvider: (columns: string) =>
    `SELECT ${columns}, user_id FROM llm_usage
     WHERE provider = ? AND status = ? AND created_at >= ? AND created_at <= ?
     ORDER BY created_at DESC
     LIMIT ?`
} as const;

function placeholders(n: number): string {
  return Array.from({ length: Math.max(1, n) }, () => "?").join(", ");
}

const USAGE_WANTED_COLUMNS = [
  "created_at",
  "run_id",
  "context",
  "seat",
  "model",
  "served_model",
  "status",
  "latency_ms",
  "cost_usd",
  "cost_source",
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "attempt_index",
  "selection_mode",
  "reasoning_effort",
  "provider_request_id"
] as const;

/**
 * The llm_usage select list for this database: a column added by a migration this database has
 * not run (the lane's v108 vs main's v108) reads as NULL instead of failing the statement.
 * Null when there is no run_id column at all (no run can be joined).
 */
export function llmUsageSelectList(): { columns: string; hasRunId: boolean; hasStatus: boolean } | null {
  const present = new Set(
    (getDb().prepare("PRAGMA table_info(llm_usage)").all() as Array<{ name: string }>).map((column) => column.name)
  );
  if (present.size === 0) return null;
  const columns = USAGE_WANTED_COLUMNS.map((name) => (present.has(name) ? name : `NULL AS ${name}`)).join(", ");
  return { columns, hasRunId: present.has("run_id"), hasStatus: present.has("status") };
}

function tableExists(name: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function parsePayload(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function runWindow(run: Pick<StrategyRunRow, "started_at" | "finished_at">, nowMs: number): { from: string; to: string } {
  const startMs = Date.parse(run.started_at);
  const endMs = run.finished_at ? Date.parse(run.finished_at) : nowMs;
  const safeStart = Number.isFinite(startMs) ? startMs : nowMs;
  const safeEnd = Number.isFinite(endMs) ? Math.max(endMs, safeStart) : nowMs;
  return {
    from: new Date(safeStart - OPS_RUN_AUDIT_BEFORE_MS).toISOString(),
    to: new Date(safeEnd + OPS_RUN_AUDIT_AFTER_MS).toISOString()
  };
}

interface RunInterval {
  userId: string;
  from: string;
  to: string;
  runIds: string[];
}

/** Merge per-run windows into per-user intervals, so overlapping runs share one read. */
function mergeRunWindows(runs: readonly StrategyRunRow[], nowMs: number): RunInterval[] {
  const byUser = new Map<string, Array<{ id: string; from: string; to: string }>>();
  for (const run of runs) {
    const window = runWindow(run, nowMs);
    const list = byUser.get(run.user_id) ?? [];
    list.push({ id: run.id, ...window });
    byUser.set(run.user_id, list);
  }
  const intervals: RunInterval[] = [];
  for (const [userId, list] of byUser) {
    list.sort((a, b) => a.from.localeCompare(b.from));
    let current: RunInterval | null = null;
    for (const item of list) {
      if (current && item.from <= current.to) {
        if (item.to > current.to) current.to = item.to;
        current.runIds.push(item.id);
      } else {
        current = { userId, from: item.from, to: item.to, runIds: [item.id] };
        intervals.push(current);
      }
    }
  }
  return intervals;
}

/**
 * Audit rows of the given runs, one kind per statement, each row kept only inside ITS run's own
 * window.  `rowCap` bounds the rows read across every statement; `truncated` says it was hit.
 * The runId match stays in SQL (spec R3: kind + created_at window, then the runId match), so the
 * rows examined are bounded by the runs' own windows rather than by `rowCap`.  Yields the event
 * loop after every statement that returned rows.
 */
async function readRunAudits(
  runs: readonly StrategyRunRow[],
  kinds: readonly string[],
  rowCap: number,
  nowMs: number
): Promise<{ byRun: Map<string, RunAuditRow[]>; truncated: boolean }> {
  const byRun = new Map<string, RunAuditRow[]>();
  const windows = new Map(runs.map((run) => [run.id, runWindow(run, nowMs)]));
  let truncated = false;
  let read = 0;
  const db = getDb();
  for (const interval of mergeRunWindows(runs, nowMs)) {
    const statement = db.prepare(OPS_SQL.runAuditsOfKind(interval.runIds.length));
    for (const kind of kinds) {
      const remaining = rowCap - read;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const rows = statement.all(kind, interval.userId, interval.from, interval.to, ...interval.runIds, remaining + 1) as Array<{
        rowid: number;
        created_at: string;
        kind: string;
        run_id: unknown;
        payload: string | null;
        payload_chars: number;
      }>;
      if (rows.length > remaining) {
        truncated = true;
        rows.length = remaining;
      }
      read += rows.length;
      for (const row of rows) {
        const runId = typeof row.run_id === "string" ? row.run_id : null;
        if (!runId) continue;
        const window = windows.get(runId);
        if (!window || row.created_at < window.from || row.created_at > window.to) continue;
        const list = byRun.get(runId) ?? [];
        list.push({ rowid: row.rowid, at: row.created_at, kind: row.kind, runId, payload: parsePayload(row.payload), payloadChars: row.payload_chars });
        byRun.set(runId, list);
      }
      if (rows.length > 0) await yieldEventLoop();
    }
  }
  for (const list of byRun.values()) list.sort((a, b) => a.at.localeCompare(b.at) || a.rowid - b.rowid);
  return { byRun, truncated };
}

/** llm_usage rows of the given runs (null = this database cannot join usage to runs). */
async function readRunUsage(
  runs: readonly StrategyRunRow[],
  rowCap: number,
  nowMs: number
): Promise<{ byRun: Map<string, RunUsageRow[]> | null; truncated: boolean }> {
  const select = llmUsageSelectList();
  if (!select || !select.hasRunId) return { byRun: null, truncated: false };
  const byRun = new Map<string, RunUsageRow[]>(runs.map((run) => [run.id, []]));
  const windows = new Map(runs.map((run) => [run.id, runWindow(run, nowMs)]));
  let truncated = false;
  let read = 0;
  const db = getDb();
  for (const interval of mergeRunWindows(runs, nowMs)) {
    const remaining = rowCap - read;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const rows = db
      .prepare(OPS_SQL.usageOfRuns(select.columns, interval.runIds.length))
      .all(interval.userId, interval.from, interval.to, ...interval.runIds, remaining + 1) as RunUsageRow[];
    if (rows.length > remaining) {
      truncated = true;
      rows.length = remaining;
    }
    read += rows.length;
    for (const row of rows) {
      if (!row.run_id) continue;
      const window = windows.get(row.run_id);
      if (!window || row.created_at < window.from || row.created_at > window.to) continue;
      byRun.get(row.run_id)?.push(row);
    }
    if (rows.length > 0) await yieldEventLoop();
  }
  return { byRun, truncated };
}

function readProposalFacts(runIds: readonly string[], rowCap: number): { byRun: Map<string, ProposalRedFacts[]>; truncated: boolean } {
  const byRun = new Map<string, ProposalRedFacts[]>(runIds.map((id) => [id, []]));
  if (runIds.length === 0) return { byRun, truncated: false };
  const rows = getDb()
    .prepare(OPS_SQL.proposalFacts(runIds.length))
    .all(...runIds, rowCap + 1) as Array<{
      run_id: string;
      status: string;
      held: number;
      red_verdict: string | null;
      reviewed_by: unknown;
      green_served_from?: unknown;
      red_served_from?: unknown;
      symbol?: unknown;
      side?: unknown;
    }>;
  const truncated = rows.length > rowCap;
  for (const row of rows.slice(0, rowCap)) {
    byRun.get(row.run_id)?.push({
      runId: row.run_id,
      status: row.status,
      held: row.held === 1,
      redVerdict: redVerdictWord(parsePayload(row.red_verdict)),
      reviewedByModel: typeof row.reviewed_by === "string" && row.reviewed_by.trim() ? cleanOpsText(row.reviewed_by, 160) : null,
      greenServedFrom: servedFromWord(row.green_served_from),
      redServedFrom: servedFromWord(row.red_served_from),
      symbol: pairingText(row.symbol),
      side: pairingText(row.side)
    });
  }
  return { byRun, truncated };
}

function readAccountLabels(ids: readonly string[]): Map<string, string> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = getDb().prepare(OPS_SQL.accountLabels(unique.length)).all(...unique) as Array<{ id: string; label: string | null }>;
  return new Map(rows.map((row) => [row.id, cleanOpsText(row.label ?? "", 120)]));
}

function summarizeRunRow(
  run: StrategyRunRow,
  labels: Map<string, string>,
  audits: readonly RunAuditRow[],
  proposals: readonly ProposalRedFacts[],
  usage: readonly RunUsageRow[] | null
): OpsRunSummary {
  const startMs = Date.parse(run.started_at);
  const finishMs = run.finished_at ? Date.parse(run.finished_at) : Number.NaN;
  // ST-4715: a post-run approval-time Red re-review failure is a later, separate failure,
  // so it is kept out of firstError; it still appears in the run detail's full error list.
  const finishedAt = run.finished_at;
  const firstErrorAudits = finishedAt ? audits.filter((row) => !(row.kind === REREVIEW_KIND && row.at > finishedAt)) : audits;
  const errors = collectRunErrors(run, firstErrorAudits, usage);
  const first = errors[0];
  return {
    id: run.id,
    userId: run.user_id,
    connectedAccountId: run.connected_account_id,
    accountLabel: run.connected_account_id ? labels.get(run.connected_account_id) ?? null : null,
    origin: run.origin,
    ownerInstance: run.owner_instance ? cleanOpsText(run.owner_instance, 120) : null,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    durationMs: Number.isFinite(startMs) && Number.isFinite(finishMs) ? Math.max(0, finishMs - startMs) : null,
    status: run.status,
    summary: cleanOpsText(run.summary ?? "", OPS_TEXT_SUMMARY_MAX),
    proposals: countRunProposals(proposals, auditOnlyRedRejections(audits, proposals).length),
    llm: summarizeRunLlm(audits, proposals, usage, run.finished_at),
    firstError: first ? { at: first.at, source: first.source, kind: first.kind, model: first.model, httpStatus: first.httpStatus, message: first.message } : null
  };
}

// ── Run list ─────────────────────────────────────────────────────────────────────────────────

export interface OpsRunsListPayload {
  mode: "list";
  generatedAt: string;
  window: OpsWindow;
  filters: { userId: string | null; account: string | null; accountIds: string[]; statuses: string[]; origin: string | null; limit: number };
  runs: OpsRunSummary[];
  truncated: { runs: boolean; audits: boolean; usage: boolean; proposals: boolean };
  warnings: string[];
}

export type OpsRunsListResult = { ok: true; payload: OpsRunsListPayload } | { ok: false; status: number; error: string };

function resolveAccountFilter(account: string, userId: string | undefined): string[] {
  const rows = getDb().prepare(OPS_SQL.accountByIdOrLabel).all(account, account) as Array<{ id: string; user_id: string }>;
  return rows.filter((row) => !userId || row.user_id === userId).map((row) => row.id);
}

export async function buildOpsRunsList(query: OpsRunsListQuery, now: Date = new Date()): Promise<OpsRunsListResult> {
  const resolved = resolveOpsWindow(query.sinceRaw, query.untilRaw, OPS_RUNS_DEFAULT_WINDOW_HOURS, now);
  if (!resolved.ok) return { ok: false, status: 400, error: resolved.error };
  const window = resolved.window;
  const warnings: string[] = [];

  let accountIds: string[] = [];
  if (query.account) {
    accountIds = resolveAccountFilter(query.account, query.userId);
    if (accountIds.length === 0) return { ok: false, status: 404, error: "No connected account matches account= (pass a connected account id or its label)." };
  }

  const users = query.userId ? [query.userId] : listUsers();
  const statuses = query.statuses ?? [];
  const sql = OPS_SQL.runsForUser({ accounts: accountIds.length, statuses: statuses.length, origin: Boolean(query.origin) });
  const statement = getDb().prepare(sql);
  let runs: StrategyRunRow[] = [];
  for (const userId of users) {
    const params: unknown[] = [userId, window.since, window.until, ...accountIds, ...statuses];
    if (query.origin) params.push(query.origin);
    params.push(query.limit + 1);
    runs.push(...(statement.all(...params) as StrategyRunRow[]));
  }
  runs.sort((a, b) => b.started_at.localeCompare(a.started_at) || a.id.localeCompare(b.id));
  const moreRuns = runs.length > query.limit;
  runs = runs.slice(0, query.limit);
  await yieldEventLoop();

  const nowMs = now.getTime();
  const labels = readAccountLabels(runs.map((run) => run.connected_account_id ?? ""));

  let proposals: { byRun: Map<string, ProposalRedFacts[]>; truncated: boolean } = { byRun: new Map(), truncated: false };
  try {
    proposals = readProposalFacts(runs.map((run) => run.id), 5_000);
  } catch (error) {
    warnings.push(`proposal read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
  }
  await yieldEventLoop();

  let audits: { byRun: Map<string, RunAuditRow[]>; truncated: boolean } = { byRun: new Map(), truncated: false };
  try {
    audits = await readRunAudits(runs, OPS_RUN_SUMMARY_KINDS, OPS_RUN_LIST_AUDIT_ROW_CAP, nowMs);
  } catch (error) {
    warnings.push(`audit read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
    audits.truncated = true;
  }
  await yieldEventLoop();

  let usage: { byRun: Map<string, RunUsageRow[]> | null; truncated: boolean } = { byRun: null, truncated: false };
  try {
    usage = await readRunUsage(runs, OPS_RUN_USAGE_ROW_CAP, nowMs);
    if (!usage.byRun) warnings.push("llm_usage has no run_id column on this database; calls and cost are null.");
  } catch (error) {
    warnings.push(`llm_usage read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
  }

  return {
    ok: true,
    payload: {
      mode: "list",
      generatedAt: now.toISOString(),
      window,
      filters: {
        userId: query.userId ?? null,
        account: query.account ?? null,
        accountIds,
        statuses,
        origin: query.origin ?? null,
        limit: query.limit
      },
      runs: runs.map((run) =>
        summarizeRunRow(
          run,
          labels,
          audits.byRun.get(run.id) ?? [],
          proposals.byRun.get(run.id) ?? [],
          usage.byRun ? usage.byRun.get(run.id) ?? [] : null
        )
      ),
      truncated: { runs: moreRuns, audits: audits.truncated, usage: usage.truncated, proposals: proposals.truncated },
      warnings
    }
  };
}

// ── Run detail ───────────────────────────────────────────────────────────────────────────────

export interface OpsRunTimelineEvent {
  at: string;
  kind: string;
  fields: Record<string, unknown>;
  fieldsTruncated?: true;
}

export interface OpsRunLlmCall {
  createdAt: string;
  context: string | null;
  seat: string | null;
  model: string | null;
  servedModel: string | null;
  status: string | null;
  latencyMs: number | null;
  costUsd: number | null;
  costSource: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  attemptIndex: number | null;
  selectionMode: string | null;
  reasoningEffort: string | null;
  providerRequestId: string | null;
}

export interface OpsRunSeatSelection {
  mode: string | null;
  set: string[];
  effort: string | null;
  failoverFrom: string | null;
  attempt: number | null;
  ownerSet: boolean | null;
  ownerExplicitSameModel: boolean;
  sameModelFallback: boolean;
  demotedForFailures: string[];
  unavailable: { reason: string | null; message: string } | null;
  /** Owner ruling 7: "chosen" or "named-fallback" (which kind of model served); null when the
   *  stamp has none (a single-model seat, a held review, or an older proposal). */
  servedFrom: "chosen" | "named-fallback" | null;
  /** Owner, Dec 2, 2026 ("never silently ignore anything"): the receipt's run-time notes. */
  unservableMembers: Array<{ model: string; reason: string }>;
  coolingMembers: string[];
  coolingFailOpen: boolean;
  historyUnavailable: boolean;
  skippedFallbacks: Array<{ model: string; reason: string }>;
  setTruncated: boolean;
}

export interface OpsRunProposalDetail {
  id: string | null;
  source: "trade_proposals" | "audit";
  createdAt: string | null;
  symbol: string | null;
  side: string | null;
  status: string;
  thesisTag: string | null;
  proposedByModel: string | null;
  reviewedByModel: string | null;
  redVerdict: { verdict: string; reason: string | null; model: string | null; failureKind: string | null; trigger: string | null; overridden: boolean; humanOverrideApplied: boolean };
  greenServedByFallback: Record<string, unknown> | null;
  holdReason: string | null;
  humanReviewReasons: Array<{ code: string | null; title: string; summary: string }>;
  modelSelection: { green: OpsRunSeatSelection | null; red: OpsRunSeatSelection | null };
  errorMessage: string | null;
  ledger: Record<string, unknown> | null;
}

export interface OpsRunDetailPayload {
  mode: "detail";
  generatedAt: string;
  run: OpsRunSummary;
  timeline: OpsRunTimelineEvent[];
  llmCalls: OpsRunLlmCall[];
  proposals: OpsRunProposalDetail[];
  errors: OpsRunError[];
  truncated: { timeline: boolean; llmCalls: boolean; proposals: boolean; errors: boolean };
  warnings: string[];
}

function projectSeatSelection(value: unknown): OpsRunSeatSelection | null {
  if (!isPlainObject(value)) return null;
  const strings = (items: unknown): string[] =>
    Array.isArray(items) ? items.slice(0, OPS_ARRAY_CAP).filter((item): item is string => typeof item === "string").map((item) => cleanOpsText(item, 160)) : [];
  const unavailable = isPlainObject(value.unavailable)
    ? { reason: str(value.unavailable.reason) ? cleanOpsText(value.unavailable.reason, 60) : null, message: cleanOpsText(value.unavailable.message ?? "") }
    : null;
  const notes = (items: unknown): Array<{ model: string; reason: string }> =>
    Array.isArray(items)
      ? items
          .slice(0, OPS_ARRAY_CAP)
          .filter(isPlainObject)
          .filter((item) => str(item.model) && str(item.reason))
          .map((item) => ({ model: cleanOpsText(item.model, 160), reason: cleanOpsText(item.reason, 120) }))
      : [];
  return {
    mode: str(value.mode) ? cleanOpsText(value.mode, 40) : null,
    set: strings(value.set),
    effort: str(value.effort) ? cleanOpsText(value.effort, 40) : null,
    failoverFrom: str(value.failoverFrom) ? cleanOpsText(value.failoverFrom, 160) : null,
    attempt: num(value.attempt),
    ownerSet: typeof value.ownerSet === "boolean" ? value.ownerSet : null,
    ownerExplicitSameModel: value.ownerExplicitSameModel === true,
    sameModelFallback: value.sameModelFallback === true,
    demotedForFailures: strings(value.demotedForFailures),
    unavailable,
    servedFrom: servedFromWord(value.servedFrom),
    unservableMembers: notes(value.unservableMembers),
    coolingMembers: strings(value.coolingMembers),
    coolingFailOpen: value.coolingFailOpen === true,
    historyUnavailable: value.historyUnavailable === true,
    skippedFallbacks: notes(value.skippedFallbacks),
    setTruncated: value.setTruncated === true
  };
}

/** "chosen" | "named-fallback" from a stored receipt value, else null.  PURE. */
export function servedFromWord(value: unknown): "chosen" | "named-fallback" | null {
  return value === "chosen" || value === "named-fallback" ? value : null;
}

function cleanOrNull(value: unknown, max = OPS_TEXT_DETAIL_MAX): string | null {
  const text = str(value);
  return text ? cleanOpsText(text, max) : null;
}

function projectProposalRow(row: { id: string; created_at: string; status: string; trade_thesis_tag: string | null; error_message: string | null; proposal: string | null }): OpsRunProposalDetail {
  const proposal = parsePayload(row.proposal) ?? {};
  const verdict = isPlainObject(proposal.redTeamVerdict) ? proposal.redTeamVerdict : null;
  const selection = isPlainObject(proposal.modelSelection) ? proposal.modelSelection : {};
  const reasons = Array.isArray(proposal.humanReviewReasons) ? proposal.humanReviewReasons : [];
  return {
    id: row.id,
    source: "trade_proposals",
    createdAt: row.created_at,
    symbol: cleanOrNull(proposal.symbol, 20),
    side: cleanOrNull(proposal.side, 20),
    status: row.status,
    thesisTag: cleanOrNull(row.trade_thesis_tag ?? proposal.tradeThesisTag, 80),
    proposedByModel: cleanOrNull(proposal.proposedByModel, 160),
    reviewedByModel: cleanOrNull(proposal.reviewedByModel, 160),
    redVerdict: {
      verdict: redVerdictWord(verdict),
      reason: verdict ? cleanOrNull(verdict.reason) : null,
      model: verdict ? cleanOrNull(verdict.model, 160) : null,
      failureKind: verdict ? cleanOrNull(verdict.failureKind, 60) : null,
      trigger: verdict ? cleanOrNull(verdict.trigger, 60) : null,
      overridden: verdict?.overridden === true,
      humanOverrideApplied: verdict?.humanOverrideApplied === true
    },
    greenServedByFallback: isPlainObject(proposal.greenServedByFallback) ? projectAuditPayload(proposal.greenServedByFallback).fields : null,
    holdReason: cleanOrNull(proposal.holdReason, 60),
    humanReviewReasons: reasons
      .slice(0, OPS_ARRAY_CAP)
      .filter(isPlainObject)
      .map((reason) => ({ code: cleanOrNull(reason.code, 60), title: cleanOpsText(reason.title ?? "", 200), summary: cleanOpsText(reason.summary ?? "") })),
    modelSelection: { green: projectSeatSelection(selection.green), red: projectSeatSelection(selection.red) },
    errorMessage: cleanOrNull(row.error_message),
    ledger: null
  };
}

function readLedgerOutcomes(ids: readonly string[]): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (ids.length === 0 || !tableExists("model_decision_ledger")) return out;
  const rows = getDb().prepare(OPS_SQL.ledgerByIds(ids.length)).all(...ids) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const { id, ...rest } = row;
    const projected: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      const camel = key.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
      projected[camel] = typeof value === "string" ? cleanOpsText(value, 160) : typeof value === "number" && !Number.isFinite(value) ? null : value;
    }
    if (typeof projected.executed === "number") projected.executed = projected.executed === 1;
    out.set(String(id), projected);
  }
  return out;
}

function projectUsageCall(row: RunUsageRow): OpsRunLlmCall {
  const requestId = typeof row.provider_request_id === "string" && /^[A-Za-z0-9._:-]{1,160}$/.test(row.provider_request_id) ? row.provider_request_id : null;
  return {
    createdAt: row.created_at,
    context: cleanOrNull(row.context, 60),
    seat: cleanOrNull(row.seat, 10),
    model: cleanOrNull(row.model, 160),
    servedModel: cleanOrNull(row.served_model, 160),
    status: cleanOrNull(row.status, 20),
    latencyMs: num(row.latency_ms),
    costUsd: num(row.cost_usd),
    costSource: cleanOrNull(row.cost_source, 20),
    tokensIn: num(row.prompt_tokens),
    tokensOut: num(row.completion_tokens),
    attemptIndex: num(row.attempt_index),
    selectionMode: cleanOrNull(row.selection_mode, 40),
    reasoningEffort: cleanOrNull(row.reasoning_effort, 40),
    providerRequestId: requestId
  };
}

export type OpsRunDetailResult = { ok: true; payload: OpsRunDetailPayload; finished: boolean } | { ok: false; status: number; error: string };

export async function buildOpsRunDetail(runId: string, now: Date = new Date()): Promise<OpsRunDetailResult> {
  const run = getDb().prepare(OPS_SQL.runById).get(runId) as StrategyRunRow | undefined;
  if (!run) return { ok: false, status: 404, error: "No strategy run has that runId." };
  const warnings: string[] = [];
  const nowMs = now.getTime();
  const labels = readAccountLabels([run.connected_account_id ?? ""]);

  let audits: RunAuditRow[] = [];
  let timelineTruncated = false;
  try {
    // The timeline cap is 2,000 events; reading stops once twice that many rows have come back, and
    // then the oldest 2,000 of what was read are returned with truncated.timeline = true.
    const read = await readRunAudits([run], OPS_RUN_TIMELINE_KINDS, OPS_RUN_TIMELINE_CAP * 2, nowMs);
    audits = read.byRun.get(run.id) ?? [];
    timelineTruncated = read.truncated || audits.length > OPS_RUN_TIMELINE_CAP;
  } catch (error) {
    warnings.push(`audit read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
    timelineTruncated = true;
  }
  await yieldEventLoop();

  let usageRows: RunUsageRow[] | null = null;
  let usageTruncated = false;
  try {
    const usage = await readRunUsage([run], OPS_RUN_LLM_CALLS_CAP, nowMs);
    usageRows = usage.byRun ? usage.byRun.get(run.id) ?? [] : null;
    usageTruncated = usage.truncated;
    if (!usage.byRun) warnings.push("llm_usage has no run_id column on this database; llmCalls is empty.");
  } catch (error) {
    warnings.push(`llm_usage read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
  }

  let proposalRows: Array<{ id: string; created_at: string; status: string; trade_thesis_tag: string | null; error_message: string | null; proposal: string | null; pair_symbol?: unknown; pair_side?: unknown }> = [];
  let proposalsTruncated = false;
  try {
    proposalRows = getDb().prepare(OPS_SQL.proposalsOfRun).all(run.id, OPS_RUN_PROPOSALS_CAP + 1) as typeof proposalRows;
    proposalsTruncated = proposalRows.length > OPS_RUN_PROPOSALS_CAP;
    proposalRows = proposalRows.slice(0, OPS_RUN_PROPOSALS_CAP);
  } catch (error) {
    warnings.push(`proposal read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
  }
  await yieldEventLoop();

  const proposals = proposalRows.map(projectProposalRow);
  try {
    const ledger = readLedgerOutcomes(proposalRows.map((row) => row.id));
    for (const proposal of proposals) proposal.ledger = proposal.id ? ledger.get(proposal.id) ?? null : null;
  } catch (error) {
    warnings.push(`decision ledger read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
  }
  const proposalFacts: ProposalRedFacts[] = proposalRows.map((row) => {
    const parsed = parsePayload(row.proposal) ?? {};
    const held = Boolean(str(parsed.holdReason)) || (Array.isArray(parsed.humanReviewReasons) && parsed.humanReviewReasons.length > 0);
    const selection = isPlainObject(parsed.modelSelection) ? parsed.modelSelection : {};
    return {
      runId: run.id,
      status: row.status,
      held,
      redVerdict: redVerdictWord(parsed.redTeamVerdict),
      reviewedByModel: cleanOrNull(parsed.reviewedByModel, 160),
      greenServedFrom: isPlainObject(selection.green) ? servedFromWord(selection.green.servedFrom) : null,
      redServedFrom: isPlainObject(selection.red) ? servedFromWord(selection.red.servedFrom) : null,
      symbol: pairingText(row.pair_symbol),
      side: pairingText(row.pair_side)
    };
  });

  // A Red rejection is stored as a rejected_by_red_team row and also audited; list from its audit
  // only a rejection whose row was never written.  The combined list keeps the 200 cap: stored
  // proposals first, then audit-only rejections while room is left.
  for (const row of auditOnlyRedRejections(audits, proposalFacts)) {
    if (!row.payload) continue;
    if (proposals.length >= OPS_RUN_PROPOSALS_CAP) {
      proposalsTruncated = true;
      break;
    }
    const p = row.payload;
    proposals.push({
      id: null,
      source: "audit",
      createdAt: row.at,
      symbol: cleanOrNull(p.symbol, 20),
      side: cleanOrNull(p.side, 20),
      status: "rejected_by_red_team",
      thesisTag: cleanOrNull(p.thesisTag, 80),
      proposedByModel: null,
      reviewedByModel: cleanOrNull(p.model, 160),
      redVerdict: { verdict: "reject", reason: cleanOrNull(p.reason), model: cleanOrNull(p.model, 160), failureKind: null, trigger: null, overridden: false, humanOverrideApplied: false },
      greenServedByFallback: null,
      holdReason: null,
      humanReviewReasons: [],
      modelSelection: { green: null, red: null },
      errorMessage: null,
      ledger: null
    });
  }

  const timelineRows = audits.slice(0, OPS_RUN_TIMELINE_CAP);
  const timeline: OpsRunTimelineEvent[] = timelineRows.map((row) => {
    if (!row.payload) {
      return { at: row.at, kind: row.kind, fields: { payloadOmitted: true, payloadChars: row.payloadChars } };
    }
    const projected = projectAuditPayload(row.payload);
    return projected.truncated ? { at: row.at, kind: row.kind, fields: projected.fields, fieldsTruncated: true } : { at: row.at, kind: row.kind, fields: projected.fields };
  });

  const allErrors = collectRunErrors(
    run,
    audits,
    usageRows,
    proposalRows.filter((row) => str(row.error_message)).map((row) => ({ at: row.created_at, message: row.error_message ?? "" }))
  );
  const errors = allErrors.slice(0, OPS_RUN_ERRORS_CAP);

  const summary = summarizeRunRow(run, labels, audits, proposalFacts, usageRows);
  return {
    ok: true,
    finished: run.status !== "running" && Boolean(run.finished_at),
    payload: {
      mode: "detail",
      generatedAt: now.toISOString(),
      run: summary,
      timeline,
      llmCalls: (usageRows ?? []).slice(0, OPS_RUN_LLM_CALLS_CAP).map(projectUsageCall),
      proposals,
      errors,
      truncated: {
        timeline: timelineTruncated,
        llmCalls: usageTruncated,
        proposals: proposalsTruncated,
        errors: allErrors.length > OPS_RUN_ERRORS_CAP
      },
      warnings
    }
  };
}

// ── LLM errors ───────────────────────────────────────────────────────────────────────────────

export interface OpsLlmErrorReceipt {
  at: string;
  source: string;
  context: string;
  seat: OpsSeat | null;
  model: string | null;
  errorKind: string;
  httpStatus: number | null;
  runId: string | null;
  message: string;
}

export interface OpsLlmErrorGroup {
  context: string;
  seat: OpsSeat | null;
  model: string | null;
  errorKind: string;
  httpStatus: number | null;
  count: number;
  firstAt: string;
  lastAt: string;
  /** Receipt counts by source (audit kind, or llm_usage).  One failure can leave several receipts. */
  sources: Record<string, number>;
  sampleRunIds: string[];
  /** Up to 5 distinct messages, newest first. */
  messages: string[];
}

export interface OpsLlmErrorsPayload {
  generatedAt: string;
  window: OpsWindow;
  filters: { userId: string | null; context: string | null; model: string | null; kind: string | null };
  groups: OpsLlmErrorGroup[];
  totals: { receipts: number; byContext: Record<string, number>; byModel: Record<string, number> };
  /** Rows the statements examined (matched or not), at most OPS_LLM_ERRORS_ROW_CAP. */
  rowsRead: number;
  /** True when any source may have had rows left unread, or the group list was cut. */
  truncated: boolean;
  /** Sources whose read filled its share of the row cap (an audit kind, or llm_usage). */
  truncatedSources: string[];
  warnings: string[];
}

/**
 * The LIMIT of the next read: floor(rows left / reads left), so what a small source leaves unused
 * carries forward to the larger sources read after it.  The read keeps at most LIMIT - 1 rows; a
 * LIMIT-th row only proves the source had more (it is counted as read, not reported).  PURE.
 */
export function opsReadShare(rowsLeft: number, readsLeft: number): number {
  if (rowsLeft <= 0 || readsLeft <= 0) return 0;
  return Math.floor(rowsLeft / readsLeft);
}

type LlmErrorReadUnit =
  | { type: "audit"; source: OpsLlmErrorAuditSource }
  | { type: "usage"; provider: string; status: string };

/** Distinct llm_usage providers, by a loose index scan (one index seek per provider). */
function listUsageProviders(): { providers: string[]; truncated: boolean } {
  const db = getDb();
  const next = db.prepare(OPS_SQL.usageProviderNext);
  const providers: string[] = [];
  let row = db.prepare(OPS_SQL.usageProviderFirst).get() as { provider: string | null } | undefined;
  while (typeof row?.provider === "string" && providers.length < OPS_LLM_USAGE_PROVIDER_CAP) {
    providers.push(row.provider);
    row = next.get(row.provider) as { provider: string | null } | undefined;
  }
  return { providers, truncated: typeof row?.provider === "string" };
}

/** Does a receipt pass the context / model / kind filters?  PURE. */
export function llmErrorMatchesFilters(receipt: OpsLlmErrorReceipt, filters: { context?: string; model?: string; kind?: string }): boolean {
  if (filters.context) {
    const want = filters.context.toLowerCase();
    if (receipt.context.toLowerCase() !== want && receipt.seat !== want) return false;
  }
  if (filters.model && (receipt.model ?? "").toLowerCase() !== filters.model.toLowerCase()) return false;
  if (filters.kind) {
    const want = filters.kind.toLowerCase();
    if (receipt.source.toLowerCase() !== want && receipt.errorKind.toLowerCase() !== want) return false;
  }
  return true;
}

/** Group receipts by (context or seat, model, error kind, HTTP status).  PURE.  Input newest first. */
export function groupLlmErrors(receipts: readonly OpsLlmErrorReceipt[]): { groups: OpsLlmErrorGroup[]; totals: OpsLlmErrorsPayload["totals"] } {
  const groups = new Map<string, OpsLlmErrorGroup>();
  const byContext: Record<string, number> = {};
  const byModel: Record<string, number> = {};
  for (const receipt of receipts) {
    byContext[receipt.context] = (byContext[receipt.context] ?? 0) + 1;
    const modelKey = receipt.model ?? "(none)";
    byModel[modelKey] = (byModel[modelKey] ?? 0) + 1;
    const key = JSON.stringify([receipt.context, receipt.model, receipt.errorKind, receipt.httpStatus]);
    let group = groups.get(key);
    if (!group) {
      group = {
        context: receipt.context,
        seat: receipt.seat,
        model: receipt.model,
        errorKind: receipt.errorKind,
        httpStatus: receipt.httpStatus,
        count: 0,
        firstAt: receipt.at,
        lastAt: receipt.at,
        sources: {},
        sampleRunIds: [],
        messages: []
      };
      groups.set(key, group);
    }
    group.count += 1;
    if (receipt.at < group.firstAt) group.firstAt = receipt.at;
    if (receipt.at > group.lastAt) group.lastAt = receipt.at;
    group.sources[receipt.source] = (group.sources[receipt.source] ?? 0) + 1;
    if (receipt.runId && group.sampleRunIds.length < 5 && !group.sampleRunIds.includes(receipt.runId)) group.sampleRunIds.push(receipt.runId);
    if (receipt.message && group.messages.length < 5 && !group.messages.includes(receipt.message)) group.messages.push(receipt.message);
  }
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count || b.lastAt.localeCompare(a.lastAt));
  return { groups: sorted, totals: { receipts: receipts.length, byContext, byModel } };
}

export async function buildOpsLlmErrors(query: OpsLlmErrorsQuery, now: Date = new Date()): Promise<{ ok: true; payload: OpsLlmErrorsPayload } | { ok: false; status: number; error: string }> {
  const resolved = resolveOpsWindow(query.sinceRaw, query.untilRaw, OPS_LLM_ERRORS_DEFAULT_WINDOW_HOURS, now);
  if (!resolved.ok) return { ok: false, status: 400, error: resolved.error };
  const window = resolved.window;
  const warnings: string[] = [];
  const receipts: OpsLlmErrorReceipt[] = [];
  const truncatedSources = new Set<string>();
  let rowsRead = 0;
  const db = getDb();

  // The llm_usage error rows: one read per (provider, failed status), all users at once.
  let usageSelect: ReturnType<typeof llmUsageSelectList> = null;
  let usageUnits: LlmErrorReadUnit[] = [];
  try {
    usageSelect = llmUsageSelectList();
    if (!usageSelect?.hasStatus) {
      warnings.push("llm_usage has no status column on this database; usage rows are not included.");
    } else {
      const listed = listUsageProviders();
      if (listed.truncated) {
        warnings.push(`llm_usage has more than ${OPS_LLM_USAGE_PROVIDER_CAP} providers; the rows of the rest were not read.`);
        truncatedSources.add("llm_usage");
      }
      usageUnits = listed.providers.flatMap((provider) => OPS_LLM_USAGE_ERROR_STATUSES.map((status) => ({ type: "usage" as const, provider, status })));
    }
  } catch (error) {
    warnings.push(`llm_usage read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
  }

  // Read order: the rare audit kinds, then llm_usage, then the heavy kinds (llm_call_latency last).
  const units: LlmErrorReadUnit[] = [
    ...OPS_LLM_ERROR_AUDIT_SOURCES.filter((source) => !source.heavy).map((source) => ({ type: "audit" as const, source })),
    ...usageUnits,
    ...OPS_LLM_ERROR_AUDIT_SOURCES.filter((source) => source.heavy).map((source) => ({ type: "audit" as const, source }))
  ];

  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    const sourceName = unit.type === "audit" ? unit.source.kind : "llm_usage";
    // Rows this read may examine; the last of them only probes whether the source had more.
    const limit = opsReadShare(OPS_LLM_ERRORS_ROW_CAP - rowsRead, units.length - index);
    if (limit < 2) {
      truncatedSources.add(sourceName);
      continue;
    }
    /** Count the rows examined; a full read keeps LIMIT - 1 and marks its source as cut. */
    const take = <T>(rows: T[]): T[] => {
      rowsRead += rows.length;
      if (rows.length < limit) return rows;
      truncatedSources.add(sourceName);
      return rows.slice(0, limit - 1);
    };
    try {
      if (unit.type === "audit") {
        const sql = OPS_SQL.errorAuditsOfKind({ user: Boolean(query.userId), where: unit.source.where });
        const params: unknown[] = [unit.source.kind];
        if (query.userId) params.push(query.userId);
        params.push(window.since, window.until, limit);
        const rows = take(db.prepare(sql).all(...params) as Array<{ rowid: number; created_at: string; kind: string; matched: number; payload: string | null; payload_chars: number }>);
        for (const row of rows) {
          if (row.matched !== 1) continue;
          const payload = parsePayload(row.payload);
          const facts = payload
            ? auditEventError(row.kind, row.created_at, payload)
            : { at: row.created_at, source: "audit" as const, kind: row.kind, seat: null, model: null, httpStatus: null, message: `payload not read (${row.payload_chars} characters)`, errorKind: row.kind, context: "other", runId: null };
          if (!facts) continue;
          receipts.push({
            at: row.created_at,
            source: row.kind,
            context: facts.context,
            seat: facts.seat,
            model: facts.model,
            errorKind: facts.errorKind,
            httpStatus: facts.httpStatus,
            runId: facts.runId,
            message: facts.message
          });
        }
      } else if (usageSelect) {
        const rows = take(
          db
            .prepare(OPS_SQL.usageErrorsOfProvider(usageSelect.columns))
            .all(unit.provider, unit.status, window.since, window.until, limit) as Array<RunUsageRow & { user_id: string }>
        );
        for (const row of rows) {
          if (query.userId && row.user_id !== query.userId) continue;
          receipts.push({
            at: row.created_at,
            source: "llm_usage",
            context: cleanOpsText(row.context ?? "unknown", 60),
            seat: usageSeat(row.seat),
            model: row.model ? cleanOpsText(row.model, 160) : null,
            errorKind: row.status ?? "error",
            httpStatus: null,
            runId: row.run_id && /^[A-Za-z0-9._:-]{1,120}$/.test(row.run_id) ? row.run_id : null,
            message: `llm_usage status ${row.status ?? "error"}`
          });
        }
      }
    } catch (error) {
      warnings.push(`${sourceName} read failed: ${cleanOpsText(error instanceof Error ? error.message : String(error), 200)}`);
    }
    // Never hold the trading process's event loop for more than one statement.
    await yieldEventLoop();
  }

  const filtered = receipts
    .filter((receipt) => llmErrorMatchesFilters(receipt, query))
    .sort((a, b) => b.at.localeCompare(a.at));
  const { groups, totals } = groupLlmErrors(filtered);
  return {
    ok: true,
    payload: {
      generatedAt: now.toISOString(),
      window,
      filters: { userId: query.userId ?? null, context: query.context ?? null, model: query.model ?? null, kind: query.kind ?? null },
      groups: groups.slice(0, OPS_LLM_ERRORS_GROUP_CAP),
      totals,
      rowsRead,
      truncated: truncatedSources.size > 0 || groups.length > OPS_LLM_ERRORS_GROUP_CAP,
      truncatedSources: [...truncatedSources],
      warnings
    }
  };
}

// ── In-process cache (R6) ────────────────────────────────────────────────────────────────────

type CacheEntry = { expiresAt: number; value: unknown };
/** Pinned on `globalThis` so every copy of this module in a Next.js bundle shares one cache and one
 *  single-flight map: the ops routes can sit in different route chunks, and a map per copy would
 *  build the same read once per copy. */
declare global {
  var __st4692OpsReadCache: Map<string, CacheEntry> | undefined;
  var __st4692OpsReadInFlight: Map<string, Promise<unknown>> | undefined;
}
const opsReadCache: Map<string, CacheEntry> = (globalThis.__st4692OpsReadCache ??= new Map());
const opsReadInFlight: Map<string, Promise<unknown>> = (globalThis.__st4692OpsReadInFlight ??= new Map());

export interface OpsCacheMeta {
  cacheHit: boolean;
  cacheTtlSeconds: number;
}

/**
 * Cache `build()` per key for a TTL (a number, or a function of the built value), single-flight:
 * concurrent callers with the same key share one build.  Keys are the RAW query parameters, so a
 * default time window ("the last 48 hours") is served from cache for its TTL instead of never
 * matching.  At most 200 keys are kept; the oldest is dropped first.
 */
export async function getOrBuildOpsCached<T>(
  key: string,
  ttlMs: number | ((value: T) => number),
  build: () => Promise<T> | T
): Promise<{ value: T; meta: OpsCacheMeta }> {
  const now = Date.now();
  const hit = opsReadCache.get(key);
  if (hit && hit.expiresAt > now) {
    return { value: hit.value as T, meta: { cacheHit: true, cacheTtlSeconds: Math.max(0, Math.round((hit.expiresAt - now) / 1_000)) } };
  }
  let pending = opsReadInFlight.get(key) as Promise<T> | undefined;
  if (!pending) {
    pending = (async () => {
      try {
        const value = await build();
        const ttl = typeof ttlMs === "function" ? ttlMs(value) : ttlMs;
        if (ttl > 0) {
          opsReadCache.delete(key);
          opsReadCache.set(key, { expiresAt: Date.now() + ttl, value });
          for (const [cachedKey, entry] of opsReadCache) {
            if (opsReadCache.size <= OPS_READ_CACHE_MAX_ENTRIES && entry.expiresAt > Date.now()) break;
            opsReadCache.delete(cachedKey);
          }
        }
        return value;
      } finally {
        opsReadInFlight.delete(key);
      }
    })();
    opsReadInFlight.set(key, pending);
  }
  const value = await pending;
  const ttl = typeof ttlMs === "function" ? ttlMs(value) : ttlMs;
  return { value, meta: { cacheHit: false, cacheTtlSeconds: Math.round(ttl / 1_000) } };
}

export function resetOpsReadCacheForTests(): void {
  opsReadCache.clear();
  opsReadInFlight.clear();
}

export async function getOrBuildOpsRunsList(query: OpsRunsListQuery) {
  const key = `runs-list\0${JSON.stringify([query.userId ?? "", query.account ?? "", query.statuses ?? [], query.origin ?? "", query.sinceRaw ?? "", query.untilRaw ?? "", query.limit])}`;
  // A failed build (400 / 404) is not cached.
  return getOrBuildOpsCached(key, (result: OpsRunsListResult) => (result.ok ? OPS_READ_CACHE_TTL_MS : 0), () => buildOpsRunsList(query));
}

export async function getOrBuildOpsRunDetail(runId: string) {
  return getOrBuildOpsCached(
    `run-detail\0${runId}`,
    (result: OpsRunDetailResult) => (!result.ok ? 0 : result.finished ? OPS_RUN_DETAIL_FINISHED_TTL_MS : OPS_READ_CACHE_TTL_MS),
    () => buildOpsRunDetail(runId)
  );
}

export async function getOrBuildOpsLlmErrors(query: OpsLlmErrorsQuery) {
  const key = `llm-errors\0${JSON.stringify([query.userId ?? "", query.context ?? "", query.model ?? "", query.kind ?? "", query.sinceRaw ?? "", query.untilRaw ?? ""])}`;
  return getOrBuildOpsCached(key, (result: Awaited<ReturnType<typeof buildOpsLlmErrors>>) => (result.ok ? OPS_READ_CACHE_TTL_MS : 0), () => buildOpsLlmErrors(query));
}
