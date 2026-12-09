/**
 * ST-4692 (Part R): the pure half of src/lib/ops-runs.ts.  The generic audit projection is the
 * security boundary for everything the read-only ops routes return from an audit payload, so it is
 * tested here against a payload built to leak: a provider body with a key in it, a field named
 * apiKey, an Authorization value, a 64-hex key hash beside api_key_id, a 50,000-character string,
 * an HTML error page and nested objects.  No secret may survive, and the caps must hold.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

type OpsRuns = typeof import("../src/lib/ops-runs");
let ops: OpsRuns;

beforeAll(async () => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-ops-runs-projection-${randomUUID()}.db`)}`;
  ops = await import("../src/lib/ops-runs");
}, 120_000);

// Low-entropy, obviously fake credential shapes (no real secret anywhere in this file).
// Built at runtime from parts so the source text holds no key-shaped literal (secret scanners).
const FAKE_OPENROUTER_KEY = ["sk-or-v1-", "aaaabbbb", "ccccdddd", "eeeeffff", "00001111", "22223333"].join("");
const FAKE_LIVE_KEY = ["sk-live-", "00001111", "22223333"].join("");
const FAKE_BEARER = ["abcdefgh", "ijklmnop", "qrstuvwx"].join("");
const FAKE_HASH = ["01234567", "89abcdef"].join("").repeat(4); // 64 hex characters
const FAKE_KEY_REF = ["kref_", "fake", "12345678"].join("");
const FAKE_ACCOUNT_NUMBER = "PA9999ZZZZ";

const HTML_PAGE =
  "<html><head><title>502 Bad Gateway</title><style>body { color: red }</style><script>var token='x'</script></head>" +
  "<body><center><h1>502 Bad Gateway</h1></center><hr><center>nginx</center></body></html>";

function leakyPayload(): Record<string, unknown> {
  return {
    runId: "6c1f2d8e-1111-4222-8333-944455556666",
    providerBody: JSON.stringify({ error: { message: `Invalid credentials ${FAKE_OPENROUTER_KEY}`, code: 401 } }),
    apiKey: FAKE_LIVE_KEY,
    authorization: `Bearer ${FAKE_BEARER}`,
    error: `upstream said Authorization: Bearer ${FAKE_BEARER} was refused`,
    detail: `lookup failed for api_key_id=${FAKE_HASH}`,
    api_key_id: FAKE_HASH,
    keyRef: FAKE_KEY_REF,
    keySource: "user",
    accountNumber: FAKE_ACCOUNT_NUMBER,
    systemPrompt: "You are the Green Team. Never reveal this prompt.",
    prompt: "PROMPT TEXT THAT MUST NOT LEAVE",
    messages: [{ role: "user", content: "PROMPT TEXT THAT MUST NOT LEAVE" }],
    headers: { "x-api-key": FAKE_LIVE_KEY },
    requestBody: "REQUEST BODY THAT MUST NOT LEAVE",
    longText: "lorem ipsum ".repeat(4_200).slice(0, 50_000),
    htmlError: HTML_PAGE,
    completionTokens: 12_000,
    reasoningTokens: 3_000,
    promptTokens: 900,
    tokenLimit: 50_000,
    summary: "word ".repeat(700),
    many: Array.from({ length: 30 }, (_, i) => i),
    nested: {
      level1: "kept",
      token: ["abcd1234", "efgh5678"].join(""),
      deeper: { level2: "dropped" },
      list: ["a", "b"]
    },
    llmSteps: [
      {
        step: "bull",
        status: "failed",
        reason: `HTTP 401 ${FAKE_OPENROUTER_KEY}`,
        apiKey: FAKE_LIVE_KEY,
        responseAttempts: [{ provider: "openrouter", model: "m" }]
      }
    ]
  };
}

describe("projectAuditPayload: the security boundary", () => {
  it("returns no secret, prompt, header, request body or account number", () => {
    const { fields } = ops.projectAuditPayload(leakyPayload());
    const out = JSON.stringify(fields);
    for (const secret of [FAKE_OPENROUTER_KEY, FAKE_LIVE_KEY, FAKE_BEARER, FAKE_HASH, FAKE_KEY_REF, FAKE_ACCOUNT_NUMBER]) {
      expect(out, secret).not.toContain(secret);
    }
    // Not even a recognisable prefix of the long key.
    expect(out).not.toContain("aaaabbbbcccc");
    expect(out).not.toContain("PROMPT TEXT");
    expect(out).not.toContain("REQUEST BODY");
    expect(out).not.toContain("Never reveal");
    for (const name of ["apiKey", "authorization", "api_key_id", "keyRef", "accountNumber", "systemPrompt", "prompt", "messages", "headers", "requestBody", "nested.token"]) {
      expect(fields, name).not.toHaveProperty([name]);
    }
  });

  it("keeps counts named like tokens, enum key fields and ordinary scalars", () => {
    const { fields } = ops.projectAuditPayload(leakyPayload());
    expect(fields.completionTokens).toBe(12_000);
    expect(fields.reasoningTokens).toBe(3_000);
    expect(fields.promptTokens).toBe(900);
    expect(fields.tokenLimit).toBe(50_000);
    expect(fields.keySource).toBe("user");
    expect(fields.runId).toBe("6c1f2d8e-1111-4222-8333-944455556666");
    // The error text survives, with the header value redacted (redactProviderText redacts the rest of
    // an Authorization line, so nothing after the header name can leak).
    expect(String(fields.error)).toBe("upstream said Authorization: [redacted]");
  });

  it("strips HTML, caps strings (500, summary 2,000) and arrays (20)", () => {
    const { fields, truncated } = ops.projectAuditPayload(leakyPayload());
    expect(truncated).toBe(true);
    const html = String(fields.htmlError);
    expect(html).not.toMatch(/[<>]/);
    expect(html).not.toContain("color: red");
    expect(html).not.toContain("var token");
    expect(html).toContain("502 Bad Gateway");
    expect(String(fields.longText).length).toBeLessThanOrEqual(500);
    expect(String(fields.longText).length).toBeGreaterThan(400);
    expect(String(fields.summary).length).toBeLessThanOrEqual(2_000);
    expect(String(fields.summary).length).toBeGreaterThan(500);
    expect(fields.many).toHaveLength(20);
  });

  it("flattens nested objects one level and drops deeper structure", () => {
    const { fields } = ops.projectAuditPayload(leakyPayload());
    expect(fields["nested.level1"]).toBe("kept");
    expect(fields["nested.list"]).toEqual(["a", "b"]);
    expect(fields).not.toHaveProperty(["nested.deeper"]);
    expect(fields).not.toHaveProperty(["nested.deeper.level2"]);
    const steps = fields.llmSteps as Array<Record<string, unknown>>;
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ step: "bull", status: "failed" });
    expect(steps[0]).not.toHaveProperty("apiKey");
    expect(steps[0]).not.toHaveProperty("responseAttempts");
    expect(String(steps[0].reason)).not.toContain("aaaabbbb");
  });

  it("stays within the per-event budget for a huge payload", () => {
    const huge: Record<string, unknown> = {};
    for (let i = 0; i < 500; i += 1) huge[`field${i}`] = "y".repeat(1_000);
    const { fields, truncated } = ops.projectAuditPayload(huge);
    expect(truncated).toBe(true);
    expect(JSON.stringify(fields).length).toBeLessThan(ops.OPS_EVENT_CHAR_BUDGET + 2_000);
  });
});

describe("cleanOpsText", () => {
  it("returns one redacted line, capped, from an HTML error page with a key in it", () => {
    const text = ops.cleanOpsText(`${HTML_PAGE}\n\n  key=${FAKE_LIVE_KEY}\tsecret: ${FAKE_BEARER}`, 500);
    expect(text).not.toMatch(/[\n\t<>]/);
    expect(text).not.toContain(FAKE_LIVE_KEY);
    expect(text).not.toContain(FAKE_BEARER);
    expect(text).toContain("502 Bad Gateway");
  });

  it("leaves no fragment of a key cut by the pre-slice", () => {
    // 3,995 characters of tags, then a key straddling the 4,000-character pre-slice.
    const padding = "<b></b>".repeat(570) + "<i>";
    const text = ops.cleanOpsText(`${padding}${FAKE_OPENROUTER_KEY}`, 500);
    expect(text).not.toContain("sk-or");
    expect(text).not.toContain("aaaa");
  });

  it("redacts a key hash beside api_key_id and a 32+ hex digest, keeps UUIDs and user ids", () => {
    expect(ops.cleanOpsText(`api_key_id: ${FAKE_HASH}`)).not.toContain(FAKE_HASH.slice(0, 16));
    expect(ops.cleanOpsText(`digest ${"ab12".repeat(8)}`)).not.toContain("ab12ab12ab12");
    expect(ops.cleanOpsText("run 6c1f2d8e-1111-4222-8333-944455556666 for u_0123456789abcdef01234567")).toBe(
      "run 6c1f2d8e-1111-4222-8333-944455556666 for u_0123456789abcdef01234567"
    );
    // Digits-only values beside a token-ish word are counts, not secrets.
    expect(ops.cleanOpsText("finish_reason=length, completion_tokens=128000")).toContain("128000");
  });
});

describe("isWithheldFieldName", () => {
  it("withholds secret, prompt, header, request-body and account-number names", () => {
    for (const name of ["apiKey", "api_key", "x-api-key", "accessToken", "token", "secret", "password", "authorization", "cookie", "chainHash", "systemPrompt", "messages", "headers", "requestBody", "accountNumber", "keyRef"]) {
      expect(ops.isWithheldFieldName(name, "some-string-value"), name).toBe(true);
    }
  });

  it("keeps token counts, prompt versions and ordinary names", () => {
    expect(ops.isWithheldFieldName("completionTokens", 12)).toBe(false);
    expect(ops.isWithheldFieldName("tokensToday", 10)).toBe(false);
    expect(ops.isWithheldFieldName("tokenLimit", "50000")).toBe(false);
    expect(ops.isWithheldFieldName("promptVersion", "v12")).toBe(false);
    expect(ops.isWithheldFieldName("promptTokens", 900)).toBe(false);
    expect(ops.isWithheldFieldName("keySource", "user")).toBe(false);
    expect(ops.isWithheldFieldName("keySource", FAKE_LIVE_KEY)).toBe(true);
    expect(ops.isWithheldFieldName("monkeyCount", 3)).toBe(false);
    expect(ops.isWithheldFieldName("providerDetail", "x")).toBe(false);
  });
});

describe("auditEventError", () => {
  it("keeps the provider detail of a Green HTTP failover, redacted", () => {
    const facts = ops.auditEventError("strategy_llm_failover", "2026-11-30T15:00:00.000Z", {
      runId: "r1",
      step: "bull",
      fromModel: "openai/gpt-5.5",
      httpStatus: 402,
      providerDetail: `[provider detail: HTTP 402; model openai/gpt-5.5; message "key ${FAKE_OPENROUTER_KEY} is out of credits"]`,
      toModel: "mistralai/mistral-large"
    });
    expect(facts).toMatchObject({ kind: "strategy_llm_failover", seat: "green", model: "openai/gpt-5.5", httpStatus: 402, errorKind: "http_error", context: "strategy", runId: "r1" });
    expect(facts!.message).toContain("out of credits");
    expect(facts!.message).not.toContain("aaaabbbb");
  });

  it("treats a non-OK latency receipt as an error and an OK one as not", () => {
    expect(ops.auditEventError("llm_call_latency", null, { step: "red", ok: true, status: 200, model: "m" })).toBeNull();
    const facts = ops.auditEventError("llm_call_latency", null, { step: "red", ok: false, error: "fetch failed (UND_ERR_CONNECT_TIMEOUT)", model: "m" });
    expect(facts).toMatchObject({ seat: "red", context: "red-team", errorKind: "no_response", httpStatus: null });
    expect(facts!.message).toContain("UND_ERR_CONNECT_TIMEOUT");
  });

  it("reads llm_step: failed and fallback are errors, a completed step only with a reason (W4)", () => {
    expect(ops.auditEventError("llm_step", null, { step: "bull", status: "completed", model: "m" })).toBeNull();
    expect(ops.auditEventError("llm_step", null, { step: "bull", status: "started", model: "m" })).toBeNull();
    expect(ops.auditEventError("llm_step", null, { step: "bull", status: "failed", reason: "chain exhausted" })?.message).toBe("chain exhausted");
    expect(ops.auditEventError("llm_step", null, { step: "bull", status: "completed", reason: "reply was not JSON" })?.message).toBe("reply was not JSON");
  });

  it("does not report a Red verdict as an error, but reports a Red outage", () => {
    expect(ops.auditEventError("proposal_rejected_by_red_team", null, { symbol: "TSLA", reason: "valuation", model: "m" })).toBeNull();
    const outage = ops.auditEventError("strategy_red_team_unavailable", null, { symbol: "CVS", reason: "Red Team review errored out.", failureKind: "timeout" });
    expect(outage).toMatchObject({ seat: "red", errorKind: "timeout", message: "Red Team review errored out." });
  });

  it("describes a cooldown and a failed run", () => {
    expect(ops.auditEventError("llm_provider_cooldown_set", null, { provider: "openrouter", kind: "billing", httpStatus: 402, model: "m", step: "bull" })).toMatchObject({
      errorKind: "cooldown_billing",
      message: "billing cooldown on openrouter after HTTP 402"
    });
    expect(ops.auditEventError("strategy_run", null, { status: "completed", summary: "ok" })).toBeNull();
    expect(ops.auditEventError("strategy_run", null, { status: "failed", summary: "<b>k.warnings</b> is not iterable" })?.message).toBe("k.warnings is not iterable");
  });

  it("carries Part W fields through the generic message", () => {
    const facts = ops.auditEventError("strategy_llm_failover", null, {
      step: "bull",
      fromModel: "m1",
      reason: "malformed_response",
      bodySnippet: "<html>oops</html>",
      toModel: "m2"
    });
    expect(facts).toMatchObject({ errorKind: "malformed_response" });
    expect(facts!.message).toBe("malformed_response | body: oops");
    expect(ops.auditEventError("llm_side_call_failed", null, { job: "framework-review", context: "framework-review", kind: "http", httpStatus: 429, detail: "rate limited" })).toMatchObject({
      context: "framework-review",
      errorKind: "http",
      httpStatus: 429,
      message: "rate limited"
    });
  });
});

describe("summaries and grouping", () => {
  const row = (kind: string, at: string, payload: Record<string, unknown>, rowid = 1) => ({ rowid, at, kind, runId: "r", payload, payloadChars: 10 });

  it("counts proposals by final status, with Red rejections from audits on top", () => {
    const counts = ops.countRunProposals(
      [
        { runId: "r", status: "placed", held: false, redVerdict: "approve", reviewedByModel: null },
        { runId: "r", status: "proposed", held: true, redVerdict: "unavailable", reviewedByModel: null },
        { runId: "r", status: "proposed", held: false, redVerdict: "approve", reviewedByModel: null },
        { runId: "r", status: "rejected_by_broker", held: false, redVerdict: "approve", reviewedByModel: null },
        { runId: "r", status: "paper", held: false, redVerdict: "not-reviewed", reviewedByModel: null }
      ],
      2
    );
    expect(counts).toMatchObject({ total: 7, placed: 1, heldForHuman: 1, proposed: 1, rejectedByBroker: 1, rejectedByRed: 2, other: 1, byStatus: { proposed: 2, placed: 1, rejected_by_broker: 1, paper: 1 } });
  });

  // Production, Dec 4 2026 (run dba79d13): one ABBV veto was stored as a rejected_by_red_team row
  // AND audited, and the run read total 2, rejectedByRed 1, other 1, with Red "reviews: 2".
  it("counts a Red rejection once when it is both stored and audited", () => {
    const stored = [
      { runId: "r", status: "rejected_by_red_team", held: false, redVerdict: "reject", reviewedByModel: "gpt-6.1-sol", symbol: "ABBV", side: "buy" }
    ];
    const audits = [
      row("proposal_rejected_by_red_team", "2026-12-04T18:39:37.000Z", { symbol: "ABBV", side: "buy", model: "gpt-6.1-sol", reason: "stale quote" }, 1)
    ];
    const auditOnly = ops.auditOnlyRedRejections(audits, stored);
    expect(auditOnly).toEqual([]);
    expect(ops.countRunProposals(stored, auditOnly.length)).toMatchObject({ total: 1, rejectedByRed: 1, other: 0, byStatus: { rejected_by_red_team: 1 } });
    const llm = ops.summarizeRunLlm(audits, stored, []);
    expect(llm.red.reviews).toBe(1);
    expect(llm.red.verdicts.reject).toBe(1);
  });

  // An older stored rejection may carry no redTeamVerdict object (model-decision-ledger.ts reads it
  // by status for the same reason).  Its audit pairs away, so the row itself must count as the reject.
  it("counts a stored Red rejection with no verdict object as a reject", () => {
    const stored = [{ runId: "r", status: "rejected_by_red_team", held: false, redVerdict: "not-reviewed", reviewedByModel: null, symbol: "ABBV", side: "buy" }];
    const audits = [row("proposal_rejected_by_red_team", "2026-12-04T18:39:37.000Z", { symbol: "ABBV", side: "buy", model: "m" }, 1)];
    const llm = ops.summarizeRunLlm(audits, stored, []);
    expect(llm.red.verdicts).toMatchObject({ reject: 1, approve: 0, unavailable: 0 });
    expect(llm.red.reviews).toBe(1);
  });

  it("keeps the Red rejection audits that no stored row pairs with, one to one by symbol and side", () => {
    const audits = [
      row("proposal_rejected_by_red_team", "2026-12-04T18:00:01.000Z", { symbol: "abbv", side: "BUY" }, 1),
      row("proposal_rejected_by_red_team", "2026-12-04T18:00:02.000Z", { symbol: "ABBV", side: "buy" }, 2),
      row("proposal_rejected_by_red_team", "2026-12-04T18:00:03.000Z", { symbol: "MSFT", side: "buy" }, 3),
      row("proposal_rejected_by_red_team", "2026-12-04T18:00:04.000Z", { side: "buy" }, 4),
      row("red_team_approved_at_half", "2026-12-04T18:00:05.000Z", { symbol: "ABBV", side: "buy" }, 5)
    ];
    const stored = [
      { status: "rejected_by_red_team", symbol: "ABBV", side: "buy" },
      { status: "rejected_by_red_team", symbol: "MSFT", side: "sell" },
      { status: "placed", symbol: "ABBV", side: "buy" }
    ];
    // The first ABBV audit pairs with the one stored ABBV rejection; the second has no row left.
    // MSFT buy does not pair with MSFT sell, and an audit with no symbol cannot pair.
    expect(ops.auditOnlyRedRejections(audits, stored).map((audit) => audit.rowid)).toEqual([2, 3, 4]);
    expect(ops.auditOnlyRedRejections(audits, [])).toHaveLength(4);
  });

  it("orders the Green models tried and finds the one that served", () => {
    const summary = ops.summarizeRunLlm(
      [
        row("llm_step", "2026-11-30T15:00:01.000Z", { step: "bull", status: "started", model: "a" }),
        row("strategy_llm_failover", "2026-11-30T15:00:02.000Z", { step: "bull", fromModel: "a", httpStatus: 503, toModel: "b" }),
        row("strategy_llm_failover", "2026-11-30T15:00:03.000Z", { step: "bull", fromModel: "b", reason: "empty_response", toModel: "c" }),
        row("llm_step", "2026-11-30T15:00:04.000Z", { step: "bull", status: "completed", model: "c" })
      ],
      [],
      []
    );
    expect(summary.green).toEqual({ triedModels: ["a", "b", "c"], servedModel: "c", attempts: 3, failovers: 2, lastStatus: "completed" });
    expect(summary.phaseReached).toMatchObject({ step: "bull", status: "completed", model: "c" });
    expect(summary.calls).toBe(0);
    expect(summary.costUsd).toBeNull();
  });

  it("groups receipts by context, model, error kind and status, newest messages first", () => {
    const receipt = (at: string, message: string, runId: string, extra: Partial<import("../src/lib/ops-runs").OpsLlmErrorReceipt> = {}) => ({
      at,
      source: "strategy_llm_failover",
      context: "strategy",
      seat: "green" as const,
      model: "m",
      errorKind: "http_error",
      httpStatus: 402,
      runId,
      message,
      ...extra
    });
    const receipts = [
      receipt("2026-11-30T15:09:00.000Z", "newest", "r9"),
      ...Array.from({ length: 7 }, (_, i) => receipt(`2026-11-30T15:0${8 - i}:00.000Z`, `msg ${i % 6}`, `r${i}`)),
      receipt("2026-11-30T14:00:00.000Z", "other model", "rx", { model: "n" })
    ];
    const { groups, totals } = ops.groupLlmErrors(receipts);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ model: "m", count: 8, firstAt: "2026-11-30T15:02:00.000Z", lastAt: "2026-11-30T15:09:00.000Z", sources: { strategy_llm_failover: 8 } });
    expect(groups[0].sampleRunIds).toHaveLength(5);
    expect(groups[0].messages).toEqual(["newest", "msg 0", "msg 1", "msg 2", "msg 3"]);
    expect(totals).toEqual({ receipts: 9, byContext: { strategy: 9 }, byModel: { m: 8, n: 1 } });
  });

  it("matches the context, seat, model and kind filters", () => {
    const receipt = { at: "x", source: "llm_call_latency", context: "red-team", seat: "red" as const, model: "Anthropic/Claude", errorKind: "no_response", httpStatus: null, runId: null, message: "" };
    expect(ops.llmErrorMatchesFilters(receipt, { context: "red" })).toBe(true);
    expect(ops.llmErrorMatchesFilters(receipt, { context: "red-team" })).toBe(true);
    expect(ops.llmErrorMatchesFilters(receipt, { context: "strategy" })).toBe(false);
    expect(ops.llmErrorMatchesFilters(receipt, { model: "anthropic/claude" })).toBe(true);
    expect(ops.llmErrorMatchesFilters(receipt, { kind: "no_response" })).toBe(true);
    expect(ops.llmErrorMatchesFilters(receipt, { kind: "llm_call_latency" })).toBe(true);
    expect(ops.llmErrorMatchesFilters(receipt, { kind: "billing" })).toBe(false);
  });
});

describe("query parsing and the window cap", () => {
  it("defaults to 48 hours and caps the span at 31 days", () => {
    const now = new Date("2026-11-30T18:00:00.000Z");
    const def = ops.resolveOpsWindow(null, null, 48, now);
    expect(def).toEqual({ ok: true, window: { since: "2026-11-28T18:00:00.000Z", until: "2026-11-30T18:00:00.000Z", clamped: false } });
    const long = ops.resolveOpsWindow("2026-08-01T00:00:00Z", null, 48, now);
    expect(long).toEqual({ ok: true, window: { since: "2026-10-30T18:00:00.000Z", until: "2026-11-30T18:00:00.000Z", clamped: true } });
    expect(ops.resolveOpsWindow("garbage", null, 48, now).ok).toBe(false);
    expect(ops.resolveOpsWindow("2026-11-30T19:00:00Z", "2026-11-30T18:00:00Z", 48, now).ok).toBe(false);
  });

  it("rejects an unknown status and clamps the limit", () => {
    expect(ops.parseOpsRunsQuery(new URLSearchParams("status=completed,bogus")).ok).toBe(false);
    const parsed = ops.parseOpsRunsQuery(new URLSearchParams("status=failed,completed&limit=500"));
    expect(parsed).toMatchObject({ ok: true, value: { mode: "list", statuses: ["failed", "completed"], limit: 100 } });
    expect(ops.parseOpsRunsQuery(new URLSearchParams("runId=abc&status=bogus"))).toEqual({ ok: true, value: { mode: "detail", runId: "abc" } });
  });
});

describe("llm-errors read budget (R4)", () => {
  it("splits what is left evenly over the reads left, so unused rows carry forward", () => {
    expect(ops.opsReadShare(20_000, 18)).toBe(1_111);
    // A small source read first leaves its unused share to the ones after it.
    expect(ops.opsReadShare(20_000 - 1, 17)).toBe(1_176);
    expect(ops.opsReadShare(19_998, 1)).toBe(19_998);
    expect(ops.opsReadShare(0, 3)).toBe(0);
    expect(ops.opsReadShare(5, 0)).toBe(0);
  });

  it("reads every rare source before llm_usage and the heavy kinds, latency last", () => {
    const kinds = ops.OPS_LLM_ERROR_AUDIT_SOURCES.map((source) => source.kind);
    const heavy = ops.OPS_LLM_ERROR_AUDIT_SOURCES.filter((source) => source.heavy).map((source) => source.kind);
    expect(heavy).toEqual(["llm_step", "llm_late_response", "llm_call_latency"]);
    expect(kinds.at(-1)).toBe("llm_call_latency");
    expect(kinds).toContain("llm_provider_cooldown_set");
    expect(kinds).toContain("llm_side_call_failed");
  });
});

describe("getOrBuildOpsCached (R6)", () => {
  it("is single-flight per key, caches for the TTL and does not cache a zero-TTL result", async () => {
    ops.resetOpsReadCacheForTests();
    let builds = 0;
    const build = async () => {
      builds += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { n: builds };
    };
    const [a, b] = await Promise.all([ops.getOrBuildOpsCached("k", 30_000, build), ops.getOrBuildOpsCached("k", 30_000, build)]);
    expect(builds).toBe(1);
    expect(a.value).toBe(b.value);
    const c = await ops.getOrBuildOpsCached("k", 30_000, build);
    expect(builds).toBe(1);
    expect(c.meta.cacheHit).toBe(true);

    let failures = 0;
    const failing = () => {
      failures += 1;
      return { ok: false };
    };
    await ops.getOrBuildOpsCached("f", () => 0, failing);
    await ops.getOrBuildOpsCached("f", () => 0, failing);
    expect(failures).toBe(2);
  });
});
