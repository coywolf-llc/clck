import { dayOf, dayStart } from "../../shared/day";
import {
  grantScopes,
  parseResource,
  parseScope,
  RESOURCE_PATHS,
  scopeText,
} from "../../shared/oauth";
import { timingSafeEqualText } from "../auth/crypto";
import { uaSummary } from "../auth/ua-summary";
import { readConfig } from "../config";
import { findClientByClientId } from "../db/oauth-clients";
import {
  endGrant,
  exchangeCode,
  findGrantByAccessHandle,
  findGrantByCode,
  findGrantByRefreshHandle,
  type GrantApp,
  MAX_DAY_REFRESHES,
  refreshGrant,
} from "../db/oauth-grants";
import { oauthSwitchOn } from "../db/oauth-settings";
import type { OAuthClientRow, OAuthGrantRow } from "../db/types";
import { isBudgetGateError } from "../db/write-usage";
import type { AppEnv } from "../env";
import { jsonError, methodNotAllowed } from "../http/errors";
import { adminOrigin, isLocalMode } from "../http/host";
import { ServiceError } from "../links/service";
import {
  authenticateClient,
  type ClientCredentials,
  readClientCredentials,
  single,
} from "../oauth/clients";
import { oauthError, tokenAnswer } from "../oauth/errors";
import { verifyPkce } from "../oauth/pkce";
import {
  ACCESS_TTL_MS,
  accessHandleFor,
  handleOf,
  hashSentToken,
  makeHandleToken,
  oauthHash,
  REFRESH_TTL_MS,
  tokenKind,
} from "../oauth/tokens";
import { readLimitedBody } from "./admin-api/index";

/**
 * The token endpoint and the revoke endpoint of the OAuth server (docs/plan-phase-6.md, "The
 * token endpoint", Task 7): `POST /api/oauth/token` and `POST /api/oauth/revoke`, on the
 * primary domain only, while `oauth` is on. Every other path under `/api/oauth`, another
 * domain, and `oauth` off are `404`.
 *
 * - `POST` only. The body is `application/x-www-form-urlencoded`, at most 8 KB. The answers
 *   are JSON with `Cache-Control: no-store`, in the form of RFC 6749 (src/oauth/errors.ts).
 * - A request with an `Origin` header that is not the origin of the primary domain gets `403`
 *   before the body is read (Q171). There is no CORS header. No cookie is read.
 * - A request writes a row only with a valid code or refresh token, with a code or refresh
 *   token that was valid before (a reuse, which ends the grant), or a revoke with a valid
 *   token. An unknown code, token, or app writes nothing, and so does a valid code with a
 *   wrong or missing verifier (Q183).
 * - No code, token, or secret is in a log, an error, or an audit row: an error names the
 *   problem, never the value.
 *
 * Most secure details (OAuth 2.1 draft 17, sections 4.1.3, 4.3.1, and 7.5.3, read on
 * 2026-12-02):
 *
 * - **A reuse ends a grant only for a request that is valid otherwise.** The plan checks a used
 *   code (and an old refresh token) before the app of the request. Draft 17 section 7.5.3 says
 *   the server "SHOULD NOT revoke any issued tokens when receiving a replayed authorization code
 *   that contains invalid parameters", because that lets a person who has only the code end
 *   the grant of the real app. So a used code ends its grant only when the request comes from
 *   the grant's app (authenticated, for a confidential app), with the grant's `redirect_uri`
 *   and `resource` when sent, and with the right verifier. An old refresh token ends its grant
 *   only when the request comes from the grant's app. A refused reuse writes nothing.
 * - **A first use of a code with a wrong or missing verifier ends nothing** (Q183, lead's
 *   choice B, after draft 17 section 7.5.3). The answer is `invalid_grant`, nothing is
 *   written, and the code stays usable by the real app until it expires. Ending the grant
 *   would let anyone who has only the code cancel the real app's approval, with no gain: the
 *   verifier cannot be guessed. A request without the verifier costs nothing.
 * - A disabled app gets `invalid_grant` and writes nothing, also with a wrong verifier.
 */

/** The largest body of a token or revoke request. */
export const OAUTH_BODY_MAX = 8 * 1024;

const PATHS = { token: "oauth/token", revoke: "oauth/revoke" } as const;

