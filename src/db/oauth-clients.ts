import type { AuthEventType } from "../auth/events";
import { all, first, stmt } from "./query";
import type { OAuthClientKind, OAuthClientRow } from "./types";

/*
 * oauth_clients: the apps of the install (docs/plan-phase-6.md, section 2). Not a domain
 * table: an app is known to the whole install, as a user is, and each grant of it is for one
 * domain. `secret_hash` is never in an answer: every list here leaves it out, and only the
 * token endpoint reads it (`findClientByClientId()`).
 */

/** At most this many apps on an install (Q176). The insert checks it in its statement. */
export const MAX_APPS = 50;

/** Who made a change, for its `auth_events` row. */
export interface AppAudit {
  userId: number;
  ua: string | null;
  now: number;
}

/** An app as the registry lists it: never the secret or its hash. */
export interface OAuthClientListRow {
  id: number;
  client_id: string;
  kind: OAuthClientKind;
  name: string;
  redirect_uris: string;
  /** 1 when the app has a secret (a confidential app). */
  confidential: 0 | 1;
  members: 0 | 1;
  document_read_at: number | null;
  disabled_at: number | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

const LIST_COLUMNS = `id, client_id, kind, name, redirect_uris,
  (secret_hash IS NOT NULL) AS confidential, members, document_read_at, disabled_at,
  created_at, updated_at, last_used_at`;

/** Every app, oldest first, without the secret. Reads at most `MAX_APPS` rows. */
export function listClients(db: D1Database): Promise<OAuthClientListRow[]> {
  return all<OAuthClientListRow>(db, `SELECT ${LIST_COLUMNS} FROM oauth_clients ORDER BY id`);
}

/**
 * One app by its client ID text, for the authorization request and the token endpoint. This
 * row has `secret_hash`: compare it in constant time, and never put it in an answer.
 */
export function findClientByClientId(
  db: D1Database,
  clientId: string,
): Promise<OAuthClientRow | null> {
  return first<OAuthClientRow>(db, "SELECT * FROM oauth_clients WHERE client_id = ?1", clientId);
}

/** One app by its row ID, with `secret_hash` (see `findClientByClientId()`). */
export function findClientById(db: D1Database, id: number): Promise<OAuthClientRow | null> {
  return first<OAuthClientRow>(db, "SELECT * FROM oauth_clients WHERE id = ?1", id);
}

export interface NewClient {
  client_id: string;
  kind: OAuthClientKind;
  name: string;
  /** A JSON array of checked redirect URIs (shared/oauth.ts). */
  redirect_uris: string;
  secret_hash: string | null;
  members: 0 | 1;
  document_hash: string | null;
  document_read_at: number | null;
}

/**
 * Inserts an app, in one batch with its audit row (after the insert, and only when the insert
 * wrote). The insert writes nothing when the install has `MAX_APPS` apps or the client ID is
 * taken. Returns the new row without its secret, or null when it was not written. `audit.type`
 * null writes no audit row (the route wrote it before, as for a document app).
 */
export async function insertClient(
  db: D1Database,
  row: NewClient,
  audit: AppAudit & {
    type: Extract<AuthEventType, "oauth_app_registered" | "oauth_app_allowed"> | null;
  },
): Promise<OAuthClientListRow | null> {
  const insert = stmt(
    db,
    `INSERT INTO oauth_clients (client_id, kind, name, redirect_uris, secret_hash, members,
       document_hash, document_read_at, created_by, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10
     WHERE (SELECT COUNT(*) FROM oauth_clients) < ?11
       AND NOT EXISTS (SELECT 1 FROM oauth_clients WHERE client_id = ?1)
     RETURNING ${LIST_COLUMNS}`,
    row.client_id,
    row.kind,
    row.name,
    row.redirect_uris,
    row.secret_hash,
    row.members,
    row.document_hash,
    row.document_read_at,
    audit.userId,
    audit.now,
    MAX_APPS,
  );
  const statements = [insert];
  if (audit.type !== null) {
    statements.push(
      stmt(
        db,
        `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
         SELECT ?2, ?3, ?4, ?5, substr(c.name, 1, 200) FROM oauth_clients c
         WHERE c.client_id = ?1 AND c.created_at = ?4`,
        row.client_id,
        audit.userId,
        audit.type,
        audit.now,
        audit.ua,
      ),
    );
  }
  const [inserted] = await db.batch<OAuthClientListRow>(statements);
  return inserted?.results[0] ?? null;
}

/** The fields of an app that the owner can change (Task 4). Undefined keeps a field. */
export interface ClientChange {
  name?: string;
  redirect_uris?: string;
  members?: 0 | 1;
  /** A time disables the app, null enables it. */
  disabled_at?: number | null;
  secret_hash?: string | null;
  document_hash?: string | null;
  document_read_at?: number | null;
}

/**
 * The statement that changes an app. `updated_at` is set. Returns null when nothing changes.
 * The caller puts it in one batch with its audit row (`clientAuditStatement()`).
 */
export function updateClientStatement(
  db: D1Database,
  id: number,
  change: ClientChange,
  now: number,
): D1PreparedStatement | null {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const key of [
    "name",
    "redirect_uris",
    "members",
    "disabled_at",
    "secret_hash",
    "document_hash",
    "document_read_at",
  ] as const) {
    const value = change[key];
    if (value === undefined) continue;
    params.push(value);
    sets.push(`${key} = ?${params.length + 2}`);
  }
  if (sets.length === 0) return null;
  return stmt(
    db,
    `UPDATE oauth_clients SET ${sets.join(", ")}, updated_at = ?2 WHERE id = ?1
     RETURNING ${LIST_COLUMNS}`,
    id,
    now,
    ...params,
  );
}

