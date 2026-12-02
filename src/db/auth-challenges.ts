import { first, run, stmt } from "./query";
import type { ChallengeKind, ChallengeRow } from "./types";

export async function insertChallenge(
  db: D1Database,
  row: Omit<ChallengeRow, "created_at"> & { created_at: number },
): Promise<void> {
  await run(
    db,
    `INSERT INTO auth_challenges (id_hash, kind, user_id, challenge, data, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    row.id_hash,
    row.kind,
    row.user_id,
    row.challenge,
    row.data,
    row.created_at,
    row.expires_at,
  );
}

/**
 * Expired challenges. Every read checks `expires_at`, so an expired row works for nothing.
 * The daily job deletes them (src/cron/housekeeping.ts).
 */
export function deleteExpiredChallenges(db: D1Database, now: number): D1PreparedStatement {
  return stmt(db, "DELETE FROM auth_challenges WHERE expires_at <= ?", now);
}

/** Deletes and returns a challenge that is not expired. A challenge works one time. */
export function takeChallenge(
  db: D1Database,
  idHash: string,
  kind: ChallengeKind,
  now: number,
): Promise<ChallengeRow | null> {
  return first<ChallengeRow>(
    db,
    "DELETE FROM auth_challenges WHERE id_hash = ? AND kind = ? AND expires_at > ? RETURNING *",
    idHash,
    kind,
    now,
  );
}

/** Reads a challenge without using it (the second-factor step allows retries). */
export function peekChallenge(
  db: D1Database,
  idHash: string,
  kind: ChallengeKind,
  now: number,
): Promise<ChallengeRow | null> {
  return first<ChallengeRow>(
    db,
    "SELECT * FROM auth_challenges WHERE id_hash = ? AND kind = ? AND expires_at > ?",
    idHash,
    kind,
    now,
  );
}

export async function deleteChallenge(db: D1Database, idHash: string): Promise<void> {
  await run(db, "DELETE FROM auth_challenges WHERE id_hash = ?", idHash);
}
