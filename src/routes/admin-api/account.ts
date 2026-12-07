import { createChallenge, useChallenge } from "../../auth/challenges";
import { decrypt, encrypt } from "../../auth/crypto";
import { logEvent } from "../../auth/events";
import { hashPassword, passwordProblem } from "../../auth/password";
import { generateRecoveryCodes, hashRecoveryCode } from "../../auth/recovery-codes";
import { clearCookieHeader, SESSION_COOKIE } from "../../auth/sessions";
import { checkTotp, newTotpSecret, totpUri } from "../../auth/totp";
import { registrationOptions, verifyRegistration } from "../../auth/webauthn";
import {
  countUserPasskeys,
  deletePasskey,
  findPasskeyByCredentialId,
  listUserPasskeys,
  renamePasskey,
} from "../../db/passkeys";
import { run } from "../../db/query";
import { replaceRecoveryCodes } from "../../db/recovery-codes";
import { deleteOtherSessions, deleteUserSession, listUserSessions } from "../../db/sessions";
import { deleteTotp, findTotp, savePendingTotp, useTotpStep } from "../../db/totp";
import {
  deleteAllTrustedBrowsers,
  deleteTrustedBrowser,
  listTrustedBrowsers,
} from "../../db/trusted-browsers";
import { setConfirmDelete, setPasswordHash } from "../../db/users";
import { json, jsonError } from "../../http/errors";
import { onlyKnownFields, ServiceError } from "../../links/service";
import type { AdminApp } from "./index";
import { jsonBody, requireFresh, requireSession } from "./index";
import { passkeyName } from "./passkey-name";

/**
 * After a change to a password or an authenticator app: no browser stays trusted, and
 * every other session ends. The current session stays.
 */
