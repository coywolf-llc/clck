import { first, run, stmt } from "./query";

/** Statements that replace all recovery codes of a user (old codes stop working). */
export function replaceRecoveryCodes(
  db: D1Database,
  userSelector: { userId: number } | { webauthnUserId: string },
  hashes: string[],
): D1PreparedStatement[] {
  const userSql =
    "userId" in userSelector ? "?" : "(SELECT id FROM users WHERE webauthn_user_id = ?)";
  const userParam = "userId" in userSelector ? userSelector.userId : userSelector.webauthnUserId;
  return [
    stmt(db, `DELETE FROM recovery_codes WHERE user_id = ${userSql}`, userParam),
    ...hashes.map((h) =>
      stmt(
        db,
        `INSERT INTO recovery_codes (user_id, code_hash) VALUES (${userSql}, ?)`,
        userParam,
        h,
      ),
    ),
  ];
}

/** Uses a recovery code. Returns false when it is unknown or used. */
export async function useRecoveryCode(
  db: D1Database,
  userId: number,
  hash: string,
  now: number,
): Promise<boolean> {
  const r = await run(
    db,
    "UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
    now,
    userId,
    hash,
  );
  return r.meta.changes === 1;
}

export async function countUnusedRecoveryCodes(db: D1Database, userId: number): Promise<number> {
  const row = await first<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL",
    userId,
  );
  return row?.n ?? 0;
}
