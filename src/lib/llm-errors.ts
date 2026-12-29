// Plain-English LLM error mapping. PURE — no node/server imports — so it is safe to import from both
// client components (the Assistant console) and server libs (strategy/red-team/etc). It turns a raw
// provider error (status code + response body) into a short, user-actionable sentence, and falls back
// to the trimmed raw text when it does not recognize the shape, so nothing is ever hidden.

export type LlmProviderName = "OpenAI" | "Anthropic (Claude)" | "xAI (Grok)" | "Google (Gemini)" | "Mistral" | "DeepSeek" | "Moonshot AI (Kimi)" | "MiniMax" | "OpenRouter" | "the LLM";

/** Map an internal provider id (openai/xai/gemini/mistral/deepseek/anthropic) to a display name. */
export function providerLabel(provider?: string | null): LlmProviderName {
  switch ((provider ?? "").toLowerCase()) {
    case "xai":
      return "xAI (Grok)";
    case "gemini":
      return "Google (Gemini)";
    case "mistral":
      return "Mistral";
    case "deepseek":
      return "DeepSeek";
    case "moonshot":
    case "kimi":
      return "Moonshot AI (Kimi)";
    case "minimax":
      return "MiniMax";
    case "openrouter":
      return "OpenRouter";
    case "anthropic":
      return "Anthropic (Claude)";
    case "openai":
      return "OpenAI";
    default:
      return "the LLM";
  }
}

/** Best-effort provider detection from an error string (host names, key prefixes, model families). */
export function providerFromText(raw: string): LlmProviderName {
  const s = raw.toLowerCase();
  if (/x\.ai|\bxai\b|grok/.test(s)) return "xAI (Grok)";
  if (/anthropic|claude/.test(s)) return "Anthropic (Claude)";
  if (/generativelanguage|gemini/.test(s)) return "Google (Gemini)";
  if (/mistral|mixtral|codestral|ministral/.test(s)) return "Mistral";
  if (/moonshot|kimi/.test(s)) return "Moonshot AI (Kimi)";
  if (/minimax/.test(s)) return "MiniMax";
  if (/openrouter/.test(s)) return "OpenRouter";
  if (/deepseek/.test(s)) return "DeepSeek";
  if (/openai|platform\.openai|^sk-/.test(s)) return "OpenAI";
  return "the LLM";
}

/**
 * Structured provider-error envelope pulled out of a raw response body. Covers both Google-RPC
 * shapes (`{error:{code,message,status,details?}}` and the array-wrapped `[{error:{...}}]` the
 * Gemini endpoint emits) and the OpenAI-style `{error:{message,type,code}}`.
 */
