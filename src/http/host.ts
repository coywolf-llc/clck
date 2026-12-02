import type { AppEnv } from "../env";

/** The primary domain from config, lowercase, without spaces. */
export function primaryHostname(env: AppEnv): string {
  return (env.PRIMARY_DOMAIN ?? "").trim().toLowerCase();
}

/**
 * Local mode: PRIMARY_DOMAIN is `localhost` or ends in `.localhost`. Then the
 * admin accepts http and any port. A real primary domain is never localhost, so
 * this mode cannot be on in production.
 */
export function isLocalMode(env: AppEnv): boolean {
  const primary = primaryHostname(env);
  return primary === "localhost" || primary.endsWith(".localhost");
}

/** The hostname of a request, lowercase, without the port. */
export function requestHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, "");
}

/**
 * The origin of the admin: `https://<PRIMARY_DOMAIN>`. In local mode, the
 * request's own origin when its hostname is the primary domain.
 */
export function adminOrigin(env: AppEnv, url: URL): string {
  const primary = primaryHostname(env);
  if (isLocalMode(env) && requestHostname(url) === primary) return url.origin;
  return `https://${primary}`;
}

/** The same path and query on the primary domain (for /login and /admin on other domains). */
export function primaryUrl(env: AppEnv, url: URL): string {
  const primary = primaryHostname(env);
  if (isLocalMode(env)) {
    return `${url.protocol}//${primary}${url.port ? `:${url.port}` : ""}${url.pathname}${url.search}`;
  }
  return `https://${primary}${url.pathname}${url.search}`;
}

/**
 * The issuer of the OAuth server (docs/plan-phase-6.md, section 3): `https://<PRIMARY_DOMAIN>`,
 * the same on every domain of the install. In local mode, the request's protocol and port, as
 * `domainBaseUrl()` and `primaryUrl()` do. It has no path and no slash at the end, so it is the
 * URL of the issuer's metadata without the well-known part (RFC 8414 section 3.3).
 */
export function issuerOrigin(env: AppEnv, url: URL): string {
  const primary = primaryHostname(env);
  if (isLocalMode(env)) return `${url.protocol}//${primary}${url.port ? `:${url.port}` : ""}`;
  return `https://${primary}`;
}