/** `/api/oauth/*`: `rest` is the path after `/api/`. The domain of the host was found. */
export async function oauthEndpoints(
  request: Request,
  env: AppEnv,
  url: URL,
  isPrimary: boolean,
  rest: string,
): Promise<Response> {
  const notFound = () => jsonError(404, "not_found", "Not found.");
  const which = rest === PATHS.token ? "token" : rest === PATHS.revoke ? "revoke" : null;
  if (which === null || !isPrimary) return notFound();
  if (!(await oauthSwitchOn(env.DB))) return notFound();
  if (request.method !== "POST") return methodNotAllowed("POST");
  // Q171: a browser page of another site gets nothing, before the body is read.
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== adminOrigin(env, url)) {
    return oauthError("invalid_request", "Requests from a web page of another site are refused.", {
      status: 403,
    });
  }
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    return oauthError("invalid_request", "Send the body as application/x-www-form-urlencoded.");
  }
  let text: string;
  try {
    text = await readLimitedBody(request, OAUTH_BODY_MAX);
  } catch (e) {
    if (e instanceof ServiceError && e.status === 413) {
      return oauthError("invalid_request", "The request body is too large.", { status: 413 });
    }
    throw e;
  }
  const form = new URLSearchParams(text);
  const ctx: EndpointContext = {
    env,
    url,
    form,
    authorization: request.headers.get("Authorization"),
    ua: uaSummary(request.headers.get("User-Agent")),
    now: Date.now(),
  };
  try {
    return await (which === "token" ? tokenEndpoint(ctx) : revokeEndpoint(ctx));
  } catch {
    // A failed D1 call. The answer names no value of the request, and nothing is logged.
    return oauthError("server_error", "Something went wrong. Try again.", { status: 500 });
  }
}

interface EndpointContext {
  env: AppEnv;
  url: URL;
  form: URLSearchParams;
  authorization: string | null;
  ua: string | null;
  now: number;
}

type SentCredentials = Extract<ClientCredentials, { ok: true }>;

/**
 * The first step of the token and the revoke endpoints: how the client said who it is, read
 * before every other field (`grant_type`, `token`) and before the app is read. So a request with
 * client authentication that CLCK does not serve (a client assertion, or another scheme than
 * Basic in `Authorization`) always gets `invalid_client`, whatever else it sends.
 */
function sentCredentials(
  ctx: EndpointContext,
): { ok: true; credentials: SentCredentials } | { ok: false; response: Response } {
  const credentials = readClientCredentials(ctx.authorization, ctx.form);
  if (credentials.ok) return { ok: true, credentials };
  return {
    ok: false,
    response: oauthError(credentials.error, credentials.description, {
      basic: credentials.basic,
    }),
  };
}

/**
 * The app of a request (RFC 6749 section 2.3, Q156): a public app sends its client ID, a
 * confidential app its secret with HTTP Basic or in the body. Refused with `invalid_client`
 * (`401`): an unknown app, a public app that sends a secret (a document app is always public),
 * a confidential app without its secret, a wrong secret (compared by its hash in constant
 * time), and a client assertion from any app (before the app is read). Writes nothing.
 */
async function authenticate(
  ctx: EndpointContext,
  credentials: SentCredentials,
): Promise<{ ok: true; client: OAuthClientRow } | { ok: false; response: Response }> {
  const basic = credentials.method === "basic";
  const client = await findClientByClientId(ctx.env.DB, credentials.clientId);
  if (!client || !(await authenticateClient(client, credentials))) {
    return {
      ok: false,
      response: oauthError("invalid_client", "The app is not known, or its secret is wrong.", {
        basic,
      }),
    };
  }
  return { ok: true, client };
}

/** One value of each field, or the `invalid_request` answer when one is sent two times. */
function fields<K extends string>(
  form: URLSearchParams,
  keys: readonly K[],
): { ok: true; values: Record<K, string | null> } | { ok: false; response: Response } {
  const values = {} as Record<K, string | null>;
  for (const key of keys) {
    const value = single(form, key);
    if (value === undefined) {
      return { ok: false, response: oauthError("invalid_request", `Send ${key} one time.`) };
    }
    values[key] = value;
  }
  return { ok: true, values };
}

const invalidGrant = (text = "The code or the refresh token is not valid.") =>
  oauthError("invalid_grant", text);

/**
 * True when a `resource` that a token request sent is the resource of the grant (RFC 8707
 * section 2.2): the same domain and the same path. Compared with the rules of the authorization
 * request (`parseResource()`).
 */
