import { b64url, randomBytes, sha256Hex } from "./crypto";

/**
 * Invite tokens (Q45). A token is 32 random bytes in base64url (43 characters). The database
 * has only its SHA-256. The link puts the token after `#`, so a browser never sends it in a
 * request line: the accept screen reads it from `location.hash` and sends it in a POST body.
 * The token is never logged, never stored in an audit event, and never in an error.
 */

/** An invite ends 7 days after it was made (spec section 10). */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The daily job deletes an invite this long after it expired (Q45, H). */
export const INVITE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** The WebAuthn challenge of the accept step works for 5 minutes. */
export const INVITE_CHALLENGE_TTL_MS = 5 * 60 * 1000;

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A new invite token and its hash. Show the token one time. Store only the hash. */
export async function newInviteToken(): Promise<{ token: string; hash: string }> {
  const token = b64url(randomBytes(TOKEN_BYTES));
  return { token, hash: await sha256Hex(token) };
}

/** The hash of a token from a request, or null when it cannot be a token. */
export async function inviteTokenHash(value: unknown): Promise<string | null> {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) return null;
  return sha256Hex(value);
}

/** The invite link: `<admin origin>/admin/invite#<token>`. */
export function inviteLink(adminOrigin: string, token: string): string {
  return `${adminOrigin}/admin/invite#${token}`;
}
