/**
 * The OAuth rules that the Worker and the admin share (docs/plan-phase-6.md, Task 3): the
 * scopes, their labels, and the scopes of each role; the parse of `scope`; the two resources of
 * a domain and the parse of `resource`; the redirect URI rules (Q157) and their match; and the
 * forms of a client ID. Pure functions, no runtime API, so the admin bundle loads this file.
 *
 * Sources (read on 2026-12-02): RFC 6749 section 3.3 (scope syntax), RFC 8707 section 2
 * (`resource`: an absolute URI with no fragment), RFC 9728 section 3.1 (the metadata URL of a
 * resource with a path), the OAuth 2.1 draft 17 sections 2.3 and 8.4.2 and RFC 9700 section
 * 4.1.3 (exact redirect URI match, with any port for a loopback redirect URI), and the Client ID
 * Metadata Document draft 03 section 3 (the client ID URL).
 */

import { hasHidden } from "./mcp/text.ts";

/** The scopes of an app, the same as the scopes of an API token (spec section 11). */
export const OAUTH_SCOPES = ["links:read", "stats:read", "links:write"] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

/** The scopes of a request without `scope` (section 3, check 8). */
export const DEFAULT_SCOPES: readonly OAuthScope[] = ["links:read", "stats:read"];

/** What a grant is for: the MCP endpoint or the REST API of one domain. */
export type ResourceKind = "mcp" | "api";

/** The keys of the owner's switches in `settings` (Q153): `oauth` of the install, the rest of a domain. */
export type SwitchKey = "oauth" | "mcp" | "mcp_create" | "mcp_update";

/**
 * The name and the text of each switch, as the Apps screen shows them (docs/plan-phase-6.md,
 * "The owner's switches"). `src/oauth/settings.ts` has the rest of each switch.
 */
export const SWITCH_TEXT: Readonly<Record<SwitchKey, { label: string; text: string }>> = {
  oauth: {
    label: "Apps (OAuth)",
    text: "Apps can ask a user to approve access to one domain. Off: the approval screen, the token endpoints, the metadata, and every app token stop. Grants stay, and work again when it is on.",
  },
  mcp: {
    label: "AI tools endpoint (MCP)",
    text: "AI tools can read the links and clicks of this domain at /api/mcp, with a token that a user approved.",
  },
  mcp_create: {
    label: "AI tools can make links",
    text: "AI tools can make links. A link that an AI tool makes is not health-checked until a person saves it, so that a tool cannot make this install send a request to an address of its choice.",
  },
  mcp_update: {
    label: "AI tools can change titles, notes, and tags",
    text: "AI tools can change the title, the note, and the tags of a link. They cannot change where a link goes, and cannot delete a link.",
  },
};

/** The text of an app's "Members may approve it" (Q161, R105). */
export const MEMBERS_TEXT =
  "Members may approve this app. Anyone can start a request for an app without a secret or an app that was allowed by its address. With this on, every member of a domain can be asked to approve one.";

/** The path of each resource on its domain. */
export const RESOURCE_PATHS: Readonly<Record<ResourceKind, string>> = {
  mcp: "/api/mcp",
  api: "/api/v1",
};

/** The plain text of each scope on the approval screen (section 3, "The approval screen"). */
export function scopeLabel(scope: OAuthScope, resource: ResourceKind): string {
  switch (scope) {
    case "links:read":
      return "Read links and UTM templates";
    case "stats:read":
      return "Read click numbers";
    case "links:write":
      return resource === "mcp"
        ? "Make links, and change titles, notes, and tags"
        : "Make, change, and delete links";
  }
}

/** A role on a domain: the owner, or a member's role. */
export type GrantRole = "owner" | "editor" | "viewer";

/**
 * The scopes that a role can give and use now (Q164): a viewer reads links and clicks, an
 * editor and the owner also write. The role is read from D1 for each request.
 */
export function scopesOfRole(role: GrantRole): readonly OAuthScope[] {
  return role === "viewer" ? ["links:read", "stats:read"] : OAUTH_SCOPES;
}

/** The scopes of `scopes` that `role` allows now, in the fixed order. */
export function allowedScopes(scopes: readonly OAuthScope[], role: GrantRole): OAuthScope[] {
  const allowed = scopesOfRole(role);
  return OAUTH_SCOPES.filter((s) => scopes.includes(s) && allowed.includes(s));
}

/** RFC 6749 section 3.3: `scope-token = 1*( %x21 / %x23-5B / %x5D-7E )`, joined by one space. */
const SCOPE_SYNTAX = /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/;

/**
 * The scopes of a `scope` parameter, in the fixed order, or null when it is not valid: a scope
 * that is not known, or text that breaks the syntax of RFC 6749 (two spaces, a space at an end,
 * a tab). A missing or empty value is the default (RFC 6749 section 3.1: a parameter without a
 * value is omitted). A scope given two times counts one time.
 */