async function revokeAfterCredentialChange(
  db: D1Database,
  session: { user_id: number; id_hash: string },
): Promise<void> {
  await deleteAllTrustedBrowsers(db, session.user_id);
  await deleteOtherSessions(db, session.user_id, session.id_hash);
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Sign-in methods and sessions of the signed-in user (spec section 10). */
export function accountRoutes(app: AdminApp): void {
  app.use("/account/*", requireSession());

  // Passkeys
  app.get("/account/passkeys", async (c) => {
    const rows = await listUserPasskeys(c.env.DB, c.get("session").user_id);
    return json({
      passkeys: rows.map((p) => ({
        id: p.id,
        name: p.name,
        createdAt: iso(p.created_at),
        lastUsedAt: iso(p.last_used_at),
        backedUp: p.backed_up === 1,
        deviceType: p.device_type,
      })),
    });
  });

  app.post("/account/passkeys/options", requireFresh, async (c) => {
    const { user } = c.get("session");
    const existing = await listUserPasskeys(c.env.DB, user.id);
    const options = await registrationOptions(
      c.env,
      { email: user.email, webauthnUserId: user.webauthn_user_id },
      existing,
    );
    const challengeId = await createChallenge(c.env.DB, "passkey_register", {
      userId: user.id,
      challenge: options.challenge,
    });
    return json({ challengeId, options });
  });

  app.post("/account/passkeys/verify", requireFresh, async (c) => {
    const { user } = c.get("session");
    const body = await jsonBody(c.req.raw);
    const challenge = await useChallenge(c.env.DB, body.challengeId, "passkey_register");
    if (!challenge?.challenge || challenge.user_id !== user.id) {
      return jsonError(400, "challenge_expired", "This step expired. Try again.");
    }
    const passkey = await verifyRegistration(
      c.env,
      new URL(c.req.url),
      body.response,
      challenge.challenge,
    );
    if (await findPasskeyByCredentialId(c.env.DB, passkey.credentialId)) {
      return jsonError(409, "passkey_exists", "This passkey is already added.");
    }
    const now = Date.now();
    await run(
      c.env.DB,
      `INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, device_type,
         backed_up, aaguid, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      user.id,
      passkey.credentialId,
      passkey.publicKey,
      passkey.counter,
      JSON.stringify(passkey.transports),
      passkey.deviceType,
      passkey.backedUp ? 1 : 0,
      passkey.aaguid,
      passkeyName(body.name, c.get("ua")),
      now,
    );
    await logEvent(c.env.DB, user.id, "passkey_added", c.get("ua"), now);
    return json({ ok: true }, 201);
  });

  app.patch("/account/passkeys/:id", async (c) => {
    const body = await jsonBody(c.req.raw);
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
    if (!name) return jsonError(400, "invalid_name", "Type a name.");
    const ok = await renamePasskey(
      c.env.DB,
      c.get("session").user_id,
      Number(c.req.param("id")),
      name,
    );
    if (!ok) return jsonError(404, "not_found", "There is no such passkey.");
    await logEvent(c.env.DB, c.get("session").user_id, "passkey_renamed", c.get("ua"));
    return json({ ok: true });
  });

  app.delete("/account/passkeys/:id", requireFresh, async (c) => {
    const { user } = c.get("session");
    // A user always keeps at least one passkey (spec section 10). Password sign-in can
    // be locked by anyone who knows the email address, so it cannot be the only method.
    if ((await countUserPasskeys(c.env.DB, user.id)) <= 1) {
      return jsonError(
        409,
        "last_passkey",
        "This is your last passkey. Add another passkey first.",
      );
    }
    if (!(await deletePasskey(c.env.DB, user.id, Number(c.req.param("id"))))) {
      return jsonError(404, "not_found", "There is no such passkey.");
    }
    // A removed passkey may have made other sessions: end them.
    await deleteOtherSessions(c.env.DB, user.id, c.get("session").id_hash);
    await logEvent(c.env.DB, user.id, "passkey_removed", c.get("ua"));
    return new Response(null, { status: 204 });
  });

  // Authenticator app (TOTP)
  app.post("/account/totp/start", requireFresh, async (c) => {
    const { user } = c.get("session");
    const existing = await findTotp(c.env.DB, user.id);
    if (existing?.confirmed_at) {
      return jsonError(
        409,
        "totp_exists",
        "An authenticator app is already set up. Remove it first.",
      );
    }
    const secret = newTotpSecret();
    await savePendingTotp(c.env.DB, user.id, await encrypt(c.env, secret, `totp:${user.id}`));
    return json({ secret, uri: totpUri(secret, user.email) });
  });

  app.post("/account/totp/confirm", requireFresh, async (c) => {
    const { user } = c.get("session");
    const body = await jsonBody(c.req.raw);
    const row = await findTotp(c.env.DB, user.id);
    if (!row || row.confirmed_at) {
      return jsonError(400, "totp_not_started", "Start the authenticator app setup first.");
    }
    const secret = await decrypt(c.env, row.secret_encrypted, `totp:${user.id}`);
    const step = checkTotp(secret, typeof body.code === "string" ? body.code : "", null);
    if (step === null || !(await useTotpStep(c.env.DB, user.id, step, Date.now()))) {
      return jsonError(
        400,
        "invalid_code",
        "The code is not correct. Check the time on your device.",
      );
    }
    await logEvent(c.env.DB, user.id, "totp_enabled", c.get("ua"));
    return json({ ok: true });
  });

  app.delete("/account/totp", requireFresh, async (c) => {
    const { user } = c.get("session");
    if ((await countUserPasskeys(c.env.DB, user.id)) === 0) {
      return jsonError(
        409,
        "last_method",
        "Add a passkey before you remove the authenticator app.",
      );
    }
    // A password needs an authenticator app, so the password goes too.
    await deleteTotp(c.env.DB, user.id);
    if (user.password_hash !== null) {
      await setPasswordHash(c.env.DB, user.id, null);
      await logEvent(c.env.DB, user.id, "password_removed", c.get("ua"));
    }
    await revokeAfterCredentialChange(c.env.DB, c.get("session"));
    await logEvent(c.env.DB, user.id, "totp_removed", c.get("ua"));
    return new Response(null, { status: 204 });
  });

  // Password
  app.put("/account/password", requireFresh, async (c) => {
    const { user } = c.get("session");
    if (!(await findTotp(c.env.DB, user.id))?.confirmed_at) {
      return jsonError(
        409,
        "totp_required",
        "Set up an authenticator app before you set a password.",
      );
    }
    const body = await jsonBody(c.req.raw);
    const password = typeof body.password === "string" ? body.password : "";
    const problem = passwordProblem(password);
    if (problem) return jsonError(400, "invalid_password", problem);
    await setPasswordHash(c.env.DB, user.id, await hashPassword(c.env, password));
    await revokeAfterCredentialChange(c.env.DB, c.get("session"));
    await logEvent(c.env.DB, user.id, "password_set", c.get("ua"));
    return json({ ok: true });
  });

  app.delete("/account/password", requireFresh, async (c) => {
    const { user } = c.get("session");
    if ((await countUserPasskeys(c.env.DB, user.id)) === 0) {
      return jsonError(409, "last_method", "Add a passkey before you remove the password.");
    }
    await setPasswordHash(c.env.DB, user.id, null);
    await revokeAfterCredentialChange(c.env.DB, c.get("session"));
    await logEvent(c.env.DB, user.id, "password_removed", c.get("ua"));
    return new Response(null, { status: 204 });
  });

  // Recovery codes
  app.post("/account/recovery-codes", requireFresh, async (c) => {
    const { user } = c.get("session");
    const codes = generateRecoveryCodes();
    const hashes = await Promise.all(codes.map(hashRecoveryCode));
    await c.env.DB.batch(replaceRecoveryCodes(c.env.DB, { userId: user.id }, hashes));
    await logEvent(c.env.DB, user.id, "recovery_codes_made", c.get("ua"));
    return json({ recoveryCodes: codes });
  });

  // Sessions and trusted browsers
  app.get("/account/sessions", async (c) => {
    const session = c.get("session");
    const now = Date.now();
    const [rows, trusted] = await Promise.all([
      listUserSessions(c.env.DB, session.user_id, now),
      listTrustedBrowsers(c.env.DB, session.user_id, now),
    ]);
    return json({
      sessions: rows.map((s) => ({
        id: s.id_hash,
        current: s.id_hash === session.id_hash,
        browser: s.ua_summary,
        createdAt: iso(s.created_at),
        expiresAt: iso(s.expires_at),
      })),
      trustedBrowsers: trusted.map((t) => ({
        id: t.id_hash,
        browser: t.ua_summary,
        createdAt: iso(t.created_at),
        expiresAt: iso(t.expires_at),
      })),
    });
  });

  app.delete("/account/sessions/:id", async (c) => {
    const session = c.get("session");
    const id = c.req.param("id");
    if (!(await deleteUserSession(c.env.DB, session.user_id, id))) {
      return jsonError(404, "not_found", "There is no such session.");
    }
    await logEvent(c.env.DB, session.user_id, "session_revoked", c.get("ua"));
    const headers = new Headers();
    if (id === session.id_hash) headers.set("Set-Cookie", clearCookieHeader(SESSION_COOKIE));
    return new Response(null, { status: 204, headers });
  });

  app.delete("/account/trusted-browsers/:id", async (c) => {
    if (!(await deleteTrustedBrowser(c.env.DB, c.get("session").user_id, c.req.param("id")))) {
      return jsonError(404, "not_found", "There is no such browser.");
    }
    return new Response(null, { status: 204 });
  });

  // "Ask before links are deleted" (docs/spec.md section 12): a choice of the user's own
  // screens, for every role, on every device. The server checks the same things for each
  // delete either way, so the change needs no fresh session and writes no audit row. The
  // state is `confirmDelete` in `/admin/api/me`.
  app.put("/account/confirm-delete", async (c) => {
    const body = await jsonBody(c.req.raw, 8 * 1024);
    onlyKnownFields(body, ["on"]);
    if (typeof body.on !== "boolean") {
      throw new ServiceError(400, "invalid_request", "on must be true or false.", "on");
    }
    await setConfirmDelete(c.env.DB, c.get("session").user_id, body.on);
    return json({ on: body.on });
  });
}
