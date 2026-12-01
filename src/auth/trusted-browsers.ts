import { findTrustedBrowser, insertTrustedBrowser } from "../db/trusted-browsers";
import type { AppEnv } from "../env";
import { randomId, sha256Hex, signValue, verifySignedValue } from "./crypto";
import { cookieHeader, readCookie } from "./sessions";

/**
 * "Trust this browser" (spec section 10, plan Q12): a separate cookie for 30 days that
 * skips the second factor after a correct password. It stays after sign-out.
 */
export const TRUST_COOKIE = "__Host-clck_trust";
export const TRUST_MS = 30 * 24 * 60 * 60 * 1000;

export async function trustBrowser(
  env: AppEnv,
  userId: number,
  uaSummary: string | null,
  now = Date.now(),
): Promise<string> {
  const id = randomId();
  await insertTrustedBrowser(env.DB, {
    id_hash: await sha256Hex(id),
    user_id: userId,
    created_at: now,
    expires_at: now + TRUST_MS,
    ua_summary: uaSummary,
  });
  return cookieHeader(TRUST_COOKIE, await signValue(env, id), TRUST_MS / 1000);
}

/** True when the request has a valid trust cookie for this user. */
export async function isTrustedBrowser(
  env: AppEnv,
  request: Request,
  userId: number,
  now = Date.now(),
): Promise<boolean> {
  const value = readCookie(request, TRUST_COOKIE);
  if (!value) return false;
  const id = await verifySignedValue(env, value);
  if (!id) return false;
  return (await findTrustedBrowser(env.DB, await sha256Hex(id), userId, now)) !== null;
}
