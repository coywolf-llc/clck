import { all, run, stmt } from "./query";
import type { SessionRow, UserRow } from "./types";

export async function insertSession(
  db: D1Database,
  idHash: string,
  userId: number,
  now: number,
  expiresAt: number,
  uaSummary: string | null,
): Promise<void> {
  await run(
    db,
    "INSERT INTO sessions (id_hash, user_id, created_at, expires_at, ua_summary) VALUES (?, ?, ?, ?, ?)",
    idHash,
    userId,
    now,
    expiresAt,
    uaSummary,
  );
}

export type SessionWithUser = SessionRow & { user: UserRow };

/** A row of `sessionStatement()`: the session with the columns of its user. */
export type SessionUserRow = SessionRow & {
  u_email: string;
  u_webauthn_user_id: string;
  u_password_hash: string | null;
  u_role: UserRow["role"];
  u_failed_attempts: number;
  u_locked_until: number | null;
  u_created_at: number;
  u_confirm_delete: 0 | 1;
};

/**
 * The read of a session that has not expired at `now`, with its user. A statement, so a
 * request can send it in one `db.batch()` with its next read (`sessionDomainAccess()` in
 * src/auth/access.ts).
 */
export function sessionStatement(db: D1Database, idHash: string, now: number): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.*, u.email AS u_email, u.webauthn_user_id AS u_webauthn_user_id,
       u.password_hash AS u_password_hash, u.role AS u_role,
       u.failed_attempts AS u_failed_attempts, u.locked_until AS u_locked_until,
       u.created_at AS u_created_at, u.confirm_delete AS u_confirm_delete
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = ? AND s.expires_at > ?`,
    idHash,
    now,
  );
}

/** The session of a row of `sessionStatement()`, or null without a row. */
export function sessionOfRow(row: SessionUserRow | null | undefined): SessionWithUser | null {
  if (!row) return null;
  return {
    id_hash: row.id_hash,
    user_id: row.user_id,
    created_at: row.created_at,
    expires_at: row.expires_at,
    ua_summary: row.ua_summary,
    user: {
      id: row.user_id,
      email: row.u_email,
      webauthn_user_id: row.u_webauthn_user_id,
      password_hash: row.u_password_hash,
      role: row.u_role,
      failed_attempts: row.u_failed_attempts,
      locked_until: row.u_locked_until,
      created_at: row.u_created_at,
      confirm_delete: row.u_confirm_delete,
    },
  };
}

export async function findSession(
  db: D1Database,
  idHash: string,
  now: number,
): Promise<SessionWithUser | null> {
  return sessionOfRow(await sessionStatement(db, idHash, now).first<SessionUserRow>());
}

export async function deleteSession(db: D1Database, idHash: string): Promise<void> {
  await run(db, "DELETE FROM sessions WHERE id_hash = ?", idHash);
}

export async function deleteUserSession(
  db: D1Database,
  userId: number,
  idHash: string,
): Promise<boolean> {
  const r = await run(db, "DELETE FROM sessions WHERE user_id = ? AND id_hash = ?", userId, idHash);
  return r.meta.changes === 1;
}

/** Deletes every session of the user except one (the current session). */
export async function deleteOtherSessions(
  db: D1Database,
  userId: number,
  keepIdHash: string,
): Promise<void> {
  await run(db, "DELETE FROM sessions WHERE user_id = ? AND id_hash <> ?", userId, keepIdHash);
}

/** Expired sessions. The daily job deletes them (src/cron/housekeeping.ts). */
export function deleteExpiredSessions(db: D1Database, now: number): D1PreparedStatement {
  return stmt(db, "DELETE FROM sessions WHERE expires_at <= ?", now);
}

export function listUserSessions(
  db: D1Database,
  userId: number,
  now: number,
): Promise<SessionRow[]> {
  return all<SessionRow>(
    db,
    "SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC",
    userId,
    now,
  );
}
