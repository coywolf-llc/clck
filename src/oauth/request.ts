import {
  type GrantRole,
  isLoopbackRedirect,
  MAX_REDIRECT_URI_LENGTH,
  matchRedirectUri,
  type OAuthScope,
  parseResource,
  parseScope,
  type ResourceKind,
  redirectHost,
  scopesOfRole,
} from "../../shared/oauth";
import {
  type ApprovalCounts,
  approvalCounts,
  authorizationReads,
  GRANTS_PER_APP,
  GRANTS_PER_USER_DOMAIN,
} from "../db/oauth-grants";
import type { OAuthClientRow, UserRow } from "../db/types";
import { authorizationRedirect, type OAuthErrorCode } from "./errors";
import { isChallenge, isChallengeMethod } from "./pkce";

/**
 * The check of an authorization request (docs/plan-phase-6.md, "The authorization request").
 * One function for the read of the approval screen, the approve, and the deny: the approve
 * trusts nothing of the read. The request is the raw query of
 * `/admin/oauth/authorize?<query>`, as the app sent it. The checks, in the order of the plan:
 *
 * | # | Check | When it fails |
 * |---|---|---|
 * | 1 | `oauth` is on | `screen` (no redirect) |
 * | 2 | the query has at most 4,096 characters, and `state` at most 1,024 | `screen` |
 * | 3 | `client_id` is one app that is not disabled | `screen`, the same text for every case |
 * | 4 | `redirect_uri` is one of the app's redirect URIs (Q157) | `screen`, never a redirect |
 * | 5 | each parameter one time, `response_type=code`, no `response_mode` but `query`, no `request` or `request_uri` | `redirect` with `invalid_request` or `unsupported_response_type` |
 * | 6 | an S256 `code_challenge` | `redirect` with `invalid_request` |
 * | 7 | `resource` is the URI of a resource of a domain of the install; for `mcp`, the domain's `mcp` is on | `redirect` with `invalid_target` |
 * | 8 | `scope` has only known scopes (none: `links:read stats:read`) | `redirect` with `invalid_scope` |
 * | 9 | the user has a role on the domain | `deny`: the only way is back to the app with `access_denied` |
 * | 10 | the user is the owner, or the app has `members` on (Q161) | `deny` |
 * | 11 | the user has fewer than 20 grants on the domain (a sixth grant of the app ends one) | `deny` |
 *
 * Every redirect back to the app has `iss` (RFC 9207), on errors too, and `state` as it came.
 *
 * Most secure details (the plan left them open):
 *
 * - **Row 7 and row 9 for a user who is not the owner.** A resource whose hostname is not a
 *   domain of the install gets the same `deny` as a domain without a role ("This install has
 *   no such domain, or you have no access to it"), and the domain's `mcp` switch is read only
 *   after the role: so a member cannot learn which domains the install has. For the owner, who
 *   has every domain, an unknown hostname is `invalid_target`. The form of `resource` (row 7)
 *   and `scope` (row 8) are checked before the domain is read, for everybody.
 * - **Row 5.** A known parameter given two times is refused. `resource` given two times is
 *   `invalid_target` (RFC 8707 section 2: a server that takes one resource refuses more with
 *   that code), and `state` given two times is not sent back. An unknown parameter is ignored
 *   (RFC 6749 section 3.1). A parameter with an empty value is as if it were omitted.
 * - **Row 2.** The length of `state` is counted after decoding.
 */

/** The longest query of an authorization request, and the longest `state`. */
export const MAX_QUERY_LENGTH = 4_096;
export const MAX_STATE_LENGTH = 1_024;

/** The parameters that are read. Each may be there one time at most (row 5). */
const KNOWN = [
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "resource",
  "code_challenge",
  "code_challenge_method",
  "response_mode",
  "request",
  "request_uri",
] as const;

/** A screen error: no redirect to the app (rows 1 to 4). */
export type ScreenCode =
  | "oauth_off"
  | "request_too_long"
  | "app_not_allowed"
  | "redirect_not_registered";
/** An error whose only way is back to the app with `access_denied` (rows 9 to 11). */
export type DenyCode = "no_access" | "owner_only" | "too_many_grants";

export const SCREEN_TEXT: Readonly<Record<ScreenCode, string>> = {
  oauth_off: "Apps are turned off on this install.",
  request_too_long: "The request of the app is too long.",
  app_not_allowed: "This app is not allowed on this install.",
  redirect_not_registered: "The app sent an address that it did not register.",
};

