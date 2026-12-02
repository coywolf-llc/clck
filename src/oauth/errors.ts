/**
 * The answers of the OAuth endpoints (docs/plan-phase-6.md, section 3): the error form of
 * RFC 6749 section 5.2 (`{ "error", "error_description" }`, not the form of the REST API), the
 * token answer of section 5.1, the redirect back to the app (with `iss`, RFC 9207), and the
 * `WWW-Authenticate` values of RFC 6750 section 3 with `resource_metadata` (RFC 9728 section
 * 5.1). Every answer has `Cache-Control: no-store` and `Pragma: no-cache`. No answer has a token,
 * a code, a secret, a hash, or a stack.
 */

/** The error codes that the OAuth server sends. */
export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "invalid_scope"
  | "invalid_target"
  | "access_denied"
  | "unsupported_response_type"
  | "server_error"
  | "temporarily_unavailable";

/**
 * Text that may be in `error_description` (RFC 6749 section 5.2: `%x20-21 / %x23-5B /
 * %x5D-7E`) and in a quoted value of `WWW-Authenticate`: every other character becomes a space,
 * and the text is cut at 200 characters.
 */
export function safeDescription(text: string): string {
  return text.replace(/[^\x20\x21\x23-\x5B\x5D-\x7E]/g, " ").slice(0, 200);
}

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

/** A JSON answer of the token or revoke endpoint, never stored by a cache. */
export function oauthJson(
  status: number,
  body: unknown,
  headers?: ConstructorParameters<typeof Headers>[0],
): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json; charset=utf-8");
  for (const [k, v] of Object.entries(NO_STORE)) h.set(k, v);
  h.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(body), { status, headers: h });
}

/**
 * An OAuth error answer. `invalid_client` is `401`, with `WWW-Authenticate: Basic` when the
 * client sent HTTP Basic (RFC 6749 section 5.2: then it MUST be `401` with the scheme it used);
 * every other error is `400` unless `status` says otherwise (`429` for the refresh limit).
 */
export function oauthError(
  error: OAuthErrorCode,
  description: string,
  options: { status?: number; basic?: boolean; retryAfter?: number } = {},
): Response {
  const status = options.status ?? (error === "invalid_client" ? 401 : 400);
  const headers = new Headers();
  if (error === "invalid_client" && options.basic) {
    headers.set("WWW-Authenticate", 'Basic realm="clck", charset="UTF-8"');
  }
  if (options.retryAfter !== undefined) {
    headers.set("Retry-After", String(Math.max(1, Math.ceil(options.retryAfter))));
  }
  return oauthJson(status, { error, error_description: safeDescription(description) }, headers);
}

/** The token answer (RFC 6749 section 5.1). The tokens are in this one answer only. */
export function tokenAnswer(t: {
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  scope: string;
}): Response {
  return oauthJson(200, {
    access_token: t.accessToken,
    token_type: "Bearer",
    expires_in: Math.max(0, Math.floor(t.expiresIn)),
    refresh_token: t.refreshToken,
    scope: t.scope,
  });
}

/**
 * The address that sends the browser back to the app: the checked redirect URI with the
 * parameters added to its query (RFC 6749 section 4.1.2; `iss` of RFC 9207). Each value is
 * encoded, so a `state` with `&` or `#` comes back whole. The redirect URI has no fragment
 * (`redirectUriProblem()`). Never call it with a URI that did not pass the match.
 */
export function authorizationRedirect(
  redirectUri: string,
  params: Readonly<Record<string, string | null | undefined>>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) query.append(key, value);
  }
  const text = query.toString();
  if (text === "") return redirectUri;
  return `${redirectUri}${redirectUri.includes("?") ? "&" : "?"}${text}`;
}

/** A quoted value of `WWW-Authenticate`: `safeDescription()` leaves no `"` and no `\`. */
function quoted(value: string): string {
  return `"${safeDescription(value)}"`;
}

/**
 * A `WWW-Authenticate: Bearer` value (RFC 6750 section 3, RFC 9728 section 5.1). A request
 * without a token gets no `error` (RFC 6750: "SHOULD NOT include an error code").
 */
export function bearerChallenge(c: {
  realm?: string;
  resourceMetadata?: string;
  error?: "invalid_request" | "invalid_token" | "insufficient_scope";
  description?: string;
  scope?: string;
}): string {
  const parts: string[] = [];
  if (c.realm !== undefined) parts.push(`realm=${quoted(c.realm)}`);
  if (c.resourceMetadata !== undefined)
    parts.push(`resource_metadata=${quoted(c.resourceMetadata)}`);
  if (c.error !== undefined) parts.push(`error=${quoted(c.error)}`);
  if (c.description !== undefined) parts.push(`error_description=${quoted(c.description)}`);
  if (c.scope !== undefined) parts.push(`scope=${quoted(c.scope)}`);
  return parts.length === 0 ? "Bearer" : `Bearer ${parts.join(", ")}`;
}