/**
 * The audit row of a change of an app: the name of the app as it is when the statement runs
 * (so put it first in the batch for the old name, last for the new one). No row for an app
 * that does not exist.
 */
export function clientAuditStatement(
  db: D1Database,
  id: number,
  type: AuthEventType,
  audit: AppAudit,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
     SELECT ?2, ?3, ?4, ?5, substr(c.name, 1, 200) FROM oauth_clients c WHERE c.id = ?1`,
    id,
    audit.userId,
    type,
    audit.now,
    audit.ua,
  );
}

/**
 * Deletes an app that has no grant left on any domain. The guard joins the domains, so each
 * check names one domain, and reads the app's own grants only (the index
 * `oauth_grants_client_domain`, which the check of the foreign key of `oauth_grants.client_id`
 * uses too: that check refuses the delete as well). Returns the statement for a batch.
 */
export function deleteClientStatement(db: D1Database, id: number): D1PreparedStatement {
  return stmt(
    db,
    `DELETE FROM oauth_clients WHERE id = ?1
       AND NOT EXISTS (SELECT 1 FROM domains d JOIN oauth_grants g
                       ON g.domain_id = d.id AND g.client_id = ?1)`,
    id,
  );
}

/**
 * Disables an app that is on, with an `oauth_app_disabled` row first, for the caller's batch.
 * An app that is off already changes nothing and writes no row.
 */
export function disableClientStatements(
  db: D1Database,
  id: number,
  audit: AppAudit,
): D1PreparedStatement[] {
  return [
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?2, 'oauth_app_disabled', ?3, ?4, substr(c.name, 1, 200) FROM oauth_clients c
       WHERE c.id = ?1 AND c.disabled_at IS NULL`,
      id,
      audit.userId,
      audit.now,
      audit.ua,
    ),
    stmt(
      db,
      `UPDATE oauth_clients SET disabled_at = ?2, updated_at = ?2
       WHERE id = ?1 AND disabled_at IS NULL`,
      id,
      audit.now,
    ),
  ];
}

/** The number of apps of the install (at most `MAX_APPS`). */
export async function countClients(db: D1Database): Promise<number> {
  return (await first<{ n: number }>(db, "SELECT COUNT(*) AS n FROM oauth_clients"))?.n ?? 0;
}
