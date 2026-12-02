import { DAY_MS, dayOf } from "../../shared/day";
import type { GrantRole, SwitchKey } from "../../shared/oauth";
import type { AuthEventType } from "../auth/events";
import { all, first, type Param, stmt } from "./query";
import type {
  MemberRole,
  OAuthClientKind,
  OAuthClientRow,
  OAuthGrantRow,
  OAuthResource,
  Role,
} from "./types";
import { addApiRows, apiBudgetGate, rowsGate } from "./write-usage";

/*
 * oauth_grants: one approval of one app by one user for one domain and one resource
 * (docs/plan-phase-6.md, sections 2 and 3). Codes and tokens are stored as SHA-256 hashes
 * only (src/oauth/tokens.ts makes them). No hash is ever in an answer, a log, or an audit row.
 *
 * Every statement names one domain, except the three hash lookups below. Each of them has the
 * comment `-- no-domain-filter:` with its reason, and test/node/db-scope.test.ts allows exactly
 * these three:
 *
 * 1. `findGrantByCode()`: the token endpoint is on the primary domain and gets no domain.
 * 2. `findGrantByRefreshHandle()`: the same reason.
 * 3. `findGrantByAccessHandle()`: a token of another domain must be found to answer `403` on
 *    the REST API (spec section 17); the caller compares its domain with the host.
 *
 * A write after one of them names the domain and the ID of the row that it read.
 */

/** Live grants of one user for one app, domain, and resource; a sixth ends the oldest (Q176). */
export const GRANTS_PER_APP = 5;
/** Grants of one user on one domain; then an approval is refused (Q176). */
export const GRANTS_PER_USER_DOMAIN = 20;
/** The rows that the plan counts for the delete of one grant: the row and its indexes. */
export const GRANT_DELETE_ROWS = 8;
/** At most this many grants end in one counted step of a request ("Deletes of many grants"). */
export const GRANT_DELETE_STEP = 100;
/** Refreshes of one grant in one UTC day; the next gets `429` and changes nothing (Q180). */
export const MAX_DAY_REFRESHES = 100;

/**
 * A statement with numbered parameters (`?1` to `?n`), bound to the first `n` values of a
 * shared list. So several statements of one batch can share one list of values.
 */
function numbered(db: D1Database, sql: string, values: readonly Param[]): D1PreparedStatement {
  let max = 0;
  for (const m of sql.matchAll(/\?(\d+)/g)) max = Math.max(max, Number(m[1]));
  return db.prepare(sql).bind(...values.slice(0, max));
}

export type { SwitchKey };

/**
 * SQL: true when the switch `key` is on for the domain `domain` (an SQL expression; `0` is the
 * install). Each use is a subquery of its own, so the alias can repeat.
 */
export function switchOnSql(domain: string, key: SwitchKey): string {
  return `EXISTS (SELECT 1 FROM settings w
                  WHERE w.domain_id = ${domain} AND w.key = '${key}' AND w.value = 'on')`;
}

/**
 * SQL: true when the user `u` may hold a grant of the app `c` on the domain `domain` with the
 * scopes `scopes` (a space-separated list): the owner always; another user only for an app with
 * `members` on, with a role on the domain, and `links:write` only as an editor (Q161, Q164).
 *
 * `granted` is when the grant was approved (`oauth_grants.created_at`, an SQL expression). The
 * role row must be as old as the grant or older (`roleBeforeGrantSql()`).
 */
function holderSql(u: string, c: string, domain: string, scopes: string, granted: string): string {
  return `(${u}.role = 'owner'
           OR (${c}.members = 1
               AND EXISTS (SELECT 1 FROM user_domains ud
                           WHERE ud.user_id = ${u}.id AND ud.domain_id = ${domain}
                             AND ${roleBeforeGrantSql("ud", granted)}
                             AND (instr(' ' || ${scopes} || ' ', ' links:write ') = 0
                                  OR ud.role = 'editor'))))`;
}

/**
 * SQL: the invariant of a grant's holder (Phase 6 review, O1). A grant of a user who is not the
 * owner counts only while the user's role row on the domain (`ud`) was made before the grant or
 * with it: `user_domains.created_at <= oauth_grants.created_at`. A role that is taken away
 * deletes the row, and a role that is given back makes a new row with a new time. So a grant
 * that outlived a role removal (a step that did not finish, a race) never works again, and the
 * user must approve the app again. A change of the role on a kept row (editor to viewer, and
 * back) keeps `created_at` (`replaceUserDomains()`), so the grant goes on with the scopes that
 * the role of now allows. The owner has no role rows and is checked by `users.role`.
 *
 * Every check of a grant's holder has it: `holderSql()` (approve, exchange, refresh), the
 * `member_role` of the reason row (`ACCESS_CHECK_SQL`, which `roleOf()` in src/oauth/bearer.ts
 * reads for the REST API and the MCP endpoint), the read of a refresh, the lists of the Apps
 * screen, and the limit statement (`LIMIT_SQL` in src/db/oauth-usage.ts).
 */
export function roleBeforeGrantSql(ud: string, granted: string): string {
  return `${ud}.created_at <= ${granted}`;
}

/*
 * The rows of the writes of the approval and of the token endpoint (Phase 6 review, C2). Each
 * write counts them in today's `write_usage.api_rows` in its own batch, and the approval, the
 * exchange, and the refresh run behind the budget gate (`rowsGate()`): when the rows do not
 * fit in the full `D1_WRITE_BUDGET`, D1 rolls the batch back and nothing is written. Each
 * number is the most that the batch writes with its own `write_usage` row, measured on the
 * local D1 (test/worker/oauth-writes.test.ts fails when a batch writes more).
 */

/**
 * An approval: the grant with its four index rows (5: the code, the domain and the user, the
 * app and the domain, and the user; it has no handle yet), the usage row with its index row
 * (2, migrations/0021_oauth_usage_user.sql), the audit row with its index row (2), and the
 * `write_usage` row. An approval of a user who has the usage row writes 2 rows fewer.
 */
export const APPROVE_ROWS = 10;
/**
 * More for an approval that ends the oldest grant of the app: its delete (`GRANT_DELETE_ROWS`)
 * and its audit row with the index row.
 */
export const APPROVE_REPLACE_ROWS = 10;
/** An exchange: the grant with the index rows of its two handles, and the `write_usage` row. */
export const EXCHANGE_ROWS = 4;
/** A refresh: the grant, the index row of a code that is cleared, and the `write_usage` row. */
export const REFRESH_ROWS = 3;
/**
 * The end of one grant by the token endpoint (a revoke of the app, or a code or a refresh
 * token that was used again): its delete (`GRANT_DELETE_ROWS`), the audit row with its index
 * row, and the `write_usage` row. Counted, and never refused at the budget: taking access away
 * must always work.
 */
export const END_GRANT_ROWS = 11;

/** SQL: adds rows to today's `api_rows`. The caller gives the SELECT with the day and the rows. */
const ADD_API_ROWS = (select: string) => `INSERT INTO write_usage (day, api_rows)
       ${select}
       ON CONFLICT (day) DO UPDATE SET api_rows = api_rows + excluded.api_rows`;

/** The text of an audit row: the name of the app and the hostname ("Claude on clck.io"). */
const AUDIT_TARGET = "substr(c.name || ' on ' || d.hostname, 1, 200)";

/** What the approve route gives to make a grant with its code (Task 6). */
export interface NewGrant {
  domainId: number;
  userId: number;
  /** `oauth_clients.id`. */
  clientId: number;
  resource: OAuthResource;
  /** Checked scopes, space-separated. */
  scopes: string;
  /** The checked redirect URI of the request. */
  redirectUri: string;
  codeHash: string;
  /** The checked S256 challenge. */
  codeChallenge: string;
  codeExpiresAt: number;
  /** The end of the grant (90 days after `now`). */
  expiresAt: number;
  now: number;
  ua: string | null;
}

