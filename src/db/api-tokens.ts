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

/** Who made a change, for its `auth_events` row. */
export interface TokenAudit {
  userId: number;
  ua: string | null;
  now: number;
}

/**
 * Inserts a token that a user made in the admin, with its audit row, in one batch: the row
 * `api_token_created` first, then the token. The target is the name of the token and the
 * hostname of its domain, never the token, its hash, or its prefix. No row for a domain
 * that does not exist.
 */
export async function insertApiTokenWithAudit(
  db: D1Database,
  row: Omit<ApiTokenRow, "id" | "last_used_at">,
  audit: TokenAudit,
): Promise<ApiTokenRow> {
  const [, inserted] = await db.batch<ApiTokenRow>([
    db
      .prepare(
        `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
         SELECT ?2, 'api_token_created', ?3, ?4, substr(?5 || ' on ' || d.hostname, 1, 200)
         FROM domains d WHERE d.id = ?1`,
      )
      .bind(row.domain_id, audit.userId, audit.now, audit.ua, row.name),
    db
      .prepare(
        `INSERT INTO api_tokens (domain_id, name, prefix, token_hash, scopes, expires_at, created_by, created_at)
         SELECT d.id, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM domains d WHERE d.id = ?1
         RETURNING *`,
      )
      .bind(
        row.domain_id,
        row.name,
        row.prefix,
        row.token_hash,
        row.scopes,
        row.expires_at,
        row.created_by,
        row.created_at,
      ),
  ]);
  const created = inserted?.results[0];
  if (!created) throw new Error("The token was not saved.");
  return created;
}

/**
 * Deletes a token of a domain, with its audit row, in one batch: the row `api_token_removed`
 * first (only when the domain has the token), then the delete. The target is the name of
 * the token and the hostname of its domain. Returns false when the domain has no such token.
 */
export async function deleteApiTokenWithAudit(
  db: D1Database,
  domainId: number,
  id: number,
  audit: TokenAudit,
): Promise<boolean> {
  const [, deleted] = await db.batch([
    db
      .prepare(
        `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
         SELECT ?3, 'api_token_removed', ?4, ?5, substr(t.name || ' on ' || d.hostname, 1, 200)
         FROM api_tokens t JOIN domains d ON d.id = t.domain_id
         WHERE t.domain_id = ?1 AND t.id = ?2`,
      )
      .bind(domainId, id, audit.userId, audit.now, audit.ua),
    db.prepare("DELETE FROM api_tokens WHERE domain_id = ?1 AND id = ?2").bind(domainId, id),
  ]);
  return deleted?.meta.changes === 1;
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
