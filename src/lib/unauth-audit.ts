// ST-4727 BA-04: aggregate ceiling on unauthenticated rejection audit rows.
//
// Claimed client IPs rotate freely, so per-IP audit buckets bound a flood only at
// (per-IP cap x identities) — effectively unbounded for the largest table in the app.
// The budget here is keyed per audit kind and is the actual bound. When it is spent the
// caller still answers its proper rejection status; only the audit row is skipped, so
// one flood can neither grow the ledger without bound nor silence another caller's
// rejection response. Mirrors the TradingView route's auditRejectionWithinBudget.
import { audit } from "@/lib/db";
import { rateLimit, type RateLimitOptions } from "@/lib/rate-limit";

export function auditRejectionWithinBudget(kind: string, details: Record<string, unknown>, limits: RateLimitOptions): boolean {
  if (!rateLimit(`global:${kind}`, limits).allowed) return false;
  try {
    audit(kind, details);
    return true;
  } catch {
    // A failed audit write must not abort the caller's rejection response: the promised
    // 401 still goes out, only the row is lost. (review, ST-4727)
    return false;
  }
}
