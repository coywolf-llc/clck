import { normalizeEmail } from "../../../shared/email";
import { randomId } from "../../auth/crypto";
import { logEvent } from "../../auth/events";
import { INVITE_TTL_MS, inviteLink, newInviteToken } from "../../auth/invites";
import { readConfig } from "../../config";
import { listDomains } from "../../db/domains";
import {
  createInviteStatements,
  findInviteByTokenHash,
  inviteDomains,
  listPendingInvites,
  revokeInvite,
} from "../../db/invites";
import {
  deadUserGrantsStatement,
  type UserGrantReads,
  userGrantReads,
} from "../../db/oauth-grants";
import { all, stmt } from "../../db/query";
import type { MemberRole } from "../../db/types";
import { listAllMemberships, replaceUserDomains } from "../../db/user-domains";
import { findUserByEmail, findUserById } from "../../db/users";
import { json, jsonError } from "../../http/errors";
import { adminOrigin } from "../../http/host";
import { ServiceError } from "../../links/service";
import { runGated, StepRace, userGrantEndStatements } from "../../oauth/grants";
import type { AdminApp } from "./index";
import { jsonBody, requireFresh, requireSession } from "./index";

/**
 * Users, roles, and invites (Q44, Q45, Q63). Owner only. Making an invite, changing roles,
 * and removing a user need a session younger than 15 minutes. Revoking an invite does not,
 * because it only takes access away. The owner's own row cannot be changed or removed here.
 */

const iso = (ms: number) => new Date(ms).toISOString();

/** A positive integer ID from the path, or -1 (never a row). */
function idOf(value: string): number {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : -1;
}

/**
 * The roles in a request body: `[{ id: <domain ID>, role: "editor" | "viewer" }]`. Each
 * domain at most one time, and each domain must exist. `owner` is never a role here: there
 * is one owner, and an invite or a role change cannot make one.
 */
async function parseRoles(
  db: D1Database,
  value: unknown,
): Promise<{ domainId: number; role: MemberRole }[]> {
  if (!Array.isArray(value)) {
    throw new ServiceError(400, "invalid_roles", "domains is a list of { id, role }.", "domains");
  }
  const known = new Set((await listDomains(db)).map((d) => d.id));
  const out: { domainId: number; role: MemberRole }[] = [];
  for (const item of value) {
    const id = (item as { id?: unknown } | null)?.id;
    const role = (item as { role?: unknown } | null)?.role;
    if (typeof id !== "number" || !known.has(id)) {
      throw new ServiceError(400, "invalid_domain", "There is no such domain.", "domains");
    }
    if (role !== "editor" && role !== "viewer") {
      throw new ServiceError(400, "invalid_role", "A role is editor or viewer.", "domains");
    }
    if (out.some((r) => r.domainId === id)) {
      throw new ServiceError(400, "invalid_roles", "Each domain can have one role.", "domains");
    }
    out.push({ domainId: id, role });
  }
  return out;
}

const isConstraintError = (error: unknown) =>
  error instanceof Error && /constraint failed/i.test(error.message);

/**
 * The batch of a role change, with what the route read before (`userGrantReads()`): the role
 * rows that go, the grants that no role row covers then, the new role rows, the audit row, and
 * the count of the grants that are left. Returns that count (0: done).
 */
export async function changeUserRoles(
  db: D1Database,
  user: { id: number; email: string },
  roles: { domainId: number; role: MemberRole }[],
  read: UserGrantReads,
  config: { d1WriteBudget: number },
  audit: { userId: number; ua: string | null; now: number },
): Promise<number> {
  const kept = new Set(roles.map((r) => r.domainId));
  const [dropRoles, ...newRoles] = replaceUserDomains(db, user.id, roles, audit.now);
  const results = await runGated(
    db,
    [
      dropRoles as D1PreparedStatement,
      ...userGrantEndStatements(db, user, read, kept, config.d1WriteBudget, audit),
      ...newRoles,
      stmt(
        db,
        `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
         VALUES (?, 'user_roles_changed', ?, ?, ?)`,
        audit.userId,
        audit.now,
        audit.ua,
        user.email,
      ),
      deadUserGrantsStatement(db, user.id),
    ],
    audit.now,
  );
  return (results[results.length - 1]?.results[0] as { n?: number } | undefined)?.n ?? 0;
}