function sameResource(
  env: AppEnv,
  value: string,
  grant: Pick<OAuthGrantRow, "resource"> & Pick<GrantApp, "domain_hostname">,
): boolean {
  const parsed = parseResource(value, { local: isLocalMode(env) });
  return (
    parsed !== null &&
    parsed.hostname === grant.domain_hostname &&
    RESOURCE_PATHS[parsed.kind] === RESOURCE_PATHS[grant.resource]
  );
}

async function tokenEndpoint(ctx: EndpointContext): Promise<Response> {
  const sent = sentCredentials(ctx);
  if (!sent.ok) return sent.response;
  const grantType = single(ctx.form, "grant_type");
  if (grantType === undefined || grantType === null) {
    return oauthError("invalid_request", "Send grant_type one time.");
  }
  if (grantType !== "authorization_code" && grantType !== "refresh_token") {
    // No implicit grant, no password grant, no client credentials grant.
    return oauthError(
      "unsupported_grant_type",
      "Only authorization_code and refresh_token are served.",
    );
  }
  const auth = await authenticate(ctx, sent.credentials);
  if (!auth.ok) return auth.response;
  return grantType === "authorization_code"
    ? exchange(ctx, auth.client)
    : refresh(ctx, auth.client);
}

/** `grant_type=authorization_code` (section 3, "The token endpoint", steps 1 to 7). */
async function exchange(ctx: EndpointContext, client: OAuthClientRow): Promise<Response> {
  const read = fields(ctx.form, ["code", "code_verifier", "redirect_uri", "resource"] as const);
  if (!read.ok) return read.response;
  const { code, code_verifier: verifier, redirect_uri: redirectUri, resource } = read.values;
  if (code === null) return oauthError("invalid_request", "Send the code.");
  // A text that is not a code is never looked up.
  if (tokenKind(code) !== "code") return invalidGrant();
  const db = ctx.env.DB;
  const codeHash = await oauthHash("code", code);
  // 1. One read: the grant of the code, with its app.
  const grant = await findGrantByCode(db, codeHash);
  // 2. No grant, or the code has passed its 60 seconds: nothing is written.
  if (!grant || grant.code_expires_at === null || grant.code_expires_at <= ctx.now) {
    return invalidGrant();
  }
  // 4. The request must be of the grant's app, with its redirect URI and resource when sent.
  //    Checked before a reuse ends anything (draft 17 section 7.5.3, see the note above).
  if (
    grant.app_client_id !== client.client_id ||
    (redirectUri !== null && redirectUri !== grant.redirect_uri) ||
    (resource !== null && !sameResource(ctx.env, resource, grant))
  ) {
    return invalidGrant();
  }
  // A disabled app gets nothing and ends nothing.
  if (grant.app_disabled_at !== null) return invalidGrant();
  const verified =
    grant.code_challenge !== null && (await verifyPkce(verifier, grant.code_challenge));
  const audit = { userId: null, ua: ctx.ua, now: ctx.now };
  // 3. A second use of the code by a valid request ends the grant: an attacker who used the
  //    code first loses the tokens (draft 17 section 4.1.3).
  if (grant.code_used_at !== null) {
    if (verified) await endGrant(db, grant.domain_id, grant.id, "oauth_code_reused", audit);
    return invalidGrant();
  }
  // 5. A valid code with a wrong or missing verifier: refused, and nothing is written (Q183,
  //    draft 17 section 7.5.3). The code stays usable by the real app until it expires.
  if (!verified) return invalidGrant();
  // 6. One statement with the code in its WHERE: of two exchanges at the same time, one wins.
  const refreshToken = await makeHandleToken("refresh");
  const accessToken = await makeHandleToken("access", await accessHandleFor(refreshToken.handle));
  let done: Awaited<ReturnType<typeof exchangeCode>>;
  try {
    done = await exchangeCode(
      db,
      {
        domainId: grant.domain_id,
        id: grant.id,
        codeHash,
        now: ctx.now,
        accessHandleHash: accessToken.handleHash,
        refreshHandleHash: refreshToken.handleHash,
        tokens: {
          accessHash: accessToken.hash,
          accessExpiresAt: ctx.now + ACCESS_TTL_MS,
          refreshHash: refreshToken.hash,
          refreshExpiresAt: ctx.now + REFRESH_TTL_MS,
        },
      },
      readConfig(ctx.env).d1WriteBudget,
    );
  } catch (e) {
    // Today's write budget has no room: nothing was written, and the code stays usable.
    if (isBudgetGateError(e)) return budgetUsed(ctx.now);
    throw e;
  }
  if (!done) {
    // The other exchange won: this valid request is a second use (step 3). Or a check changed
    // at the same time (the app, the switch): then nothing is written.
    const again = await findGrantByCode(db, codeHash);
    if (again && again.id === grant.id && again.code_used_at !== null) {
      await endGrant(db, grant.domain_id, grant.id, "oauth_code_reused", audit);
    }
    return invalidGrant();
  }
  // 7. The tokens, in this one answer.
  return tokenAnswer({
    accessToken: accessToken.token,
    expiresIn: (done.access_expires_at - ctx.now) / 1000,
    refreshToken: refreshToken.token,
    scope: done.scopes,
  });
}

