// model-rotation-failure-streak.ts — "this set member keeps failing" (ST-4692 review, lead
// decision D5; findings sets-runtime-7 and ui-copy-intent-x1).
//
// The Model Set draw favours a member with thin history so a new model gets used.  A member that
// never ANSWERS never builds history (a failed call writes no decision), so without this it would
// stay "thin" and be favoured on every run, burning one timeout per run before failover saves it.
//
// This module keeps an in-process count of consecutive failed calls per user, seat and model.  The
// draw (./model-rotation) reads it: while a member's streak is 2 or more and its last failure is
// under six hours old, the member's weight is capped at 1 (no thin-history favour) and the pick
// audit says so.  One answer clears the streak.
//
// In-process on purpose: it is a hint for the draw, never a record.  A restart forgets it, and the
// only cost of forgetting is one more favoured attempt.  The durable signal for a failing model is
// still the rate-limit cooldown (./model-rate-limit-cooldown) and the usage rows.
//
// Identity is the model's OWN id (./model-own-id), per lead decision D4: a custom sibling of a
// catalog model is its own member with its own streak.  Pass a model id or a stored set entry; the
// hand-typed marker is dropped here.
//
// Exports exactly the four functions below.  ./red-team calls the first two for Red; ./strategy
// calls them for Green.  No database, no fetch, no credentials.

import { ownModelId } from "./model-own-id";

type RotationFailureStreakInput = { userId: string; seat: "green" | "red"; model: string };

type StreakEntry = { count: number; lastFailureAtMs: number };

/** A streak older than this no longer counts: the model may well have recovered. */
const STREAK_TTL_MS = 6 * 60 * 60 * 1000;
/** Hard bound on tracked (user, seat, model) keys so a long-lived process cannot grow without limit. */
const MAX_TRACKED_KEYS = 5_000;
/** Same literal as HAND_TYPED_SET_MEMBER_PREFIX (./model-rotation-selection); repeated to keep this module import-light. */
const HAND_TYPED_PREFIX = "custom:";

/**
 * Pinned on `globalThis` so every copy of this module in a Next.js bundle shares ONE map: the draw
 * (./model-rotation) and the failure recorders (./strategy, ./red-team) can sit in different route
 * chunks, and a module-local map per copy would let the draw read a streak the recorder never
 * wrote to.
 */
declare global {
  // eslint-disable-next-line no-var
  var __st4692RotationFailureStreaks: Map<string, StreakEntry> | undefined;
}
const streaks: Map<string, StreakEntry> = (globalThis.__st4692RotationFailureStreaks ??= new Map());

function streakKey(input: RotationFailureStreakInput): string | null {
  const userId = typeof input.userId === "string" ? input.userId.trim() : "";
  if (!userId) return null;
  let model = typeof input.model === "string" ? input.model.trim() : "";
  while (model.startsWith(HAND_TYPED_PREFIX)) model = model.slice(HAND_TYPED_PREFIX.length).trim();
  const own = ownModelId(model);
  if (!own) return null;
  return `${userId}\u0000${input.seat}\u0000${own}`;
}

function isLive(entry: StreakEntry, nowMs: number): boolean {
  return nowMs - entry.lastFailureAtMs < STREAK_TTL_MS;
}

function prune(nowMs: number): void {
  for (const [key, entry] of streaks) {
    if (!isLive(entry, nowMs)) streaks.delete(key);
  }
  // Still over the bound after dropping expired entries: drop the oldest (Map keeps insertion order).
  for (const key of streaks.keys()) {
    if (streaks.size <= MAX_TRACKED_KEYS) break;
    streaks.delete(key);
  }
}

/**
 * One failed call by a set member: an error, a timeout, or a reply with no usable content.  Call it
 * once per failed attempt, not once per retry inside one attempt.  A blank user or model is ignored.
 */
export function noteRotationMemberFailure(input: RotationFailureStreakInput): void {
  const key = streakKey(input);
  if (!key) return;
  const nowMs = Date.now();
  const existing = streaks.get(key);
  const count = existing && isLive(existing, nowMs) ? existing.count + 1 : 1;
  // Re-insert so the Map's insertion order is "least recently failed first" for the size bound.
  streaks.delete(key);
  streaks.set(key, { count, lastFailureAtMs: nowMs });
  if (streaks.size > MAX_TRACKED_KEYS) prune(nowMs);
}

/** The member answered with usable content: its streak is over. */
export function noteRotationMemberAnswer(input: RotationFailureStreakInput): void {
  const key = streakKey(input);
  if (key) streaks.delete(key);
}

/**
 * Consecutive failed calls by this member with no answer in between, or 0 when there are none or
 * when the last failure is six hours old or more.  The draw demotes a member at 2 or more.
 */
export function rotationMemberFailureStreak(input: RotationFailureStreakInput): number {
  const key = streakKey(input);
  if (!key) return 0;
  const entry = streaks.get(key);
  if (!entry) return 0;
  if (!isLive(entry, Date.now())) {
    streaks.delete(key);
    return 0;
  }
  return entry.count;
}

/** Test hook: forget every streak.  Never called by production code. */
export function resetRotationFailureStreaksForTests(): void {
  streaks.clear();
}
