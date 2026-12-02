import { all, first, run, stmt } from "./query";
import type { InviteRow, MemberRole } from "./types";

/**
 * Invites (Q45). Only the SHA-256 of a token is stored. An invite is open while it is not
 * accepted, not revoked, and not expired. Queries on `invite_domains` filter by `invite_id`.
 */

/** The SQL condition for an open invite. `?` is the time now. */
const OPEN = "accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?";

/**
 * An invite must give a role on at least one domain. `alias` is the name of the `invites`
 * row in the statement. An invite whose last domain was removed does not work.
 */
const hasDomain = (alias: string) =>
  `EXISTS (SELECT 1 FROM invite_domains idm WHERE idm.invite_id = ${alias}.id)`;

/** An open invite with this token hash and at least one domain, or null. */
export function findOpenInvite(
  db: D1Database,
  tokenHash: string,
  now: number,
): Promise<InviteRow | null> {
  return first<InviteRow>(
    db,
    `SELECT * FROM invites WHERE token_hash = ? AND ${OPEN} AND ${hasDomain("invites")}`,
    tokenHash,
    now,
  );
}

/** Stores a new accept challenge on an open invite. Returns false when it is not open. */
export async function setInviteChallenge(
  db: D1Database,
  id: number,
  challenge: string,
  challengeExpiresAt: number,
  now: number,
): Promise<boolean> {
  const r = await run(
    db,
    `UPDATE invites SET challenge = ?, challenge_expires_at = ?
     WHERE id = ? AND ${OPEN}`,
    challenge,
    challengeExpiresAt,
    id,
    now,
  );
  return r.meta.changes === 1;
}

/**
 * Invites that are not accepted and not revoked, newest first, with their domains. An
 * expired invite stays in the list until the daily job deletes it, 30 days later.
 */
export async function listPendingInvites(db: D1Database): Promise<
  (Pick<InviteRow, "id" | "email" | "created_at" | "expires_at"> & {
    domains: { domainId: number; hostname: string; role: MemberRole }[];
  })[]
> {
  const [invites, domains] = await db.batch<Record<string, unknown>>([
    stmt(
      db,
      `SELECT id, email, created_at, expires_at FROM invites
       WHERE accepted_at IS NULL AND revoked_at IS NULL
       ORDER BY created_at DESC, id DESC`,
    ),
    stmt(
      db,
      `SELECT idm.invite_id, idm.domain_id, d.hostname, idm.role FROM invite_domains idm
       JOIN invites i ON i.id = idm.invite_id
       JOIN domains d ON d.id = idm.domain_id
       WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL
       ORDER BY d.is_primary DESC, d.hostname`,
    ),
  ]);
  const byInvite = new Map<number, { domainId: number; hostname: string; role: MemberRole }[]>();
  for (const row of (domains?.results ?? []) as {
    invite_id: number;
    domain_id: number;
    hostname: string;
    role: MemberRole;
  }[]) {
    const list = byInvite.get(row.invite_id) ?? [];
    list.push({ domainId: row.domain_id, hostname: row.hostname, role: row.role });
    byInvite.set(row.invite_id, list);
  }
  return (
    (invites?.results ?? []) as Pick<InviteRow, "id" | "email" | "created_at" | "expires_at">[]
  ).map((i) => ({ ...i, domains: byInvite.get(i.id) ?? [] }));
}

/**
 * Statements that make an invite. A new invite for the same address revokes the open one
 * first (and logs that). The insert has the guard "no account has this address", and the
 * domain rows fail (NOT NULL) when the insert did nothing, so the batch is rolled back.
 */
export function createInviteStatements(
  db: D1Database,
  invite: {
    tokenHash: string;
    email: string;
    webauthnUserId: string;
    createdBy: number;
    now: number;
    expiresAt: number;
    roles: { domainId: number; role: MemberRole }[];
    ua: string | null;
  },
): D1PreparedStatement[] {
  const { now } = invite;
  return [
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?, 'invite_revoked', ?, ?, email FROM invites
       WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
      invite.createdBy,
      now,
      invite.ua,
      invite.email,
    ),
    stmt(
      db,
      `UPDATE invites SET revoked_at = ?, challenge = NULL, challenge_expires_at = NULL
       WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
      now,
      invite.email,
    ),
    stmt(
      db,
      `INSERT INTO invites (token_hash, email, webauthn_user_id, created_by, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = ?)`,
      invite.tokenHash,
      invite.email,
      invite.webauthnUserId,
      invite.createdBy,
      now,
      invite.expiresAt,
      invite.email,
    ),
    ...invite.roles.map((r) =>
      stmt(
        db,
        `INSERT INTO invite_domains (invite_id, domain_id, role)
         VALUES ((SELECT id FROM invites WHERE token_hash = ?), ?, ?)`,
        invite.tokenHash,
        r.domainId,
        r.role,
      ),
    ),
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       VALUES (?, 'invite_created', ?, ?, ?)`,
      invite.createdBy,
      now,
      invite.ua,
      invite.email,
    ),
  ];
}

/** The invite that a token hash made, after the batch, or null when the batch did nothing. */
export function findInviteByTokenHash(
  db: D1Database,
  tokenHash: string,
): Promise<Pick<InviteRow, "id" | "email" | "created_at" | "expires_at"> | null> {
  return first(
    db,
    "SELECT id, email, created_at, expires_at FROM invites WHERE token_hash = ?",
    tokenHash,
  );
}