/** The seconds until 00:00 UTC of the next day. */
function untilTomorrow(now: number): number {
  return Math.ceil((dayStart(dayOf(now) + 1) - now) / 1000);
}

/**
 * The answer of the token endpoint when today's write budget has no room for its rows (Phase 6
 * review, C2): `503 temporarily_unavailable` (RFC 6749 section 4.1.2.1 names the code for a
 * server that cannot handle the request for a time) with `Retry-After` at 00:00 UTC. Nothing
 * was written, so the code or the refresh token of the request is still valid.
 */
function budgetUsed(now: number): Response {
  return oauthError(
    "temporarily_unavailable",
    "Today's write budget of this install is used up. Try again after 00:00 UTC.",
    { status: 503, retryAfter: untilTomorrow(now) },
  );
}

/** `grant_type=refresh_token` (section 3, "The token endpoint", refresh steps 1 to 8). */
async function refresh(ctx: EndpointContext, client: OAuthClientRow): Promise<Response> {
  const read = fields(ctx.form, ["refresh_token", "scope", "resource"] as const);
  if (!read.ok) return read.response;
  const { refresh_token: token, scope, resource } = read.values;
  if (token === null) return oauthError("invalid_request", "Send the refresh token.");
  const sent = await hashSentToken("refresh", token);
  if (!sent) return invalidGrant();
  const db = ctx.env.DB;
  // 1. One read: the grant of the handle, with its app, the role of its user, the switches.
  const grant = await findGrantByRefreshHandle(db, sent.handleHash);
  // 2. No grant.
  if (!grant) return invalidGrant();
  // The request must be of the grant's app before an old token ends anything (draft 17
  // sections 4.3.1 and 7.5.3). A sent `resource` must be the grant's.
  if (
    grant.app_client_id !== client.client_id ||
    (resource !== null && !sameResource(ctx.env, resource, grant))
  ) {
    return invalidGrant();
  }
  const audit = { userId: null, ua: ctx.ua, now: ctx.now };
  // 3. An old refresh token: the grant ends (Q159). No grace time.
  if (!(await timingSafeEqualText(sent.hash, grant.refresh_hash ?? ""))) {
    await endGrant(db, grant.domain_id, grant.id, "oauth_refresh_reused", audit);
    return invalidGrant();
  }
  // 4. The ends, the app, and the user's right to hold the grant now (Q161, Q164).
  const owner = grant.user_role === "owner";
  if (
    (grant.refresh_expires_at ?? 0) <= ctx.now ||
    grant.expires_at <= ctx.now ||
    grant.app_disabled_at !== null ||
    (!owner && (grant.member_role === null || grant.app_members !== 1))
  ) {
    return invalidGrant();
  }
  // 5. A narrower `scope` is kept for good (Q178). A wider one is refused.
  const held = grantScopes(grant.scopes);
  let scopes = held;
  if (scope !== null) {
    const asked = parseScope(scope);
    if (asked === null || !asked.every((s) => held.includes(s))) {
      return oauthError("invalid_scope", "The scope is wider than the scope of the grant.");
    }
    scopes = asked;
  }
  // 6. More than 100 refreshes of the grant today (Q180): nothing changes.
  const day = dayOf(ctx.now);
  if (grant.refresh_day === day && grant.day_refreshes >= MAX_DAY_REFRESHES) {
    return oauthError(
      "invalid_request",
      `This app refreshed its token ${MAX_DAY_REFRESHES} times today. Try again after 00:00 UTC.`,
      { status: 429, retryAfter: untilTomorrow(ctx.now) },
    );
  }
  // 7. One statement with the old hash in its WHERE. Both handles stay.
  const handle = handleOf(token);
  const refreshToken = await makeHandleToken("refresh", handle);
  const accessToken = await makeHandleToken("access", await accessHandleFor(handle));
  let done: Awaited<ReturnType<typeof refreshGrant>>;
  try {
    done = await refreshGrant(
      db,
      {
        domainId: grant.domain_id,
        id: grant.id,
        oldRefreshHash: sent.hash,
        scopes: scopeText(scopes),
        now: ctx.now,
        day,
        codeExpiresAt: grant.code_expires_at,
        tokens: {
          accessHash: accessToken.hash,
          accessExpiresAt: ctx.now + ACCESS_TTL_MS,
          refreshHash: refreshToken.hash,
          refreshExpiresAt: ctx.now + REFRESH_TTL_MS,
        },
      },
      readConfig(ctx.env).d1WriteBudget,
    );
  } catch (e) {
    // Today's write budget has no room: nothing was written, and the refresh token stays valid.
    if (isBudgetGateError(e)) return budgetUsed(ctx.now);
    throw e;
  }
  if (!done) {
    // Another refresh with the same token won: this one is a second use, and ends the grant.
    // Or a check changed at the same time: then nothing is written.
    const again = await findGrantByRefreshHandle(db, sent.handleHash);
    if (
      again &&
      again.id === grant.id &&
      !(await timingSafeEqualText(sent.hash, again.refresh_hash ?? ""))
    ) {
      await endGrant(db, grant.domain_id, grant.id, "oauth_refresh_reused", audit);
    }
    return invalidGrant();
  }
  // 8. The new tokens, the new refresh token too.
  return tokenAnswer({
    accessToken: accessToken.token,
    expiresIn: (done.access_expires_at - ctx.now) / 1000,
    refreshToken: refreshToken.token,
    scope: done.scopes,
  });
}