export const DENY_TEXT: Readonly<Record<DenyCode, string>> = {
  no_access: "This install has no such domain, or you have no access to it.",
  owner_only: "Only the owner can approve this app.",
  too_many_grants: "Revoke an app first.",
};

/** A request that passed every check. */
export interface CheckedRequest {
  client: OAuthClientRow;
  domain: { id: number; hostname: string };
  resource: ResourceKind;
  /** The scopes that the app asked for, in the fixed order. */
  scopes: OAuthScope[];
  /** The redirect URI as the request has it (a loopback URI may have another port). */
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  /** The user's role on the domain, read from D1 for this request. */
  role: GrantRole;
  counts: ApprovalCounts;
}

export type AuthorizationCheck =
  | { kind: "screen"; code: ScreenCode; message: string }
  | { kind: "redirect"; error: OAuthErrorCode; message: string; redirectTo: string }
  | { kind: "deny"; code: DenyCode; message: string; redirectTo: string }
  | { kind: "ok"; request: CheckedRequest };

/** The user of the session: from D1, with the session. */
export type RequestUser = Pick<UserRow, "id" | "role">;

/**
 * Checks an authorization request. `query` is the raw query (without `?`), `issuer` the issuer
 * of the install (`issuerOrigin()`), `local` true in local mode (a resource may then use `http`
 * and a port for a local hostname). Two D1 calls at most: the reads of
 * `authorizationReads()`, and the counts of row 11. Writes nothing.
 */
export async function checkAuthorizationRequest(
  db: D1Database,
  query: string,
  user: RequestUser,
  options: { issuer: string; local: boolean },
): Promise<AuthorizationCheck> {
  const params = new URLSearchParams(query);
  const values = (key: string) => params.getAll(key).filter((v) => v !== "");
  const one = (key: string): string | null | undefined => {
    const all = values(key);
    if (all.length > 1) return undefined;
    return all[0] ?? null;
  };
  // Read everything first (a read never writes), then answer in the order of the table.
  const clientId = one("client_id");
  const resourceText = one("resource");
  const resource =
    typeof resourceText === "string" ? parseResource(resourceText, { local: options.local }) : null;
  const reads = await authorizationReads(db, {
    clientId:
      typeof clientId === "string" && clientId.length <= MAX_REDIRECT_URI_LENGTH ? clientId : null,
    hostname: resource?.hostname ?? null,
    userId: user.id,
  });

  // 1. The switch.
  if (!reads.oauthOn) return screen("oauth_off");
  // 2. The length of the query and of `state`.
  if (query.length > MAX_QUERY_LENGTH || values("state").some((s) => s.length > MAX_STATE_LENGTH)) {
    return screen("request_too_long");
  }
  // 3. The app: the same answer for a missing, unknown, or disabled app.
  const client = reads.client;
  if (!client || client.disabled_at !== null) return screen("app_not_allowed");
  // 4. The redirect URI, as an exact string (a loopback URI with any port).
  const requested = one("redirect_uri");
  const registered = JSON.parse(client.redirect_uris) as string[];
  const redirectUri =
    typeof requested === "string" ? matchRedirectUri(requested, registered) : null;
  if (redirectUri === null) return screen("redirect_not_registered");

  // From here on, every answer goes back to the checked redirect URI, with `state` and `iss`.
  const stateValue = one("state");
  const state = typeof stateValue === "string" ? stateValue : null;
  const back = (error: OAuthErrorCode, message: string): AuthorizationCheck => ({
    kind: "redirect",
    error,
    message,
    redirectTo: authorizationRedirect(redirectUri, {
      error,
      error_description: message,
      state,
      iss: options.issuer,
    }),
  });

  // 5. The form of the request.
  if (values("resource").length > 1) {
    return back("invalid_target", "Send one resource.");
  }
  for (const key of KNOWN) {
    if (values(key).length > 1) return back("invalid_request", `Send ${key} one time.`);
  }
  const responseType = one("response_type");
  if (responseType === null) return back("invalid_request", "Send response_type=code.");
  if (responseType !== "code") {
    return back("unsupported_response_type", "Only response_type=code is served.");
  }
  const mode = one("response_mode");
  if (mode !== null && mode !== "query") {
    return back("invalid_request", "Only response_mode=query is served.");
  }
  if (one("request") !== null || one("request_uri") !== null) {
    return back("invalid_request", "Request objects are not served.");
  }
  // 6. PKCE with S256 only.
  const challenge = one("code_challenge");
  if (!isChallengeMethod(one("code_challenge_method")) || !isChallenge(challenge)) {
    return back("invalid_request", "Send an S256 code_challenge (PKCE).");
  }
  // 7. The form of the resource.
  if (resource === null) {
    return back("invalid_target", "Send the resource: the URL of /api/mcp or /api/v1 of a domain.");
  }
  // 8. The scopes.
  const scopeValue = one("scope");
  const scopes = typeof scopeValue === "undefined" ? null : parseScope(scopeValue);
  if (scopes === null) return back("invalid_scope", "The scope has an unknown scope.");

  const deny = (code: DenyCode): AuthorizationCheck => ({
    kind: "deny",
    code,
    message: DENY_TEXT[code],
    redirectTo: authorizationRedirect(redirectUri, {
      error: "access_denied",
      error_description: "The user denied the request.",
      state,
      iss: options.issuer,
    }),
  });

  // 7 and 9. The domain and the user's role on it (see the note above).
  const owner = user.role === "owner";
  const domain = reads.domain;
  if (!domain) {
    return owner
      ? back("invalid_target", "The resource is not a domain of this install.")
      : deny("no_access");
  }
  const memberRole = domain.member_role;
  if (!owner && memberRole !== "editor" && memberRole !== "viewer") return deny("no_access");
  if (resource.kind === "mcp" && domain.mcp_on !== 1) {
    return back("invalid_target", "The AI tools endpoint (MCP) is off for this domain.");
  }
  const role: GrantRole = owner ? "owner" : (memberRole as GrantRole);
  // 10. The app must be open to members for a user who is not the owner.
  if (!owner && client.members !== 1) return deny("owner_only");
  // 11. At most 20 grants of the user on the domain. A sixth grant of this app, domain, and
  // resource ends the oldest one, so it does not count (as `approveGrant()` checks).
  const counts = await approvalCounts(db, domain.id, user.id, client.id, resource.kind);
  const ending = counts.app_grants >= GRANTS_PER_APP ? 1 : 0;
  if (counts.user_grants - ending >= GRANTS_PER_USER_DOMAIN) return deny("too_many_grants");

  return {
    kind: "ok",
    request: {
      client,
      domain: { id: domain.id, hostname: domain.hostname },
      resource: resource.kind,
      scopes,
      redirectUri,
      state,
      codeChallenge: challenge,
      role,
      counts,
    },
  };
}

