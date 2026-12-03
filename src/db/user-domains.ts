import { all, stmt } from "./query";
import type { DomainRow, MemberRole } from "./types";

/**
 * Roles for each domain (Q44). The owner has no rows: the owner has every domain. For every
 * other user, the `user_domains` row decides, and no row means no access. Queries on this
 * table filter by `user_id` or `domain_id`.
 */

/**
 * A domain and the role on it of the user of a session, named by the hash of the session ID:
 * the session must not have expired at `now`. No row when the domain does not exist. It goes in one
 * `db.batch()` with the read of the session (`sessionDomainAccess()` in src/auth/access.ts),
 * so a request for a domain needs one D1 call for both. Without such a session the user is
 * NULL, so no role is found; the caller refuses the request from the session read first.
 */
export function domainWithSessionRoleStatement(
  db: D1Database,
  domainId: number,
  idHash: string,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT d.*, ud.role AS member_role FROM domains d
     LEFT JOIN user_domains ud ON ud.domain_id = d.id
       AND ud.user_id = (SELECT s.user_id FROM sessions s WHERE s.id_hash = ?2 AND s.expires_at > ?3)
     WHERE d.id = ?1`,
    domainId,
    idHash,
    now,
  );
}

/** The domains of a user who is not the owner, each with the user's role. */
export function listMemberDomains(
  db: D1Database,
  userId: number,
): Promise<(DomainRow & { member_role: MemberRole })[]> {
  return all<DomainRow & { member_role: MemberRole }>(
    db,
    `SELECT d.*, ud.role AS member_role FROM user_domains ud
     JOIN domains d ON d.id = ud.domain_id
     WHERE ud.user_id = ?
     ORDER BY d.is_primary DESC, d.hostname`,
    userId,
  );
}

/** Every membership, with the hostname, for the users screen (owner only). */
export function listAllMemberships(
  db: D1Database,
): Promise<{ user_id: number; domain_id: number; hostname: string; role: MemberRole }[]> {
  return all(
    db,
    `SELECT ud.user_id, ud.domain_id, d.hostname, ud.role FROM user_domains ud
     JOIN domains d ON d.id = ud.domain_id
     ORDER BY ud.user_id, d.is_primary DESC, d.hostname`,
  );
}

/** The number of members of each domain that has any (the owner is not counted here). */
export async function memberCounts(db: D1Database): Promise<Map<number, number>> {
  const rows = await all<{ domain_id: number; n: number }>(
    db,
    "SELECT domain_id, COUNT(*) AS n FROM user_domains GROUP BY domain_id",
  );
  return new Map(rows.map((r) => [r.domain_id, r.n]));
}

/**
 * Statements that set every role of a user who is not the owner: rows of other domains go,
 * and each given domain gets its role. The guard on every statement: the user exists and is
 * not the owner, so the owner never gets a row.
 */
export function replaceUserDomains(
  db: D1Database,
  userId: number,
  roles: { domainId: number; role: MemberRole }[],
  now: number,
): D1PreparedStatement[] {
  const keep = roles.map((r) => r.domainId);
  return [
    stmt(
      db,
      `DELETE FROM user_domains WHERE user_id = ?
       AND domain_id NOT IN (SELECT value FROM json_each(?))`,
      userId,
      JSON.stringify(keep),
    ),
    ...roles.map((r) =>
      stmt(
        db,
        `INSERT INTO user_domains (user_id, domain_id, role, created_at)
         SELECT u.id, ?, ?, ? FROM users u WHERE u.id = ? AND u.role <> 'owner'
         ON CONFLICT (user_id, domain_id) DO UPDATE SET role = excluded.role`,
        r.domainId,
        r.role,
        now,
        userId,
      ),
    ),
  ];
}
