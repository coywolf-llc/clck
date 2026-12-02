import type { AppEnv } from "../env";
import { b64url, fromB64url, hmac, pepperKey, randomBytes, timingSafeEqual, utf8 } from "./crypto";

/**
 * Password hashing (spec section 10, plan Q1).
 * PBKDF2-SHA256 at 100,000 iterations, the most that Workers allow. The input is an
 * HMAC of the password with a key derived from ENCRYPTION_KEY (a pepper), so a copy of
 * the database alone is not enough to test passwords. The algorithm and parameters are
 * part of the stored value, so the count can go up later.
 *
 * Format: `pbkdf2-sha256$i=<iterations>$p=<pepper version>$<salt>$<hash>`
 *
 * A link password (docs/plan-phase-4.md, Q102) uses the same functions and the same format.
 */

/**
 * The length rules are in shared/link-rules.ts, so a link password (Q102) and the admin
 * forms use the same rules.
 */
export { PASSWORD_MAX, PASSWORD_MIN, passwordProblem } from "../../shared/link-rules";

export const ITERATIONS = 100_000;

async function derive(
  env: AppEnv,
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array> {
  const peppered = await hmac(await pepperKey(env), utf8(password.normalize("NFC")));
  const material = await crypto.subtle.importKey(
    "raw",
    peppered as Uint8Array<ArrayBuffer>,
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(env: AppEnv, password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(env, password, salt, ITERATIONS);
  return `pbkdf2-sha256$i=${ITERATIONS}$p=1$${b64url(salt)}$${b64url(hash)}`;
}

export async function verifyPassword(
  env: AppEnv,
  password: string,
  stored: string,
): Promise<boolean> {
  const m = /^pbkdf2-sha256\$i=(\d+)\$p=1\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(stored);
  if (!m) return false;
  const iterations = Number(m[1]);
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > ITERATIONS) return false;
  const hash = await derive(env, password, fromB64url(m[2] as string), iterations);
  return timingSafeEqual(hash, fromB64url(m[3] as string));
}

/** The same work as a verify, for an unknown email, so the answer takes the same time. */
export async function dummyVerify(env: AppEnv, password: string): Promise<void> {
  await derive(env, password, new Uint8Array(16), ITERATIONS);
}
