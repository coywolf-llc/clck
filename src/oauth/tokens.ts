import { REGISTERED_CLIENT_ID } from "../../shared/oauth";
import { sha256, sha256Hex } from "../auth/crypto";

/**
 * Codes, tokens, client IDs, and client secrets of the OAuth server (docs/plan-phase-6.md,
 * "The token endpoint", Q158). Each is random text from `crypto.getRandomValues()` with a
 * prefix of its kind. D1 has only SHA-256 hashes, each with a text of its kind in front, so the
 * same random text gives another hash for each kind. No code, token, or secret is in a log, an
 * error, an audit row, or an answer, except the one answer that gives it out.
 *
 * | Thing         | Format                                     | Lifetime                         |
 * |---------------|--------------------------------------------|----------------------------------|
 * | Code          | `clck_ac_` + 43                            | 60 seconds, one use              |
 * | Access token  | `clck_at_` + 22 (handle) + 40 (secret)     | 60 minutes                       |
 * | Refresh token | `clck_rt_` + 22 (handle) + 40 (secret)     | new at each use; 30 days unused  |
 * | Grant         | —                                          | 90 days from the approval        |
 * | Client ID     | `clck_app_` + 22                           | —                                |
 * | Client secret | `clck_cs_` + 40                            | until the owner makes a new one  |
 *
 * The characters are letters and digits only (about 5.95 bits each): a code has about 256 bits,
 * the secret part of a token and a client secret about 238. An API token is `clck_` and 40
 * letters and digits with no `_` (src/auth/api-tokens.ts), so no OAuth text is ever taken for
 * one, and the other way round (`tokenKind()`).
 */

export const CODE_TTL_MS = 60_000;
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 30 * 86_400_000;
export const GRANT_TTL_MS = 90 * 86_400_000;

/** The seconds of `expires_in` in a token answer. */
export const ACCESS_TTL_SECONDS = ACCESS_TTL_MS / 1000;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** `n` random letters and digits, with no bias (rejection sampling). */
export function randomText(n: number): string {
  const size = ALPHABET.length;
  const limit = 256 - (256 % size);
  const out: string[] = [];
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(Math.max(16, n * 2)))) {
      if (b < limit && out.length < n) out.push(ALPHABET[b % size] as string);
    }
  }
  return out.join("");
}

const HANDLE = 22;
const SECRET = 40;
const CODE = 43;

const FORMS = {
  code: /^clck_ac_[A-Za-z0-9]{43}$/,
  access: /^clck_at_[A-Za-z0-9]{62}$/,
  refresh: /^clck_rt_[A-Za-z0-9]{62}$/,
  client_secret: /^clck_cs_[A-Za-z0-9]{40}$/,
  client_id: REGISTERED_CLIENT_ID,
  api: /^clck_[A-Za-z0-9]{40}$/,
} as const;

export type TokenKind = keyof typeof FORMS;

/**
 * The kind of a text by its exact form, or null. An API token, a code, an access token, a
 * refresh token, a client ID, and a client secret never have the same form.
 */
export function tokenKind(text: string): TokenKind | null {
  if (text.length > 100) return null;
  for (const kind of Object.keys(FORMS) as TokenKind[]) {
    if (FORMS[kind].test(text)) return kind;
  }
  return null;
}

/** The text that goes in front of each kind before its hash. */
const HASH_PREFIX = {
  code: "clck-oauth-ac:",
  access: "clck-oauth-at:",
  access_handle: "clck-oauth-at-handle:",
  refresh: "clck-oauth-rt:",
  refresh_handle: "clck-oauth-rt-handle:",
  client_secret: "clck-oauth-cs:",
} as const;

export type HashKind = keyof typeof HASH_PREFIX;

/** The SHA-256 (hex) of a text of one kind. The same text gives another hash for each kind. */
export function oauthHash(kind: HashKind, text: string): Promise<string> {
  return sha256Hex(`${HASH_PREFIX[kind]}${text}`);
}

/** A new code (`clck_ac_` + 43) and its hash. */
export async function makeCode(): Promise<{ code: string; hash: string }> {
  const code = `clck_ac_${randomText(CODE)}`;
  return { code, hash: await oauthHash("code", code) };
}

/** A token with its handle: the text, and the hashes of the handle and of the whole token. */
export interface HandleToken {
  token: string;
  handleHash: string;
  hash: string;
}

/**
 * A new access token or refresh token. With `handle`, the handle of the grant is kept (a
 * refresh keeps both handles: section 2, so no indexed column changes); without it, a new one.
 */
export async function makeHandleToken(
  kind: "access" | "refresh",
  handle: string = randomText(HANDLE),
): Promise<HandleToken & { handle: string }> {
  const token = `clck_${kind === "access" ? "at" : "rt"}_${handle}${randomText(SECRET)}`;
  return {
    token,
    handle,
    handleHash: await oauthHash(kind === "access" ? "access_handle" : "refresh_handle", handle),
    hash: await oauthHash(kind, token),
  };
}

/**
 * The hashes of a token that a client sent: the hash of its handle (to find the grant) and of
 * the whole token (to compare). Null when the text is not a token of this kind.
 */
export async function hashSentToken(
  kind: "access" | "refresh",
  text: string,
): Promise<{ handleHash: string; hash: string } | null> {
  if (tokenKind(text) !== kind) return null;
  const handle = text.slice("clck_at_".length, "clck_at_".length + HANDLE);
  return {
    handleHash: await oauthHash(kind === "access" ? "access_handle" : "refresh_handle", handle),
    hash: await oauthHash(kind, text),
  };
}

/**
 * The handle of the access token of a grant, from the handle of its refresh token. A refresh
 * keeps both handles (no indexed column changes), and only the hash of the access handle is
 * stored, so the access handle must come from the refresh token that the refresh presents. It
 * is a one-way function of the refresh handle (SHA-256, about 131 bits): an access token never
 * tells the handle of its refresh token, so a holder of an access token cannot send a refresh
 * token with the right handle and end the grant as a "reuse". 22 letters and digits, with no
 * bias (bytes of 248 or more are skipped, and a counter makes more bytes when needed).
 */
export async function accessHandleFor(refreshHandle: string): Promise<string> {
  const size = ALPHABET.length;
  const limit = 256 - (256 % size);
  const out: string[] = [];
  for (let round = 0; out.length < HANDLE; round++) {
    for (const b of await sha256(`clck-oauth-at-handle-of:${round}:${refreshHandle}`)) {
      if (b < limit && out.length < HANDLE) out.push(ALPHABET[b % size] as string);
    }
  }
  return out.join("");
}

/** The handle of a token of a known form (the 22 characters after its prefix). */
export function handleOf(token: string): string {
  return token.slice("clck_at_".length, "clck_at_".length + HANDLE);
}

/** A new client ID of a registered app: `clck_app_` + 22. Not a secret. */
export function makeClientId(): string {
  return `clck_app_${randomText(HANDLE)}`;
}

/** A new client secret (`clck_cs_` + 40) and its hash. The secret is shown one time. */
export async function makeClientSecret(): Promise<{ secret: string; hash: string }> {
  const secret = `clck_cs_${randomText(SECRET)}`;
  return { secret, hash: await oauthHash("client_secret", secret) };
}
