import { first, run } from "./query";
import type { TotpRow } from "./types";

export function findTotp(db: D1Database, userId: number): Promise<TotpRow | null> {
  return first<TotpRow>(db, "SELECT * FROM totp WHERE user_id = ?", userId);
}

/** Saves a secret that is not confirmed yet. A confirmed secret is not replaced. */
export async function savePendingTotp(
  db: D1Database,
  userId: number,
  secretEncrypted: string,
): Promise<boolean> {
  const r = await run(
    db,
    `INSERT INTO totp (user_id, secret_encrypted) VALUES (?, ?)
     ON CONFLICT (user_id) DO UPDATE SET secret_encrypted = excluded.secret_encrypted,
       last_used_step = NULL
     WHERE totp.confirmed_at IS NULL`,
    userId,
    secretEncrypted,
  );
  return r.meta.changes === 1;
}

/**
 * Records that a code of `step` was used. Fails (returns false) when a code of this or a
 * later step was used already, so the same code cannot work two times, even in two
 * requests at the same time.
 */
export async function useTotpStep(
  db: D1Database,
  userId: number,
  step: number,
  confirmAt: number | null,
): Promise<boolean> {
  const r = await run(
    db,
    `UPDATE totp SET last_used_step = ?, confirmed_at = COALESCE(confirmed_at, ?)
     WHERE user_id = ? AND (last_used_step IS NULL OR last_used_step < ?)`,
    step,
    confirmAt,
    userId,
    step,
  );
  return r.meta.changes === 1;
}

export async function deleteTotp(db: D1Database, userId: number): Promise<void> {
  await run(db, "DELETE FROM totp WHERE user_id = ?", userId);
}
