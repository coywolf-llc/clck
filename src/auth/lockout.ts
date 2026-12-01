import type { UserRow } from "../db/types";
import { recordFailedAttempt, resetFailedAttempts } from "../db/users";

/**
 * Login protection without IP addresses (spec section 9): lock an account for 15 minutes
 * after 5 failed password or second-factor attempts. Passkey sign-in is never locked.
 */
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MS = 15 * 60 * 1000;

export function isLocked(user: Pick<UserRow, "locked_until">, now = Date.now()): boolean {
  return user.locked_until !== null && user.locked_until > now;
}

export function recordFailure(db: D1Database, userId: number, now = Date.now()): Promise<void> {
  return recordFailedAttempt(db, userId, MAX_FAILED_ATTEMPTS, now + LOCK_MS);
}

export function recordSuccess(db: D1Database, userId: number): Promise<void> {
  return resetFailedAttempts(db, userId);
}
