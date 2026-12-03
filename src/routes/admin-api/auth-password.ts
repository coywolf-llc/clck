import { normalizeEmail } from "../../../shared/email";
import {
  createChallenge,
  dropChallenge,
  readChallenge,
  SECOND_FACTOR_TTL_MS,
} from "../../auth/challenges";
import { decrypt } from "../../auth/crypto";
import { logEvent } from "../../auth/events";
import { NO_USER_ID, recordSuccess, release, reserve } from "../../auth/lockout";
import { dummyVerify, verifyPassword } from "../../auth/password";
import { hashRecoveryCode } from "../../auth/recovery-codes";
import { createSession } from "../../auth/sessions";
import { checkTotp } from "../../auth/totp";
import { isTrustedBrowser, trustBrowser } from "../../auth/trusted-browsers";
import { useRecoveryCode } from "../../db/recovery-codes";
import { findTotp, useTotpStep } from "../../db/totp";
import type { UserRow } from "../../db/types";
import { findUserByEmail, findUserById } from "../../db/users";
import type { AppEnv } from "../../env";
import { json, jsonError } from "../../http/errors";
import type { AdminApp } from "./index";
import { AUTH_BODY_MAX, jsonBody } from "./index";

const WRONG_PASSWORD =
  "The email or password is not correct. After 5 failed attempts, sign-in is locked for 15 minutes.";
const WRONG_CODE =
  "The code is not correct. After 5 failed attempts, sign-in is locked for 15 minutes.";

const invalidCredentials = () => jsonError(401, "invalid_credentials", WRONG_PASSWORD);

/** True when the user has a confirmed authenticator app. */
async function hasTotp(env: AppEnv, userId: number): Promise<boolean> {
  return Boolean((await findTotp(env.DB, userId))?.confirmed_at);
}

/** Checks an authenticator-app code and uses it, so it works one time. */
export async function useTotpCode(env: AppEnv, user: UserRow, code: string): Promise<boolean> {
  const row = await findTotp(env.DB, user.id);
  if (!row?.confirmed_at) return false;
  const secret = await decrypt(env, row.secret_encrypted, `totp:${user.id}`);
  const step = checkTotp(secret, code, row.last_used_step);
  if (step === null) return false;
  return useTotpStep(env.DB, user.id, step, null);
}

/**
 * Email and password, then a second factor (spec section 10). An unknown email, an
 * account without a password, a locked account, and a wrong password give the same
 * answer and take about the same time: each path runs one user read, one attempt
 * reservation, and one password hash. The audit row is written after the answer.
 *
 * An attempt is reserved before the password or the code is checked (see lockout.ts),
 * so requests in parallel cannot get more than 5 checks.
 */
export function passwordRoutes(app: AdminApp): void {
  app.post("/auth/password", async (c) => {
    const body = await jsonBody(c.req.raw, AUTH_BODY_MAX);
    const password = typeof body.password === "string" ? body.password : "";
    const email = normalizeEmail(body.email);
    const found = email ? await findUserByEmail(c.env.DB, email) : null;
    const user = found?.password_hash && password.length > 0 ? found : null;
    const ua = c.get("ua");

    // For no user, this runs the same statement and changes nothing.
    const reserved = await reserve(c.env.DB, user?.id ?? NO_USER_ID);
    if (!user?.password_hash || !reserved) {
      await dummyVerify(c.env, password);
      return invalidCredentials();
    }
    if (!(await verifyPassword(c.env, password, user.password_hash))) {
      c.executionCtx.waitUntil(logEvent(c.env.DB, user.id, "sign_in_failed", ua).catch(() => {}));
      return invalidCredentials();
    }
    // A password always needs an authenticator app (spec section 10).
    // That state should not exist. It must not use up attempts, so give this one back.
    if (!(await hasTotp(c.env, user.id))) {
      await release(c.env.DB, user.id);
      return invalidCredentials();
    }

    if (await isTrustedBrowser(c.env, c.req.raw, user.id)) {
      await recordSuccess(c.env.DB, user.id);
      await logEvent(c.env.DB, user.id, "sign_in_password", ua);
      const { setCookie } = await createSession(c.env, user.id, ua);
      return json({ user: { id: user.id, email: user.email, role: user.role } }, 200, {
        "Set-Cookie": setCookie,
      });
    }

    // The password was right: give the attempt back. Failed attempts stay counted, so
    // a correct password does not give more second-factor attempts.
    await release(c.env.DB, user.id);
    const pendingId = await createChallenge(
      c.env.DB,
      "second_factor",
      { userId: user.id },
      SECOND_FACTOR_TTL_MS,
    );
    return json({ secondFactor: true, pendingId });
  });

  app.post("/auth/second-factor", async (c) => {
    const body = await jsonBody(c.req.raw, AUTH_BODY_MAX);
    const pending = await readChallenge(c.env.DB, body.pendingId, "second_factor");
    if (!pending?.user_id) {
      return jsonError(400, "challenge_expired", "The sign-in step expired. Start again.");
    }
    const user = await findUserById(c.env.DB, pending.user_id);
    if (!user) return jsonError(400, "challenge_expired", "The sign-in step expired. Start again.");
    const ua = c.get("ua");
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const method = body.method === "recovery" ? "recovery" : "totp";

    if (!(await reserve(c.env.DB, user.id))) return jsonError(401, "invalid_code", WRONG_CODE);
    const ok =
      code.length > 0 &&
      (method === "recovery"
        ? await useRecoveryCode(c.env.DB, user.id, await hashRecoveryCode(code), Date.now())
        : await useTotpCode(c.env, user, code));
    if (!ok) {
      c.executionCtx.waitUntil(logEvent(c.env.DB, user.id, "sign_in_failed", ua).catch(() => {}));
      return jsonError(401, "invalid_code", WRONG_CODE);
    }

    await dropChallenge(c.env.DB, body.pendingId as string);
    await recordSuccess(c.env.DB, user.id);
    if (method === "recovery") await logEvent(c.env.DB, user.id, "recovery_code_used", ua);
    await logEvent(c.env.DB, user.id, "sign_in_password", ua);
    const headers = new Headers();
    headers.append("Set-Cookie", (await createSession(c.env, user.id, ua)).setCookie);
    if (body.trust === true) headers.append("Set-Cookie", await trustBrowser(c.env, user.id, ua));
    return json({ user: { id: user.id, email: user.email, role: user.role } }, 200, headers);
  });
}
