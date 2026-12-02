import { DAY_MS, dayOf } from "../../shared/day";
import { PASSWORD_MAX } from "../../shared/link-rules";
import { ADMIN_RESERVE_ROWS, attemptRowsPerDay } from "../budget";
import { readConfig } from "../config";
import {
  PASSWORD_DAY_MAX,
  PASSWORD_LOCK_MS,
  PASSWORD_WINDOW_MS,
  type PasswordLockState,
  type PasswordReservation,
  passwordCorrectStatement,
  passwordReservationStatements,
  passwordWrongStatement,
} from "../db/links";
import { attemptBudgetGate } from "../db/write-usage";
import type { AppEnv } from "../env";
import { b64url, fromB64url, hmac, linkGrantKey, timingSafeEqual } from "./crypto";
import { verifyPassword } from "./password";
import { cookieHeader, readCookie } from "./sessions";

/**
 * Link passwords on the redirect path (docs/plan-phase-4.md, "Link password", Q102 to Q105,
 * and the Phase 4 review: S1, S2, D2).
 *
 * - The check of a `POST`: a reservation first, behind the write budget and the share of
 *   password checks of the day, then `verifyPassword()`, then one write for the result: a
 *   wrong password, or the place that a correct password gives back. No IP address is read:
 *   the lock belongs to the password of the link, on its lock row (src/db/links.ts), so every
 *   link of a group with one password shares it.
 * - The grants of correct passwords: one `__Host-clck_links` cookie with at most 20 grants,
 *   each an HMAC for one link, for 24 hours. No database row. The check of a grant on a `GET`
 *   is one HMAC in memory, compared with `timingSafeEqual()`.
 *
 * A link password is never logged, stored, or put in an error. Only its hash is stored.
 */

