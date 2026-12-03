import { normalizeEmail } from "../../../shared/email";
import { logEvent } from "../../auth/events";
import { NO_USER_ID, recordSuccess, reserve } from "../../auth/lockout";
import { hashRecoveryCode } from "../../auth/recovery-codes";
import { createSession } from "../../auth/sessions";
import { countUnusedRecoveryCodes, useRecoveryCode } from "../../db/recovery-codes";
import { findUserByEmail } from "../../db/users";
import { json, jsonError } from "../../http/errors";
import type { AdminApp } from "./index";
import { AUTH_BODY_MAX, jsonBody } from "./index";

const WRONG_RECOVERY =
  "The email or recovery code is not correct. After 5 failed attempts, sign-in is locked for 15 minutes.";

/**
 * Account recovery (spec section 10): an email address and a recovery code sign in
 * without a password or a passkey, so a user who lost every passkey can add a new one.
 * A code has about 59 bits, and the lock allows 5 attempts in 15 minutes.
 *
 * An unknown email, a wrong or used code, and a locked account give the same answer and
 * do the same work: one user read, one attempt reservation, one code hash, and one
 * recovery-code statement. The audit row is written after the answer. The attempt is
 * reserved before the code is checked (see lockout.ts), so requests in parallel cannot
 * get more than 5 checks. This route never sets the trust cookie.
 */
export function recoveryRoutes(app: AdminApp): void {
  app.post("/auth/recovery", async (c) => {
    const body = await jsonBody(c.req.raw, AUTH_BODY_MAX);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const email = normalizeEmail(body.email);
    const found = email ? await findUserByEmail(c.env.DB, email) : null;
    const user = found && code.length > 0 ? found : null;
    const ua = c.get("ua");

    // For no user, both statements run the same way and change nothing.
    const reserved = await reserve(c.env.DB, user?.id ?? NO_USER_ID);
    const hash = await hashRecoveryCode(code);
    const checked = user && reserved ? user.id : NO_USER_ID;
    const ok = await useRecoveryCode(c.env.DB, checked, hash, Date.now());
    if (!user || !reserved || !ok) {
      if (user && reserved) {
        c.executionCtx.waitUntil(logEvent(c.env.DB, user.id, "sign_in_failed", ua).catch(() => {}));
      }
      return jsonError(401, "invalid_credentials", WRONG_RECOVERY);
    }

    await recordSuccess(c.env.DB, user.id);
    await logEvent(c.env.DB, user.id, "recovery_code_used", ua);
    const { setCookie } = await createSession(c.env, user.id, ua);
    return json(
      {
        user: { id: user.id, email: user.email, role: user.role },
        recovered: true,
        recoveryCodesLeft: await countUnusedRecoveryCodes(c.env.DB, user.id),
      },
      200,
      { "Set-Cookie": setCookie },
    );
  });
}
