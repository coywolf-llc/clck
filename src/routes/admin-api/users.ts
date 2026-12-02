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
import { domainsWithUserGrants } from "../../db/oauth-grants";
import { all, stmt } from "../../db/query";
import type { MemberRole } from "../../db/types";
import { listAllMemberships, replaceUserDomains } from "../../db/user-domains";
import { findUserByEmail, findUserById } from "../../db/users";
import { json, jsonError } from "../../http/errors";
import { adminOrigin } from "../../http/host";
import { ServiceError } from "../../links/service";
import { runGated, userGrantSteps } from "../../oauth/grants";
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
  // list takes all access away. The change applies on the user's next request. A domain that
  // the user loses also loses the user's app grants (Phase 6, "Deletes of many grants"): they
  // end in counted steps, in the batch of the change, behind the budget gate (`429` and no
  // change when the rows do not fit). At most 100 grants in one request: while grants of
  // removed domains are left, the answer is `202` and the same request goes on. The roles
  // change in the first request, so the user has no access from then on.
  app.patch("/users/:id", requireFresh, async (c) => {
    const user = await findUserById(c.env.DB, idOf(c.req.param("id")));
    if (!user) return jsonError(404, "not_found", "There is no such user.");
    if (user.role === "owner") {
      return jsonError(409, "owner", "The owner has every domain. The owner's role cannot change.");
    }
    const roles = await parseRoles(c.env.DB, (await jsonBody(c.req.raw)).domains);
    const now = Date.now();
    const audit = { userId: c.get("session").user_id, ua: c.get("ua"), now };
    const kept = new Set(roles.map((r) => r.domainId));
    const pending = (await domainsWithUserGrants(c.env.DB, user.id)).filter(
      (d) => !kept.has(d.domain_id),
    );
    const step = userGrantSteps(c.env.DB, pending, user, readConfig(c.env).d1WriteBudget, audit);
    await runGated(
      c.env.DB,
      [
        ...step.statements,
        ...replaceUserDomains(c.env.DB, user.id, roles, now),
        stmt(
          c.env.DB,
          `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
           VALUES (?, 'user_roles_changed', ?, ?, ?)`,
          audit.userId,
          now,
          audit.ua,
          user.email,
        ),
      ],
      now,
    );
    if (step.left > 0) return json({ done: false, grantsLeft: step.left }, 202);
    return json({ ok: true });
  });

  // Removes a user after the owner typed the user's email address (Q63). The foreign keys
  // delete the passkeys, sessions, trusted browsers, recovery codes, TOTP, and memberships,
  // and set `created_by` to NULL on links and tokens. The user's links stay.
  //
  // A user with app grants (Phase 6, "Deletes of many grants"): the grants end first, one
  // domain after the other, at most 100 in one request, in counted steps behind the budget
  // gate (`429` and no change when the rows do not fit). While grants are left, the answer is
  // `202` and the same request goes on. The first request also takes every way in away: the
  // sessions, the trusted browsers, the passkeys, TOTP, the recovery codes, and the
  // memberships, so the user cannot sign in or use a grant while the steps run. The audit row
  // `user_removed` is written first in each request, as before.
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
    const now = Date.now();
    const db = c.env.DB;
    const audit = { userId: c.get("session").user_id, ua: c.get("ua"), now };
    const pending = await domainsWithUserGrants(db, user.id);
    const step = userGrantSteps(db, pending, user, readConfig(c.env).d1WriteBudget, audit);
    // The guard keeps the owner's row in every statement.
    const notOwner = "EXISTS (SELECT 1 FROM users WHERE id = ?1 AND role <> 'owner')";
    const lockOut =
      pending.length === 0
        ? []
        : [
            "sessions",
            "trusted_browsers",
            "passkeys",
            "totp",
            "recovery_codes",
            "user_domains",
          ].map((table) =>
            stmt(db, `DELETE FROM ${table} WHERE user_id = ?1 AND ${notOwner}`, user.id),
          );
    const statements = [
      // The audit event first, in the same batch.
      stmt(
        db,
        `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
         SELECT ?, 'user_removed', ?, ?, email FROM users WHERE id = ? AND role <> 'owner'`,
        audit.userId,
        now,
        audit.ua,
        user.id,
      ),
      ...lockOut,
      ...step.statements,
    ];
    if (step.left > 0) {
      await runGated(db, statements, now);
      return json({ done: false, grantsLeft: step.left }, 202);
    }
    // RETURNING: D1 also counts the rows that the foreign keys delete in `meta.changes`.
    const results = await runGated(
      db,
      [
        ...statements,
        stmt(db, "DELETE FROM users WHERE id = ? AND role <> 'owner' RETURNING id", user.id),
      ],
      now,
    );
    if (results[results.length - 1]?.results.length !== 1) {
      return jsonError(404, "not_found", "There is no such user.");
    }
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
