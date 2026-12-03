import { normalizeEmail } from "../../../shared/email";
import { challengeData, createChallenge, useChallenge } from "../../auth/challenges";
import { ConfigError, randomId, timingSafeEqualText } from "../../auth/crypto";
import { generateRecoveryCodes, hashRecoveryCode } from "../../auth/recovery-codes";
import { createSession } from "../../auth/sessions";
import { registrationOptions, verifyRegistration } from "../../auth/webauthn";
import { ensurePrimaryStatements } from "../../db/domains";
import { insertPasskeyForHandle } from "../../db/passkeys";
import { stmt } from "../../db/query";
import { replaceRecoveryCodes } from "../../db/recovery-codes";
import { findUserByWebAuthnId, hasAnyUser } from "../../db/users";
import type { AppEnv } from "../../env";
import { json, jsonError } from "../../http/errors";
import { primaryHostname } from "../../http/host";
import type { AdminApp } from "./index";
import { AUTH_BODY_MAX, jsonBody, PASSKEY_BODY_MAX } from "./index";
import { passkeyName } from "./passkey-name";

/** Setup is open while no user exists and SETUP_TOKEN is set. */
async function setupOpen(env: AppEnv): Promise<boolean> {
  return Boolean(env.SETUP_TOKEN) && !(await hasAnyUser(env.DB));
}

const CLOSED = () => jsonError(404, "setup_closed", "Not available.");

const SETUP_TOKEN_MIN = 16;

/** Throws ConfigError (500) when SETUP_TOKEN is too short to be safe. */
async function tokenOk(env: AppEnv, token: unknown): Promise<boolean> {
  if ((env.SETUP_TOKEN ?? "").length < SETUP_TOKEN_MIN) {
    throw new ConfigError(
      `The SETUP_TOKEN secret is too short. Set a token of at least ${SETUP_TOKEN_MIN} characters with: npx wrangler secret put SETUP_TOKEN`,
    );
  }
  return (
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= 1024 &&
    (await timingSafeEqualText(token, env.SETUP_TOKEN ?? ""))
  );
}

interface SetupData {
  email: string;
  webauthnUserId: string;
}

/**
 * First run (spec section 10): the setup token, an email address, and a passkey make
 * the owner account, the primary domain row, and 10 recovery codes.
 */
export function setupRoutes(app: AdminApp): void {
  app.get("/setup/status", async (c) => json({ available: await setupOpen(c.env) }));

  app.post("/setup/options", async (c) => {
    if (!(await setupOpen(c.env))) return CLOSED();
    const body = await jsonBody(c.req.raw, AUTH_BODY_MAX);
    if (!(await tokenOk(c.env, body.token))) {
      return jsonError(403, "bad_token", "The setup token is not correct.");
    }
    const email = normalizeEmail(body.email);
    if (!email) return jsonError(400, "invalid_email", "Type a valid email address.");
    const webauthnUserId = randomId(32);
    const options = await registrationOptions(c.env, { email, webauthnUserId }, []);
    const challengeId = await createChallenge(c.env.DB, "setup", {
      challenge: options.challenge,
      data: { email, webauthnUserId } satisfies SetupData,
    });
    return json({ challengeId, options });
  });

  app.post("/setup/verify", async (c) => {
    if (!(await setupOpen(c.env))) return CLOSED();
    const body = await jsonBody(c.req.raw, PASSKEY_BODY_MAX);
    if (!(await tokenOk(c.env, body.token))) {
      return jsonError(403, "bad_token", "The setup token is not correct.");
    }
    const challenge = await useChallenge(c.env.DB, body.challengeId, "setup");
    if (!challenge?.challenge) {
      return jsonError(400, "challenge_expired", "The setup step expired. Start again.");
    }
    const { email, webauthnUserId } = challengeData<SetupData>(challenge);
    const url = new URL(c.req.url);
    const passkey = await verifyRegistration(c.env, url, body.response, challenge.challenge);
    const now = Date.now();
    const codes = generateRecoveryCodes();
    const hashes = await Promise.all(codes.map(hashRecoveryCode));
    const ua = c.get("ua");
    const db = c.env.DB;

    try {
      await db.batch([
        // Makes the owner only when no user exists, so two setups cannot both win.
        stmt(
          db,
          `INSERT INTO users (email, webauthn_user_id, role, created_at)
           SELECT ?, ?, 'owner', ? WHERE NOT EXISTS (SELECT 1 FROM users)`,
          email,
          webauthnUserId,
          now,
        ),
        // Fails (NOT NULL) when the insert above did nothing, which rolls back the batch.
        insertPasskeyForHandle(
          db,
          webauthnUserId,
          { ...passkey, name: passkeyName(body.name, ua) },
          now,
        ),
        ...ensurePrimaryStatements(db, primaryHostname(c.env), now),
        ...replaceRecoveryCodes(db, { webauthnUserId }, hashes),
        stmt(
          db,
          `INSERT INTO auth_events (user_id, type, created_at, ua_summary)
           VALUES ((SELECT id FROM users WHERE webauthn_user_id = ?), 'setup', ?, ?)`,
          webauthnUserId,
          now,
          ua,
        ),
      ]);
    } catch {
      return CLOSED();
    }

    const user = await findUserByWebAuthnId(db, webauthnUserId);
    if (!user) return CLOSED();
    const { setCookie } = await createSession(c.env, user.id, ua, now);
    return json(
      { user: { id: user.id, email: user.email, role: user.role }, recoveryCodes: codes },
      201,
      { "Set-Cookie": setCookie },
    );
  });
}
