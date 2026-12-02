/** A deterministic audit records a rule result, not necessarily the final order decision.
 * The current and historical no-position rule is an actual drop. Older stored payloads
 * do not distinguish the other hard drops from advisory flags, so use a neutral label.
 */
export function bearRiskEventTitle(reason: unknown): string {
  return reason === "No existing long position to sell"
    ? "Dropped by Bear Risk Check"
    : "Rule-based Bear Risk Check";
}
