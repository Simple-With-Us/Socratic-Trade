// ST-4724 review: the access-denied reason codes live in one framework-free
// module that both middleware.ts (which writes them into the redirect) and
// this folder's page (which parses them back out) import, so a rename or an
// addition cannot drift between the two. Keep this file free of React and
// next/* imports: middleware.ts is edge-bundled.
import { z } from "zod";

/** The reasons middleware can put in /access-denied's query string. */
export const ACCESS_DENIED_REASONS = {
  /** Signed in and allowlisted, but the admin gate refused. */
  notAdmin: "not-admin",
  /** Signed in, but the address is not on the allowlist. */
  notAllowlisted: "not-allowlisted"
} as const;

export type AccessDeniedReason = (typeof ACCESS_DENIED_REASONS)[keyof typeof ACCESS_DENIED_REASONS];

export const AccessDeniedReasonSchema = z.enum([
  ACCESS_DENIED_REASONS.notAdmin,
  ACCESS_DENIED_REASONS.notAllowlisted
]);

/** The redirect target middleware sends a signed-in visitor to. */
export function accessDeniedPath(reason: AccessDeniedReason): string {
  return `/access-denied?reason=${reason}`;
}
