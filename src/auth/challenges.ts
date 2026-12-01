import {
  deleteChallenge,
  insertChallenge,
  peekChallenge,
  takeChallenge,
} from "../db/auth-challenges";
import type { ChallengeKind, ChallengeRow } from "../db/types";
import { randomId, sha256Hex } from "./crypto";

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
