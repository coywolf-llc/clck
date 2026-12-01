import { stmt } from "./query";

/** A BLOB value from D1 as bytes. */
function bytesOf(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  return null;
}

/**
 * The salt of day `day`, in one batch (docs/plan-phase-2.md, "Redirect path", Q46):
 *
 * 1. Delete the salts of older days. A salt is only deleted when it is older than `day`,
 *    so a late click of an older day cannot delete the salt of a newer day.
 * 2. Store `newSalt` for `day`, only when no salt of `day` or a later day exists. So a day
 *    has one salt, also when two isolates ask at the same moment, and a late click never
 *    makes a second salt for a day that is over.
 * 3. Read the salt of `day`.
 *
 * Null when `day` has no salt (a newer day has one). Then the click gets no hash.
 * `salts` is not a domain table: one salt for the whole install and day.
 */
export async function daySalt(
  db: D1Database,
  day: number,
  newSalt: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const results = await db.batch<{ salt: unknown }>([
    stmt(db, "DELETE FROM salts WHERE day < ?1", day),
    stmt(
      db,
      `INSERT INTO salts (day, salt)
       SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM salts WHERE day >= ?1)`,
      day,
      newSalt,
    ),
    stmt(db, "SELECT salt FROM salts WHERE day = ?1", day),
  ]);
  const row = results[2]?.results[0];
  return row ? bytesOf(row.salt) : null;
}

/** Deletes the salts of days before `today`. The daily job runs it for a day with no clicks. */
export function deleteOldSalts(db: D1Database, today: number): D1PreparedStatement {
  return stmt(db, "DELETE FROM salts WHERE day < ?1", today);
}