/**
 * Makes a grant with its code, in one batch (Q176, section 3, "The approval screen"):
 *
 * 1. The grant, only while the app is on and not disabled, the `oauth` switch (and for `mcp`
 *    the domain's `mcp` switch) is on, the user may hold the scopes on the domain, and the user
 *    has fewer than `GRANTS_PER_USER_DOMAIN` grants on the domain (a grant that step 3 ends
 *    does not count).
 * 2. and 3. When the user now has more than `GRANTS_PER_APP` grants for this app, domain, and
 *    resource, the oldest one ends, with `oauth_grant_replaced` written before its delete. Only
 *    after an insert, so a refused approval ends nothing.
 * 4. The usage row of the user, domain, and resource (Q167), when it is not there.
 * 5. `oauth_grant_approved`.
 * 6. The rows in today's `write_usage.api_rows`, only when the grant was made (C2).
 *
 * The budget gate is the first statement: with `d1WriteBudget` and no room for the rows, the
 * batch fails (`isBudgetGateError()`), and nothing is written.
 *
 * Returns the new grant's ID and whether an old grant ended, or null when the insert was
 * refused (a check changed after the route's own checks).
 */
export async function approveGrant(
  db: D1Database,
  g: NewGrant,
  d1WriteBudget = 0,
): Promise<{ id: number; replaced: boolean } | null> {
  const values: Param[] = [
    g.domainId, // ?1
    g.userId, // ?2
    g.clientId, // ?3
    g.resource, // ?4
    g.scopes, // ?5
    g.redirectUri, // ?6
    g.codeHash, // ?7
    g.codeChallenge, // ?8
    g.codeExpiresAt, // ?9
    g.now, // ?10
    g.expiresAt, // ?11
    GRANTS_PER_APP, // ?12
    GRANTS_PER_USER_DOMAIN, // ?13
    g.ua, // ?14
    dayOf(g.now), // ?15
    APPROVE_ROWS, // ?16
    APPROVE_REPLACE_ROWS, // ?17
  ];
  const appGrants = `(SELECT COUNT(*) FROM oauth_grants y
      WHERE y.domain_id = ?1 AND y.user_id = ?2 AND +y.client_id = ?3 AND +y.resource = ?4)`;
  const oldest = `(SELECT z.id FROM oauth_grants z
      WHERE z.domain_id = ?1 AND z.user_id = ?2 AND +z.client_id = ?3 AND +z.resource = ?4
      ORDER BY z.created_at, z.id LIMIT 1)`;
  const [, inserted, , ended] = await db.batch<{ id: number }>([
    rowsGate(db, dayOf(g.now), d1WriteBudget, APPROVE_ROWS + APPROVE_REPLACE_ROWS, g.domainId),
    numbered(
      db,
      `INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
         code_hash, code_challenge, code_expires_at, created_at, expires_at)
       SELECT d.id, u.id, c.id, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
       FROM domains d, users u, oauth_clients c
       WHERE d.id = ?1 AND u.id = ?2 AND c.id = ?3 AND c.disabled_at IS NULL
         AND ${switchOnSql("0", "oauth")}
         AND (?4 = 'api' OR (?4 = 'mcp' AND ${switchOnSql("d.id", "mcp")}))
         AND ${holderSql("u", "c", "d.id", "?5", "?10")}
         AND (SELECT COUNT(*) FROM oauth_grants x WHERE x.domain_id = ?1 AND x.user_id = ?2)
             - (CASE WHEN ${appGrants} >= ?12 THEN 1 ELSE 0 END) < ?13
       RETURNING id`,
      values,
    ),
    numbered(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?2, 'oauth_grant_replaced', ?10, ?14, ${AUDIT_TARGET}
       FROM oauth_grants o JOIN oauth_clients c ON c.id = o.client_id
         JOIN domains d ON d.id = o.domain_id
       WHERE o.domain_id = ?1 AND o.id = ${oldest} AND ${appGrants} > ?12`,
      values,
    ),
    numbered(
      db,
      `DELETE FROM oauth_grants
       WHERE domain_id = ?1 AND id = ${oldest} AND ${appGrants} > ?12`,
      values,
    ),
    numbered(
      db,
      `INSERT INTO oauth_usage (domain_id, user_id, resource)
       SELECT ?1, ?2, ?4
       WHERE EXISTS (SELECT 1 FROM oauth_grants n WHERE n.domain_id = ?1 AND n.code_hash = ?7)
       ON CONFLICT (domain_id, user_id, resource) DO NOTHING`,
      values,
    ),
    numbered(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?2, 'oauth_grant_approved', ?10, ?14, ${AUDIT_TARGET}
       FROM oauth_grants n JOIN oauth_clients c ON c.id = n.client_id
         JOIN domains d ON d.id = n.domain_id
       WHERE n.domain_id = ?1 AND n.code_hash = ?7`,
      values,
    ),
    // The rows of this batch, and more when statement 3 ended a grant: its audit row is the
    // only `oauth_grant_replaced` row of this user at this time.
    numbered(
      db,
      ADD_API_ROWS(`SELECT ?15, ?16 + CASE WHEN EXISTS (
             SELECT 1 FROM auth_events e
             WHERE e.user_id = ?2 AND e.created_at = ?10 AND e.type = 'oauth_grant_replaced')
           THEN ?17 ELSE 0 END
       FROM oauth_grants n WHERE n.domain_id = ?1 AND n.code_hash = ?7`),
      values,
    ),
  ]);
  const id = inserted?.results[0]?.id;
  if (id === undefined) return null;
  return { id, replaced: (ended?.meta.changes ?? 0) > 0 };
}

/** The domain of an authorization request, with the user's role on it and its `mcp` switch. */
export interface ApprovalDomain {
  id: number;
  hostname: string;
  /** The user's role on the domain, or null (the owner has none). */
  member_role: MemberRole | null;
  mcp_on: 0 | 1;
}

/** What `checkAuthorizationRequest()` reads (src/oauth/request.ts), in one D1 call. */
export interface AuthorizationReads {
  oauthOn: boolean;
  /** The app of `client_id`, with `secret_hash`: never shown, only whether it is null. */
  client: OAuthClientRow | null;
  domain: ApprovalDomain | null;
}

/**
 * The reads of an authorization request, in one batch: the install's `oauth` switch, the app of
 * the client ID text, and the domain of the resource's hostname with the user's role on it and
 * the domain's `mcp` switch. A null `clientId` or `hostname` reads no such row.
 */
export async function authorizationReads(
  db: D1Database,
  r: { clientId: string | null; hostname: string | null; userId: number },
): Promise<AuthorizationReads> {
  const [switchRow, clientRow, domainRow] = await db.batch([
    db.prepare(`SELECT ${switchOnSql("0", "oauth")} AS oauth_on`),
    db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?1").bind(r.clientId ?? ""),
    db
      .prepare(
        `SELECT d.id, d.hostname,
           (SELECT ud.role FROM user_domains ud
            WHERE ud.user_id = ?2 AND ud.domain_id = d.id) AS member_role,
           ${switchOnSql("d.id", "mcp")} AS mcp_on
         FROM domains d WHERE d.hostname = ?1`,
      )
      .bind(r.hostname ?? "", r.userId),
  ]);
  const oauthOn = (switchRow?.results[0] as { oauth_on?: number } | undefined)?.oauth_on === 1;
  return {
    oauthOn,
    client:
      r.clientId === null ? null : ((clientRow?.results[0] as OAuthClientRow | undefined) ?? null),
    domain:
      r.hostname === null ? null : ((domainRow?.results[0] as ApprovalDomain | undefined) ?? null),
  };
}