/** The cookie with the grants of a short domain. Host-only, so one domain never sees another's. */
export const LINKS_COOKIE = "__Host-clck_links";
/** The most grants in the cookie. A new grant goes first, and the oldest goes. */
export const GRANT_MAX = 20;
/** A grant lasts 24 hours after the check, rounded up to a full hour (Q104). */
export const GRANT_MS = DAY_MS;
const HOUR_MS = 3_600_000;
/** The `Max-Age` of the cookie, in seconds. */
export const LINKS_COOKIE_MAX_AGE = GRANT_MS / 1000;
/** A cookie value longer than this is ignored. */
export const LINKS_COOKIE_MAX = 4096;
/** The separator of the grants in the cookie value. A cookie value cannot have `,` or `;`. */
const SEPARATOR = "|";
/** `<link id>.<expiry in seconds>.<HMAC-SHA-256, base64url>` */
const GRANT_PATTERN = /^([1-9][0-9]{0,15})\.([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/;

/**
 * The rows that one password attempt counts in `api_rows` and `attempt_rows` (Q103): the
 * reservation, its usage row, and the result (a wrong password, or the place that a correct one
 * gives back). Counted before the check, so a check that Cloudflare ends is paid for. Only the
 * lock row is written, so a link of a group costs the same.
 */
export const ATTEMPT_ROWS = 3;

/**
 * The parts of the check that tests replace (as `webhookRuntime` in Phase 3). Tests spy on
 * `verify` to count checks, or make it throw like a request that Cloudflare ends.
 */
export const linkPasswordRuntime = {
  verify: (env: AppEnv, password: string, stored: string): Promise<boolean> =>
    verifyPassword(env, password, stored),
};

interface Grant {
  linkId: number;
  /** The end of the grant, in seconds since 1970. */
  expiry: number;
  mac: string;
  /** The text of the grant in the cookie. */
  text: string;
}

/**
 * The grants of the cookie that have the right form, at most `GRANT_MAX`, in cookie order.
 * A missing cookie, and a cookie of more than `LINKS_COOKIE_MAX` characters, have none.
 */
function readGrants(request: Request): Grant[] {
  const value = readCookie(request, LINKS_COOKIE);
  if (value === null || value.length > LINKS_COOKIE_MAX) return [];
  const grants: Grant[] = [];
  for (const text of value.split(SEPARATOR)) {
    const m = GRANT_PATTERN.exec(text);
    if (!m) continue;
    grants.push({ linkId: Number(m[1]), expiry: Number(m[2]), mac: m[3] as string, text });
    if (grants.length === GRANT_MAX) break;
  }
  return grants;
}

/**
 * The MAC of a grant: HMAC-SHA-256 with a key from SESSION_SECRET for this use only, over the
 * domain, the link, the expiry, and the last 16 characters of the stored hash. So a grant
 * works for one link of one domain, and a new password (a new hash) ends every grant of it.
 */
async function grantMac(
  env: AppEnv,
  domainId: number,
  linkId: number,
  expiry: number,
  passwordHash: string,
): Promise<Uint8Array> {
  const input = `clck:link-grant:v1\n${domainId}\n${linkId}\n${expiry}\n${passwordHash.slice(-16)}`;
  return hmac(await linkGrantKey(env), input);
}

/**
 * True when the request has a valid grant for this link: a grant of the link in the cookie,
 * not expired, with the right MAC. Only the grants of this link are checked. A key that
 * cannot be made (no SESSION_SECRET) means no grant: the form, never the destination.
 */
export async function hasGrant(
  env: AppEnv,
  request: Request,
  domainId: number,
  link: { id: number; password_hash: string },
  now: number,
): Promise<boolean> {
  for (const grant of readGrants(request)) {
    if (grant.linkId !== link.id || grant.expiry * 1000 <= now) continue;
    try {
      const expected = await grantMac(env, domainId, link.id, grant.expiry, link.password_hash);
      if (timingSafeEqual(fromB64url(grant.mac), expected)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * The `Set-Cookie` value after a correct password: the new grant first, then the grants of
 * the cookie that are not expired and are not for this link, at most `GRANT_MAX` in all. The
 * expiry is 24 hours after the check, rounded up to a full hour, so every visitor of one hour
 * gets the same grant: a grant is not an ID.
 */
export async function grantCookie(
  env: AppEnv,
  request: Request,
  domainId: number,
  linkId: number,
  passwordHash: string,
  now: number,
): Promise<string> {
  const expiry = (Math.ceil((now + GRANT_MS) / HOUR_MS) * HOUR_MS) / 1000;
  const mac = b64url(await grantMac(env, domainId, linkId, expiry, passwordHash));
  const kept = readGrants(request)
    .filter((g) => g.linkId !== linkId && g.expiry * 1000 > now)
    .map((g) => g.text);
  const value = [`${linkId}.${expiry}.${mac}`, ...kept].slice(0, GRANT_MAX).join(SEPARATOR);
  return cookieHeader(LINKS_COOKIE, value, LINKS_COOKIE_MAX_AGE);
}

/** What a password attempt got. */
export type AttemptResult =
  /** The password is correct. `setCookie` has the new grant. */
  | { kind: "correct"; setCookie: string }
  | { kind: "wrong" }
  /** No check: the link is locked, or its checks of the minute are used up. */
  | { kind: "refused"; retryAfter: number }
  /** No check: the write budget of the day has no room for the attempt. */
  | { kind: "budget"; retryAfter: number };

/** Whole seconds from `now` to `at`, at least 1. */
function secondsUntil(at: number, now: number): number {
  return Math.max(1, Math.ceil((at - now) / 1000));
}

/**
 * `Retry-After` of a refused reservation: the latest of the end of the lock, the next 00:00 UTC
 * when the checks of the day are used up, and else the end of the window.
 */
function refusedRetryAfter(state: PasswordLockState | undefined, now: number): number {
  const day = dayOf(now);
  let until = 0;
  const lockedUntil = state?.password_locked_until ?? null;
  if (lockedUntil !== null && lockedUntil > now) until = lockedUntil;
  if (state?.password_day === day && state.password_day_tries >= PASSWORD_DAY_MAX) {
    until = Math.max(until, (day + 1) * DAY_MS);
  }
  if (until > 0) return secondsUntil(until, now);
  const start = state?.password_pending_at ?? null;
  if (start !== null && start > now - PASSWORD_WINDOW_MS) {
    return secondsUntil(start + PASSWORD_WINDOW_MS, now);
  }
  return PASSWORD_WINDOW_MS / 1000;
}

/**
 * Checks a link password (Q103), in this order:
 *
 * 1. One batch: the gate for `ATTEMPT_ROWS` (the batch fails, and nothing is written, when the
 *    rows do not fit in the share of password checks of the day, `attemptRowsPerDay()`, or
 *    under `D1_WRITE_BUDGET` minus the reserve of the admin, where clicks stop), the usage row
 *    and the reservation on the lock row (both only when it may get one), and the lock state.
 *    A refused reservation writes nothing and checks nothing.
 * 2. `verifyPassword()`, against the hash that the reservation returned. A request that
 *    Cloudflare ends here leaves its reservation, which stops counting after 60 seconds. It is
 *    never a wrong password, but it counts toward the 100 checks of the day.
 * 3. Wrong: one write, `password_fails + 1` (the fifth in a row locks for 15 minutes).
 *    Correct: one write, the count of wrong checks goes back to 0 and the check gives its place
 *    in the window and in the day back (review D2).
 *
 * `password` is never stored, logged, or put in an error. Errors of `verify` are not caught:
 * the request ends as one that Cloudflare ends.
 */
export async function checkLinkPassword(
  env: AppEnv,
  request: Request,
  domainId: number,
  linkId: number,
  password: string,
  now: number,
): Promise<AttemptResult> {
  // A password that can never match (empty, or longer than any that a link can have) is
  // wrong without a check: it costs no CPU time, writes nothing, and does not count.
  if (password.length === 0 || password.length > PASSWORD_MAX) return { kind: "wrong" };
  const db = env.DB;
  const day = dayOf(now);
  const config = readConfig(env);
  const limits = {
    budget: config.d1WriteBudget,
    reserve: ADMIN_RESERVE_ROWS,
    share: attemptRowsPerDay(config),
  };
  let results: D1Result[];
  try {
    results = await db.batch([
      attemptBudgetGate(db, day, limits, ATTEMPT_ROWS),
      ...passwordReservationStatements(db, domainId, linkId, day, now, ATTEMPT_ROWS),
    ]);
  } catch (e) {
    if (e instanceof Error && /constraint failed/i.test(e.message)) {
      return { kind: "budget", retryAfter: secondsUntil((day + 1) * DAY_MS, now) };
    }
    throw e;
  }
  const reserved = results[2]?.results[0] as PasswordReservation | undefined;
  if (!reserved) {
    const state = results[3]?.results[0] as PasswordLockState | undefined;
    return { kind: "refused", retryAfter: refusedRetryAfter(state, now) };
  }
  const hash = reserved.password_hash;
  if (!(await linkPasswordRuntime.verify(env, password, hash))) {
    await passwordWrongStatement(db, domainId, linkId, hash, now + PASSWORD_LOCK_MS).run();
    return { kind: "wrong" };
  }
  await passwordCorrectStatement(db, domainId, linkId, hash, now, day).run();
  return {
    kind: "correct",
    setCookie: await grantCookie(env, request, domainId, linkId, hash, now),
  };
}
