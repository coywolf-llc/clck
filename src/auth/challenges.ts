import {
  deleteChallenge,
  insertChallenge,
  peekChallenge,
  takeChallenge,
} from "../db/auth-challenges";
import { isUniqueViolation } from "../db/query";
import type { ChallengeKind, ChallengeRow } from "../db/types";
import type { AppEnv } from "../env";
import {
  b64url,
  fromB64url,
  hmac,
  randomId,
  sessionKey,
  sha256Hex,
  timingSafeEqual,
  utf8,
} from "./crypto";

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const SECOND_FACTOR_TTL_MS = 10 * 60 * 1000;

/**
 * One-time server state. The client gets a random ID and sends it back. The database
 * stores only its SHA-256.
 */
export async function createChallenge(
  db: D1Database,
  kind: ChallengeKind,
  values: { userId?: number | null; challenge?: string | null; data?: unknown },
  ttlMs = CHALLENGE_TTL_MS,
  now = Date.now(),
): Promise<string> {
  const id = randomId();
  await insertChallenge(db, {
    id_hash: await sha256Hex(id),
    kind,
    user_id: values.userId ?? null,
    challenge: values.challenge ?? null,
    data: values.data === undefined ? null : JSON.stringify(values.data),
    created_at: now,
    expires_at: now + ttlMs,
  });
  return id;
}

/** Uses a challenge. Returns null when it is unknown, expired, of another kind, or used. */
export async function useChallenge(
  db: D1Database,
  id: unknown,
  kind: ChallengeKind,
  now = Date.now(),
): Promise<ChallengeRow | null> {
  if (typeof id !== "string" || id.length === 0 || id.length > 100) return null;
  return takeChallenge(db, await sha256Hex(id), kind, now);
}

export async function readChallenge(
  db: D1Database,
  id: unknown,
  kind: ChallengeKind,
  now = Date.now(),
): Promise<ChallengeRow | null> {
  if (typeof id !== "string" || id.length === 0 || id.length > 100) return null;
  return peekChallenge(db, await sha256Hex(id), kind, now);
}

export async function dropChallenge(db: D1Database, id: string): Promise<void> {
  await deleteChallenge(db, await sha256Hex(id));
}

export function challengeData<T>(row: ChallengeRow): T {
  return JSON.parse(row.data ?? "{}") as T;
}

/**
 * A challenge without server state, for passkey sign-in. That step needs no session,
 * so it must not write to the database for each call. The ID carries the kind, the
 * WebAuthn challenge, and the expiry time, signed with the session key:
 * `<base64url JSON>.<signature>`.
 */
const SIGNED_PREFIX = "clck:challenge:v1:";
const SIGNED_MAX_LENGTH = 1024;

interface SignedPayload {
  k: ChallengeKind;
  c: string;
  e: number;
}

export async function signChallenge(
  env: AppEnv,
  kind: ChallengeKind,
  challenge: string,
  ttlMs = CHALLENGE_TTL_MS,
  now = Date.now(),
): Promise<string> {
  const payload = b64url(
    utf8(JSON.stringify({ k: kind, c: challenge, e: now + ttlMs } satisfies SignedPayload)),
  );
  const signature = await hmac(await sessionKey(env), SIGNED_PREFIX + payload);
  return `${payload}.${b64url(signature)}`;
}

/** The challenge and expiry of a signed ID, or null when it is forged, of another kind, or expired. */
export async function readSignedChallenge(
  env: AppEnv,
  id: unknown,
  kind: ChallengeKind,
  now = Date.now(),
): Promise<{ challenge: string; expiresAt: number } | null> {
  if (typeof id !== "string" || id.length === 0 || id.length > SIGNED_MAX_LENGTH) return null;
  const dot = id.indexOf(".");
  if (dot <= 0 || dot !== id.lastIndexOf(".")) return null;
  const payload = id.slice(0, dot);
  let value: Partial<SignedPayload>;
  try {
    const given = fromB64url(id.slice(dot + 1));
    const expected = await hmac(await sessionKey(env), SIGNED_PREFIX + payload);
    if (!timingSafeEqual(given, expected)) return null;
    value = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as Partial<SignedPayload>;
  } catch {
    return null;
  }
  if (value.k !== kind || typeof value.c !== "string" || typeof value.e !== "number") return null;
  if (value.e <= now) return null;
  return { challenge: value.c, expiresAt: value.e };
}

/**
 * Marks a signed challenge as used. Returns false when it was used before (a replay).
 * The row stays until the challenge expires.
 */
export async function useSignedChallenge(
  db: D1Database,
  kind: ChallengeKind,
  signed: { challenge: string; expiresAt: number },
  now = Date.now(),
): Promise<boolean> {
  try {
    await insertChallenge(db, {
      id_hash: await sha256Hex(`used:${kind}:${signed.challenge}`),
      kind,
      user_id: null,
      challenge: null,
      data: null,
      created_at: now,
      expires_at: signed.expiresAt,
    });
    return true;
  } catch (e) {
    if (isUniqueViolation(e)) return false;
    throw e;
  }
}
