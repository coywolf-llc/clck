import { dayOf, dayStart } from "../../shared/day";
import { type GrantRole, grantScopes, type OAuthScope, scopesOfRole } from "../../shared/oauth";
import { type AccessCheck, findGrantByAccessHandle } from "../db/oauth-grants";
import {
  type CallLimits,
  callBudgetRows,
  callLimits,
  callUnits,
  countCall,
  HEAVY_OPEN_MS,
  HEAVY_RETRY_SECONDS,
  minuteOf,
  type Settle,
  settleStatements,
  WRITE_CALL_ROOM,
} from "../db/oauth-usage";
import type { OAuthResource } from "../db/types";
import { hashSentToken, randomText } from "./tokens";

/**
 * The check of an OAuth access token on a resource (docs/plan-phase-6.md, "Tokens everywhere",
 * "The call limit", Q160, Q164, Q167). A counted call is one D1 batch (`countCall()`): the limit
 * statement writes only when every check allows the call, so a call that any check refuses
 * writes nothing. The reason statement of the same batch says which answer to give. A call that
 * the limit does not count (an MCP request other than `tools/call`) reads the grant only.
 *
 * A call that a limit refused is remembered in this isolate until the limit ends
 * (`refusalCache`, Phase 6 review, C4): the same token then gets the same answer with no D1
 * call. After the call, `settleCall()` counts what it read and wrote (C2, C8).
 *
 * The role is read from D1 for each call, never from the token: the scopes that count are the
 * scopes of the grant that the role of its user allows now. `members` of the app is read for
 * each call too.
 */

/** Why a call is refused. The REST API and the MCP endpoint each turn it into their answer. */
export type Refusal =
  /** No grant for the token, the token does not match or has ended, the grant has ended,
   * the app is disabled, or `oauth` (for MCP, the domain's `mcp`) is off: `401`. */
  | "invalid_token"
  /** A valid token of another domain: `403` on the REST API, `401` on MCP. */
  | "wrong_domain"
  /** A valid token of this domain for the other resource: `403` on REST, `401` on MCP. */
  | "wrong_resource"
  /** The user has no role on the domain now, or is not the owner and the app has `members` off: `401`. */
  | "no_role"
  /** The grant does not have the scope: `403 missing_scope` with `insufficient_scope`. */
  | "missing_scope"
  /** The grant has the scope and the user's role does not allow it now: `403 forbidden`. */
  | "role_too_low"
  /** The write switch of an MCP tool is off. */
  | "switch_off"
  /** The calls of this minute, the units of this day, the units of the install today. */
  | "minute_limit"
  | "day_limit"
  | "install_limit"
  /** A heavy call of this user on this domain is open, or the install has its open heavy calls (C3). */
  | "heavy_open"
  | "install_heavy"
  /** Today's write budget has no room for the call: no counted call runs (`budget_reached`). */
  | "budget"
  /** Nothing in the reason row explains the refusal (a check changed during the batch). */
  | "retry";

/** A call that every check allowed. */
export interface AllowedCall {
  ok: true;
  grant: AccessCheck;
  /** The user of the grant, and the user's role on the domain now. */
  userId: number;
  role: GrantRole;
  /** The scopes of the grant that the role allows now (Q164). */
  scopes: OAuthScope[];
  /** True when the limit counted the call (1 unit, and its rows). */
  counted: boolean;
  /**
   * For a counted call: what `settleCall()` needs. The rows of today's write budget that the
   * limit statement kept for the statements of the call (`WRITE_CALL_ROOM` for a call that can
   * write, else 0), and `heavy_at` of a heavy call.
   */
  kept: { room: number; heavyAt: number | null; day: number } | null;
}

export interface RefusedCall {
  ok: false;
  refusal: Refusal;
  /** The seconds to wait, for a limit. */
  retryAfter?: number;
  /** The grant of the token, when there is one (for the scope of an answer). */
  grant: AccessCheck | null;
}

export type CallCheck = AllowedCall | RefusedCall;

