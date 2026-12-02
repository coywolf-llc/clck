import { listDomains } from "../db/domains";
import type { DomainRole, DomainRow, UserRow } from "../db/types";
import { findDomainWithRole, listMemberDomains } from "../db/user-domains";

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

/**
 * The domain and the user's role on it, or null when the user may not see it. A domain that
 * does not exist and a domain without a membership give the same null, so an answer does
 * not show that a domain exists.
 */
export async function domainAccess(
  db: D1Database,
  user: Pick<UserRow, "id" | "role">,
  domainId: number,
): Promise<{ domain: DomainRow; role: DomainRole } | null> {
  if (!Number.isSafeInteger(domainId) || domainId <= 0) return null;
  const row = await findDomainWithRole(db, domainId, user.id);
  if (!row) return null;
  const { member_role, ...domain } = row;
  if (isOwnerUser(user)) return { domain, role: "owner" };
  if (member_role !== "editor" && member_role !== "viewer") return null;
  return { domain, role: member_role };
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
