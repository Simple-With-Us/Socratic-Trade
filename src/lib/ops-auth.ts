import { timingSafeEqual } from "crypto";

function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header?.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

function tokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Accepted env secret for `/api/ops/*` and the operator projection on `/api/health`.
 * `OPS_DIAGNOSTIC_TOKEN` is required.  `ADMIN_REINDEX_TOKEN` is a different admin
 * gate and is never an ops fallback — even in non-production, even when the two
 * values happen to match.  Do not mint a second token if both envs already share
 * one value; just keep using `OPS_DIAGNOSTIC_TOKEN`.
 */
export function opsDiagnosticSecrets(): string[] {
  const ops = process.env.OPS_DIAGNOSTIC_TOKEN?.trim();
  return ops ? [ops] : [];
}

/** True when this process has a usable ops diagnostic token.  Production must. */
export function opsDiagnosticTokenConfigured(): boolean {
  return opsDiagnosticSecrets().length > 0;
}

/**
 * Accepted env secrets for the READ-ONLY ops routes (ST-4692): `OPS_READ_TOKEN` when it is set,
 * and `OPS_DIAGNOSTIC_TOKEN` (the diagnostic token can always read).  `ADMIN_REINDEX_TOKEN` is
 * never accepted here either.  Deliberately separate from `opsDiagnosticSecrets()`: that list
 * gates the control routes (account-control, hwm/recompute, fill-reconcile) and the operator view
 * of `/api/health`, and the read token must never reach any of them.  Nothing in the app creates
 * or stores a read token; the owner may add `OPS_READ_TOKEN` to Infisical, and until then agents
 * use `OPS_DIAGNOSTIC_TOKEN`.
 */
export function opsReadSecrets(): string[] {
  const read = process.env.OPS_READ_TOKEN?.trim();
  const secrets = read ? [read] : [];
  for (const ops of opsDiagnosticSecrets()) {
    if (!secrets.includes(ops)) secrets.push(ops);
  }
  return secrets;
}

/** The token a caller presented: `x-ops-token`, legacy `x-admin-token`, or a bearer header. */
function presentedOpsToken(request: Request): string | null {
  return (
    request.headers.get("x-ops-token")?.trim() ||
    request.headers.get("x-admin-token")?.trim() ||
    readBearerToken(request)
  );
}

/** Constant-time match of `provided` against every secret (no early exit on the first match). */
function matchesAnySecret(provided: string, secrets: string[]): boolean {
  let matched = false;
  for (const secret of secrets) {
    if (tokensMatch(provided, secret)) matched = true;
  }
  return matched;
}

/**
 * Gate for `/api/ops/*` — token-only, no session. Accepts `x-ops-token`, legacy
 * `x-admin-token`, or `Authorization: Bearer <token>`. Uses constant-time compare.
 * This is the ONLY check on the control routes; it accepts `OPS_DIAGNOSTIC_TOKEN` alone.
 */
export function authorizeOpsRequest(request: Request): boolean {
  const secrets = opsDiagnosticSecrets();
  if (secrets.length === 0) return false;
  const provided = presentedOpsToken(request);
  if (!provided) return false;
  return matchesAnySecret(provided, secrets);
}

/**
 * Gate for the read-only ops GET routes (snapshot, performance, runs, llm-errors, model-stats,
 * llm-stats).  Same headers and the same constant-time compare as `authorizeOpsRequest`; passes
 * when the presented token equals `OPS_READ_TOKEN` (when set) or `OPS_DIAGNOSTIC_TOKEN`.  Fails
 * closed when neither is set.  Never use it on a route that changes state.
 */
export function authorizeOpsReadRequest(request: Request): boolean {
  const secrets = opsReadSecrets();
  if (secrets.length === 0) return false;
  const provided = presentedOpsToken(request);
  if (!provided) return false;
  return matchesAnySecret(provided, secrets);
}