export function parseScope(value: string | null | undefined): OAuthScope[] | null {
  if (value === null || value === undefined || value === "") return [...DEFAULT_SCOPES];
  if (value.length > 200 || !SCOPE_SYNTAX.test(value)) return null;
  const asked = value.split(" ");
  if (!asked.every((s) => (OAUTH_SCOPES as readonly string[]).includes(s))) return null;
  return OAUTH_SCOPES.filter((s) => asked.includes(s));
}

/** The stored form of a list of scopes: the fixed order, one space between. */
export function scopeText(scopes: readonly OAuthScope[]): string {
  return OAUTH_SCOPES.filter((s) => scopes.includes(s)).join(" ");
}

/** The scopes of a stored grant. Unknown words are left out. */
export function grantScopes(text: string): OAuthScope[] {
  const words = text.split(" ");
  return OAUTH_SCOPES.filter((s) => words.includes(s));
}

/** The origin of a domain: `https://<hostname>`, or the origin of a local request. */
export function domainOrigin(hostname: string, local?: { protocol: string; port: string }): string {
  if (local) return `${local.protocol}//${hostname}${local.port ? `:${local.port}` : ""}`;
  return `https://${hostname}`;
}

/** The URI of a resource of a domain, for example `https://clck.io/api/mcp`. */
export function resourceUri(origin: string, kind: ResourceKind): string {
  return `${origin}${RESOURCE_PATHS[kind]}`;
}

/**
 * The URL of the protected resource metadata of a resource (RFC 9728 section 3.1): the
 * well-known path goes between the host and the path of the resource.
 */
export function resourceMetadataUrl(origin: string, kind: ResourceKind): string {
  return `${origin}/.well-known/oauth-protected-resource${RESOURCE_PATHS[kind]}`;
}

/** A hostname as a DNS name: lowercase labels of letters, digits, and hyphens, with dots. */
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** A local hostname (local mode, PRIMARY_DOMAIN `localhost`): `localhost` or `*.localhost`. */
const isLocalHost = (host: string) => host === "localhost" || host.endsWith(".localhost");

/**
 * The domain and the kind of a `resource` value (section 3, check 7, Q160), or null when it is
 * not exactly the URI of a resource: `https://<hostname>/api/mcp` or `https://<hostname>/api/v1`.
 * The scheme and the hostname are compared without case. No port, no slash at the end, no
 * other path, no dot segment, no query, no fragment, no user info, no percent sign. The caller
 * then checks that the hostname is a domain of the install.
 *
 * `local`: in local mode only, `http` and a port are allowed, for a local hostname.
 */
export function parseResource(
  value: string | null | undefined,
  options: { local?: boolean } = {},
): { hostname: string; kind: ResourceKind } | null {
  if (typeof value !== "string" || value.length > 300) return null;
  const m = /^(https?):\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?(\/api\/(?:mcp|v1))$/i.exec(value);
  if (!m) return null;
  const scheme = (m[1] as string).toLowerCase();
  const host = (m[2] as string).toLowerCase();
  const port = m[3];
  const path = m[4] as string;
  if (!HOST.test(host) || host.length > 253) return null;
  // The path is compared with its case: `/API/MCP` is another resource.
  const kind = path === RESOURCE_PATHS.mcp ? "mcp" : path === RESOURCE_PATHS.api ? "api" : null;
  if (kind === null) return null;
  if (options.local && isLocalHost(host)) {
    if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
    return { hostname: host, kind };
  }
  if (scheme !== "https" || port !== undefined) return null;
  return { hostname: host, kind };
}

/** At most this many redirect URIs for an app (Q176). */
export const MAX_REDIRECT_URIS = 10;
/** At most this many characters in a redirect URI (Q176). */
export const MAX_REDIRECT_URI_LENGTH = 2_000;

/** The loopback hosts of a redirect URI (Q157): any port is allowed for them. */
export const LOOPBACK_HOSTS = ["127.0.0.1", "[::1]", "localhost"] as const;

/** Why a redirect URI cannot be registered. */
export type RedirectUriProblem =
  | "too_long"
  | "not_url"
  | "scheme"
  | "not_canonical"
  | "fragment"
  | "user_info"
  | "host"
  | "no_path"
  | "wildcard";

export const REDIRECT_URI_TEXT: Readonly<Record<RedirectUriProblem, string>> = {
  too_long: `A redirect URI can have at most ${MAX_REDIRECT_URI_LENGTH} characters.`,
  not_url: "Type a full address that starts with https://.",
  scheme:
    "A redirect URI must start with https://. Only an address on this computer (http://127.0.0.1, http://[::1], or http://localhost) can use http://.",
  not_canonical:
    "Type the address exactly as the app sends it: a lowercase host, no default port, and no spaces or dot segments.",
  fragment: "A redirect URI cannot have a # part.",
  user_info: "A redirect URI cannot have a user name or a password.",
  host: "A redirect URI with https:// needs a host name, not an IP address or a name of this computer.",
  no_path: "A redirect URI needs a path, for example https://app.example.com/callback.",
  wildcard: "A redirect URI cannot have a * in it. Register each address.",
};

