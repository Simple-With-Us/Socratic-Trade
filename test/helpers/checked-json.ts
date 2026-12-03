/**
 * Checked reads for tests (ST-4692 Kody review: parsed JSON and possibly-missing values are never
 * trusted through a cast or a non-null assertion).  Each helper either returns a properly typed
 * value or throws an error that says what was wrong, so a failing test points at the cause.
 */
import type { z } from "zod";

/** Parse `text` as JSON and check it against `schema`.  Use a loose or strict object schema for
 *  anything a test later compares whole with `toEqual`, so an extra key is not silently stripped. */
export function parseJsonWith<T>(schema: z.ZodType<T>, text: string, what = "JSON text"): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${what} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${what} does not have the expected shape: ${parsed.error.message}`);
  return parsed.data;
}

/** `value`, or an error naming `what` when it is null or undefined (instead of `value!`). */
export function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
}
