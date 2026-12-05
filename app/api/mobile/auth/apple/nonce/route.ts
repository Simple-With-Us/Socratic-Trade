import { NextResponse } from "next/server";
import { issueAppleSignInNonce } from "@/lib/auth/apple-signin-nonce";
import { enforceRateLimit, RATE_LIMITS, trustedCloudflareClientIp } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET — one-time nonce for native Sign in with Apple (verified in identity token). */
export async function GET(request: Request) {
  // The limiter key is the client address only when it parses as one IP (and, under the origin
  // lock, only when the proxy vouched for it). Anything else shares the fallback bucket, so a
  // caller that rotates junk in the header cannot mint a fresh bucket per request.
  const clientIp = trustedCloudflareClientIp(request) ?? "unknown-ip";
  const limited = enforceRateLimit(clientIp, "mobile/auth/apple/nonce", RATE_LIMITS.oauth);
  if (limited) return limited;
  return NextResponse.json({ nonce: issueAppleSignInNonce() });
}
