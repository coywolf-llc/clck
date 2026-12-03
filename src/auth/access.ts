import { listDomains } from "../db/domains";
import {
  findSession,
  type SessionUserRow,
  type SessionWithUser,
  sessionOfRow,
  sessionStatement,
} from "../db/sessions";
import type { DomainRole, DomainRow, MemberRole, UserRow } from "../db/types";
import { domainWithSessionRoleStatement, listMemberDomains } from "../db/user-domains";
import type { AppEnv } from "../env";
import { sessionHash } from "./sessions";

/**
 * Who may do what (Q44). The owner (`users.role = 'owner'`) has every domain. For every other
 * user, only the `user_domains` row decides: `editor` or `viewer` on that domain, and no row
 * means no access. `users.role` of such a user is `viewer`, and it gives nothing: no code
 * reads `editor` from it. The role is read from D1 on every request, with the session. It is
 * never in the session cookie, and it never comes from the client.
 */

const RANK: Record<DomainRole, number> = { viewer: 1, editor: 2, owner: 3 };

export function isOwnerUser(user: Pick<UserRow, "role">): boolean {
  return user.role === "owner";
}

/** True when `role` allows what `needed` allows. */
export function roleAllows(role: DomainRole, needed: DomainRole): boolean {
  return RANK[role] >= RANK[needed];
}

type DomainAccess = { domain: DomainRow; role: DomainRole };
type DomainRoleRow = DomainRow & { member_role: MemberRole | null };

const isDomainId = (id: number) => Number.isSafeInteger(id) && id > 0;

/**
 * The domain and the user's role on it, or null when the user may not see it: the owner has
 * every domain, and any other user needs a role. A domain that does not exist and a domain
 * without a membership give the same null, so an answer does not show that a domain exists.
 */
function accessOfRow(row: DomainRoleRow | null, user: Pick<UserRow, "role">): DomainAccess | null {
  if (!row) return null;
  const { member_role, ...domain } = row;
  if (isOwnerUser(user)) return { domain, role: "owner" };
  if (member_role !== "editor" && member_role !== "viewer") return null;
  return { domain, role: member_role };
}

/**
 * The session of a request and the access of its user to a domain, in one D1 call: the read of
 * the session and the read of the domain with the role go in one `db.batch()`, where the
 * second statement finds the user through the same session row:
 * - `session` is null without a valid cookie or a session that has not expired. Then `access`
 *   is null too, and the caller answers `401` before it looks at the domain.
 * - `access` is null for a domain that does not exist, an ID that is not a domain ID, and a
 *   user who is not the owner and has no role on the domain.
 * The owner is known from the user row of the session read, never from the second statement.
 */
export async function sessionDomainAccess(
  env: AppEnv,
  request: Request,
  domainId: number,
  now = Date.now(),
): Promise<{ session: SessionWithUser | null; access: DomainAccess | null }> {
  const idHash = await sessionHash(env, request);
  if (!idHash) return { session: null, access: null };
  if (!isDomainId(domainId)) {
    return { session: await findSession(env.DB, idHash, now), access: null };
  }
  const [sessions, domains] = await env.DB.batch<SessionUserRow | DomainRoleRow>([
    sessionStatement(env.DB, idHash, now),
    domainWithSessionRoleStatement(env.DB, domainId, idHash, now),
  ]);
  const session = sessionOfRow(sessions?.results[0] as SessionUserRow | undefined);
  if (!session) return { session: null, access: null };
  const row = (domains?.results[0] as DomainRoleRow | undefined) ?? null;
  return { session, access: accessOfRow(row, session.user) };
}

/** The domains that a user may see, each with the user's role. */
export async function visibleDomains(
  db: D1Database,
  user: Pick<UserRow, "id" | "role">,
): Promise<{ domain: DomainRow; role: DomainRole }[]> {
  if (isOwnerUser(user)) {
    return (await listDomains(db)).map((domain) => ({ domain, role: "owner" as const }));
  }
  return (await listMemberDomains(db, user.id)).map(({ member_role, ...domain }) => ({
    domain,
    role: member_role,
  }));
}
