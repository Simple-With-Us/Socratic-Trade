/** Runtime guards for JSON-shaped values that arrive from outside the type system (a provider
 *  response, a request body, a stored JSON column).  Each field read through them is `unknown`
 *  and has to be checked before it is used, instead of trusting a type assertion (ST-4692 Kody
 *  review: no unchecked casts of outside data).  Pure; safe to import from client code. */

/** True for a non-null, non-array object.  Narrows to a record whose every field is `unknown`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` when it is a record (`isRecord`), otherwise an empty record, so a nested optional
 *  object can be read field by field without a cast: every field of a non-object reads as absent. */
export function recordOrEmpty(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
