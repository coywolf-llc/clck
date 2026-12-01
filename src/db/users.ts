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
 * Counts a failed password or second-factor attempt. The fifth failure locks the account
 * until `lockUntil` and starts the count again.
 */
export async function recordFailedAttempt(
  db: D1Database,
  userId: number,
  maxAttempts: number,
  lockUntil: number,
): Promise<void> {
  await run(
    db,
    `UPDATE users SET
       locked_until = CASE WHEN failed_attempts + 1 >= ?1 THEN ?2 ELSE locked_until END,
       failed_attempts = CASE WHEN failed_attempts + 1 >= ?1 THEN 0 ELSE failed_attempts + 1 END
     WHERE id = ?3`,
    maxAttempts,
    lockUntil,
    userId,
  );
}

export async function resetFailedAttempts(db: D1Database, userId: number): Promise<void> {
  await run(db, "UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?", userId);
}