function parse(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const isLoopbackHost = (host: string) => (LOOPBACK_HOSTS as readonly string[]).includes(host);

/**
 * Why a redirect URI cannot be registered, or null (Q157). The rules:
 *
 * - at most `MAX_REDIRECT_URI_LENGTH` characters, no `*`, no `#`, no user info;
 * - `https` with a host name (not an IP address and not a loopback host), or `http` with a
 *   loopback host (`127.0.0.1`, `[::1]`, `localhost`, any port); no other scheme, so no custom
 *   scheme, `javascript:`, or `data:`;
 * - a path other than `/` is not needed, but the URI must have a path (`https://a.example` is
 *   refused: the parser would add `/`);
 * - the canonical form: the text must be what the URL parser makes of it (a lowercase host, no
 *   default port, no dot segment, no character that the parser escapes). A match is an exact
 *   string match, so the stored text is the only form that matches.
 *
 * A query is allowed: it must match exactly too.
 */
export function redirectUriProblem(value: string): RedirectUriProblem | null {
  if (value.length > MAX_REDIRECT_URI_LENGTH) return "too_long";
  if (value.includes("*")) return "wildcard";
  if (value.includes("#")) return "fragment";
  const url = parse(value);
  if (!url) return "not_url";
  if (url.protocol !== "https:" && url.protocol !== "http:") return "scheme";
  if (url.username !== "" || url.password !== "" || /^[a-z]+:\/\/[^/?]*@/i.test(value)) {
    return "user_info";
  }
  const host = url.hostname;
  if (url.protocol === "http:") {
    if (!isLoopbackHost(host)) return "scheme";
  } else if (
    isLoopbackHost(host) ||
    host.startsWith("[") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    !HOST.test(host)
  ) {
    return "host";
  }
  if (!/^[a-z]+:\/\/[^/?#]+\//i.test(value)) return "no_path";
  if (url.href !== value) return "not_canonical";
  return null;
}

/** The parts of a loopback redirect URI that must match: all but the port. */
function withoutPort(url: URL): string {
  return `${url.protocol}//${url.hostname}${url.pathname}${url.search}`;
}

/**
 * The registered redirect URI that `requested` matches, or null (Q157). An exact string match.
 * For a registered loopback URI (`http` with a loopback host), the port is not compared: the
 * request may have any port, or none, with the same scheme, host, path, and query. The
 * requested text must be canonical too, so `http://LOCALHOST:5/cb` never matches.
 */
export function matchRedirectUri(
  requested: string | null | undefined,
  registered: readonly string[],
): string | null {
  if (typeof requested !== "string" || requested === "") return null;
  if (requested.length > MAX_REDIRECT_URI_LENGTH) return null;
  if (registered.includes(requested)) return requested;
  // The loopback rule: the requested URI must be a valid loopback URI itself.
  if (redirectUriProblem(requested) !== null) return null;
  const url = parse(requested);
  if (url?.protocol !== "http:" || !isLoopbackHost(url.hostname)) return null;
  const key = withoutPort(url);
  for (const r of registered) {
    const reg = parse(r);
    if (
      reg &&
      reg.protocol === "http:" &&
      isLoopbackHost(reg.hostname) &&
      withoutPort(reg) === key
    ) {
      return requested;
    }
  }
  return null;
}

/** True when a redirect URI is a loopback URI (the second warning of the approval screen). */
export function isLoopbackRedirect(uri: string): boolean {
  const url = parse(uri);
  return url !== null && url.protocol === "http:" && isLoopbackHost(url.hostname);
}

/** The host of a redirect URI as the screens show it (`claude.ai`, `127.0.0.1`), or "". */
export function redirectHost(uri: string): string {
  return parse(uri)?.hostname ?? "";
}

/** A registered app's client ID: `clck_app_` and 22 letters and digits. */
export const REGISTERED_CLIENT_ID = /^clck_app_[A-Za-z0-9]{22}$/;

/** The kind of a client ID text: a registered app, a document app (an https URL), or neither. */
export function clientIdKind(value: string): "registered" | "document" | null {
  if (REGISTERED_CLIENT_ID.test(value)) return "registered";
  if (value.startsWith("https://")) return "document";
  return null;
}

/** At most this many characters in the name of an app (the approval screen shows it). */
export const MAX_APP_NAME = 100;

/**
 * Why the name of an app cannot be used, or null: 1 to `MAX_APP_NAME` characters after a trim,
 * and no control, bidirectional, zero-width, or other hidden character (shared/mcp/text.ts), so
 * a name on the approval screen cannot look like another name or hide text.
 */
export function appNameProblem(name: unknown): "empty" | "too_long" | "hidden" | null {
  if (typeof name !== "string" || name.trim() === "") return "empty";
  if (name.trim().length > MAX_APP_NAME) return "too_long";
  if (hasHidden(name)) return "hidden";
  return null;
}
