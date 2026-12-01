import {
  deleteExpiredSessions,
  deleteSession,
  findSession,
  insertSession,
  type SessionWithUser,
} from "../db/sessions";
import type { AppEnv } from "../env";
import { randomId, sha256Hex, signValue, verifySignedValue } from "./crypto";

export type { SessionWithUser };

export const SESSION_COOKIE = "__Host-clck_session";
export const SESSION_DAYS = 30;
export const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
/** Account changes need a session younger than this (plan Q28). */
export const FRESH_SESSION_MS = 15 * 60 * 1000;

/** The value of a cookie in a request, or null. */
export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** A Set-Cookie value for a host-only, Secure, HttpOnly, SameSite=Lax cookie. */
export function cookieHeader(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function clearCookieHeader(name: string): string {
  return cookieHeader(name, "", 0);
}

/**
 * Makes a session. The cookie value is a random ID signed with SESSION_SECRET. The
 * database stores only the SHA-256 of the ID.
 */
export async function createSession(
  env: AppEnv,
  userId: number,
  uaSummary: string | null,
  now = Date.now(),
): Promise<{ setCookie: string; idHash: string }> {
  const id = randomId();
  const idHash = await sha256Hex(id);
  await deleteExpiredSessions(env.DB, now);
  await insertSession(env.DB, idHash, userId, now, now + SESSION_MS, uaSummary);
  const value = await signValue(env, id);
  return { setCookie: cookieHeader(SESSION_COOKIE, value, SESSION_MS / 1000), idHash };
}

/** The session and user of a request, or null. */
export async function readSession(
  env: AppEnv,
  request: Request,
  now = Date.now(),
): Promise<SessionWithUser | null> {
  const value = readCookie(request, SESSION_COOKIE);
  if (!value) return null;
  const id = await verifySignedValue(env, value);
  if (!id) return null;
  return findSession(env.DB, await sha256Hex(id), now);
}

export async function endSession(env: AppEnv, idHash: string): Promise<string> {
  await deleteSession(env.DB, idHash);
  return clearCookieHeader(SESSION_COOKIE);
}

export function isFresh(session: { created_at: number }, now = Date.now()): boolean {
  return now - session.created_at < FRESH_SESSION_MS;
}
