import { DAY_MS, dayOf } from "../../shared/day";
import { PASSWORD_MAX } from "../../shared/link-rules";
import { ADMIN_RESERVE_ROWS } from "../budget";
import { readConfig } from "../config";
import {
  PASSWORD_LOCK_MS,
  PASSWORD_WINDOW_MS,
  type PasswordLockState,
  type PasswordReservation,
  passwordReservationStatements,
  passwordResetStatement,
  passwordWrongStatement,
} from "../db/links";
import { apiBudgetGate } from "../db/write-usage";
import type { AppEnv } from "../env";
import { b64url, fromB64url, hmac, linkGrantKey, timingSafeEqual } from "./crypto";
import { verifyPassword } from "./password";
import { cookieHeader, readCookie } from "./sessions";

/**
 * Link passwords on the redirect path (docs/plan-phase-4.md, "Link password", Q102 to Q105).
 *
 * - The check of a `POST`: a reservation first, behind the write budget, then
 *   `verifyPassword()`, then one write for a wrong password (or a reset after wrong ones).
 *   No IP address is read: the lock belongs to the link (src/db/links.ts).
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
 * The rows that one password attempt counts in `api_rows` (Q103): the reservation, its usage
 * row, and the result. Counted before the check, so a check that Cloudflare ends is paid for.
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

/** `Retry-After` of a refused reservation: the end of the lock, or the end of the window. */
function refusedRetryAfter(state: PasswordLockState | undefined, now: number): number {
  const lockedUntil = state?.password_locked_until ?? null;
  if (lockedUntil !== null && lockedUntil > now) return secondsUntil(lockedUntil, now);
  const start = state?.password_pending_at ?? null;
  if (start !== null && start > now - PASSWORD_WINDOW_MS) {
    return secondsUntil(start + PASSWORD_WINDOW_MS, now);
  }
  return PASSWORD_WINDOW_MS / 1000;
}

/**
 * The budget of a password attempt. An attempt is a write that any visitor can start, like a
 * click, so it stops where clicks stop: at `D1_WRITE_BUDGET` minus the reserve of the admin
 * (`ADMIN_RESERVE_ROWS`). A crowd at the form never uses the rows that the owner needs to
 * change a link. `0` means no limit. A budget at or under the reserve refuses every attempt.
 */
export function attemptBudget(d1WriteBudget: number): number {
  if (d1WriteBudget === 0) return 0;
  return Math.max(1, d1WriteBudget - ADMIN_RESERVE_ROWS);
}

/**
 * Checks a link password (Q103), in this order:
 *
 * 1. One batch: the budget gate for `ATTEMPT_ROWS` (the batch fails, and nothing is written,
 *    when the rows do not fit), the usage row and the reservation (both only when the link
 *    may get one), and the lock state. A refused reservation writes nothing and checks
 *    nothing.
 * 2. `verifyPassword()`, against the hash that the reservation returned. A request that
 *    Cloudflare ends here leaves its reservation, which stops counting after 60 seconds. It is
 *    never a wrong password.
 * 3. Wrong: one write, `password_fails + 1` (the fifth in a row locks for 15 minutes).
 *    Correct: one write only when the reservation returned wrong checks before it.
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
  const budget = attemptBudget(readConfig(env).d1WriteBudget);
  const count = { rows: ATTEMPT_ROWS, copies: [], domainId };
  let results: D1Result[];
  try {
    results = await db.batch([
      apiBudgetGate(db, day, { kind: "full", budget }, count),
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
  if (reserved.password_fails > 0) {
    await passwordResetStatement(db, domainId, linkId, hash).run();
  }
  return {
    kind: "correct",
    setCookie: await grantCookie(env, request, domainId, linkId, hash, now),
  };
}