/** What a call needs. */
export interface CallNeeds {
  /** The domain of the host. */
  domainId: number;
  resource: OAuthResource;
  /**
   * The scope of the call. Null only for a call that is not counted and needs no scope (an MCP
   * request other than `tools/call`): then the scope and the role are not checked, and the
   * scopes of the answer say what the token can do.
   */
  scope: OAuthScope | null;
  /** For a write tool of the MCP endpoint, its switch; else null. */
  writeSwitch: "mcp_create" | "mcp_update" | null;
  /** `D1_WRITE_BUDGET` of the install (`0`: no budget, and the Paid plan limits). */
  d1WriteBudget: number;
  /**
   * True for a heavy call (Phase 6 review, C3): a list with a search or a filter, or a stats
   * call. One user on one domain has one open heavy call, and the install has
   * `CallLimits.installHeavy`.
   */
  heavy?: boolean;
  now: number;
}

/**
 * The role of the user of a grant now, or null when the user may not use it (Q161).
 * `member_role` is null too when the role row is newer than the grant (Phase 6 review, O1,
 * `roleBeforeGrantSql()` in src/db/oauth-grants.ts): a role that came back does not revive a
 * grant. The REST API and the MCP endpoint both decide with this function.
 */
function roleOf(g: AccessCheck): GrantRole | null {
  if (g.user_role === "owner") return "owner";
  if (g.app_members !== 1) return null;
  return g.member_role === "editor" || g.member_role === "viewer" ? g.member_role : null;
}

/**
 * The answer that the reason row gives, in the order of the plan's table: a token that is not
 * valid first, then another domain or resource, then the role, the scope, and the limits.
 * `limits` null: a call that is not counted (no limit applies).
 */
export function refusalOf(
  g: AccessCheck | null,
  needs: CallNeeds,
  limits: CallLimits | null,
): Omit<RefusedCall, "ok" | "grant"> | null {
  const now = needs.now;
  if (!g) return { refusal: "invalid_token" };
  if (
    g.oauth_on !== 1 ||
    (g.current_ok !== 1 && g.previous_ok !== 1) ||
    g.expires_at <= now ||
    g.app_disabled_at !== null
  ) {
    return { refusal: "invalid_token" };
  }
  if (g.domain_id !== needs.domainId) return { refusal: "wrong_domain" };
  if (g.resource !== needs.resource) return { refusal: "wrong_resource" };
  if (needs.resource === "mcp" && g.mcp_on !== 1) return { refusal: "invalid_token" };
  const role = roleOf(g);
  if (role === null) return { refusal: "no_role" };
  if (needs.scope !== null) {
    if (!grantScopes(g.scopes).includes(needs.scope)) return { refusal: "missing_scope" };
    if (!scopesOfRole(role).includes(needs.scope)) return { refusal: "role_too_low" };
  }
  if (needs.writeSwitch !== null) {
    const on = needs.writeSwitch === "mcp_create" ? g.mcp_create_on : g.mcp_update_on;
    if (on !== 1) return { refusal: "switch_off" };
  }
  if (limits === null) return null;
  const day = dayOf(now);
  const minute = minuteOf(now);
  if (g.minute_start === minute && (g.minute_calls ?? 0) >= limits.perMinute) {
    return { refusal: "minute_limit", retryAfter: Math.ceil((minute + 60_000 - now) / 1000) };
  }
  const tomorrow = Math.ceil((dayStart(day + 1) - now) / 1000);
  if (g.usage_day === day && (g.day_units ?? 0) >= limits.perDay) {
    return { refusal: "day_limit", retryAfter: tomorrow };
  }
  if (needs.heavy && g.user_heavy === 1) {
    return { refusal: "heavy_open", retryAfter: HEAVY_RETRY_SECONDS };
  }
  if (g.install_units >= limits.install) return { refusal: "install_limit", retryAfter: tomorrow };
  if (
    needs.d1WriteBudget !== 0 &&
    needs.scope !== null &&
    g.used_rows + callBudgetRows({ scope: needs.scope }) > needs.d1WriteBudget
  ) {
    return { refusal: "budget", retryAfter: tomorrow };
  }
  if (needs.heavy && limits.installHeavy > 0 && g.install_heavy >= limits.installHeavy) {
    return { refusal: "install_heavy", retryAfter: HEAVY_RETRY_SECONDS };
  }
  // A check that changed between the statements, or a usage row that is not there.
  return { refusal: "retry", retryAfter: 1 };
}