/**
 * The batch of the removal of a user, with what the route read before: the audit row, every
 * grant of the user, and the user. `removed`, `gone` (no such user), or the grants that are
 * left when a grant arrived after the read and the foreign key rolled the batch back.
 */
export async function removeUser(
  db: D1Database,
  user: { id: number; email: string },
  read: UserGrantReads,
  config: { d1WriteBudget: number },
  audit: { userId: number; ua: string | null; now: number },
): Promise<"removed" | "gone" | { left: number }> {
  try {
    const results = await runGated(
      db,
      [
        // The audit event first, in the same batch. The guard keeps the owner's row.
        stmt(
          db,
          `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
           SELECT ?, 'user_removed', ?, ?, email FROM users WHERE id = ? AND role <> 'owner'`,
          audit.userId,
          audit.now,
          audit.ua,
          user.id,
        ),
        ...userGrantEndStatements(db, user, read, null, config.d1WriteBudget, audit),
        // RETURNING: D1 also counts the rows that the foreign keys delete in `meta.changes`.
        stmt(db, "DELETE FROM users WHERE id = ? AND role <> 'owner' RETURNING id", user.id),
      ],
      audit.now,
    );
    return results[results.length - 1]?.results.length === 1 ? "removed" : "gone";
  } catch (e) {
    if (!(e instanceof StepRace)) throw e;
    // Nothing was written. A grant that the batch did not name: the next request reads it.
    const left = (await userGrantReads(db, user.id)).withGrants.reduce((sum, d) => sum + d.n, 0);
    if (left === 0) throw e;
    return { left };
  }
}