function screen(code: ScreenCode): AuthorizationCheck {
  return { kind: "screen", code, message: SCREEN_TEXT[code] };
}

/** The address that sends the browser back with `access_denied`, for a checked request. */
export function deniedRedirect(request: CheckedRequest, issuer: string): string {
  return authorizationRedirect(request.redirectUri, {
    error: "access_denied",
    error_description: "The user denied the request.",
    state: request.state,
    iss: issuer,
  });
}

/** What the approval screen shows of a checked request. Never a secret, a hash, or a code. */
export function screenView(request: CheckedRequest, labels: (s: OAuthScope) => string) {
  const { client, counts } = request;
  return {
    app: {
      name: client.name,
      kind: client.kind,
      /**
       * The client ID: `clck_app_…` of a registered app, or the address of a document app. The
       * screen shows it, so a person can compare it with what the app's own docs name. Only an
       * app that passed rows 3 and 4 gets here: a refused app's answer has no client ID.
       */
      clientId: client.client_id,
      /** A public app (no secret): the screen shows the warning (R105). */
      public: client.secret_hash === null,
      /** The host of a document app's address, or null. */
      documentHost: client.kind === "document" ? new URL(client.client_id).hostname : null,
    },
    domain: request.domain,
    resource: request.resource,
    scopes: request.scopes.map((scope) => ({
      scope,
      label: labels(scope),
      allowed: allowedFor(request.role, scope),
    })),
    redirectHost: redirectHost(request.redirectUri),
    loopback: isLoopbackRedirect(request.redirectUri),
    /** Approvals of this app for this domain and resource now, and the oldest when it ends. */
    approvals: counts.app_grants,
    replaces:
      counts.app_grants >= GRANTS_PER_APP && counts.oldest_app_grant !== null
        ? { approvedAt: counts.oldest_app_grant }
        : null,
  };
}

/** True when the role can give the scope (Q164). */
export function allowedFor(role: GrantRole, scope: OAuthScope): boolean {
  return scopesOfRole(role).includes(scope);
}
