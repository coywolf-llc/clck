import { all, first, run, stmt } from "./query";
import type { PasskeyRow } from "./types";

export interface PasskeyInsert {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  aaguid: string;
  name: string;
}

/**
 * A statement that inserts a passkey for the user with this WebAuthn user handle.
 * When no such user exists, user_id is NULL and the statement fails (NOT NULL), so a
 * batch that holds it is rolled back.
 */
export function insertPasskeyForHandle(
  db: D1Database,
  webauthnUserId: string,
  p: PasskeyInsert,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, device_type,
       backed_up, aaguid, name, created_at)
     VALUES ((SELECT id FROM users WHERE webauthn_user_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    webauthnUserId,
    p.credentialId,
    p.publicKey,
    p.counter,
    JSON.stringify(p.transports),
    p.deviceType,
    p.backedUp ? 1 : 0,
    p.aaguid,
    p.name,
    now,
  );
}

export function findPasskeyByCredentialId(
  db: D1Database,
  credentialId: string,
): Promise<PasskeyRow | null> {
  return first<PasskeyRow>(db, "SELECT * FROM passkeys WHERE credential_id = ?", credentialId);
}

export function listUserPasskeys(db: D1Database, userId: number): Promise<PasskeyRow[]> {
  return all<PasskeyRow>(
    db,
    "SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at",
    userId,
  );
}

export async function countUserPasskeys(db: D1Database, userId: number): Promise<number> {
  const row = await first<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?",
    userId,
  );
  return row?.n ?? 0;
}

export async function markPasskeyUsed(
  db: D1Database,
  id: number,
  counter: number,
  now: number,
): Promise<void> {
  await run(db, "UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?", counter, now, id);
}

export async function renamePasskey(
  db: D1Database,
  userId: number,
  id: number,
  name: string,
): Promise<boolean> {
  const r = await run(
    db,
    "UPDATE passkeys SET name = ? WHERE user_id = ? AND id = ?",
    name,
    userId,
    id,
  );
  return r.meta.changes === 1;
}

export async function deletePasskey(db: D1Database, userId: number, id: number): Promise<boolean> {
  const r = await run(db, "DELETE FROM passkeys WHERE user_id = ? AND id = ?", userId, id);
  return r.meta.changes === 1;
}