export function userRoutes(app: AdminApp): void {
  for (const path of ["/users", "/users/*", "/invites", "/invites/*"]) {
    app.use(path, requireSession("owner"));
  }

  // Users with their domains and roles. The owner has every domain and no role rows.
  app.get("/users", async (c) => {
    const [users, memberships] = await Promise.all([
      all<{ id: number; email: string; role: string; created_at: number }>(
        c.env.DB,
        "SELECT id, email, role, created_at FROM users ORDER BY role = 'owner' DESC, email",
      ),
      listAllMemberships(c.env.DB),
    ]);
    return json({
      users: users.map((u) => ({
        id: u.id,
        email: u.email,
        owner: u.role === "owner",
        createdAt: iso(u.created_at),
        domains: memberships
          .filter((m) => m.user_id === u.id)
          .map((m) => ({ id: m.domain_id, hostname: m.hostname, role: m.role })),
      })),
    });
  });

  // Sets every role of a user: domains that are not in the list lose their row. An empty
  // list takes all access away. The change applies on the user's next request.
  //
  // A domain that the user loses also loses the user's app grants (Phase 6, "Deletes of many
  // grants"; review O1 and O2), in the batch of the change, behind the budget gate (`429` and
  // no change when the rows do not fit). The role rows go first, then every grant of the user
  // that no role row covers ends, on the domains that lost a row and on the domains where an
  // earlier removal left grants. New role rows come after, so a role that is given back never
  // finds an old grant. The last statement counts what is left: `202` while it is not 0, and
  // the same request goes on.
  app.patch("/users/:id", requireFresh, async (c) => {
    const user = await findUserById(c.env.DB, idOf(c.req.param("id")));
    if (!user) return jsonError(404, "not_found", "There is no such user.");
    if (user.role === "owner") {
      return jsonError(409, "owner", "The owner has every domain. The owner's role cannot change.");
    }
    const roles = await parseRoles(c.env.DB, (await jsonBody(c.req.raw)).domains);
    const audit = { userId: c.get("session").user_id, ua: c.get("ua"), now: Date.now() };
    const read = await userGrantReads(c.env.DB, user.id);
    const left = await changeUserRoles(c.env.DB, user, roles, read, readConfig(c.env), audit);
    if (left > 0) return json({ done: false, grantsLeft: left }, 202);
    return json({ ok: true });
  });

  // Removes a user after the owner typed the user's email address (Q63). The foreign keys
  // delete the passkeys, sessions, trusted browsers, recovery codes, TOTP, and memberships,
  // and set `created_by` to NULL on links and tokens. The user's links stay.
  //
  // A user with app grants (Phase 6, "Deletes of many grants"; review O2 and O4): every grant
  // of the user ends in the same batch, behind the budget gate (`429` and no change when the
  // rows do not fit), with the audit row `user_removed` first. No foreign key deletes a grant.
  // So when a grant is left that the batch did not name (it arrived after the read), D1 rolls
  // the batch back: the answer is `202`, and the same request goes on.
  app.delete("/users/:id", requireFresh, async (c) => {
    const user = await findUserById(c.env.DB, idOf(c.req.param("id")));
    if (!user) return jsonError(404, "not_found", "There is no such user.");
    if (user.role === "owner") {
      return jsonError(409, "owner", "The owner cannot be removed.");
    }
    const body = await jsonBody(c.req.raw);
    const typed = typeof body.confirm === "string" ? body.confirm.trim().toLowerCase() : "";
    if (typed === "" || typed !== user.email) {
      return jsonError(400, "confirm_mismatch", `To confirm, type ${user.email} exactly.`);
    }
    const db = c.env.DB;
    const audit = { userId: c.get("session").user_id, ua: c.get("ua"), now: Date.now() };
    const read = await userGrantReads(db, user.id);
    const result = await removeUser(db, user, read, readConfig(c.env), audit);
    if (result === "gone") return jsonError(404, "not_found", "There is no such user.");
    if (result !== "removed") return json({ done: false, grantsLeft: result.left }, 202);
    return new Response(null, { status: 204 });
  });

  // Invites that are not accepted and not revoked. Never the token: only its hash is stored.
  app.get("/invites", async (c) => {
    const now = Date.now();
    const invites = await listPendingInvites(c.env.DB);
    return json({
      invites: invites.map((i) => ({
        id: i.id,
        email: i.email,
        createdAt: iso(i.created_at),
        expiresAt: iso(i.expires_at),
        expired: i.expires_at <= now,
        domains: i.domains.map((d) => ({ id: d.domainId, hostname: d.hostname, role: d.role })),
      })),
    });
  });

  // Makes an invite (Q45): an email address and a role for each chosen domain. The link is
  // in this response one time. CLCK sends no email: the owner sends the link.
  app.post("/invites", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw);
    const email = normalizeEmail(body.email);
    if (!email) return jsonError(400, "invalid_email", "Type a valid email address.");
    const roles = await parseRoles(c.env.DB, body.domains);
    if (roles.length === 0) {
      return jsonError(400, "no_domains", "Give the user a role on at least one domain.");
    }
    const exists = () =>
      jsonError(409, "user_exists", "This email address already has an account.");
    if (await findUserByEmail(c.env.DB, email)) return exists();

    const { token, hash } = await newInviteToken();
    const now = Date.now();
    try {
      await c.env.DB.batch(
        createInviteStatements(c.env.DB, {
          tokenHash: hash,
          email,
          webauthnUserId: randomId(32),
          createdBy: c.get("session").user_id,
          now,
          expiresAt: now + INVITE_TTL_MS,
          roles,
          ua: c.get("ua"),
        }),
      );
    } catch (error) {
      // An account with this address was made after the check above: the invite insert did
      // nothing and the role rows failed, so nothing was written.
      if (isConstraintError(error) && (await findUserByEmail(c.env.DB, email))) return exists();
      throw error;
    }
    const invite = await findInviteByTokenHash(c.env.DB, hash);
    if (!invite) return exists();
    return json(
      {
        invite: {
          id: invite.id,
          email: invite.email,
          createdAt: iso(invite.created_at),
          expiresAt: iso(invite.expires_at),
          expired: false,
          domains: await inviteDomains(c.env.DB, invite.id),
        },
        // Shown one time. The token is after `#`, so a browser never sends it to a server.
        link: inviteLink(adminOrigin(c.env, new URL(c.req.url)), token),
      },
      201,
    );
  });

  // Revokes an invite. No fresh session: it only takes access away.
  app.delete("/invites/:id", async (c) => {
    const email = await revokeInvite(c.env.DB, idOf(c.req.param("id")), Date.now());
    if (email === null) return jsonError(404, "not_found", "There is no such open invite.");
    await logEvent(
      c.env.DB,
      c.get("session").user_id,
      "invite_revoked",
      c.get("ua"),
      Date.now(),
      email,
    );
    return new Response(null, { status: 204 });
  });
}