/** The numbers that the approval screen shows before an approval (Q176). */
export interface ApprovalCounts {
  /** Grants of the user on the domain. */
  user_grants: number;
  /** Grants of the user for this app, domain, and resource. */
  app_grants: number;
  /** When the oldest of `app_grants` was approved, or null. */
  oldest_app_grant: number | null;
}

/** One read of at most `GRANTS_PER_USER_DOMAIN` rows (the index on domain and user). */
export async function approvalCounts(
  db: D1Database,
  domainId: number,
  userId: number,
  clientId: number,
  resource: OAuthResource,
): Promise<ApprovalCounts> {
  const row = await first<ApprovalCounts>(
    db,
    `SELECT COUNT(*) AS user_grants,
       COALESCE(SUM(client_id = ?3 AND resource = ?4), 0) AS app_grants,
       MIN(CASE WHEN client_id = ?3 AND resource = ?4 THEN created_at END) AS oldest_app_grant
     FROM oauth_grants WHERE domain_id = ?1 AND user_id = ?2`,
    domainId,
    userId,
    clientId,
    resource,
  );
  return row ?? { user_grants: 0, app_grants: 0, oldest_app_grant: null };
}

/** The app of a grant, as the token endpoint and the checks need it. */
export interface GrantApp {
  /** The hostname of the grant's domain (the token endpoint compares a sent `resource`). */
  domain_hostname: string;
  /** The client ID text of the app. */
  app_client_id: string;
  app_kind: OAuthClientKind;
  /** SHA-256 of the client secret, or null. Compare it in constant time; never show it. */
  app_secret_hash: string | null;
  app_members: 0 | 1;
  app_disabled_at: number | null;
  app_name: string;
}

const APP_COLUMNS = `d.hostname AS domain_hostname, c.client_id AS app_client_id, c.kind AS app_kind,
  c.secret_hash AS app_secret_hash, c.members AS app_members, c.disabled_at AS app_disabled_at,
  c.name AS app_name`;

/**
 * The grant of a code, with its app (section 3, "The token endpoint", step 1). One read.
 * Exception 1 of the domain rule: the token endpoint gets no domain.
 */
export function findGrantByCode(
  db: D1Database,
  codeHash: string,
): Promise<(OAuthGrantRow & GrantApp) | null> {
  return first<OAuthGrantRow & GrantApp>(
    db,
    `SELECT g.*, ${APP_COLUMNS}
     FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
       JOIN domains d ON d.id = g.domain_id
     WHERE g.code_hash = ?1
     -- no-domain-filter: the token endpoint is on the primary domain and gets no domain; the code names the grant`,
    codeHash,
  );
}

/** The hashes and the ends of the tokens of an exchange or a refresh (src/oauth/tokens.ts). */
export interface IssuedTokens {
  accessHash: string;
  /** Capped at the end of the grant by the statement. */
  accessExpiresAt: number;
  refreshHash: string;
  /** Capped at the end of the grant by the statement. */
  refreshExpiresAt: number;
}

/** What an exchange or a refresh returns. */
export interface TokenGrant {
  id: number;
  scopes: string;
  access_expires_at: number;
  refresh_expires_at: number;
}

/**
 * The exchange of a code (step 6): one statement with the code in its `WHERE`, so of two
 * exchanges at the same time one wins. It also needs the app not disabled, the `oauth` switch
 * on, and a user who may still hold the grant (`holderSql()`, as a refresh: a code of a user
 * whose role went after the approval gives no tokens). Null: no row changed (the code was used,
 * expired, or the app, the switch, or the role changed at the same time). The handles are new; a refresh never changes them.
 *
 * The batch has the budget gate first, and counts its rows in `api_rows` when the grant has
 * the new access hash (C2). With `d1WriteBudget` and no room, it fails (`isBudgetGateError()`).
 */
export async function exchangeCode(
  db: D1Database,
  e: {
    domainId: number;
    id: number;
    codeHash: string;
    now: number;
    accessHandleHash: string;
    refreshHandleHash: string;
    tokens: IssuedTokens;
  },
  d1WriteBudget = 0,
): Promise<TokenGrant | null> {
  const day = dayOf(e.now);
  const [, done] = await db.batch<TokenGrant>([
    rowsGate(db, day, d1WriteBudget, EXCHANGE_ROWS, e.domainId),
    exchangeStatement(db, e),
    stmt(
      db,
      ADD_API_ROWS(`SELECT ?3, ?4 FROM oauth_grants g
       WHERE g.domain_id = ?1 AND g.id = ?2 AND g.access_hash = ?5 AND g.code_used_at = ?6`),
      e.domainId,
      e.id,
      day,
      EXCHANGE_ROWS,
      e.tokens.accessHash,
      e.now,
    ),
  ]);
  return done?.results[0] ?? null;
}

