/**
 * Inbound POST /api/connected-accounts body.  The route reads `broker` (and every other
 * field) from the parsed value only, so an unvalidated request body never reaches the
 * broker branches or Prisma.  Domain checks (broker allowlist, per-broker credential
 * rules) still run after this parse.  The Zod error is never returned or logged, so a
 * submitted apiKey or apiSecret value cannot leak into the 400 envelope.
 *
 * Lives here, not in `app/api/connected-accounts/route.ts`, because Next.js route
 * modules may only export HTTP handlers and a fixed set of config keys.
 */
import "server-only";
import { z } from "zod";

export const ConnectedAccountSchema = z.object({
  id: z.string().optional(),
  broker: z.string().optional(),
  environment: z.string().optional(),
  accountNumber: z.string().optional(),
  label: z.string().optional(),
  taxationType: z.string().optional(),
  apiKey: z.string().optional(),
  apiSecret: z.string().optional(),
  baseUrl: z.string().optional(),
  isActive: z.boolean().optional()
});
