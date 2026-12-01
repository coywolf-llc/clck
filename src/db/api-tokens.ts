import { all, first, run } from "./query";
import type { ApiTokenRow } from "./types";

export async function insertApiToken(
  db: D1Database,
  row: Omit<ApiTokenRow, "id" | "last_used_at">,
): Promise<ApiTokenRow> {
  const created = await first<ApiTokenRow>(
    db,
    `INSERT INTO api_tokens (domain_id, name, prefix, token_hash, scopes, expires_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    row.domain_id,
    row.name,
    row.prefix,
    row.token_hash,
    row.scopes,
    row.expires_at,
    row.created_by,
    row.created_at,
  );
  if (!created) throw new Error("The token was not saved.");
  return created;
}

/** A token is found by its hash. The caller then checks its domain against the host. */
export function findApiTokenByHash(db: D1Database, hash: string): Promise<ApiTokenRow | null> {
  return first<ApiTokenRow>(
    db,
    `SELECT * FROM api_tokens WHERE token_hash = ?
     -- no-domain-filter: the token is found by its hash, then its domain is checked against the host`,
    hash,
  );
}

export function listApiTokens(db: D1Database, domainId: number): Promise<ApiTokenRow[]> {
  return all<ApiTokenRow>(
    db,
    "SELECT * FROM api_tokens WHERE domain_id = ? ORDER BY created_at DESC",
    domainId,
  );
}

export async function deleteApiToken(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<boolean> {
  const r = await run(db, "DELETE FROM api_tokens WHERE domain_id = ? AND id = ?", domainId, id);
  return r.meta.changes === 1;
}

/** Updates last_used_at at most one time each hour, to keep D1 writes low. */
export async function touchApiToken(
  db: D1Database,
  domainId: number,
  id: number,
  now: number,
): Promise<void> {
  await run(
    db,
    `UPDATE api_tokens SET last_used_at = ?
     WHERE domain_id = ? AND id = ? AND (last_used_at IS NULL OR last_used_at < ?)`,
    now,
    domainId,
    id,
    now - 60 * 60 * 1000,
  );
}