function exchangeStatement(
  db: D1Database,
  e: Parameters<typeof exchangeCode>[1],
): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE oauth_grants
     SET code_used_at = ?4, access_handle_hash = ?5, access_hash = ?6,
         access_expires_at = min(?7, expires_at), refresh_handle_hash = ?8, refresh_hash = ?9,
         refresh_expires_at = min(?10, expires_at)
     WHERE domain_id = ?1 AND id = ?2 AND code_hash = ?3 AND code_used_at IS NULL
       AND code_expires_at > ?4 AND expires_at > ?4
       AND EXISTS (SELECT 1 FROM oauth_clients c JOIN users u ON u.id = oauth_grants.user_id
                   WHERE c.id = oauth_grants.client_id AND c.disabled_at IS NULL
                     AND ${holderSql("u", "c", "?1", "''", "oauth_grants.created_at")})
       AND ${switchOnSql("0", "oauth")}
     RETURNING id, scopes, access_expires_at, refresh_expires_at`,
    e.domainId,
    e.id,
    e.codeHash,
    e.now,
    e.accessHandleHash,
    e.tokens.accessHash,
    e.tokens.accessExpiresAt,
    e.refreshHandleHash,
    e.tokens.refreshHash,
    e.tokens.refreshExpiresAt,
  );
}

/** A grant with its app, the role of its user now, and the switches (for a refresh). */
export interface GrantCheck extends OAuthGrantRow, GrantApp {
  user_role: Role;
  /** The user's role on the grant's domain, or null (the owner has none). */
  member_role: MemberRole | null;
  oauth_on: 0 | 1;
  mcp_on: 0 | 1;
}

/**
 * The grant of a refresh token's handle, with its app, the role of its user, and the switches
 * (section 3, "The token endpoint", refresh step 1). One read. Exception 2 of the domain rule.
 */
export function findGrantByRefreshHandle(
  db: D1Database,
  handleHash: string,
): Promise<GrantCheck | null> {
  return first<GrantCheck>(
    db,
    `SELECT g.*, ${APP_COLUMNS}, u.role AS user_role,
       (SELECT ud.role FROM user_domains ud
        WHERE ud.user_id = g.user_id AND ud.domain_id = g.domain_id
          AND ${roleBeforeGrantSql("ud", "g.created_at")}) AS member_role,
       ${switchOnSql("0", "oauth")} AS oauth_on,
       ${switchOnSql("g.domain_id", "mcp")} AS mcp_on
     FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
       JOIN users u ON u.id = g.user_id JOIN domains d ON d.id = g.domain_id
     WHERE g.refresh_handle_hash = ?1
     -- no-domain-filter: the token endpoint is on the primary domain and gets no domain; the handle names the grant`,
    handleHash,
  );
}

/**
 * A refresh (step 7): one statement with the old refresh hash in its `WHERE`, so of two
 * refreshes with the same token one wins. New access and refresh hashes; the access token of
 * before moves to `prev_access_hash` with its own end (Q177), and the one before that stops;
 * the code is cleared only when its life has passed (Phase 6 review, O3: until then a second
 * use of the code must still find the grant and end it, also after a refresh; the daily job
 * clears a code that no refresh cleared); `scopes` is the narrowed list (Q178). It also needs: both ends not
 * passed, fewer than `MAX_DAY_REFRESHES` refreshes today (Q180), the app not disabled, the
 * `oauth` switch on, and a user who may still hold the grant (the owner, or a member with a
 * role on the domain while the app has `members` on). Null: no row changed.
 */
export async function refreshGrant(
  db: D1Database,
  r: {
    domainId: number;
    id: number;
    oldRefreshHash: string;
    scopes: string;
    now: number;
    day: number;
    tokens: IssuedTokens;
    /** When the code of the grant ends, as the caller read it (it never changes). */
    codeExpiresAt?: number | null;
  },
  d1WriteBudget = 0,
): Promise<TokenGrant | null> {
  // The budget gate first, and the rows in `api_rows` when the grant has the new refresh hash
  // (C2). With `d1WriteBudget` and no room, the batch fails (`isBudgetGateError()`).
  const [, done] = await db.batch<TokenGrant>([
    rowsGate(db, r.day, d1WriteBudget, REFRESH_ROWS, r.domainId),
    refreshStatement(db, r),
    stmt(
      db,
      ADD_API_ROWS(`SELECT ?3, ?4 FROM oauth_grants g
       WHERE g.domain_id = ?1 AND g.id = ?2 AND g.refresh_hash = ?5`),
      r.domainId,
      r.id,
      r.day,
      REFRESH_ROWS,
      r.tokens.refreshHash,
    ),
  ]);
  return done?.results[0] ?? null;
}

function refreshStatement(
  db: D1Database,
  r: Parameters<typeof refreshGrant>[1],
): D1PreparedStatement {
  // A code that lives is not in the SET list at all: SQLite would write its index row again.
  // The CASE holds the rule by itself, whatever the caller read.
  const clearCode =
    typeof r.codeExpiresAt === "number" && r.codeExpiresAt > r.now
      ? ""
      : `code_hash = CASE WHEN code_expires_at > ?10 THEN code_hash ELSE NULL END,
         code_challenge = CASE WHEN code_expires_at > ?10 THEN code_challenge ELSE NULL END,
         `;
  return stmt(
    db,
    `UPDATE oauth_grants
     SET prev_access_hash = access_hash, prev_access_expires_at = access_expires_at,
         access_hash = ?4, access_expires_at = min(?5, expires_at),
         refresh_hash = ?6, refresh_expires_at = min(?7, expires_at),
         ${clearCode}scopes = ?8,
         day_refreshes = CASE WHEN refresh_day = ?9 THEN day_refreshes + 1 ELSE 1 END,
         refresh_day = ?9
     WHERE domain_id = ?1 AND id = ?2 AND refresh_hash = ?3
       AND refresh_expires_at > ?10 AND expires_at > ?10
       AND (refresh_day <> ?9 OR day_refreshes < ?11)
       AND EXISTS (SELECT 1 FROM oauth_clients c JOIN users u ON u.id = oauth_grants.user_id
                   WHERE c.id = oauth_grants.client_id AND c.disabled_at IS NULL
                     AND ${holderSql("u", "c", "?1", "''", "oauth_grants.created_at")})
       AND ${switchOnSql("0", "oauth")}
     RETURNING id, scopes, access_expires_at, refresh_expires_at`,
    r.domainId,
    r.id,
    r.oldRefreshHash,
    r.tokens.accessHash,
    r.tokens.accessExpiresAt,
    r.tokens.refreshHash,
    r.tokens.refreshExpiresAt,
    r.scopes,
    r.day,
    r.now,
    MAX_DAY_REFRESHES,
  );
}

/** A grant as the check of an access token reads it: no hash, and whether the token matched. */
export interface AccessCheck {
  id: number;
  domain_id: number;
  user_id: number;
  /** `oauth_clients.id`. */
  client_id: number;
  resource: OAuthResource;
  scopes: string;
  expires_at: number;
  /** 1 when the token is the current access token and has not ended. */
  current_ok: 0 | 1;
  /** 1 when the token is the access token of before the last refresh and has not ended. */
  previous_ok: 0 | 1;
  app_name: string;
  app_members: 0 | 1;
  app_disabled_at: number | null;
  user_role: Role;
  member_role: MemberRole | null;
  oauth_on: 0 | 1;
  mcp_on: 0 | 1;
  mcp_create_on: 0 | 1;
  mcp_update_on: 0 | 1;
  /** The usage row of the user, domain, and resource, after the batch's own count. */
  minute_start: number | null;
  minute_calls: number | null;
  usage_day: number | null;
  day_units: number | null;
  /** Today's units of the install, and today's used rows. */
  install_units: number;
  used_rows: number;
  /** `last_used_at` of the grant and of its app (written at most one time an hour). */
  last_used_at: number | null;
  app_last_used_at: number | null;
  /**
   * For a heavy call (Phase 6 review, C3): 1 when this user has an open heavy call on the
   * domain, and the open heavy calls of the install. 0 for a call that is not heavy.
   */
  user_heavy: 0 | 1;
  install_heavy: number;
}

/**
 * SQL of the read of a grant by the hash of its access handle, with everything that decides
 * the answer to a call: whether the token matched (and has not ended), the app, the user's role
 * now, the switches, the usage row, and today's install numbers. Parameters: `?1` the handle
 * hash, `?2` the hash of the whole token, `?3` now, `?4` the UTC day, `?5` 1 for a heavy call,
 * `?6` the time after which a heavy call is open. Exception 3 of the domain rule (the REST API
 * answers `403` for a token of another domain, spec section 17).
 *
 * It reads no row that the answer does not need (Phase 6 review, C4): the three switches of the
 * MCP endpoint only for a grant of that resource, the open heavy calls only for a heavy call,
 * and today's `write_usage` row one time.
 */
export const ACCESS_CHECK_SQL = `SELECT g.id, g.domain_id, g.user_id, g.client_id, g.resource,
    g.scopes, g.expires_at, g.last_used_at,
    COALESCE(g.access_hash = ?2 AND g.access_expires_at > ?3, 0) AS current_ok,
    COALESCE(g.prev_access_hash = ?2 AND g.prev_access_expires_at > ?3, 0) AS previous_ok,
    c.name AS app_name, c.members AS app_members, c.disabled_at AS app_disabled_at,
    c.last_used_at AS app_last_used_at,
    u.role AS user_role,
    (SELECT ud.role FROM user_domains ud
     WHERE ud.user_id = g.user_id AND ud.domain_id = g.domain_id
       AND ${roleBeforeGrantSql("ud", "g.created_at")}) AS member_role,
    ${switchOnSql("0", "oauth")} AS oauth_on,
    CASE WHEN g.resource = 'mcp' THEN ${switchOnSql("g.domain_id", "mcp")} ELSE 0 END AS mcp_on,
    CASE WHEN g.resource = 'mcp' THEN ${switchOnSql("g.domain_id", "mcp_create")} ELSE 0 END
      AS mcp_create_on,
    CASE WHEN g.resource = 'mcp' THEN ${switchOnSql("g.domain_id", "mcp_update")} ELSE 0 END
      AS mcp_update_on,
    o.minute_start, o.minute_calls, o.usage_day, o.day_units,
    COALESCE(x.oauth_units, 0) AS install_units,
    COALESCE(x.click_rows + x.import_rows + x.cron_rows + x.api_rows, 0) AS used_rows,
    CASE WHEN ?5 = 1 THEN EXISTS (SELECT 1 FROM oauth_usage h
                                  WHERE h.domain_id = g.domain_id AND h.user_id = g.user_id
                                    AND h.heavy_at > ?6)
         ELSE 0 END AS user_heavy,
    CASE WHEN ?5 = 1 AND x.heavy_at > ?6 THEN x.heavy_open ELSE 0 END AS install_heavy
  FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
    JOIN users u ON u.id = g.user_id
    LEFT JOIN oauth_usage o
      ON o.domain_id = g.domain_id AND o.user_id = g.user_id AND o.resource = g.resource
    LEFT JOIN write_usage x ON x.day = ?4
  WHERE g.access_handle_hash = ?1
  -- no-domain-filter: a token of another domain must be found to answer 403 on the REST API; the caller compares its domain with the host`;

/** A heavy call that started this long ago counts as closed: a call that died (C3). */
export const HEAVY_OPEN_MS = 60_000;

/** What the read of `ACCESS_CHECK_SQL` needs. */
export interface AccessCheckKey {
  handleHash: string;
  tokenHash: string;
  now: number;
  day: number;
  /** True for a heavy call: the row then has the open heavy calls. */
  heavy?: boolean;
}

/** The read of `ACCESS_CHECK_SQL` as a statement, for a batch. */
export function accessCheckStatement(db: D1Database, a: AccessCheckKey): D1PreparedStatement {
  return db
    .prepare(ACCESS_CHECK_SQL)
    .bind(a.handleHash, a.tokenHash, a.now, a.day, a.heavy ? 1 : 0, a.now - HEAVY_OPEN_MS);
}

/** `accessCheckStatement()` by itself: for a request that the limit does not count. */
export function findGrantByAccessHandle(
  db: D1Database,
  a: AccessCheckKey,
): Promise<AccessCheck | null> {
  return accessCheckStatement(db, a).first<AccessCheck>();
}

/** Who ends a grant, for its audit row. */
export interface GrantAudit {
  /** The person who ended it, or null for the user of the grant (an event of the app). */
  userId: number | null;
  ua: string | null;
  now: number;
}

/**
 * Ends one grant, in the caller's batch: the audit row first (the app and the hostname as
 * target), then its rows in today's `api_rows` (`END_GRANT_ROWS`, with no budget gate), then
 * the delete. No row for a grant that does not exist. A deleted grant cannot be used again, and
 * its audit row stays.
 */
export function endGrantStatements(
  db: D1Database,
  domainId: number,
  grantId: number,
  type: Extract<
    AuthEventType,
    "oauth_grant_revoked_by_app" | "oauth_refresh_reused" | "oauth_code_reused"
  >,
  audit: GrantAudit,
): D1PreparedStatement[] {
  const values: Param[] = [
    domainId,
    grantId,
    audit.userId,
    type,
    audit.now,
    audit.ua,
    dayOf(audit.now),
    END_GRANT_ROWS,
  ];
  return [
    numbered(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT COALESCE(?3, g.user_id), ?4, ?5, ?6, ${AUDIT_TARGET}
       FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
         JOIN domains d ON d.id = g.domain_id
       WHERE g.domain_id = ?1 AND g.id = ?2`,
      values,
    ),
    // The rows of the end in today's `api_rows` (C2), while the grant is still there.
    numbered(
      db,
      ADD_API_ROWS("SELECT ?7, ?8 FROM oauth_grants g WHERE g.domain_id = ?1 AND g.id = ?2"),
      values,
    ),
    numbered(db, "DELETE FROM oauth_grants WHERE domain_id = ?1 AND id = ?2", values),
  ];
}