/**
 * The scopes of a grant that the role of its user allows now (Q164), or an empty list when the
 * user may not use the grant. The MCP endpoint lists its tools from them, also for a call that
 * a limit refused.
 */
export function allowedScopes(g: AccessCheck): OAuthScope[] {
  const role = roleOf(g);
  if (role === null) return [];
  const ofRole = scopesOfRole(role);
  return grantScopes(g.scopes).filter((s) => ofRole.includes(s));
}

/** The allowed call of a reason row that passed every check. */
function allowed(g: AccessCheck, kept: AllowedCall["kept"]): AllowedCall {
  return {
    ok: true,
    grant: g,
    userId: g.user_id,
    role: roleOf(g) as GrantRole,
    scopes: allowedScopes(g),
    counted: kept !== null,
    kept,
  };
}

/** The most refusals that one isolate remembers (Phase 6 review, C4). */
export const REFUSAL_CACHE_MAX = 1_000;

/** A refusal for the write budget is remembered this long at most: its rows can come back. */
const BUDGET_REFUSAL_MS = 60_000;

/** The refusals that end at a known time, and so can be remembered until then. */
const REMEMBERED: ReadonlySet<Refusal> = new Set([
  "minute_limit",
  "day_limit",
  "install_limit",
  "heavy_open",
  "install_heavy",
  "budget",
]);

interface RememberedRefusal {
  /** The time at which the limit ends: the call is checked in D1 again from then on. */
  until: number;
  /** The time that `Retry-After` counts to. */
  retryAt: number;
  refusal: Refusal;
  grant: AccessCheck | null;
}

/**
 * The calls that a limit refused, in the memory of this isolate (C4): a call with the same
 * token, domain, resource, scope, write switch, and weight gets the same answer until the
 * limit ends, with no D1 call. The key is the SHA-256 hash of the token, never the token, and
 * never an address of the caller. At most `REFUSAL_CACHE_MAX` entries: the oldest one goes.
 * Only a refusal is remembered, so a miss, or another isolate, never allows a call: it asks D1.
 */
const refusalCache = new Map<string, RememberedRefusal>();

/** Forgets every remembered refusal (for tests, and when the limits of a test change). */
export function clearRefusalCache(): void {
  refusalCache.clear();
}

/** The number of remembered refusals (for tests). */
export function refusalCacheSize(): number {
  return refusalCache.size;
}

const cacheKey = (tokenHash: string, needs: CallNeeds): string =>
  [
    tokenHash,
    needs.domainId,
    needs.resource,
    needs.scope,
    needs.writeSwitch ?? "",
    needs.heavy ? 1 : 0,
    needs.d1WriteBudget === 0 ? 0 : 1,
  ].join("|");

function remembered(key: string, now: number): RefusedCall | null {
  const hit = refusalCache.get(key);
  if (!hit) return null;
  if (hit.until <= now) {
    refusalCache.delete(key);
    return null;
  }
  return {
    ok: false,
    refusal: hit.refusal,
    retryAfter: Math.max(1, Math.ceil((hit.retryAt - now) / 1000)),
    grant: hit.grant,
  };
}

function remember(key: string, call: RefusedCall, now: number): void {
  if (!REMEMBERED.has(call.refusal) || call.retryAfter === undefined) return;
  const retryAt = now + call.retryAfter * 1000;
  const until = call.refusal === "budget" ? Math.min(retryAt, now + BUDGET_REFUSAL_MS) : retryAt;
  if (refusalCache.size >= REFUSAL_CACHE_MAX && !refusalCache.has(key)) {
    // Ended entries first; then the oldest one (a Map keeps the order of its inserts).
    for (const [k, v] of refusalCache) if (v.until <= now) refusalCache.delete(k);
    while (refusalCache.size >= REFUSAL_CACHE_MAX) {
      const oldest = refusalCache.keys().next();
      if (oldest.done) break;
      refusalCache.delete(oldest.value);
    }
  }
  refusalCache.set(key, { until, retryAt, refusal: call.refusal, grant: call.grant });
}

/**
 * Checks an access token for a call, and counts it when `count` is true: one D1 batch. Null
 * when the text is not an access token (never looked up). A refused call writes nothing.
 */
