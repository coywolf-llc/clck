import { deleteSession, findSession, insertSession, type SessionWithUser } from "../db/sessions";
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
  const { idHash, expiresAt, setCookie } = await prepareSession(env, now);
  await insertSession(env.DB, idHash, userId, now, expiresAt, uaSummary);
  return { setCookie, idHash };
}

/**
 * A new session ID, its hash, and its cookie, without the database write. The caller writes
 * the row in its own batch (for example the accept step of an invite) and sends the cookie
 * only after the batch worked.
 */
export async function prepareSession(
  env: AppEnv,
  now = Date.now(),
): Promise<{ idHash: string; expiresAt: number; setCookie: string }> {
  const id = randomId();
  const idHash = await sha256Hex(id);
  const value = await signValue(env, id);
  return {
    idHash,
    expiresAt: now + SESSION_MS,
    setCookie: cookieHeader(SESSION_COOKIE, value, SESSION_MS / 1000),
  };
}

/**
 * The hash of the session ID in the cookie of a request, or null without a cookie with a valid
 * signature. No database read: the hash only names the `sessions` row to read.
 */
export async function sessionHash(env: AppEnv, request: Request): Promise<string | null> {
  const value = readCookie(request, SESSION_COOKIE);
  if (!value) return null;
  const id = await verifySignedValue(env, value);
  if (!id) return null;
  return sha256Hex(id);
}

/** The session and user of a request, or null. */
export async function readSession(
  env: AppEnv,
  request: Request,
  now = Date.now(),
): Promise<SessionWithUser | null> {
  const idHash = await sessionHash(env, request);
  if (!idHash) return null;
  return findSession(env.DB, idHash, now);
}

export async function endSession(env: AppEnv, idHash: string): Promise<string> {
  await deleteSession(env.DB, idHash);
  return clearCookieHeader(SESSION_COOKIE);
}

export function isFresh(session: { created_at: number }, now = Date.now()): boolean {
  return now - session.created_at < FRESH_SESSION_MS;
}
