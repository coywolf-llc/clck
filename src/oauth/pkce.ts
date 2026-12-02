import { b64url, sha256, timingSafeEqual, utf8 } from "../auth/crypto";

/**
 * PKCE with S256 only (RFC 7636; OAuth 2.1 draft 17 section 4.1.1: "S256 is the only such
 * method", and `plain` is not allowed). A request without `code_challenge_method` would be
 * `plain` under RFC 7636, so it is refused too.
 */

/** `code_verifier`: 43 to 128 unreserved characters (RFC 7636 section 4.1). */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** An S256 `code_challenge`: base64url of a SHA-256, so exactly 43 characters. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** True for the one method that is served. */
export function isChallengeMethod(value: string | null | undefined): boolean {
  return value === "S256";
}

/** True for a value that an S256 challenge can be. */
export function isChallenge(value: string | null | undefined): value is string {
  return typeof value === "string" && CHALLENGE.test(value);
}

/** True for a value that a verifier can be. */
export function isVerifier(value: string | null | undefined): value is string {
  return typeof value === "string" && VERIFIER.test(value);
}

/** `BASE64URL(SHA256(ASCII(code_verifier)))` (RFC 7636 section 4.2). */
export async function s256(verifier: string): Promise<string> {
  return b64url(await sha256(utf8(verifier)));
}

/**
 * True when the verifier fits the stored challenge (RFC 7636 section 4.6), compared in
 * constant time. A verifier of the wrong form is false, with no hash.
 */
export async function verifyPkce(
  verifier: string | null | undefined,
  challenge: string,
): Promise<boolean> {
  if (!isVerifier(verifier) || !isChallenge(challenge)) return false;
  return timingSafeEqual(utf8(await s256(verifier)), utf8(challenge));
}