export async function checkAccessToken(
  db: D1Database,
  token: string,
  needs: CallNeeds,
  options: { count: boolean },
): Promise<CallCheck> {
  const sent = await hashSentToken("access", token);
  if (!sent) return { ok: false, refusal: "invalid_token", grant: null };
  const day = dayOf(needs.now);
  if (!options.count) {
    const g = await findGrantByAccessHandle(db, {
      handleHash: sent.handleHash,
      tokenHash: sent.hash,
      now: needs.now,
      day,
    });
    const refused = refusalOf(g, needs, null);
    if (refused || !g) return { ok: false, grant: g, ...(refused ?? { refusal: "invalid_token" }) };
    return allowed(g, null);
  }
  if (needs.scope === null) throw new Error("A counted call needs its scope.");
  const key = cacheKey(sent.hash, needs);
  const before = remembered(key, needs.now);
  if (before) return before;
  const limits = callLimits(needs.d1WriteBudget, needs.resource);
  const heavy = needs.heavy === true;
  const result = await countCall(db, {
    domainId: needs.domainId,
    handleHash: sent.handleHash,
    tokenHash: sent.hash,
    resource: needs.resource,
    scope: needs.scope,
    writeSwitch: needs.writeSwitch,
    heavy,
    now: needs.now,
    day,
    limits,
    d1WriteBudget: needs.d1WriteBudget,
    // A random value of this request: the statement after the limit runs only with it.
    mark: randomText(22),
  });
  if (result.counted && result.check) {
    return allowed(result.check, {
      room: needs.scope === "links:write" ? WRITE_CALL_ROOM : 0,
      heavyAt: heavy ? needs.now : null,
      day,
    });
  }
  const refused = refusalOf(result.check, needs, limits) ?? { refusal: "retry", retryAfter: 1 };
  const call: RefusedCall = { ok: false, grant: result.check, ...refused };
  remember(key, call, needs.now);
  return call;
}

/** What a counted call read and wrote with its own statements (src/db/meter.ts). */
export interface CallRows {
  rowsRead: number;
  rowsWritten: number;
  /** The written rows that no statement counted in `write_usage.api_rows`. */
  rowsUncounted: number;
}

/**
 * The count after a counted call (Q167, Phase 6 review C2, C3, and C8), in one more batch:
 *
 * - The units after the first one: 1 for each 1,000 rows that the call's own statements read
 *   and 1 for each 25 rows that they wrote, each rounded up (`callUnits()`), on the usage row
 *   and on the install counter.
 * - The rows that the call really wrote go to today's `api_rows`, in place of the room that
 *   the limit statement kept for a call that can write.
 * - The heavy call is closed.
 * - `last_used_at` of the grant and of the app, when the reason row had a value that is more
 *   than an hour old.
 *
 * No batch when none of these has anything to write. A batch that fails runs one more time
 * after the response (`ctx.waitUntil()`), and then is dropped: nothing is logged, and the room
 * of a call that can write stays counted, which is the safe side. Returns the units of the call.
 */
export async function settleCall(
  db: D1Database,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  call: AllowedCall,
  rows: CallRows,
  now = Date.now(),
): Promise<number> {
  const units = callUnits(rows.rowsRead, rows.rowsWritten);
  if (!call.kept) return units;
  const g = call.grant;
  const hourAgo = now - 60 * 60 * 1000;
  const old = (at: number | null) => at === null || at < hourAgo;
  const settle: Settle = {
    domainId: g.domain_id,
    userId: g.user_id,
    resource: g.resource,
    day: call.kept.day,
    units: units - 1,
    rows: rows.rowsUncounted - call.kept.room,
    heavyAt: call.kept.heavyAt,
    now,
    touchGrant: old(g.last_used_at) ? g.id : null,
    touchClient: old(g.app_last_used_at) ? g.client_id : null,
  };
  const run = () => {
    const statements = settleStatements(db, settle);
    return statements.length === 0 ? Promise.resolve([]) : db.batch(statements);
  };
  try {
    await run();
  } catch {
    // One more time after the response. The answer is made; nothing is logged.
    ctx.waitUntil(run().catch(() => {}));
  }
  return units;
}

export { HEAVY_OPEN_MS };
