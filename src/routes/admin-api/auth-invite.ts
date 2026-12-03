import { INVITE_CHALLENGE_TTL_MS, inviteTokenHash } from "../../auth/invites";
import { generateRecoveryCodes, hashRecoveryCode } from "../../auth/recovery-codes";
import { prepareSession } from "../../auth/sessions";
import { registrationOptions, verifyRegistration } from "../../auth/webauthn";
import { acceptInviteStatements, findOpenInvite, setInviteChallenge } from "../../db/invites";
import { findUserByEmail, findUserByWebAuthnId } from "../../db/users";
import { json, jsonError } from "../../http/errors";
import type { AdminApp } from "./index";
import { AUTH_BODY_MAX, jsonBody, PASSKEY_BODY_MAX } from "./index";
import { passkeyName } from "./passkey-name";

/**
 * Accept an invite (Q45). No session. The token comes in the POST body, never in a URL: the
 * link has it after `#`, and the accept screen reads it from `location.hash`. The paths are
 * under `/admin/api/auth/`, so the optional sign-in rate-limiting rule covers them.
 *
 * An unknown, used, revoked, or expired token, and an address that has an account, all get
 * the same 404.
 */

const INVALID = () =>
  jsonError(404, "invite_invalid", "This invite link does not work. Ask the owner for a new one.");

const isConstraintError = (error: unknown) =>
  error instanceof Error && /constraint failed/i.test(error.message);

export function inviteRoutes(app: AdminApp): void {
  // Checks the token and stores a new challenge on the invite (5 minutes). Returns the email
  // address and the passkey creation options.
  app.post("/auth/invite/options", async (c) => {
    const body = await jsonBody(c.req.raw, AUTH_BODY_MAX);
    const hash = await inviteTokenHash(body.token);
    const now = Date.now();
    const invite = hash ? await findOpenInvite(c.env.DB, hash, now) : null;
    if (!invite || (await findUserByEmail(c.env.DB, invite.email))) return INVALID();
    const options = await registrationOptions(
      c.env,
      { email: invite.email, webauthnUserId: invite.webauthn_user_id },
      [],
    );
    const stored = await setInviteChallenge(
      c.env.DB,
      invite.id,
      options.challenge,
      now + INVITE_CHALLENGE_TTL_MS,
      now,
    );
    if (!stored) return INVALID();
    return json({ email: invite.email, options });
  });

  // Verifies the passkey. Then one batch makes the user, the passkey, the roles, 10 recovery
  // codes, and a session (acceptInviteStatements). The cookie is sent only after the batch.
  app.post("/auth/invite/verify", async (c) => {
    const body = await jsonBody(c.req.raw, PASSKEY_BODY_MAX);
    const hash = await inviteTokenHash(body.token);
    const now = Date.now();
    const invite = hash ? await findOpenInvite(c.env.DB, hash, now) : null;
    if (!hash || !invite) return INVALID();
    if (
      !invite.challenge ||
      invite.challenge_expires_at === null ||
      invite.challenge_expires_at <= now
    ) {
      return jsonError(400, "challenge_expired", "This step expired. Try again.");
    }
    const passkey = await verifyRegistration(
      c.env,
      new URL(c.req.url),
      body.response,
      invite.challenge,
    );
    const codes = generateRecoveryCodes();
    const hashes = await Promise.all(codes.map(hashRecoveryCode));
    const session = await prepareSession(c.env, now);
    const ua = c.get("ua");
    try {
      await c.env.DB.batch(
        acceptInviteStatements(c.env.DB, {
          inviteId: invite.id,
          tokenHash: hash,
          challenge: invite.challenge,
          webauthnUserId: invite.webauthn_user_id,
          email: invite.email,
          now,
          passkey: { ...passkey, name: passkeyName(body.name, ua) },
          recoveryCodeHashes: hashes,
          session,
          ua,
        }),
      );
    } catch (error) {
      // A second accept of the same invite, or an account with this address that was made
      // after the invite: nothing was written.
      if (isConstraintError(error)) return INVALID();
      throw error;
    }
    const user = await findUserByWebAuthnId(c.env.DB, invite.webauthn_user_id);
    if (!user) return INVALID();
    return json(
      { user: { id: user.id, email: user.email, role: user.role }, recoveryCodes: codes },
      201,
      { "Set-Cookie": session.setCookie },
    );
  });
}
