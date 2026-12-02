import { dayOf, dayStart } from "../../shared/day";
import { type GrantRole, grantScopes, type OAuthScope, scopesOfRole } from "../../shared/oauth";
import { type AccessCheck, findGrantByAccessHandle } from "../db/oauth-grants";
import {
  API_ROWS_PER_CALL,
  afterCountStatements,
  afterCountUnits,
  type CallLimits,
  callLimits,
  countCall,
  minuteOf,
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
  /** Today's write budget is used up: no counted call runs (`budget_reached`). */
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
  if (g.install_units >= limits.install) return { refusal: "install_limit", retryAfter: tomorrow };
  if (needs.d1WriteBudget !== 0 && g.used_rows + API_ROWS_PER_CALL > needs.d1WriteBudget) {
    return { refusal: "budget", retryAfter: tomorrow };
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
function allowed(g: AccessCheck, counted: boolean): AllowedCall {
  return {
    ok: true,
    grant: g,
    userId: g.user_id,
    role: roleOf(g) as GrantRole,
    scopes: allowedScopes(g),
    counted,
  };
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
    return allowed(g, false);
  }
  if (needs.scope === null) throw new Error("A counted call needs its scope.");
  const limits = callLimits(needs.d1WriteBudget, needs.resource);
  const result = await countCall(db, {
    domainId: needs.domainId,
    handleHash: sent.handleHash,
    tokenHash: sent.hash,
    resource: needs.resource,
    scope: needs.scope,
    writeSwitch: needs.writeSwitch,
    now: needs.now,
    day,
    limits,
    d1WriteBudget: needs.d1WriteBudget,
    // A random value of this request: the statements after the limit run only with it.
    mark: randomText(22),
  });
  if (result.counted && result.check) return allowed(result.check, true);
  const refused = refusalOf(result.check, needs, limits) ?? { refusal: "retry", retryAfter: 1 };
  return { ok: false, grant: result.check, ...refused };
}

/**
 * The after-count of a counted call (Q167): 1 unit more for each 1,000 rows that the call's
 * own statements read after the first 1,000, on the usage row and on the install counter, in
 * one more batch. Nothing for a call that read fewer than 2,000 rows. A failed batch is
 * ignored: the answer is made already.
 */
export async function afterCount(
  db: D1Database,
  call: { domainId: number; userId: number; resource: OAuthResource; now: number },
  rowsRead: number,
): Promise<number> {
  const units = afterCountUnits(rowsRead);
  if (units <= 0) return 0;
  try {
    await db.batch(
      afterCountStatements(db, {
        domainId: call.domainId,
        userId: call.userId,
        resource: call.resource,
        day: dayOf(call.now),
        units,
      }),
    );
  } catch {
    // The answer is made; the units of this call are lost, not the answer.
  }
  return units;
}
