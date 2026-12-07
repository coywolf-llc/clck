import { first, run } from "./query";
import type { UserRow } from "./types";

export function findUserById(db: D1Database, id: number): Promise<UserRow | null> {
  return first<UserRow>(db, "SELECT * FROM users WHERE id = ?", id);
}

export function findUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return first<UserRow>(db, "SELECT * FROM users WHERE email = ?", email.trim().toLowerCase());
}

export function findUserByWebAuthnId(
  db: D1Database,
  webauthnUserId: string,
): Promise<UserRow | null> {
  return first<UserRow>(db, "SELECT * FROM users WHERE webauthn_user_id = ?", webauthnUserId);
}

export async function hasAnyUser(db: D1Database): Promise<boolean> {
  return (await first<{ one: number }>(db, "SELECT 1 AS one FROM users LIMIT 1")) !== null;
}

export async function setPasswordHash(
  db: D1Database,
  userId: number,
  hash: string | null,
): Promise<void> {
  await run(db, "UPDATE users SET password_hash = ? WHERE id = ?", hash, userId);
}

/**
 * The user's choice to be asked before links are deleted (`users.confirm_delete`). Only the
 * row of the signed-in user: the ID comes from the session.
 */
export async function setConfirmDelete(db: D1Database, userId: number, on: boolean): Promise<void> {
  await run(db, "UPDATE users SET confirm_delete = ? WHERE id = ?", on ? 1 : 0, userId);
}

/**
 * Reserves one sign-in attempt before the password or the code is checked, in one
 * statement, so that requests in parallel cannot all be checked. Returns the count, or
 * null when the account is locked (no attempt is left). The reservation that reaches
 * `maxAttempts` locks the account until `lockUntil`. An expired lock starts the count again.
 */
export async function reserveAttempt(
  db: D1Database,
  userId: number,
  maxAttempts: number,
  now: number,
  lockUntil: number,
): Promise<number | null> {
  const row = await first<{ failed_attempts: number }>(
    db,
    `UPDATE users SET
       locked_until = CASE
         WHEN (CASE WHEN locked_until IS NULL AND failed_attempts < ?1 THEN failed_attempts ELSE 0 END) + 1 >= ?1
         THEN ?2 ELSE NULL END,
       failed_attempts =
         (CASE WHEN locked_until IS NULL AND failed_attempts < ?1 THEN failed_attempts ELSE 0 END) + 1
     WHERE id = ?3 AND (locked_until IS NULL OR locked_until <= ?4)
     RETURNING failed_attempts`,
    maxAttempts,
    lockUntil,
    userId,
    now,
  );
  return row ? row.failed_attempts : null;
}

/**
 * Gives back a reserved attempt that did not fail (a correct password that still needs
 * the second factor). It also removes a lock that only this reservation made.
 */
export async function releaseAttempt(db: D1Database, userId: number): Promise<void> {
  await run(
    db,
    `UPDATE users SET failed_attempts = MAX(failed_attempts - 1, 0), locked_until = NULL
     WHERE id = ? AND failed_attempts > 0`,
    userId,
  );
}

export async function resetFailedAttempts(db: D1Database, userId: number): Promise<void> {
  await run(db, "UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?", userId);
}
