import { all, first, run, stmt } from "./query";

export interface TrustedBrowserRow {
  id_hash: string;
  user_id: number;
  created_at: number;
  expires_at: number;
  ua_summary: string | null;
}

export async function insertTrustedBrowser(db: D1Database, row: TrustedBrowserRow): Promise<void> {
  await run(
    db,
    "INSERT INTO trusted_browsers (id_hash, user_id, created_at, expires_at, ua_summary) VALUES (?, ?, ?, ?, ?)",
    row.id_hash,
    row.user_id,
    row.created_at,
    row.expires_at,
    row.ua_summary,
  );
}

/**
 * Expired trusted browsers. Every read checks `expires_at`. The daily job deletes them
 * (src/cron/housekeeping.ts).
 */
export function deleteExpiredTrustedBrowsers(db: D1Database, now: number): D1PreparedStatement {
  return stmt(db, "DELETE FROM trusted_browsers WHERE expires_at <= ?", now);
}

export function findTrustedBrowser(
  db: D1Database,
  idHash: string,
  userId: number,
  now: number,
): Promise<TrustedBrowserRow | null> {
  return first<TrustedBrowserRow>(
    db,
    "SELECT * FROM trusted_browsers WHERE id_hash = ? AND user_id = ? AND expires_at > ?",
    idHash,
    userId,
    now,
  );
}

export function listTrustedBrowsers(
  db: D1Database,
  userId: number,
  now: number,
): Promise<TrustedBrowserRow[]> {
  return all<TrustedBrowserRow>(
    db,
    "SELECT * FROM trusted_browsers WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC",
    userId,
    now,
  );
}

export async function deleteTrustedBrowser(
  db: D1Database,
  userId: number,
  idHash: string,
): Promise<boolean> {
  const r = await run(
    db,
    "DELETE FROM trusted_browsers WHERE user_id = ? AND id_hash = ?",
    userId,
    idHash,
  );
  return r.meta.changes === 1;
}

export async function deleteAllTrustedBrowsers(db: D1Database, userId: number): Promise<void> {
  await run(db, "DELETE FROM trusted_browsers WHERE user_id = ?", userId);
}
