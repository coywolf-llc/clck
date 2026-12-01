import type { UserRow } from "../db/types";
import { releaseAttempt, reserveAttempt, resetFailedAttempts } from "../db/users";

/**
 * Login protection without IP addresses (spec section 9): lock an account for 15 minutes
 * after 5 failed password or second-factor attempts. Passkey sign-in is never locked.
 *
 * Each attempt is reserved in one atomic statement before the secret is checked, so
 * requests in parallel cannot get more than 5 checks. A failed attempt keeps its
 * reservation. The fifth reservation locks the account.
 */
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MS = 15 * 60 * 1000;

/** A user ID that no user has. A reservation for it runs the same statement and changes nothing. */
export const NO_USER_ID = 0;

export function isLocked(user: Pick<UserRow, "locked_until">, now = Date.now()): boolean {
  return user.locked_until !== null && user.locked_until > now;
}

/** True when the attempt may be checked. False when the account is locked. */
export async function reserve(db: D1Database, userId: number, now = Date.now()): Promise<boolean> {
  return (await reserveAttempt(db, userId, MAX_FAILED_ATTEMPTS, now, now + LOCK_MS)) !== null;
}

/** Gives back the attempt of a correct password that still needs the second factor. */
export function release(db: D1Database, userId: number): Promise<void> {
  return releaseAttempt(db, userId);
}

export function recordSuccess(db: D1Database, userId: number): Promise<void> {
  return resetFailedAttempts(db, userId);
}