/** Revokes an invite that is not accepted and not revoked. Returns its email, or null. */
export async function revokeInvite(
  db: D1Database,
  id: number,
  now: number,
): Promise<string | null> {
  const row = await first<{ email: string }>(
    db,
    `UPDATE invites SET revoked_at = ?, challenge = NULL, challenge_expires_at = NULL
     WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL
     RETURNING email`,
    now,
    id,
  );
  return row?.email ?? null;
}

/** The domains and roles of an invite. */
export function inviteDomains(
  db: D1Database,
  inviteId: number,
): Promise<{ id: number; hostname: string; role: MemberRole }[]> {
  return all(
    db,
    `SELECT idm.domain_id AS id, d.hostname, idm.role FROM invite_domains idm
     JOIN domains d ON d.id = idm.domain_id
     WHERE idm.invite_id = ?
     ORDER BY d.is_primary DESC, d.hostname`,
    inviteId,
  );
}

/**
 * Invites that expired at or before `before`, open or not. The daily job deletes them 30 days
 * after they expired (Q45). Their `invite_domains` rows go with them. The audit events stay.
 */
export function deleteOldInvites(db: D1Database, before: number): D1PreparedStatement {
  return stmt(db, "DELETE FROM invites WHERE expires_at <= ?", before);
}

/**
 * The statements of the accept step, in one batch (Q45), like the setup batch of Phase 1.
 * Every insert has the guard "this invite is open, not expired, has this challenge, and
 * gives a role on at least one domain" (an invite whose last domain was removed makes no
 * user: the passkey insert then fails, and the batch is rolled back):
 * - The user insert makes the user only while the guard holds. A `UNIQUE` error on
 *   `users.email` (an account made after the invite) fails the batch.
 * - The passkey insert takes the user ID through the same guard. When a second accept of
 *   the same invite runs after the first, the invite is accepted, the ID is NULL, and the
 *   insert fails (NOT NULL). So the batch is rolled back, and two accepts cannot both win.
 * - Then the roles from `invite_domains`, the recovery codes, the session, the audit event
 *   (the email address as `target`, never the token), and the invite marked as accepted.
 */
export function acceptInviteStatements(
  db: D1Database,
  a: {
    inviteId: number;
    tokenHash: string;
    challenge: string;
    webauthnUserId: string;
    email: string;
    now: number;
    passkey: {
      credentialId: string;
      publicKey: Uint8Array;
      counter: number;
      transports: string[];
      deviceType: string;
      backedUp: boolean;
      aaguid: string;
      name: string;
    };
    recoveryCodeHashes: string[];
    session: { idHash: string; expiresAt: number };
    ua: string | null;
  },
): D1PreparedStatement[] {
  const { now } = a;
  const guard = `i.id = ? AND i.token_hash = ? AND i.accepted_at IS NULL AND i.revoked_at IS NULL
       AND i.expires_at > ? AND i.challenge = ? AND i.challenge_expires_at > ?
       AND ${hasDomain("i")}`;
  const g = [a.inviteId, a.tokenHash, now, a.challenge, now] as const;
  const user = "(SELECT id FROM users WHERE webauthn_user_id = ?)";
  return [
    stmt(
      db,
      `INSERT INTO users (email, webauthn_user_id, role, created_at)
       SELECT i.email, i.webauthn_user_id, 'viewer', ? FROM invites i WHERE ${guard}`,
      now,
      ...g,
    ),
    stmt(
      db,
      `INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, device_type,
         backed_up, aaguid, name, created_at)
       VALUES ((SELECT u.id FROM invites i JOIN users u ON u.webauthn_user_id = i.webauthn_user_id
                WHERE ${guard}), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...g,
      a.passkey.credentialId,
      a.passkey.publicKey,
      a.passkey.counter,
      JSON.stringify(a.passkey.transports),
      a.passkey.deviceType,
      a.passkey.backedUp ? 1 : 0,
      a.passkey.aaguid,
      a.passkey.name,
      now,
    ),
    stmt(
      db,
      `INSERT INTO user_domains (user_id, domain_id, role, created_at)
       SELECT u.id, idm.domain_id, idm.role, ? FROM invite_domains idm
       JOIN invites i ON i.id = idm.invite_id
       JOIN users u ON u.webauthn_user_id = i.webauthn_user_id
       WHERE ${guard}`,
      now,
      ...g,
    ),
    ...a.recoveryCodeHashes.map((h) =>
      stmt(
        db,
        `INSERT INTO recovery_codes (user_id, code_hash) VALUES (${user}, ?)`,
        a.webauthnUserId,
        h,
      ),
    ),
    stmt(
      db,
      `INSERT INTO sessions (id_hash, user_id, created_at, expires_at, ua_summary)
       VALUES (?, ${user}, ?, ?, ?)`,
      a.session.idHash,
      a.webauthnUserId,
      now,
      a.session.expiresAt,
      a.ua,
    ),
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       VALUES (${user}, 'invite_accepted', ?, ?, ?)`,
      a.webauthnUserId,
      now,
      a.ua,
      a.email,
    ),
    stmt(
      db,
      `UPDATE invites SET accepted_at = ?, user_id = ${user}, challenge = NULL,
         challenge_expires_at = NULL
       WHERE id = ? AND accepted_at IS NULL`,
      now,
      a.webauthnUserId,
      a.inviteId,
    ),
  ];
}