/**
 * `POST /api/oauth/revoke` (RFC 7009). `token` with the client authentication of the token
 * endpoint. A valid access token or refresh token of the app ends its grant, with
 * `oauth_grant_revoked_by_app`. The answer is `200` with no body for every token: an unknown,
 * ended, or old token, and a token of another app, which is not revoked (the answer does not
 * tell another app whether a token is valid). `token_type_hint` is not needed: each kind has
 * its own form.
 */
async function revokeEndpoint(ctx: EndpointContext): Promise<Response> {
  const sentBy = sentCredentials(ctx);
  if (!sentBy.ok) return sentBy.response;
  const read = fields(ctx.form, ["token"] as const);
  if (!read.ok) return read.response;
  const token = read.values.token;
  if (token === null) return oauthError("invalid_request", "Send the token.");
  const auth = await authenticate(ctx, sentBy.credentials);
  if (!auth.ok) return auth.response;
  const client = auth.client;
  const db = ctx.env.DB;
  const audit = { userId: null, ua: ctx.ua, now: ctx.now };
  const kind = tokenKind(token);
  if (kind === "access") {
    const sent = await hashSentToken("access", token);
    const grant = sent
      ? await findGrantByAccessHandle(db, {
          handleHash: sent.handleHash,
          tokenHash: sent.hash,
          now: ctx.now,
          day: dayOf(ctx.now),
        })
      : null;
    if (
      grant &&
      grant.client_id === client.id &&
      (grant.current_ok === 1 || grant.previous_ok === 1) &&
      grant.expires_at > ctx.now
    ) {
      await endGrant(db, grant.domain_id, grant.id, "oauth_grant_revoked_by_app", audit);
    }
  } else if (kind === "refresh") {
    const sent = await hashSentToken("refresh", token);
    const grant = sent ? await findGrantByRefreshHandle(db, sent.handleHash) : null;
    if (
      sent &&
      grant &&
      grant.client_id === client.id &&
      (await timingSafeEqualText(sent.hash, grant.refresh_hash ?? "")) &&
      (grant.refresh_expires_at ?? 0) > ctx.now &&
      grant.expires_at > ctx.now
    ) {
      await endGrant(db, grant.domain_id, grant.id, "oauth_grant_revoked_by_app", audit);
    }
  }
  return new Response(null, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