function extractStructuredProviderError(
  raw: string
): { message: string; status?: string; code?: number | string; details?: unknown } | undefined {
  const trimmed = raw.trim();
  if (!/^[[{]/.test(trimmed)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  for (const candidate of candidates) {
    const err = (candidate as { error?: unknown } | null)?.error;
    if (!err || typeof err !== "object") continue;
    const e = err as { code?: unknown; status?: unknown; type?: unknown; message?: unknown; details?: unknown };
    if (typeof e.message !== "string" || e.message.length === 0) continue;
    return {
      message: e.message,
      status: typeof e.status === "string" ? e.status : typeof e.type === "string" ? e.type : undefined,
      code: typeof e.code === "number" || typeof e.code === "string" ? e.code : undefined,
      details: e.details
    };
  }
  return undefined;
}

const DETAIL_MESSAGE_MAX = 300;
const DETAIL_RAW_MAX = 300;
/** Cap on one error-detail string written to a new audit field (ST-4692 SPEC-INSPECT: 500). */
export const PROVIDER_ERROR_DETAIL_MAX = 500;

/** Strip credentials from provider text before it is persisted. PURE.  Covers bearer tokens, sk-*
 *  style keys (incl. sk-or-v1-), api_key/key/token query or JSON values, authorization/cookie
 *  headers, and any long opaque token-looking run. */
export function redactProviderText(text: string): string {
  return text
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key)\b\s*[:=]\s*[^\n,;}"']+/gi, "$1: [redacted]")
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-[redacted]")
    .replace(/\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|key)(["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi, "$1$2[redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]");
}

/** An HTML tag: `<` followed by a letter, `/` or `!`, so prose such as "a < b" is never touched.
 *  Gateway error pages (a 502/524 from an edge proxy) arrive as HTML. */
const HTML_TAG = /<\/?[A-Za-z!][^<>]{0,500}>/g;

/**
 * One stored line of provider or exception text.  PURE.  HTML tags are stripped, credentials are
 * redacted over the WHOLE text first (a key cut below the redaction thresholds would slip past
 * them), then whitespace is collapsed and the result capped (`...` marks a cut).
 */
export function redactedOneLine(text: string, max: number): string {
  const flat = flattenRedacted(text);
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/** HTML tags stripped, credentials redacted over the whole text, whitespace collapsed.  PURE. */
function flattenRedacted(text: string): string {
  return redactProviderText(text.replace(HTML_TAG, " ")).replace(/\s+/g, " ").trim();
}

function oneLine(text: string, max: number): string {
  return redactedOneLine(text, max);
}

/** name / message / string code of an Error-like value (DOMException's numeric `code` is noise). */
function errorParts(value: unknown): { name?: string; message?: string; code?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as { name?: unknown; message?: unknown; code?: unknown };
  return {
    name: typeof v.name === "string" && v.name ? v.name : undefined,
    message: typeof v.message === "string" && v.message ? v.message : undefined,
    code: typeof v.code === "string" && v.code ? v.code : undefined
  };
}

/** " (cause: CODE Name: message)" for an error's `cause`, or "".  Undici reports every network
 *  failure as a bare "fetch failed" and keeps the reason (UND_ERR_CONNECT_TIMEOUT, ENOTFOUND,
 *  ECONNRESET...) only here.  An AggregateError cause also names its first inner error.  Unredacted
 *  and uncapped: callers pass the whole line through `redactedOneLine`. */
function errorCauseText(error: unknown): string {
  const cause = error && typeof error === "object" ? (error as { cause?: unknown }).cause : undefined;
  if (cause === undefined || cause === null) return "";
  const parts = errorParts(cause);
  let inner: string;
  if (parts && (parts.message || parts.name)) {
    const head = parts.name && parts.message ? `${parts.name}: ${parts.message}` : parts.message ?? parts.name ?? "";
    inner = [parts.code, head].filter(Boolean).join(" ");
  } else {
    inner = String(cause);
  }
  const errors = typeof cause === "object" ? (cause as { errors?: unknown }).errors : undefined;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errorParts(errors[0]);
    const firstText = first ? [first.code, first.message].filter(Boolean).join(" ") : "";
    if (firstText) inner = `${inner}; ${firstText}`;
  }
  return inner ? ` (cause: ${inner})` : "";
}

/**
 * The stored description of a THROWN error (a timeout, a network failure, a programming error):
 * "Name: message [code] (cause: CODE Name: message)", one line, HTML stripped, redacted, capped
 * (default 500).  PURE.  This is what turns "fetch failed" into
 * "TypeError: fetch failed (cause: UND_ERR_CONNECT_TIMEOUT ConnectTimeoutError: ...)".
 */
export function describeThrownLlmError(error: unknown, max: number = PROVIDER_ERROR_DETAIL_MAX): string {
  if (error === undefined || error === null) return "";
  if (typeof error !== "object") return redactedOneLine(String(error), max);
  const own = errorParts(error) ?? {};
  const name = own.name ?? "Error";
  const head = own.message ? `${name}: ${own.message}` : name;
  const code = own.code ? ` [${own.code}]` : "";
  return redactedOneLine(`${head}${code}${errorCauseText(error)}`, max);
}

/** A provider request / generation id: a short opaque token.  Anything else (a sentence, a value
 *  the redactor would touch, something too long) is dropped rather than stored. */
const REQUEST_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

/** `value` when it is a plausible provider request id that redaction leaves untouched, else
 *  undefined.  PURE. */
export function safeProviderRequestId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  if (!REQUEST_ID_SHAPE.test(id)) return undefined;
  return redactProviderText(id) === id ? id : undefined;
}

/** A Retry-After value: delta-seconds, or an HTTP-date.  Anything else is dropped.  PURE. */
export function safeRetryAfter(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  if (/^\d{1,7}(?:\.\d{1,3})?$/.test(v)) return v;
  if (/^[A-Za-z]{3}, \d{1,2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(v)) return v;
  return undefined;
}

/**
 * The provider's request id carried in an error BODY, when it has one at the top level
 * (Anthropic's `request_id`, the `id` of an OpenRouter or MiniMax envelope).  Only those two
 * top-level fields are read; the value must pass `safeProviderRequestId`.  PURE.
 */
export function providerRequestIdFromErrorBody(raw: string | undefined | null): string | undefined {
  const text = (raw ?? "").toString().trim();
  if (!/^[[{]/.test(text)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const first = (Array.isArray(parsed) ? parsed[0] : parsed) as { request_id?: unknown; id?: unknown } | null | undefined;
  if (!first || typeof first !== "object") return undefined;
  return safeProviderRequestId(first.request_id) ?? safeProviderRequestId(first.id);
}

/**
 * Sanitized, bounded provider diagnostic that rides alongside the friendly sentence, so the real
 * cause (status, provider code/type, upstream provider, wire model, provider message) survives
 * persistence and re-wrapping instead of being flattened into "key doesn't have access".
 * Returns "" when there is nothing to add.
 */
export function describeProviderErrorDetail(
  raw: string | undefined | null,
  /** `textLabel` names an unstructured text part: "body" (default, an HTTP response body) or
   *  "error" (a thrown error's own message, which is not a body). */
  opts: { status?: number; model?: string; textLabel?: "body" | "error" } = {}
): string {
  const text = (raw ?? "").toString().trim();
  const parts: string[] = [];
  if (opts.status !== undefined) parts.push(`HTTP ${opts.status}`);
  if (opts.model) parts.push(`model ${oneLine(opts.model, 120)}`);
  const structured = extractStructuredProviderError(text);
  if (structured) {
    if (structured.code !== undefined) parts.push(`code ${oneLine(String(structured.code), 60)}`);
    if (structured.status) parts.push(`type ${oneLine(structured.status, 60)}`);
    // OpenRouter nests the upstream provider and its raw body under error.metadata.
    try {
      const parsed = JSON.parse(text) as unknown;
      const first = (Array.isArray(parsed) ? parsed[0] : parsed) as { error?: { metadata?: { provider_name?: unknown; raw?: unknown; reasons?: unknown } } } | undefined;
      const meta = first?.error?.metadata;
      if (meta && typeof meta.provider_name === "string") parts.push(`upstream ${oneLine(meta.provider_name, 60)}`);
      if (meta && Array.isArray(meta.reasons) && meta.reasons.length > 0) parts.push(`reasons ${oneLine(meta.reasons.map(String).join(","), 120)}`);
      if (meta && meta.raw !== undefined && meta.raw !== null) {
        const rawMeta = typeof meta.raw === "string" ? meta.raw : JSON.stringify(meta.raw);
        parts.push(`upstream raw "${oneLine(rawMeta, 200)}"`);
      }
    } catch {
      // extractStructuredProviderError already proved the body parses; ignore anyway.
    }
    parts.push(`message "${oneLine(structured.message, DETAIL_MESSAGE_MAX)}"`);
  } else if (text) {
    parts.push(`${opts.textLabel ?? "body"} "${oneLine(text, DETAIL_RAW_MAX)}"`);
  }
  return parts.length > 0 ? `[provider detail: ${parts.join("; ")}]` : "";
}

const PROVIDER_DETAIL_OPEN = "[provider detail: ";

/**
 * Cap a provider detail for a NEW stored field at `max` characters (SPEC-INSPECT: 500 for an error
 * detail), the cut marker included.  A cut `[provider detail: ...` block is re-closed with `...]` so
 * it still reads as one closed block.  The text is redacted and flattened again first, so a value
 * read back from storage (written by an older writer) is safe too.  "" for nothing.  PURE.
 */
export function capProviderDetail(detail: string | undefined | null, max: number = PROVIDER_ERROR_DETAIL_MAX): string {
  const flat = flattenRedacted((detail ?? "").toString());
  if (flat.length <= max) return flat;
  const tail = flat.startsWith(PROVIDER_DETAIL_OPEN) ? "...]" : "...";
  return `${flat.slice(0, Math.max(0, max - tail.length))}${tail}`;
}

/**
 * `describeProviderErrorDetail` for a NEW stored audit field (ST-4692 Part W): the same block,
 * capped by `capProviderDetail` at PROVIDER_ERROR_DETAIL_MAX.  The per-part caps of
 * describeProviderErrorDetail add up to about 1,000 characters; the humanized sentences and Green's
 * existing `strategy_llm_failover.providerDetail` keep that longer bound on purpose, so this is a
 * separate function rather than a change to that one.  "" when there is nothing to describe.  PURE.
 */
export function boundedProviderErrorDetail(
  raw: string | undefined | null,
  opts: { status?: number; model?: string; textLabel?: "body" | "error" } = {}
): string {
  return capProviderDetail(describeProviderErrorDetail(raw, opts));
}

/** Matches text that is ALREADY a humanizeLlmError output ("<Provider label> error ...: ...") so a
 *  second pass (e.g. humanizeLlmTransportError re-wrapping an Error whose message was humanized at
 *  the throw site) returns it unchanged instead of stuttering "Gemini error: Gemini error: ...". */
/** A humanized message ends with the appended detail block; an unrelated raw body that merely mentions
 *  the marker does not match. */
const PROVIDER_DETAIL_SUFFIX = /\[provider detail: .*\]\s*$/s;
/** A provider detail block anywhere in a message (greedy: the block can quote JSON with `]`). */
const PROVIDER_DETAIL_BLOCK = /\[provider detail: .*\]/s;

/** The internal-error sentence's prefix (W7): also listed in ALREADY_HUMANIZED so a re-wrap never
 *  stutters. */
const INTERNAL_ERROR_PREFIX = "Internal error in the app (not a provider error): ";

const ALREADY_HUMANIZED =
  /^(?:OpenAI|Anthropic \(Claude\)|xAI \(Grok\)|Google \(Gemini\)|Mistral|DeepSeek|Moonshot AI \(Kimi\)|MiniMax|OpenRouter|the LLM) error\b|^(?:That model id isn't valid on |That model isn't available on your |Couldn't complete this model request\.|Your .+ key has reached its .*spending limit\.|.+ had no compatible endpoint for this request\.|Internal error in the app \(not a provider error\): )/;

/** Text of a network failure.  Undici reports EVERY network failure as `TypeError: fetch failed`
 *  (and a cut body as `TypeError: terminated`), so a TypeError with this text is an outage, never
 *  a programming error. */
const NETWORK_ERROR_TEXT = /fetch failed|\bterminated\b|network|socket|\bECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR|other side closed/i;
/** JS engine wording of a programming error (a TypeError / ReferenceError raised by our own code).
 *  No provider error body reads like this. */
const INTERNAL_ERROR_TEXT =
  /^(?:TypeError|ReferenceError|RangeError): |\b(?:is not a function|is not iterable|is not a constructor|Cannot read propert(?:y|ies) of (?:undefined|null)|Cannot destructure property)\b/;
const INTERNAL_ERROR_NAMES = new Set(["TypeError", "ReferenceError", "RangeError"]);

/** True for raw text that is a JavaScript programming error rather than a provider reply.  PURE. */
function looksLikeInternalErrorText(text: string): boolean {
  return !/^[[{]/.test(text) && INTERNAL_ERROR_TEXT.test(text) && !NETWORK_ERROR_TEXT.test(text);
}

/** True for a THROWN TypeError / ReferenceError / RangeError raised by our own code: no `cause`
 *  (undici attaches one to every network failure) and no network wording. */
function isInternalProgrammingError(error: unknown): boolean {
  const parts = errorParts(error);
  if (!parts?.name || !INTERNAL_ERROR_NAMES.has(parts.name)) return false;
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined && cause !== null) return false;
  return !NETWORK_ERROR_TEXT.test(parts.message ?? "");
}

/**
 * Convert a raw LLM error (and optional HTTP status) into a plain-English, actionable message.
 * Pass `status` explicitly when you have it (avoids mis-reading numbers in the body); pass `provider`
 * (internal id, e.g. "gemini") when the caller already knows it (more reliable than text sniffing).
 */
export function humanizeLlmError(raw: string | undefined | null, opts: { provider?: string; status?: number; model?: string } = {}): string {
  return humanizeLlmErrorWith(raw, opts);
}

/**
 * `humanizeLlmError` with a separate source for the appended detail block.  The sentence is chosen
 * from `raw`; the detail is built from `detail.source` (default `raw`).  humanizeLlmTransportError
 * passes the thrown error's message as `raw` and the message WITH its cause as the source, so the
 * cause (ENOTFOUND, UND_ERR_CONNECT_TIMEOUT...) survives without ever steering the branch choice.
 */
function humanizeLlmErrorWith(
  raw: string | undefined | null,
  opts: { provider?: string; status?: number; model?: string },
  /** `allowInternal: false` when the caller already knows the text is not ours (a thrown error
   *  that carries a cause, as every undici network failure does). */
  detail: { source?: string; textLabel?: "body" | "error"; allowInternal?: boolean } = {}
): string {
  const text = (raw ?? "").toString().trim();
  const provider = opts.provider ? providerLabel(opts.provider) : text ? providerFromText(text) : "the LLM";
  if (!text && opts.status === undefined) return `${provider} request failed for an unknown reason. Try again.`;
  if (ALREADY_HUMANIZED.test(text) || PROVIDER_DETAIL_SUFFIX.test(text)) return text;
  const s = text.toLowerCase();
  const has = (...needles: string[]) => needles.some((n) => s.includes(n));
  // Trust an explicit status; otherwise read a leading 3-digit HTTP code from the text.
  const status = opts.status ?? (() => {
    const m = s.match(/\b(?:failed with |status[: ]+|http |code[: ]+)?([45]\d\d)\b/);
    return m ? Number(m[1]) : undefined;
  })();
  // A JavaScript programming error is ours, not the provider's (W7): "OpenRouter error: r.text is
  // not a function" sent an operator to the provider for a bug in the app.  Never with a status,
  // whether the caller passed it or the text carries it: an HTTP reply is the provider's by
  // definition.  The chat screen passes no status and humanizes "openrouter 500: {...}", whose body
  // can quote JS wording ("Cannot read properties of undefined") from the provider's own crash.
  if (detail.allowInternal !== false && status === undefined && looksLikeInternalErrorText(text)) {
    return `${INTERNAL_ERROR_PREFIX}${oneLine(text, DETAIL_RAW_MAX)}`;
  }
  // Appended to the sentences below; two spaces between sentences.
  const detailText = describeProviderErrorDetail(detail.source ?? text, { status: opts.status, model: opts.model, textLabel: detail.textLabel });
  const withDetail = (message: string): string => (detailText ? `${message}  ${detailText}` : message);

  if (status === 401 || has("incorrect api key", "invalid_api_key", "invalid api key", "api key not valid", "unauthorized", "no auth credential", "authentication_error", "x-api-key"))
    return withDetail(`${provider} rejected the API key. Add or update the ${provider} key in Connections.`);

  // OpenRouter answers a spent per-key limit with 403 "Key limit exceeded (daily limit)...".  That is
  // money, not access: checked before the 403 branch so it is not reported as a model or region
  // problem (PagerDuty #811).
  if (provider === "OpenRouter" && has("key limit exceeded")) {
    const period = s.match(/key limit exceeded \((daily|weekly|monthly|total) limit\)/)?.[1];
    const limit = period ? `${period} spending limit` : "spending limit";
    const next = period && period !== "total" ? "Raise the key's limit in OpenRouter, or wait for it to reset." : "Raise the key's limit in OpenRouter.";
    return withDetail(`Your ${provider} key has reached its ${limit}.  ${next}`);
  }

  if (status === 403 || has("permission", "do not have access", "does not have access", "not allowed", "forbidden", "unsupported_country", "region"))
    return withDetail(`Your ${provider} key doesn't have access to this model or region.  Pick a different model, or check your ${provider} plan.`);

  // OpenRouter require_parameters 404 — the model exists; no endpoint advertised
  // every request field.  Never call that an account allowlist miss.
  const noEndpointRouting = has(
    "no endpoints found",
    "no endpoints available",
    "no endpoint found",
    "no available providers",
    "no provider available"
  );
  if (status === 404 && noEndpointRouting)
    return withDetail(`${provider} had no compatible endpoint for this request.  Try again, or choose a different model.`);

  // A true model_not_found is a bad slug, not an account-privacy miss.
  // A bare 404 is "couldn't complete", never "isn't available on your account".
  const modelMissingBody = has(
    "model not found",
    "does not exist",
    "no such model",
    "model_not_found",
    "unknown model",
    "do not have access",
    "does not have access",
    "no access to this model",
    "no access to the model"
  );
  if ((status === 404 || status === 403) && modelMissingBody)
    return withDetail(`That model id isn't valid on ${provider}.  Choose a different model in the picker.`);
  if (status === 404)
    return withDetail(`Couldn't complete this model request.  Try again, or choose a different model.`);

  if (status === 402 || status === 429 || has("rate limit", "rate_limit", "too many requests", "quota", "insufficient_quota", "billing", "credit balance", "out of credit", "payment required"))
    return withDetail(`Your ${provider} account hit a rate limit or is out of quota/credits. Wait and retry, or check ${provider} billing.`);

  // Anthropic's org/workspace-level "specified API usage limit" (distinct from a 429 rate limit —
  // this is an admin-configured spend cap) comes back as a 400 invalid_request_error, so it doesn't
  // match the 429/quota branch above and previously fell through to a raw-JSON dump.
  // W7: this branch, the network branch and the context-length branch keep the provider detail like
  // every status branch above, so the provider's own words survive into the stored reason.
  if (has("usage limit", "usage limits")) {
    const regainMatch = text.match(/regain access ((?:on )?[^."]+)/i);
    const when = regainMatch ? ` You'll regain access ${regainMatch[1].trim()}.` : "";
    return withDetail(`${provider} has hit its configured API usage limit for this account.${when} Raise the limit with your ${provider} plan/console, or wait for it to reset.`);
  }

  if ((status !== undefined && status >= 500) || has("overloaded", "service unavailable", "internal server error", "bad gateway", "gateway timeout"))
    return withDetail(`${provider} is temporarily unavailable (server error). Try again in a moment.`);

  if (has("timed out", "timeout", "aborted", "network error", "fetch failed", "econnreset", "enotfound", "socket hang up"))
    return withDetail(`Couldn't reach ${provider} (network or timeout). Check connectivity and try again.`);

  if (has("context length", "maximum context", "too many tokens", "token limit", "string too long"))
    return withDetail(`The request was too long for ${provider}'s context window. Shorten the input or pick a larger-context model.`);

  // Unrecognized but STRUCTURED (a provider JSON error envelope): surface the provider's own
  // message, status/code, and — critically — the `details` array when present, WITHOUT the 240-char
  // truncation below. Gemini's INVALID_ARGUMENT 400s are the motivating case: the generic message
  // ("Request contains an invalid argument.") is useless on its own, so when Google attaches a
  // details array (field violations etc.) it must survive into the persisted run summary/audit
  // instead of being sliced off.
  const structured = extractStructuredProviderError(text);
  if (structured) {
    const label = [
      typeof structured.code === "number" || typeof structured.code === "string" ? String(structured.code) : undefined,
      structured.status
    ]
      .filter(Boolean)
      .join(" ");
    // W7: the provider's message and details are redacted like every other stored provider text.
    let out = `${provider} error${label ? ` ${oneLine(label, 120)}` : ""}: ${oneLine(structured.message, PROVIDER_ERROR_DETAIL_MAX)}`;
    if (structured.details !== undefined) {
      let detailsJson: string;
      try {
        detailsJson = JSON.stringify(structured.details);
      } catch {
        detailsJson = String(structured.details);
      }
      // Generous (not unbounded) cap — big enough for any realistic google.rpc details array,
      // small enough to keep audit/notification rows sane.  Redacted before the cap.
      out += `; details: ${oneLine(detailsJson, 2000)}`;
    }
    return out;
  }

  // Unrecognized — surface the raw provider text (single-line, HTML stripped, redacted, capped)
  // rather than hide it.
  return text ? `${provider} error: ${oneLine(text, 240)}` : `${provider} request failed (HTTP ${status}).`;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error === undefined || error === null) return "";
  return errorParts(error)?.message ?? String(error);
}

function isTimeoutLike(raw: string): boolean {
  return /\b(timeout|timed out|aborted|aborterror)\b/i.test(raw);
}

/**
 * True when a thrown error is OUR OWN wall clock (the soft timer, the hard cap, a caller's abort),
 * never a provider reply that merely mentions a timeout (W7).
 * - A TimeoutError / AbortError is always ours.
 * - A message humanized at the throw site from an HTTP reply (ALREADY_HUMANIZED, or ending in a
 *   provider detail block) is the provider's: an upstream "Gateway Timeout" (HTTP 504) or an
 *   "aborted" inside the provider's text used to be reported as "timed out after Ns", which sent an
 *   operator to tune STRATEGY_LLM_REASONING_TIMEOUT_MS instead of looking at the provider.
 * - Otherwise the message's own words decide, with any detail block and "gateway timeout" removed.
 *   Only the bare message is read, never the cause: undici's own "Connect Timeout Error" (a 10s
 *   connect timer) is a network failure, not the step's wall clock.
 */
function isOwnWallClockTimeout(error: unknown, raw: string): boolean {
  const name = errorParts(error)?.name;
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (ALREADY_HUMANIZED.test(raw) || PROVIDER_DETAIL_SUFFIX.test(raw)) return false;
  return isTimeoutLike(raw.replace(PROVIDER_DETAIL_BLOCK, " ").replace(/gateway[\s_-]*time-?\s?out/gi, " "));
}

export function humanizeLlmTransportError(
  error: unknown,
  opts: { provider?: string; model?: string; stepLabel?: string; timeoutMs?: number } = {}
): string {
  const provider = providerLabel(opts.provider);
  let model = opts.model?.trim();
  if (model && model.includes("/")) {
    model = model.split("/").pop();
  }
  const modelPart = model ? ` ${model}` : "";
  const step = opts.stepLabel?.trim() || "LLM request";
  const raw = errorText(error);

  // W7: a TypeError / ReferenceError / RangeError raised by our own code is an internal error.
  if (isInternalProgrammingError(error)) {
    const name = errorParts(error)?.name ?? "Error";
    return `${step} failed using ${provider}${modelPart}: ${INTERNAL_ERROR_PREFIX}${oneLine(`${name}: ${raw}`, DETAIL_RAW_MAX)}`;
  }

  if (isOwnWallClockTimeout(error, raw)) {
    const timeoutPart = opts.timeoutMs && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? ` after ${Math.round(opts.timeoutMs / 1000)}s` : "";
    return `${step} timed out${timeoutPart} using ${provider}${modelPart}. Lower reasoning effort, choose a faster model, or retry.`;
  }

  // The sentence is chosen from the bare message (unchanged); the detail block is built from the
  // message plus its cause, so "fetch failed" keeps the reason undici gave (W7).
  const cause = errorCauseText(error);
  return `${step} failed using ${provider}${modelPart}: ${humanizeLlmErrorWith(
    raw,
    { provider: opts.provider, model: opts.model },
    { source: `${raw}${cause}`, textLabel: "error", allowInternal: cause === "" }
  )}`;
}