/** Runs `endGrantStatements()` in one batch. True when the grant was there and is gone. */
export async function endGrant(
  db: D1Database,
  domainId: number,
  grantId: number,
  type: Parameters<typeof endGrantStatements>[3],
  audit: GrantAudit,
): Promise<boolean> {
  const results = await db.batch(endGrantStatements(db, domainId, grantId, type, audit));
  return (results[2]?.meta.changes ?? 0) === 1;
}

/**
 * Revokes one grant for a person (the Apps screen): its user, or the owner. No fresh session:
 * a revoke only takes access away. The audit row `oauth_grant_revoked` has the person who
 * revoked. Both statements check who it is, from D1. True when the grant is gone.
 */
export async function revokeGrant(
  db: D1Database,
  domainId: number,
  grantId: number,
  actor: { userId: number; ua: string | null; now: number },
): Promise<boolean> {
  const values: Param[] = [domainId, grantId, actor.userId, actor.now, actor.ua];
  const may = `(g.user_id = ?3 OR EXISTS (SELECT 1 FROM users w WHERE w.id = ?3 AND w.role = 'owner'))`;
  const [, deleted] = await db.batch([
    numbered(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?3, 'oauth_grant_revoked', ?4, ?5, ${AUDIT_TARGET}
       FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
         JOIN domains d ON d.id = g.domain_id
       WHERE g.domain_id = ?1 AND g.id = ?2 AND ${may}`,
      values,
    ),
    numbered(
      db,
      `DELETE FROM oauth_grants
       WHERE domain_id = ?1 AND id = ?2
         AND id IN (SELECT g.id FROM oauth_grants g WHERE g.domain_id = ?1 AND g.id = ?2 AND ${may})`,
      values,
    ),
  ]);
  return (deleted?.meta.changes ?? 0) === 1;
}

/** A grant as the Apps screen lists it: never a hash, a code, or the redirect URI. */
export interface GrantListRow {
  id: number;
  domain_id: number;
  user_id: number;
  /** The email address of the user (the owner's list only; null in a user's own list). */
  user_email: string | null;
  client_id: number;
  app_name: string;
  app_kind: OAuthClientKind;
  app_members: 0 | 1;
  app_disabled_at: number | null;
  resource: OAuthResource;
  scopes: string;
  created_at: number;
  expires_at: number;
  /** The end of the refresh token, or null before the code was exchanged. */
  refresh_expires_at: number | null;
  /** 1 when the code was exchanged. */
  exchanged: 0 | 1;
  last_used_at: number | null;
  /**
   * The role of the user on the domain now: `owner`, a member's role, or null with no role. A
   * grant counts only the scopes that this role allows (Q164), so the Apps screen says when it
   * gives less than the grant.
   */
  user_role: GrantRole | null;
}

const LIST_COLUMNS = `g.id, g.domain_id, g.user_id, g.client_id, c.name AS app_name,
  c.kind AS app_kind, c.members AS app_members, c.disabled_at AS app_disabled_at, g.resource,
  g.scopes, g.created_at, g.expires_at, g.refresh_expires_at,
  (g.code_used_at IS NOT NULL) AS exchanged, g.last_used_at,
  CASE WHEN u.role = 'owner' THEN 'owner' ELSE ud.role END AS user_role`;

/** The user of a grant and the user's role on the grant's domain (one row of each, by key). */
const LIST_JOINS = `JOIN oauth_clients c ON c.id = g.client_id
  JOIN users u ON u.id = g.user_id
  LEFT JOIN user_domains ud ON ud.user_id = g.user_id AND ud.domain_id = g.domain_id
    AND ${roleBeforeGrantSql("ud", "g.created_at")}`;

/** The grants of one user on one domain, newest first. At most `GRANTS_PER_USER_DOMAIN`. */
export function listUserGrants(
  db: D1Database,
  domainId: number,
  userId: number,
): Promise<GrantListRow[]> {
  return all<GrantListRow>(
    db,
    `SELECT ${LIST_COLUMNS}, NULL AS user_email
     FROM oauth_grants g ${LIST_JOINS}
     WHERE g.domain_id = ?1 AND g.user_id = ?2
     ORDER BY g.created_at DESC, g.id DESC`,
    domainId,
    userId,
  );
}

/** The grants of one page of the owner's list ("All connected apps"). */
export const GRANT_PAGE = 100;

/** Where the next page of the owner's list starts: after this user and grant. */
export interface GrantCursor {
  userId: number;
  id: number;
}

/**
 * One page of the grants of one domain, with the email address of each user (the owner's list;
 * Phase 6 review, C6): at most `limit` grants after `after`, in the order of the index
 * `oauth_grants_domain_user`, which is the user and then the grant (oldest first for each
 * user). So a page reads the rows that it returns, not every grant of the domain: an order by
 * the time of the approval has no index, and would read and sort them all for each page. One
 * grant more than `limit` is read to know whether a next page exists.
 */
export async function listDomainGrants(
  db: D1Database,
  domainId: number,
  after: GrantCursor | null = null,
  limit = GRANT_PAGE,
): Promise<{ rows: GrantListRow[]; next: GrantCursor | null }> {
  const take = Math.max(1, Math.min(Math.trunc(limit), GRANT_PAGE));
  const rows = await all<GrantListRow>(
    db,
    `SELECT ${LIST_COLUMNS}, u.email AS user_email
     FROM oauth_grants g INDEXED BY oauth_grants_domain_user ${LIST_JOINS}
     WHERE g.domain_id = ?1 AND (g.user_id, g.id) > (?2, ?3)
     ORDER BY g.user_id, g.id
     LIMIT ?4`,
    domainId,
    after?.userId ?? 0,
    after?.id ?? 0,
    take + 1,
  );
  const page = rows.slice(0, take);
  const last = page[page.length - 1];
  return {
    rows: page,
    next: rows.length > take && last ? { userId: last.user_id, id: last.id } : null,
  };
}

/** A grant of the user's own list over every domain: with the hostname of its domain. */
export interface OwnGrantRow extends GrantListRow {
  hostname: string;
}

/**
 * The grants of one user on every domain that the user can open, newest first ("Connected
 * apps"; Phase 6 review, F5): one read in place of one request for each domain. The owner has
 * every domain; another user the domains with a role row (`user_domains`). A grant on a domain
 * that the user lost is not shown here: it works for nothing, and the owner's list has it. It
 * reads the user's own grants through the index `oauth_grants_user`, at most
 * `GRANTS_PER_USER_DOMAIN` on each domain, and no grant of another user.
 */
export function listOwnGrants(db: D1Database, userId: number): Promise<OwnGrantRow[]> {
  return all<OwnGrantRow>(
    db,
    `SELECT ${LIST_COLUMNS}, NULL AS user_email, d.hostname
     FROM oauth_grants g INDEXED BY oauth_grants_user
       JOIN domains d ON d.id = g.domain_id
       ${LIST_JOINS}
     WHERE g.user_id = ?1
       AND (u.role = 'owner'
            OR EXISTS (SELECT 1 FROM user_domains m
                       WHERE m.user_id = ?1 AND m.domain_id = g.domain_id))
     ORDER BY g.created_at DESC, g.id DESC`,
    userId,
  );
}

/**
 * The grants of each app, over every domain (the registry). For each app, the count walks the
 * index `oauth_grants_client_domain` only: it covers the app and the domain, so no row of
 * `oauth_grants` is read (Phase 6 review, C6: half the rows of the read before).
 */
export async function grantCountsByClient(db: D1Database): Promise<Map<number, number>> {
  const rows = await all<{ client_id: number; n: number }>(
    db,
    `SELECT c.id AS client_id,
       (SELECT COUNT(*) FROM oauth_grants g INDEXED BY oauth_grants_client_domain
        WHERE g.client_id = c.id AND g.domain_id IN (SELECT d.id FROM domains d)) AS n
     FROM oauth_clients c`,
  );
  return new Map(rows.filter((r) => r.n > 0).map((r) => [r.client_id, r.n]));
}

/** The grants that a counted step ends on one domain ("Deletes of many grants"). */
export type GrantSet =
  | { kind: "user"; userId: number }
  | { kind: "client"; clientId: number }
  | { kind: "domain" }
  | { kind: "ids"; ids: readonly number[] };

/**
 * The IDs of a `GrantSet` on the domain `?1`, with its value in `?2`: each through an index
 * (the domain and the user, the domain and the app, the domain, or the IDs themselves).
 */
const SET_IDS: Record<GrantSet["kind"], string> = {
  user: "SELECT g.id FROM oauth_grants g WHERE g.domain_id = ?1 AND g.user_id = ?2",
  client: "SELECT g.id FROM oauth_grants g WHERE g.domain_id = ?1 AND g.client_id = ?2",
  domain: "SELECT g.id FROM oauth_grants g WHERE g.domain_id = ?1 AND ?2 = 0",
  ids: `SELECT g.id FROM oauth_grants g
        WHERE +g.domain_id = ?1 AND g.id IN (SELECT value FROM json_each(?2))`,
};

function setValue(set: GrantSet): Param {
  switch (set.kind) {
    case "user":
      return set.userId;
    case "client":
      return set.clientId;
    case "domain":
      return 0;
    case "ids":
      return JSON.stringify(set.ids);
  }
}

/** How many grants of a set are on the domain (one read, through an index). */
export async function countGrantSet(
  db: D1Database,
  domainId: number,
  set: GrantSet,
): Promise<number> {
  const row = await first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM (${SET_IDS[set.kind]})`,
    domainId,
    setValue(set),
  );
  return row?.n ?? 0;
}

/**
 * One counted step that ends at most `n` grants of a set on one domain, for the caller's batch:
 *
 * 1. The gate of the write budget (`apiBudgetGate()`, kind `full`): `n` × `GRANT_DELETE_ROWS`
 *    rows. When they do not fit, it rolls back the whole batch.
 * 2. One `oauth_grants_ended` row, only when the set has a grant (`audit.target` is a name:
 *    the app, the user's email address, or the hostname, never a hash or a full URI).
 * 3. The delete of at most `n` grants, oldest ID first.
 * 4. The rows in `write_usage.api_rows`.
 *
 * `n` is at most `GRANT_DELETE_STEP`. The caller counts the set first (`countGrantSet()`) and
 * passes `min(count, GRANT_DELETE_STEP)`, so the counted rows are never fewer than the deleted.
 */
export function endGrantSetStatements(
  db: D1Database,
  domainId: number,
  set: GrantSet,
  n: number,
  budget: { day: number; d1WriteBudget: number },
  audit: { userId: number; ua: string | null; now: number; target: string },
): D1PreparedStatement[] {
  const limit = Math.max(0, Math.min(Math.trunc(n), GRANT_DELETE_STEP));
  const rows = { rows: limit * GRANT_DELETE_ROWS, copies: [], domainId };
  const ids = SET_IDS[set.kind];
  const values: Param[] = [
    domainId,
    setValue(set),
    limit,
    audit.userId,
    audit.now,
    audit.ua,
    audit.target,
  ];
  return [
    apiBudgetGate(db, budget.day, { kind: "full", budget: budget.d1WriteBudget }, rows),
    numbered(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?4, 'oauth_grants_ended', ?5, ?6, substr(?7, 1, 200)
       WHERE ?3 > 0 AND EXISTS (${ids})`,
      values,
    ),
    numbered(
      db,
      `DELETE FROM oauth_grants
       WHERE +domain_id = ?1
         AND id IN (${ids} ORDER BY g.id LIMIT ?3)`,
      values,
    ),
    addApiRows(db, budget.day, rows),
  ];
}

/** A domain with grants of one app, and how many (the steps that end an app's grants). */
export interface DomainGrantCount {
  domain_id: number;
  hostname: string;
  n: number;
}

/**
 * The domains that have grants of an app, each with its count, in the order of their IDs. One
 * read of the domains and of the app's own grants (the index `oauth_grants_client_domain`).
 */
export function domainsWithClientGrants(
  db: D1Database,
  clientId: number,
): Promise<DomainGrantCount[]> {
  return all<DomainGrantCount>(
    db,
    `SELECT d.id AS domain_id, d.hostname, COUNT(g.id) AS n
     FROM domains d JOIN oauth_grants g ON g.domain_id = d.id AND g.client_id = ?1
     GROUP BY d.id ORDER BY d.id`,
    clientId,
  );
}

/** A domain with grants of one user: how many, and how many of them the role does not cover. */
export interface UserDomainGrants extends DomainGrantCount {
  /** Grants with no role row that is as old as the grant (`roleBeforeGrantSql()`). */
  dead: number;
}

/** What a role change or the removal of a user reads first (`userGrantReads()`). */
export interface UserGrantReads {
  /** The domains of the user's role rows. */
  roleDomains: number[];
  /** The domains that have grants of the user. */
  withGrants: UserDomainGrants[];
}

/** The role rows and the grants of a user, by domain. One D1 call. */
export async function userGrantReads(db: D1Database, userId: number): Promise<UserGrantReads> {
  const [roles, grants] = await db.batch([
    db.prepare("SELECT domain_id FROM user_domains WHERE user_id = ?1").bind(userId),
    db
      .prepare(
        `SELECT d.id AS domain_id, d.hostname, COUNT(g.id) AS n,
           COALESCE(SUM(NOT EXISTS (SELECT 1 FROM user_domains ud
                                    WHERE ud.user_id = g.user_id AND ud.domain_id = g.domain_id
                                      AND ${roleBeforeGrantSql("ud", "g.created_at")})), 0) AS dead
         FROM domains d JOIN oauth_grants g ON g.domain_id = d.id AND g.user_id = ?1
         GROUP BY d.id ORDER BY d.id`,
      )
      .bind(userId),
  ]);
  return {
    roleDomains: ((roles?.results ?? []) as { domain_id: number }[]).map((r) => r.domain_id),
    withGrants: (grants?.results ?? []) as UserDomainGrants[],
  };
}

/**
 * Ends the grants of one user on a list of domains, in the caller's batch (the removal of a
 * role, and the removal of a user; Phase 6 review, O2). No count of an earlier read limits the
 * delete: a grant that was approved after the caller's read ends too.
 *
 * 1. The gate of the write budget (kind `full`): `GRANTS_PER_USER_DOMAIN` × `GRANT_DELETE_ROWS`
 *    rows for each of `gatedDomains`, the domains that had grants when the caller read them.
 *    A domain can have no more (Q176). When the rows do not fit, the whole batch is rolled
 *    back. No gate when no domain had grants: a role removal is never refused for rows that it
 *    does not write.
 * 2. One `oauth_grants_ended` row for each domain that has such a grant, with the email address
 *    and the hostname.
 * 3. The rows of the grants that end, counted from D1, in `write_usage.api_rows`.
 * 4. The delete.
 *
 * `onlyDead`: end only the grants that no role row covers (`roleBeforeGrantSql()`). The caller
 * deletes the role rows first in the same batch. Else every grant of the user on the domains.
 */
export function endUserGrantsStatements(
  db: D1Database,
  user: { id: number; email: string },
  domainIds: readonly number[],
  o: { gatedDomains: number; onlyDead: boolean },
  budget: { day: number; d1WriteBudget: number },
  audit: { userId: number; ua: string | null; now: number },
): D1PreparedStatement[] {
  if (domainIds.length === 0) return [];
  const dead = o.onlyDead
    ? `AND NOT EXISTS (SELECT 1 FROM user_domains ud
                       WHERE ud.user_id = g.user_id AND ud.domain_id = g.domain_id
                         AND ${roleBeforeGrantSql("ud", "g.created_at")})`
    : "";
  // `?1` the user, `?2` the domains as a JSON list.
  const values: Param[] = [
    user.id,
    JSON.stringify(domainIds),
    audit.userId,
    audit.now,
    audit.ua,
    user.email,
    budget.day,
    GRANT_DELETE_ROWS,
  ];
  const gated = Math.max(0, Math.trunc(o.gatedDomains));
  const gate =
    gated === 0
      ? []
      : [
          apiBudgetGate(
            db,
            budget.day,
            { kind: "full", budget: budget.d1WriteBudget },
            {
              rows: gated * GRANTS_PER_USER_DOMAIN * GRANT_DELETE_ROWS,
              copies: [],
              domainId: domainIds[0] as number,
            },
          ),
        ];
  return [
    ...gate,
    numbered(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?3, 'oauth_grants_ended', ?4, ?5, substr(?6 || ' on ' || d.hostname, 1, 200)
       FROM domains d
       WHERE d.id IN (SELECT value FROM json_each(?2))
         AND EXISTS (SELECT 1 FROM oauth_grants g
                     WHERE g.domain_id = d.id AND g.user_id = ?1 ${dead})
       ORDER BY d.id`,
      values,
    ),
    numbered(
      db,
      `INSERT INTO write_usage (day, api_rows)
       SELECT ?7, ?8 * COUNT(*) FROM oauth_grants g
       WHERE g.user_id = ?1 AND g.domain_id IN (SELECT value FROM json_each(?2)) ${dead}
       HAVING COUNT(*) > 0
       ON CONFLICT (day) DO UPDATE SET api_rows = api_rows + excluded.api_rows`,
      values,
    ),
    numbered(
      db,
      `DELETE FROM oauth_grants
       WHERE domain_id IN (SELECT value FROM json_each(?2))
         AND id IN (SELECT g.id FROM oauth_grants g
                    WHERE g.user_id = ?1 AND g.domain_id IN (SELECT value FROM json_each(?2))
                      ${dead})`,
      values,
    ),
  ];
}

/**
 * How many grants of a user no role row covers, over every domain: what is left after a role
 * change (0, but for a grant on a domain that the change did not name). One read of the user's
 * own grants. For the last statement of the caller's batch.
 */
export function deadUserGrantsStatement(db: D1Database, userId: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM domains d JOIN oauth_grants g ON g.domain_id = d.id AND g.user_id = ?1
       WHERE NOT EXISTS (SELECT 1 FROM user_domains ud
                         WHERE ud.user_id = g.user_id AND ud.domain_id = g.domain_id
                           AND ${roleBeforeGrantSql("ud", "g.created_at")})`,
    )
    .bind(userId);
}

/** The most redirect URIs of grants that one step of a removal names (the rest: next step). */
export const REDIRECT_STEP_URIS = 200;

/**
 * Each redirect URI that a grant of an app has, on any domain (the removal of a redirect URI:
 * the code matches each with the loopback rule of `matchRedirectUri()`). One read of the app's
 * own grants. Never shown.
 */
export async function clientGrantRedirects(db: D1Database, clientId: number): Promise<string[]> {
  const rows = await all<{ redirect_uri: string }>(
    db,
    `SELECT DISTINCT g.redirect_uri FROM domains d
       JOIN oauth_grants g ON g.domain_id = d.id AND g.client_id = ?1`,
    clientId,
  );
  return rows.map((r) => r.redirect_uri);
}

/** The first domain with grants of an app that have one of some redirect URIs. */
export interface DomainRedirectGrants {
  domain_id: number;
  hostname: string;
  /** At most `limit` grants of that domain, oldest ID first. */
  ids: number[];
  /** Such grants of the app on every domain. */
  total: number;
}

/**
 * The grants of an app whose redirect URI is one of `uris`, on the first domain that has one
 * (the lowest ID), in one statement over every domain (Phase 6 review, C5: one D1 call for
 * each domain was more calls than the Workers Free plan gives a request). Null: no such grant.
 */
export async function firstDomainWithRedirects(
  db: D1Database,
  clientId: number,
  uris: readonly string[],
  limit = GRANT_DELETE_STEP,
): Promise<DomainRedirectGrants | null> {
  if (uris.length === 0) return null;
  const rows = await all<{ id: number; domain_id: number; hostname: string; total: number }>(
    db,
    `SELECT g.id, g.domain_id, d.hostname, COUNT(*) OVER () AS total
     FROM domains d JOIN oauth_grants g ON g.domain_id = d.id AND g.client_id = ?1
     WHERE g.redirect_uri IN (SELECT value FROM json_each(?2))
     ORDER BY g.domain_id, g.id
     LIMIT ?3`,
    clientId,
    JSON.stringify(uris),
    Math.max(1, Math.min(Math.trunc(limit), GRANT_DELETE_STEP)),
  );
  const first = rows[0];
  if (!first) return null;
  return {
    domain_id: first.domain_id,
    hostname: first.hostname,
    ids: rows.filter((r) => r.domain_id === first.domain_id).map((r) => r.id),
    total: first.total,
  };
}

/*
 * The daily job (docs/plan-phase-6.md, Task 14): grants that ended are deleted a day after their
 * end, for each domain, in limited steps, within the write budget. An ended grant works for
 * nothing before it is deleted: every check reads its ends. Until it is deleted, it counts in
 * the caps of Q176, so the job keeps those caps from filling with dead rows.
 */

/** A grant is deleted this long after it ended (the Apps screen shows it as ended until then). */
export const ENDED_GRANT_KEEP_MS = DAY_MS;
/** The most grants that one run of the daily job deletes on one domain. */
export const JOB_GRANTS_PER_DOMAIN = GRANT_DELETE_STEP;
/** The most grants that one run of the daily job deletes in all. */
export const JOB_GRANTS_PER_RUN = 500;
/** The domains that one run looks at. An install with more takes them in turns over the days. */
export const JOB_GRANT_DOMAINS = 50;

/**
 * SQL: true when the grant `g` ended before `before` (a parameter): the grant itself, its
 * refresh token, or its code that was never exchanged. The same ends as the `ended` state of the
 * Apps screen (src/routes/admin-api/oauth.ts). A refresh token's end is null before the exchange.
 */
function endedBeforeSql(before: string): string {
  return `(g.expires_at < ${before} OR g.refresh_expires_at < ${before}
           OR (g.code_used_at IS NULL AND g.code_expires_at < ${before}))`;
}

/** A domain of this run's turn, and how many of its grants ended before the run's line. */
export interface EndedGrantCount {
  domain_id: number;
  n: number;
  /** The grants that are not ended and still hold the hash of a used code that has expired. */
  codes: number;
}

/** The most used codes that one run of the daily job clears on one domain, and in all. */
export const JOB_CODES_PER_DOMAIN = GRANT_DELETE_STEP;
export const JOB_CODES_PER_RUN = 500;
/** The rows that the job plans for one cleared code: the row and its row in `oauth_grants_code`. */
export const CODE_CLEAR_ROWS = 2;

/**
 * SQL: true when the grant `g` holds the hash of a code that was exchanged and whose life
 * passed before `before` (a parameter), and the grant itself has not ended before it (an ended
 * grant is deleted as a whole). A refresh clears such a code too; this is for a grant that was
 * never refreshed after the code expired.
 */
/** Two counts of one domain in one integer: more grants than this are not on one domain. */
const COUNT_PACK = 1_000_000_000;

function usedCodeSql(before: string): string {
  return `(g.code_hash IS NOT NULL AND g.code_used_at IS NOT NULL
           AND g.code_expires_at < ${before} AND NOT ${endedBeforeSql(before)})`;
}

/**
 * The domains of this run's turn, each with the number of its grants that ended before `before`
 * (0 for most), in the order of the turn. One read for the first call of the run, so the
 * housekeeping step needs no call of its own. The turn is `JOB_GRANT_DOMAINS` domains in the
 * order of their IDs, starting at `today * JOB_GRANT_DOMAINS` (modulo the number of domains):
 * so each day starts where the day before ended, and every domain gets its turn within
 * ceil(domains / 50) days. Each count names one domain (the index `oauth_grants_domain_user`);
 * no read walks the grants of the install.
 */
export function endedGrantTurn(db: D1Database, before: number, today: number): D1PreparedStatement {
  // One read of the grants of each domain gives both counts, packed in one number: a second
  // subquery would read the same grants again. The CTE is materialized, so the two columns of
  // the answer do not run it two times.
  return numbered(
    db,
    `WITH turn AS MATERIALIZED (
       SELECT t.id, t.turn,
         COALESCE((SELECT SUM(${endedBeforeSql("?1")}) * ${COUNT_PACK}
                     + SUM(${usedCodeSql("?1")})
                   FROM oauth_grants g WHERE g.domain_id = t.id), 0) AS packed
       FROM (SELECT id,
               (ROW_NUMBER() OVER (ORDER BY id) - 1 - ?2 % COUNT(*) OVER () + COUNT(*) OVER ())
                 % COUNT(*) OVER () AS turn
             FROM domains) t
       WHERE t.turn < ?3)
     SELECT id AS domain_id, packed / ${COUNT_PACK} AS n, packed % ${COUNT_PACK} AS codes
     FROM turn ORDER BY turn`,
    [before, today * JOB_GRANT_DOMAINS, JOB_GRANT_DOMAINS],
  );
}

/**
 * The delete of at most `limit` grants of one domain that ended before `before`, oldest ID
 * first. The job plans `GRANT_DELETE_ROWS` rows for each, within what is left of its budget.
 * No audit row: the grant ended by itself, as an expired session does.
 */
export function deleteEndedGrants(
  db: D1Database,
  domainId: number,
  before: number,
  limit: number,
): D1PreparedStatement {
  return numbered(
    db,
    `DELETE FROM oauth_grants
     WHERE +domain_id = ?1
       AND id IN (SELECT g.id FROM oauth_grants g
                  WHERE g.domain_id = ?1 AND ${endedBeforeSql("?2")}
                  ORDER BY g.id LIMIT ?3)`,
    [domainId, before, Math.max(0, Math.min(Math.trunc(limit), JOB_GRANTS_PER_DOMAIN))],
  );
}

/**
 * Clears the code of at most `limit` grants of one domain: a code that was exchanged and
 * expired before `before` (Phase 6 review, O3). Oldest ID first. The grant goes on.
 */
export function clearUsedCodes(
  db: D1Database,
  domainId: number,
  before: number,
  limit: number,
): D1PreparedStatement {
  return numbered(
    db,
    `UPDATE oauth_grants SET code_hash = NULL, code_challenge = NULL
     WHERE +domain_id = ?1
       AND id IN (SELECT g.id FROM oauth_grants g
                  WHERE g.domain_id = ?1 AND ${usedCodeSql("?2")}
                  ORDER BY g.id LIMIT ?3)`,
    [domainId, before, Math.max(0, Math.min(Math.trunc(limit), JOB_CODES_PER_DOMAIN))],
  );
}
